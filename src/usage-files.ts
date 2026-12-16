import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Counts } from "./usage.js";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
type Source = "codex-app" | "agy-ide" | "agy-cli";
interface Candidate {
  path: string;
  source: Source;
  native?: string;
}
interface Cursor {
  mtime: number;
  size: number;
  byteOffset: number;
  inode: string;
  native: string;
  excluded: number;
}
interface Entry extends Counts {
  id: string;
  at: number;
}
const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);
const directory = async (path: string) => (await lstat(path).catch(() => undefined))?.isDirectory();

async function* codex(path: string): AsyncGenerator<Candidate> {
  for (const item of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    const file = join(path, item.name);
    if (item.isDirectory()) yield* codex(file);
    else if (item.isFile() && item.name.endsWith(".jsonl")) yield { path: file, source: "codex-app" };
  }
}

async function* candidates(home: string): AsyncGenerator<Candidate> {
  const sessions = join(home, ".codex", "sessions");
  if ((await directory(join(home, ".codex"))) && (await directory(sessions))) yield* codex(sessions);
  const gemini = join(home, ".gemini");
  if (!(await directory(gemini))) return;
  for (const [tool, source] of [
    ["antigravity", "agy-ide"],
    ["antigravity-cli", "agy-cli"],
  ] as const) {
    const base = join(gemini, tool),
      brain = join(base, "brain");
    if (!(await directory(base)) || !(await directory(brain))) continue;
    for (const item of await readdir(brain, { withFileTypes: true }).catch(() => [])) {
      if (!item.isDirectory()) continue;
      const system = join(brain, item.name, ".system_generated"),
        logs = join(system, "logs");
      if (!(await directory(system)) || !(await directory(logs))) continue;
      yield { path: join(logs, "transcript.jsonl"), source, native: digest(item.name) };
    }
  }
}

// Read only complete UTF-8 lines up to the initial stat. A partial last line is
// retried after the next append. Never persist a prompt, response or file path.
async function read(file: Candidate, state: Cursor) {
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const entries: Entry[] = [];
  try {
    // Once a log has identified itself as Mau, no subsequent request in it is
    // external. Avoid streaming large images or reasoning from managed sessions.
    if (state.excluded) { state.byteOffset = state.size; return entries; }
    const stream = handle.createReadStream({ start: state.byteOffset, end: state.size - 1, autoClose: false, highWaterMark: 256 * 1024 });
    const parts: Buffer[] = [];
    let length = 0;
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      let start = 0;
      while (start < buffer.length) {
        const end = buffer.indexOf(10, start);
        const segment = buffer.subarray(start, end < 0 ? undefined : end);
        length += segment.length;
        if (end < 0) { parts.push(segment); break; }
        const bytes = parts.length ? Buffer.concat([...parts,segment], length) : segment;
        state.byteOffset += length + 1;
        parts.length = length = 0;
        start = end + 1;
        if (file.source === "codex-app" && !bytes.includes("token_usage_record") && !bytes.includes("session_meta")) continue;
        const line = bytes.toString("utf8");
        if (
          file.source === "agy-cli" &&
          (line.includes("/.config/mau/native/workspaces/") || line.includes("mau/native/agent-host/"))
        ) {
          state.excluded = 1;
          state.byteOffset = state.size;
          return entries;
        }
        if (!line.includes("token_usage_record") && !line.includes("session_meta") && !line.includes("input_tokens")) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (!row || typeof row !== "object") continue;
        if (file.source === "codex-app") {
          const p = row.payload;
          if (row.type === "session_meta") {
            state.excluded = +(p?.originator === "agent_host" || String(p?.cwd).includes("/.config/mau/native/workspaces/"));
            if (typeof p?.id === "string") state.native = digest(p.id);
            if (state.excluded) { state.byteOffset = state.size; return entries; }
          }
          // The app also emits cumulative token_count summaries. Count the
          // per-response record once, excluding inherited history on a fork.
          if (row.type !== "token_usage_record" || !p?.usage) continue;
          if (p.thread_id && state.native && digest(String(p.thread_id)) !== state.native) continue;
          const at = Date.parse(row.timestamp);
          const total = count(p.usage.input_tokens),
            cached = Math.min(total, count(p.usage.cached_input_tokens));
          if (Number.isFinite(at))
            entries.push({
              id: digest(String(p.response_id || state.byteOffset)),
              at,
              input: total - cached,
              cached,
              output: count(p.usage.output_tokens),
            });
        } else if (row.type === "PLANNER_RESPONSE" || row.type === "CHECKPOINT") {
          const at = Date.parse(row.created_at);
          if (Number.isFinite(at))
            entries.push({
              id: String(row.step_index ?? state.byteOffset),
              at,
              input: count(row.input_tokens),
              cached: count(row.cache_read_tokens),
              output: count(row.output_tokens),
            });
        }
      }
    }
  } finally {
    await handle.close();
  }
  return entries;
}

export async function scanLocalUsage(db: DatabaseSync, home: string) {
  const lookup = db.prepare("SELECT * FROM files WHERE file=?");
  const save = db.prepare("INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?)");
  const store = db.prepare("INSERT OR REPLACE INTO external VALUES(?,?,?,?,?,?,?)");
  const remove = db.prepare("DELETE FROM external WHERE file=?");
  for await (const file of candidates(home)) {
    const stat = await lstat(file.path).catch(() => undefined);
    if (!stat?.isFile()) continue;
    const key = digest(file.path),
      inode = stat.dev + ":" + stat.ino;
    const old = lookup.get(key) as unknown as Cursor | undefined;
    if (old && old.inode === inode && old.mtime === stat.mtimeMs && old.size === stat.size) continue;
    const append = old && old.inode === inode && old.size < stat.size;
    const state: Cursor = {
      inode,
      mtime: stat.mtimeMs,
      size: stat.size,
      byteOffset: append ? old.byteOffset : 0,
      native: append ? old.native : (file.native ?? ""),
      excluded: append ? old.excluded : 0,
    };
    const entries = state.size ? await read(file, state).catch(() => undefined) : [];
    if (!entries) continue; // deleted, unreadable, or rotated during this scan
    db.exec("BEGIN");
    try {
      if (!append || state.excluded) remove.run(key);
      if (!state.excluded) for (const e of entries) store.run(key, e.id, file.source, e.at, e.input, e.cached, e.output);
      save.run(key, inode, state.mtime, state.size, state.byteOffset, state.native, state.excluded);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
