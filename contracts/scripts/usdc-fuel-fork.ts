// YutoriUsdcFuel against the real pools and the live fuel tank on an Elysium fork: a trader gets
// USDC, deposits it, signs one fuel grant that also asks for a conversion, and anyone sends it.
//   npx hardhat run scripts/usdc-fuel-fork.ts
import { network } from "hardhat";
import { formatEther, formatUnits, keccak256, parseAbi, parseEther, toHex, zeroAddress } from "viem";

const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
const FUEL = "0xbdfb54090704abe7c7649fbca3bd99e4dea22d12";
const YTR = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb";
const USDC_POOL = { currency0: zeroAddress, currency1: USDC, fee: 3000, tickSpacing: 60, hooks: zeroAddress } as const;
const YTR_POOL = { currency0: zeroAddress, currency1: YTR, fee: 8388608, tickSpacing: 200, hooks: "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec" } as const;

const conn = await network.create("elysiumFork");
const { viem, networkHelpers } = conn;
await networkHelpers.mine();
const pub = await viem.getPublicClient();
const [, trader, relayer] = await viem.getWalletClients();
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const fuelAbi = parseAbi([
  "struct Authorization { address user; uint256 premium; uint256 reserve; uint256 burn; uint64 deadline; bytes32 salt; }",
  "function fuelOf(address) view returns (uint256)",
  "function allowanceOf(address) view returns (uint256 premium, uint256 reserve, uint256 burn)",
  "function authorize(Authorization a, bytes signature)",
]);
const AUTH_TYPES = {
  Authorization: [
    { name: "user", type: "address" },
    { name: "premium", type: "uint256" },
    { name: "reserve", type: "uint256" },
    { name: "burn", type: "uint256" },
    { name: "deadline", type: "uint64" },
    { name: "salt", type: "bytes32" },
  ],
} as const;
const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);

// USDC for the trader: sell 30 HYPE through ElySwap.
const swap = await viem.deployContract("ElySwap", [PM, USDC, 3000, 60, zeroAddress]);
await swap.write.hypeToUsdc([0n, deadline], { account: trader.account, value: parseEther("30") });
const usdcBal = await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [trader.account.address] });
console.log(`trader has ${formatUnits(usdcBal, 6)} USDC`);

const uf = await viem.deployContract("YutoriUsdcFuel", [PM, FUEL, USDC, USDC_POOL, YTR_POOL]);
await trader.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [uf.address, usdcBal] });
await uf.write.deposit([usdcBal], { account: trader.account });

let i = 0;
for (const dollars of [1, 5, 50, 500]) {
  const usdcIn = BigInt(dollars * 1e6);
  const inner = keccak256(toHex(`fork-${i++}`));
  // What the site would do: simulate with no minimum, then ask for 1% less.
  const probeSalt = await uf.read.conversionSalt([usdcIn, 0n, inner]);
  const probe = { user: trader.account.address, premium: 0n, reserve: 0n, burn: 0n, deadline, salt: probeSalt };
  const sign = (m: typeof probe) =>
    trader.signTypedData({ account: trader.account, domain: { name: "yutori fuel", version: "1", verifyingContract: FUEL }, types: AUTH_TYPES, primaryType: "Authorization", message: m });
  const sim = await pub.simulateContract({ address: uf.address, abi: uf.abi, functionName: "convert", args: [probe, await sign(probe), usdcIn, 0n, inner], account: relayer.account.address });
  const minYtr = (sim.result * 99n) / 100n;
  const salt = await uf.read.conversionSalt([usdcIn, minYtr, inner]);
  const auth = { ...probe, reserve: minYtr / 2n, salt };
  const signature = await sign(auth);
  const f0 = await pub.readContract({ address: FUEL, abi: fuelAbi, functionName: "fuelOf", args: [trader.account.address] });
  const hash = await uf.write.convert([auth, signature, usdcIn, minYtr, inner], { account: relayer.account });
  const r = await pub.waitForTransactionReceipt({ hash });
  const got = (await pub.readContract({ address: FUEL, abi: fuelAbi, functionName: "fuelOf", args: [trader.account.address] })) - f0;
  await relayer.writeContract({ address: FUEL, abi: fuelAbi, functionName: "authorize", args: [auth, signature] });
  const [, reserve] = await pub.readContract({ address: FUEL, abi: fuelAbi, functionName: "allowanceOf", args: [trader.account.address] });
  console.log(
    `$${dollars} -> ${Number(formatEther(got)).toFixed(0)} YTR fuel  ($${(dollars / Number(formatEther(got))).toFixed(7)}/YTR, quoted ${Number(formatEther(sim.result)).toFixed(0)})  gas ${r.gasUsed}  tank reserve allowance now ${Number(formatEther(reserve)).toFixed(0)}`,
  );
}
console.log(`contract holds ${formatEther(await pub.getBalance({ address: uf.address }))} HYPE, ${formatEther(await pub.readContract({ address: YTR, abi: erc, functionName: "balanceOf", args: [uf.address] }))} YTR, ${formatUnits(await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [uf.address] }), 6)} USDC; trader's USDC here ${formatUnits(await uf.read.usdcOf([trader.account.address]), 6)}`);
