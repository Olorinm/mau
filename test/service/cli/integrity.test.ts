import { it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Prices, pack, unpack, download, type Catalog } from "../../../src/pricing.js";
import { UsageStore } from "../../../src/usage.js";
import { runContextTokens, emptyMeasurement } from "../../../src/context-size.js";
import { DurableStore } from "../../../src/store.js";
import { SessionHistory } from "../../../src/session-history.js";
import { CompletedTurns } from "../../../src/completed-turns.js";
import { patchPreferences, recruitmentMode } from "../../../src/preferences.js";
import type { WorkSessions } from "@agent-router/server";
import { createActivityModel } from "../../../web/ui/src/pages/process/activity-model";
import { projectHostMessage } from "../../../web/ui/src/agent-host-message";

const catalog: Catalog = {
  version: 1,
  fetchedAt: 10,
  checkedAt: 11,
  etag: 'W/"fixture"',
  rows: [
    [
      "a",
      "model",
      {
        input: 1,
        output: 2,
        cache_read: 0.1,
        cache_write: 2,
        tiers: [{ tier: { type: "context", size: 100 }, input: 2, output: 3, cache_read: 1, cache_write: 4 }],
      },
      { context: 4096 },
    ],
    ["b", "model", { input: 4, output: 6 }, null],
    ["c", "free", { input: 0, output: 0 }, null],
  ],
};
const call = { id: "r", model: "model", provider: "a", input: 70, cached: 20, cacheWrite: 10, output: 5 };
const at = Date.now();
const turn = {
  owner: "owner",
  agentId: "agent",
  sessionId: "topic",
  main: true,
  runId: "run",
  at,
  durationMs: 20,
  ...emptyMeasurement(),
};

it("matches exact provider and model, applies each context tier per request and distinguishes free, missing, ambiguous and direct costs", () => {
  const prices = new Prices(undefined, unpack(pack(catalog)));
  expect(prices.quote(call)?.amount).toBeCloseTo(102 / 1e6, 10);
  expect(prices.quote({ ...call, input: 71 })?.amount).toBeCloseTo(217 / 1e6, 10);
  expect(prices.quote({ ...call, aggregate: true })).toBeUndefined();
  expect(prices.quote({ ...call, provider: undefined })).toBeUndefined();
  expect(prices.quote({ ...call, provider: "b" })).toBeUndefined();
  expect(prices.quote({ ...call, provider: "a", cacheWrite: undefined })).toBeUndefined();
  expect(prices.quote({ ...call, provider: "c", model: "free", cached: 0, cacheWrite: 0 })?.amount).toBe(0);
  expect(prices.quote({ id: "run", costUsd: 0.06 })).toEqual({ origin: "reported", amount: 0.06 });
  expect(prices.quote({ id: "run", costUsd: -10 })).toBeUndefined();
});
it("bundles real model limits, retains checked dates separately, shares the flight, and keeps a working disk snapshot after bad responses", async () => {
  expect(new Prices().catalog?.rows.some((r) => r[3]?.context)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "prices-"));
  try {
    const prices = new Prices(dir, catalog),
      signal = new AbortController().signal;
    const request = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe("https://models.dev/api.json");
      expect(init?.headers).toEqual({ "If-None-Match": catalog.etag });
      return new Response(null, { status: 304 });
    });
    await Promise.all([prices.refresh(signal, request), prices.refresh(signal, request)]);
    await prices.refresh(signal, request);
    expect(request).toHaveBeenCalledTimes(1);
    const loaded = new Prices(dir, catalog);
    expect(loaded.catalog).toEqual({ ...catalog, checkedAt: expect.any(Number) });
    expect(loaded.catalog!.checkedAt).toBeGreaterThan(11);
    const file = join(dir, "pricing", "catalog.gz"),
      bytes = readFileSync(file);
    loaded.catalog!.checkedAt = 0;
    await loaded.refresh(signal, async () => new Response('{"a":{"models":{"bad":{"cost":{"input":-1,"output":0}}}}}'));
    expect(readFileSync(file)).toEqual(bytes);
    expect(loaded.quote(call)).toBeDefined();
    await expect(download(undefined, signal, async () => new Response("{}"))).rejects.toThrow();
    await expect(download(undefined, signal, async () => new Response(new Uint8Array(32 * 1024 ** 2 + 1)))).rejects.toThrow(
      "prices_oversize",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
it("upgrades legacy aggregates once and separates zero context from a new unreported window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "migration-")),
    path = join(dir, "usage.sqlite");
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE turns(owner TEXT,agentId TEXT,runId TEXT,sessionId TEXT,topic TEXT,main INTEGER,at INTEGER,durationMs INTEGER,input INTEGER,cached INTEGER,output INTEGER,measured INTEGER,context INTEGER,capacity INTEGER,peak INTEGER,native TEXT,PRIMARY KEY(owner,agentId,runId)) WITHOUT ROWID",
  );
  db.prepare("INSERT INTO turns VALUES('owner','agent','old','topic','topic',1,?,100,99,9,3,1,128,400,200,NULL)").run(
    at - 1000,
  );
  db.close();
  let usage = new UsageStore(path, undefined, new Prices(undefined, catalog));
  try {
    expect(usage.session("owner", "agent")).toMatchObject({
      input: 99,
      pricing: { amount: null },
      coverage: { partial: 1 },
    });
    for (const state of ["pending", "failed"] as const) usage.record({ ...turn, state });
    usage.record({
      ...turn,
      measured: true,
      input: 70,
      cached: 20,
      cacheWrite: 10,
      output: 5,
      context: 0,
      capacity: 100,
      calls: [call],
    });
    expect(usage.session("owner", "agent")).toMatchObject({
      input: 169,
      context: 0,
      capacity: 100,
      pricing: { priced: 1, unpriced: 1 },
    });
    expect(usage.session("owner", "agent", undefined, "topic.w2")?.context).toBeUndefined();
    await usage.close();
    usage = new UsageStore(path, undefined, new Prices(undefined, catalog));
    const r = await usage.report("owner", "7d", "mau", at);
    expect(r.buckets).toHaveLength(7);
    expect(r.buckets.every((b) => new Date(b.at).getHours() === 0)).toBe(true);
    expect(r.buckets.slice(0, -1).every((b) => !b.observed)).toBe(true);
    expect(r.team.turns).toBe(2);
    expect(r.models).toHaveLength(2);
  } finally {
    await usage.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
it("scans Claude, Pi and AGY checkpoints separately without including a second copy of a managed session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scans-"));
  const usage = new UsageStore(":memory:", dir, new Prices(undefined, catalog));
  try {
    const rows = (folder: string, ...data: unknown[]) => {
      const path = join(dir, folder);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "transcript.jsonl"), data.map((v) => JSON.stringify(v)).join("\n") + "\n");
    };
    const timestamp = new Date(at).toISOString(),
      message = {
        role: "assistant",
        id: "c",
        model: "model",
        provider: "a",
        usage: { input_tokens: 8, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 3 },
      };
    rows(
      ".claude/projects/one",
      { type: "assistant", sessionId: "native", timestamp, message },
      { type: "assistant", sessionId: "native", timestamp, message },
    );
    rows(
      ".pi/agent/sessions",
      { type: "session", id: "pi" },
      {
        type: "message",
        id: "p",
        timestamp,
        message: { ...message, usage: { input: 100, cacheRead: 20, cacheWrite: 2, output: 4 } },
      },
    );
    rows(".gemini/antigravity/brain/one/.system_generated/logs", {
      type: "CHECKPOINT",
      created_at: timestamp,
      input_tokens: 30,
      output_tokens: 2,
      step_index: 0,
    });
    const report = await usage.report("owner", "24h", "all", at);
    expect(report.team.turns).toBe(0);
    expect(report.tools.map((t) => t.input)).toEqual([0, 8, 100, 30, 0]);
    usage.record({ ...turn, thread: "native" });
    expect((await usage.report("owner", "24h", "all", at)).tools[1]!.models).toEqual([]);
  } finally {
    await usage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("deduplicates projected native responses, preserving both models and the total USD receipt", async () => {
  const response = {
    type: "usage",
    scope: "response",
    responseId: "one",
    model: "m",
    inputTokens: 15,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 4,
    outputTokens: 6,
  };
  const events = [
    response,
    response,
    { ...response, responseId: "two", model: "n" },
    { ...response, responseId: "child", parentCallId: "tool" },
    { type: "usage", scope: "turn", inputTokens: 30, outputTokens: 12, costUsd: 0.4 },
  ];
  let result;
  await runContextTokens(
    { events: async () => ({ events: events.map((event) => ({ event })), hasMore: false, cursor: 1 }) },
    "r",
    undefined,
    (m) => {
      result = m;
    },
  );
  expect(result).toMatchObject({ input: 30, cacheWrite: 8, reportedUsd: 0.4, calls: [{ model: "m" }, { model: "n" }] });
});
it("purges the chat, FTS, aliases and queued copies, fences replay and keeps the next window and other scopes", () => {
  const store = new DurableStore(":memory:", "purge");
  const history = new SessionHistory(store, () => {});
  try {
    const admission = { owner: "alice", agentId: "a" };
    store.set("employee_session_aliases", JSON.stringify(["alice", "a", "host"]), "chat.w2");
    store.set("employee_completed_turns", "q", { sessionId: "host", admission, status: "queued", input: "erase_me" });
    for (const session of ["chat", "chat.w2", "host", "other"]) history.append("alice", "a", session, "r:user", "erase_me");
    history.append("bob", "a", "chat", "r:user", "erase_me");
    history.purge("alice", "a", "chat", 2, []);
    history.purge("alice", "a", "chat", 2, []);
    expect(store.get("employee_completed_turns", "q")).toBeUndefined();
    for (const session of ["chat", "chat.w2", "host", "chat.w3"])
      history.append("alice", "a", session, "r:user", "erase_me");
    expect(history.search("alice", "a", { query: "erase_me" }).data).toHaveLength(2);
    expect(history.search("bob", "a", { query: "erase_me" }).data).toHaveLength(1);
    expect(
      store.db.prepare("SELECT count(*) n FROM memory_history_fts WHERE memory_history_fts MATCH 'erase'").get()?.n,
    ).toBe(3);
  } finally {
    store.close();
  }
});
it("retries failed usage independently, never indexes a failed answer and respects an explicit permission override", async () => {
  const store = new DurableStore(":memory:", "jobs"),
    history = new SessionHistory(store, () => {});
  const source = async () =>
    ({ sessionForRun: () => ({ sessionId: "public", taskId: "task" }) }) as unknown as WorkSessions;
  const used = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
  const queue = new CompletedTurns(store, history, source, used);
  try {
    patchPreferences(store, "alice", { version: 0, changes: { "partners.defaultPermissionMode": "ask" } }, true);
    expect(recruitmentMode(store, "alice")).toBe("ask");
    expect(recruitmentMode(store, "alice", "default")).toBe("default");
    queue.enqueue({
      admission: { owner: "alice", agentId: "agent", kind: "owner", reference: "q" },
      sessionId: "h",
      runId: "run",
      outcome: "failed",
      sessionKey: "q",
      input: "secret",
      answer: "secret",
    });
    await queue.tick();
    const [{ id, value }] = store.entries<object>("usage_jobs");
    store.set("usage_jobs", id, { ...value, next: 0 });
    await queue.tick();
    await queue.tick();
    expect(used).toHaveBeenCalledTimes(2);
    expect(history.search("alice", "agent", { query: "secret" }).data).toHaveLength(0);
    expect(store.entries("usage_jobs")).toHaveLength(0);
  } finally {
    await queue.close();
    store.close();
  }
});
it.each([
  ["started", {}, "interrupted"],
  ["finished", { rawOutput: { exit_code: 3 } }, "error"],
  ["finished", { status: "unknown" }, "incomplete"],
])("retains the read status for %s %j independently of the activity labels", (phase, native, expected) => {
  const parts = projectHostMessage([
    { type: "native.tool", runId: "r", tool: "Read", phase, callId: "c", native },
  ] as never).filter((p) => p.type === "tool");
  const model = createActivityModel((k) => k),
    items = model.buildActivityItems(parts);
  expect(items.length).toBe(1);
  expect(model.activityItemStatus(items[0]!)).toBe(expected);
  expect(model.activityItemTitle(items[0]!)).toMatch(/^activity\.readPrefix /);
  expect(model.stageTitle(items)).toBe("activity.stage.read");
  expect(model.summarizeActivityItems(items)).toBe("activity.exploredFiles");
});
