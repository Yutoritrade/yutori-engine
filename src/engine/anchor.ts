// Every decision the engine makes, on the record on Elysium.
//
// Each batch is the decision-log entries written since the last batch, in a
// canonical JSON form. Its keccak256 hash goes on Elysium as the data of a
// zero-value transaction from the anchor wallet to itself:
//
//   data = "yut1" (4 bytes, ASCII) ‖ keccak256(batch) (32 bytes)
//
// The batch itself is kept by the engine (GET /anchors/<hash>) so anyone can
// re-hash it and compare with the chain. Without an anchor key the engine
// still builds and stores batches ("dry"), it just sends nothing.

import { createPublicClient, createWalletClient, defineChain, keccak256, toHex, type Hex } from "viem";
import { noteSent } from "./sent.js";
import { serial } from "./signer.js";
import { privateKeyToAccount } from "viem/accounts";
import type { LogEntry, Position } from "./position.js";
import { rpcHttp } from "./rpc.js";

export const ANCHOR_MAGIC = "0x79757431"; // "yut1"

export const elysium = defineChain({
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/explorer" } },
});

export const elysiumTestnet = defineChain({
  id: 99801,
  name: "Elysium testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium testnet explorer", url: "https://elysium.kinetiq.xyz/testnet-explorer" } },
});

export interface Batch {
  v: 1;
  network: string; // which Hyperliquid network the trades were on
  createdAt: number;
  entries: { position: string; user: string; coin: string; t: number; kind: LogEntry["kind"]; text: string }[];
}

export interface AnchorRecord {
  hash: Hex;
  createdAt: number;
  count: number;
  positions: string[];
  chainId: number | null; // null while dry
  tx: Hex | null;
  status: "dry" | "sent" | "failed";
  error?: string;
}

/** Stable JSON: keys in a fixed order, so the same batch always hashes the same. */
export function canonical(batch: Batch): string {
  return JSON.stringify({
    v: batch.v,
    network: batch.network,
    createdAt: batch.createdAt,
    entries: batch.entries.map((e) => ({ position: e.position, user: e.user, coin: e.coin, t: e.t, kind: e.kind, text: e.text })),
  });
}

export const batchHash = (batch: Batch): Hex => keccak256(toHex(canonical(batch)));

export const anchorData = (hash: Hex): Hex => `${ANCHOR_MAGIC}${hash.slice(2)}` as Hex;

/** New log entries per position since it was last anchored; advances the cursors. */
export function collect(positions: Position[], network: string, now: number): Batch | null {
  const entries: Batch["entries"] = [];
  for (const p of positions) {
    const since = p.anchoredUntil ?? 0;
    for (const e of p.log) {
      if (e.t > since) entries.push({ position: p.id, user: p.user.toLowerCase(), coin: p.coin, t: e.t, kind: e.kind, text: e.text });
    }
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => a.t - b.t || a.position.localeCompare(b.position));
  for (const p of positions) {
    const last = p.log[p.log.length - 1];
    if (last) p.anchoredUntil = Math.max(p.anchoredUntil ?? 0, last.t);
  }
  return { v: 1, network, createdAt: now, entries };
}

export class Anchorer {
  private wallet;
  private reader;
  readonly chainId: number | null;

  constructor(key: Hex | undefined, which: "mainnet" | "testnet", rpc?: string) {
    const chain = which === "mainnet" ? elysium : elysiumTestnet;
    this.chainId = key ? chain.id : null;
    this.reader = createPublicClient({ chain, transport: rpcHttp(rpc ?? chain.rpcUrls.default.http[0]) });
    this.wallet = key ? createWalletClient({ chain, transport: rpcHttp(rpc ?? chain.rpcUrls.default.http[0]), account: privateKeyToAccount(key) }) : null;
  }

  get address(): `0x${string}` | null {
    return this.wallet?.account.address ?? null;
  }

  async send(batch: Batch): Promise<AnchorRecord> {
    const hash = batchHash(batch);
    const base = {
      hash,
      createdAt: batch.createdAt,
      count: batch.entries.length,
      positions: [...new Set(batch.entries.map((e) => e.position))],
      chainId: this.chainId,
    };
    if (!this.wallet) return { ...base, tx: null, status: "dry" };
    try {
      const wallet = this.wallet;
      // Same queue as the token transactions from this wallet, and mined before the next one goes.
      const tx = await serial(wallet.account.address, async () => {
        const sent = await wallet.sendTransaction({ to: wallet.account.address, value: 0n, data: anchorData(hash) });
        noteSent(sent);
        await this.reader.waitForTransactionReceipt({ hash: sent, timeout: 90_000 }).catch(() => undefined);
        return sent;
      });
      return { ...base, tx, status: "sent" };
    } catch (e) {
      return { ...base, tx: null, status: "failed", error: (e as Error).message.split("\n")[0] };
    }
  }

  /** HYPE left for gas, so the engine can warn before it runs dry. */
  async balance(): Promise<number | null> {
    if (!this.wallet) return null;
    const wei = await this.reader.getBalance({ address: this.wallet.account.address });
    return Number(wei) / 1e18;
  }
}
