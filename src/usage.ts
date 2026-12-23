import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sessionOf } from "./partner-sessions.js";
import { scanLocalUsage, digest, type Scan } from "./usage-files.js";
import { Prices, type UsageCall } from "./pricing.js";
import { complete } from "./call-evidence.js";

export interface Counts {
  input: number;
  cached: number;
  cacheWrite?: number;
  output: number;
}
export interface Measurement extends Counts {
  measured: boolean;
  peak: number;
  context?: number;
  capacity?: number;
  thread?: string;
  nativeTurn?: string;
  state?: "complete" | "partial" | "unavailable" | "pending" | "failed";
  calls?: UsageCall[];
  reportedUsd?: number;
}
export interface UsageTurn extends Measurement {
  owner: string;
  agentId: string;
  sessionId: string;
  runId: string;
  at: number;
  durationMs: number | null;
  main: boolean;
  kernel?: string;
  status?: string;
}
export type UsageScope = "mau" | "all";
export type UsageRange = "24h" | "7d" | "30d" | { from: string; to: string };

function migrate(db: DatabaseSync) {
  const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (version === 1) return;
  if (version !== 0) throw Error("unsupported_usage_schema");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      DROP TRIGGER IF EXISTS accumulate;
      CREATE TABLE IF NOT EXISTS turns (
        owner TEXT, agentId TEXT, runId TEXT, sessionId TEXT, topic TEXT, main INTEGER,
        at INTEGER, durationMs INTEGER, input INTEGER, cached INTEGER, output INTEGER,
        measured INTEGER, context INTEGER, capacity INTEGER, peak INTEGER, native TEXT,
        PRIMARY KEY(owner,agentId,runId)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_time ON turns(owner,at);
      CREATE INDEX IF NOT EXISTS native_threads ON turns(native);
      ALTER TABLE turns ADD COLUMN model TEXT;
      ALTER TABLE turns ADD COLUMN provider TEXT;
      ALTER TABLE turns ADD COLUMN kernel TEXT;
      ALTER TABLE turns ADD COLUMN cacheWrite INTEGER;
      ALTER TABLE turns ADD COLUMN state TEXT DEFAULT 'partial';
      ALTER TABLE turns ADD COLUMN status TEXT;
      ALTER TABLE turns ADD COLUMN reportedUsd REAL;
      UPDATE turns SET state='unavailable' WHERE measured=0;
      CREATE TABLE usage_calls(owner TEXT,agentId TEXT,runId TEXT,entry TEXT,provider TEXT,model TEXT,input INTEGER,
        cached INTEGER,cacheWrite INTEGER,output INTEGER,costUsd REAL,fact TEXT NOT NULL,
        PRIMARY KEY(owner,agentId,runId,entry)) WITHOUT ROWID;
      INSERT INTO usage_calls(owner,agentId,runId,entry,input,cached,output,fact)
        SELECT owner,agentId,runId,'legacy',input,cached,output,json_object('id','legacy','input',input,'cached',cached,'output',output,'partial',1)
        FROM turns WHERE measured=1;
      DROP TABLE IF EXISTS totals;
      CREATE INDEX by_topic ON turns(owner,agentId,topic,at);
      CREATE INDEX by_context ON turns(owner,agentId,sessionId,at);
      CREATE VIEW session_totals AS SELECT owner,agentId,topic,sum(durationMs) durationMs,sum(input) input,sum(cached) cached,
        sum(cacheWrite) cacheWrite,sum(output) output,count(*) runs FROM turns GROUP BY owner,agentId,topic;
      CREATE VIEW session_model_totals AS SELECT t.owner,t.agentId,t.topic,c.provider,c.model,sum(c.input) input,sum(c.cached) cached,
        sum(c.cacheWrite) cacheWrite,sum(c.output) output FROM turns t JOIN usage_calls c USING(owner,agentId,runId)
        GROUP BY t.owner,t.agentId,t.topic,c.provider,c.model;
      CREATE VIEW context_snapshots AS SELECT owner,agentId,sessionId,context,capacity,at FROM
        (SELECT *,row_number() OVER(PARTITION BY owner,agentId,sessionId ORDER BY at DESC,runId DESC) rn FROM turns) WHERE rn=1;
      CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY,inode TEXT,mtime REAL,size INTEGER,byteOffset INTEGER,native TEXT,excluded INTEGER);
      ALTER TABLE files ADD COLUMN source TEXT;
      ALTER TABLE files ADD COLUMN model TEXT;
      ALTER TABLE files ADD COLUMN provider TEXT;
      ALTER TABLE files ADD COLUMN bad INTEGER DEFAULT 0;
      UPDATE files SET inode='' ;
      CREATE TABLE IF NOT EXISTS external(file TEXT, entry TEXT, agentId TEXT, at INTEGER,input INTEGER,cached INTEGER,output INTEGER,PRIMARY KEY(file,entry));
      ALTER TABLE external ADD COLUMN model TEXT;
      ALTER TABLE external ADD COLUMN provider TEXT;
      ALTER TABLE external ADD COLUMN cacheWrite INTEGER;
      ALTER TABLE external ADD COLUMN fact TEXT;
      CREATE INDEX IF NOT EXISTS external_time ON external(at);
      PRAGMA user_version=1;
      COMMIT;`);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
const fields = ["input", "cached", "cacheWrite", "output"] as const;
function summary() {
  return {
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    measured: false,
    known: { input: 0, cached: 0, cacheWrite: 0, output: 0 },
    coverage: { complete: 0, partial: 0, missing: 0, pending: 0, failed: 0 },
    pricing: { amount: null as number | null, priced: 0, unpriced: 0, reported: 0, catalog: 0 },
  };
}
type Summary = ReturnType<typeof summary>;
function add(s: Summary, c: UsageCall | undefined, prices: Prices, reported?: number | null) {
  if (c)
    for (const k of fields)
      if (c[k] != null) {
        s.measured = true;
        s[k] += c[k];
        s.known[k]++;
      }
  if (!c) s.coverage.missing++;
  else if (complete(c)) s.coverage.complete++;
  else s.coverage.partial++;
  const q = reported != null ? { amount: reported, origin: "reported" as const } : c && prices.quote(c);
  if (q) {
    s.pricing.amount = (s.pricing.amount ?? 0) + q.amount;
    s.pricing.priced++;
    s.pricing[q.origin]++;
  } else if (c) s.pricing.unpriced++; // Missing turns have no billable detail to price.
}
function modelRow(c?: UsageCall) {
  return { model: c?.model ?? null, provider: c?.provider ?? null, ...summary() };
}
function group(map: Map<string, ReturnType<typeof modelRow>>, c?: UsageCall) {
  const key = JSON.stringify([c?.provider, c?.model]);
  if (!map.has(key)) map.set(key, modelRow(c));
  return map.get(key)!;
}
export class InvalidUsageRange extends Error {}
function localDay(value: string) {
  const date = new Date(value + "T00:00:00");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || date.getDate() !== Number(value.slice(-2))) throw new InvalidUsageRange();
  return date;
}
function advance(day: Date, delta: number) {
  const next = new Date(day);
  next.setDate(day.getDate() + delta);
  return next;
}
function bucketsFor(range: UsageRange, now: number) {
  let from: number,
    to = now;
  const granularity = range === "24h" || (typeof range === "object" && range.from === range.to) ? "hour" : "day";
  const hour = 3600000;
  if (range === "24h") from = now - 24 * hour;
  else if (typeof range === "object") {
    const start = localDay(range.from),
      end = localDay(range.to);
    if (end < start || +end > now || end >= advance(start, 31)) throw new InvalidUsageRange();
    from = +start;
    to = Math.min(now, +advance(end, 1) - 1);
  } else {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    from = +advance(today, range === "7d" ? -6 : -29);
  }
  const buckets = [];
  for (
    let at = from;
    at <= to && (range !== "24h" || at < now);
    at = granularity === "hour" ? at + hour : +advance(new Date(at), 1)
  ) {
    buckets.push({
      at,
      input: 0,
      observed: false,
      partial: false,
      team: summary(),
      external: summary(),
      models: new Map<string, ReturnType<typeof modelRow>>(),
      externalModels: new Map<string, ReturnType<typeof modelRow>>(),
    });
  }
  return { from, to, granularity, buckets };
}
export class UsageStore {
  private db: DatabaseSync;
  // Meter requests can repeat on each thread index update. Keep computed totals until the
  // corresponding topic changes or a new price snapshot becomes active.
  private snapshots = new Map<string, Summary & { durationMs: number | null }>();
  private dataVersion = -1;
  private priceVersion: number | undefined;
  private scanning: Promise<Scan[]> | undefined;
  constructor(
    file: string,
    private home?: string,
    readonly prices = new Prices(),
  ) {
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") chmodSync(file, 0o600);
    this.db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL");
    migrate(this.db);
  }
  record(u: UsageTurn) {
    const key = [u.owner, u.agentId, u.runId] as const;
    const calls =
      u.calls ??
      (u.measured
        ? [
            {
              id: "aggregate",
              input: u.input,
              cached: u.cached,
              cacheWrite: u.cacheWrite,
              output: u.output,
              aggregate: true,
            },
          ]
        : []);
    const state = u.state ?? (calls.length ? (calls.every(complete) ? "complete" : "partial") : "unavailable");
    const prior = this.db.prepare("SELECT state FROM turns WHERE owner=? AND agentId=? AND runId=?").get(...key);
    if (
      prior &&
      (prior.state === "complete" ||
        prior.state === state ||
        state === "pending" ||
        (prior.state === "partial" && state !== "complete"))
    )
      return false;
    const first = calls[0],
      single = calls.every((c) => c.provider === first?.provider && c.model === first?.model);
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO turns(owner,agentId,runId,sessionId,topic,main,at,durationMs,input,cached,output,measured,
        context,capacity,peak,native,model,provider,kernel,cacheWrite,state,status,reportedUsd) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ...key,
          u.sessionId,
          sessionOf(u.sessionId),
          +u.main,
          u.at,
          u.durationMs,
          u.measured ? u.input : null,
          u.measured ? u.cached : null,
          u.measured ? u.output : null,
          +u.measured,
          u.context ?? null,
          u.capacity ?? null,
          u.peak,
          u.thread ? digest(u.thread) : null,
          single ? (first?.model ?? null) : null,
          single ? (first?.provider ?? null) : null,
          u.kernel ?? null,
          u.cacheWrite ?? null,
          state,
          u.status ?? null,
          u.reportedUsd ?? null,
        );
      this.db.prepare("DELETE FROM usage_calls WHERE owner=? AND agentId=? AND runId=?").run(...key);
      const insert = this.db.prepare("INSERT INTO usage_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
      for (const c of calls)
        insert.run(
          ...key,
          digest(c.id),
          c.provider ?? null,
          c.model ?? null,
          c.input ?? null,
          c.cached ?? null,
          c.cacheWrite ?? null,
          c.output ?? null,
          c.costUsd ?? null,
          JSON.stringify({ ...c, id: digest(c.id) }),
        );
      this.db.exec("COMMIT");
      this.snapshots.delete(JSON.stringify([u.owner, u.agentId, sessionOf(u.sessionId)]));
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private rows(where: string, ...values: (string | number)[]) {
    return this.db
      .prepare(
        `SELECT t.agentId,t.runId,t.sessionId,t.at,t.durationMs,t.state,t.reportedUsd,c.fact
      FROM turns t LEFT JOIN usage_calls c USING(owner,agentId,runId) WHERE ${where} ORDER BY t.at,t.agentId,t.runId`,
      )
      .iterate(...values);
  }
  session(owner: string, agentId: string, topic?: string, contextId?: string) {
    const last = this.db
      .prepare(
        "SELECT topic,sessionId FROM turns WHERE owner=? AND agentId=? AND " +
          (topic ? "topic=?" : "main=1") +
          " ORDER BY at DESC,runId DESC LIMIT 1",
      )
      .get(owner, agentId, ...(topic ? [topic] : []));
    if (!last || (contextId && sessionOf(contextId) !== last.topic)) return;
    const current = this.db
      .prepare(
        "SELECT context,capacity FROM turns WHERE owner=? AND agentId=? AND sessionId=? ORDER BY at DESC,runId DESC LIMIT 1",
      )
      .get(owner, agentId, contextId ?? String(last.sessionId));
    // A separate backfill connection may have updated model metadata.
    const version = Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
    if (this.dataVersion !== version || this.priceVersion !== this.prices.catalog?.fetchedAt) {
      this.dataVersion = version;
      this.snapshots.clear();
      this.priceVersion = this.prices.catalog?.fetchedAt;
    }
    const key = JSON.stringify([owner, agentId, last.topic]);
    const context = {
      ...(current?.context != null && { context: Number(current.context) }),
      ...(current?.capacity && { capacity: Number(current.capacity) }),
    };
    const cached = this.snapshots.get(key);
    if (cached) return { ...cached, ...context };
    const s = summary();
    let durationMs: number | null = 0,
      previous;
    for (const row of this.rows("t.owner=? AND t.agentId=? AND t.topic=?", owner, agentId, String(last.topic))) {
      const first = previous !== row.runId;
      if (first) {
        durationMs = durationMs == null || row.durationMs == null ? null : durationMs + Number(row.durationMs);
        previous = row.runId;
      }
      const reported = row.reportedUsd != null;
      const c = row.fact ? JSON.parse(String(row.fact)) : undefined;
      add(s, c, this.prices, reported ? (first ? Number(row.reportedUsd) : 0) : null);
    }
    if (this.snapshots.size >= 2048) this.snapshots.clear();
    this.snapshots.set(key, { ...s, durationMs });
    return { ...s, durationMs, ...context };
  }
  async report(owner: string, range: UsageRange, scope: UsageScope, now = Date.now()) {
    const { buckets, from, to, granularity } = bucketsFor(range, now);
    const local = scope === "all" && !!this.home;
    const scans = local
      ? await (this.scanning ??= scanLocalUsage(this.db, this.home!).finally(() => {
          this.scanning = undefined;
        }))
      : [];
    const agents = new Map<string, Summary & { agentId: string; models: Map<string, ReturnType<typeof modelRow>> }>();
    const team = { ...summary(), durationMs: 0 as number | null, turns: 0 };
    const models = new Map<string, ReturnType<typeof modelRow>>();
    let prior = "";
    for (const row of this.rows("t.owner=? AND t.at>=? AND t.at<=?", owner, from, to)) {
      const agentId = String(row.agentId),
        key = JSON.stringify([agentId, row.runId]),
        first = prior !== key;
      if (first) {
        team.turns++;
        prior = key;
        team.durationMs =
          team.durationMs == null || row.durationMs == null ? null : team.durationMs + Number(row.durationMs);
      }
      const agent = agents.get(agentId) ?? { agentId, ...summary(), models: new Map() };
      agents.set(agentId, agent);
      const c: UsageCall | undefined = row.fact ? JSON.parse(String(row.fact)) : undefined;
      const bucket = buckets.findLast((b) => b.at <= Number(row.at))!;
      for (const s of [team, agent, bucket.team]) {
        add(s, c, this.prices, row.reportedUsd == null ? null : first ? Number(row.reportedUsd) : 0);
        if (row.state === "failed" || row.state === "pending") s.coverage[row.state]++;
      }
      if (c) for (const map of [models, agent.models, bucket.models]) add(group(map, c), c, this.prices);
      if (c?.inputTotal != null || c?.input != null || c?.cached != null || c?.cacheWrite != null) {
        bucket.observed = true;
        bucket.input += c.inputTotal ?? (c.input ?? 0) + (c.cached ?? 0) + (c.cacheWrite ?? 0);
      }
      if (!c || !complete(c)) bucket.partial = true;
    }
    const total = structuredClone(team);
    const tools = scans.map((scan) => ({
      ...scan,
      ...summary(),
      models: new Map<string, ReturnType<typeof modelRow>>(),
    }));
    if (local) {
      const seen = new Set<string>();
      for (const row of this.db
        .prepare(
          `SELECT agentId,entry,at,fact,source FROM external e JOIN files f USING(file)
        WHERE at>=? AND at<=? AND excluded=0 AND NOT EXISTS(SELECT 1 FROM turns WHERE native=f.native) ORDER BY at DESC`,
        )
        .iterate(from, to)) {
        const tool = tools.find((t) => t.source === row.source);
        if (!tool || !["complete", "partial"].includes(tool.state) || !row.fact || seen.has(String(row.entry)))
          continue;
        seen.add(String(row.entry));
        const c = JSON.parse(String(row.fact));
        const bucket = buckets.findLast((b) => b.at <= Number(row.at))!;
        add(bucket.external, c, this.prices);
        add(group(bucket.externalModels, c), c, this.prices);
        add(tool, c, this.prices);
        add(total, c, this.prices);
        add(group(tool.models, c), c, this.prices);
      }
    }
    const topics = this.db
      .prepare(
        `SELECT agentId,topic AS sessionId,main,max(peak) AS peak FROM turns
      WHERE owner=? AND at>=? AND at<=? AND peak>0 GROUP BY agentId,topic ORDER BY peak DESC LIMIT 5`,
      )
      .all(owner, from, to);
    const sorted = <T extends { input: number; cached: number }>(rows: Iterable<T>) =>
      [...rows].sort((a, b) => b.input + b.cached - a.input - a.cached);
    const catalog = this.prices.catalog;
    return {
      now,
      total,
      team,
      local,
      topics,
      from,
      to,
      granularity,
      buckets: buckets.map((b) => ({
        ...b,
        models: sorted(b.models.values()),
        externalModels: sorted(b.externalModels.values()),
      })),
      models: sorted(models.values()),
      priceDate: catalog?.fetchedAt,
      checkedAt: catalog?.checkedAt,
      agents: sorted(agents.values()).map((a) => ({ ...a, models: sorted(a.models.values()) })),
      tools: tools.map((t) => ({ ...t, models: sorted(t.models.values()) })),
    };
  }
  async close() {
    await this.scanning?.catch(() => {});
    this.db.close();
  }
}
