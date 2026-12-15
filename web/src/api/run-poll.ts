import { ApiError } from "./http";
import { RunReader, type RunSnapshot, type runApi } from "./runs";

export function retryable(error: unknown, terminal: boolean) {
  if (!(error instanceof ApiError) || error.code === "invalid_response" || error.code.endsWith("_scope_mismatch")) return false;
  if ([401, 403, 404].includes(error.status)) return false;
  if (error.code === "environment_not_ready") return !terminal;
  return ["network_error", "request_timeout", "host_unavailable", "host_offline"].includes(error.code)
    || error.status === 408 || error.status === 429 || error.status >= 500;
}

const delays = [1000, 2000, 4000, 8000, 15000];
export function backoff(count: number, error: unknown) {
  const delay = delays[Math.min(count - 1, delays.length - 1)]!;
  return Math.max(Math.round(delay * (0.8 + 0.4 * Math.random())),
    error instanceof ApiError ? error.details.retryAfterMs ?? 0 : 0);
}

type Failure = { error: unknown; count: number; since: number; next: number };

/** One mounted run, one scheduler (Query's interval). No sleeping queryFn:
 * explicit refreshes after answering an interaction always run immediately. */
export class RunPoll {
  failure: Failure | undefined;
  private rebuilding = false;
  constructor(private api: ReturnType<typeof runApi>, private claimId: string, private runId: string | null | undefined) {}

  interval(error: unknown, data: RunSnapshot | undefined, terminal: boolean) {
    if (error) {
      if (!retryable(error, terminal)) return false;
      if ((terminal || data?.detail.run.status && data.detail.run.status !== "running") &&
          (this.failure?.count ?? 0) > 3) return false;
      return Math.max(1, (this.failure?.next ?? Date.now() + 1000) - Date.now());
    }
    return !data || data.more || data.detail.run.status === "running" ? 1000 : false;
  }

  async read(snapshot: RunSnapshot | undefined, signal: AbortSignal): Promise<RunSnapshot> {
    for (;;) {
      const batch = new AbortController();
      try {
        const reader = new RunReader(this.api, this.claimId, this.rebuilding ? undefined : snapshot);
        const result = await reader.catchUp(AbortSignal.any([signal, batch.signal]));
        signal.throwIfAborted();
        if (result.view.runId !== this.runId) throw new ApiError("host_run_scope_mismatch", 409);
        this.failure = undefined;
        this.rebuilding = false;
        return result;
      } catch (error) {
        // A rejected Promise.all must not leave its sibling running into the next attempt.
        batch.abort();
        signal.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        if (error instanceof ApiError && error.code === "invalid_response" && !this.rebuilding) {
          this.rebuilding = true;
          continue;
        }
        const count = (this.failure?.count ?? 0) + 1, now = Date.now();
        this.failure = { error, count, since: this.failure?.since ?? now, next: now + backoff(count, error) };
        throw error;
      }
    }
  }
}
