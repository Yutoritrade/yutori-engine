import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { custom, decodeFunctionData, encodeErrorResult, encodeFunctionResult, parseAbi, toHex, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  FORCE_ANYONE_AFTER,
  SETTLE_DELAY,
  hyperEvmKeeperReads,
  OBSERVE_EVERY,
  OnchainKeeper,
  PROBE_CHUNK,
  START_TRIES,
  SWEEP_WATCH,
  type Fn,
  type KeeperChain,
  type KeeperOption,
  type SendResult,
} from "../src/engine/keeper.js";
import { BOOK_ABI, MULTICALL3, STATUS } from "../src/engine/onchain.js";

const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const BOOK2 = "0x00000000000000000000000000000000000000b2" as const;
const PRICING = "0x00000000000000000000000000000000000000c1" as const;
const ACCT = "0x00000000000000000000000000000000000000aa" as const;
const HOUR0 = 1_800_000_000 - (1_800_000_000 % 3600);
const T0 = HOUR0 + 600; // ten minutes past an hour

/** A scripted chain: options per book, answers per call, and a log of what was sent. */
function chain() {
  const opts: Record<string, KeeperOption[]> = { [BOOK]: [], [BOOK2]: [] };
  const answers: Record<string, string | undefined> = {}; // "fn:id" or "fn" → error name; unset: success
  const sent: string[] = [];
  const s = {
    now: T0,
    positions: [] as number[],
    /** account → when its last withdrawal went out (0: none). */
    withdrawals: {} as Record<string, number>,
    broken: new Set<number>(),
    throwOn: "" as string,
    badBook: "" as string,
    neverMines: false,
    receiptTimesOut: false,
    /** Calls ("fn:id") that pass their simulation but revert in their block. */
    revertsInBlock: new Set<string>(),
    inFlight: 0,
    maxInFlight: 0,
    resyncs: 0,
    gas: 1,
    /** Sub-calls per batched simulation. */
    probes: [] as number[],
    probeFails: false,
    /** What a batch answers where it differs from the keeper's own simulation (it should never). */
    probeSays: {} as Record<string, string>,
    /** Calls that simulated on their own (through `send`). */
    simulated: [] as string[],
    markets: [
      { id: 0, live: true },
      { id: 1, live: true },
      { id: 2, live: false },
    ],
  };
  const c: KeeperChain = {
    async time() {
      return s.now;
    },
    async optionCount(book) {
      if (book === s.badBook) throw new Error("execution reverted");
      return opts[book]!.length;
    },
    async option(book, id) {
      if (s.broken.has(id)) throw new Error("rpc timeout");
      return { ...opts[book]![id]! };
    },
    async markets() {
      return s.markets;
    },
    async openPositions() {
      return s.positions;
    },
    async withdrawalAt(_book: string, account: string) {
      return s.withdrawals[account.toLowerCase()] ?? 0;
    },
    // As a real chain's batch: the same answers as a simulation, nothing sent; one call for them all.
    async probe(calls) {
      s.probes.push(calls.length);
      if (s.probeFails) throw new Error("socket hang up");
      return calls.map((p) => {
        const err = s.probeSays[`${p.fn}:${String(p.args.at(-1))}`] ?? answers[`${p.fn}:${String(p.args.at(-1))}`] ?? answers[p.fn];
        return err ? { error: err } : null;
      });
    },
    async send(target: `0x${string}`, fn: Fn, args: readonly unknown[]): Promise<SendResult> {
      const key = `${fn}:${String(args.at(-1))}`;
      const reverts = s.revertsInBlock.has(key);
      s.simulated.push(key);
      if (s.throwOn === fn) throw new Error("socket hang up");
      const err = answers[key] ?? answers[fn];
      if (err) return { ok: false, error: err };
      sent.push(`${target === PRICING ? "pricing" : target === BOOK2 ? "book2" : "book"} ${key}`);
      s.inFlight++;
      s.maxInFlight = Math.max(s.maxInFlight, s.inFlight);
      // as viem does on a real chain: the receipt wait gives up with "timeout" before the pass's own timer
      const done: Promise<boolean | "timeout"> = s.neverMines ? new Promise(() => {}) : s.receiptTimesOut ? Promise.resolve("timeout") : new Promise((r) => setTimeout(() => r(!reverts), 5));
      return { ok: true, hash: "0xh", done: done.then((x) => (s.inFlight--, x)) };
    },
    async resync() {
      s.resyncs++;
    },
    async balance() {
      return s.gas;
    },
  };
  const add = (o: Partial<KeeperOption>, book: `0x${string}` = BOOK) => {
    opts[book]!.push({ status: STATUS.Active, account: ACCT, expiry: T0 + 7 * 86_400, closeAt: 0, okAt: T0, ...o });
    return opts[book]!.length - 1;
  };
  return { c, opts, answers, sent, s, add };
}

function keeper(w: ReturnType<typeof chain>, extra: Partial<ConstructorParameters<typeof OnchainKeeper>[0]> = {}) {
  const alerts: string[] = [];
  const k = new OnchainKeeper({ books: [BOOK], pricing: [], chain: w.c, log: () => {}, alert: (t) => alerts.push(t), now: () => w.s.now * 1000, ...extra });
  return { k, alerts };
}

describe("on-chain keeper: options", () => {
  it("starts a funded option, and calls off one still funding at expiry", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding });
    w.add({ status: STATUS.Funding, expiry: T0 - 1 });
    await keeper(w).k.tick();
    expect(w.sent.sort()).toEqual(["book close:1", "book rebalance:0"]);
  });

  it("waits longer each time a call reverts in its block, never more than two minutes, and goes back to normal once one lands", async () => {
    const w = chain();
    w.add({ status: STATUS.Active, expiry: T0 - 1 }); // past expiry: a close every pass
    w.s.revertsInBlock.add("close:0");
    const { k } = keeper(w);
    const sentAt: number[] = [];
    for (let t = 0; t <= 600; t += 5) {
      w.s.now = T0 + t;
      const before = w.sent.length;
      await k.tick();
      if (w.sent.length > before) sentAt.push(t);
    }
    // 0, then 10, 20, 40, 80, 120, 120 s apart (each wait from when the revert was seen).
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]!);
    expect(gaps.slice(0, 5)).toEqual([10, 20, 40, 80, 120]);
    expect(Math.max(...gaps)).toBe(120);
    expect(sentAt.length).toBeLessThan(12); // was one every pass: 121
    // Once it lands, the next one goes out on the next pass.
    w.s.revertsInBlock.clear();
    w.s.now += 125;
    await k.tick();
    const n = w.sent.length;
    w.s.now += 5;
    await k.tick();
    expect(w.sent.length).toBe(n + 1);
  });

  it("starts only options whose fuel is paid; still calls off an unpaid one at expiry", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding });
    w.add({ status: STATUS.Funding });
    w.add({ status: STATUS.Funding, expiry: T0 - 1 });
    await keeper(w, { fueled: (_b, id) => id === 1 }).k.tick();
    expect(w.sent.sort()).toEqual(["book close:2", "book rebalance:1"]);
  });

  it("a funding option that will not start is paused after a few tries, with one alert", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding });
    const { k, alerts } = keeper(w);
    for (let i = 0; i < START_TRIES + 3; i++) await k.tick();
    expect(w.sent).toHaveLength(START_TRIES);
    expect(alerts.filter((a) => /still funding/.test(a))).toHaveLength(1);
  });

  it("hedges; when there is nothing to trade it marks the option above its floor, well inside 5 minutes", async () => {
    const w = chain();
    w.add({ okAt: T0 - OBSERVE_EVERY });
    w.add({ okAt: T0 - 10 });
    w.answers.rebalance = "NothingToDo";
    await keeper(w).k.tick();
    expect(w.sent).toEqual(["book observe:0"]);
    expect(OBSERVE_EVERY).toBeLessThan(300);
  });

  it("a hedge trade is itself a sighting: no observe after it", async () => {
    const w = chain();
    w.add({ okAt: T0 - 600 });
    await keeper(w).k.tick();
    expect(w.sent).toEqual(["book rebalance:0"]);
  });

  it("the most urgent go first: closes and expiries, then the longest unseen, funding last", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding }); // 0
    w.add({ okAt: T0 - 30 }); // 1
    w.add({ okAt: T0 - 250 }); // 2: nearly out of its window
    w.add({ status: STATUS.Closing, closeAt: T0 - 50 }); // 3
    w.add({ expiry: T0 - 1 }); // 4
    await keeper(w).k.tick();
    expect(w.sent).toEqual(["book close:3", "book close:4", "book rebalance:2", "book rebalance:1", "book rebalance:0"]);
  });

  it("closes at expiry, keeps closing until settled, and force-settles a close stuck two weeks", async () => {
    const w = chain();
    w.add({ expiry: T0 - 5 });
    w.add({ status: STATUS.Closing, closeAt: T0 - 100 });
    w.add({ status: STATUS.Closing, closeAt: T0 - FORCE_ANYONE_AFTER });
    await keeper(w).k.tick();
    expect(w.sent.sort()).toEqual(["book close:0", "book close:1", "book forceSettle:2"]);
  });

  it("a close that cannot settle yet wakes the keeper the moment it can, not a tick later", async () => {
    vi.useFakeTimers();
    try {
      const w = chain();
      w.add({ status: STATUS.Closing, closeAt: T0 - 10 });
      w.answers["close:0"] = "NotYet"; // flat, but its order could still land
      const { k } = keeper(w);
      await k.tick();
      expect(w.sent).toEqual([]);
      delete w.answers["close:0"];
      w.s.now = T0 - 10 + SETTLE_DELAY;
      await vi.advanceTimersByTimeAsync((SETTLE_DELAY - 10) * 1000 - 100);
      expect(w.sent).toEqual([]); // not before it is due
      await vi.advanceTimersByTimeAsync(2_000);
      expect(w.sent).toEqual(["book close:0"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops settled and voided options; watches a settled one's account for a late position for an hour", async () => {
    const w = chain();
    w.add({ status: STATUS.Closed });
    w.add({ status: STATUS.Void, account: "0x00000000000000000000000000000000000000bb" });
    const { k } = keeper(w);
    w.s.positions = [1];
    await k.tick();
    expect(w.sent).toEqual(["book sweep:1"]);
    expect(k.summary()[BOOK.toLowerCase()]!.live).toBe(0);
    w.sent.length = 0;
    w.s.now += SWEEP_WATCH + 1;
    await k.tick();
    expect(w.sent).toEqual([]);
  });

  it("confirms a withdrawal the site asked about once it has left, then stops; never for a book it does not keep", async () => {
    const w = chain();
    const { k } = keeper(w);
    expect(k.askConfirm(BOOK2, ACCT, w.s.now)).toBe(false);
    // an account with no withdrawal: asked for, but nothing is ever sent (the book would clear an empty slot)
    expect(k.askConfirm(BOOK, "0x00000000000000000000000000000000000000cc", w.s.now)).toBe(true);
    await k.tick();
    expect(w.sent).toEqual([]);
    w.s.withdrawals[ACCT.toLowerCase()] = w.s.now - 30;
    expect(k.askConfirm(BOOK, ACCT, w.s.now)).toBe(true);
    w.answers.confirmWithdrawal = "NotYet"; // Hyperliquid has not shown it gone yet
    await k.tick();
    expect(w.sent).toEqual([]);
    delete w.answers.confirmWithdrawal;
    await k.tick();
    expect(w.sent).toEqual([`book confirmWithdrawal:${ACCT}`]);
    w.sent.length = 0;
    await k.tick();
    expect(w.sent).toEqual([]);
    // one that never leaves is given up after the book's own 10 minutes
    w.s.withdrawals[ACCT.toLowerCase()] = w.s.now;
    k.askConfirm(BOOK, ACCT, w.s.now);
    w.answers.confirmWithdrawal = "NotYet";
    w.s.now += 11 * 60 + 1;
    delete w.answers.confirmWithdrawal;
    await k.tick();
    expect(w.sent).toEqual([]);
  });

  it("sends a gift's claim and withdrawal first in the next pass; one withdrawal per gift per 5 minutes", async () => {
    const w = chain();
    const { k } = keeper(w);
    const BOX = "0x00000000000000000000000000000000000000b0" as const;
    expect(k.relay(BOX, "claim", [ACCT, "0x01"])).toBe(true);
    expect(k.relay(BOX, "claim", [ACCT, "0x01"])).toBe(false); // already waiting
    expect(k.relay(BOX, "withdraw", [0, 5_000_000n], 1_000)).toBe(true);
    await k.tick();
    expect(w.sent.slice(0, 2).map((x) => x.split(":")[0])).toEqual(["book claim", "book withdraw"]);
    expect(k.relay(BOX, "withdraw", [0, 5_000_000n], 60_000)).toBe(false);
    expect(k.relay(BOX, "withdraw", [0, 5_000_000n], 1_000 + 5 * 60_000)).toBe(true);
  });

  it("sends a few gift calls a pass, the rest next pass; a withdrawal that did not go out may be asked again at once", async () => {
    const w = chain();
    const { k } = keeper(w);
    const box = (i: number) => `0x00000000000000000000000000000000000000${(0xb0 + i).toString(16)}` as `0x${string}`;
    for (let i = 0; i < 5; i++) expect(k.relay(box(i), "claim", [ACCT, "0x01"])).toBe(true);
    await k.tick();
    expect(w.sent.filter((x) => x.includes(" claim:")).length).toBe(3);
    w.sent.length = 0;
    await k.tick();
    expect(w.sent.filter((x) => x.includes(" claim:")).length).toBe(2);
    // refused on chain (not sent): no 5-minute wait
    w.answers.withdraw = "AccountBusy";
    expect(k.relay(box(9), "withdraw", [0, 5_000_000n], 1_000)).toBe(true);
    await k.tick();
    delete w.answers.withdraw;
    expect(k.relay(box(9), "withdraw", [0, 5_000_000n], 2_000)).toBe(true);
  });

  it("a new option on a settled option's account ends the watch: its hedge is not a leftover", async () => {
    const w = chain();
    w.add({ status: STATUS.Closed });
    const { k } = keeper(w);
    await k.tick();
    w.add({ okAt: T0 });
    w.s.positions = [0];
    w.answers.rebalance = "NothingToDo";
    w.sent.length = 0;
    await k.tick();
    expect(w.sent.filter((x) => x.includes("sweep"))).toEqual([]);
  });

  it("finds new options as they open, in every book version it serves; one book failing never stops another", async () => {
    const w = chain();
    const { k } = keeper(w, { books: [BOOK, BOOK2] });
    await k.tick();
    w.add({ status: STATUS.Funding });
    w.add({ status: STATUS.Funding }, BOOK2);
    w.s.badBook = BOOK;
    await k.tick();
    expect(w.sent).toEqual(["book2 rebalance:0"]);
    w.s.badBook = "";
    await k.tick();
    expect(w.sent).toContain("book rebalance:0");
  });

  it("'not now' answers are quiet; real failures alert once an hour, even when the message carries numbers", async () => {
    const w = chain();
    w.add({ status: STATUS.Closing, closeAt: T0 });
    w.add({ status: STATUS.Funding });
    w.answers["close:0"] = "InFlight";
    const { k, alerts } = keeper(w);
    for (let i = 0; i < 5; i++) {
      w.answers["rebalance:1"] = `Nonce provided for the transaction (${10 + i}) is lower than the current nonce`;
      await k.tick();
    }
    expect(alerts).toHaveLength(1);
  });

  it("one option that cannot be read never holds up the others, and is tried again", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding });
    w.add({ status: STATUS.Funding });
    w.s.broken.add(0);
    const { k } = keeper(w);
    await k.tick();
    expect(w.sent).toEqual(["book rebalance:1"]);
    w.s.broken.clear();
    w.sent.length = 0;
    await k.tick();
    expect(w.sent.sort()).toEqual(["book rebalance:0", "book rebalance:1"]);
  });

  it("a send that throws (node down) is reported and the pass goes on", async () => {
    const w = chain();
    w.add({ status: STATUS.Closing, closeAt: T0 });
    w.add({ status: STATUS.Funding });
    w.s.throwOn = "close";
    const { k, alerts } = keeper(w);
    await k.tick();
    expect(w.sent).toEqual(["book rebalance:1"]);
    expect(alerts[0]).toMatch(/socket hang up/);
  });

  it("a transaction that never mines resets the nonce for the next pass, with an alert", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding });
    w.s.neverMines = true;
    const { k, alerts } = keeper(w);
    await k.tick();
    expect(w.s.resyncs).toBe(1);
    expect(alerts.some((a) => /not mined/.test(a))).toBe(true);
  }, 60_000);

  it("picks up where it left off after a restart; a broken state file starts over instead of crashing", async () => {
    const w = chain();
    const dir = mkdtempSync(join(tmpdir(), "keeper-"));
    const file = join(dir, "k.json");
    w.add({ status: STATUS.Closed });
    w.add({ status: STATUS.Funding });
    await keeper(w, { file }).k.tick();
    w.sent.length = 0;
    const again = keeper(w, { file }).k; // same process: the lock is ours
    expect(again.summary()[BOOK.toLowerCase()]).toEqual({ live: 1, next: 2 });
    await again.tick();
    expect(w.sent).toEqual(["book rebalance:1"]);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json");
    expect(() => keeper(w, { file: bad })).not.toThrow();
  });

  it("a second keeper on the same state file (another live process) refuses to start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-"));
    const file = join(dir, "k.json");
    writeFileSync(`${file}.lock`, String(process.ppid)); // a live process that is not us
    expect(() => keeper(chain(), { file })).toThrow(/another keeper/);
  });
});

describe("on-chain keeper: sightings", () => {
  it("marks only options that may still get the pool's cover: a sighting costs gas", async () => {
    const w = chain();
    const covered = new Set<number>();
    const a = w.add({ okAt: T0 - 3_600 });
    const b = w.add({ okAt: T0 - 3_600 });
    const c = w.add({ okAt: T0 - 3_600, coverable: false }); // a HIP-3 market, or its cover already given up
    covered.add(a);
    covered.add(c);
    w.answers.rebalance = "NothingToDo";
    const { k } = keeper(w, { covered: (_book: string, id: number) => covered.has(id) });
    await k.tick();
    expect(w.sent.filter((x) => x.includes("observe"))).toEqual([`book observe:${a}`]);
    void b;
  });
});

describe("on-chain keeper: price records", () => {
  it("records every live market in the first seconds of the hour, once, and skips delisted ones", async () => {
    const w = chain();
    const { k } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    await k.recordTick(); // ten minutes past: nothing (and this hour already past its window)
    expect(w.sent).toEqual([]);
    w.s.now = HOUR0 + 3600 + 3;
    await k.recordTick();
    await k.recordTick();
    expect(w.sent).toEqual(["pricing record:0", "pricing record:1"]);
  });

  it("retries a market until it is in, and treats one recorded by someone else as done", async () => {
    const w = chain();
    const { k, alerts } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 2;
    w.answers["record:1"] = "socket hang up";
    w.answers["record:0"] = "Done";
    await k.recordTick();
    expect(w.sent).toEqual([]);
    w.answers["record:1"] = undefined;
    w.s.now += 5;
    await k.recordTick();
    expect(w.sent).toEqual(["pricing record:1"]);
    w.s.now = HOUR0 + 3600 + 70;
    await k.recordTick();
    expect(alerts.filter((a) => /not recorded/.test(a))).toEqual([]);
  });

  it("a market not recorded by the end of the window raises one alert for the hour", async () => {
    const w = chain();
    const { k, alerts } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 2;
    w.answers.record = "socket hang up";
    await k.recordTick();
    w.s.now = HOUR0 + 3600 + 61;
    await k.recordTick();
    await k.recordTick();
    expect(alerts.filter((a) => /not recorded this hour/.test(a))).toHaveLength(1);
    expect(k.stats.missedRecordHours).toBe(1);
  });

  it("records all markets in one transaction where the module takes a batch, and reads back what went in", async () => {
    const w = chain();
    w.s.markets = Array.from({ length: 45 }, (_, id) => ({ id, live: id !== 7 }));
    const hours = new Map<number, number>();
    const skip = new Set([3]); // its price read fails on chain this pass: the module skips it
    w.c.lastHours = async (_m, ids) => ids.map((id) => hours.get(id) ?? 0);
    const send = w.c.send.bind(w.c);
    w.c.send = async (target, fn, args) => {
      const r = await send(target, fn, fn === "recordMany" ? [(args[0] as number[]).length] : args);
      if (r.ok && fn === "recordMany") for (const id of args[0] as number[]) if (!skip.has(id)) hours.set(id, Math.floor(w.s.now / 3600));
      return r;
    };
    const { k, alerts } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 3;
    hours.set(5, Math.floor(w.s.now / 3600)); // recorded by someone else already
    await k.recordTick();
    // 44 live, one already in: 43 in three transactions of at most 20, never one per market
    expect(w.sent).toEqual(["pricing recordMany:20", "pricing recordMany:20", "pricing recordMany:3"]);
    expect(k.stats.records).toBe(42);
    skip.clear();
    w.s.now += 5;
    await k.recordTick(); // only the skipped one is sent again
    expect(w.sent.at(-1)).toBe("pricing recordMany:1");
    w.s.now = HOUR0 + 3600 + 70;
    await k.recordTick();
    expect(alerts.filter((a) => /not recorded/.test(a))).toEqual([]);
  });

  it("a module without recordMany (an older one) is recorded one market at a time", async () => {
    const w = chain();
    w.c.lastHours = async (_m, ids) => ids.map(() => 0);
    w.answers.recordMany = "function selector was not recognized";
    const { k } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 3;
    await k.recordTick();
    expect(w.sent).toEqual(["pricing record:0", "pricing record:1"]);
    w.s.now += 3600;
    await k.recordTick();
    expect(w.sent.slice(2)).toEqual(["pricing record:0", "pricing record:1"]); // not asked for a batch again
  });

  it("a keeper started after the hour's window does not report the hour as missed (it cannot know)", async () => {
    const w = chain();
    const { k, alerts } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 2_040; // 34 minutes in: started late
    await k.recordTick();
    expect(alerts).toEqual([]);
  });

  it("raises one alert an hour when the keeper's own gas runs low", async () => {
    const w = chain();
    w.s.gas = 0.01;
    const { k, alerts } = keeper(w);
    await k.tick();
    await k.tick();
    expect(alerts.filter((a) => /top it up/.test(a))).toHaveLength(1);
    expect(k.stats.gas).toBe(0.01);
    w.s.now += 3_601;
    await k.tick();
    expect(alerts.filter((a) => /top it up/.test(a))).toHaveLength(1); // the same kind within the hour of alerts
  });

  it("a receipt wait that gives up (as on a real chain) resyncs the nonce; it is not taken for a revert", async () => {
    const w = chain();
    w.add({ status: STATUS.Funding });
    w.s.receiptTimesOut = true;
    const { k, alerts } = keeper(w);
    await k.tick();
    expect(w.s.resyncs).toBe(1);
    expect(alerts.some((a) => /reverted on chain/.test(a))).toBe(false);
  });

  it("never more than a few transactions in flight from the keeper's key", async () => {
    const w = chain();
    for (let i = 0; i < 20; i++) w.add({ status: STATUS.Funding });
    await keeper(w).k.tick();
    expect(w.sent).toHaveLength(20);
    expect(w.s.maxInFlight).toBeLessThanOrEqual(6);
  });

  it("an option its owner started without fuel is not hedged or marked: closed only where the core allows, one alert", async () => {
    const w = chain();
    w.add({ okAt: T0 - 600 }); // unfueled, unseen for a while
    w.add({ okAt: T0 - 600 }); // fueled
    w.answers["close:0"] = "NotYet"; // above its floor, before expiry: the core lets only its owner close it
    const { k, alerts } = keeper(w, { unfueled: (_b, id) => id === 0 });
    await k.tick();
    await k.tick();
    expect(w.sent.filter((x) => x.endsWith(":0"))).toEqual([]);
    expect(w.sent).toContain("book rebalance:1");
    expect(alerts.filter((a) => /without its fuel/.test(a))).toHaveLength(1);
    w.answers["close:0"] = undefined; // at its floor anyone may close it
    await k.tick();
    expect(w.sent).toContain("book close:0");
    expect(w.sent.filter((x) => x.endsWith(":0") && !x.includes("close"))).toEqual([]);
  });

  it("a record whose receipt wait gave up is not counted as in: it is sent again", async () => {
    const w = chain();
    w.s.markets = [{ id: 0, live: true }];
    w.s.receiptTimesOut = true;
    const { k } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 3;
    await k.recordTick();
    w.s.now += 5;
    await k.recordTick();
    expect(w.sent).toEqual(["pricing record:0", "pricing record:0"]);
  });

  it("the nonce is never reset while the other timer still has a transaction in flight", async () => {
    const w = chain();
    w.s.markets = [{ id: 0, live: true }];
    w.add({ status: STATUS.Funding });
    w.s.receiptTimesOut = true; // the option pass's transaction never shows mined
    let release = () => {};
    const held = new Promise<boolean>((r) => (release = () => r(true)));
    const send = w.c.send.bind(w.c);
    w.c.send = async (t, fn, a) => {
      const r = await send(t, fn, a);
      return r.ok && fn === "record" ? { ...r, done: held } : r; // the record is still on its way
    };
    const { k } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 3;
    const recording = k.recordTick();
    await new Promise((r) => setTimeout(r, 20));
    await k.tick();
    expect(w.s.resyncs).toBe(0); // a reset now would hand the record's nonce out again
    release();
    await recording;
    expect(w.s.resyncs).toBe(1); // once nothing is in flight
  });

  it("a batch that fails for a timeout or an RPC error is tried again as a batch; only a missing function goes one by one", async () => {
    const w = chain();
    w.c.lastHours = async (_m, ids) => ids.map(() => 0);
    w.answers.recordMany = "The request took too long to respond.";
    const { k } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }] });
    w.s.now = HOUR0 + 3600 + 3;
    await k.recordTick();
    expect(w.sent).toEqual([]); // nothing one by one
    w.answers.recordMany = undefined;
    w.s.now += 2;
    await k.recordTick();
    expect(w.sent).toEqual(["pricing recordMany:0,1"]); // still a batch
    // A revert with no data at all: the function is not there.
    const w2 = chain();
    w2.c.lastHours = async (_m, ids) => ids.map(() => 0);
    const send = w2.c.send.bind(w2.c);
    w2.c.send = async (t, fn, a) => (fn === "recordMany" ? { ok: false, error: 'The contract function "recordMany" reverted.', missing: true } : send(t, fn, a));
    const k2 = keeper(w2, { pricing: [{ module: PRICING, book: BOOK }] }).k;
    w2.s.now = HOUR0 + 3600 + 3;
    await k2.recordTick();
    expect(w2.sent).toEqual(["pricing record:0", "pricing record:1"]);
  });

  it("a record pass that fails midway still counts its one-by-one records as in flight, and no more", async () => {
    const w = chain();
    const PRICING2 = "0x00000000000000000000000000000000000000c2" as const;
    w.c.lastHours = async (m, ids) => {
      if (m === PRICING2) throw new Error("rpc down");
      return ids.map(() => 0);
    };
    let release = () => {};
    const held = new Promise<boolean>((r) => (release = () => r(true)));
    const send = w.c.send.bind(w.c);
    w.c.send = async (t, fn, a) => {
      await new Promise((r) => setTimeout(r, 5)); // the one-by-one sends go out after the pass has failed
      const r = await send(t, fn, a);
      return r.ok ? { ...r, done: held } : r;
    };
    const { k } = keeper(w, { pricing: [{ module: PRICING, book: BOOK }, { module: PRICING2, book: BOOK }] });
    (k as unknown as { singleOnly: Set<string> }).singleOnly.add(PRICING);
    w.s.now = HOUR0 + 3600 + 3;
    await k.recordTick();
    await new Promise((r) => setTimeout(r, 30));
    expect(w.sent).toEqual(["pricing record:0", "pricing record:1"]);
    expect((k as unknown as { flying: number }).flying).toBe(0);
    release();
  });
});

describe("on-chain keeper: batched simulations", () => {
  it("one batch answers every option: 'not now' answers skip, the rest simulate as the keeper and go out as before", async () => {
    const w = chain();
    w.add({ okAt: T0 - 10 }); // 0: NothingToDo, no observe due
    w.add({ okAt: T0 - 600 }); // 1: NothingToDo, then an observe that goes through
    w.add({ okAt: T0 - 600 }); // 2: NotYet, observe NotYet too
    w.add({ okAt: T0 - 20 }); // 3: a hedge trade
    w.add({ okAt: T0 - 30 }); // 4: InFlight
    w.add({ okAt: T0 - 40 }); // 5: a real failure: alerted, as before
    w.add({ status: STATUS.Funding }); // 6: starts
    w.add({ status: STATUS.Closing, closeAt: T0 }); // 7: close is never batched (its owner may)
    Object.assign(w.answers, { "rebalance:0": "NothingToDo", "rebalance:1": "NothingToDo", "rebalance:2": "NotYet", "observe:2": "NotYet", "rebalance:4": "InFlight", "rebalance:5": "ReadFailed" });
    const { k, alerts } = keeper(w);
    await k.tick();
    expect(w.sent).toEqual(["book close:7", "book observe:1", "book rebalance:3", "book rebalance:6"]);
    expect(w.s.probes).toEqual([9]); // rebalance for 0..6, observe for the two due: one batch
    // Only what may go out, or failed for real, simulated on its own: never the 'not now' ones.
    expect(w.s.simulated.sort()).toEqual(["close:7", "observe:1", "rebalance:3", "rebalance:5", "rebalance:6"]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/rebalance .*#5 failed: ReadFailed/);
  });

  it("a batch's answer other than 'not now' (say, gas ran short inside it) decides nothing: the keeper's own simulation does", async () => {
    const w = chain();
    w.add({ okAt: T0 - 600 });
    w.s.probeSays["rebalance:0"] = "LowGas";
    const { k, alerts } = keeper(w);
    await k.tick();
    expect(w.sent).toEqual(["book rebalance:0"]);
    expect(alerts).toEqual([]);
  });

  it("a batch that fails as a whole: every call simulates on its own, the same decisions, said once", async () => {
    const run = async (fails: boolean) => {
      const w = chain();
      w.add({ okAt: T0 - 600 });
      w.add({ okAt: T0 - 10 });
      w.add({ status: STATUS.Funding });
      w.answers["rebalance:0"] = "NothingToDo";
      w.answers["rebalance:1"] = "NothingToDo";
      w.s.probeFails = fails;
      const lines: string[] = [];
      const k = new OnchainKeeper({ books: [BOOK], pricing: [], chain: w.c, log: (l) => lines.push(l), now: () => w.s.now * 1000 });
      await k.tick();
      await k.tick();
      return { sent: w.sent.slice().sort(), simulated: w.s.simulated.length, said: lines.filter((l) => /batched simulations failed/.test(l)).length };
    };
    const batched = await run(false);
    const alone = await run(true);
    expect(alone.sent).toEqual(batched.sent);
    expect(alone.said).toBe(1);
    expect(batched.said).toBe(0);
    expect(alone.simulated).toBeGreaterThan(batched.simulated); // each call simulated on its own
  });

  it("many options: batches of at most PROBE_CHUNK calls, each just ahead of its options", async () => {
    const w = chain();
    for (let i = 0; i < 70; i++) w.add({ okAt: T0 - 10 - i });
    w.answers.rebalance = "NothingToDo";
    await keeper(w).k.tick();
    expect(w.s.probes).toEqual([PROBE_CHUNK, 70 - PROBE_CHUNK]);
    expect(w.s.simulated).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  it("after the receipts of a full flight land, what is left is simulated again before it decides", async () => {
    const w = chain();
    for (let i = 0; i < 9; i++) w.add({ status: STATUS.Funding });
    await keeper(w).k.tick();
    expect(w.sent).toHaveLength(9);
    expect(w.s.probes).toEqual([9, 2]); // the last two again, once six had landed (the seventh simulates on its own)
  });
});

describe("on-chain keeper: the HIP-3 floor rule", () => {
  it("a young breach sighting: a close (clears it, or closes after the minute), else an observe; old or none: the usual rebalance", async () => {
    const w = chain();
    w.add({ dex: 1, okAt: T0 - 10 });
    let at = T0 - 30;
    let reads = 0;
    w.c.breachAt = async () => (reads++, at);
    await keeper(w).k.tick();
    expect(w.sent).toEqual(["book close:0"]);
    w.answers.close = "NotYet"; // the mark is below too, and the minute is not over
    await keeper(w).k.tick();
    expect(w.sent.at(-1)).toBe("book observe:0");
    w.answers.observe = "NotYet"; // below at the oracle too
    w.answers.rebalance = "NotYet";
    const before = w.sent.length;
    await keeper(w).k.tick();
    expect(w.sent.length).toBe(before); // nothing simulates: nothing sent
    w.answers.rebalance = undefined;
    at = T0 - 200; // stale: the core starts it over itself
    await keeper(w).k.tick();
    expect(w.sent.at(-1)).toBe("book rebalance:0");
    // A market on Hyperliquid's own dex has no such rule: breachAt is not even read.
    const w2 = chain();
    w2.add({ dex: 0 });
    reads = 0;
    w2.c.breachAt = async () => (reads++, T0 - 30);
    await keeper(w2).k.tick();
    expect(reads).toBe(0);
    expect(w2.sent).toEqual(["book rebalance:0"]);
  });

  it("a HIP-3 option whose rebalance answers NotYet for over five minutes raises one alert: it is not hedged", async () => {
    const w = chain();
    w.add({ dex: 1, okAt: T0 });
    w.c.breachAt = async () => 0;
    w.answers.rebalance = "NotYet";
    w.answers.observe = "NotYet";
    const { k, alerts } = keeper(w);
    for (const dt of [0, 120, 240, 301, 400, 600]) {
      w.s.now = T0 + dt;
      await k.tick();
    }
    expect(alerts.filter((a) => /NotYet.*not being hedged/.test(a))).toHaveLength(1);
    // It is hedged again, then stuck again: said again.
    w.answers.rebalance = undefined;
    w.s.now += 10;
    await k.tick();
    w.answers.rebalance = "NotYet";
    for (const dt of [20, 340]) {
      w.s.now = T0 + 610 + dt;
      await k.tick();
    }
    expect(alerts.filter((a) => /NotYet.*not being hedged/.test(a))).toHaveLength(2);
  });
});

// ── the real chain's reads, over a scripted RPC ───────────────────────────────

const ZERO = "0x0000000000000000000000000000000000000000" as const;
const MC_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);
const FAKE_ABI = [
  ...BOOK_ABI,
  ...parseAbi([
    "struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }",
    "function breachAt(uint256 id) view returns (uint256)",
    "function rebalance(uint256 id)",
    "function observe(uint256 id)",
    "function market(uint256 id) view returns (Market)",
    "function tradedMarkets(address account) view returns (Market[])",
    "function readOf(address account, uint32 readId) view returns (int256 held, uint64 markRaw, uint64 oracleRaw)",
    "function takeProfit(uint256 id) view returns (uint128)",
    "function close(uint256 id)",
  ]),
];
const ERRORS = parseAbi(["error NothingToDo()", "error NotYet()", "error InFlight()"]);
type FakeOpt = { status: number; okAt: number; dex?: number; takeProfit?: number };
const MARKET = { orderAsset: 0, readId: 0, dex: 0, szDecimals: 2, maxLeverage: 10, maxSizeX: 1, coverable: true, live: true };

/**
 * A HyperEVM node with one book on it, as seen over JSON-RPC: plain eth_calls and Multicall3's
 * aggregate3 (which can be down, or not deployed). Counts every request by method.
 */
function fakeRpc() {
  const w = {
    options: [] as FakeOpt[],
    /** "fn:id" → the error a simulation reverts with ("0x…": raw revert data); unset: goes through. */
    reverts: {} as Record<string, string>,
    multicall: "ok" as "ok" | "down" | "missing",
    /** "missing": a book from before the take profit. */
    takeProfit: "ok" as "ok" | "missing",
    markets: 3,
    requests: [] as string[],
    /** Sub-calls in each aggregate3. */
    batches: [] as number[],
  };
  const o_ = (id: number) => w.options[id]!;
  const answer = (data: Hex): { ok: boolean; data: Hex } => {
    const { functionName, args } = decodeFunctionData({ abi: FAKE_ABI, data });
    const ok = (result: unknown) => ({ ok: true, data: encodeFunctionResult({ abi: FAKE_ABI, functionName, result } as never) });
    const id = Number((args as readonly unknown[] | undefined)?.[0] ?? 0);
    switch (functionName) {
      case "optionCount":
        return ok(BigInt(w.options.length));
      case "option": {
        const o = w.options[id]!;
        return ok({
          owner: ACCT, account: ACCT, marketId: 0, isCall: true, status: o.status, pending: 0, lastReduce: false, closeMissed: false, noCover: false, shrinks: 0, closeTries: 0,
          hedgeMisses: 0, orders: 0, openedAt: 0n, expiry: BigInt(T0 + 86_400), pendingAt: 0n, lastOrderAt: 0n, lateUntil: 0n, closeAt: 0n, okAt: BigInt(o.okAt), pendLots: 0n,
          lateGrow: 0n, lateCut: 0n, seenHeld: 0n, m: { ...MARKET, dex: o.dex ?? 0 }, pricing: ZERO, hedge: ZERO, strike: 0n, units: 0n, vol: 0n, budget: 0n, need: 0n, deposit: 0n,
          closeEquity: 0n, result: 0n, overshoot: 0n,
        });
      }
      case "breachAt":
        return ok(0n);
      case "takeProfit":
        return w.takeProfit === "missing" ? { ok: false, data: "0x" } : ok(BigInt(o_(id).takeProfit ?? 0));
      case "market":
        return id < w.markets ? ok(MARKET) : { ok: false, data: "0x" };
      case "rebalance":
      case "close":
      case "observe": {
        const err = w.reverts[`${functionName}:${id}`] ?? w.reverts[functionName];
        if (!err) return { ok: true, data: "0x" };
        return { ok: false, data: err.startsWith("0x") ? (err as Hex) : encodeErrorResult({ abi: ERRORS, errorName: err as never }) };
      }
    }
    throw new Error(`fake node: no ${functionName}`);
  };
  const transport = custom(
    {
      async request({ method, params }: { method: string; params: unknown[] }) {
        w.requests.push(method);
        if (method === "eth_getBlockByNumber") return { number: "0x10", hash: `0x${"11".repeat(32)}`, timestamp: toHex(T0), baseFeePerGas: "0x1", transactions: [] };
        if (method === "eth_chainId") return "0x3e6";
        if (method !== "eth_call") throw new Error(`fake node: no ${method}`);
        const { to, data } = params[0] as { to: string; data: Hex };
        if (to.toLowerCase() === MULTICALL3.toLowerCase()) {
          if (w.multicall === "down") throw new Error("socket hang up");
          if (w.multicall === "missing") return "0x";
          const [subs] = decodeFunctionData({ abi: MC_ABI, data }).args;
          w.batches.push(subs.length);
          return encodeFunctionResult({ abi: MC_ABI, functionName: "aggregate3", result: subs.map((s) => ({ success: answer(s.callData).ok, returnData: answer(s.callData).data })) });
        }
        const r = answer(data);
        if (!r.ok) throw Object.assign(new Error("execution reverted"), { code: 3, data: r.data });
        return r.data;
      },
    },
    { retryCount: 0 },
  );
  const count = () => ({ eth_call: w.requests.filter((m) => m === "eth_call").length, eth_getBlockByNumber: w.requests.filter((m) => m === "eth_getBlockByNumber").length });
  return { w, transport, count };
}

/** The keeper over the real read path; sends are only noted (a fake that answers as the node would). */
function realKeeper(f: ReturnType<typeof fakeRpc>, log: (l: string) => void = () => {}) {
  const sent: string[] = [];
  const reads = () => hyperEvmKeeperReads(998, undefined, { transport: f.transport, log });
  const c: KeeperChain = {
    ...reads(),
    async send(_t, fn, args) {
      const key = `${fn}:${String(args.at(-1))}`;
      const err = f.w.reverts[key] ?? f.w.reverts[fn];
      if (err) return { ok: false, error: err };
      sent.push(key);
      return { ok: true, hash: "0xh", done: Promise.resolve(true) };
    },
    async resync() {},
  };
  const k = new OnchainKeeper({ books: [BOOK], pricing: [], chain: c, log, now: () => T0 * 1000 });
  /** One pass, counted on its own: a fresh client, so nothing is reused from the pass before. */
  const pass = async () => {
    Object.assign(c, reads());
    const before = f.count();
    await k.tick();
    const after = f.count();
    return { eth_call: after.eth_call - before.eth_call, eth_getBlockByNumber: after.eth_getBlockByNumber - before.eth_getBlockByNumber };
  };
  return { k, c, sent, pass };
}

describe("on-chain keeper: the real chain's reads go out in batches", () => {
  it("a pass costs the same few calls with 2 options or 120: one block, the reads, the simulations", async () => {
    const perPass: Record<number, { eth_call: number; eth_getBlockByNumber: number }> = {};
    for (const n of [0, 2, 40, 120]) {
      const f = fakeRpc();
      for (let i = 0; i < n; i++) f.w.options.push({ status: STATUS.Active, okAt: T0 - 10, dex: i % 2 });
      f.w.reverts.rebalance = "NothingToDo";
      const r = realKeeper(f);
      await r.pass(); // the first pass also reads the new options
      perPass[n] = await r.pass();
      expect(r.sent).toEqual([]);
      expect(Math.max(0, ...f.w.batches)).toBeLessThanOrEqual(50);
    }
    expect(perPass[0]).toEqual({ eth_call: 1, eth_getBlockByNumber: 1 });
    expect(perPass[2]).toEqual({ eth_call: 2, eth_getBlockByNumber: 1 }); // the options; their simulations (and breach reads)
    expect(perPass[40]).toEqual({ eth_call: 4, eth_getBlockByNumber: 1 }); // 81 reads (each option with its take profit) in two batches; 80 simulations and breach reads in two
    expect(perPass[120]).toEqual({ eth_call: 5 + 5, eth_getBlockByNumber: 1 }); // 241 reads in five; 240 simulations and breach reads in five
  });

  it("a mixed batch: each simulation's revert is named as a send names it", async () => {
    const f = fakeRpc();
    Object.assign(f.w.reverts, { "rebalance:0": "NothingToDo", "rebalance:1": "NotYet", "observe:1": "InFlight", "rebalance:3": "0xdeadbeef", "rebalance:4": "0x" });
    const reads = hyperEvmKeeperReads(998, undefined, { transport: f.transport });
    const call = (fn: Fn, id: number) => ({ target: BOOK, fn, args: [BigInt(id)] });
    const got = await reads.probe!([call("rebalance", 0), call("rebalance", 1), call("observe", 1), call("rebalance", 2), call("rebalance", 3), call("rebalance", 4)]);
    expect(got).toEqual([
      { error: "NothingToDo" },
      { error: "NotYet" },
      { error: "InFlight" },
      null, // goes through: the keeper simulates and sends it as before
      { error: "execution reverted (0xdeadbeef)", missing: false },
      { error: "execution reverted", missing: true },
    ]);
    expect(f.count().eth_call).toBe(1);
  });

  it("the same decisions with Multicall3 down or missing: the calls go one by one, said once", async () => {
    const run = async (multicall: "ok" | "down" | "missing") => {
      const f = fakeRpc();
      f.w.multicall = multicall;
      f.w.options.push({ status: STATUS.Active, okAt: T0 - 10 }, { status: STATUS.Active, okAt: T0 - 600 }, { status: STATUS.Funding, okAt: 0 }, { status: STATUS.Active, okAt: T0 - 5, dex: 1 });
      Object.assign(f.w.reverts, { "rebalance:0": "NothingToDo", "rebalance:1": "NothingToDo", "rebalance:3": "NotYet", "observe:3": "NotYet" });
      const lines: string[] = [];
      const r = realKeeper(f, (l) => lines.push(l));
      await r.pass();
      const second = await r.pass();
      return { sent: r.sent.slice().sort(), second, said: lines.filter((l) => /multicall failed/.test(l)).length };
    };
    const ok = await run("ok");
    expect(ok.sent).toEqual(["observe:1", "observe:1", "rebalance:2", "rebalance:2"]);
    expect(ok.said).toBe(0);
    for (const m of ["down", "missing"] as const) {
      const alone = await run(m);
      expect(alone.sent).toEqual(ok.sent);
      // Each pass's client says it once; the reads go one by one as before.
      expect(alone.said).toBe(2);
      expect(alone.second.eth_call).toBeGreaterThan(ok.second.eth_call);
    }
  });

  it("big batches go out in chunks of 50; markets are read a chunk at a time until the first one missing", async () => {
    const f = fakeRpc();
    f.w.markets = 73;
    const reads = hyperEvmKeeperReads(998, undefined, { transport: f.transport });
    const m = await reads.markets(BOOK);
    expect(m.map((x) => x.id)).toEqual(Array.from({ length: 73 }, (_, i) => i));
    expect(f.w.batches).toEqual([50, 50]);
    f.w.batches.length = 0;
    const many = await Promise.all(Array.from({ length: 120 }, () => reads.optionCount(BOOK)));
    expect(many.every((x) => x === 0)).toBe(true);
    expect(f.w.batches).toEqual([50, 50, 20]);
  });
});

describe("on-chain keeper: take profit", () => {
  it("closes at the owner's target before any hedge; below it hedges as always, and never tries on an option without one", async () => {
    const w = chain();
    w.add({ takeProfit: true }); // 0: reached
    w.add({ takeProfit: true }); // 1: not yet
    w.add({}); // 2: none set
    w.answers["close:1"] = "NotYet";
    const { k, alerts } = keeper(w);
    await k.tick();
    expect(w.sent.sort()).toEqual(["book close:0", "book rebalance:1", "book rebalance:2"]);
    expect(w.s.simulated).not.toContain("close:1"); // the batch said "not yet": no call of its own
    expect(w.s.simulated).not.toContain("close:2");
    expect(alerts).toEqual([]);
  });

  it("an order in flight at the target: nothing is sent twice, and the close goes out once it has landed", async () => {
    const w = chain();
    w.add({ takeProfit: true });
    w.answers["close:0"] = w.answers["rebalance:0"] = "InFlight";
    const { k } = keeper(w);
    await k.tick();
    expect(w.sent).toEqual([]);
    delete w.answers["close:0"];
    await k.tick();
    expect(w.sent).toEqual(["book close:0"]);
  });

  it("a take profit that keeps reverting in its block never delays the expiry close", async () => {
    const w = chain();
    w.add({ takeProfit: true, expiry: T0 + 100 });
    w.s.revertsInBlock.add("close:0");
    const { k } = keeper(w);
    for (let t = 0; t < 100; t += 5) {
      w.s.now = T0 + t;
      await k.tick();
    }
    const before = w.sent.filter((x) => x === "book close:0").length;
    expect(before).toBeLessThanOrEqual(4); // 0, 10, 30, 70 s: it waits between tries
    w.s.now = T0 + 100;
    await k.tick();
    expect(w.sent.filter((x) => x === "book close:0").length).toBe(before + 1);
  });

  it("read from the book with the option; a book without it is asked once, not on every pass", async () => {
    const f = fakeRpc();
    f.w.options.push({ status: STATUS.Active, okAt: T0, takeProfit: 50_000_000 }, { status: STATUS.Active, okAt: T0 });
    const reads = hyperEvmKeeperReads(998, undefined, { transport: f.transport });
    expect((await reads.option(BOOK, 0)).takeProfit).toBe(true);
    expect((await reads.option(BOOK, 1)).takeProfit).toBe(false);

    f.w.takeProfit = "missing";
    const old = hyperEvmKeeperReads(998, undefined, { transport: f.transport });
    expect((await old.option(BOOK, 0)).takeProfit).toBe(false);
    f.w.batches.length = 0;
    expect((await old.option(BOOK, 1)).status).toBe(STATUS.Active);
    expect(f.w.batches.every((n) => n === 1)).toBe(true); // the option alone
  });
});
