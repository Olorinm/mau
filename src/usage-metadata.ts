import { resolveCheckpoints, type AgyStep } from "./agy-usage.js";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { complete, evidence, identifier, number } from "./call-evidence.js";
import { agyPriceModel, type UsageCall } from "./pricing.js";
import { digest } from "./usage-files.js";
import type { UsageTurn } from "./usage.js";

export interface Target {
  kernel: string;
  native: string;
  at: number;
  durationMs: number;
  calls: UsageCall[];
  turnId?: string;
}
type Identity = Pick<UsageCall, "model" | "provider">;
type Sample = UsageCall & { at: number; turnId?: string };
const fields = ["input", "cached", "cacheWrite", "output"] as const;

// Resolve hashed native IDs against directory entries, never paths supplied by events.
async function paths(home: string, kernel: string, wanted: Set<string>) {
  const paths = new Map<string, string[]>();
  function add(id: string, path: string) {
    const key = digest(id);
    if (wanted.has(key)) paths.set(key, [...(paths.get(key) ?? []), path]);
  }
  if (kernel === "agy") {
    const root = join(home, ".gemini", "antigravity-cli", "brain");
    for (const item of await readdir(root, { withFileTypes: true })) {
      if (!item.isDirectory() || !wanted.has(digest(item.name))) continue;
      const system = join(root, item.name, ".system_generated"),
        logs = join(system, "logs");
      if (
        (await lstat(system).catch(() => null))?.isDirectory() &&
        (await lstat(logs).catch(() => null))?.isDirectory()
      )
        add(item.name, join(logs, "transcript.jsonl"));
    }
  } else {
    const root = join((home === homedir() && process.env.CODEX_HOME) || join(home, ".codex"), "sessions");
    async function walk(dir: string, depth: number) {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, item.name);
        if (item.isDirectory() && depth < 3) await walk(path, depth + 1);
        const id = /-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i.exec(item.name)?.[1];
        if (item.isFile() && id) add(id, path);
      }
    }
    await walk(root, 0);
  }
  return paths;
}

// Never import a second billable record. Read a bounded snapshot of the selected
// transcript, retaining only response identifiers, counters and attribution.
async function samples(path: string, kernel: string, native: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const rows: Sample[] = [];
  const steps: AgyStep[] = [];
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) return [];
    // An in-flight last line can make an ambiguous match look unique.
    const tail = Buffer.alloc(1);
    await handle.read(tail, 0, 1, stat.size - 1);
    if (tail[0] !== 10) return [];
    let provider: string | undefined,
      own = false;
    const seen = new Set<string>();
    for await (const line of handle.readLines({ end: stat.size - 1, highWaterMark: 256 * 1024, autoClose: false })) {
      if (!line.trim()) continue;
      if (kernel === "codex" && !line.includes('"token_usage_record"') && !line.includes('"session_meta"')) continue;
      const r = JSON.parse(line);
      if (kernel === "codex") {
        const p = r.payload;
        if (r.type === "session_meta") {
          if (own || p.originator !== "agent_host" || digest(p.id) !== native) return [];
          own = true;
          provider = identifier(p.model_provider);
        }
        if (!own || r.type !== "token_usage_record" || digest(p.thread_id) !== native) continue;
        const id = identifier(p.response_id),
          turnId = identifier(p.turn_id);
        if (!id || !turnId || seen.has(id)) return [];
        seen.add(id);
        const call = evidence(
          id,
          { cacheWriteInputTokens: p.usage.cache_write_input_tokens ?? 0, ...p.usage },
          p,
          true,
        );
        if (provider && call.provider && call.provider !== provider) return [];
        rows.push({ ...call, provider: call.provider ?? provider, turnId, at: Date.parse(r.timestamp) });
      } else {
        if (r.type !== "PLANNER_RESPONSE" && r.type !== "CHECKPOINT") continue;
        if (r.input_tokens == null && r.output_tokens == null) continue;
        const step = number(r.step_index);
        if (step == null || seen.has(String(step))) return [];
        seen.add(String(step));
        const call = evidence(String(step), { cache_write_tokens: 0, ...r }, r);
        const google = call.model && agyPriceModel(call.model);
        if (google && call.provider && call.provider !== "google") return [];
        const sample = { ...call, provider: google ? "google" : call.provider, at: Date.parse(r.created_at) };
        rows.push(sample);
        steps.push({ index: step, checkpoint: r.type === "CHECKPOINT", call: sample });
      }
    }
    if (rows.some((r) => !Number.isFinite(r.at))) return [];
    await resolveCheckpoints(path, steps);
    if (kernel === "agy") rows.sort((a, b) => Number(a.id) - Number(b.id));
    return rows;
  } finally {
    await handle.close();
  }
}

function match(t: Target, c: UsageCall, rows: Sample[]) {
  if (!complete(c)) return;
  if (t.kernel === "codex") {
    const hits = rows.filter(
      (r) => (!t.turnId || r.turnId === t.turnId) && fields.every((k) => c[k] === r[k]) && c.reasoning === r.reasoning,
    );
    return hits.length === 1 ? hits : undefined;
  }
  // Each ACP detail may cover several steps. Whole seconds can include a
  // neighbouring step. Require exactly one contiguous sum, including checkpoints.
  let hit: Sample[] | undefined;
  for (let i = 0; i < rows.length; i++) {
    const totals = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
    for (let j = i; j < rows.length; j++) {
      const r = rows[j]!;
      if (!complete(r)) break;
      for (const k of fields) totals[k] += r[k]!;
      if (fields.some((k) => totals[k] > c[k]!)) break;
      if (fields.every((k) => totals[k] === c[k])) {
        if (hit) return;
        hit = rows.slice(i, j + 1);
      }
    }
  }
  return hit;
}

export async function metadata(home: string, turns: Target[]) {
  const result = new Map<UsageCall, Identity>();
  for (const kernel of ["codex", "agy"]) {
    const targets = turns.filter((t) => t.kernel === kernel);
    if (!targets.length) continue;
    const files = await paths(home, kernel, new Set(targets.map((t) => t.native))).catch(() => undefined);
    if (!files) continue;
    for (const [native, names] of files) {
      if (names.length !== 1) continue;
      const rows = await samples(names[0]!, kernel, native).catch(() => []);
      const claims = new Map<Sample, number>();
      const matches = new Map<UsageCall, Sample[]>();
      for (const t of targets) {
        if (t.native !== native) continue;
        const tolerance = kernel === "agy" ? 1000 : 0;
        const window = rows.filter((r) => r.at >= t.at - t.durationMs - tolerance && r.at <= t.at + tolerance);
        for (const c of t.calls) {
          const hit = match(t, c, window);
          if (!hit) continue;
          matches.set(c, hit);
          for (const r of hit) claims.set(r, (claims.get(r) ?? 0) + 1);
        }
      }
      for (const [c, hit] of matches) {
        const { model, provider } = hit[0]!;
        if (!model || (c.model && c.model !== model) || (provider && c.provider && c.provider !== provider)) continue;
        if (hit.some((r) => claims.get(r) !== 1 || r.model !== model || r.provider !== provider)) continue;
        if (!c.model || (!c.provider && provider)) result.set(c, { model, provider: c.provider ?? provider });
      }
    }
  }
  return result;
}

export async function enrich(home: string, u: UsageTurn, waits = [150, 500]) {
  if (!u.thread || !u.calls?.length || u.durationMs == null || (u.kernel !== "codex" && u.kernel !== "agy")) return;
  for (const wait of [0, ...waits]) {
    if (u.calls.every((c) => c.model && c.provider)) break;
    if (wait) await delay(wait);
    const changes = await metadata(home, [
      {
        kernel: u.kernel,
        native: digest(u.thread),
        calls: u.calls,
        durationMs: u.durationMs,
        at: u.at,
        ...(u.nativeTurn && { turnId: u.nativeTurn }),
      },
    ]);
    for (const [call, identity] of changes) Object.assign(call, identity);
  }
}
