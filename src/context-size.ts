/**
 * How much of its context a session had used when a run ended, in tokens, as its kernel reported it. Kernels report
 * different things: one the size of each request, one a running total beside the last request, one the occupancy
 * itself. This reads the size of the last model request of the run's own thread, which is what the next turn of the
 * session starts from. A sub-agent of the kernel works in a context of its own, which the next turn does not read:
 * what it reports is left out. `undefined`: the kernel supplied no reliable occupancy, or what it reported cannot be told to be the session's own or its last. A size that is not
 * known is never acted on; a wrong one would be.
 */
import { number, identifier, evidence, complete } from "./call-evidence.js";
import type { UsageCall } from "./pricing.js";
import type { Measurement } from "./usage.js";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const sum = (...values: unknown[]) => {
  const numbers = values.filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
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
  const notification = object(event.notification),
    params = object(notification.params),
    method = notification.method;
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
    const model = object(object(params.event).entry).model,
      assistant = Array.isArray(model)
        ? model
            .map(object)
            .filter((message) => message.role === "assistant")
            .at(-1)
        : undefined;
    const usage = object(object(object(params.event).message).usage ?? assistant?.usage);
    return sum(usage.input, usage.cacheRead, usage.cacheWrite);
  }
  return undefined;
}

export const emptyMeasurement = (): Measurement => ({ input: 0, cached: 0, output: 0, peak: 0, measured: false });

// Native + projected events are two representations of the same request.
// Pick one family, then reconcile any whole-turn receipt without adding it twice.
function measureRun() {
  const result = emptyMeasurement();
  const raw = new Map<string, UsageCall>(),
    projected = new Map<string, UsageCall>();
  let aggregate: UsageCall | undefined,
    serial = 0;
  const seen = new Set<number>();
  const turns = new Set<string>();
  function observe(e: Record<string, unknown>, thread: string | undefined, tokens: number | undefined) {
    const n = object(e.notification),
      p = object(n.params);
    if (thread) result.thread = thread;
    if (
      e.parentCallId ||
      object(object(p.update)._meta)["opencode/child-session"] ||
      typeof p.parent_tool_use_id === "string" ||
      (thread && e.threadId && thread !== e.threadId)
    )
      return;
    if (tokens !== undefined) {
      result.context = tokens;
      result.peak = Math.max(result.peak, tokens);
    }
    const id = String(++serial);
    if (e.type === "usage") {
      const capacity = number(e.contextSize);
      if (capacity) result.capacity = capacity;
      if (e.scope === "session" || e.semantics === "cumulative" || e.semantics === "occupancy") return;
      const call = evidence(
        identifier(e.responseId ?? e.requestId) ?? id,
        { ...object(e.native), ...e },
        e,
        e.inputIncludesCache === true,
      );
      if (e.scope === "response") projected.set(call.id, call);
      else if (e.scope === "turn" || e.scope === "native")
        aggregate = { ...call, aggregate: true, partial: e.semantics === "unknown" };
      return;
    }
    if (e.type !== "native.notification") return;
    if (n.method === "thread/tokenUsage/updated" && tokens !== undefined) {
      const u = object(p.tokenUsage),
        last = object(u.last),
        total = object(u.total);
      const capacity = number(u.modelContextWindow);
      if (capacity) result.capacity = capacity;
      const counter = number(total.totalTokens) ?? sum(total.inputTokens, total.outputTokens);
      if (counter !== undefined) {
        if (seen.has(counter)) return;
        seen.add(counter);
      }
      const turn = identifier(p.turnId ?? e.turnId);
      if (turn) turns.add(turn);
      const key = identifier(p.responseId ?? last.responseId) ?? id;
      raw.set(key, evidence(key, { ...last, cacheWriteInputTokens: 0 }, { ...p, ...last }, true));
    } else if (n.method === "session/update" && tokens !== undefined) {
      const capacity = number(object(p.update).size);
      if (capacity) result.capacity = capacity;
    } else if (n.method === "claude.message" && p.type === "assistant") {
      const msg = object(p.message),
        key = identifier(msg.id ?? p.requestId) ?? id;
      if (msg.usage) raw.set(key, evidence(key, object(msg.usage), msg));
    } else if (n.method === "claude.message" && p.type === "result") {
      aggregate = { ...evidence(id, { ...object(p.usage), total_cost_usd: p.total_cost_usd }, p), aggregate: true };
    } else if (n.method === "pi/message_end") {
      const event = object(p.event),
        models = object(event.entry).model;
      const msg = object(
        event.message ?? (Array.isArray(models) ? models.map(object).findLast((m) => m.role === "assistant") : undefined),
      );
      const key = identifier(msg.responseId ?? msg.id) ?? id;
      if (msg.usage) raw.set(key, evidence(key, object(msg.usage), msg));
    }
  }
  function finish() {
    let calls = [...(projected.size ? projected : raw).values()];
    const fields = ["input", "cached", "cacheWrite", "output"] as const;
    if (aggregate) {
      const total = aggregate;
      const agrees =
        calls.length && fields.every((k) => total[k] == null || calls.reduce((a, c) => a + (c[k] ?? 0), 0) === total[k]);
      if (!agrees || (!calls.every(complete) && complete(total))) {
        const one = calls.length === 1 ? calls[0] : undefined;
        calls = [
          {
            ...total,
            model: total.model ?? (agrees ? one?.model : undefined),
            provider: total.provider ?? (agrees ? one?.provider : undefined),
          },
        ];
      } else if (total.costUsd != null) {
        // A multi-model total cannot honestly be allocated to individual requests.
        if (calls.length === 1) calls[0]!.costUsd = total.costUsd;
        else result.reportedUsd = total.costUsd;
      }
    }
    if (turns.size === 1) result.nativeTurn = [...turns][0]!;
    result.calls = calls;
    for (const c of calls) {
      result.measured ||= fields.some((k) => c[k] != null);
      for (const k of fields) result[k] = (result[k] ?? 0) + (c[k] ?? 0);
    }
    result.state = !result.measured ? "unavailable" : calls.every(complete) ? "complete" : "partial";
    return result;
  }
  return { observe, finish };
}

/** The events of one run, as a Host serves them. */
export interface RunEvents {
  events(
    runId: string,
    after: number,
    limit?: number,
  ): Promise<{
    events: Array<{ event: Record<string, unknown> }>;
    cursor: number;
    hasMore: boolean;
    historyTruncated?: boolean;
    contentTruncated?: boolean;
  }>;
}

/** Pages of a run's events read for its size. A run with more is not read to its end, and its size is not known. */
const EVENT_PAGES = 200;
/**
 * The context size after a run: what the last event of its own thread that states one says. Only a run whose events
 * were read to the last one says so: a size from the middle of a run is an earlier size.
 */
export async function runContextTokens(
  host: RunEvents,
  runId: string,
  onTitle?: (title: string) => void,
  onUsage?: (data: Measurement) => void,
): Promise<number | undefined> {
  const usage = measureRun();
  let tokens: number | undefined,
    thread: string | undefined,
    after = 0;
  for (let pages = 0; pages < EVENT_PAGES; pages++) {
    const page = await host.events(runId, after, 500);
    if (page.historyTruncated || page.contentTruncated) return undefined;
    for (const { event } of page.events) {
      if (event.type === "session.bound" && typeof event.threadId === "string") thread = event.threadId;
      else if (
        event.type === "session_info" &&
        !event.parentCallId &&
        typeof event.title === "string" &&
        thread &&
        event.threadId === thread
      )
        onTitle?.(event.title);
      const current = contextTokens(event, thread);
      usage.observe(event, thread, current);
      tokens = current ?? tokens;
    }
    if (!page.hasMore) {
      onUsage?.(usage.finish());
      return tokens;
    }
    if (page.cursor <= after) return undefined;
    after = page.cursor;
  }
  return undefined;
}
