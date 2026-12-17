/**
 * The buyback wallet on the live chains (see buyback.ts): HyperCore through Hyperliquid's API,
 * HyperEVM and Elysium through their RPCs. The wallet is the engine's BUYBACK_KEY and nothing else
 * sends from it, so its balances move only with the rounds.
 */

import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, defineChain, parseAbi, parseEventLogs, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { BuybackChain } from "./buyback.js";
import { poolTokensPerHype, type PoolRef } from "./token.js";
import { rpcHttp } from "./rpc.js";

/** Elysium's bridge on HyperEVM (Arbitrum Orbit): its Inbox takes HYPE in for the same address on Elysium. */
export const ELYSIUM_INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff" as const;
/** HyperCore sends HYPE to HyperEVM through this system address. */
const HYPE_SYSTEM = "0x2222222222222222222222222222222222222222" as const;

const MODULE_ABI = parseAbi([
  "function safe() view returns (address)",
  "function keeper() view returns (address)",
  "function recipient() view returns (address)",
  "function dailyCap() view returns (uint64)",
  "function left() view returns (uint256)",
  "function totalPulled() view returns (uint256)",
  "function pull(uint64 usdc, bytes32 ref)",
]);
const SAFE_ABI = parseAbi(["function isModuleEnabled(address) view returns (bool)"]);
const INBOX_ABI = parseAbi(["function depositEth() payable returns (uint256)"]);
const BURN_ABI = parseAbi([
  "function token() view returns (address)",
  "function poolId() view returns (bytes32)",
  "function rounds() view returns (uint256)",
  "function totalBurned() view returns (uint256)",
  "function buyAndBurn(uint256 minOut, uint256 usdcSpent, bytes32 ref) payable returns (uint256)",
  "event Burned(uint256 indexed round, address indexed from, uint256 hypeIn, uint256 burned, uint256 usdcSpent, bytes32 ref)",
]);

const hyperEvm = defineChain({ id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } } });
const elysium = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } } });

/** Spot prices: five significant figures, at most 8 − szDecimals decimals. */
export function spotPx(px: number, szDecimals: number): string {
  const sig = Number(px.toPrecision(5));
  return String(Number(sig.toFixed(Math.max(0, 8 - szDecimals))));
}

export function liveBuybackChain(opts: { key: Hex; evmRpc: string; elyRpc: string; pool: () => PoolRef | null }): BuybackChain {
  const account = privateKeyToAccount(opts.key);
  const evm = createPublicClient({ chain: hyperEvm, transport: rpcHttp(opts.evmRpc) });
  const evmW = createWalletClient({ account, chain: hyperEvm, transport: rpcHttp(opts.evmRpc) });
  const ely = createPublicClient({ chain: elysium, transport: rpcHttp(opts.elyRpc) });
  const elyW = createWalletClient({ account, chain: elysium, transport: rpcHttp(opts.elyRpc) });
  const transport = new HttpTransport();
  const info = new InfoClient({ transport });
  const ex = new ExchangeClient({ transport, wallet: account });

  // HYPE on Hyperliquid spot: its token and its USDC pair.
  let meta: Promise<{ token: string; asset: number; pair: string; szDecimals: number }> | null = null;
  const hype = () =>
    (meta ??= info
      .spotMeta()
      .then((m) => {
        const t = m.tokens.find((x) => x.name === "HYPE" && x.isCanonical) ?? m.tokens.find((x) => x.name === "HYPE");
        const u = t && m.universe.find((p) => p.tokens[0] === t.index && p.tokens[1] === 0);
        if (!t || !u) throw new Error("no HYPE/USDC spot market");
        return { token: `HYPE:${t.tokenId}`, asset: 10_000 + u.index, pair: u.name, szDecimals: t.szDecimals };
      })
      .catch((e) => {
        meta = null;
        throw e;
      }));

  const spotOf = async (user: `0x${string}`) => {
    const s = await info.spotClearinghouseState({ user });
    const free = (coin: string) => {
      const b = s.balances.find((x) => x.coin === coin);
      return b ? Number(b.total) - Number(b.hold) : 0;
    };
    return { usdc: BigInt(Math.floor(free("USDC") * 1e6)), hype: BigInt(Math.floor(free("HYPE") * 1e8)) * 10n ** 10n };
  };

  return {
    address: account.address,

    async module(addr) {
      const read = <T>(functionName: "safe" | "keeper" | "recipient" | "dailyCap" | "left" | "totalPulled") => evm.readContract({ address: addr, abi: MODULE_ABI, functionName }) as Promise<T>;
      const [safe, keeper, recipient, dailyCap, left, totalPulled] = await Promise.all([
        read<`0x${string}`>("safe"),
        read<`0x${string}`>("keeper"),
        read<`0x${string}`>("recipient"),
        read<bigint>("dailyCap"),
        read<bigint>("left"),
        read<bigint>("totalPulled"),
      ]);
      const enabled = await evm.readContract({ address: safe, abi: SAFE_ABI, functionName: "isModuleEnabled", args: [addr] });
      return { safe, keeper, recipient, dailyCap, left, totalPulled, enabled };
    },

    async burner(addr) {
      const [token, poolId, rounds, totalBurned] = await Promise.all([
        ely.readContract({ address: addr, abi: BURN_ABI, functionName: "token" }),
        ely.readContract({ address: addr, abi: BURN_ABI, functionName: "poolId" }),
        ely.readContract({ address: addr, abi: BURN_ABI, functionName: "rounds" }),
        ely.readContract({ address: addr, abi: BURN_ABI, functionName: "totalBurned" }),
      ]);
      return { token, poolId, rounds, totalBurned };
    },

    async safeUsdc(safe) {
      return (await spotOf(safe)).usdc;
    },

    spot: () => spotOf(account.address),

    async pull(module, usdc, ref) {
      return evmW.writeContract({ address: module, abi: MODULE_ABI, functionName: "pull", args: [usdc, ref] });
    },

    async buyHype(usdc) {
      const m = await hype();
      const mids = await info.allMids();
      const mid = Number(mids[m.pair]);
      if (!(mid > 0)) throw new Error("no HYPE spot price");
      const limit = mid * 1.01;
      const size = Math.floor(((Number(usdc) / 1e6) * 0.998 / limit) * 10 ** m.szDecimals) / 10 ** m.szDecimals;
      if (size <= 0) throw new Error("too little USDC for one HYPE lot");
      const res = await ex.order({
        orders: [{ a: m.asset, b: true, p: spotPx(limit, m.szDecimals), s: String(size), r: false, t: { limit: { tif: "Ioc" } } }],
        grouping: "na",
      });
      const st = res.response.data.statuses[0];
      if (st && typeof st === "object" && "error" in st) throw new Error(String(st.error));
    },

    async hypeToEvm(wei) {
      const m = await hype();
      const amount = (Number(wei / 10n ** 10n) / 1e8).toFixed(8);
      await ex.spotSend({ destination: HYPE_SYSTEM, token: m.token, amount });
    },

    evmBalance: () => evm.getBalance({ address: account.address }),

    async deposit(wei) {
      return evmW.writeContract({ address: ELYSIUM_INBOX, abi: INBOX_ABI, functionName: "depositEth", value: wei });
    },

    async receipt(on, tx) {
      const r = await (on === "evm" ? evm : ely).getTransactionReceipt({ hash: tx }).catch(() => null);
      return !r ? "pending" : r.status === "success" ? "ok" : "reverted";
    },

    elyBalance: () => ely.getBalance({ address: account.address }),

    async tokensPerHype() {
      const pool = opts.pool();
      if (!pool) throw new Error("no pool for the token");
      return poolTokensPerHype(pool, 99901, opts.elyRpc);
    },

    burn: (burner, wei, minOut, usdc, ref) => elyW.writeContract({ address: burner, abi: BURN_ABI, functionName: "buyAndBurn", args: [minOut, usdc, ref], value: wei }),

    fund: (pool, wei) => elyW.sendTransaction({ to: pool, value: wei }),

    async burned(tx) {
      const r = await ely.getTransactionReceipt({ hash: tx }).catch(() => null);
      if (!r) return null;
      if (r.status !== "success") {
        // The revert reason, from a replay of the call at its block.
        const t = await ely.getTransaction({ hash: tx });
        const error = await ely
          .call({ account: t.from, to: t.to!, data: t.input, value: t.value, blockNumber: r.blockNumber })
          .then(() => "reverted")
          .catch((e: Error) => e.message);
        return { ok: false, burned: 0n, error };
      }
      const ev = parseEventLogs({ abi: BURN_ABI, logs: r.logs, eventName: "Burned" })[0];
      return { ok: true, burned: ev?.args.burned ?? 0n };
    },
  };
}
