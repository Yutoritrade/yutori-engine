import { describe, expect, it } from "vitest";
import { newPosition, termDays } from "../src/engine/position.js";
import { lastFriday, quarterlies } from "../src/engine/quarterly.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;

describe("quarterly expiries", () => {
  it("are the last Friday of the quarter's last month, 08:00 UTC", () => {
    expect(new Date(lastFriday(2026, 11)).toISOString()).toBe("2026-12-25T08:00:00.000Z");
    expect(new Date(lastFriday(2027, 2)).toISOString()).toBe("2027-03-26T08:00:00.000Z");
    expect(new Date(lastFriday(2027, 5)).toISOString()).toBe("2027-06-25T08:00:00.000Z");
    expect(new Date(lastFriday(2027, 8)).toISOString()).toBe("2027-09-24T08:00:00.000Z");
    for (let m = 2; m < 12; m += 3) expect(new Date(lastFriday(2028, m)).getUTCDay()).toBe(5);
  });

  it("offers the ones between a day and the limit away, across the year end", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    expect(quarterlies(now, 120).map((t) => new Date(t).toISOString().slice(0, 10))).toEqual(["2026-12-25", "2027-03-26"]);
    expect(quarterlies(Date.parse("2026-12-24T09:00:00Z"), 120).map((t) => new Date(t).toISOString().slice(0, 10))).toEqual(["2027-03-26"]);
    expect(quarterlies(now, 0)).toEqual([]);
  });

  it("an option on one expires exactly then, priced on the time that is left", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    const expiry = Date.parse("2026-12-25T08:00:00Z");
    const req = { user, symbol: "ETH", coin: "ETH", margin: "isolated" as const, leverage: 5, side: "call" as const, moneyness: 1, days: 0, budget: 100, expiry };
    const pos = newPosition("q1", req, 2000, 0.6, "realized", now);
    expect(pos.expiry).toBe(expiry);
    expect(termDays(req, now)).toBeCloseTo(25.833, 3);
    const same = newPosition("d1", { ...req, expiry: undefined, days: termDays(req, now) }, 2000, 0.6, "realized", now);
    expect(pos.units).toBeCloseTo(same.units, 9);
  });
});
