import { readFileSync } from "node:fs";
import { join } from "node:path";

export function webBuild(root?: string): string | null {
  if (!root) return null;
  try {
    const id = JSON.parse(readFileSync(join(root, "version.json"), "utf8")).buildId;
    return typeof id === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(id) ? id : null;
  } catch { return null; }
}

export async function probeService(url: string) {
  const read = async (path: string) => {
    try {
      const response = await fetch(url + path, { redirect: "error", signal: AbortSignal.timeout(2000) });
      return response.ok ? await response.json() : null;
    } catch { return null; }
  };
  const [health, version] = await Promise.all([read("/health/live"), read("/version.json")]);
  return { healthy: health?.status === "ok" && health.component === "agent-service",
    buildId: typeof version?.buildId === "string" ? version.buildId : null };
}
