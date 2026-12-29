import { expect, it } from "vitest";

it("rejects missing wall times, chooses the earlier overlap and preserves fractional offsets", async () => {
  const { scheduledInstant, localMinute } = await import("../../web/src/screens/schedule-time.js");
  expect(scheduledInstant("2030-03-10T02:30", "America/New_York")).toBe("");
  expect(scheduledInstant("2030-11-03T01:30", "America/New_York")).toBe("2030-11-03T05:30:00.000Z");
  expect(scheduledInstant("2030-07-15T09:15", "Asia/Kathmandu")).toBe("2030-07-15T03:30:00.000Z");
  expect(localMinute(Date.parse("2030-07-15T03:30:00Z"), "Asia/Kathmandu")).toBe("2030-07-15T09:15");
});
