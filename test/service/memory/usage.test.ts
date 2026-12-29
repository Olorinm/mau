import { expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runContextTokens } from "../../../src/context-size.js";
import { UsageStore, type Measurement } from "../../../src/usage.js";

const now = Date.now();
const turn = { owner: "owner", agentId: "partner", sessionId: "ps-1.w2", runId: "one", main: false,
  input: 100, cached: 900, output: 10, durationMs: 300, at: now, peak: 550, context: 410, capacity: 2000, measured: true };

it("uses request deltas, ignores repeated totals and child threads, and keeps the last context and peak separately", async () => {
  const update = (threadId: string, inputTokens: number, totalTokens: number) => ({
    type: "native.notification", notification: { method: "thread/tokenUsage/updated", params: { threadId,
      tokenUsage: { modelContextWindow: 400000, total: { totalTokens }, last: { inputTokens, cachedInputTokens: 80, outputTokens: 5 } } } } });
  const events = [{ type: "session.bound", threadId: "own" }, update("own", 200, 100000), update("own", 200, 100000),
    { type: "usage", scope: "session", inputTokens: 100000 }, update("child", 500, 500000), update("own", 100, 100105)];
  let measured: Measurement | undefined;
  expect(await runContextTokens({ events: async () => ({ hasMore: false, cursor: 6, events: events.map(event => ({event})) }) },
    "run", undefined, data => { measured = data; })).toBe(100);
  expect(measured).toMatchObject({ input: 140, cached: 160, output: 10, context: 100, peak: 200, capacity: 400000 });
});

it("is idempotent across replay, scopes by owner and time and does not scan in Mau scope", async () => {
  const usage = new UsageStore(":memory:");
  try {
    expect(usage.record(turn)).toBe(true);
    expect(usage.record(turn)).toBe(false);
    usage.record({ ...turn, owner: "someone else" });
    usage.record({ ...turn, runId: "earlier", context: 350, at: now-86400001 });
    expect(usage.session(turn.owner, turn.agentId, "ps-1")).toMatchObject({ input: 200, context: 410, durationMs: 600 });
    expect(usage.session(turn.owner, turn.agentId)).toBeUndefined();
    expect((await usage.report("owner","24h","mau",now)).total).toMatchObject({ turns: 1, input: 100, durationMs: 300 });
    const report = await usage.report("owner","7d","all",now);
    expect(report.local).toBe(false);
    expect(report.total.turns).toBe(2);
    expect(report.topics).toMatchObject([{ peak: 550 }]);
    expect(report.buckets.reduce((sum,b) => sum+b.input,0)).toBe(2000);
  } finally { await usage.close(); }
});

it("persists byte offsets through restart and handles unchanged files, concurrent reads, incomplete lines, truncation and Mau exclusions", async () => {
  const home = mkdtempSync(join(tmpdir(), "mau-usage-"));
  const db = join(home,"usage.sqlite");
  let usage = new UsageStore(db, home);
  const inspect = new DatabaseSync(db);
  try {
    const dir = join(home,".codex","sessions","2026","01","01");
    mkdirSync(dir,{recursive:true});
    const log = join(dir,"app.jsonl");
    const stamp = new Date(now).toISOString();
    const meta = (originator: string) => JSON.stringify({type:"session_meta",payload:{originator,id:"codex"}})+"\n";
    const event = (id: string) => JSON.stringify({type:"token_usage_record",timestamp:stamp,
      payload:{thread_id:"codex",response_id:id,usage:{input_tokens:17,cached_input_tokens:12,output_tokens:1}}})+"\n";
    const first = meta("Codex Desktop")+event("中文")+event("中文");
    writeFileSync(log, first + event("two").slice(0,30));
    symlinkSync(log,join(dir,"link.jsonl"));
    writeFileSync(join(dir,"mau.jsonl"), meta("agent_host")+event("internal"));
    for (const [tool,id] of [["antigravity","ide"],["antigravity-cli","cli"],["antigravity-cli","managed"]] as const) {
      const path = join(home,".gemini",tool,"brain",id,".system_generated","logs");
      mkdirSync(path,{recursive:true});
      writeFileSync(join(path,"transcript.jsonl"), JSON.stringify({created_at: stamp,type:"PLANNER_RESPONSE",
        input_tokens: 1, cache_read_tokens: 9, output_tokens: 2, step_index: 5})+"\n");
    }
    usage.record({...turn, thread:"managed"});
    await usage.report("owner","24h","mau",now);
    expect(inspect.prepare("SELECT count(*) as n FROM files").get()?.n).toBe(0);
    const all = () => usage.report("owner","24h","all",now);
    const reports = await Promise.all([all(),all()]);
    for (const report of reports) expect(report.total).toMatchObject({input:107,cached:930,output:15,turns:1});
    const cursor = () => inspect.prepare("SELECT mtime,size,byteOffset FROM files WHERE byteOffset<size").get();
    expect(cursor()?.byteOffset).toBe(Buffer.byteLength(first));
    const old = cursor();
    expect(inspect.prepare("SELECT count(*) as n FROM files").get()?.n).toBe(5);
    await usage.close();
    usage = new UsageStore(db,home);
    await all();
    expect(cursor()).toEqual(old);
    appendFileSync(log,event("two").slice(30));
    expect((await all()).total.input).toBe(112);
    expect(cursor()).toBeUndefined();
    writeFileSync(log,meta("Codex Desktop"));
    expect((await all()).total.input).toBe(102);
    expect((await usage.report("owner","24h","mau",now)).total.input).toBe(100);
  } finally { inspect.close(); await usage.close(); rmSync(home,{recursive:true,force:true}); }
});

it("bounds inclusive local dates and buckets missing turns without creating a model", async () => {
  const usage = new UsageStore(":memory:");
  const clock = +new Date(2026, 2, 10, 12, 30);
  const midnight = +new Date(2026, 2, 9);
  try {
    for (const [i, at] of [midnight - 1, midnight, midnight + 86400000 - 1, midnight + 86400000, clock + 1].entries())
      usage.record({
        ...turn,
        runId: String(i),
        at,
        calls: [{ id: "entry", model: "m", input: 100, output: 10, cached: 900, cacheWrite: 0 }],
      });
    usage.record({ ...turn, at: midnight, measured: false, calls: [], state: "failed" });
    const report = await usage.report("owner", { from: "2026-03-09", to: "2026-03-09" }, "mau", clock);
    expect(report).toMatchObject({
      granularity: "hour",
      from: midnight,
      to: midnight + 86400000 - 1,
      team: { turns: 3, coverage: { missing: 1 } },
    });
    expect(report.buckets).toHaveLength(24);
    expect(report.models).toMatchObject([{ model: "m", input: 200 }]);
    expect(report.agents[0]!.models).toHaveLength(1);
    expect(report.buckets[0]!.models).toMatchObject([{ model: "m", cached: 900 }]);
    const days = await usage.report("owner", { from: "2026-03-09", to: "2026-03-10" }, "mau", clock);
    expect(days).toMatchObject({ granularity: "day", to: clock, team: { turns: 4 } });
    expect(days.buckets).toHaveLength(2);
    expect((await usage.report("owner", "30d", "mau", clock)).buckets).toHaveLength(30);
    expect((await usage.report("owner", { from: "2026-02-08", to: "2026-03-10" }, "mau", clock)).buckets).toHaveLength(
      31,
    );
    for (const from of ["2026-02-07", "2026-02-30", "2026-03-11", "2026-3-01", ""])
      await expect(usage.report("owner", { from, to: "2026-03-10" }, "mau", clock)).rejects.toThrow();
    await expect(usage.report("owner", { from: "2026-03-10", to: "2026-03-11" }, "mau", clock)).rejects.toThrow();
  } finally {
    await usage.close();
  }
});
