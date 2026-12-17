/**
 * Quarterly options: one fixed expiry per quarter, the last Friday of March, June, September and
 * December at 08:00 UTC, as on the listed options venues. Everyone who picks a quarter expires at
 * the same moment, unlike the 1–30 day options that run from the moment they open.
 */

const DAY_MS = 86_400_000;

/** The last Friday of `month` (0–11) in `year`, 08:00 UTC. */
export function lastFriday(year: number, month: number): number {
  const last = new Date(Date.UTC(year, month + 1, 0, 8)); // the month's last day
  const back = (last.getUTCDay() - 5 + 7) % 7; // Friday is 5
  return last.getTime() - back * DAY_MS;
}

/** The quarterly expiries a new option may pick: at least a day away and at most `maxDays` out. */
export function quarterlies(now: number, maxDays: number): number[] {
  const out: number[] = [];
  const y = new Date(now).getUTCFullYear();
  for (let year = y; year <= y + 2; year++) {
    for (const month of [2, 5, 8, 11]) {
      const t = lastFriday(year, month);
      if (t - now >= DAY_MS && t - now <= maxDays * DAY_MS) out.push(t);
    }
  }
  return out;
}
