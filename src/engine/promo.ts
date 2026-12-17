// The "trade and get the airdrop" campaign. Every wallet takes part, nothing to join: each option
// of the on-chain book opened since the campaign started, with at least the book's minimum budget,
// that has run for a few minutes, counts. How the airdrop (from its own pool of fees) is split is
// decided later: this keeps what that needs per counted option (budget, size, how long it ran,
// the result).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createPublicClient, type PublicClient } from "viem";

import { BOOK_ABI, readShapes, rpcReason } from "./onchain.js";
import { rpcHttp } from "./rpc.js";

export interface Counted {
  book: string;
  id: number;
  wallet: string;
  account: string;
  isCall: boolean;
  /** A shapes book's shape (ShapeMath id); 0 or none: a plain call or put. */
  shape?: number;
  budgetUsd: number;
  /** units × strike at the open. */
  notionalUsd: number;
  openedAt: number;
  /** How long it ran (ms), so far for a running one. */
  ranMs: number;
  status: "running" | "closing" | "settled";
  resultUsd: number | null;
  /** The book's market id. */
  marketId: number;
  /** Opened with Hard Floor (the pool covers it). */
  floor: boolean;
  /** Closed by the trader before expiry. */
  closedEarly: boolean;
}

/** An option counts once it has run this long: from its start. */
export const MIN_RUN_MS = 0;
/** Smallest budget that counts: any (the book itself takes no less than $20). */
export const MIN_BUDGET_USD = 0;
/** How often the books are read again (only options not closed yet are read). */
const SCAN_MS = 15_000;

/** YutoriBook.Status */
const ACTIVE = 2;
const CLOSING = 3;
const CLOSED = 4;

export function promo(opts: { file: string; rpc: string; books: `0x${string}`[]; from?: number; client?: PublicClient; log?: (s: string) => void; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const client = opts.client ?? (createPublicClient({ transport: rpcHttp(opts.rpc, { timeout: 10_000, retryCount: 2 }) }) as PublicClient);
  // The campaign's start: given, else the first time it ran, kept on disk so a restart keeps it.
  let from = opts.from ?? 0;
  if (!from) {
    try {
      from = existsSync(opts.file) ? Number((JSON.parse(readFileSync(opts.file, "utf8")) as { from?: number }).from ?? 0) : 0;
    } catch {
      from = 0;
    }
    if (!from) {
      from = now();
      const tmp = `${opts.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ from }));
      renameSync(tmp, opts.file);
    }
  }

  // Options read from the books: settled and never-started ones are final and not read again.
  type Seen = { owner: string; account: string; isCall: boolean; shape: number; status: number; openedAt: number; closeAt: number; expiry: number; budget: number; notional: number; result: number; marketId: number; floor: boolean };
  const seen = new Map<string, Seen>(); // book:id → option
  let scannedAt = 0;
  let scanning: Promise<void> | null = null;

  async function scan() {
    for (const book of opts.books) {
      const n = Number(await client.readContract({ address: book, abi: BOOK_ABI, functionName: "optionCount" }));
      const ids: number[] = [];
      for (let i = 0; i < n; i++) {
        const s = seen.get(`${book}:${i}`);
        if (!s || s.status < CLOSED) ids.push(i);
      }
      for (let k = 0; k < ids.length; k += 20) {
        const part = ids.slice(k, k + 20);
        const read = await Promise.all(part.map((i) => client.readContract({ address: book, abi: BOOK_ABI, functionName: "option", args: [BigInt(i)] })));
        const shapes = await readShapes(client, book, part);
        read.forEach((o, j) => {
          seen.set(`${book}:${part[j]}`, {
            owner: o.owner.toLowerCase(),
            account: o.account,
            isCall: o.isCall,
            shape: shapes[j]!,
            status: o.status,
            openedAt: Number(o.openedAt) * 1000,
            closeAt: Number(o.closeAt) * 1000,
            expiry: Number(o.expiry) * 1000,
            budget: Number(o.budget) / 1e6,
            notional: (Number(o.units) / 1e18) * (Number(o.strike) / 1e18),
            result: Number(o.result) / 1e6,
            marketId: Number(o.marketId),
            floor: o.m.coverable && !o.noCover,
          });
        });
      }
    }
    scannedAt = now();
  }

  /** Reads the books again when the last read is old; a failure is logged and the old read kept. */
  async function fresh() {
    if (now() - scannedAt < SCAN_MS) return;
    scanning ??= scan()
      .catch((e: Error) => opts.log?.(`scan failed: ${rpcReason(e)}`))
      .finally(() => (scanning = null));
    await scanning;
  }

  /** Every option that counts, from the last read, oldest first; one wallet's only when given. */
  function counted(wallet?: string): Counted[] {
    const w = wallet?.toLowerCase();
    const out: Counted[] = [];
    const t = now();
    for (const [key, o] of seen) {
      if (w && o.owner !== w) continue;
      if (o.openedAt <= 0 || o.openedAt < from || o.budget < MIN_BUDGET_USD) continue;
      if (o.status !== ACTIVE && o.status !== CLOSING && o.status !== CLOSED) continue;
      // A close ends the run when it began; a running option has run until now.
      const end = o.status !== ACTIVE && o.closeAt > 0 ? o.closeAt : t;
      const ranMs = end - o.openedAt;
      if (ranMs < MIN_RUN_MS) continue;
      const [book, id] = key.split(":");
      out.push({
        book: book!,
        id: Number(id),
        wallet: o.owner,
        account: o.account,
        isCall: o.isCall,
        shape: o.shape,
        budgetUsd: o.budget,
        notionalUsd: o.notional,
        openedAt: o.openedAt,
        ranMs,
        status: o.status === ACTIVE ? "running" : o.status === CLOSING ? "closing" : "settled",
        resultUsd: o.status === CLOSED ? o.result : null,
        marketId: o.marketId,
        floor: o.floor,
        closedEarly: o.status !== ACTIVE && o.closeAt > 0 && o.expiry > 0 && o.closeAt < o.expiry - 60_000,
      });
    }
    return out.sort((a, b) => a.openedAt - b.openedAt);
  }

  const rules = { from, minRunMs: MIN_RUN_MS, minBudgetUsd: MIN_BUDGET_USD };

  return {
    /** A wallet's counted options, for the terminal. */
    async status(wallet: string) {
      await fresh();
      return { ...rules, counted: counted(wallet) };
    },

    /** Everything, for the admin: totals per wallet and every counted option. */
    async report() {
      await fresh();
      const all = counted();
      const wallets = new Map<string, { wallet: string; options: number; budgetUsd: number; notionalUsd: number }>();
      for (const o of all) {
        const s = wallets.get(o.wallet) ?? { wallet: o.wallet, options: 0, budgetUsd: 0, notionalUsd: 0 };
        s.options++;
        s.budgetUsd += o.budgetUsd;
        s.notionalUsd += o.notionalUsd;
        wallets.set(o.wallet, s);
      }
      return { ...rules, scannedAt, wallets: [...wallets.values()].sort((a, b) => b.notionalUsd - a.notionalUsd), counted: all };
    },
  };
}

export type Promo = ReturnType<typeof promo>;
