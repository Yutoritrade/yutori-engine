// Deploys YutoriGift's factory (options given as gifts) for a live core book on HyperEVM. It has no
// owner and no settings: one transaction, then everything is read back.
//
//   NETWORK=testnet|mainnet|local CORE=contracts/deployments/core-999.json DEPLOYER_KEY_FILE=… npx tsx scripts/deploy-gift.ts
//
// Writes contracts/deployments/gift-<chainId>.json. The key is read from a file (or DEPLOYER_PRIVATE_KEY)
// and never printed. Then: GIFT_FACTORY on the engine, NEXT_PUBLIC_ONCHAIN_GIFT_FACTORY on the site.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as hl from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, defineChain, http, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : process.env.NETWORK === "local" ? "local" : "testnet";
const CHAIN = net === "mainnet" ? 999 : net === "local" ? 31337 : 998;
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : net === "local" ? "http://127.0.0.1:8545" : "https://rpc.hyperliquid-testnet.xyz/evm");
const OUT = process.env.OUT ?? `contracts/deployments/gift-${CHAIN}.json`;

if (!process.env.CORE || !existsSync(process.env.CORE)) throw new Error("CORE: the live core's deployments file (contracts/deployments/core-<chain>.json)");
const core = JSON.parse(readFileSync(process.env.CORE, "utf8")) as { chainId: number; book: `0x${string}` };
if (core.chainId !== CHAIN) throw new Error(`CORE is for chain ${core.chainId}, not ${CHAIN}`);
if (existsSync(OUT)) throw new Error(`${OUT} already has a gift factory: move it aside to deploy another`);

const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const art = JSON.parse(readFileSync("contracts/artifacts/contracts/onchain/YutoriGift.sol/GiftFactory.json", "utf8")) as { abi: Abi; bytecode: Hex };
const rawKey = (process.env.DEPLOYER_PRIVATE_KEY ?? readFileSync(process.env.DEPLOYER_KEY_FILE!, "utf8")).trim();
const account = privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex);
const wallet = createWalletClient({ chain, transport: http(RPC), account });

if ((await pub.getCode({ address: core.book })) === undefined) throw new Error("CORE's book has no code on this chain");
// The factory deploys the box template with it: a big block, so the 2M-gas small blocks never refuse it.
const ex = net === "local" ? null : new hl.ExchangeClient({ transport: new hl.HttpTransport({ isTestnet: net === "testnet" }), wallet: account });
await ex?.evmUserModify({ usingBigBlocks: true });
let factory: `0x${string}`;
try {
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [core.book] });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`GiftFactory reverted (${hash})`);
  factory = r.contractAddress!;
  console.log(`GiftFactory ${factory} (gas ${r.gasUsed})`);
} finally {
  await ex?.evmUserModify({ usingBigBlocks: false });
}
const book = (await pub.readContract({ address: factory, abi: art.abi, functionName: "book" })) as string;
const impl = (await pub.readContract({ address: factory, abi: art.abi, functionName: "boxImpl" })) as `0x${string}`;
if (book.toLowerCase() !== core.book.toLowerCase()) throw new Error(`the factory's book is ${book}, not the core's`);
if (!(await pub.getCode({ address: impl }))) throw new Error("the box template has no code");
writeFileSync(OUT, JSON.stringify({ chainId: CHAIN, deployedAt: new Date().toISOString(), deployer: account.address, book: core.book, factory, boxImpl: impl }, null, 2));
console.log(`book ${book}, box template ${impl}; written to ${OUT}`);
console.log(`next: GIFT_FACTORY=${factory} on the engine, NEXT_PUBLIC_ONCHAIN_GIFT_FACTORY=${factory} on the site`);
