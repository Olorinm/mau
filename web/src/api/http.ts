import { apiFailure } from "../telemetry";
import { recovery } from "./recovery";
/** A partner the server names beside an error code. */
export interface PartnerRef { id: string; name: string }
/** A stable error code from Mau or Router. Messages are never shown raw. */
export class ApiError extends Error {
  constructor(readonly code: string, readonly status: number,
    readonly details: { retryAfterMs?: number; permissionSession?: string; email?: string; partner?: PartnerRef; partners?: PartnerRef[] } = {}) {
    super(code);
  }
}
const partnerRef = (value: unknown): PartnerRef[] => {
  const { id, name } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return typeof id === "string" && typeof name === "string" ? [{ id, name }] : [];
};
/** Fired on `globalThis` whenever an edge access session (Cloudflare Access) turns out to be expired. */
export const accessExpiredEvent = "mau:access-session-expired";

const code = /^[A-Za-z0-9_]+$/;

interface RequestOptions {
  replay?: boolean;
  token?: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  credentials?: "omit" | "same-origin";
}
export function request<T>(url: string, options: RequestOptions = {}): Promise<T> {
  if (options.token === undefined) return raw<T>(url, options);
  const replay = options.replay ?? (options.method ?? (options.body === undefined ? "GET" : "POST")) === "GET";
  return recovery.run(options.token, replay, token => raw<T>(url, { ...options, token }), options.signal);
}
export async function probeAccount(token: string) {
  return (await raw<{ owner: string }>("/_mau/v1/account", { token, timeoutMs: 4500 })).owner;
}

async function raw<T>(url: string, options: RequestOptions): Promise<T> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  // Bound the whole response, including its body.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs ?? 35_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try {
    const response = await fetch(url, {
      method,
      // Same-origin cookies carry an edge access session (e.g. Cloudflare Access) in front of the console.
      credentials: options.credentials ?? "same-origin",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal,
    });
    // APIs never redirect; a redirect means the edge access session expired and the page must sign in again.
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      if (options.token) throw new ApiError("unexpected_redirect", response.status);
      if (options.token === undefined) globalThis.dispatchEvent?.(new Event(accessExpiredEvent));
      throw new ApiError("access_session_expired", 0);
    }
    if (response.status === 204) return null as T;
    // Rate limiters and proxies may answer with text rather than JSON.
    const data = await response.json().catch(() => { signal.throwIfAborted(); return undefined; }) as Record<string, unknown> | undefined;
    if (!response.ok) {
      const reported = data?.error;
      const header = response.status === 429 ? response.headers.get("Retry-After") : null;
      const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - Date.now();
      throw new ApiError(
        typeof reported === "string" && code.test(reported) ? reported
          : response.status === 429 ? "rate_limited" : "request_failed",
        response.status,
        {
          ...(delay > 0 ? { retryAfterMs: Math.min(delay, 2_147_483_647) } : {}),
          ...(typeof data?.permissionSession === "string" ? { permissionSession: data.permissionSession } : {}),
          // owner_not_configured names the signed-in email so the console can show it.
          ...(typeof data?.email === "string" ? { email: data.email } : {}),
          // Shared-environment refusals name the partner that has the environment, or the partners running in it.
          ...(partnerRef(data?.partner).length ? { partner: partnerRef(data?.partner)[0]! } : {}),
          ...(Array.isArray(data?.partners) ? { partners: data.partners.flatMap(partnerRef) } : {}),
        },
      );
    }
    if (data === undefined) throw new ApiError("invalid_response", response.status);
    return data as T;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof ApiError) apiFailure(error.status, error.code);
    else apiFailure(0, deadline.signal.aborted ? "request_timeout" : "network_error");
    if (deadline.signal.aborted) throw new ApiError("request_timeout", 0);
    if (error instanceof ApiError) throw error;
    throw new ApiError("network_error", 0);
  } finally { clearTimeout(timer); }
}

/** Only https links are rendered as QR codes or opened. */
export function safeExternalUrl(raw: string | undefined): string | undefined {
  if (!raw || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
