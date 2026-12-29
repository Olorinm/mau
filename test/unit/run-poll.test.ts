import { afterEach, expect, it, vi } from "vitest";
import { ApiError, request } from "../../web/src/api/http";
import { backoff, retryable, RunPoll } from "../../web/src/api/run-poll";
import type { runApi } from "../../web/src/api/runs";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture() {
  const events = vi.fn(async (_id: string, after: number) => ({
    events: [{ sequence: after + 1, event: { runId: "r", type: "assistant.delta", text: String(after) } }],
    cursor: after + 1, hasMore: false, historySource: "host",
  }));
  const run = vi.fn(async () => ({ run: { id: "r", status: "running" }, calls: [] }));
  const poll = new RunPoll({run, events} as unknown as ReturnType<typeof runApi>, "c", "r");
  return { run, events, poll, signal: new AbortController().signal };
}

it("backs off consecutive failures and resumes committed progress immediately on demand", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.spyOn(Date, "now").mockReturnValue(100);
  const { events, poll, signal } = fixture();
  const unavailable = new ApiError("operation_failed", 500);
  events.mockRejectedValueOnce(unavailable);
  await expect(poll.read(undefined, signal)).rejects.toBe(unavailable);
  expect(poll.interval(unavailable, undefined, false)).toBe(1000);
  const snapshot = await poll.read(undefined, signal);
  for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
    events.mockRejectedValueOnce(unavailable);
    await expect(poll.read(snapshot, signal)).rejects.toBe(unavailable);
    expect(poll.interval(unavailable, snapshot, false)).toBe(delay);
    expect(snapshot.view.text).toBe("0");
  }
  const result = await poll.read(snapshot, signal);
  expect(result.view.text).toBe("01");
  expect(poll.failure).toBeUndefined();
  expect(poll.interval(null, result, false)).toBe(1000);
});

it("rebuilds from zero once and refuses another invalid page or a different run", async () => {
  const { events, run, poll, signal } = fixture();
  const snapshot = await poll.read(undefined, signal);
  const invalid = new ApiError("invalid_response", 502);
  events.mockRejectedValueOnce(invalid);
  expect((await poll.read(snapshot, signal)).view.text).toBe("0");
  events.mockRejectedValueOnce(invalid).mockRejectedValueOnce(invalid);
  await expect(poll.read(snapshot, signal)).rejects.toBe(invalid);
  expect(events.mock.calls.map(([, after]) => after)).toEqual([0, 1, 0, 1, 0]);
  expect(poll.interval(invalid, snapshot, false)).toBe(false);
  run.mockResolvedValueOnce({ run: { id: "foreign", status: "running" }, calls: [] });
  events.mockResolvedValueOnce({ events: [], cursor: 0, hasMore: false, historySource: "host" });
  await expect(poll.read(snapshot, signal)).rejects.toMatchObject({code:"host_run_scope_mismatch"});
});

it("bounds terminal drains, stops permanent errors and ignores cancellation", async () => {
  const { events, poll, signal } = fixture();
  const snapshot = {...await poll.read(undefined, signal), more: true};
  const error = new ApiError("host_unavailable", 503);
  for (let count = 1; count <= 4; count++) {
    events.mockRejectedValueOnce(error);
    await expect(poll.read(snapshot, signal)).rejects.toBe(error);
    expect(Boolean(poll.interval(error, snapshot, true))).toBe(count <= 3);
  }
  for (const [code, status] of [["unauthorized",401], ["forbidden",403], ["run_not_found",404],
    ["host_run_scope_mismatch",409], ["invalid_response",200]] as const)
    expect(retryable(new ApiError(code,status), false)).toBe(false);
  expect(retryable(new ApiError("environment_not_ready",409), false)).toBe(true);
  expect(retryable(new ApiError("environment_not_ready",409), true)).toBe(false);
  for (const status of [408, 429, 500, 502, 503, 504]) expect(retryable(new ApiError("request_failed", status), false)).toBe(true);
  await expect(poll.read(snapshot, AbortSignal.abort())).rejects.toMatchObject({name:"AbortError"});
  expect(poll.failure?.count).toBe(4);
});

it.each(["45", new Date(45000).toUTCString()])("honors a Retry-After header of %s", async (header) => {
  vi.spyOn(Date, "now").mockReturnValue(0);
  vi.stubGlobal("fetch", async () => new Response("", {status:429, headers:{"Retry-After":header}}));
  const failure = await request("/progress").catch(error => error);
  expect(backoff(1, failure)).toBe(45000);
});
