import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Local macOS diagnostics only. Never forward raw rows, IDs, titles or paths. */
export async function telemetryCounts(root: string) {
  const dir = join(root, "telemetry");
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return [];
  const files = (await readdir(dir)).filter(name => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name)).sort().slice(-30);
  const days = [];
  for (const name of files) {
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) continue;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 50_000_000) continue;
      const counts = new Map<string, number>();
      const lines = createInterface({ input: file.createReadStream({ autoClose: false }), crlfDelay: Infinity });
      for await (const line of lines) {
        try {
          const ev: unknown = JSON.parse(line)?.ev;
          if (typeof ev === "string" && /^[a-z_]{1,64}$/.test(ev)) counts.set(ev, (counts.get(ev) ?? 0) + 1);
        } catch { /* A trailing record may still be being written. */ }
      }
      days.push({ date: name.slice(0, 10), counts: Object.fromEntries(counts) });
    } finally { await file.close(); }
  }
  return days;
}
