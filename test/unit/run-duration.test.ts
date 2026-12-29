import { expect, it } from "vitest";
import { formatRunDuration } from "../../web/src/screens/run-duration.js";

it.each([
  [14, "14 秒", "14s"],
  [59, "59 秒", "59s"],
  [60, "1 分 0 秒", "1m 0s"],
  [135, "2 分 15 秒", "2m 15s"],
  [3599, "59 分 59 秒", "59m 59s"],
  [3600, "1 小时 0 分", "1h 0m"],
  [3959, "1 小时 5 分", "1h 5m"],
] as const)("formats live and completed durations of %i seconds", (seconds, zh, en) => {
  expect(formatRunDuration(seconds * 1000, true, "live")).toBe(zh);
  expect(formatRunDuration(seconds * 1000, true, "completed")).toBe("用时 " + zh);
  for (const phase of ["live", "completed"] as const) expect(formatRunDuration(seconds * 1000, false, phase)).toBe(en);
});

it("handles missing timestamps and rounds only completed durations", () => {
  expect(formatRunDuration(NaN, true, "live")).toBe("");
  expect(formatRunDuration(NaN, true, "completed")).toBe("");
  expect(formatRunDuration(0, false, "live")).toBe("0s");
  expect(formatRunDuration(0, false, "completed")).toBe("1s");
  expect(formatRunDuration(59_900, false, "live")).toBe("59s");
  expect(formatRunDuration(59_900, false, "completed")).toBe("1m 0s");
});
