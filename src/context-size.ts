/**
 * How much of its context a session had used when a run ended, in tokens, as its kernel reported it. Kernels report
 * different things: one the size of each request, one a running total beside the last request, one the occupancy
 * itself. This reads the size of the last model request of the run's own thread, which is what the next turn of the
 * session starts from. A sub-agent of the kernel works in a context of its own, which the next turn does not read:
 * what it reports is left out. `undefined`: the kernel reported nothing that says so (Hermes and OpenClaw report no
 * size in their events), or what it reported cannot be told to be the session's own or its last. A size that is not
 * known is never acted on; a wrong one would be.
 */
import type { Measurement } from "./usage.js";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const sum = (...values: unknown[]) => {
  const numbers = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  return numbers.length ? numbers.reduce((total, value) => total + value, 0) : undefined;
};

/**
 * The context size one Host event states for the run's own thread, if it states one. A Host puts the events of a
 * kernel's sub-agents in the same run, and each kernel marks them in its own way. `thread`: the native thread the
 * run's session is bound to (`session.bound`), which tells a Codex thread from the threads it spawned; without it a
 * Codex event states nothing, because it cannot be told whose it is.
 */
export function contextTokens(event: Record<string, unknown>, thread?: string): number | undefined {
  if (event.type === "usage" && event.scope === "session" && !event.parentCallId && thread && event.threadId === thread)
    return sum(event.contextUsed);
  if (event.type !== "native.notification") return undefined;
  const notification = object(event.notification), params = object(notification.params), method = notification.method;
  // Codex: the usage of the last request, beside the thread's running total. Its input counts what was read from cache.
  // A spawned thread reports the same way, under its own thread id.
  if (method === "thread/tokenUsage/updated") {
    const from = typeof params.threadId === "string" ? params.threadId : event.threadId;
    return thread === undefined || from !== thread ? undefined : sum(object(object(params.tokenUsage).last).inputTokens);
  }
  // Claude: every assistant message carries the usage of the request that produced it; cached input is counted apart.
  // A message of a sub-agent names the tool call that started it.
  if (method === "claude.message" && params.type === "assistant") {
    if (typeof params.parent_tool_use_id === "string") return undefined;
    const usage = object(object(params.message).usage);
    return sum(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
  }
  // ACP: `used` is the occupancy of the context window. OpenCode marks what a child session reports.
  if (method === "session/update" && object(params.update).sessionUpdate === "usage_update")
    return object(object(params.update)._meta)["opencode/child-session"] ? undefined : sum(object(params.update).used);
  // Pi: an assistant message ends with the usage of the request that produced it; cached input is counted apart.
  if (method === "pi/message_end") {
    const model = object(object(params.event).entry).model, assistant = Array.isArray(model) ? model.map(object).filter(message => message.role === "assistant").at(-1) : undefined;
    const usage = object(object(object(params.event).message).usage ?? assistant?.usage);
    return sum(usage.input, usage.cacheRead, usage.cacheWrite);
  }
  return undefined;
}

export const emptyMeasurement = (): Measurement => ({ input: 0, cached: 0, output: 0, peak: 0, measured: false });

// A Codex session total includes previous turns. Its last request is incremental,
// with the cache already included. ACP, Pi and Claude report cache separately.
function measureRun() {
  const result = emptyMeasurement();
  let previousTotal: number | undefined;
  const add = (input: unknown, cached: unknown, output: unknown, replace = false) => {
    if (sum(input, cached, output) === undefined) return;
    if (replace) result.input = result.cached = result.output = 0;
    result.measured = true;
    result.input += sum(input) ?? 0;
    result.cached += sum(cached) ?? 0;
    result.output += sum(output) ?? 0;
  };
  return { result, observe(event: Record<string, unknown>, thread: string | undefined, tokens: number | undefined) {
    if (thread) result.thread = thread;
    if (tokens !== undefined) {
      result.context = tokens;
      result.peak = Math.max(result.peak, tokens);
    }
    if (event.parentCallId || thread && event.threadId && event.threadId !== thread) return;
    if (event.type === "usage") {
      const capacity = sum(event.contextSize);
      if (capacity) result.capacity = capacity;
      if (event.scope === "turn" || event.scope === "native" || event.scope === "response")
        add(event.inputTokens, event.cachedInputTokens, event.outputTokens, event.scope !== "response");
      return;
    }
    if (event.type !== "native.notification" || tokens === undefined) return;
    const notification = object(event.notification), params = object(notification.params);
    if (notification.method === "thread/tokenUsage/updated") {
      const usage = object(params.tokenUsage), last = object(usage.last), total = object(usage.total);
      const capacity = sum(usage.modelContextWindow);
      if (capacity) result.capacity = capacity;
      const counter = sum(total.totalTokens) ?? sum(total.inputTokens, total.outputTokens);
      if (counter !== undefined && counter === previousTotal) return;
      previousTotal = counter;
      const cached = Math.min(tokens, sum(last.cachedInputTokens) ?? 0);
      add(tokens - cached, cached, last.outputTokens);
    } else if (notification.method === "session/update") {
      const capacity = sum(object(params.update).size);
      if (capacity) result.capacity = capacity;
    }
  } };
}

/** The events of one run, as a Host serves them. */
export interface RunEvents { events(runId: string, after: number, limit?: number): Promise<{ events: Array<{ event: Record<string, unknown> }>; cursor: number; hasMore: boolean }> }

/** Pages of a run's events read for its size. A run with more is not read to its end, and its size is not known. */
const EVENT_PAGES = 200;
/**
 * The context size after a run: what the last event of its own thread that states one says. Only a run whose events
 * were read to the last one says so: a size from the middle of a run is an earlier size.
 */
export async function runContextTokens(host: RunEvents, runId: string, onTitle?:(title:string)=>void, onUsage?: (data: Measurement) => void): Promise<number | undefined> {
  const usage = measureRun();
  let tokens: number | undefined, thread: string | undefined, after = 0;
  for (let pages = 0; pages < EVENT_PAGES; pages++) {
    const page = await host.events(runId, after, 500);
    for (const { event } of page.events) {
      if (event.type === "session.bound" && typeof event.threadId === "string") thread = event.threadId;
      else if(event.type==="session_info" && !event.parentCallId && typeof event.title==="string" && thread && event.threadId===thread) onTitle?.(event.title);
      const current = contextTokens(event, thread);
      usage.observe(event, thread, current);
      tokens = current ?? tokens;
    }
    if (!page.hasMore) { onUsage?.(usage.result); return tokens; }
    if (page.cursor === after) return undefined;
    after = page.cursor;
  }
  return undefined;
}
