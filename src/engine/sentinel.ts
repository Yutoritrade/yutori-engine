// The sentinel watches for keys used by someone other than the engine. It only reads.
//
//  - Agent keys: a fill on a trader's Hyperliquid account from an order the engine did not send.
//    One such account is reported (it may be the trader's own hand trade); three or more within
//    ten minutes look like stolen agent keys, so new positions are paused as well. Liquidations are
//    reported but never counted: a crash liquidates many accounts at once, and that is no leak.
//  - The engine wallet on Elysium: a transaction from it that the engine did not sign (sent.ts).
//    Only someone holding its key can send one, so new positions are paused and the Safe should
//    pull the emergency stop.

import { existsSync, writeFileSync } from "node:fs";
import type { Alert } from "./alert.js";
import type { Exchange } from "./exchange.js";
import { wasSent } from "./sent.js";
import type { Store } from "./store.js";

const LEAK_WINDOW_MS = 10 * 60_000;
/** Accounts trading outside the engine within the window that make it look like a leak. */
const LEAK_ACCOUNTS = 3;
/** A fill this fresh is left to the next check: the engine may not have noted its own order yet. */
const SETTLE_MS = 20_000;
/** After a start, transactions are not judged for this long: the process before may still have had some in flight. */
const START_GRACE_MS = 120_000;
/** One warning per account per hour about trades outside the engine. */
const WARN_EVERY_MS = 3_600_000;

export interface SentinelOptions {
  exchange: Exchange;
  store: Store;
  alert: Alert;
  pauseFile: string;
  /** The engine wallet on Elysium, when the token is on. */
  operator?: () => `0x${string}` | null;
  /** The chain explorer's API (Blockscout `txlist`). */
  explorerApi?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export class Sentinel {
  private readonly startedAt: number;
  private lastFillCheck: number;
  /** When each account last showed a foreign fill. */
  private foreign = new Map<string, number>();
  private warned = new Map<string, number>();
  private seenFills = new Set<string>();
  private reportedTx = new Set<string>();

  constructor(private readonly o: SentinelOptions) {
    this.startedAt = (o.now ?? Date.now)();
    this.lastFillCheck = this.startedAt;
  }

  private now() {
    return (this.o.now ?? Date.now)();
  }

  private pause(reason: string) {
    if (existsSync(this.o.pauseFile)) return;
    writeFileSync(this.o.pauseFile, `${new Date(this.now()).toISOString()} sentinel: ${reason}\n`);
  }

  async check() {
    await this.checkFills().catch((e: unknown) => console.warn(`[sentinel] fills: ${(e as Error).message}`));
    await this.checkOperator().catch((e: unknown) => console.warn(`[sentinel] operator: ${(e as Error).message}`));
  }

  /** Fills on the accounts the engine trades that came from orders it did not send. */
  async checkFills() {
    const ex = this.o.exchange;
    if (ex.network === "paper" || !ex.foreignFills) return;
    const now = this.now();
    // A minute of overlap: a fill can show up in the history a little after it happened.
    const since = Math.max(this.startedAt, this.lastFillCheck - 60_000);
    this.lastFillCheck = now;
    const positions = this.o.store.positions();
    const users = [...new Set(positions.filter((p) => p.status === "open").map((p) => p.user.toLowerCase()))] as `0x${string}`[];
    // The engine's own stops, by client id: a stop that fires after a restart is still the engine's.
    const cloids = new Set(positions.flatMap((p) => (p.backstop ? [p.backstop.cloid.toLowerCase()] : [])));
    for (const user of users) {
      const all = await ex.foreignFills(user, since, cloids).catch(() => []);
      // Too fresh to judge, or already counted in an earlier check (the windows overlap).
      const fills = all.filter((f) => f.time <= now - SETTLE_MS && !this.seenFills.has(`${user}:${f.oid}:${f.time}`));
      if (!fills.length) continue;
      for (const f of fills) this.seenFills.add(`${user}:${f.oid}:${f.time}`);
      const trades = fills.filter((f) => !f.liquidation);
      if (trades.length) this.foreign.set(user, now);
      if (now - (this.warned.get(user) ?? 0) < WARN_EVERY_MS) continue;
      this.warned.set(user, now);
      const what = fills
        .slice(0, 3)
        .map((f) => `${f.sz} ${f.coin} at ${f.px}${f.liquidation ? " (liquidation)" : ""}`)
        .join(", ");
      const how = trades.length ? "traded outside the engine" : "was liquidated by Hyperliquid";
      await this.o.alert("warn", `account ${user} ${how}: ${what}${fills.length > 3 ? ` and ${fills.length - 3} more` : ""}`);
    }
    for (const [u, t] of this.foreign) if (now - t > LEAK_WINDOW_MS) this.foreign.delete(u);
    if (this.seenFills.size > 20_000) this.seenFills.clear();
    if (this.foreign.size >= LEAK_ACCOUNTS) {
      this.pause("trades outside the engine on several accounts");
      await this.o.alert(
        "critical",
        `${this.foreign.size} accounts traded outside the engine within 10 minutes: agent keys may be stolen. New positions are paused.`,
      );
    }
  }

  /** Transactions from the engine wallet that the engine did not sign. */
  async checkOperator() {
    const operator = this.o.operator?.();
    if (!operator || !this.o.explorerApi) return;
    const url = `${this.o.explorerApi}?module=account&action=txlist&address=${operator}&sort=desc&page=1&offset=50`;
    const res = (await (this.o.fetch ?? fetch)(url, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json())) as {
      result?: { hash: string; from: string; timeStamp: string; to?: string }[] | string;
    };
    if (!Array.isArray(res.result)) return;
    const strange = res.result.filter(
      (t) =>
        t.from.toLowerCase() === operator.toLowerCase() &&
        Number(t.timeStamp) * 1000 > this.startedAt + START_GRACE_MS &&
        !wasSent(t.hash) &&
        !this.reportedTx.has(t.hash.toLowerCase()),
    );
    if (!strange.length) return;
    for (const t of strange) this.reportedTx.add(t.hash.toLowerCase());
    this.pause("a transaction from the engine wallet the engine did not send");
    await this.o.alert(
      "critical",
      `the engine wallet ${operator} sent ${strange.length} transaction(s) the engine did not sign (${strange
        .slice(0, 3)
        .map((t) => t.hash)
        .join(", ")}): its key may be stolen. New positions are paused; pull the emergency stop on the multisig page.`,
    );
  }
}
