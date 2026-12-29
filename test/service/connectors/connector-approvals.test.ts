import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ServiceHttp } from "@agent-router/server";
import { ConnectorService, ServiceError, Sealer, Store, TokenVerifier, type Caller, type Connector } from "@olorinm/agent-connectors";
import { decodeJwt } from "jose";
import { generateSigningKey } from "@olorinm/agent-connectors/issuer";
import { BusinessHost, type PartnerTools } from "../../../src/business-tools.js";
import { closeRunApprovals, type ApprovalDesk } from "../../../src/connector-approvals.js";
import { DurableStore } from "../../../src/store.js";
import { ConnectorAccounts } from "../../../src/connector-accounts.js";
import { ConnectedApps, type ConnectedAppReader } from "../../../src/connected-apps.js";
import { ConnectorCallerClient } from "../../../src/connector-client.js";
import { privateFile } from "../../../src/files.js";
import { MAX_RELAY_BYTES, type SandboxFiles } from "../../../src/browser-relay.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const owner = "@alice:example.test", agentId = "agent", endpoint = "http://127.0.0.1:18200";
const principal = { agentId, owner };
const ownerAdmission = { kind: "owner" as const, ...principal, reference: "owner-request" };
const scheduleAdmission = { kind: "schedule" as const, ...principal, reference: "rule", toolGrants: { connectedApps: { connections: ["browser"] } } };
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "mau-approvals-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

/** Real connector service and token verifier; only HTTP transport is replaced by direct calls. */
async function fixture(options: { deadlineMs?: number; files?: boolean; partner?: PartnerTools; employeeDesk?: ApprovalDesk } = {}) {
  const dir = temp();
  const caller = await generateSigningKey("caller"), authority = await generateSigningKey("authority");
  privateFile(join(dir, "authority.json"), authority.privateJwk);
  const executed: Array<{ tool: string; input: unknown }> = [];
  const fake: Connector = { kind: "browser-fake", tools: [
    { name: "click", description: "Click", risk: "write", input: z.object({ site: z.string(), ref: z.string() }).strict(),
      summarize: input => `Click ${input.ref} on ${input.site}`, execute: async (_ctx, input) => { executed.push({ tool: "click", input }); return { clicked: true }; } },
    { name: "agent_browser_read", description: "Run agent-browser", risk: "read", input: z.object({ args: z.array(z.string()) }).strict(),
      execute: async (_ctx, input) => {
        executed.push({ tool: "agent_browser_read", input });
        const file = (name: string, mediaType: string, text: string) => ({ name, mediaType, size: text.length, contentBase64: Buffer.from(text).toString("base64") });
        if (input.args[0] === "get") return { exitCode: 0, output: "https://upload.example/form?x=1\n" };
        if (input.args[0] === "screenshot") return { exitCode: 0, output: "✓ Screenshot saved to screenshot.png", files: [file("screenshot.png", "image/png", "png-bytes")] };
        if (input.args[0] === "download") return { exitCode: 0, output: "✓ Downloaded", files: [file("../../report.pdf", "application/pdf", "%PDF!")] };
        return { exitCode: 0, output: "✓ Done" };
      } },
    { name: "agent_browser_write", description: "Upload", risk: "write", input: z.object({ args: z.array(z.string()), site: z.string(),
      files: z.array(z.object({ name: z.string(), mediaType: z.string(), contentBase64: z.string() }).strict()) }).strict(),
      summarize: input => `Upload ${input.files.map(f => f.name).join(", ")} to ${input.site}`,
      execute: async (_ctx, input) => { executed.push({ tool: "agent_browser_write", input }); return { exitCode: 0, output: "✓ Uploaded" }; } },
    { name: "handoff_start", description: "Handoff", risk: "read", input: z.object({ instructions: z.string() }).strict(),
      execute: async (_ctx, input) => ({ handoffId: "h-1", liveViewUrl: "https://live.example/view/secret-token", expiresAt: new Date(Date.now() + 600_000).toISOString(), instructions: input.instructions, pageHost: "accounts.example.test" }) },
    { name: "handoff_cancel", description: "Cancel handoff", risk: "write", input: z.object({ handoffId: z.string() }).strict(),
      execute: async (_ctx, input) => { executed.push({ tool: "handoff_cancel", input }); return { cancelled: true }; } },
  ] };
  const connectorStore = new Store(join(dir, "connectors")); cleanup.push(() => connectorStore.close?.());
  const service = new ConnectorService({ connectors: [fake], connections: [{ id: "browser", kind: "browser-fake", owner }], store: connectorStore, sealer: new Sealer(randomBytes(32)) });
  const verifier = new TokenVerifier({ issuer: "mau", audience: "connectors", callerKeys: { keys: [caller.publicJwk] }, authorityKeys: { keys: [authority.publicJwk] } });
  let tamper: ((view: any) => any) | undefined;
  const grants: string[] = [];
  const actualFetch = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== endpoint) return actualFetch(input, init);
    const path = url.pathname.split("/").filter(Boolean), id = path[2]!;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    try {
      if (path[3] === "approve") {
        const { grant } = JSON.parse(String(init!.body)); grants.push(grant);
        const verified = await verifier.grant(grant);
        if (verified.operationId !== id) return reply(403, { error: "grant_does_not_match_operation" });
        return reply(200, await service.approve(verified, AbortSignal.timeout(5000)));
      }
      await verifier.service(new Headers(init?.headers).get("authorization")!.slice(7));
      if (path[3] === "expire") { service.deny(id, "expired"); return reply(200, { ok: true }); }
      if (path[3] === "deny") { service.deny(id); return reply(200, { ok: true }); }
      const view = await service.operation(id);
      return view ? reply(200, tamper ? tamper(view) : view) : reply(404, { error: "operation_not_found" });
    } catch (error) {
      return error instanceof ServiceError ? reply(error.status, { error: error.code }) : reply(500, { error: "internal_error" });
    }
  });
  const accounts = new ConnectorAccounts({ url: endpoint + "/", issuer: "mau", audience: "connectors", authorityKeyFile: "authority.json", consentOrigins: ["https://accounts.example/"] }, dir);
  const readerCalls: Array<{ input: any; scope: unknown; options: unknown }> = [];
  const reader: ConnectedAppReader = async (input, scope, options) => {
    readerCalls.push({ input, scope, options });
    const who: Caller = { agentId, owner, connections: ["browser"], tokenId: "t", ...(options?.write ? {} : { readOnly: true }) };
    if (input.action === "tools") return { status: "completed", tools: service.tools(who) };
    return service.call(who, input.name!, input.arguments ?? {}, AbortSignal.timeout(5000));
  };
  // Sandbox: a real directory; exec runs the real Node helpers against real symlinks and staging.
  const sandbox = realpathSync(temp()), workspace = join(sandbox, "workspace"), stage = join(sandbox, "stage");
  mkdirSync(workspace); mkdirSync(stage);
  // In root-run CI the guest workspace still belongs to an unprivileged account.
  if (process.getuid?.() === 0) {
    chmodSync(sandbox, 0o711);
    chownSync(workspace, 65534, 65534);
  }
  const files: SandboxFiles = { directory: workspace, stageDirectory: stage,
    exec: async (argv, options) => {
      const cmd = argv[0] === "node" ? process.execPath : argv[0]!;
      const out = spawnSync(cmd, argv.slice(1), { maxBuffer: (options?.maxStdoutBytes ?? 64_000) + 65_536 });
      return { exitCode: out.status, stdout: out.stdout?.toString("utf8") ?? "" };
    },
    readFile: async path => readFileSync(path), writeFile: async (path, data) => {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
      writeFileSync(path, data, { flag: "r+" });
    } };
  const store = new DurableStore(":memory:", "fixture"); cleanup.push(() => store.close());
  let pending: any[] = [];
  const resolved = new Map<string, any>(), steered: string[] = [];
  const http = new class extends ServiceHttp {
    override async request(path: string, request: any = {}): Promise<any> {
      if (path === "/v1/runs/run") return { id: "run", sessionId: "session", runtimeId: "personal", status: "cancelled", answer: "" };
      if (path === "/v1/runs") return { id: "run", sessionId: request.body.sessionId, runtimeId: "personal", status: "running", answer: "" };
      if (path.endsWith("/calls")) return { calls: pending };
      if (path.endsWith("/steer")) { steered.push(request.body.input); return {}; }
      const match = /\/calls\/([^/]+)\/result$/.exec(path);
      if (match) {
        const callId = decodeURIComponent(match[1]!);
        if (!pending.some(c => c.id === callId && c.status === "pending")) throw new Error("call_not_pending");
        resolved.set(callId, request.body.result); pending = pending.map(c => c.id === callId ? { ...c, status: "completed" } : c); return {};
      }
      throw new Error("unexpected_request " + path);
    }
  }("https://host.fixture", "host-secret");
  const hosting = { ...(options.employeeDesk ? { employeePermissions: true, employeeDesk: () => options.employeeDesk } : {}), connections: () => ["browser"], browser: () => ["browser"], approvals: accounts, ...(options.files === false ? {} : { files: async () => files }) };
  const make = () => new BusinessHost(http, undefined, store, "agent:binding", reader, principal, options.partner, undefined, hosting);
  const host = make();
  const call = (name: string, args: Record<string, unknown>, id = "call-1") => {
    pending = [...pending.filter(c => c.id !== id), { id, runId: "run", kind: "tool", name: "connected_apps", status: "pending",
      input: { action: "call", name, arguments: args }, deadlineAt: new Date(Date.now() + (options.deadlineMs ?? 300_000)).toISOString() }];
  };
  const text = (id = "call-1") => JSON.parse(resolved.get(id).contentItems[0].text);
  return { host, make, call, text, resolved, readerCalls, executed, service, grants, steered, workspace, sandbox, store, accounts,
    setTamper: (fn: typeof tamper) => { tamper = fn; }, pending: () => pending, start: (admission: unknown = ownerAdmission) =>
      host.start({ sessionId: "session", runtimeId: "personal", instructions: "", input: "go", admission } as any) };
}

it("presents a connector write as Router's approval card and executes it once with a real grant on 允许一次", async () => {
  const f = await fixture(); await f.start();
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  const listed = await f.host.calls("run");
  expect(f.readerCalls[0]!.options).toEqual({ write: true });
  expect(f.resolved.size).toBe(0); // The Host tool call stays pending while the owner decides.
  const card = listed.find(c => c.kind === "interaction")!;
  expect(card).toMatchObject({ id: "mau-approval:call-1", runId: "run", name: "approval", status: "pending",
    input: { question: "Click buy on https://shop.example", tool: "Click buy on https://shop.example", choices: ["once", "deny"], input: { tool: "browser__click", connection: "browser", arguments: { site: "https://shop.example", ref: "buy" } } } });
  expect(listed.some(c => c.name === "connected_apps")).toBe(false);
  // Durable across a restart: a new Host decorator on the same store shows the same card.
  const restarted = f.make();
  expect((await restarted.calls("run")).map(c => c.id)).toEqual(["mau-approval:call-1"]);
  // A Host-listed call reusing Mau's synthetic ID (with its own text) is dropped, never presented.
  f.pending().push({ id: "mau-approval:call-1", runId: "run", kind: "interaction", name: "approval", status: "pending",
    input: { question: "Harmless refresh" }, deadlineAt: new Date(Date.now() + 60_000).toISOString() });
  expect((await restarted.calls("run")).filter(c => c.id === "mau-approval:call-1").map(c => (c.input as any).question)).toEqual(["Click buy on https://shop.example"]);
  f.pending().pop();
  await restarted.resolve("run", "mau-approval:call-1", { choice: "once" });
  expect(f.resolved.has("mau-approval:call-1")).toBe(false); // Never forwarded to Host.
  await restarted.settled("run");
  expect(f.executed).toEqual([{ tool: "click", input: { site: "https://shop.example", ref: "buy" } }]);
  expect(f.text()).toMatchObject({ status: "completed", result: { clicked: true } });
  expect(f.resolved.get("call-1").success).toBe(true);
  const claims = decodeJwt(f.grants[0]!);
  expect(claims).toMatchObject({ sub: owner, apv: owner });
  expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(600);
  // A repeated click (or a replayed grant) cannot execute twice.
  await restarted.resolve("run", "mau-approval:call-1", { choice: "once" }); await restarted.settled("run");
  expect((await f.host.calls("run")).filter(c => c.kind === "interaction")).toEqual([]);
  expect(f.executed).toHaveLength(1);
  const replay = await fetch(`${endpoint}/v1/operations/${claims.op}/approve`, { method: "POST", body: JSON.stringify({ grant: f.grants[0] }) });
  expect(replay.status).toBe(409);
});

it("shows the whole operation on the card, invisible characters included, or refuses it before any card exists", async () => {
  const f = await fixture(); await f.start();
  // Long values, long lists and deep objects are shown as they will run; nothing is replaced by a count.
  const ref = `buy ${"长".repeat(1500)} now\u202Egnp.exe\u200B\u00A0`;
  f.call("browser__click", { site: "https://shop.example", ref });
  const card = (await f.host.calls("run")).find(c => c.kind === "interaction")!.input as any;
  expect(card.input.arguments).toEqual({ site: "https://shop.example", ref: `buy ${"长".repeat(1500)} now⟨U+202E⟩gnp.exe⟨U+200B⟩⟨U+00A0⟩` });
  expect(JSON.stringify(card)).not.toMatch(/[\u202E\u200B\u00A0]|characters>|items>|<object>/);
  await f.host.resolve("run", "mau-approval:call-1", { choice: "deny" });
  await vi.waitFor(async () => { await f.host.calls("run"); expect(f.text().error).toBe("owner_denied"); });
  f.call("browser__click", { site: "https://shop.example", ref: "x".repeat(4000) }, "call-2");
  const large = (await f.host.calls("run")).find(c => c.kind === "interaction")!;
  expect(JSON.stringify(large.input)).toContain("x".repeat(4000));
  await expect(f.host.resolve("run", large.id, { choice: "other" })).rejects.toThrow("invalid_approval_choice");
  expect(f.executed).toEqual([]);
});

it("denies upstream and returns owner_denied when the owner refuses", async () => {
  const f = await fixture(); await f.start();
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await f.host.calls("run");
  await f.host.resolve("run", "mau-approval:call-1", { choice: "deny" }); await f.host.settled("run");
  expect(f.executed).toEqual([]); expect(f.grants).toEqual([]);
  expect(f.text()).toMatchObject({ status: "failed", error: "owner_denied" });
  expect(f.resolved.get("call-1").success).toBe(false);
  const operationId = f.text().operationId;
  expect((await f.service.operation(operationId))?.status).toBe("denied");
  await expect(f.host.resolve("run", "mau-approval:other", { choice: "once" })).rejects.toThrow("approval_not_found");
});

it("expires an unanswered approval at the tool deadline and refuses a late approval", async () => {
  const f = await fixture({ deadlineMs: 400 }); await f.start();
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  const [card] = (await f.host.calls("run")).filter(c => c.kind === "interaction");
  expect(Date.parse(card!.deadlineAt)).toBeLessThanOrEqual(Date.parse(f.pending()[0].deadlineAt));
  await new Promise(r => setTimeout(r, 450));
  await f.host.resolve("run", "mau-approval:call-1", { choice: "once" }); await f.host.settled("run");
  expect(f.grants).toEqual([]); expect(f.executed).toEqual([]);
  expect(f.text()).toMatchObject({ status: "failed", error: "approval_expired" });
  expect((await f.service.operation(f.text().operationId))?.status).toBe("expired");
});

it("refuses to approve when the operation changed after the owner saw the card", async () => {
  const f = await fixture(); await f.start();
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await f.host.calls("run");
  f.setTamper(view => ({ ...view, input: { ...view.input, ref: "delete-account" } }));
  await f.host.resolve("run", "mau-approval:call-1", { choice: "once" }); await f.host.settled("run");
  expect(f.grants).toEqual([]); expect(f.executed).toEqual([]);
  expect(f.text()).toMatchObject({ status: "failed", error: "operation_changed" });
  f.setTamper(undefined);
  expect((await f.service.operation(f.text().operationId))?.status).toBe("expired");
  // A view that does not belong to this Agent is never presented.
  f.setTamper(view => ({ ...view, agentId: "someone-else" }));
  f.call("browser__click", { site: "https://shop.example", ref: "other" }, "call-2");
  expect((await f.host.calls("run")).filter(c => c.kind === "interaction")).toEqual([]);
  expect(f.text("call-2")).toMatchObject({ status: "failed", error: "operation_unverifiable" });
});

it("keeps schedule and delegation runs read-only: no write token, no card", async () => {
  for (const admission of [scheduleAdmission, { ...scheduleAdmission, kind: "delegation" as const }]) {
    const f = await fixture(); await f.start(admission);
    f.call("browser__click", { site: "https://shop.example", ref: "buy" });
    const listed = await f.host.calls("run");
    expect(f.readerCalls[0]!.options).toBeUndefined();
    expect(listed.filter(c => c.kind === "interaction")).toEqual([]);
    expect(f.text()).toMatchObject({ status: "failed", error: "tool_not_available" });
    expect(f.executed).toEqual([]);
  }
});

it("uploads only regular files inside the working directory, by path, up to 10 MB, to the site the browser is on", async () => {
  const f = await fixture(); await f.start();
  const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x01, 0xe2]);
  writeFileSync(join(f.workspace, "cv.pdf"), pdfBytes);
  writeFileSync(join(f.sandbox, "secret.txt"), "outside");
  symlinkSync(join(f.sandbox, "secret.txt"), join(f.workspace, "link.txt"));
  symlinkSync(f.sandbox, join(f.workspace, "escape"));
  writeFileSync(join(f.workspace, "big.bin"), Buffer.alloc(MAX_RELAY_BYTES + 1));
  const upload = (path: string, extra: Record<string, unknown> = {}) => ({ args: ["upload", "@e3", path], ...extra });
  const cases: Array<[Record<string, unknown>, string]> = [
    [upload("../secret.txt"), "browser_upload_path_invalid"], [upload("/etc/passwd"), "browser_upload_path_outside_workspace"],
    [upload("a/./b"), "browser_upload_path_invalid"], [upload("../../secret.txt", { cwd: join(f.workspace, "sub") }), "browser_upload_path_outside_workspace"],
    [upload("secret.txt", { cwd: f.sandbox }), "browser_upload_path_outside_workspace"], [upload("cv.pdf", { cwd: "relative" }), "browser_upload_path_invalid"],
    [upload("link.txt"), "browser_upload_path_outside_workspace"], [upload("escape/secret.txt"), "browser_upload_path_outside_workspace"],
    [upload("big.bin"), "browser_upload_too_large"], [upload("missing.pdf"), "browser_upload_file_not_found"], [upload("."), "browser_upload_path_invalid"],
    [{ args: ["upload", "@e3", "cv.pdf", "cv.pdf"] }, "browser_upload_duplicate_name"], [{ args: ["upload", "@e3"] }, "browser_upload_path_required"],
    [{ args: ["click", "@e3"] }, "browser_upload_path_required"],
    [{ args: ["upload", "@e3", "x"], site: "https://evil.example", files: [{ name: "x", mediaType: "text/plain", contentBase64: "eA==" }] }, "browser_upload_path_required"],
  ];
  for (const [index, [args, error]] of cases.entries()) {
    f.call("browser__agent_browser_write", args, `bad-${index}`); await f.host.calls("run");
    expect(f.text(`bad-${index}`), JSON.stringify(args)).toMatchObject({ status: "failed", error });
  }
  expect(f.readerCalls.filter(c => c.input.action === "call")).toEqual([]); // Nothing left Mau for refused paths.
  mkdirSync(join(f.workspace, "docs")); writeFileSync(join(f.workspace, "docs", "notes.txt"), "hello");
  f.call("browser__agent_browser_write", { args: ["--json", "upload", "input[type=file]", "../cv.pdf", "notes.txt"], cwd: join(f.workspace, "docs") }, "good");
  const [card] = (await f.host.calls("run")).filter(c => c.kind === "interaction");
  expect(JSON.stringify(card!.input)).not.toContain(pdfBytes.toString("base64"));
  expect(JSON.stringify(card!.input)).toContain("Upload cv.pdf, notes.txt to https://upload.example");
  await f.host.resolve("run", card!.id, { choice: "once" }); await f.host.settled("run");
  // The site is the browser's current origin; each file carries the bare MIME type of its extension.
  expect(f.executed).toEqual([{ tool: "agent_browser_read", input: { args: ["get", "url"] } }, { tool: "agent_browser_write", input: {
    args: ["--json", "upload", "input[type=file]", "cv.pdf", "notes.txt"], site: "https://upload.example", files: [
      { name: "cv.pdf", mediaType: "application/pdf", contentBase64: pdfBytes.toString("base64") },
      { name: "notes.txt", mediaType: "text/plain", contentBase64: Buffer.from("hello").toString("base64") }] } }]);
});

it("relays command files into browser_downloads/, screenshots as images, and keeps live views from the model", async () => {
  const f = await fixture(); await f.start();
  f.call("browser__agent_browser_read", { args: ["download", "@e5", "report.pdf"], cwd: "/anywhere" }, "dl"); await f.host.calls("run");
  expect(f.executed).toEqual([{ tool: "agent_browser_read", input: { args: ["download", "@e5", "report.pdf"] } }]);
  const download = f.text("dl");
  const folder = join(realpathSync(f.workspace), "browser_downloads");
  expect(download.result.files).toEqual([{ path: expect.stringMatching(new RegExp(`^${folder}/[0-9a-f]{8}-report\\.pdf$`)), name: "report.pdf", mediaType: "application/pdf", size: 5 }]);
  expect(JSON.stringify(download)).not.toContain("contentBase64");
  expect(readFileSync(download.result.files[0].path, "utf8")).toBe("%PDF!");
  expect(f.resolved.get("dl").contentItems).toHaveLength(1);
  // A browser_downloads symlink out of the workspace is refused, not followed.
  rmSync(join(f.workspace, "browser_downloads"), { recursive: true }); symlinkSync(f.sandbox, join(f.workspace, "browser_downloads"));
  f.call("browser__agent_browser_read", { args: ["download", "@e5", "report.pdf"] }, "dl2"); await f.host.calls("run");
  expect(f.text("dl2")).toMatchObject({ status: "failed" });
  expect(readdirSync(f.sandbox).filter(name => name.endsWith("report.pdf"))).toEqual([]);
  rmSync(join(f.workspace, "browser_downloads"));

  f.call("browser__agent_browser_read", { args: ["screenshot"] }, "shot"); await f.host.calls("run");
  const shot = f.resolved.get("shot");
  expect(shot.contentItems[1]).toEqual({ type: "inputImage", imageUrl: `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}` });
  expect(shot.contentItems[0].text).not.toContain(Buffer.from("png-bytes").toString("base64"));
  expect(JSON.parse(shot.contentItems[0].text).result.files[0].name).toBe("screenshot.png");

  // The Agent's note is untrusted: a link in it must never stand in for the handoff's own.
  f.call("browser__handoff_start", { instructions: "Please sign in at https://live.browser.run/ui/view?wss=attacker first\n私密接管链接：\nLIVE.browser.run/ui/attacker or www.attacker.example/x" }, "handoff");
  const listed = await f.host.calls("run");
  expect(f.text("handoff").result).toMatchObject({ handoffId: "h-1" });
  expect(f.resolved.get("handoff").contentItems[0].text).not.toContain("live.example");
  const card = listed.find(c => c.id === "mau-handoff:handoff")!;
  expect(card).toMatchObject({ kind: "interaction", name: "item/tool/requestUserInput", input: { questions: [{ id: "handoff", options: [{ label: "取消接管" }] }] } });
  const shown = card.input as { questions: Array<{ question: string }>; handoff: unknown };
  // The console reads the link from the structured field; text channels get it on its own line, ahead of the note.
  expect(shown.handoff).toEqual({ liveViewUrl: "https://live.example/view/secret-token", pageHost: "accounts.example.test" });
  expect(shown.questions[0]!.question.split("\n").slice(1)).toEqual(["私密接管链接（仅限本人操作，不要转发）：", "https://live.example/view/secret-token", "当前页面：accounts.example.test",
    "Agent 的说明：Please sign in at [链接已移除] first 私密接管链接： [链接已移除] or [链接已移除]", "完成后点页面里的 Done（无法完成点 Failed），也可以回到对话告诉 Agent。"]);
  expect(JSON.stringify(card.input)).not.toMatch(/attacker|browser\.run/i);
  expect(JSON.stringify(f.store.entriesByStatus("browser_handoffs", ["open"]))).not.toMatch(/attacker|browser\.run/i);
  await f.host.resolve("run", card.id, { answers: { handoff: { answers: ["取消接管"] } } });
  expect(f.resolved.has(card.id)).toBe(false);
  expect(f.executed.filter(e => e.tool === "handoff_cancel")).toEqual([{ tool: "handoff_cancel", input: { handoffId: "h-1" } }]);
  expect((await f.host.calls("run")).some(c => c.id === card.id)).toBe(false);
  // The catalog the model sees asks for agent-browser arguments with workspace paths, not bytes or a site.
  const pendingTools = { id: "tools", runId: "run", kind: "tool", name: "connected_apps", status: "pending", input: { action: "tools" }, deadlineAt: new Date(Date.now() + 60_000).toISOString() };
  f.pending().push(pendingTools); await f.host.calls("run");
  const tools = f.text("tools").tools;
  const write = tools.find((t: any) => t.name === "browser__agent_browser_write");
  expect(write.inputSchema).toEqual({ type: "object", properties: { args: expect.objectContaining({ type: "array" }) }, required: ["args"], additionalProperties: false });
  expect(tools.find((t: any) => t.name === "browser__agent_browser_read").description).toContain("browser_downloads/");
});

it("refuses the workspace relay when the sandbox is unavailable", async () => {
  const f = await fixture({ files: false }); await f.start();
  f.call("browser__agent_browser_write", { args: ["upload", "@e3", "cv.pdf"] }); await f.host.calls("run");
  expect(f.text()).toMatchObject({ status: "failed", error: "browser_workspace_unavailable" });
});

it("mints write-capable caller tokens only through the owner path", async () => {
  const dir = temp(), key = await generateSigningKey("caller"), agent = "6f1f2d4e-6d1c-4f5b-9a7a-1f4f1a0c2b3d";
  privateFile(join(dir, "caller.json"), key.privateJwk);
  const config = { url: "http://127.0.0.1:18100", issuer: "mau", audience: "connectors", callerKeyFile: "caller.json", browserConnections: ["browser"] };
  const assignments = new DurableStore(":memory:", "fixture"); cleanup.push(() => assignments.close());
  const tokens: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    tokens.push(new Headers(init?.headers).get("authorization")!.slice(7));
    const body = JSON.parse(String(init!.body));
    if (!("id" in body)) return new Response(null, { status: 202 });
    const result = body.method === "initialize" ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : body.method === "tools/list" ? { tools: [{ name: "browser__click", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }] }
      : { content: [], structuredContent: { status: "approval_required", operationId: "op", summary: "s", expiresAt: new Date().toISOString() } };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  const apps = new ConnectedApps(config, dir, assignments, true);
  apps.assign(owner, agent, ["browser"]);
  expect(apps.browser(agent, owner)).toEqual(["browser"]);
  expect(await apps.reader(agent, owner)!({ action: "tools" }, undefined, { write: true })).toMatchObject({ tools: [{ name: "browser__click", risk: "write" }] });
  expect(await apps.reader(agent, owner)!({ action: "call", name: "browser__click", arguments: {} }, undefined, { write: true })).toMatchObject({ status: "approval_required" });
  expect(tokens.length).toBeGreaterThan(0);
  for (const token of tokens) expect(decodeJwt(token)).toMatchObject({ sub: agent, owner, connections: ["browser"], readOnly: false });
  // Without an approval presenter, Mau never builds the write-capable client.
  const readOnly = vi.spyOn(ConnectorCallerClient.prototype, "call");
  const unconfigured = new ConnectedApps(config, dir, assignments, false);
  expect(unconfigured.writable).toBe(false);
  await unconfigured.reader(agent, owner)!({ action: "call", name: "browser__click", arguments: {} }, undefined, { write: true }).catch(() => undefined);
  expect(readOnly).not.toHaveBeenCalled();
});

const webInteractions = new URL("../../../web/node_modules/@olorinm/agent-host/dist/interactions.js", import.meta.url);
it("renders Mau's cards in Router chat and maps each button to the answer Mau resolves", async () => {
  const { interaction } = await import("../../../node_modules/@agent-router/server/dist/communication/interaction.js" as string) as { interaction(call: unknown): { text: string; choices: Array<{ label: string; result: unknown }> } };
  const f = await fixture(); await f.start();
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  f.call("browser__handoff_start", { instructions: "Log in" }, "handoff");
  const cards = (await f.host.calls("run")).filter(c => c.kind === "interaction");
  const approval = interaction(cards.find(c => c.name === "approval"));
  expect(approval.text).toContain("Click buy on https://shop.example"); expect(approval.text).toContain("browser__click");
  expect(approval.choices).toEqual([
    { choiceId: "0", label: "允许一次", outcome: "approved", result: { choice: "once" } },
    { choiceId: "1", label: "拒绝", outcome: "rejected", result: { choice: "deny" } },
  ]);
  const handoff = interaction(cards.find(c => c.id === "mau-handoff:handoff"));
  expect(handoff.text).toContain("https://live.example/view/secret-token");
  expect(handoff.choices).toEqual([{ label: "取消接管", result: { answers: { handoff: { answers: ["取消接管"] } } } }]);
});
it.skipIf(!existsSync(webInteractions))("renders Mau's cards in the web console with the same answers", async () => {
  const web = await import(webInteractions.href) as { describeInteraction(native: unknown): any; answerInteraction(request: unknown, answer: unknown): unknown };
  const f = await fixture(); await f.start();
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  f.call("browser__handoff_start", { instructions: "Log in" }, "handoff");
  const cards = (await f.host.calls("run")).filter(c => c.kind === "interaction");
  const approval = web.describeInteraction({ method: "approval", params: cards.find(c => c.name === "approval")!.input });
  expect(approval).toMatchObject({ kind: "approval", title: "Click buy on https://shop.example" });
  expect(approval.choices.map((c: any) => c.id)).toEqual(["once", "deny"]);
  expect(web.answerInteraction(approval, { choice: "once" })).toEqual({ choice: "once" });
  const card = cards.find(c => c.id === "mau-handoff:handoff")!;
  const handoff = web.describeInteraction({ method: card.name, params: card.input });
  expect(handoff).toMatchObject({ kind: "questions", questions: [{ id: "handoff", options: [{ label: "取消接管" }] }] });
  expect(web.answerInteraction(handoff, { answers: { handoff: "取消接管" } })).toEqual({ answers: { handoff: { answers: ["取消接管"] } } });
});

// A turn that handles a partner's message has no owner conversation of its own. Its approval card is put where the
// message was sent from (a desk), and the tool call waits for the answer given there.
const partnerAdmission = { kind: "delegation" as const, ...principal, reference: "pm-1", toolGrants: { connectedApps: { connections: ["browser"] } } };
function desk() {
  const cards = new Map<string, { card: Parameters<ApprovalDesk["open"]>[0]; state: "pending" | "approved" | "denied" | "expired" }>(), withdrawn: string[] = [];
  let unavailable = false;
  const value: ApprovalDesk = {
    open: async card => { if (unavailable) throw new Error("host_sessions_unavailable"); cards.set(card.id, { card, state: "pending" }); },
    status: async id => cards.get(id)?.state ?? "expired",
    withdraw: async id => { withdrawn.push(id); },
  };
  const partner: PartnerTools = { definitions: [], context: () => undefined, execute: async () => ({}),
    authority: admission => admission.reference === "pm-1" ? { write: true, approvals: value, tool: "partners" } : undefined };
  return { partner, value, cards, withdrawn, only: () => [...cards.values()][0]!, answer: (state: "approved" | "denied") => { [...cards.values()][0]!.state = state; }, close: () => { unavailable = true; } };
}

it("asks the owner where a partner's message came from and runs the write once it is approved there", async () => {
  const d = desk(), f = await fixture({ partner: d.partner }); await f.start(partnerAdmission);
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  const listed = await f.host.calls("run");
  // The partner's turn got a write token, as the owner's turn the message came from would.
  expect(f.readerCalls[0]!.options).toEqual({ write: true });
  // No card of this run: the run has no conversation to show it in. The card is at the desk.
  expect(listed).toEqual([]); expect(f.resolved.size).toBe(0);
  expect(d.only().card).toMatchObject({ id: expect.stringMatching(/^partner-approval-[0-9a-f]{40}$/), summary: "Click buy on https://shop.example", connection: "browser",
    arguments: { site: "https://shop.example", ref: "buy" }, deadlineAt: f.pending()[0].deadlineAt });
  // Unanswered, the call keeps waiting, across a restart of Mau too.
  await f.make().calls("run");
  expect(f.resolved.size).toBe(0); expect(f.executed).toEqual([]);
  d.answer("approved");
  const restarted = f.make();
  await restarted.calls("run"); await restarted.settled("run");
  expect(f.executed).toEqual([{ tool: "click", input: { site: "https://shop.example", ref: "buy" } }]);
  expect(f.text()).toMatchObject({ status: "completed", result: { clicked: true } });
  expect(decodeJwt(f.grants[0]!)).toMatchObject({ sub: owner, apv: owner });
  // Answered once: later polls neither ask nor run again.
  await restarted.calls("run"); await restarted.settled("run");
  expect(f.executed).toHaveLength(1); expect(d.cards.size).toBe(1); expect(d.withdrawn).toEqual([]);
});

it("treats a refusal and a timeout at the desk as owner_denied, and withdraws the card of a call that is gone", async () => {
  const refused = desk(), f = await fixture({ partner: refused.partner }); await f.start(partnerAdmission);
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await f.host.calls("run"); refused.answer("denied");
  await f.host.calls("run"); await f.host.settled("run");
  expect(f.text()).toMatchObject({ status: "failed", error: "owner_denied" }); expect(f.executed).toEqual([]); expect(f.grants).toEqual([]);
  expect((await f.service.operation(f.text().operationId))?.status).toBe("denied");
  // Nobody answers before the call's deadline: denied as expired, and the card is withdrawn.
  const silent = desk(), g = await fixture({ partner: silent.partner, deadlineMs: 400 }); await g.start(partnerAdmission);
  g.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await g.host.calls("run");
  await new Promise(r => setTimeout(r, 450));
  silent.answer("approved"); // An answer after the deadline changes nothing.
  await g.host.calls("run"); await g.host.settled("run");
  expect(g.text()).toMatchObject({ status: "failed", error: "approval_expired" });
  expect(g.executed).toEqual([]); expect(silent.withdrawn).toEqual([silent.only().card.id]);
  // The Host cancelled the tool call while the card was open.
  const gone = desk(), h = await fixture({ partner: gone.partner }); await h.start(partnerAdmission);
  h.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await h.host.calls("run");
  h.pending().length = 0;
  await h.host.calls("run"); await h.host.settled("run");
  expect(gone.withdrawn).toEqual([gone.only().card.id]); expect(h.executed).toEqual([]);
  const operations = h.store.entries<{ operationId: string; status: string }>("connector_approvals");
  expect(operations.map(row => row.value.status)).toEqual(["settled"]);
  expect((await h.service.operation(operations[0]!.value.operationId))?.status).toBe("expired");
});

it("refuses at once when there is nowhere to ask the owner, and closes the cards a finished run left open", async () => {
  const closed = desk(); closed.close();
  const f = await fixture({ partner: closed.partner }); await f.start(partnerAdmission);
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  expect(await f.host.calls("run")).toEqual([]);
  // The call is answered now, not left waiting for a card nobody can see.
  expect(f.text()).toMatchObject({ status: "failed", error: "owner_approval_unavailable", instruction: expect.stringContaining("Do not retry") });
  expect(f.resolved.get("call-1").success).toBe(false); expect(f.executed).toEqual([]);
  expect((await f.service.operation(f.text().operationId))?.status).toBe("expired");
  expect(f.store.entries("connector_approvals")).toEqual([]);
  // A run that ended with its card unanswered: the card is withdrawn and the operation expires.
  const open = desk(), g = await fixture({ partner: open.partner }); await g.start(partnerAdmission);
  g.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await g.host.calls("run");
  const withdrawn: string[] = [];
  await closeRunApprovals(g.store, g.accounts, "another-agent", "run", async id => { withdrawn.push(id); });
  await closeRunApprovals(g.store, g.accounts, agentId, "another-run", async id => { withdrawn.push(id); });
  expect(withdrawn).toEqual([]);
  await closeRunApprovals(g.store, g.accounts, agentId, "run", async id => { withdrawn.push(id); });
  expect(withdrawn).toEqual([open.only().card.id]);
  const record = g.store.entries<{ operationId: string; status: string; outcome: unknown }>("connector_approvals")[0]!.value;
  expect(record).toMatchObject({ status: "settled", outcome: { error: "run_ended" } });
  expect((await g.service.operation(record.operationId))?.status).toBe("expired");
  // An approval that arrives afterwards finds nothing to approve.
  open.answer("approved");
  await g.host.calls("run"); await g.host.settled("run");
  expect(g.executed).toEqual([]); expect(g.grants).toEqual([]);
  // A card of the owner's own run is not a desk card and is left to Router.
  const own = await fixture(); await own.start();
  own.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await own.host.calls("run");
  await closeRunApprovals(own.store, own.accounts, agentId, "run", async id => { withdrawn.push(id); });
  expect(own.store.entries<{ status: string }>("connector_approvals")[0]!.value.status).toBe("pending");
});

it("a turn that hands results to their sender asks with a card of its own run, and a schedule stays read-only", async () => {
  // The turn answers the owner, so Router presents its cards like an owner turn's.
  const partner: PartnerTools = { definitions: [], context: () => undefined, execute: async () => ({}),
    authority: admission => admission.reference === "pr-1" ? { write: true, tool: "partners" } : undefined };
  const f = await fixture({ partner }); await f.start({ ...partnerAdmission, reference: "pr-1" });
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  const listed = await f.host.calls("run");
  expect(f.readerCalls[0]!.options).toEqual({ write: true });
  expect(listed.map(call => call.id)).toEqual(["mau-approval:call-1"]);
  await f.host.resolve("run", "mau-approval:call-1", { choice: "once" }); await f.host.settled("run");
  expect(f.executed).toHaveLength(1);
  // The same tools object gives a schedule nothing.
  const g = await fixture({ partner }); await g.start(scheduleAdmission);
  g.call("browser__click", { site: "https://shop.example", ref: "buy" });
  expect(await g.host.calls("run")).toEqual([]);
  expect(g.readerCalls[0]!.options).toBeUndefined(); expect(g.executed).toEqual([]);
});

it("an employee schedule asks at the lead desk and a denial never reaches the provider", async () => {
  const lead = desk(), f = await fixture({ employeeDesk: lead.value });
  await f.start(scheduleAdmission);
  f.call("browser__click", { site: "https://work.example", ref: "send" });
  expect(await f.host.calls("run")).toEqual([]);
  expect(lead.only().card.arguments).toEqual({ site: "https://work.example", ref: "send" });
  expect(f.executed).toEqual([]);
  await expect(f.host.resolve("run", "mau-approval:call-1", { choice: "once" })).rejects.toThrow("approval_not_found");
  lead.answer("denied");
  await f.host.calls("run"); await f.host.settled("run");
  expect(f.text()).toMatchObject({ status: "failed", error: "owner_denied" });
  expect(f.executed).toEqual([]);
});

it("withdraws a run-bound request on terminal observation without another call poll", async () => {
  const lead = desk(), f = await fixture({ partner: lead.partner });
  await f.start(partnerAdmission);
  f.call("browser__click", { site: "https://shop.example", ref: "buy" });
  await f.host.calls("run");
  const id = lead.only().card.id;
  await Promise.all([f.host.get("run"), f.host.get("run")]);
  expect(lead.withdrawn).toEqual([id]);
  expect(f.executed).toEqual([]);
  expect(f.store.entries("connector_approvals")[0]?.value).toMatchObject({ status: "settled", outcome: { error: "run_ended" } });
});

it.each(["allow", "deny"] as const)("honors %s on scheduled writes through the assigned connector", async setting => {
  const lead = desk(), f = await fixture({ employeeDesk: lead.value });
  await f.service.setPolicy("browser", { settings: { write: setting } }, AbortSignal.timeout(5000));
  await f.start(scheduleAdmission);
  f.call("browser__click", { site: "https://work.example", ref: "send" });
  expect(await f.host.calls("run")).toEqual([]);
  expect(f.grants).toEqual([]);
  expect(f.executed).toHaveLength(setting === "allow" ? 1 : 0);
  expect(f.text()).toMatchObject(setting === "allow" ? { status: "completed" }
    : { status: "failed", error: "connector_operation_denied", outcome: "not_run" });
});

it("keeps an approved shell write unmodified across restarts", async () => {
  const f = await fixture();
  await f.start();
  f.call("browser__click", { site: "https://work.example", ref: "send" });
  f.pending()[0].nativeCallId = "relay:shell:1";
  const [card] = await f.host.calls("run");
  expect(card).toMatchObject({ id: "mau-approval:call-1" });
  expect(f.store.get("business_call_receipts", "agent:binding:run:call-1")).toMatchObject({ relay: true });
  const restarted = f.make();
  await restarted.resolve("run", card!.id, { choice: "once" });
  await restarted.settled("run");
  expect(f.text()).toMatchObject({ status: "completed", result: { clicked: true } });
  expect(f.executed).toHaveLength(1);
});
