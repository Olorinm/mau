import type { UsageCall } from "./pricing.js";
export const number = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined);
export const identifier = (s: unknown) => (typeof s === "string" && s.length <= 256 && s.trim() ? s.trim() : undefined);
export const dollars = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);
export function evidence(
  id: string,
  u: Record<string, unknown>,
  msg: Record<string, unknown>,
  inclusive = false,
): UsageCall {
  const input = number(u.inputTokens ?? u.input_tokens ?? u.input);
  const cached = number(
    u.cachedInputTokens ?? u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cacheRead ?? u.cache_read_tokens,
  );
  const cacheWrite = number(
    u.cacheWriteInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite ?? u.cache_write_tokens,
  );
  const output = number(u.outputTokens ?? u.output_tokens ?? u.output);
  return {
    id,
    provider: identifier(
      msg.provider ?? msg.providerId ?? msg.provider_id ?? msg.model_provider ?? msg.modelProvider ??
        u.provider ?? u.providerId ?? u.provider_id ?? u.model_provider ?? u.modelProvider,
    ),
    model: identifier(msg.model ?? msg.modelId ?? msg.model_id ?? u.model ?? u.modelId ?? u.model_id),
    cached,
    cacheWrite,
    output,
    reasoning: number(u.reasoningTokens ?? u.reasoningOutputTokens ?? u.reasoning_tokens ?? u.reasoning_output_tokens),
    costUsd: dollars(u.costUsd ?? u.total_cost_usd),
    input: inclusive ? (input != null && cached != null && cached <= input ? input - cached : undefined) : input,
    ...(inclusive && { inputTotal: input }),
  };
}
export function complete(c: UsageCall) {
  return !c.partial && [c.input, c.cached, c.cacheWrite, c.output].every((v) => number(v) != null);
}
