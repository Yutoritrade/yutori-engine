import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MIN_RUN_MS, promo } from "../src/engine/promo.js";

const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const ALICE = "0x00000000000000000000000000000000000000a1";
const BOB = "0x00000000000000000000000000000000000000b2";

type Opt = { owner: string; status: number; openedAt: number; closeAt: number; budget: number; result?: number };
/** A book with these options, as viem's readContract answers. */
function fakeClient(options: Opt[]) {
  return {
    readContract: async ({ functionName, args }: { functionName: string; args?: [bigint] }) => {
      if (functionName === "optionCount") return BigInt(options.length);
      const o = options[Number(args![0])]!;
      return {
        owner: o.owner,
        account: "0x00000000000000000000000000000000000000cc",
        isCall: true,
        status: o.status,
        openedAt: BigInt(Math.floor(o.openedAt / 1000)),
        closeAt: BigInt(Math.floor(o.closeAt / 1000)),
        budget: BigInt(o.budget * 1e6),
        units: 2n * 10n ** 18n,
        strike: 60n * 10n ** 18n,
        result: BigInt(Math.round((o.result ?? 0) * 1e6)),
        marketId: 0,
        expiry: BigInt(Math.floor(o.openedAt / 1000) + 86_400),
        noCover: false,
        m: { coverable: true },
      };
    },
  } as never;
}

const file = () => join(mkdtempSync(join(tmpdir(), "promo-")), "promo.json");

describe("airdrop campaign", () => {
  it("counts every wallet's started options since the campaign start", async () => {
    let t = 10_000_000_000;
    const min = 5 * 60_000;
    const opts: Opt[] = [
      { owner: ALICE, status: 4, openedAt: t - 60 * min, closeAt: t - 30 * min, budget: 20 }, // before the start
      { owner: ALICE, status: 4, openedAt: t + 1000, closeAt: t + 1000 + 2 * min, budget: 30, result: -5 }, // counts: 10 min
      { owner: ALICE, status: 4, openedAt: t + 2000, closeAt: t + 2000 + min / 2, budget: 20 }, // closed after 2.5 min: counts
      { owner: ALICE, status: 2, openedAt: t + 3000, closeAt: 0, budget: 20 }, // running: counts at once
      { owner: BOB, status: 2, openedAt: t + 4000, closeAt: 0, budget: 50 }, // another wallet: counts too
      { owner: BOB, status: 2, openedAt: t + 5000, closeAt: 0, budget: 19.99 }, // any budget counts
      { owner: ALICE, status: 5, openedAt: 0, closeAt: 0, budget: 20 }, // never started
    ];
    const p = promo({ file: file(), rpc: "", books: [BOOK], from: t, client: fakeClient(opts), now: () => t });
    t += 3 * min;
    const s = await p.status(ALICE);
    expect(s.counted.map((c) => [c.id, c.status, c.resultUsd])).toEqual([
      [1, "settled", -5],
      [2, "settled", 0],
      [3, "running", null],
    ]);
    expect(s.counted[0]!.notionalUsd).toBe(120);
    expect(s.minBudgetUsd).toBe(0);
    const r = await p.report();
    expect(r.wallets.map((w) => [w.wallet, w.options])).toEqual([
      [ALICE, 3],
      [BOB, 2],
    ]);
  });

  it("an option counts from the moment it starts", async () => {
    const t = 10_000_000_000;
    expect(MIN_RUN_MS).toBe(0);
    const p = promo({ file: file(), rpc: "", books: [BOOK], from: t - 1, client: fakeClient([{ owner: ALICE, status: 2, openedAt: t, closeAt: 0, budget: 25 }]), now: () => t });
    expect((await p.status(ALICE)).counted).toHaveLength(1);
  });

  it("keeps its start across restarts when none is given", () => {
    const f = file();
    promo({ file: f, rpc: "", books: [BOOK], client: fakeClient([]), now: () => 123_000 });
    const again = promo({ file: f, rpc: "", books: [BOOK], client: fakeClient([]), now: () => 999_000 });
    expect(JSON.parse(readFileSync(f, "utf8")).from).toBe(123_000);
    return again.status(ALICE).then((s) => expect(s.from).toBe(123_000));
  });
});
