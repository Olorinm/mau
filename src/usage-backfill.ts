import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { UsageCall } from "./pricing.js";
import { metadata, type Target } from "./usage-metadata.js";

type Key = [owner: string, agent: string, run: string];
type Pair = [model: string | null, provider: string | null];
type Detail = [...Pair, fact: string];
type Change =
  | { table: "turns"; key: Key; before: Pair; after: Pair }
  | { table: "usage_calls"; key: [...Key, string]; before: Detail; after: Detail };

interface Row {
  owner: string;
  agentId: string;
  runId: string;
  entry: string;
  native: string;
  kernel: string;
  at: number;
  durationMs: number;
  model: string | null;
  provider: string | null;
  fact: string;
  turnModel: string | null;
  turnProvider: string | null;
}
interface Group extends Target {
  rows: Row[];
}

async function plan(db: DatabaseSync, home: string) {
  const groups = new Map<string, Group>();
  const rows = db.prepare(`SELECT t.owner,t.agentId,t.runId,t.native,t.kernel,t.at,t.durationMs,
    t.model turnModel,t.provider turnProvider,c.entry,c.fact,c.model,c.provider
    FROM turns t JOIN usage_calls c USING(owner,agentId,runId)
    WHERE t.kernel IN ('codex','agy') AND t.native IS NOT NULL AND t.durationMs >= 0`);
  for (const row of rows.iterate() as unknown as Iterable<Row>) {
    const { owner, agentId, runId, native, kernel, at, durationMs } = row;
    const id = JSON.stringify([owner, agentId, runId]);
    let g = groups.get(id);
    if (!g) {
      g = { native, kernel, at, durationMs, calls: [], rows: [] };
      groups.set(id, g);
    }
    const call: UsageCall = JSON.parse(row.fact);
    if ((call.model ?? null) !== row.model || (call.provider ?? null) !== row.provider || call.id !== row.entry)
      throw Error("inconsistent_usage_fact");
    g.calls.push(call);
    g.rows.push(row);
  }
  const targets = [...groups.values()];
  const changes: Change[] = [];
  const identities = await metadata(
    home,
    targets.filter((g) => g.calls.some((c) => !c.model || !c.provider)),
  );
  for (const g of targets) {
    const r = g.rows[0]!;
    const key: Key = [r.owner, r.agentId, r.runId];
    const calls = g.calls.map((c) => ({ ...c, ...identities.get(c) }));
    if (
      calls.some(
        (c) =>
          (r.turnModel && c.model && r.turnModel !== c.model) ||
          (r.turnProvider && c.provider && r.turnProvider !== c.provider),
      )
    )
      continue;
    for (const [i, c] of calls.entries()) {
      const row = g.rows[i]!;
      if (!identities.has(g.calls[i]!)) continue;
      changes.push({
        table: "usage_calls",
        key: [...key, row.entry],
        before: [row.model, row.provider, row.fact],
        after: [c.model ?? null, c.provider ?? null, JSON.stringify(c)],
      });
    }
    const { model, provider } = calls[0]!;
    if (
      model &&
      provider &&
      (!r.turnModel || !r.turnProvider) &&
      calls.every((c) => c.model === model && c.provider === provider)
    )
      changes.push({ table: "turns", key, before: [r.turnModel, r.turnProvider], after: [model, provider] });
  }
  return changes;
}

function validate(change: Change) {
  const { before, after, key, table } = change;
  const detail = table === "usage_calls";
  if (
    (!detail && table !== "turns") ||
    key.length !== (detail ? 4 : 3) ||
    before.length !== (detail ? 3 : 2) ||
    before.length !== after.length ||
    (before[0] != null && before[0] !== after[0]) ||
    (before[1] != null && before[1] !== after[1])
  )
    throw Error("invalid_metadata_change");
  if (detail) {
    const old = JSON.parse(change.before[2]),
      next = JSON.parse(change.after[2]);
    for (const [fact, pair] of [
      [old, before],
      [next, after],
    ] as const) {
      if ((fact.model ?? null) !== pair[0] || (fact.provider ?? null) !== pair[1]) throw Error("invalid_metadata_fact");
      delete fact.model;
      delete fact.provider;
    }
    if (!isDeepStrictEqual(old, next)) throw Error("non_metadata_change");
  }
}

function version(db: DatabaseSync) {
  return db.prepare("PRAGMA data_version").get()!.data_version;
}

function apply(db: DatabaseSync, changes: Change[], reverse: boolean, expected: ReturnType<typeof version>) {
  for (const change of changes) validate(change);
  // All log I/O, checks and backups happen outside the writer lock.
  const key = "owner=? AND agentId=? AND runId=?";
  const calls = db.prepare(`UPDATE usage_calls SET model=?,provider=?,fact=? WHERE ${key}
    AND entry=? AND model IS ? AND provider IS ? AND fact=?`);
  const turns = db.prepare(`UPDATE turns SET model=?,provider=? WHERE ${key} AND model IS ? AND provider IS ?`);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (version(db) !== expected) throw Error("usage_changed_retry");
    for (const { table, key, before, after } of changes) {
      const stmt = table === "turns" ? turns : calls;
      const [from, to] = reverse ? [after, before] : [before, after];
      if (stmt.run(...to, ...key, ...from).changes !== 1) throw Error("usage_changed_retry");
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export async function backfill(
  file: string,
  home: string,
  options: {
    backupDir: string;
    dryRun: boolean;
    rollback?: string;
    signal?: AbortSignal;
  },
) {
  const path = realpathSync(file);
  const db = new DatabaseSync(path, { readOnly: options.dryRun, timeout: 5000 });
  try {
    if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) throw Error("unsupported_usage_schema");
    const expected = version(db);
    let changes: Change[];
    if (options.rollback) {
      const journal = JSON.parse(readFileSync(join(options.rollback, "changes.json"), "utf8"));
      if (journal.path !== path || journal.version !== 1 || !Array.isArray(journal.changes))
        throw Error("wrong_usage_batch");
      changes = journal.changes;
    } else changes = await plan(db, home);
    const calls = changes.filter((c) => c.table === "usage_calls").length;
    const summary = { dryRun: options.dryRun, rollback: !!options.rollback, calls, turns: changes.length - calls };
    if (options.dryRun || !changes.length) return summary;
    options.signal?.throwIfAborted();
    mkdirSync(options.backupDir, { recursive: true, mode: 0o700 });
    const batch = mkdtempSync(join(options.backupDir, new Date().toISOString().replace(/[:.]/g, "-") + "-"));
    const snapshot = join(batch, "usage.sqlite");
    await backup(db, snapshot);
    chmodSync(snapshot, 0o600);
    const copy = new DatabaseSync(snapshot, { readOnly: true });
    try {
      if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw Error("invalid_usage_backup");
    } finally {
      copy.close();
    }
    if (!options.rollback)
      writeFileSync(join(batch, "changes.json"), JSON.stringify({ version: 1, path, changes }), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    options.signal?.throwIfAborted();
    apply(db, changes, !!options.rollback, expected);
    return { ...summary, batch };
  } finally {
    db.close();
  }
}
