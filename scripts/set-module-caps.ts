// Before the hand-over only: the deployer (still the book's owner) sets the modules' caps, the most
// all running options together may hold in a module. After the hand-over raising a cap goes through
// the timelock; the Safe can lower one at once (BookOwner.lowerModuleCap).
//
//   NETWORK=testnet|mainnet CORE=contracts/deployments/core-999.v2.json CAP_USD=10000000 DEPLOYER_KEY_FILE=… \
//     npx tsx scripts/set-module-caps.ts

import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : "testnet";
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : "https://rpc.hyperliquid-testnet.xyz/evm");
const CHAIN = net === "mainnet" ? 999 : 998;
const core = JSON.parse(readFileSync(process.env.CORE!, "utf8")) as { chainId: number; book: `0x${string}`; pricing: `0x${string}`; hedge: `0x${string}` };
if (core.chainId !== CHAIN) throw new Error("CORE is for another chain");
const cap = BigInt(process.env.CAP_USD ?? "") * 10n ** 6n;
if (cap <= 0n) throw new Error("CAP_USD is required");
const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 6, retryDelay: 2_000 }) });
const raw = (process.env.DEPLOYER_PRIVATE_KEY ?? readFileSync(process.env.DEPLOYER_KEY_FILE!, "utf8")).trim();
const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
const wallet = createWalletClient({ chain, transport: http(RPC), account });
const B = parseAbi([
  "function owner() view returns (address)",
  "function modules(address) view returns (uint8 kind, bool live, uint128 cap, uint128 running)",
  "function setModule(address module, uint8 kind, bool live, uint128 cap)",
]);
if ((await pub.readContract({ address: core.book, abi: B, functionName: "owner" })).toLowerCase() !== account.address.toLowerCase()) throw new Error("the deployer no longer owns the book: raise caps through the timelock");
for (const [module, kind] of [[core.pricing, 1], [core.hedge, 2]] as const) {
  const before = await pub.readContract({ address: core.book, abi: B, functionName: "modules", args: [module] });
  if (before[0] !== kind || !before[1]) throw new Error(`${module} is not a live module of kind ${kind}`);
  const hash = await wallet.writeContract({ address: core.book, abi: B, functionName: "setModule", args: [module, kind, true, cap], chain });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("setModule reverted");
  const after = await pub.readContract({ address: core.book, abi: B, functionName: "modules", args: [module] });
  console.log(`${kind === 1 ? "pricing" : "hedge"} ${module}: cap $${Number(before[2]) / 1e6} -> $${Number(after[2]) / 1e6}`);
}
