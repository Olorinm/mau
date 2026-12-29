/** datetime-local has no offset. Its digits represent wall time in the rule's zone. */
export function localMinute(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`;
}

/** Test the offsets on both sides of a clock change. Reject gaps and use the earlier instant in overlaps. */
export function scheduledInstant(value: string, zone: string) {
  if (!value) return "";
  const stamp = Date.parse(value + "Z"), day = 86_400_000;
  if (!Number.isFinite(stamp)) return "";
  for (const sample of [stamp - day, stamp, stamp + day]) {
    const offset = Date.parse(localMinute(sample, zone) + "Z") - sample;
    const candidate = stamp - offset;
    if (localMinute(candidate, zone) === value) return new Date(candidate).toISOString();
  }
  return "";
}
