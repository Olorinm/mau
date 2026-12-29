import { afterEach, expect, it, vi } from "vitest";
import { blockBuildReload, startBuildVersionWatcher } from "../../web/src/build-version.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("offers an explicit update once per build, checks for new drafts at click time and stops on cleanup", async () => {
  vi.useFakeTimers();
  const reload = vi.fn(), notify = vi.fn<(refresh: () => boolean) => void>();
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { setInterval, clearInterval, location: { reload } });
  let buildId = "new", idle = true;
  const fetcher = vi.fn(async () => Response.json({ buildId }));
  vi.stubGlobal("fetch", fetcher);
  const stop = startBuildVersionWatcher("old", notify, () => idle);
  try {
    idle = false;
    await vi.advanceTimersByTimeAsync(20000);
    expect(notify).not.toHaveBeenCalled();
    idle = true;
    await vi.advanceTimersByTimeAsync(60000);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    const refresh = notify.mock.calls[0]![0], unblock = blockBuildReload(true);
    try { expect(refresh()).toBe(false); } finally { unblock(); }
    expect(reload).not.toHaveBeenCalled();
    buildId = "next";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(refresh()).toBe(false);
    expect(notify.mock.calls[1]![0]()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally { stop(); }
  const count = fetcher.mock.calls.length;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(40000);
  expect(fetcher.mock.calls).toHaveLength(count);
});
