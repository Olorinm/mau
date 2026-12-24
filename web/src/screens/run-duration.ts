export function formatRunDuration(ms: number, zh: boolean, phase: "live" | "completed"): string {
  if (!Number.isFinite(ms)) return "";
  const live = phase === "live";
  const seconds = live ? Math.max(0, Math.floor(ms / 1000)) : Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const prefix = zh && !live ? "用时 " : "";
  if (hours) return prefix + (zh ? `${hours} 小时 ${minutes % 60} 分` : `${hours}h ${minutes % 60}m`);
  if (minutes) return prefix + (zh ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes}m ${seconds % 60}s`);
  return prefix + (zh ? `${seconds} 秒` : `${seconds}s`);
}
