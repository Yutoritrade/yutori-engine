// Deploys the shapes book (YutoriShapeBook: spreads, straddles, strangles) beside a live core, and
// hands it to the core's timelock, in three steps:
//
//   1. STEP=deploy   BookOps, ShapeOps, YutoriShapeBook (owner: the deployer for now, guardian: the
//                    Safe) and HedgeShapesV1; the core's pricing module is enabled on it (it prices
//                    every shape's legs). Big blocks are switched on for the deploy and off again.
//                    Then the core book's markets are copied, id by id, exactly as they are: the
//                    pricing module reads a market from the core book by its id, so the two books
//                    must list the same markets under the same ids, forever.
//   2. STEP=handover A BookOwner becomes the shapes book's owner, behind the core's timelock (the
//                    same Safe proposes and cancels, the same delay); a new timelock only when the
//                    core has none (a testnet rehearsal). The deployer is left with nothing; every
//                    role, the wiring and the markets are read back.
//   3. STEP=check    Reads only: the markets still match the core's, the modules and the owner are as
//                    left. Run it after every market the Safe lists on the core book: the same market
//                    goes on the shapes book under the same id before anyone trades it there.
//
//   NETWORK=testnet|mainnet|local CORE=contracts/deployments/core-999.json DEPLOYER_KEY_FILE=… SAFE=0x… STEP=deploy|handover|check [RPC=…] npx tsx scripts/deploy-shapes.ts
//
// Writes contracts/deployments/shapes-<chainId>.json (OUT to name another). The key is read from a
// file and never printed. NETWORK=local: a hardhat node (contracts/scripts/local-book.ts), no big blocks.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as hl from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : process.env.NETWORK === "local" ? "local" : "testnet";
const CHAIN = net === "mainnet" ? 999 : net === "local" ? 31337 : 998;
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : net === "local" ? "http://127.0.0.1:8545" : "https://rpc.hyperliquid-testnet.xyz/evm");
const step = process.env.STEP;
const SAFE = process.env.SAFE as `0x${string}` | undefined;
const CAP = BigInt(process.env.MODULE_CAP_USD ?? 1_000) * 10n ** 6n; // the most all running options together may hold in a module
const OUT = process.env.OUT ?? `contracts/deployments/shapes-${CHAIN}.json`;
const ZERO = "0x0000000000000000000000000000000000000000";

if (step !== "deploy" && step !== "handover" && step !== "check") throw new Error("STEP=deploy, handover or check");
if (!process.env.CORE || !existsSync(process.env.CORE)) throw new Error("CORE: the live core's deployments file (contracts/deployments/core-<chain>.json)");
const core = JSON.parse(readFileSync(process.env.CORE, "utf8")) as { chainId: number; book: `0x${string}`; pricing: `0x${string}`; timelock?: `0x${string}`; safe?: string };
if (core.chainId !== CHAIN) throw new Error(`CORE is for chain ${core.chainId}, not ${CHAIN}`);
if (!SAFE || !/^0x[0-9a-fA-F]{40}$/.test(SAFE)) throw new Error("SAFE (the HyperEVM Safe) is required");
if (core.safe && core.safe.toLowerCase() !== SAFE.toLowerCase()) throw new Error("SAFE is not the core's Safe");

const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const art = (file: string, name: string) => JSON.parse(readFileSync(`contracts/artifacts/contracts/${file}/${name}.json`, "utf8")) as { abi: Abi; bytecode: Hex };
const OPS = art("onchain/BookOps.sol", "BookOps");
const SHAPE_OPS = art("onchain/ShapeOps.sol", "ShapeOps");
const BOOK = art("onchain/YutoriShapeBook.sol", "YutoriShapeBook");
const CORE_BOOK = art("onchain/YutoriBook.sol", "YutoriBook");
const HEDGE = art("onchain/HedgeShapesV1.sol", "HedgeShapesV1");
const PRICING = art("onchain/PricingV3.sol", "PricingV3");
const TL = art("YutoriTimelock.sol", "YutoriTimelock");
const BO = art("onchain/BookOwner.sol", "BookOwner");
const out: Record<string, unknown> = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {};
const save = () => writeFileSync(OUT, JSON.stringify(out, null, 2));

const read = <T>(address: `0x${string}`, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
  pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;

type Market = { orderAsset: number; readId: number; dex: number; szDecimals: number; maxLeverage: number; maxSizeX: number; coverable: boolean; live: boolean };
/** A book's markets, id by id (market(n) reverts past the last). */
async function markets(book: `0x${string}`, abi: Abi): Promise<Market[]> {
  const all: Market[] = [];
  for (let n = 0; n < 1024; n++) {
    const m = await read<Market>(book, abi, "market", [BigInt(n)]).catch(() => null);
    if (!m) break;
    all.push(m);
  }
  return all;
}
const fixedSame = (a: Market, b: Market) =>
  a.orderAsset === b.orderAsset && a.readId === b.readId && a.dex === b.dex && a.szDecimals === b.szDecimals && a.maxLeverage === b.maxLeverage && a.maxSizeX === b.maxSizeX && a.coverable === b.coverable;

/** What differs between the core's markets and the shapes book's: empty when they match id by id. */
async function marketProblems(book: `0x${string}`): Promise<string[]> {
  const [want, got] = await Promise.all([markets(core.book, CORE_BOOK.abi), markets(book, BOOK.abi)]);
  const problems: string[] = [];
  if (got.length > want.length) problems.push(`the shapes book lists ${got.length} markets, the core ${want.length}`);
  for (const [i, m] of want.entries()) {
    const g = got[i];
    if (!g) problems.push(`market ${i} (read ${m.readId}) is not on the shapes book`);
    else if (!fixedSame(m, g)) problems.push(`market ${i}: read ${g.readId} on the shapes book, ${m.readId} on the core (or other terms differ)`);
    else if (m.live !== g.live) problems.push(`market ${i} (read ${m.readId}) is ${g.live ? "live" : "off"} on the shapes book, ${m.live ? "live" : "off"} on the core`);
  }
  return problems;
}

// The core's pricing module must read the core book: that is what makes copying its markets enough.
if (!same(await read<string>(core.pricing, PRICING.abi, "book"), core.book)) throw new Error("the core's pricing module does not read the core book");

if (step === "check") {
  const book = out.book as `0x${string}` | undefined;
  if (!book) throw new Error(`no shapes book in ${OUT}`);
  const problems = await marketProblems(book);
  const [pk, , , ] = await read<readonly [number, boolean, bigint, bigint]>(book, BOOK.abi, "modules", [core.pricing]);
  const [hk, , , ] = await read<readonly [number, boolean, bigint, bigint]>(book, BOOK.abi, "modules", [out.hedge as `0x${string}`]);
  if (pk !== 1) problems.push("the core's pricing module is not a pricing module on the shapes book");
  if (hk !== 2) problems.push("the shape hedge is not a hedge module on the shapes book");
  if (out.bookOwner && !same(await read<string>(book, BOOK.abi, "owner"), out.bookOwner as string)) problems.push("the shapes book's owner is not its BookOwner");
  if (!same(await read<string>(book, BOOK.abi, "guardian"), SAFE)) problems.push("the shapes book's guardian is not the Safe");
  if (problems.length) {
    console.log(`NOT IN STEP:\n- ${problems.join("\n- ")}`);
    // What the Safe sends to bring the shapes book back in step, market by market.
    const [want, got] = await Promise.all([markets(core.book, CORE_BOOK.abi), markets(book, BOOK.abi)]);
    const bo = out.bookOwner as `0x${string}` | undefined;
    for (let i = got.length; i < want.length && bo; i++) {
      const m = want[i]!;
      if (!m.coverable && m.live) {
        console.log(`\nmarket ${i}: the Safe calls BookOwner ${bo} at once:\n  ${encodeFunctionData({ abi: BO.abi, functionName: "listMarket", args: [BigInt(i), m] })}`);
      } else {
        // A covered market (or one listed off) goes through the timelock, as on the core.
        const inner = encodeFunctionData({ abi: BOOK.abi, functionName: "setMarket", args: [BigInt(i), m] });
        console.log(`\nmarket ${i}: the Safe schedules on the timelock ${out.timelock}, target BookOwner ${bo}, value 0:\n  ${encodeFunctionData({ abi: BO.abi, functionName: "execute", args: [book, 0n, inner] })}`);
      }
    }
    process.exit(1);
  }
  console.log(`the shapes book ${book} lists the core's ${(await markets(core.book, CORE_BOOK.abi)).length} markets under the same ids; modules and owner as left`);
  process.exit(0);
}

// The key from a file (DEPLOYER_KEY_FILE) or the environment (DEPLOYER_PRIVATE_KEY); never printed.
const rawKey = (process.env.DEPLOYER_PRIVATE_KEY ?? readFileSync(process.env.DEPLOYER_KEY_FILE!, "utf8")).trim();
const account = privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex);
const wallet = createWalletClient({ chain, transport: http(RPC), account });

async function mined(hash: Hex, what: string) {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`${what} reverted (${hash})`);
  return r;
}
async function deploy(name: string, a: { abi: Abi; bytecode: Hex }, args: readonly unknown[] = [], bytecode = a.bytecode) {
  const r = await mined(await wallet.deployContract({ abi: a.abi, bytecode, args }), name);
  console.log(`${name} ${r.contractAddress} (gas ${r.gasUsed})`);
  return r.contractAddress!;
}
// A fixed, roomy gas limit: listing a market reads Hyperliquid's precompiles, which cost more when the
// transaction runs than the estimate saw (onchain-markets.ts).
const write = async (address: `0x${string}`, abi: Abi, functionName: string, args: readonly unknown[] = [], gas?: bigint) =>
  mined(await wallet.writeContract({ address, abi, functionName, args, gas } as never), functionName);

// The Safe holds the pause now and the owner's powers after the hand-over: it must be a working Safe.
const SAFE_ABI = [
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
] as const satisfies Abi;
const safeCode = await pub.getCode({ address: SAFE });
if (net === "mainnet" || (safeCode && safeCode !== "0x")) {
  if (!safeCode || safeCode === "0x") throw new Error("SAFE has no code on HyperEVM: deploy the Safe there first");
  const threshold = await read<bigint>(SAFE, SAFE_ABI, "getThreshold");
  const owners = await read<readonly string[]>(SAFE, SAFE_ABI, "getOwners");
  if (net === "mainnet" && (threshold < 2n || owners.length < threshold)) throw new Error(`the Safe needs at least 2 signers (threshold ${threshold}, owners ${owners.length})`);
} else {
  console.log(`${net}: SAFE has no code, used as a plain address`);
}

const link = (bytecode: Hex, libs: Record<string, `0x${string}`>) => {
  // Hardhat's placeholders: __$<34 hex of keccak("<source>:<name>")>$__; each library's offsets are in the artifact.
  const refs = (JSON.parse(readFileSync("contracts/artifacts/contracts/onchain/YutoriShapeBook.sol/YutoriShapeBook.json", "utf8")) as { linkReferences: Record<string, Record<string, { start: number; length: number }[]>> }).linkReferences;
  let hex = bytecode.slice(2);
  for (const file of Object.values(refs))
    for (const [name, spots] of Object.entries(file)) {
      const addr = libs[name];
      if (!addr) throw new Error(`no address for library ${name}`);
      for (const s of spots) hex = hex.slice(0, s.start * 2) + addr.slice(2).toLowerCase() + hex.slice((s.start + s.length) * 2);
    }
  if (hex.includes("__$")) throw new Error("YutoriShapeBook left unlinked");
  return `0x${hex}` as Hex;
};

if (step === "deploy") {
  // RESUME=1 goes on with a deploy that stopped after the book was made (a dropped transaction): its
  // modules and the markets not listed yet.
  const resume = process.env.RESUME === "1";
  if (out.book && !resume) throw new Error(`${OUT} already has a shapes book: move it aside to deploy another (or RESUME=1 to finish its set-up)`);
  if (resume && !out.book) throw new Error(`RESUME=1: no shapes book in ${OUT}`);
  // HyperEVM's small blocks hold 2M gas: the ~24 KB book needs a big one.
  const ex = net === "local" || resume ? null : new hl.ExchangeClient({ transport: new hl.HttpTransport({ isTestnet: net === "testnet" }), wallet: account });
  await ex?.evmUserModify({ usingBigBlocks: true });
  if (!resume) try {
    const ops = await deploy("BookOps", OPS);
    const shapeOps = await deploy("ShapeOps", SHAPE_OPS);
    const book = await deploy("YutoriShapeBook", BOOK, [account.address, SAFE], link(BOOK.bytecode, { BookOps: ops, ShapeOps: shapeOps }));
    const hedge = await deploy("HedgeShapesV1", HEDGE);
    Object.assign(out, { chainId: CHAIN, deployedAt: new Date().toISOString(), deployer: account.address, safe: SAFE, core: core.book, ops, shapeOps, book, hedge, pricing: core.pricing });
    save();
  } finally {
    await ex?.evmUserModify({ usingBigBlocks: false });
  }
  const book = out.book as `0x${string}`;
  const kind = async (m: `0x${string}`) => (await read<readonly [number, boolean, bigint, bigint]>(book, BOOK.abi, "modules", [m]))[0];
  if ((await kind(core.pricing)) !== 1) await write(book, BOOK.abi, "setModule", [core.pricing, 1, true, CAP]);
  if ((await kind(out.hedge as `0x${string}`)) !== 2) await write(book, BOOK.abi, "setModule", [out.hedge, 2, true, CAP]);
  if (!same(await read<string>(book, BOOK.abi, "guardian"), SAFE)) throw new Error("guardian is not the Safe");

  // The core's markets, id by id, exactly as they are (an off market goes on off).
  const want = await markets(core.book, CORE_BOOK.abi);
  const have = await markets(book, BOOK.abi);
  for (let i = have.length; i < want.length; i++) {
    await write(book, BOOK.abi, "setMarket", [BigInt(i), want[i]], 1_000_000n);
    console.log(`listed market ${i} (read ${want[i]!.readId}${want[i]!.live ? "" : ", off"})`);
  }
  const problems = await marketProblems(book);
  if (problems.length) throw new Error(`markets do not match the core's: ${problems.join("; ")}`);
  out.markets = want.length;
  save();
  console.log(`deployed with the core's ${want.length} markets; next STEP=handover`);
}

if (step === "handover") {
  const book = out.book as `0x${string}` | undefined;
  if (!book) throw new Error(`no shapes book in ${OUT}: STEP=deploy first`);
  if (!same(await read<string>(book, BOOK.abi, "owner"), account.address)) throw new Error("the deployer no longer owns the shapes book");
  const before = await marketProblems(book);
  if (before.length) throw new Error(`markets do not match the core's: ${before.join("; ")}`);

  // The core's timelock: the Safe proposes and cancels, anyone executes after the delay, nobody is admin.
  let tl = (out.timelock ?? core.timelock) as `0x${string}` | undefined;
  if (!tl) {
    if (net === "mainnet") throw new Error("the core has no timelock: hand the core over first");
    const seconds = BigInt(process.env.TIMELOCK_SECONDS ?? 8 * 86_400);
    tl = await deploy("YutoriTimelock", TL, [seconds, [SAFE], [ZERO], ZERO]);
  }
  out.timelock = tl;
  save();
  const bo = (out.bookOwner as `0x${string}` | undefined) ?? (await deploy("BookOwner", BO, [tl, SAFE, book]));
  out.bookOwner = bo;
  save();
  if (!same(await read<string>(book, BOOK.abi, "pendingOwner"), bo)) await write(book, BOOK.abi, "transferOwnership", [bo]);
  await write(bo, BO.abi, "accept");

  // Read everything back: a hand-over that left the deployer any power is not finished.
  const role = (name: string) => read<Hex>(tl!, TL.abi, name);
  const [PROPOSER, CANCELLER, EXECUTOR, ADMIN] = await Promise.all([role("PROPOSER_ROLE"), role("CANCELLER_ROLE"), role("EXECUTOR_ROLE"), role("DEFAULT_ADMIN_ROLE")]);
  const has = (r: Hex, who: string) => read<boolean>(tl!, TL.abi, "hasRole", [r, who]);
  const delay = await read<bigint>(tl, TL.abi, "getMinDelay");
  const problems: string[] = [];
  if (!same(await read<string>(book, BOOK.abi, "owner"), bo)) problems.push("the shapes book's owner is not the BookOwner");
  if (!same(await read<string>(book, BOOK.abi, "pendingOwner"), ZERO)) problems.push("an ownership transfer is still pending");
  if (!same(await read<string>(book, BOOK.abi, "guardian"), SAFE)) problems.push("the shapes book's guardian is not the Safe");
  if (!same(await read<string>(bo, BO.abi, "timelock"), tl) || !same(await read<string>(bo, BO.abi, "guardian"), SAFE) || !same(await read<string>(bo, BO.abi, "book"), book)) problems.push("BookOwner wired wrong");
  if (net === "mainnet" && delay < 8n * 86_400n) problems.push(`the delay is ${delay} s, under 8 days`);
  for (const r of [PROPOSER, CANCELLER, ADMIN]) if (await has(r, account.address)) problems.push(`the deployer holds role ${r}`);
  if (!(await has(PROPOSER, SAFE)) || !(await has(CANCELLER, SAFE))) problems.push("the Safe cannot propose or cancel");
  if (!(await has(EXECUTOR, ZERO))) problems.push("execution is not open to anyone");
  if (problems.length) throw new Error(`hand-over not clean: ${problems.join("; ")}`);
  Object.assign(out, { owner: bo, timelockSeconds: Number(delay), handedOverAt: new Date().toISOString() });
  save();
  console.log(`the shapes book is owned by BookOwner ${bo} behind the timelock ${tl} (${Number(delay) / 86_400} days); the deployer holds nothing`);
  console.log(`\nengine: ONCHAIN_BOOKS=<the live books>,${book}  ONCHAIN_SHAPE_BOOKS=${book}`);
  console.log(`web, once the engine runs it: NEXT_PUBLIC_ONCHAIN_SHAPE_BOOK=${book}  NEXT_PUBLIC_ONCHAIN_SHAPE_HEDGE=${out.hedge}`);
}
