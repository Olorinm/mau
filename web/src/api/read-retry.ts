import { ApiError } from "./http";

export function readDelay(failures: number, error: unknown) {
  const backoff = Math.min(1000 * 2 ** failures, 15_000);
  return Math.max(backoff, error instanceof ApiError ? error.details.retryAfterMs ?? 0 : 0);
}

/** Only for idempotent reads. Authentication recovery and explicit denials stay with the session layer. */
export const backgroundRead = {
  retry: (_failures: number, error: unknown) =>
    !(error instanceof ApiError) || error.status < 300 || error.status === 408 || error.status === 429 || error.status >= 500,
  retryDelay: readDelay,
  refetchOnReconnect: true,
  refetchOnWindowFocus: true,
};
