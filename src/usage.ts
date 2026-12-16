import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sessionOf } from "./partner-sessions.js";
import { scanLocalUsage, digest } from "./usage-files.js";

export interface Counts {
  input: number;
  cached: number;
  output: number;
}
export interface Measurement extends Counts {
  measured: boolean;
  peak: number;
  context?: number;
  capacity?: number;
  thread?: string;
}
export interface UsageTurn extends Measurement {
  owner: string;
  agentId: string;
  sessionId: string;
  runId: string;
  at: number;
  durationMs: number;
  main: boolean;
}
export type UsageScope = "mau" | "all";
export type UsageRange = "24h" | "7d";

const hour = 3600000;
const empty = (): Counts => ({ input: 0, cached: 0, output: 0 });
function add(to: Counts, from: Counts) {
  to.input += from.input;
  to.cached += from.cached;
  to.output += from.output;
}

// One immutable row per run. A trigger maintains the small session read model used by
// the existing thread list. A replay of the durable completion queue changes neither.
export class UsageStore {
  private db: DatabaseSync;
  private insert;
  private bySession;
  private byMain;
  private scanning?: Promise<void> | undefined;

  constructor(
    file: string,
    private home?: string,
  ) {
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS turns (
        owner TEXT, agentId TEXT, runId TEXT, sessionId TEXT, topic TEXT, main INTEGER,
        at INTEGER, durationMs INTEGER, input INTEGER, cached INTEGER, output INTEGER,
        measured INTEGER, context INTEGER, capacity INTEGER, peak INTEGER, native TEXT,
        PRIMARY KEY(owner,agentId,runId)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_time ON turns(owner,at);
      CREATE INDEX IF NOT EXISTS native_threads ON turns(native);
      CREATE TABLE IF NOT EXISTS totals (
        owner TEXT, agentId TEXT, topic TEXT, main INTEGER, at INTEGER, durationMs INTEGER,
        input INTEGER, cached INTEGER, output INTEGER, measured INTEGER, context INTEGER, capacity INTEGER,
        PRIMARY KEY(owner,agentId,topic)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS main_session ON totals(owner,agentId,main,at);
      CREATE TRIGGER IF NOT EXISTS accumulate AFTER INSERT ON turns BEGIN
        INSERT INTO totals VALUES(new.owner,new.agentId,new.topic,new.main,new.at,new.durationMs,
          new.input,new.cached,new.output,new.measured,new.context,new.capacity)
        ON CONFLICT(owner,agentId,topic) DO UPDATE SET
          input=input+new.input,cached=cached+new.cached,output=output+new.output,
          durationMs=durationMs+new.durationMs, measured=max(measured,new.measured),
          context=CASE WHEN new.at>=at THEN new.context ELSE context END,
          capacity=CASE WHEN new.at>=at THEN new.capacity ELSE capacity END,at=max(at,new.at);
      END;
      CREATE TABLE IF NOT EXISTS files (
        file TEXT PRIMARY KEY, inode TEXT, mtime REAL, size INTEGER, byteOffset INTEGER, native TEXT, excluded INTEGER
      );
      CREATE TABLE IF NOT EXISTS external (
        file TEXT, entry TEXT, agentId TEXT, at INTEGER, input INTEGER, cached INTEGER, output INTEGER,
        PRIMARY KEY(file, entry)
      );
      CREATE INDEX IF NOT EXISTS external_time ON external(at);
    `);
    this.insert = this.db.prepare("INSERT OR IGNORE INTO turns VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const read = "SELECT input,cached,output,durationMs,measured,context,capacity FROM totals WHERE owner=? AND agentId=? AND ";
    this.bySession = this.db.prepare(read + "topic=?");
    this.byMain = this.db.prepare(read + "main=1 ORDER BY at DESC LIMIT 1");
  }

  record(u: UsageTurn) {
    return (
      this.insert.run(
        u.owner,
        u.agentId,
        u.runId,
        u.sessionId,
        sessionOf(u.sessionId),
        +u.main,
        u.at,
        u.durationMs,
        u.input,
        u.cached,
        u.output,
        +u.measured,
        u.context ?? null,
        u.capacity ?? null,
        u.peak,
        u.thread ? digest(u.thread) : null,
      ).changes > 0
    );
  }

  session(owner: string, agentId: string, topic?: string) {
    const row = topic ? this.bySession.get(owner, agentId, topic) : this.byMain.get(owner, agentId);
    if (!row) return;
    const { measured, context, capacity, ...totals } = row;
    return { ...totals, measured: !!measured, ...(context != null && { context }), ...(capacity && { capacity }) };
  }

  async report(owner: string, range: UsageRange, scope: UsageScope, now = Date.now()) {
    const local = scope === "all" && !!this.home;
    if (local) {
      this.scanning ??= scanLocalUsage(this.db, this.home!).finally(() => {
        this.scanning = undefined;
      });
      await this.scanning;
    }
    const length = range === "24h" ? 24 : 7,
      interval = range === "24h" ? hour : 24 * hour;
    const from = now - interval * length;
    const buckets = Array.from({ length }, (_, i) => ({ at: from + (i + 1) * interval, input: 0 }));
    const agents = new Map<string, Counts & { agentId: string; measured: boolean }>();
    const total = { ...empty(), durationMs: 0, turns: 0, measured: false };
    // Only Mau runs have reliable start and stop times. Never sum external response
    // counts into the number of turns, or charge idle gaps between transcript lines.
    const sql =
      `SELECT agentId,at,input,cached,output,durationMs,measured,1 as internal FROM turns
      WHERE owner=? AND at>? AND at<=?` +
      (local
        ? `
      UNION ALL SELECT agentId,at,input,cached,output,0,1,0 FROM external JOIN files USING(file)
      WHERE at>? AND at<=? AND excluded=0 AND NOT EXISTS(SELECT 1 FROM turns WHERE native=files.native)`
        : "");
    // Bound the rows crossing the SQLite/JS boundary by agents × buckets rather
    // than the number of model calls in the local transcripts.
    const rows = this.db.prepare(`WITH events AS (${sql})
      SELECT agentId, CAST((at - ? - 1) / ? AS INTEGER) AS bucket, SUM(input) AS input,
        SUM(cached) AS cached, SUM(output) AS output, SUM(durationMs) AS durationMs,
        MAX(measured) AS measured, SUM(internal) AS internal FROM events GROUP BY agentId, bucket`)
      .iterate(owner, from, now, ...(local ? [from, now] : []), from, interval);
    for (const row of rows) {
      const data = row as unknown as Counts & {
        agentId: string;
        bucket: number;
        internal: number;
        durationMs: number;
        measured: number;
      };
      const agent = agents.get(data.agentId) ?? { ...empty(), agentId: data.agentId, measured: false };
      agent.measured ||= !!data.measured;
      agents.set(data.agentId, agent);
      add(agent, data);
      add(total, data);
      total.durationMs += data.durationMs;
      total.turns += data.internal;
      total.measured ||= !!data.measured;
      buckets[data.bucket]!.input += data.input + data.cached;
    }
    const topics = this.db
      .prepare(
        `SELECT agentId,topic AS sessionId,main,max(peak) AS peak FROM turns
      WHERE owner=? AND at>? AND at<=? AND peak>0 GROUP BY agentId,topic ORDER BY peak DESC LIMIT 5`,
      )
      .all(owner, from, now);
    return {
      now,
      total,
      buckets,
      local,
      topics,
      agents: [...agents.values()].sort((a, b) => b.input + b.cached - a.input - a.cached),
    };
  }

  async close() {
    await this.scanning?.catch(() => undefined);
    this.db.close();
  }
}
