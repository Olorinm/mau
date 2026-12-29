import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { OutboundGuards, guardConfig } from "../../../src/outbound-guards.js";
import { classifyFile } from "../../../src/partner-files.js";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn() }));
vi.mock("../../../src/partner-files.js", async original => ({ ...await original<typeof import("../../../src/partner-files.js")>(), classifyFile: vi.fn() }));
const target = { agentId: "5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda", external: true, owner: "owner" };
const check = { operation: "agent.message", phase: "dispatch", source: "owner", payload: { input: "SECRET_BODY" } } as const;
const file = { direction: "send", phase: "dispatch", files: [
  { name: "name", path: "/SECRET_PATH", size: 4, sha256: "hash", contentType: "text/plain" },
] } as const;
const allow = '{"version":1,"decision":"allow"}';
const hello = '{"version":1,"policyVersion":"one","operations":["agent.message","file.upload"]}';

function setup() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const parsed = guardConfig.parse({
    outboundGuards: [{ match: { external: true }, command: ["/SECRET_EXE", "SECRET_ARG"], timeoutMs: 3000, rulesFile: "/SECRET_RULE" }],
    partnerFiles: { [target.agentId]: { send: true, scanTimeoutMs: 200 } },
  });
  const guards = new OutboundGuards(parsed.outboundGuards, parsed.partnerFiles);
  const responses: Array<(body: string) => void> = [];
  vi.mocked(spawn).mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    responses.push(body => { proc.stdout.write(body); proc.emit("close", 0, null); });
    return proc as unknown as ReturnType<typeof spawn>;
  });
  const send = () => guards.factory(target)!(check);
  const scan = () => guards.linkFilePolicy(target).check({ ...file, files: [...file.files] });
  const now = (ms: number) => { elapsed = ms; };
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  return { guards, responses, warn, now, send, scan, flush };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.resetAllMocks(); });

it.each(["timer", "close", "parse"])("denies over-budget allow responses even when %s runs first", async order => {
  const f = setup();
  const result = expect(f.send()).rejects.toMatchObject({ code: "guard_unavailable" });
  await f.flush();
  f.responses[0]!(hello);
  await f.flush();
  if (order === "parse") {
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((s, reviver) => { if (s === allow) f.now(3001); return parse(s, reviver); });
  } else f.now(3001);
  if (order === "timer") await vi.advanceTimersByTimeAsync(3001);
  f.responses[1]!(allow);
  await result;
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(JSON.parse(f.warn.mock.calls[0]![0])).toMatchObject({ operation: "agent.message", rule: 1,
    stage: "decision", category: "timeout", ruleBudgetMs: 3000, budgetMs: 10000 });
});

it("queues a fifth message, removes its expired waiter, and restores all slots after errors", async () => {
  const f = setup();
  const jobs = Array.from({ length: 4 }, () => expect(f.send()).rejects.toThrow("guard_unavailable"));
  const fifth = expect(f.send()).rejects.toThrow("guard_unavailable");
  await f.flush();
  expect(f.guards["active"]).toBe(4);
  expect(f.guards["waiting"]).toHaveLength(1);
  f.now(10001);
  // Delay process callbacks while the queue timer runs first.
  vi.advanceTimersByTime(10001);
  await Promise.all([...jobs, fifth]);
  expect(f.guards["waiting"]).toHaveLength(0);
  expect(f.guards["active"]).toBe(0);
  expect(f.warn.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(expect.objectContaining({ category: "queue_timeout", queueMs: 10001 }));
  const next = f.send();
  await f.flush(); f.responses.at(-1)!(hello);
  await f.flush(); f.responses.at(-1)!(allow);
  await expect(next).resolves.toBe("allow");
});

it.each(['{"SECRET_STDOUT":invalid}', '{"version":1,"decision":"block","code":"BLOCK","reason":"SECRET_REASON","hint":"SECRET_HINT"}'])(
  "emits only one fixed diagnostic and never prints untrusted text %#", async body => {
    const f = setup();
    const result = expect(f.send()).rejects.toMatchObject({ code: body.includes("block") ? "policy_block" : "guard_unavailable" });
    await f.flush(); f.responses[0]!(hello);
    await f.flush(); f.responses[1]!(body);
    await result;
    expect(f.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain("SECRET");
    expect(JSON.parse(f.warn.mock.calls[0]![0])).toMatchObject({ exitCode: 0, signal: null, stdoutBytes: Buffer.byteLength(body),
      queueMs: 0, eventLoopDelayMs: 0, category: body.includes("block") ? "policy_block" : "invalid_output" });
  });

it("shares capabilities with file checks and charges classification against the scan budget and slots", async () => {
  const f = setup();
  const sent = f.send();
  await f.flush(); f.responses[0]!(hello);
  await f.flush(); f.responses[1]!(allow);
  await sent;
  vi.mocked(classifyFile).mockResolvedValue("text");
  const scan = f.scan();
  await f.flush(); f.responses[2]!(allow);
  await expect(scan).resolves.toBe("allow");
  expect(f.responses).toHaveLength(3);
  vi.mocked(classifyFile).mockImplementation(async () => { await f.flush(); f.now(201); return "text"; });
  const checks = Array.from({ length: 5 }, () => expect(f.scan()).rejects.toThrow("guard_unavailable"));
  await Promise.all(checks);
  expect(f.guards["scanning"]).toBe(0);
  expect(f.warn.mock.calls.map(([line]) => JSON.parse(line).category)).toContain("capacity");
});
