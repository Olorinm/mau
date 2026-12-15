import type { HostEvent } from "@olorinm/agent-ui/agent-host";

const categories = new Set(["mcp", "plugin", "auth", "runtime"]);
const codes = new Set(["timeout", "method_not_found", "warning", "error", "mcp_startup_failed", "mcp_call_failed"]);
const sources = new Set(["stderr", "codex_mcp", "codex_skills", "codex_core", "codex_app_server",
  "codex_models_manager", "codex_rmcp_client", "rmcp", "mcpServer/startupStatus/updated", "item/completed"]);
const name = (value: unknown) => typeof value === "string" &&
  /^(?:node_repl|cua_repl|codex_apps|codex_app|agent_host|mcp-[a-f0-9]{12})$/.test(value) ? value : "";
const text = (value: unknown) => typeof value === "string" ? value : "";
const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};

/** Native state is authoritative, including for archives that predate diagnostic codes. */
export function runDiagnostics(events: readonly HostEvent[]) {
  const details = new Map<string, {category: string; trace: string}>();
  const startups = new Map<string, string>();
  const calls = new Set<string>();
  // Some retained pages contain a summary without its adjacent native event.
  const startupSummaries = new Set<string>(), callSummaries = new Set<string>();
  const observedStartup = new Set<string>();
  const toolServers = new Map<string, string>();
  for (const event of events) {
    const row = record(event);
    if (row.type === "diagnostic" && !row.parentCallId) {
      const trace = text(row.code);
      if (["hook_failed","tool_search_failed","retry","rate_limit","runtime_error"].includes(trace))
        details.set("runtime/" + trace, {category:"runtime", trace});
    }
    if (event.type === "native.notification") {
      const notification = record(row.notification), p = record(notification.params);
      const method = notification.method;
      if (method === "host/diagnostic") {
        const category = text(p.category);
        if (!categories.has(category)) continue;
        // Even a legacy or independently deployed Host must not inject arbitrary log text.
        const source = sources.has(text(p.source)) ? text(p.source) : "";
        const code = codes.has(text(p.code)) ? text(p.code) : "";
        const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text(p.timestamp)) ? text(p.timestamp) : "";
        const server = name(p.server);
        if (category === "mcp" && code === "mcp_startup_failed" && source === "mcpServer/startupStatus/updated")
          startupSummaries.add(server);
        if (category === "mcp" && code === "mcp_call_failed" && source === "item/completed")
          callSummaries.add(server);
        const key = [category, source, code, server].join("/");
        details.set(key, { category, trace: [server, code, source, time].filter(Boolean).join(" · ") });
      }
      if (method === "mcpServer/startupStatus/updated") {
        const key = JSON.stringify([p.threadId ?? row.threadId, p.environmentId, p.name]);
        if (p.status === "failed" || p.status === "ready") observedStartup.add(name(p.name));
        if (p.status === "failed") startups.set(key, name(p.name));
        if (p.status === "ready") startups.delete(key);
      }
      if (method === "item/completed") checkCall(record(p.item));
    }
    if (event.type === "native.tool") {
      const native = record(row.native);
      const id = text(row.callId);
      const server = /^mcp__([^\s]+?)__/.exec(text(row.tool) || text(native.name))?.[1];
      if (server && id) toolServers.set(id, server);
      if (row.phase === "finished") {
        checkCall(native);
        // Claude separates tool_use and tool_result, with only the id on the latter.
        const registered = server || toolServers.get(id);
        if (registered && (native.is_error === true || native.isError === true || native.status === "failed"))
          calls.add(name(registered));
      }
    }
  }
  function checkCall(item: Record<string, unknown>) {
    if (item.type === "mcpToolCall" && (item.status === "failed" || item.error != null || record(item.result).isError === true))
      calls.add(name(item.server));
  }
  const failures = new Set(startups.values());
  // Unknown native names are withheld. Host summaries identify them by digest.
  for (const server of startupSummaries)
    if (!observedStartup.has(server.startsWith("mcp-") ? "" : server)) failures.add(server);
  for (const server of callSummaries)
    if (!calls.has(server.startsWith("mcp-") ? "" : server)) calls.add(server);
  return {details: [...details.values()], startupFailures: [...failures], callFailures: [...calls]};
}
