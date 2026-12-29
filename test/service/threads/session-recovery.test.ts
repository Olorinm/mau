import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, probeAccount } from "../../../web/src/api/http";
import { recovery, rotationEvent, sendingBlocked } from "../../../web/src/api/recovery";
import { ledgerApi } from "../../../web/src/api/ledger";
import { mauApi } from "../../../web/src/api/client";

const old = "a".repeat(64), fresh = "b".repeat(64);
const session = { token: old, owner: "owner" };
const unauthorized = new ApiError("account_session_invalid", 401);
let stop: () => void, events: EventTarget;
const shell = vi.fn(), save = vi.fn();
function desktop() { vi.stubGlobal("webkit", { messageHandlers: { mauNative: { postMessage: shell } } }); }
function rotate(detail: string) { events.dispatchEvent(new CustomEvent(rotationEvent, { detail })); }
beforeEach(() => {
  vi.useFakeTimers();
  events = new EventTarget();
  vi.stubGlobal("addEventListener", events.addEventListener.bind(events));
  vi.stubGlobal("removeEventListener", events.removeEventListener.bind(events));
  vi.stubGlobal("sessionStorage", { setItem: save });
});
afterEach(() => {
  stop?.(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks();
});
it("does no healthy polling and accepts a verified rotation without changing client identity", async () => {
  desktop();
  const probe = vi.fn(), restored = vi.fn();
  stop = recovery.start(session, probe, restored);
  events.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(120000);
  expect(probe).not.toHaveBeenCalled();
  expect(shell).not.toHaveBeenCalled();
  rotate(fresh);
  expect(await recovery.run(old, true, async token => token)).toBe(fresh);
  expect(save).toHaveBeenCalledWith("mau.localToken", fresh);
  expect(restored).toHaveBeenCalledTimes(1);
});
it("joins simultaneous refusals, retries the ticket and keyed message once, never repeats a mutation", async () => {
  desktop();
  stop = recovery.start(session, probeAccount, vi.fn());
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    calls.push({ url, body: options.body });
    return new Headers(options.headers).get("authorization") === "Bearer " + fresh
      ? Response.json({ ticket: "fresh" }) : Response.json({ error: unauthorized.code }, { status: 401 });
  });
  const api = ledgerApi(old);
  const ticket = api.socketTicket();
  const message = api.send("chat", { idempotencyKey: crypto.randomUUID(), text: "hello" });
  await expect(mauApi(old).editAgent("agent", { name: "new" })).rejects.toMatchObject({ status: 401 });
  await vi.advanceTimersByTimeAsync(10);
  expect(shell).toHaveBeenCalledTimes(1);
  expect(calls.filter(c => c.url.endsWith("/account"))).toHaveLength(1);
  rotate(fresh);
  await expect(ticket).resolves.toEqual({ ticket: "fresh" });
  await message;
  const messages = calls.filter(c => c.url.endsWith("/messages"));
  expect(messages).toHaveLength(2);
  expect(messages[0]?.body).toBe(messages[1]?.body);
  expect(calls.filter(c => c.url.endsWith("/agents/agent"))).toHaveLength(1);
});
it("holds queued messages, uses 4s and 30s thresholds, and cancels backoff on recovery", async () => {
  let down = true;
  const probe = vi.fn(async () => { if (down) throw new ApiError("network_error", 0); return session.owner; });
  stop = recovery.start(session, probe, vi.fn());
  const read = recovery.run(old, true, probe);
  const send = vi.fn(async () => "sent");
  await vi.advanceTimersByTimeAsync(3999);
  expect(recovery.snapshot()).toBe("waiting");
  const queued = recovery.run(old, true, send);
  await vi.advanceTimersByTimeAsync(2);
  expect(recovery.snapshot()).toBe("retrying");
  await vi.advanceTimersByTimeAsync(26000);
  expect(recovery.snapshot()).toBe("offline");
  expect(sendingBlocked(recovery.snapshot())).toBe(true);
  expect(send).not.toHaveBeenCalled();
  down = false;
  recovery.retryNow();
  await read;
  await expect(queued).resolves.toBe("sent");
  expect(recovery.snapshot()).toBe("online");
  expect(vi.getTimerCount()).toBe(0);
});
it("keeps local refusal separate from Access and shows help only on a failed manual retry", async () => {
  desktop();
  const refused = async () => { throw unauthorized; };
  stop = recovery.start(session, refused, vi.fn());
  await expect(recovery.run(old, false, refused)).rejects.toBe(unauthorized);
  rotate("refused");
  expect(recovery.snapshot()).toBe("local-auth");
  recovery.retryNow(); rotate("refused");
  expect(recovery.snapshot()).toBe("local-help");
  rotate(fresh);
  expect(recovery.snapshot()).toBe("online");
});
it("requires account confirmation for Edge and clears on focus without repeated probes", async () => {
  const probe = vi.fn().mockResolvedValueOnce(session.owner).mockRejectedValueOnce(unauthorized).mockResolvedValue(session.owner);
  stop = recovery.start({ ...session, token: "" }, probe, vi.fn());
  const refused = async () => { throw unauthorized; };
  await expect(recovery.run("", false, refused)).rejects.toBe(unauthorized);
  expect(recovery.snapshot()).toBe("online");
  await expect(recovery.run("", false, refused)).rejects.toBe(unauthorized);
  expect(recovery.snapshot()).toBe("edge-auth");
  await vi.advanceTimersByTimeAsync(60000);
  expect(probe).toHaveBeenCalledTimes(2);
  events.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(1);
  expect(recovery.snapshot()).toBe("online");
});

it("clears Edge expiry on an in-flight authenticated success", async () => {
  stop = recovery.start({ ...session, token: "" }, async () => { throw unauthorized; }, vi.fn());
  const inFlight = Promise.withResolvers<string>();
  const success = recovery.run("", true, () => inFlight.promise);
  await expect(recovery.run("", false, async () => { throw unauthorized; })).rejects.toBe(unauthorized);
  expect(recovery.snapshot()).toBe("edge-auth");
  inFlight.resolve("ok");
  await success;
  expect(recovery.snapshot()).toBe("online");
});

it("does not probe for socket backoff and suppresses a single failure even after four seconds", async () => {
  const probe = vi.fn();
  stop = recovery.start(session, probe, vi.fn());
  recovery.socket(1);
  await vi.advanceTimersByTimeAsync(4100);
  expect(recovery.snapshot()).toBe("waiting");
  recovery.socket(2);
  expect(recovery.snapshot()).toBe("retrying");
  recovery.socket(0);
  expect(recovery.snapshot()).toBe("online");
  expect(probe).not.toHaveBeenCalled();
});

it("keeps one Host's transport and protocol errors local to the progress reader", async () => {
  const probe = vi.fn();
  stop = recovery.start(session, probe, vi.fn());
  for (const [code, status] of [["host_unavailable", 503], ["host_offline", 503], ["invalid_response", 502]] as const) {
    const error = new ApiError(code, status);
    await expect(recovery.run(old, true, async () => { throw error; })).rejects.toBe(error);
    expect(recovery.snapshot()).toBe("online");
  }
  await vi.advanceTimersByTimeAsync(35000);
  expect(probe).not.toHaveBeenCalled();
});

it.each(["steer_outcome_unknown", "steer_failed"])("keeps %s local to the steer without recovery or replay", async code => {
  const probe = vi.fn();
  stop = recovery.start(session, probe, vi.fn());
  const send = vi.fn().mockRejectedValue(new ApiError(code, 503));
  await expect(recovery.run(old, true, send)).rejects.toMatchObject({ code });
  await vi.advanceTimersByTimeAsync(10000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(probe).not.toHaveBeenCalled();
  expect(recovery.snapshot()).toBe("online");
});
