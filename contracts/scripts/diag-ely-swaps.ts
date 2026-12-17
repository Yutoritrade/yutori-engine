// What a trade costs along each Elysium route, on a local copy: the pools' own fees (Slot0's lpFee),
// and real buys and sells of $10, $250 and $2,500 against the spot price. Nothing is sent anywhere.
//
//   npx hardhat run scripts/diag-ely-swaps.ts

import { network } from "hardhat";
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseEther, toHex, type Address, type Hex } from "viem";

const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1" as Address;
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" as Address;
const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address;
const KNTQ = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0" as Address;
const MONTRA = "0x063f7cc5339f92a5fd7baf3d22233044fda1f327" as Address;
const YTR = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb" as Address;
const NATIVE = "0x0000000000000000000000000000000000000000" as Address;
const DYN = 8388608;

const key = (currency0: Address, currency1: Address, fee: number, tickSpacing: number, hooks: Address) => ({ currency0, currency1, fee, tickSpacing, hooks });
const POOLS = {
  "KNTQ/WHYPE": key(WHYPE, KNTQ, DYN, 50, "0xd47020285b80bb3f4a4bcbdf4f4d2891ba24bde3"),
  "WHYPE/USDC": key(USDC, WHYPE, DYN, 10, "0xba9d1f542e82289aa658049aaa8c575340d43de3"),
  "MONTRA/WHYPE": key(MONTRA, WHYPE, DYN, 100, "0xa2fdd3e86cf9cd9d17d22a5a28a4ef1e4ff87de3"),
  "MONTRA/KNTQ": key(MONTRA, KNTQ, DYN, 200, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec"),
  "YTR/HYPE": key(NATIVE, YTR, DYN, 200, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec"),
  "HYPE/USDC 0.3%": key(NATIVE, USDC, 3000, 60, NATIVE),
};
const P = POOLS;
const ROUTES = [
  { id: 1, name: "KNTQ via WHYPE", token: KNTQ, hops: [{ key: P["KNTQ/WHYPE"], zeroForOne: false }, { key: P["WHYPE/USDC"], zeroForOne: false }] },
  { id: 2, name: "MONTRA via WHYPE", token: MONTRA, hops: [{ key: P["MONTRA/WHYPE"], zeroForOne: true }, { key: P["WHYPE/USDC"], zeroForOne: false }] },
  { id: 12, name: "MONTRA via KNTQ", token: MONTRA, hops: [{ key: P["MONTRA/KNTQ"], zeroForOne: true }, { key: P["KNTQ/WHYPE"], zeroForOne: false }, { key: P["WHYPE/USDC"], zeroForOne: false }] },
  { id: 3, name: "YTR via HYPE", token: YTR, hops: [{ key: P["YTR/HYPE"], zeroForOne: false }, { key: P["HYPE/USDC 0.3%"], zeroForOne: true }] },
];
const usd = (x: bigint) => Number(x) / 1e6;
const wad = (x: bigint) => Number(x) / 1e18;

const { viem, networkHelpers } = await network.create("elysiumFork");
const pub = await viem.getPublicClient();
const [me] = await viem.getWalletClients();
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)"]);
const pmAbi = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
await networkHelpers.mine();

for (const [name, k] of Object.entries(POOLS)) {
  const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
  const slot = toHex(BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, 6n]))), { size: 32 });
  const s0 = BigInt(await pub.readContract({ address: PM, abi: pmAbi, functionName: "extsload", args: [slot] }));
  const protocolFee = Number((s0 >> 184n) & 0xffffffn);
  const lpFee = Number((s0 >> 208n) & 0xffffffn);
  console.log(`${name.padEnd(16)} lpFee ${(lpFee / 1e4).toFixed(2)}%  protocolFee ${protocolFee}  hooks ${k.hooks.slice(0, 10)}`);
}

await networkHelpers.impersonateAccount(PM);
await networkHelpers.setBalance(PM, parseEther("10"));
const pmWallet = await viem.getWalletClient(PM);
await pmWallet.writeContract({ address: USDC, abi: erc, functionName: "transfer", args: [me.account.address, 40_000_000_000n], chain: null });

const feed = await viem.deployContract("PoolFeed", [PM, USDC, me.account.address]);
for (const r of ROUTES) await feed.write.addRoute([r.id, r.token, r.hops]);
const swapper = await viem.deployContract("RouteSwapper", [PM, feed.address]);
await me.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [swapper.address, 2n ** 255n], chain: null });

for (const r of ROUTES) {
  for (const amt of (process.env.AMTS ?? "10,250,2500").split(",").map((x) => BigInt(Math.round(Number(x) * 1e6)))) {
    const s0 = await feed.read.spot([r.id]);
    const t0 = await pub.readContract({ address: r.token, abi: erc, functionName: "balanceOf", args: [me.account.address] });
    try {
      await swapper.write.swap([r.id, true, amt]);
      const got = (await pub.readContract({ address: r.token, abi: erc, functionName: "balanceOf", args: [me.account.address] })) - t0;
      const worth = usd(amt) / wad(s0);
      const s1 = await feed.read.spot([r.id]);
      const u0 = await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [me.account.address] });
      await me.writeContract({ address: r.token, abi: erc, functionName: "approve", args: [swapper.address, got], chain: null });
      await swapper.write.swap([r.id, false, got]);
      const back = (await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [me.account.address] })) - u0;
      console.log(
        `${r.name.padEnd(17)} $${String(usd(amt)).padEnd(5)} buy ${((1 - Number(got) / 1e18 / worth) * 100).toFixed(2)}% under spot (spot +${((wad(s1) / wad(s0) - 1) * 100).toFixed(2)}%), round trip ${((1 - usd(back) / usd(amt)) * 100).toFixed(2)}%`,
      );
    } catch (e) {
      console.log(`${r.name} $${usd(amt)} FAIL ${(e as Error).message.split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
      // The raw revert: v4 wraps a hook's error as WrappedError(target, selector, reason, details).
      try {
        await pub.call({ account: me.account, to: swapper.address, data: encodeFunctionData({ abi: swapper.abi, functionName: "swap", args: [r.id, true, amt] }) });
      } catch (c) {
        const raw = ((c as { cause?: { data?: Hex; raw?: Hex } }).cause?.data ?? (c as { data?: Hex }).data ?? "") as Hex | { data?: Hex } | "";
        const hex = typeof raw === "string" ? raw : (raw.data ?? "");
        if (hex.startsWith("0x90bfb865")) {
          const [target, selector, reason, details] = decodeAbiParameters([{ type: "address" }, { type: "bytes4" }, { type: "bytes" }, { type: "bytes" }], `0x${hex.slice(10)}`);
          console.log(`     wrapped: target ${target} call ${selector} reason ${reason.slice(0, 74)} details ${details}`);
        } else console.log(`     raw: ${String(hex).slice(0, 200)} | ${(c as Error).message.split("\n").slice(0, 2).join(" ")}`);
      }
    }
  }
}
