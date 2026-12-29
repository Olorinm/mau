import { afterEach, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Prices, type UsageCall } from "../../../src/pricing.js";
import { UsageStore, type UsageTurn } from "../../../src/usage.js";
import { backfill } from "../../../src/usage-backfill.js";
import { enrich } from "../../../src/usage-metadata.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const thread = "00000000-0000-0000-0000-000000000001";
const at = Date.parse("2026-01-01T00:01:00Z");
const timestamp = new Date(at - 5000).toISOString();
const high = "gemini-4-neon-high";
function fixture(kernel = "codex") {
  const home = mkdtempSync(join(tmpdir(), "usage-test-"));
  homes.push(home);
  const dir =
    kernel === "codex"
      ? join(home, ".codex", "sessions", "2026", "01", "01")
      : join(home, ".gemini", "antigravity-cli", "brain", thread, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, kernel === "codex" ? "rollout-test-" + thread + ".jsonl" : "transcript.jsonl");
  const call: UsageCall = {
    id: "1",
    input: 15,
    cached: 20,
    cacheWrite: 0,
    output: 3,
    reasoning: 1,
    ...(kernel === "agy" && { aggregate: true }),
  };
  const turn: UsageTurn = {
    owner: "o",
    agentId: "a",
    runId: "r",
    sessionId: "s",
    main: true,
    kernel,
    thread,
    at,
    durationMs: 10000,
    peak: 35,
    measured: true,
    input: 15,
    cached: 20,
    cacheWrite: 0,
    output: 3,
    calls: [call],
  };
  function write(...rows: unknown[]) {
    if (kernel === "codex")
      rows.unshift({
        type: "session_meta",
        payload: { id: thread, originator: "agent_host", model_provider: "openai" },
      });
    writeFileSync(log, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  }
  return { home, call, turn, write, log };
}
const response = (id: string, overrides = {}) => ({
  type: "token_usage_record",
  timestamp,
  payload: {
    thread_id: thread,
    turn_id: "t",
    response_id: id,
    model: "m",
    usage: { input_tokens: 35, cached_input_tokens: 20, output_tokens: 3, reasoning_output_tokens: 1 },
    ...overrides,
  },
});
const step = (index: number, overrides = {}) => ({
  type: "PLANNER_RESPONSE",
  step_index: index,
  created_at: timestamp,
  model: high,
  input_tokens: 15,
  cache_read_tokens: 20,
  output_tokens: 3,
  ...overrides,
});

it("waits for a late response and ignores children, other turns and earlier sessions", async () => {
  const { home, turn, write, call } = fixture();
  turn.nativeTurn = "t";
  const before = { ...call };
  setTimeout(
    () =>
      write(
        response("a", { thread_id: "child" }),
        response("b", { turn_id: "previous" }),
        { ...response("c"), timestamp: new Date(at - 60000).toISOString() },
        response("d"),
      ),
    10,
  );
  await enrich(home, turn, [50]);
  expect(call).toEqual({ ...before, model: "m", provider: "openai" });
});
it("rejects ambiguous signatures, reused responses, conflicting evidence and missing logs", async () => {
  const { home, turn, write, call } = fixture();
  await enrich(home, turn, []);
  write(response("a"), response("b"));
  await enrich(home, turn, []);
  expect(call.model).toBeUndefined();
  write(response("a"));
  turn.calls!.push({ ...call, id: "2" });
  await enrich(home, turn, []);
  expect(call.model).toBeUndefined();
  turn.calls!.pop();
  call.model = "different";
  await enrich(home, turn, []);
  expect(call.provider).toBeUndefined();
});
it("matches a unique contiguous aggregate and skips mixed, unknown or ambiguous steps", async () => {
  const { home, turn, write, call } = fixture("agy");
  const first = step(2, { input_tokens: 10, cache_read_tokens: 15, output_tokens: 2 });
  const last = step(3, { input_tokens: 5, cache_read_tokens: 5, output_tokens: 1 });
  for (const extra of [{ model: "other" }, { model: undefined, type: "CHECKPOINT" }]) {
    write(first, { ...last, ...extra });
    await enrich(home, turn, []);
    expect(call.model).toBeUndefined();
  }
  write(step(1), first, last);
  await enrich(home, turn, []);
  expect(call.model).toBeUndefined();
  write(step(1, { input_tokens: 100 }), first, last);
  await enrich(home, turn, []);
  expect(call).toMatchObject({ provider: "google", model: high, input: 15, cached: 20, output: 3 });
});
it("prices only confirmed Google aliases and keeps the observed model", () => {
  const prices = new Prices(undefined, {
    version: 1,
    fetchedAt: 1,
    checkedAt: 1,
    rows: [
      ["google", "gemini-4-neon", { input: 1, output: 2, cache_read: 0.5 }, null],
      ["other", "gemini-4-neon", { input: 3, output: 4, cache_read: 0.5 }, null],
    ],
  });
  const { call } = fixture("agy");
  for (const model of [high, "gemini-4-neon-xhigh"]) {
    const c = { ...call, model, provider: "google" };
    expect(prices.quote(c)?.amount).toBeCloseTo(31 / 1e6, 10);
    expect(c.model).toBe(model);
    expect(prices.quote({ ...c, provider: "other" })).toBeUndefined();
  }
  expect(prices.quote({ ...call, model: "gemini-4-neon-medium", provider: "google" })).toBeUndefined();
});
it("backs up, invalidates a live meter, replays idempotently and reverses only the batch", async () => {
  const { home, turn, write } = fixture("agy");
  write(step(1));
  const path = join(home, "usage.sqlite"),
    options = { backupDir: join(home, "backups"), dryRun: false };
  const store = new UsageStore(
    path,
    undefined,
    new Prices(undefined, {
      version: 1,
      fetchedAt: 1,
      checkedAt: 1,
      rows: [["google", "gemini-4-neon", { input: 1, output: 2, cache_read: 0.5 }, null]],
    }),
  );
  try {
    store.record(turn);
    const session = () => store.session("o", "a");
    const before = session();
    expect(before?.pricing.amount).toBeNull();
    expect(await backfill(path, home, { ...options, dryRun: true })).toMatchObject({ calls: 1, turns: 1 });
    expect(session()).toEqual(before);
    const applied = await backfill(path, home, options);
    if (!("batch" in applied)) throw Error("missing_batch");
    const saved = new DatabaseSync(join(applied.batch, "usage.sqlite"), { readOnly: true });
    expect(saved.prepare("SELECT model FROM usage_calls").get()?.model).toBeNull();
    saved.close();
    expect(session()).toMatchObject({ input: 15, cached: 20, output: 3, pricing: { priced: 1 } });
    expect(await backfill(path, home, options)).toMatchObject({ calls: 0, turns: 0 });
    store.record({ ...turn, runId: "later", sessionId: "other", main: false });
    await backfill(path, home, { ...options, rollback: applied.batch });
    expect(session()).toEqual(before);
    expect((await store.report("o", "24h", "mau", at)).team.turns).toBe(2);
    await expect(backfill(path, home, { ...options, rollback: applied.batch })).rejects.toThrow("usage_changed_retry");
  } finally {
    await store.close();
  }
});

it("rejects a torn tail and preserves provider evidence from the native response", async () => {
  const { home, turn, call, write, log } = fixture();
  write(response("a"));
  appendFileSync(log, '{"type":"token_usage_record"');
  await enrich(home, turn, []);
  expect(call.model).toBeUndefined();
  write(response("a", { modelProvider: "other" }));
  await enrich(home, turn, []);
  expect(call.model).toBeUndefined();
  write(response("a"));
  call.provider = "openai";
  await enrich(home, turn, []);
  expect(call).toMatchObject({ model: "m", provider: "openai" });
});

it("uses only a unique planner mapping from the same conversation for checkpoints and cached external files", async () => {
  const { home, turn, write, call } = fixture("agy");
  const dir = join(home, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(dir);
  const planner = step(1, { input_tokens: 100 }),
    cp = step(2, { type: "CHECKPOINT", model: undefined });
  write(planner, cp);
  const store = new UsageStore(":memory:", home);
  const external = async () => (await store.report("o", "24h", "all", at)).tools.find((t) => t.source === "agy-cli")!;
  const db = new DatabaseSync(join(dir, thread + ".db"));
  try {
    expect((await external()).models).toHaveLength(2);
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER, metadata BLOB)");
    const insert = db.prepare("INSERT INTO steps VALUES(?,?,?)");
    const meta = Buffer.from([0x4a, 3, 8, 0xfc, 11]);
    insert.run(1, 15, meta);
    insert.run(2, 23, Buffer.from([0x4a, 3, 8, 0xfc]));
    await enrich(home, turn, []);
    expect(call.model).toBeUndefined();
    db.prepare("UPDATE steps SET metadata=? WHERE idx=2").run(meta);
    insert.run(3, 15, meta);
    write(planner, cp, step(3, { model: "other", input_tokens: 101 }));
    await enrich(home, turn, []);
    expect(call.model).toBeUndefined();
    write(planner, cp);
    await enrich(home, turn, []);
    expect(call).toMatchObject({ model: high, provider: "google" });
    const tool = await external();
    expect(tool.input).toBe(115);
    expect(tool.models.every((m) => m.model === high)).toBe(true);
    expect((await external()).input).toBe(115);
    // A repeated unrelated index should neither add a second charge nor
    // invalidate a checkpoint whose planner evidence is unambiguous.
    const repeated = step(4, { input_tokens: 1 });
    write(planner, cp, repeated, repeated);
    const report = await store.report("o", "24h", "all", at);
    expect(report.total.input).toBe(116);
    expect(report.buckets.flatMap((b) => b.externalModels).every((m) => m.model === high)).toBe(true);
    expect(report.buckets.at(-1)?.external.input).toBe(116);
    expect((await store.report("o", { from: "2025-11-01", to: "2025-11-02" }, "all", at)).total.input).toBe(0);
  } finally {
    db.close();
    await store.close();
  }
});

it("matches disjoint AGY details once and refuses overlap, ambiguity or a step outside the turn", async () => {
  const { home, turn, write, call } = fixture("agy");
  delete call.aggregate;
  const second = { ...call, id: "2", input: 4 };
  turn.calls!.push(second);
  write(step(1), step(2, { input_tokens: 4, created_at: new Date(at + 60000).toISOString() }));
  await enrich(home, turn, []);
  expect(second.model).toBeUndefined();
  delete call.model;
  delete call.provider;
  write(step(1, { input_tokens: 11, cache_read_tokens: 0, output_tokens: 0 }), step(2, { input_tokens: 4 }));
  await enrich(home, turn, []);
  expect(turn.calls!.every((c) => !c.model)).toBe(true);
  write(step(1), step(2, { input_tokens: 4 }));
  await enrich(home, turn, []);
  expect(turn.calls!.map((c) => c.model)).toEqual([high, high]);
});
