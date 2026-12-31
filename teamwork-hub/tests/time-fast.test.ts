import { formatInTimeZone } from "date-fns-tz";
import { describe, expect, it } from "vitest";
import { fmt, localYmd, todayLocal } from "@/lib/time";

describe("fast local dates agree with the date library", () => {
  // Zones with whole, half and quarter hour offsets, and one with a half-hour clock change.
  const zones = ["America/Indiana/Indianapolis", "America/Chicago", "UTC", "Asia/Kolkata", "Asia/Kathmandu", "Australia/Lord_Howe", "Pacific/Auckland"];
  it.each(zones)("%s, over seven years including every clock change", (tz) => {
    for (let ms = Date.UTC(2021, 0, 1); ms < Date.UTC(2028, 0, 1); ms += 5 * 3_600_000 + 7 * 60_000 + 13_501) {
      const d = new Date(ms);
      const want = formatInTimeZone(d, tz, "yyyy-MM-dd HH:mm");
      if (`${localYmd(d, tz)} ${fmt(d, "HH:mm", tz)}` !== want) expect(`${localYmd(d, tz)} ${fmt(d, "HH:mm", tz)}`, d.toISOString()).toBe(want);
    }
  });
  it("every minute around the Indiana spring and autumn changes", () => {
    const tz = "America/Indiana/Indianapolis";
    for (const start of [Date.UTC(2026, 2, 8, 4), Date.UTC(2026, 10, 1, 3)])
      for (let m = 0; m < 360; m++) {
        const d = new Date(start + m * 60_000 + 59_999);
        expect(`${localYmd(d, tz)} ${fmt(d, "HH:mm", tz)}`).toBe(formatInTimeZone(d, tz, "yyyy-MM-dd HH:mm"));
      }
  });
  it("still refuses an invalid date", () => {
    expect(() => localYmd(new Date("nope"))).toThrow();
    expect(() => todayLocal("America/Chicago", new Date(NaN))).toThrow();
  });
});
