// Deploys the on-chain core on HyperEVM and hands it to a timelock, in two steps:
//
//   1. STEP=deploy   BookOps, YutoriBook (owner: the deployer for now, guardian: the Safe), HedgeV1
//                    and PricingV1, with both modules enabled. Big blocks are switched on for the
//                    deploy (the book is ~24 KB) and off again.
//      Then list the markets while the deployer still owns the book:
//        NETWORK=… BOOK=0x… LIST=1 OWNER_KEY_FILE=… npx tsx scripts/onchain-markets.ts
//   2. STEP=handover A BookOwner becomes the book's owner, behind a YutoriTimelock (TIMELOCK_DAYS,
//                    default 8): the Safe proposes and may cancel, anyone executes after the delay,
//                    nobody is admin. What only lowers risk (a module off or its cap down, an uncovered
//                    market on or off) the Safe does through BookOwner at once. The deployer is left
//                    with nothing; every role, the wiring and the delay are read back.
//
//   NETWORK=testnet|mainnet DEPLOYER_KEY_FILE=… SAFE=0x… STEP=deploy|handover [RPC=…] npx tsx scripts/deploy-core.ts
//
// Writes contracts/deployments/core-<chainId>.json. The key is read from a file and never printed.
// After the hand-over the Safe pauses new options and lowers risk at once; anything that can add
// risk (a new module, a higher cap, a market the pool covers) waits out the timelock, in the open.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as hl from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, toHex, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : "testnet";
const CHAIN = net === "mainnet" ? 999 : 998;
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : "https://rpc.hyperliquid-testnet.xyz/evm");
const step = process.env.STEP;
const SAFE = process.env.SAFE as `0x${string}` | undefined;
const TIMELOCK_DAYS = Number(process.env.TIMELOCK_DAYS ?? 8);
const MARKUP = BigInt(Math.round(Number(process.env.PRICING_MARKUP ?? 1.1) * 1e18));
const CAP = BigInt(process.env.MODULE_CAP_USD ?? 1_000) * 10n ** 6n; // the most all running options together may hold in a module
// OUT names the file, to deploy a second core beside the first (core-999.v2.json) without touching it.
const OUT = process.env.OUT ?? `contracts/deployments/core-${CHAIN}.json`;
// PRICING_VERSION=2: PricingV2, started from Hyperliquid's past hours (scripts/seed-pricing.ts), then sealed.
// PRICING_VERSION=4: PricingV4, loaded and sealed the same way; its markup goes by term and is in its code.
const PRICING_VERSION = process.env.PRICING_VERSION === "4" ? 4 : process.env.PRICING_VERSION === "3" ? 3 : process.env.PRICING_VERSION === "2" ? 2 : 1;
const ZERO = "0x0000000000000000000000000000000000000000";

if (step !== "deploy" && step !== "handover") throw new Error("STEP=deploy or STEP=handover");
if (!SAFE || !/^0x[0-9a-fA-F]{40}$/.test(SAFE)) throw new Error("SAFE (the HyperEVM Safe) is required");
// A testnet rehearsal may run the timelock in seconds (TIMELOCK_SECONDS); never mainnet.
const delaySeconds = net !== "mainnet" && process.env.TIMELOCK_SECONDS !== undefined ? BigInt(process.env.TIMELOCK_SECONDS) : BigInt(TIMELOCK_DAYS * 86_400);
if (process.env.TIMELOCK_SECONDS === undefined && !(TIMELOCK_DAYS >= 8 && TIMELOCK_DAYS <= 30)) throw new Error("TIMELOCK_DAYS must be 8..30");

const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
// The key from a file (DEPLOYER_KEY_FILE) or the environment (DEPLOYER_PRIVATE_KEY); never printed.
const rawKey = (process.env.DEPLOYER_PRIVATE_KEY ?? readFileSync(process.env.DEPLOYER_KEY_FILE!, "utf8")).trim();
const account = privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex);
const wallet = createWalletClient({ chain, transport: http(RPC), account });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const art = (file: string, name: string) => JSON.parse(readFileSync(`contracts/artifacts/contracts/${file}/${name}.json`, "utf8")) as { abi: Abi; bytecode: Hex };
const OPS = art("onchain/BookOps.sol", "BookOps");
const BOOK = art("onchain/YutoriBook.sol", "YutoriBook");
const HEDGE = art("onchain/HedgeV1.sol", "HedgeV1");
const PRICING =
  PRICING_VERSION === 4 ? art("onchain/PricingV4.sol", "PricingV4") : PRICING_VERSION === 3 ? art("onchain/PricingV3.sol", "PricingV3") : PRICING_VERSION === 2 ? art("onchain/PricingV2.sol", "PricingV2") : art("onchain/PricingV1.sol", "PricingV1");
const TL = art("YutoriTimelock.sol", "YutoriTimelock");
const BO = art("onchain/BookOwner.sol", "BookOwner");
const out: Record<string, unknown> = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {};
const save = () => writeFileSync(OUT, JSON.stringify(out, null, 2));

async function mined(hash: Hex, what: string) {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`${what} reverted (${hash})`);
  return r;
}
async function deploy(name: string, a: { abi: Abi; bytecode: Hex }, args: readonly unknown[] = [], bytecode = a.bytecode) {
  const r = await mined(await wallet.deployContract({ abi: a.abi, bytecode, args }), name);
  console.log(`${name} ${r.contractAddress} (gas ${r.gasUsed})`);
  if (name.startsWith("Pricing")) out.pricingBlock = Number(r.blockNumber);
  return r.contractAddress!;
}
const write = async (address: `0x${string}`, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
  mined(await wallet.writeContract({ address, abi, functionName, args } as never), functionName);
const read = <T>(address: `0x${string}`, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
  pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;

// The Safe holds the pause now and the owner's powers after the hand-over: it must be a working Safe.
const SAFE_ABI = [
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
] as const;
const safeCode = await pub.getCode({ address: SAFE });
if (net === "mainnet" || (safeCode && safeCode !== "0x")) {
  if (!safeCode || safeCode === "0x") throw new Error("SAFE has no code on HyperEVM: deploy the Safe there first");
  const threshold = await read<bigint>(SAFE, SAFE_ABI as unknown as Abi, "getThreshold");
  const owners = await read<readonly string[]>(SAFE, SAFE_ABI as unknown as Abi, "getOwners");
  if (net === "mainnet" && (threshold < 2n || owners.length < threshold)) throw new Error(`the Safe needs at least 2 signers (threshold ${threshold}, owners ${owners.length})`);
} else {
  console.log("testnet: SAFE has no code, used as a plain address");
}

if (step === "deploy") {
  if (out.book) throw new Error(`${OUT} already has a book: move it aside to deploy another`);
  const ex = new hl.ExchangeClient({ transport: new hl.HttpTransport({ isTestnet: net === "testnet" }), wallet: account });
  await ex.evmUserModify({ usingBigBlocks: true });
  try {
    const ops = await deploy("BookOps", OPS);
    const linked = BOOK.bytecode.replace(/__\$[0-9a-fA-F]{34}\$__/g, ops.slice(2).toLowerCase()) as Hex;
    if (linked.includes("__$")) throw new Error("YutoriBook left unlinked");
    const book = await deploy("YutoriBook", BOOK, [account.address, SAFE], linked);
    // REUSE_HEDGE / REUSE_PRICING: modules already live elsewhere (a hedge module is stateless; a
    // pricing module reads its own book's markets, so the new book must list the same ones).
    const hedge = process.env.REUSE_HEDGE ? (process.env.REUSE_HEDGE as `0x${string}`) : await deploy("HedgeV1", HEDGE);
    const pricing = process.env.REUSE_PRICING
      ? (process.env.REUSE_PRICING as `0x${string}`)
      : PRICING_VERSION === 4
        ? await deploy("PricingV4", PRICING, [book, account.address])
      : PRICING_VERSION >= 2
        ? await deploy(PRICING_VERSION === 3 ? "PricingV3" : "PricingV2", PRICING, [book, MARKUP, account.address])
        : await deploy("PricingV1", PRICING, [book, MARKUP]);
    Object.assign(out, { chainId: CHAIN, deployedAt: new Date().toISOString(), deployer: account.address, safe: SAFE, ops, book, hedge, pricing, pricingVersion: PRICING_VERSION, ...(PRICING_VERSION === 4 ? {} : { markup: Number(MARKUP) / 1e18 }) });
    save();
  } finally {
    await ex.evmUserModify({ usingBigBlocks: false });
  }
  const book = out.book as `0x${string}`;
  await write(book, BOOK.abi, "setModule", [out.pricing, 1, true, CAP]);
  await write(book, BOOK.abi, "setModule", [out.hedge, 2, true, CAP]);
  if (!same(await read<string>(book, BOOK.abi, "guardian"), SAFE)) throw new Error("guardian is not the Safe");
  console.log(`deployed; now list the markets (onchain-markets.ts LIST=1 BOOK=${book}), then STEP=handover`);
}

if (step === "handover") {
  const book = out.book as `0x${string}` | undefined;
  if (!book) throw new Error(`no book in ${OUT}: STEP=deploy first`);
  if (!same(await read<string>(book, BOOK.abi, "owner"), account.address)) throw new Error("the deployer no longer owns the book");
  // market(0) reverts while none is listed. After the hand-over the Safe lists uncovered markets at
  // once (BookOwner.listMarket); a market the pool covers waits out the timelock: list those now.
  const listed = await read(book, BOOK.abi, "market", [0n]).then(() => true, () => false);
  if (!listed) throw new Error("no market is listed: list them first (the covered ones especially)");

  // A timelock the Safe alone runs (no admin, anyone executes), and a BookOwner that owns the book:
  // what can add risk goes through the timelock, what lowers it the Safe does at once.
  const tl = (out.timelock as `0x${string}` | undefined) ?? (await deploy("YutoriTimelock", TL, [delaySeconds, [SAFE], [ZERO], ZERO]));
  out.timelock = tl;
  save();
  const bo = (out.bookOwner as `0x${string}` | undefined) ?? (await deploy("BookOwner", BO, [tl, SAFE, book]));
  out.bookOwner = bo;
  save();
  if (!same(await read<string>(book, BOOK.abi, "pendingOwner"), bo)) await write(book, BOOK.abi, "transferOwnership", [bo]);
  await write(bo, BO.abi, "accept");

  // Read everything back: a hand-over that left the deployer any power is not finished.
  const role = (name: string) => read<Hex>(tl, TL.abi, name);
  const [PROPOSER, CANCELLER, EXECUTOR, ADMIN] = await Promise.all([role("PROPOSER_ROLE"), role("CANCELLER_ROLE"), role("EXECUTOR_ROLE"), role("DEFAULT_ADMIN_ROLE")]);
  const has = (r: Hex, who: string) => read<boolean>(tl, TL.abi, "hasRole", [r, who]);
  const problems: string[] = [];
  if (!same(await read<string>(book, BOOK.abi, "owner"), bo)) problems.push("the book's owner is not the BookOwner");
  if (!same(await read<string>(book, BOOK.abi, "pendingOwner"), ZERO)) problems.push("an ownership transfer is still pending");
  if (!same(await read<string>(book, BOOK.abi, "guardian"), SAFE)) problems.push("the book's guardian is not the Safe");
  if (!same(await read<string>(bo, BO.abi, "timelock"), tl) || !same(await read<string>(bo, BO.abi, "guardian"), SAFE) || !same(await read<string>(bo, BO.abi, "book"), book)) problems.push("BookOwner wired wrong");
  if ((await read<bigint>(tl, TL.abi, "getMinDelay")) !== delaySeconds) problems.push("the delay is wrong");
  for (const r of [PROPOSER, CANCELLER, ADMIN]) if (await has(r, account.address)) problems.push(`the deployer holds role ${r}`);
  if (!(await has(PROPOSER, SAFE)) || !(await has(CANCELLER, SAFE))) problems.push("the Safe cannot propose or cancel");
  if (!(await has(EXECUTOR, ZERO))) problems.push("execution is not open to anyone");
  if (problems.length) throw new Error(`hand-over not clean: ${problems.join("; ")}`);
  Object.assign(out, { owner: bo, timelockSeconds: Number(delaySeconds), handedOverAt: new Date().toISOString() });
  save();
  console.log(`the book is owned by BookOwner ${bo} behind the timelock ${tl} (${Number(delaySeconds) / 86_400} days); the Safe lowers risk at once and pauses; the deployer holds nothing`);
}
