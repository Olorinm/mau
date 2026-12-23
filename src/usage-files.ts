import { resolveCheckpoints, type AgyStep } from "./agy-usage.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { evidence, identifier, number } from "./call-evidence.js";
import type { UsageCall } from "./pricing.js";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const sources = ["codex-app", "claude-code", "pi", "agy-ide", "agy-cli"] as const;
export type Source = (typeof sources)[number];
export type ScanState = "complete" | "partial" | "permission_denied" | "not_found" | "unsupported" | "failed";
export interface Scan {
  source: Source;
  state: ScanState;
  files: number;
  bad: number;
  checkedAt: number;
}
interface Cursor {
  mtime: number;
  size: number;
  byteOffset: number;
  inode: string;
  native: string;
  excluded: number;
  model?: string;
  provider?: string;
  bad: number;
}
type Entry = UsageCall & { at: number };
async function* files(dir: string, agy: boolean, scan: Scan, root = true): AsyncGenerator<[string, string]> {
  try {
    if (!(await lstat(dir)).isDirectory()) {
      scan.state = "unsupported";
      return;
    }
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (agy && item.isDirectory()) {
        const system = join(path, ".system_generated"),
          logs = join(system, "logs");
        try {
          if ((await lstat(system)).isDirectory() && (await lstat(logs)).isDirectory())
            yield [join(logs, "transcript.jsonl"), digest(item.name)];
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") scan.bad++;
        }
      } else if (!agy && item.isDirectory()) yield* files(path, false, scan, false);
      else if (!agy && item.isFile() && path.endsWith(".jsonl")) yield [path, ""];
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (!root) scan.bad++;
    else
      scan.state =
        code === "ENOENT" ? "not_found" : code === "EACCES" || code === "EPERM" ? "permission_denied" : "failed";
  }
}
function parse(source: Source, line: string, state: Cursor, steps: AgyStep[]): Entry | undefined {
  const row = JSON.parse(line);
  let call: UsageCall,
    key: string | undefined,
    at = Date.parse(row.timestamp ?? row.created_at);
  if (source === "codex-app") {
    const p = row.payload;
    if (row.type === "session_meta") {
      if (typeof p.id === "string") state.native = digest(p.id);
      state.excluded = +(p.originator === "agent_host");
      if (identifier(p.model_provider)) state.provider = p.model_provider;
    }
    if (row.type === "turn_context" && identifier(p.model)) state.model = p.model;
    if (row.type !== "token_usage_record" || !p?.usage) return;
    if (p.thread_id && state.native && digest(String(p.thread_id)) !== state.native) return;
    key = identifier(p.response_id);
    call = evidence(
      "",
      { ...p.usage, cacheWriteInputTokens: 0 },
      { model: p.model ?? p.usage.model ?? state.model, provider: p.provider ?? p.model_provider ?? state.provider },
      true,
    );
  } else if (source === "pi" || source === "claude-code") {
    if (row.type === "session" && typeof row.id === "string") state.native = digest(row.id);
    if (row.sessionId && !state.native) state.native = digest(String(row.sessionId));
    const m = row.message;
    if (!m?.usage || m.role !== "assistant" || (source === "pi" ? row.type !== "message" : row.type !== "assistant"))
      return;
    key = identifier(m.responseId ?? m.id ?? row.requestId ?? row.id ?? row.uuid);
    call = evidence("", m.usage, m);
    if (!Number.isFinite(at) && typeof m.timestamp === "number") at = m.timestamp;
  } else {
    if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return;
    if (row.input_tokens == null && row.output_tokens == null) return;
    key = row.step_index != null ? state.native + ":" + row.step_index : identifier(row.response_id);
    call = evidence("", row, row);
  }
  if (
    !Number.isFinite(at) ||
    [call.input, call.inputTotal, call.cached, call.output, call.costUsd].every((n) => n == null)
  )
    throw Error("invalid_usage");
  const entry = { ...call, id: digest(source + ":" + state.native + ":" + (key ?? digest(line))), at };
  if (source.startsWith("agy") && number(row.step_index) != null)
    steps.push({ index: row.step_index, checkpoint: row.type === "CHECKPOINT", call: entry });
  return entry;
}
// Read only complete lines. Never persist transcript text or paths.
async function read(path: string, source: Source, state: Cursor) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const entries: Entry[] = [];
  const steps: AgyStep[] = [];
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev + ":" + stat.ino !== state.inode || stat.size < state.size) throw Error("rotated");
    if (state.excluded || state.size === 0) {
      state.byteOffset = state.size;
      return entries;
    }
    let tail = Buffer.alloc(0);
    const stream = handle.createReadStream({
      start: state.byteOffset,
      end: state.size - 1,
      autoClose: false,
      highWaterMark: 256 * 1024,
    });
    for await (const chunk of stream) {
      const data = tail.length ? Buffer.concat([tail, chunk]) : (chunk as Buffer);
      let start = 0,
        end: number;
      while ((end = data.indexOf(10, start)) >= 0) {
        const line = data.toString("utf8", start, end);
        state.byteOffset += end - start + 1;
        start = end + 1;
        if (!line.trim()) continue;
        try {
          const entry = parse(source, line, state, steps);
          if (state.excluded) {
            state.byteOffset = state.size;
            return [];
          }
          if (entry) entries.push(entry);
        } catch {
          state.bad++;
        }
      }
      if (data.length - start > 32 * 1024 * 1024) throw Error("line_too_large");
      tail = Buffer.from(data.subarray(start));
    }
  } finally {
    await handle.close();
  }
  if (!state.bad && state.size === state.byteOffset) await resolveCheckpoints(path, steps);
  return entries;
}

export async function scanLocalUsage(db: DatabaseSync, home: string) {
  const env = home === homedir() ? process.env : {};
  const roots: Record<Source, string> = {
    "codex-app": join(env.CODEX_HOME || join(home, ".codex"), "sessions"),
    "claude-code": join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"),
    pi: join(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "sessions"),
    "agy-ide": join(home, ".gemini", "antigravity", "brain"),
    "agy-cli": join(home, ".gemini", "antigravity-cli", "brain"),
  };
  const scans: Scan[] = [];
  // Revisit old cache entries once native evidence becomes available.
  const unresolved = new Set(
    db
      .prepare("SELECT DISTINCT file FROM external WHERE agentId IN ('agy-cli','agy-ide') AND model IS NULL")
      .all()
      .map((r) => r.file),
  );
  const lookup = db.prepare("SELECT * FROM files WHERE file=?");
  const save = db.prepare(
    "INSERT OR REPLACE INTO files(file,inode,mtime,size,byteOffset,native,excluded,source,model,provider,bad) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
  );
  const store = db.prepare(
    "INSERT OR REPLACE INTO external(file,entry,agentId,at,input,cached,output,model,provider,cacheWrite,fact) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
  );
  for (const source of sources) {
    const scan: Scan = { source, files: 0, bad: 0, state: "complete", checkedAt: Date.now() };
    const found = new Set<string>();
    for await (const [path, native] of files(roots[source], source.startsWith("agy"), scan)) {
      const file = digest(path);
      try {
        const stat = await lstat(path);
        if (!stat.isFile()) continue;
        const inode = stat.dev + ":" + stat.ino;
        const old = lookup.get(file) as unknown as Cursor | undefined;
        found.add(file);
        scan.files++;
        if (
          !unresolved.has(file) &&
          old &&
          old.inode === inode &&
          old.mtime === stat.mtimeMs &&
          old.size === stat.size
        ) {
          scan.bad += old.bad;
          continue;
        }
        // AGY needs planner responses from the whole conversation for new checkpoints.
        const cursor =
          !source.startsWith("agy") && old && old.inode === inode && old.size < stat.size ? old : undefined;
        const state: Cursor = {
          byteOffset: 0,
          excluded: 0,
          native,
          bad: 0,
          ...cursor,
          inode,
          mtime: stat.mtimeMs,
          size: stat.size,
        };
        const entries = await read(path, source, state);
        scan.bad += state.bad;
        db.exec("BEGIN");
        try {
          if (!cursor || state.excluded) db.prepare("DELETE FROM external WHERE file=?").run(file);
          for (const e of entries)
            store.run(
              file,
              e.id,
              source,
              e.at,
              e.input ?? null,
              e.cached ?? null,
              e.output ?? null,
              e.model ?? null,
              e.provider ?? null,
              e.cacheWrite ?? null,
              JSON.stringify(e),
            );
          save.run(
            file,
            inode,
            state.mtime,
            state.size,
            state.byteOffset,
            state.native,
            state.excluded,
            source,
            state.model ?? null,
            state.provider ?? null,
            state.bad,
          );
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR") throw e;
        scan.bad++;
      }
    }
    if (scan.bad) scan.state = "partial";
    if (scan.state === "complete" || scan.state === "not_found") {
      for (const { file } of db.prepare("SELECT file FROM files WHERE source=?").all(source)) {
        if (!found.has(String(file))) {
          db.prepare("DELETE FROM external WHERE file=?").run(file!);
          db.prepare("DELETE FROM files WHERE file=?").run(file!);
        }
      }
    }
    scans.push(scan);
  }
  return scans;
}
