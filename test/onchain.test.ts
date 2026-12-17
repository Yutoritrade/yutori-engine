import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { custom, decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { CoverQueue } from "../src/engine/coverQueue.js";
import { noteSent } from "../src/engine/sent.js";
import type { GuardEvent } from "../src/engine/token.js";
import {
  ASK_POLL_MS,
  BOOK_ABI,
  CHARGE_WINDOW_MS,
  chainBudget,
  hyperEvmReader,
  KEEP_MS,
  MAX_AWAITING_PER_USER,
  MISSED_RECHECK_MS,
  MULTICALL3,
  OnchainHardFloor,
  positionIdFor,
  STATUS,
  type BookReader,
  type CoreOption,
  type CoverToken,
} from "../src/engine/onchain.js";

const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const USER = "0x00000000000000000000000000000000000000a1" as const;
const OTHER = "0x00000000000000000000000000000000000000a2" as const;
const T0 = 1_800_000_000_000;

/** One option on a scripted core, and a token that behaves as the fuel tank, guard and vault do. */
function world(over: Partial<CoreOption> = {}, tok: { fuel?: number; daily?: number; price?: number; queue?: boolean } = {}) {
  const opt: CoreOption = { owner: USER, status: STATUS.Funding, coverable: true, noCover: false, openedAt: BigInt(T0 / 1000), budget: 100_000_000n, overshoot: 0n, ...over };
  const acct = { live: 0n };
  // More options on the same book (id → option), for tests that need several at once.
  const extra = new Map<bigint, CoreOption>();
  const reads = { live: 0 };
  const reader: BookReader = {
    option: async (book, id) => (book === BOOK && id === 7n ? { ...opt } : book === BOOK && extra.has(id) ? { ...extra.get(id)! } : Promise.reject(new Error("no such option"))),
    liveOption: async () => (reads.live++, acct.live),
  };
  const policies = new Map<string, { user: string; max: number }>();
  const covered = new Map<string, number>();
  const log = { premiums: 0, covers: [] as number[], unseenNext: false, coverThrowsUnseen: false, fuelBySelector: false, waits: [] as (number | undefined)[], nonces: [] as (number | undefined)[] };
  // The guard's queue (tok.queue): a cover is counted in `covered` when queued and paid only by execute.
  const queue = new Map<string, { pid: string; amount: number }>();
  let qn = 0;
  // Transactions that went out unseen: they land (or not) only when the test says so.
  const txs = new Map<string, { state: "pending" | "success" | "dropped"; land?: () => number; paid?: number; queued?: { id: string; amount: number; readyAt: number }[] }>();
  let txn = 0;
  let dayLeft = tok.daily ?? Infinity;
  let fuel = tok.fuel ?? 1_000;
  const token: CoverToken & { refill(): void } = {
    priceUsd: tok.price ?? 0.5,
    async payPremium(user, tokens, pid, waitMs) {
      log.waits.push(waitMs);
      if (policies.has(pid)) throw new Error("PolicyExists()");
      if (fuel < tokens) throw new Error(log.fuelBySelector ? 'The contract function "payPremium" reverted with the following signature: 0x15993633' : 'The contract function "payPremium" reverted. Error: NotEnoughFuel()');
      fuel -= tokens;
      log.premiums++;
      policies.set(pid, { user, max: tokens * 100 });
      if (log.unseenNext) {
        log.unseenNext = false;
        throw Object.assign(new Error("receipt not seen"), { sentHash: "0xpremium", sentNonce: 41 });
      }
      return "0xp";
    },
    async cover(user, tokens, pid) {
      const p = policies.get(pid);
      if (!p || p.user !== user) throw new Error("NoPolicy()");
      const run = () => {
        const room = p.max - (covered.get(pid) ?? 0);
        const paid = Math.min(tokens, room, dayLeft);
        dayLeft -= paid;
        covered.set(pid, (covered.get(pid) ?? 0) + paid);
        log.covers.push(paid);
        return paid;
      };
      if (tok.queue) {
        const amount = run();
        if (!(amount > 0)) return { hash: `0xq${qn}`, queued: [] };
        const id = String(qn++);
        queue.set(id, { pid, amount });
        return { hash: `0xq${id}`, queued: [{ id, amount, readyAt: T0 + 12 * 3_600_000 }] };
      }
      if (log.coverThrowsUnseen) {
        log.coverThrowsUnseen = false;
        const h = `0xcover${++txn}`;
        txs.set(h, { state: "pending", land: run }); // sent; it runs only when it mines
        throw Object.assign(new Error("receipt not seen"), { sentHash: h });
      }
      return { hash: "0xc", paid: run() };
    },
    async coverState(pid) {
      const p = policies.get(pid);
      return { max: p?.max ?? 0, covered: covered.get(pid) ?? 0 };
    },
    async txState(h, nonce) {
      log.nonces.push(nonce);
      return txs.get(h)?.state ?? "dropped";
    },
    // A mined cover's receipt: what it paid, or the covers it queued.
    async coverResult(h) {
      const t = txs.get(h);
      if (t?.state !== "success") return null;
      return t.queued ? { hash: h, queued: t.queued } : { hash: h, paid: t.paid ?? 0 };
    },
    refill() {
      dayLeft = tok.daily ?? Infinity;
    },
  };
  const hf = new OnchainHardFloor({ chainId: 998, books: [BOOK], reader, token: () => token, log: () => {} });
  const key = positionIdFor(998, BOOK, 7n);
  const entry = () => hf.list(USER)[0]!;
  const mine = (h: string) => {
    const t = txs.get(h)!;
    t.paid = t.land?.();
    t.state = "success";
  };
  const drop = (h: string) => (txs.get(h)!.state = "dropped");
  const ref = (pid: string) => keccak256(toHex(pid));
  /** The guard pays out queued cover `id` (`share` of it: the vault's cap may pay less), as `execute` does. */
  const execute = (id: string, share = 1): GuardEvent => {
    const q = queue.get(id)!;
    queue.delete(id);
    const paid = q.amount * share;
    covered.set(q.pid, (covered.get(q.pid) ?? 0) - (q.amount - paid));
    return { kind: "paid", id, ref: ref(q.pid), amount: paid, tx: `0xexec${id}` };
  };
  /** The guard drops queued cover `id` (stopped, or lapsed): its whole amount is given back. */
  const dropQueued = (id: string): GuardEvent => {
    const q = queue.get(id)!;
    queue.delete(id);
    covered.set(q.pid, (covered.get(q.pid) ?? 0) - q.amount);
    return { kind: "dropped", id, ref: ref(q.pid), amount: q.amount, tx: `0xexec${id}` };
  };
  return { opt, hf, token, log, key, entry, covered, fuel: () => fuel, txs, mine, drop, acct, extra, reads, policies, queue, execute, dropQueued, ref };
}

describe("on-chain Hard Floor", () => {
  it("only the owner, only while the option is being funded, only on a covered market, once", async () => {
    await expect(world().hf.request(OTHER, BOOK, { id: 7n }, T0)).rejects.toThrow(/not your option/);
    await expect(world({ status: STATUS.Active }).hf.request(USER, BOOK, { id: 7n }, T0)).rejects.toThrow(/before the option starts/);
    await expect(world({ coverable: false }).hf.request(USER, BOOK, { id: 7n }, T0)).rejects.toThrow(/no cover/);
    await expect(world().hf.request(USER, "0x00000000000000000000000000000000000000ff", { id: 7n }, T0)).rejects.toThrow(/not a book/);
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    await expect(w.hf.request(USER, BOOK, { id: 7n }, T0)).rejects.toThrow(/already asked/);
  });

  it("premium once the option starts, cover once the core settles past the budget", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().state).toBe("requested"); // still funding: nothing charged yet
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 10_000);
    expect(w.entry().state).toBe("requested"); // a funding ask is read every ASK_POLL_MS, not every pass
    await w.hf.tick(T0 + 5_000 + ASK_POLL_MS);
    expect(w.entry().state).toBe("charged");
    expect(w.entry().premium).toBeCloseTo(4); // 2% of $100 at $0.50
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n; // $30 past the budget
    await w.hf.tick(T0 + 61_000 + 20_000);
    expect(w.entry().state).toBe("done");
    expect(w.log.covers).toEqual([60]); // $30 at $0.50
    await w.hf.tick(T0 + 61_000 + 30_000);
    expect(w.log.covers).toEqual([60]); // never again
  });

  it("an option that never started costs nothing", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Void;
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().state).toBe("void");
    expect(w.log.premiums).toBe(0);
  });

  it("no cover sold late: a premium the engine could not charge soon after the open is never charged", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + CHARGE_WINDOW_MS + 1_000); // the engine was down meanwhile
    expect(w.entry().state).toBe("missed");
    expect(w.log.premiums).toBe(0);
  });

  it("an option the core gives no cover, or closed before the charge, costs nothing", async () => {
    const a = world();
    await a.hf.request(USER, BOOK, { id: 7n }, T0);
    a.opt.status = STATUS.Active;
    a.opt.noCover = true;
    await a.hf.tick(T0 + 5_000);
    expect(a.entry().state).toBe("missed");
    const b = world();
    await b.hf.request(USER, BOOK, { id: 7n }, T0);
    b.opt.status = STATUS.Closing;
    await b.hf.tick(T0 + 5_000);
    expect(b.entry().state).toBe("missed");
    expect(a.log.premiums + b.log.premiums).toBe(0);
  });

  it("not enough fuel: no cover, said so", async () => {
    const w = world({}, { fuel: 1 });
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().state).toBe("missed");
    expect(w.entry().notes.at(-1)!.text).toMatch(/not enough fuel/);
  });

  it("a premium whose receipt was not seen counts as charged, and is not charged again", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    w.log.unseenNext = true;
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().state).toBe("charged");
    await w.hf.tick(T0 + 70_000);
    expect(w.log.premiums).toBe(1);
  });

  it("past the day's limit the rest is asked again later, and the total is exactly what was owed", async () => {
    const w = world({}, { daily: 25 });
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n; // 60 tokens owed
    let t = T0 + 10_000;
    for (let i = 0; i < 4; i++) {
      await w.hf.tick(t);
      w.token.refill();
      t += 3_600_001;
    }
    expect(w.entry().state).toBe("done");
    expect(w.covered.get(w.key)).toBeCloseTo(60);
    expect(w.log.covers.reduce((a, b) => a + b, 0)).toBeCloseTo(60);
  });

  it("a cover still in flight holds everything: nothing more goes out until it mines or is dropped", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n;
    w.log.coverThrowsUnseen = true; // sent, receipt not seen, not mined yet
    await w.hf.tick(T0 + 61_000 + 10_000);
    const h = w.entry().pendingTx!;
    expect(h).toBeTruthy();
    for (let t = 1; t <= 5; t++) await w.hf.tick(T0 + 61_000 + 10_000 + t * 61_000); // still pending: nothing sent
    expect(w.log.covers).toEqual([]);
    w.mine(h); // it lands
    await w.hf.tick(T0 + 61_000 + 10_000 + 7 * 61_000);
    expect(w.entry().state).toBe("done");
    expect(w.log.covers).toEqual([60]); // once
  });

  it("a cover that was dropped is sent again, once", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n;
    w.log.coverThrowsUnseen = true;
    await w.hf.tick(T0 + 61_000 + 10_000);
    w.drop(w.entry().pendingTx!);
    await w.hf.tick(T0 + 61_000 + 80_000);
    expect(w.entry().state).toBe("owed"); // not seen by this node yet is not dropped: still waits
    expect(w.log.covers).toEqual([]);
    await w.hf.tick(T0 + 61_000 + 400_000); // five minutes on: dropped for sure, sent again
    expect(w.entry().state).toBe("done");
    expect(w.log.covers).toEqual([60]);
  });

  it("an empty tank is seen by the error's selector too (the chain often gives only that)", async () => {
    const w = world({}, { fuel: 1 });
    w.log.fuelBySelector = true;
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().state).toBe("missed");
  });

  it("a long funding is fine; a start the engine did not see happen (it was down) sells no cover", async () => {
    const a = world();
    await a.hf.request(USER, BOOK, { id: 7n }, T0);
    for (let t = 1; t <= 30; t++) await a.hf.tick(T0 + t * 60_000); // funding for half an hour
    a.opt.status = STATUS.Active;
    await a.hf.tick(T0 + 31 * 60_000);
    expect(a.entry().state).toBe("charged");
    const b = world();
    await b.hf.request(USER, BOOK, { id: 7n }, T0);
    b.opt.status = STATUS.Active;
    await b.hf.tick(T0 + 3 * 3_600_000); // first tick back after hours
    expect(b.entry().state).toBe("missed");
    expect(b.log.premiums).toBe(0);
  });

  it("a broken token price stops the step instead of paying anything", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.token.priceUsd = 0;
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n;
    await w.hf.tick(T0 + 61_000 + 70_000);
    expect(w.entry().state).toBe("charged");
    expect(w.log.covers).toEqual([]);
    w.token.priceUsd = 0.5;
    await w.hf.tick(T0 + 61_000 + 140_000);
    expect(w.log.covers).toEqual([60]);
  });

  it("a slow chain read never holds the tick: that entry waits, the others go on", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    (w.hf as unknown as { opts: { reader: BookReader } }).opts.reader = { option: () => new Promise(() => {}), liveOption: () => new Promise(() => {}) }; // never answers
    const t0 = Date.now();
    await w.hf.tick(T0 + 5_000);
    expect(Date.now() - t0).toBeLessThan(9_000);
  }, 15_000);

  it("the token crashing after the premium: the pool pays at most 1.5x the loss at the premium's price", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000); // policy: 4 tokens of premium, 400 at most
    w.token.priceUsd = 0.05; // the token fell 90%
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 100_000_000n; // a full budget past: 2,000 tokens at the new price
    await w.hf.tick(T0 + 61_000 + 10_000);
    expect(w.covered.get(w.key)).toBeCloseTo(300);
    await w.hf.tick(T0 + 61_000 + 3_700_000);
    expect(w.entry().state).toBe("done");
    expect(w.log.covers.reduce((a, b) => a + b, 0)).toBeCloseTo(300);
  });

  it("settled within the budget: done, nothing paid", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    await w.hf.tick(T0 + 61_000 + 10_000);
    expect(w.entry().state).toBe("done");
    expect(w.log.covers).toEqual([]);
  });

  it("a cover asked for before the open goes to the account's next option, even one a keeper starts at once", async () => {
    const ACCT = "0x00000000000000000000000000000000000000cc" as const;
    const w = world({ status: STATUS.Active, openedAt: BigInt((T0 + 20_000) / 1000) }); // opened after the ask, started by a fast keeper
    await w.hf.request(USER, BOOK, { account: ACCT }, T0);
    await w.hf.tick(T0 + 5_000); // nothing opened yet
    expect(w.hf.list(USER)[0]!.state).toBe("awaiting");
    w.acct.live = 8n; // option 7 opened on the account
    await w.hf.tick(T0 + 25_000);
    const e = w.hf.list(USER).find((x) => x.key === w.key)!;
    expect(e.state).toBe("charged");
    expect(w.log.premiums).toBe(1);
  });

  it("an option already on the account before the ask is not the one asked for; the ask lapses", async () => {
    const ACCT = "0x00000000000000000000000000000000000000cc" as const;
    const w = world({ status: STATUS.Active, openedAt: BigInt((T0 - 3_600_000) / 1000) });
    // An account already running an option takes no ask at all.
    w.acct.live = 8n;
    await expect(w.hf.request(USER, BOOK, { account: ACCT }, T0)).rejects.toThrow(/already runs an option/);
    // Asked while idle, then an option shows up that opened before the ask: not the one asked for.
    w.acct.live = 0n;
    await w.hf.request(USER, BOOK, { account: ACCT }, T0);
    w.acct.live = 8n;
    await w.hf.tick(T0 + 5_000);
    expect(w.hf.list(USER)[0]!.state).toBe("awaiting");
    await w.hf.tick(T0 + 16 * 60_000);
    expect(w.hf.list(USER)[0]!.state).toBe("void");
    expect(w.log.premiums).toBe(0);
  });

  it("a token pushed down around the settlement cannot make the pool pay much more than the loss", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000); // premium at $0.50
    w.token.priceUsd = 0.1; // dumped 80% just before it settles
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n; // $30: 60 tokens at the premium's price
    await w.hf.tick(T0 + 70_000);
    expect(w.log.covers).toEqual([90]); // 1.5x of 60, not the 300 the dumped price would give
  });

  it("two RPCs that disagree on a settlement: nothing paid until they agree", async () => {
    const w = world();
    const honest = { ...w.opt };
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    // the second RPC says the option settled within its budget
    (w.hf as unknown as { opts: { verify: BookReader } }).opts.verify = { option: async () => ({ ...honest, status: STATUS.Closed, overshoot: 0n }), liveOption: async () => 0n };
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 100_000_000n; // the first RPC lies
    await w.hf.tick(T0 + 70_000);
    expect(w.log.covers).toEqual([]);
    expect(w.entry().notes.at(-1)!.text).toMatch(/disagree/);
  });

  it("a trader cannot keep more than a few asks open", async () => {
    const w = world();
    for (let i = 0; i < MAX_AWAITING_PER_USER; i++) await w.hf.request(USER, BOOK, { account: `0x${(0xd0 + i).toString(16).padStart(40, "0")}` }, T0);
    await expect(w.hf.request(USER, BOOK, { account: "0x00000000000000000000000000000000000000ee" }, T0)).rejects.toThrow(/too many covers waiting for your next/);
    // Another trader is not held back by this one's asks.
    await w.hf.request(OTHER, BOOK, { account: "0x00000000000000000000000000000000000000ef" }, T0);
  });

  it("an ask can be withdrawn before anything is charged, never after", async () => {
    const ACCT = "0x00000000000000000000000000000000000000cc" as const;
    const w = world({ status: STATUS.Active, openedAt: BigInt((T0 + 20_000) / 1000) });
    await w.hf.request(USER, BOOK, { account: ACCT }, T0);
    expect(() => w.hf.cancel(OTHER, BOOK, { account: ACCT }, T0 + 1)).toThrow(/no such ask/);
    w.hf.cancel(USER, BOOK, { account: ACCT }, T0 + 1); // the open failed: withdrawn
    w.acct.live = 8n; // a later option opens on the account
    await w.hf.tick(T0 + 25_000);
    expect(w.log.premiums).toBe(0); // the stale ask did not attach to it
    const b = world();
    await b.hf.request(USER, BOOK, { id: 7n }, T0);
    b.opt.status = STATUS.Active;
    await b.hf.tick(T0 + 5_000); // charged
    expect(() => b.hf.cancel(USER, BOOK, { id: 7n }, T0 + 6_000)).toThrow(/already bought/);
  });

  it("a premium already on chain (a crash before the record was saved) is never called missed", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000); // charged
    // the record is lost: a fresh engine sees only the ask, long after the start
    const fresh = new OnchainHardFloor({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n }, token: () => w.token, log: () => {} });
    (fresh as unknown as { entries: Record<string, unknown> }).entries[w.key] = { book: BOOK, id: "7", user: USER, budget: 100, state: "requested", requestedAt: T0, fundingSeenAt: T0, notes: [] };
    await fresh.tick(T0 + 3_600_000);
    expect(fresh.list(USER)[0]!.state).toBe("charged");
    expect(w.log.premiums).toBe(1);
  });

  it("only the account's owner may ask for its next option", async () => {
    const w = world();
    (w.hf as unknown as { opts: { reader: BookReader } }).opts.reader.accountOwner = async () => OTHER;
    await expect(w.hf.request(USER, BOOK, { account: "0x00000000000000000000000000000000000000cc" }, T0)).rejects.toThrow(/not your account/);
  });

  it("one pass inside the lock starts no new step once its sends or its time are spent; the rest go next pass", async () => {
    const w = world();
    for (const id of [1n, 2n, 3n, 4n]) w.extra.set(id, { ...w.opt });
    for (const id of [7n, 1n, 2n, 3n, 4n]) await w.hf.request(USER, BOOK, { id }, T0);
    await w.hf.tick(T0 + 5_000); // all funding
    w.opt.status = STATUS.Active;
    for (const o of w.extra.values()) o.status = STATUS.Active;
    await w.hf.tick(T0 + 15_000, chainBudget(0, 4)); // no time left: nothing starts
    expect(w.log.premiums).toBe(0);
    await w.hf.tick(T0 + 15_000, chainBudget(20_000, 2));
    expect(w.log.premiums).toBe(2);
    // A receipt is never awaited past what is left of the pass.
    expect(w.log.waits.every((ms) => ms !== undefined && ms >= 1_000 && ms <= 20_000)).toBe(true);
    await w.hf.tick(T0 + 16_000, chainBudget(20_000, 2));
    await w.hf.tick(T0 + 17_000, chainBudget(20_000, 2));
    expect(w.log.premiums).toBe(5);
  });

  it("an ask still waiting is read every few seconds, not on every pass", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { account: "0x00000000000000000000000000000000000000cc" }, T0);
    // one read by the ask itself (is the account idle?), then one per poll
    await w.hf.tick(T0 + 1_000);
    await w.hf.tick(T0 + 2_000);
    expect(w.reads.live).toBe(2);
    await w.hf.tick(T0 + 1_000 + ASK_POLL_MS);
    expect(w.reads.live).toBe(3);
  });

  it("a transaction in flight keeps its nonce, and its state is asked with it", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    w.log.unseenNext = true;
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().pendingNonce).toBe(41);
    w.txs.set("0xpremium", { state: "pending" });
    await w.hf.tick(T0 + 70_000);
    expect(w.log.nonces).toEqual([41]);
    expect(w.entry().pendingTx).toBe("0xpremium"); // pending: held, never sent again
    expect(w.log.premiums).toBe(1);
  });

  it("a missed entry is read again for an hour: a premium that landed late still buys its cover", async () => {
    const w = world();
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    w.opt.noCover = true;
    await w.hf.tick(T0 + 5_000);
    expect(w.entry().state).toBe("missed");
    w.policies.set(w.key, { user: USER, max: 400 }); // its premium shows up on chain after all
    await w.hf.tick(T0 + 70_000);
    expect(w.entry().state).toBe("charged");
    expect(w.entry().notes.at(-1)!.text).toMatch(/on chain after all/);
    // Past the hour a missed entry is final.
    const late = world();
    await late.hf.request(USER, BOOK, { id: 7n }, T0);
    late.opt.status = STATUS.Active;
    late.opt.noCover = true;
    await late.hf.tick(T0 + 5_000);
    late.policies.set(late.key, { user: USER, max: 400 });
    await late.hf.tick(T0 + 5_000 + MISSED_RECHECK_MS + 1);
    expect(late.entry().state).toBe("missed");
  });

  it("finished entries leave the state file after two weeks (kept in its archive)", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "hf-")), "hf.json");
    const w = world();
    const hf = new OnchainHardFloor({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n }, token: () => w.token, file, log: () => {} });
    await hf.request(USER, BOOK, { id: 7n }, T0);
    hf.cancel(USER, BOOK, { id: 7n }, T0 + 1);
    await hf.tick(T0 + 1_000);
    expect(hf.list()).toHaveLength(1);
    await hf.tick(T0 + KEEP_MS + 2);
    expect(hf.list()).toHaveLength(0);
    expect(readFileSync(`${file}.archive`, "utf8")).toContain(w.key);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  });
});

/** An option settled $30 past its budget behind a guard that queues covers: 60 tokens owed, queued as #0. */
async function queuedCover() {
  const w = world({}, { queue: true });
  await w.hf.request(USER, BOOK, { id: 7n }, T0);
  await w.hf.tick(T0 + 5_000);
  w.opt.status = STATUS.Active;
  await w.hf.tick(T0 + 15_000);
  w.opt.status = STATUS.Closed;
  w.opt.overshoot = 30_000_000n;
  await w.hf.tick(T0 + 80_000);
  return w;
}
const READY = T0 + 12 * 3_600_000;

describe("on-chain Hard Floor: covers queued by the guard", () => {
  it("a queued cover is not paid: the entry waits, says when it is paid, and is done once the guard pays it out", async () => {
    const w = await queuedCover();
    expect(w.entry().state).toBe("owed");
    expect(w.entry().queued).toEqual([{ id: "0", amount: 60, readyAt: READY, tx: "0xq0" }]);
    expect(w.entry().notes.at(-1)!.text).toMatch(/cover of 60\.0000 \$YTR queued, paid from 2027/);
    await w.hf.tick(READY + 1);
    expect(w.entry().state).toBe("owed"); // still waiting for its execute
    expect(w.log.covers).toEqual([60]); // and nothing queued twice
    w.hf.settled(w.execute("0"), READY + 2);
    await w.hf.tick(READY + 2);
    expect(w.entry().state).toBe("done");
    expect(w.entry().queued![0]!.paid).toBe(60);
    expect(w.log.covers).toEqual([60]);
  });

  it("a dropped cover is owed again, queued once more, and never twice", async () => {
    const w = await queuedCover();
    w.hf.settled(w.dropQueued("0"), READY + 1); // the Safe stopped the guard, or it lapsed
    await w.hf.tick(READY + 1);
    expect(w.log.covers).toEqual([60, 60]);
    await w.hf.tick(READY + 100_000);
    expect(w.log.covers).toEqual([60, 60]); // the second is counted by the guard: not queued again
    w.hf.settled(w.execute("1"), READY * 2);
    await w.hf.tick(READY * 2);
    expect(w.entry().state).toBe("done");
    expect(w.covered.get(w.key)).toBeCloseTo(60); // paid once in all
  });

  it("what the vault's cap held back is owed again", async () => {
    const w = await queuedCover();
    w.hf.settled(w.execute("0", 0.5), READY + 1);
    await w.hf.tick(READY + 1);
    expect(w.log.covers).toEqual([60, 30]);
    w.hf.settled(w.execute("1"), READY * 2);
    await w.hf.tick(READY * 2);
    expect(w.entry().state).toBe("done");
    expect(w.covered.get(w.key)).toBeCloseTo(60);
  });

  it("never done while the guard counts more than the covers known paid (one queued with no record of it)", async () => {
    const w = await queuedCover();
    w.hf.settled(w.execute("0"), READY + 1);
    // A cover the engine queued without its receipt seen: the guard counts it, the entry does not.
    w.covered.set(w.key, w.covered.get(w.key)! + 10);
    await w.hf.tick(READY + 1);
    expect(w.entry().state).toBe("owed");
    expect(w.log.covers).toEqual([60]); // nothing asked again: the guard holds it
    // The queue's scan finds it, and it is paid out: now done.
    w.hf.settled({ kind: "queued", id: "5", ref: w.ref(w.key), amount: 10, readyAt: READY, tx: "0xlost" }, READY + 2);
    await w.hf.tick(READY + 2);
    expect(w.entry().state).toBe("owed");
    w.hf.settled({ kind: "paid", id: "5", ref: w.ref(w.key), amount: 10, tx: "0xexec5" }, READY + 3);
    await w.hf.tick(READY + 3);
    expect(w.entry().state).toBe("done");
  });

  it("a cover that mined unseen: the ids it queued are read from its receipt, and the entry waits for them", async () => {
    const w = world({}, { queue: true });
    const cover = w.token.cover.bind(w.token);
    w.token.cover = async (...a) => {
      const r = await cover(...a);
      w.txs.set("0xlate", { state: "pending", queued: r.queued });
      throw Object.assign(new Error("receipt not seen"), { sentHash: "0xlate", sentNonce: 3 });
    };
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n;
    await w.hf.tick(T0 + 80_000);
    expect(w.entry().pendingTx).toBe("0xlate");
    w.txs.get("0xlate")!.state = "success";
    await w.hf.tick(T0 + 200_000);
    // Not done: its cover is only queued.
    expect(w.entry().state).toBe("owed");
    expect(w.entry().queued).toEqual([{ id: "0", amount: 60, readyAt: READY, tx: "0xlate" }]);
    expect(w.hf.owns({ ref: w.ref(w.key), id: "0", tx: "0xelse" })).toBe(true);
    expect(w.hf.queuedCovers().map((q) => q.id)).toEqual(["0"]);
    w.hf.settled(w.execute("0"), READY + 1);
    await w.hf.tick(READY + 1);
    expect(w.entry().state).toBe("done");
    expect(w.log.covers).toEqual([60]);
  });

  it("an entry left done while its cover was still queued is owed again when it is dropped, or paid short", async () => {
    for (const [ev, again] of [
      [(w: Awaited<ReturnType<typeof queuedCover>>) => w.dropQueued("0"), 60],
      [(w: Awaited<ReturnType<typeof queuedCover>>) => w.execute("0", 0.5), 30],
    ] as const) {
      const w = await queuedCover();
      // As an older engine left it: done, though #0 was only queued.
      (w.hf as unknown as { entries: Record<string, { state: string }> }).entries[w.key]!.state = "done";
      w.hf.settled(ev(w), READY + 1);
      expect(w.entry().state).toBe("owed");
      await w.hf.tick(READY + 1);
      expect(w.log.covers).toEqual([60, again]);
    }
  });

  it("a new guard: covers still queued on the old one are owed again; only what the old one paid carries over", async () => {
    const w = world({}, { queue: true });
    const G1 = "0x00000000000000000000000000000000000000c1";
    const G2 = "0x00000000000000000000000000000000000000c2";
    let guard = G1;
    const onNew = { covered: 0 };
    const state = w.token.coverState.bind(w.token);
    w.token.coverState = async (pid) => {
      const s = await state(pid);
      return guard === G1 ? { ...s, guard } : { max: s.max, covered: onNew.covered, guard };
    };
    await w.hf.request(USER, BOOK, { id: 7n }, T0);
    w.opt.status = STATUS.Active;
    await w.hf.tick(T0 + 5_000);
    w.opt.status = STATUS.Closed;
    w.opt.overshoot = 30_000_000n;
    await w.hf.tick(T0 + 80_000); // #0 of 60 queued on G1
    w.hf.settled(w.execute("0", 0.5), READY + 1); // the vault paid 30
    await w.hf.tick(READY + 1); // #1 of 30 queued on G1
    expect(w.log.covers).toEqual([60, 30]);
    guard = G2; // the Safe put a new guard in front of the vault
    await w.hf.tick(READY + 2);
    // #1 can no longer be paid: dropped and owed again on G2; the 30 G1 paid still counts.
    expect(w.entry().queued!.find((q) => q.id === "1")!.dropped).toBe(true);
    expect(w.log.covers).toEqual([60, 30, 30]);
    expect(w.entry().covered).toBeCloseTo(60);
  });

  it("the cover queue pays out the engine's own ready covers, and alerts once on a cover the engine did not queue", async () => {
    const w = await queuedCover();
    const file = join(mkdtempSync(join(tmpdir(), "cq-")), "cq.json");
    const alerts: string[] = [];
    const froms: (bigint | null)[] = [];
    const executed: string[] = [];
    let events: GuardEvent[] = [
      { kind: "queued", id: "0", ref: w.ref(w.key), to: USER, amount: 60, readyAt: READY, tx: "0xq0" },
      { kind: "queued", id: "9", ref: w.ref("someone else's"), to: OTHER, amount: 500, readyAt: READY, tx: "0xbad" },
    ];
    const guard = {
      async guardLogs(from: bigint | null) {
        froms.push(from);
        const out = events;
        events = [];
        return { guard: "0x00000000000000000000000000000000000000c0" as const, from: from ?? 100n, to: (from ?? 100n) + 9n, events: out };
      },
      async executeCover(id: string) {
        executed.push(id);
        const ev = w.execute(id);
        return { hash: ev.tx, paid: ev.amount };
      },
    };
    const mk = () => new CoverQueue({ token: () => guard, owns: (ev) => w.hf.owns(ev), settled: (ev, now) => void w.hf.settled(ev, now), file, alert: (t) => alerts.push(t), log: () => {} });
    const cq = mk();
    await cq.tick(T0 + 100_000);
    expect(cq.list().map((x) => x.id)).toEqual(["0"]); // only its own is paid out
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/SECURITY.*#9.*did not send/);
    events = [{ kind: "queued", id: "9", ref: w.ref("someone else's"), to: OTHER, amount: 500, readyAt: READY, tx: "0xbad" }];
    await cq.tick(T0 + 200_000);
    expect(alerts).toHaveLength(1); // once
    expect(executed).toEqual([]); // not ready yet
    // The scan goes on from where it stopped, also after a restart.
    expect(froms).toEqual([null, 110n]);
    const again = mk();
    await again.tick(READY + 1);
    expect(froms.at(-1)).toBe(120n);
    expect(executed).toEqual(["0"]);
    await w.hf.tick(READY + 1);
    expect(w.entry().state).toBe("done");
    // A transaction this engine signed counts as its own even with no record of it.
    noteSent("0xfresh");
    events = [{ kind: "queued", id: "10", ref: w.ref("other"), to: USER, amount: 1, readyAt: READY * 2, tx: "0xfresh" }];
    await again.tick(READY + 2);
    expect(alerts).toHaveLength(1);
  });
});

describe("the HyperEVM book reader: reads made together go out as one call", () => {
  const MC = parseAbi([
    "struct Call3 { address target; bool allowFailure; bytes callData; }",
    "struct Result { bool success; bytes returnData; }",
    "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
  ]);
  const Z = "0x0000000000000000000000000000000000000000" as const;
  const option = (id: bigint) => ({
    owner: USER, account: OTHER, marketId: 0, isCall: true, status: Number(id % 5n) + 1, pending: 0, lastReduce: false, closeMissed: false, noCover: false, shrinks: 0, closeTries: 0,
    hedgeMisses: 0, orders: 0, openedAt: 100n + id, expiry: 200n, pendingAt: 0n, lastOrderAt: 0n, lateUntil: 0n, closeAt: 0n, okAt: 0n, pendLots: 0n, lateGrow: 0n, lateCut: 0n, seenHeld: 0n,
    m: { orderAsset: 0, readId: 0, dex: 0, szDecimals: 2, maxLeverage: 10, maxSizeX: 1, coverable: true, live: true }, pricing: Z, hedge: Z, strike: 1n, units: 2n, vol: 0n,
    budget: 5_000_000n * id, need: 0n, deposit: 0n, closeEquity: 0n, result: 0n, overshoot: 7n * id,
  });
  function node(multicall: "ok" | "down") {
    const calls: string[] = [];
    const answer = (data: Hex) => {
      const { functionName, args } = decodeFunctionData({ abi: BOOK_ABI, data });
      const result = functionName === "option" ? option(args[0] as bigint) : functionName === "optionCount" ? 9n : functionName === "liveOption" ? 3n : USER;
      return encodeFunctionResult({ abi: BOOK_ABI, functionName, result } as never);
    };
    const transport = custom(
      {
        async request({ method, params }: { method: string; params: unknown[] }) {
          if (method !== "eth_call") throw new Error(`no ${method}`);
          const { to, data } = params[0] as { to: string; data: Hex };
          calls.push(to.toLowerCase() === MULTICALL3.toLowerCase() ? "multicall" : "single");
          if (to.toLowerCase() !== MULTICALL3.toLowerCase()) return answer(data);
          if (multicall === "down") throw new Error("socket hang up");
          const [subs] = decodeFunctionData({ abi: MC, data }).args;
          return encodeFunctionResult({ abi: MC, functionName: "aggregate3", result: subs.map((s) => ({ success: true, returnData: answer(s.callData) })) });
        },
      },
      { retryCount: 0 },
    );
    return { calls, transport };
  }
  const readAll = (r: BookReader) =>
    Promise.all([r.optionCount!(BOOK), r.liveOption(BOOK, OTHER), r.accountOwner!(BOOK, OTHER), ...[1n, 2n, 3n].map((id) => r.option(BOOK, id))]);

  it("one eth_call for a tick's reads, decoded as single reads would be; one by one (said once) while Multicall3 fails", async () => {
    const ok = node("ok");
    const batched = await readAll(hyperEvmReader(998, undefined, ok.transport));
    expect(ok.calls).toEqual(["multicall"]);
    expect(batched[0]).toBe(9n);
    expect((batched[3] as CoreOption).owner.toLowerCase()).toBe(USER);
    expect(batched[3]).toMatchObject({ status: 2, coverable: true, budget: 5_000_000n, overshoot: 7n, openedAt: 101n });
    const down = node("down");
    const logs: string[] = [];
    const log = console.log;
    console.log = (l: string) => void logs.push(l);
    try {
      const r = hyperEvmReader(998, undefined, down.transport);
      const alone = await readAll(r);
      const again = await readAll(r);
      expect(alone).toEqual(batched);
      expect(again).toEqual(batched);
    } finally {
      console.log = log;
    }
    // One batch tried, then every read alone, as before; the next tick goes straight to single reads.
    expect(down.calls).toEqual(["multicall", ...Array(6).fill("single"), ...Array(6).fill("single")]);
    expect(logs.filter((l) => /multicall failed/.test(l))).toHaveLength(1);
  });

  it("a shared reader serves a read made moments ago from memory; the verifying reader never does", async () => {
    const ok = node("ok");
    const shared = hyperEvmReader(998, undefined, ok.transport, 3_000);
    await readAll(shared);
    await readAll(shared); // the fuel service, right after the Hard Floor service
    expect(ok.calls).toEqual(["multicall"]);
    const fresh = node("ok");
    const verify = hyperEvmReader(998, undefined, fresh.transport);
    await readAll(verify);
    await readAll(verify);
    expect(fresh.calls).toEqual(["multicall", "multicall"]);
  });
});
