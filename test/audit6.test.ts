import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeAlert } from "../src/engine/alert.js";
import { CoverQueue, MAX_OWN_IDS, ownQueueIds, SCAN_LAG_MS, type SeenEvent } from "../src/engine/coverQueue.js";
import { PaperExchange } from "../src/engine/exchange.js";
import { CHAIN_BUDGET_MS, type ChainBudget, type OwnCover } from "../src/engine/onchain.js";
import { newPosition, type Position } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";
import type { GuardEvent } from "../src/engine/token.js";

const USER = "0x00000000000000000000000000000000000000a1" as const;
const G1 = "0x00000000000000000000000000000000000000c1" as const;
const G2 = "0x00000000000000000000000000000000000000c2" as const;
const REF = `0x${"ab".repeat(32)}` as const;
const T0 = 1_800_000_000_000;

/** A guard whose log is a script: each scan reads the next 10 blocks and whatever events are set. */
function guardScript() {
  const s = { guard: G1 as `0x${string}`, events: [] as GuardEvent[], froms: [] as (bigint | null)[], executed: [] as string[], behind: 0n, logsFail: false, executeError: "" };
  const token = {
    async guardLogs(from: bigint | null) {
      s.froms.push(from);
      if (s.logsFail) throw new Error("rpc down");
      const start = from ?? 100n;
      const events = s.events;
      s.events = [];
      return { guard: s.guard, from: start, to: start + 9n, head: start + 9n + s.behind, events };
    },
    async executeCover(id: string) {
      s.executed.push(id);
      if (s.executeError) throw new Error(s.executeError);
      return { hash: `0xexec${id}`, paid: 1 };
    },
  };
  return { s, token };
}

const queued = (id: string, tx = `0xq${id}`): GuardEvent => ({ kind: "queued", id, ref: REF, to: USER, amount: 1, readyAt: T0, tx: tx as `0x${string}` });

describe("cover queue: a new guard", () => {
  it("keeps scanning from the same block, processes what it read, and has the owners drop the old guard's covers", async () => {
    const { s, token } = guardScript();
    const changed: string[] = [];
    const settled: SeenEvent[] = [];
    const alerts: string[] = [];
    const cq = new CoverQueue({ token: () => token, owns: (ev) => ev.tx !== "0xbad", settled: (ev) => void settled.push(ev), guardChanged: (g) => void changed.push(g), alert: (t) => alerts.push(t), log: () => {} });
    s.events = [queued("0"), queued("9", "0xbad")];
    await cq.scan(T0);
    expect(cq.list().map((w) => w.id)).toEqual(["0"]);
    expect(alerts).toHaveLength(1);
    // The Safe swaps the guard; the same scan already reads the new one's first covers.
    s.guard = G2;
    s.events = [queued("0", "0xnew0"), queued("9", "0xbad")];
    await cq.scan(T0 + 60_000);
    expect(changed).toEqual([G2]);
    expect(cq.guard).toBe(G2);
    // The old #0 is gone from the list; the new guard's #0 is in it, and its owner was told, with the guard.
    expect(cq.list()).toMatchObject([{ id: "0", tx: "0xnew0" }]);
    expect(settled.at(-1)).toMatchObject({ id: "0", tx: "0xnew0", guard: G2 });
    // Ids start over on the new guard: a foreign #9 there is reported again.
    expect(alerts).toHaveLength(2);
    // The cursor never jumped: one block range after another.
    await cq.scan(T0 + 120_000);
    expect(s.froms).toEqual([null, 110n, 120n]);
  });
});

describe("cover queue: covers the owners know", () => {
  it("pays out a known cover the scan never saw, and never takes one that went gone back in", async () => {
    const { s, token } = guardScript();
    const known: OwnCover[] = [{ id: "3", ref: REF, to: USER, amount: 1, readyAt: T0 - 1, tx: "0xq3", guard: G1 }];
    const cq = new CoverQueue({ token: () => token, owns: () => true, settled: () => {}, known: () => known, log: () => {} });
    await cq.scan(T0); // a first run: the scan starts at the head and sees nothing
    await cq.payOut(T0);
    expect(s.executed).toEqual(["3"]);
    // One on another guard, or already paid, is not taken.
    known.push({ id: "4", ref: REF, to: USER, amount: 1, readyAt: T0 - 1, guard: G2 }, { id: "5", ref: REF, to: USER, amount: 1, readyAt: T0 - 1, paid: 1 });
    // One someone else paid out already: Gone, and not tried again.
    known.push({ id: "6", ref: REF, to: USER, amount: 1, readyAt: T0 - 1 });
    s.executeError = "Gone()";
    await cq.payOut(T0 + 1);
    await cq.payOut(T0 + 120_000);
    expect(s.executed).toEqual(["3", "6"]); // each once, though the owners still list them (settled is a no-op here)
  });
});

describe("cover queue: the SECURITY scan", () => {
  it("runs even when the pass's sends are spent, and says so when it falls ten minutes behind the head", async () => {
    const { s, token } = guardScript();
    const alerts: string[] = [];
    const cq = new CoverQueue({ token: () => token, owns: () => true, settled: () => {}, alert: (t) => alerts.push(t), log: () => {} });
    const spent: ChainBudget = { until: 0, sends: 0 };
    s.events = [queued("0")];
    await cq.tick(T0, spent);
    expect(s.froms).toHaveLength(1); // scanned
    expect(cq.list().map((w) => w.id)).toEqual(["0"]);
    expect(s.executed).toEqual([]); // nothing sent
    s.behind = 50_000n; // a backlog it cannot catch up
    await cq.scan(T0 + 1_000);
    await cq.scan(T0 + SCAN_LAG_MS + 2_000);
    expect(alerts.filter((a) => /SECURITY.*behind the chain's head/.test(a))).toHaveLength(1);
  });

  it("reads the logs once a minute at the chain's head, every pass while behind it", async () => {
    const { s, token } = guardScript();
    const cq = new CoverQueue({ token: () => token, owns: () => true, settled: () => {}, log: () => {} });
    for (let t = 0; t < 60_000; t += 5_000) await cq.scan(T0 + t);
    expect(s.froms).toHaveLength(1);
    s.behind = 50n;
    for (const t of [60_000, 65_000, 70_000]) await cq.scan(T0 + t);
    expect(s.froms).toHaveLength(4);
  });

  it("a failing scan and a failing payout each raise their own alert", async () => {
    const { s, token } = guardScript();
    const alerts: string[] = [];
    const known: OwnCover[] = [{ id: "1", ref: REF, to: USER, amount: 1, readyAt: T0 - 1 }];
    const cq = new CoverQueue({ token: () => token, owns: () => true, settled: () => {}, known: () => known, alert: (t) => alerts.push(t), log: () => {} });
    await cq.scan(T0);
    s.logsFail = true;
    s.executeError = "insufficient funds for gas";
    await cq.tick(T0 + 60_000);
    // One failed read is the next pass's to make up for; failing for minutes is worth a word.
    expect(alerts.some((a) => /reading the guard's logs/.test(a))).toBe(false);
    s.logsFail = false;
    await cq.scan(T0 + 100_000);
    s.logsFail = true;
    await cq.scan(T0 + 200_000);
    expect(alerts.some((a) => /reading the guard's logs/.test(a))).toBe(false);
    await cq.scan(T0 + 200_000 + 3 * 60_000);
    expect(alerts.some((a) => /reading the guard's logs has failed for 3 min: rpc down/.test(a))).toBe(true);
    expect(alerts.some((a) => /paying out cover #1 failed/.test(a))).toBe(true);
  });
});

describe("queue ids for the site's Safe page", () => {
  it("every id the engine queued on the guard: waiting, and paid or dropped in the last week; at most 1,000", () => {
    const day = 86_400_000;
    const known: OwnCover[] = [
      { id: "1", ref: REF, to: USER, amount: 1, readyAt: T0, paid: 1, paidAt: T0 - 2 * day },
      { id: "2", ref: REF, to: USER, amount: 1, readyAt: T0, paid: 1, paidAt: T0 - 8 * day },
      { id: "3", ref: REF, to: USER, amount: 1, readyAt: T0, dropped: true, droppedAt: T0 - day },
      { id: "4", ref: REF, to: USER, amount: 1, readyAt: T0, guard: G2 },
      { id: "5", ref: REF, to: USER, amount: 1, readyAt: T0 },
    ];
    expect(ownQueueIds(G1, ["7"], known, T0)).toEqual(["1", "3", "5", "7"]);
    const many: OwnCover[] = Array.from({ length: 1_500 }, (_, i) => ({ id: String(i + 10), ref: REF, to: USER, amount: 1, readyAt: T0, paid: 1, paidAt: T0 - i * 1_000 }));
    const ids = ownQueueIds(G1, ["7"], many, T0);
    expect(ids).toHaveLength(MAX_OWN_IDS);
    expect(ids).toContain("7"); // still waiting: always listed
    expect(ids).toContain("10"); // the newest paid ones are kept
    expect(ids).not.toContain("1509");
  });
});

/** A closed position that went past its floor, owing a cover. */
function owing() {
  const store = new Store(join(tmpdir(), `yutori-a6-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  const pos: Position = newPosition("c1", { user: USER, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget: 100 }, 2000, 0.6, "realized", Date.now());
  pos.hardFloor = true;
  pos.status = "closed";
  pos.cash = -150;
  pos.closeEquity = -150;
  pos.coverOwed = true;
  pos.coverRetryAt = 0;
  store.addPosition(pos);
  return { store, pos };
}

describe("the runner's covers", () => {
  it("a cover in flight is asked about with its nonce, and taken as dropped only after five minutes", async () => {
    const { store, pos } = owing();
    const asked: [string, number | undefined][] = [];
    const waits: (number | undefined)[] = [];
    const token = {
      priceUsd: 1,
      async txState(h: string, nonce?: number) {
        asked.push([h, nonce]);
        return "dropped" as const;
      },
      async coverState() {
        return { max: 1e6, covered: 0 };
      },
      async coverResult() {
        return null;
      },
      async cover(_u: string, tokens: number, _id: string, waitMs?: number) {
        waits.push(waitMs);
        return { hash: "0xnew", paid: tokens };
      },
    };
    const runner = new Runner(new PaperExchange(), store, { tickMs: 60_000, log: () => {}, token: token as never });
    pos.coverPendingTx = "0xold";
    pos.coverPendingNonce = 12;
    pos.coverPendingAt = Date.now() - 60_000;
    await runner.tick();
    expect(asked).toEqual([["0xold", 12]]);
    expect(waits).toEqual([]); // not seen by this node is not dropped yet: nothing sent again
    expect(pos.coverPendingTx).toBe("0xold");
    pos.coverPendingAt = Date.now() - 6 * 60_000;
    pos.coverRetryAt = 0;
    await runner.tick();
    expect(waits).toHaveLength(1); // dropped for sure: sent again, once
    // Within the pass's budget, not the default 90 s.
    expect(waits[0]!).toBeLessThanOrEqual(CHAIN_BUDGET_MS);
    expect(pos.coverOwed).toBeUndefined();
  });

  it("a cover sent unseen keeps its nonce and send time", async () => {
    const { store, pos } = owing();
    const token = {
      priceUsd: 1,
      async coverState() {
        return { max: 1e6, covered: 0 };
      },
      async cover() {
        throw Object.assign(new Error("receipt not seen"), { sentHash: "0xs", sentNonce: 44 });
      },
    };
    const runner = new Runner(new PaperExchange(), store, { tickMs: 60_000, log: () => {}, token: token as never });
    await runner.tick();
    expect(pos.coverPendingTx).toBe("0xs");
    expect(pos.coverPendingNonce).toBe(44);
    expect(pos.coverPendingAt).toBeGreaterThan(Date.now() - 10_000);
  });

  it("a new guard drops the old one's queued covers, owed again; the queue and the site see the position's covers", () => {
    const { store, pos } = owing();
    pos.coverOwed = undefined;
    pos.coverTotal = 50;
    pos.coverGuard = G1;
    pos.coverQueued = [{ id: "0", amount: 50, readyAt: T0, tx: "0xq0" }];
    const runner = new Runner(new PaperExchange(), store, { tickMs: 60_000, log: () => {} });
    expect(runner.queuedCovers()).toMatchObject([{ id: "0", guard: G1, to: USER }]);
    runner.coverGuardChanged(G2, T0);
    expect(pos.coverQueued[0]).toMatchObject({ dropped: true, guard: G1 });
    expect(pos.coverOwed).toBe(true);
    expect(pos.coverGuard).toBe(G2);
  });

  it("the guard's log is read first in the pass, then the steps that send, on one budget", async () => {
    const store = new Store(join(tmpdir(), `yutori-a6-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    const order: string[] = [];
    const budgets: (ChainBudget | undefined)[] = [];
    const runner = new Runner(new PaperExchange(), store, {
      tickMs: 60_000,
      log: () => {},
      onchain: {
        async scan() {
          order.push("scan");
        },
        async tick(_now, b) {
          order.push("tick");
          budgets.push(b);
        },
      },
    });
    await runner.tick();
    expect(order).toEqual(["scan", "tick"]);
    expect(budgets[0]!.sends).toBeGreaterThan(0);
  });
});

describe("alerts", () => {
  it("a Telegram answer that is not 2xx is logged", async () => {
    const lines: string[] = [];
    const send = (async () => new Response('{"ok":false,"description":"chat not found"}', { status: 400 })) as unknown as typeof fetch;
    const alert = makeAlert({ ENGINE_ALERT_TG_TOKEN: "test-token", ENGINE_ALERT_TG_CHAT: "1" }, (l) => lines.push(l), send);
    await alert("warn", "hello");
    expect(lines.some((l) => /telegram answered 400: .*chat not found/.test(l))).toBe(true);
  });
});
