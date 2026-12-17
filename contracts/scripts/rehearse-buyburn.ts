// Rehearses automatic buy & burn on local copies of the live chains. Nothing is sent anywhere.
//
//   npx hardhat run scripts/rehearse-buyburn.ts
//
// Elysium copy: YutoriBuyBurn against the real PoolManager and the real YTR/HYPE pool (its
//   launchpad hook included): buys with test HYPE and burns. Checks the pool id, the tokens
//   burned against the pool's price, the supply drop, and that the contract keeps nothing.
// HyperEVM copy: YutoriBuybackModule on the real treasury Safe, enabled by acting as the Safe
//   (only a copy can do that), and one pull: checks that the Safe sent the spot transfer to
//   HyperCore's CoreWriter. HyperCore itself does not run on a copy.

import { network } from "hardhat";
import { encodeAbiParameters, keccak256, parseAbi, parseAbiItem, parseEther, toHex, type Address, type Hex } from "viem";

const POOL_MANAGER = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1" as Address;
const TOKEN = "0x5eBd8EfB0ff0387702365Ec0BACcDA20621F54eb" as Address;
const POOL_ID = "0xee608adaff92fff7334dcdabbcfbd0218f617b6a84046f7f48ca6ce2fce385d5" as Hex;
const HOOKS = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" as Address;
const TREASURY = "0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f" as Address;
const WRITER = "0x3333333333333333333333333333333333333333" as Address;

const ok = (cond: boolean, what: string) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${what}`);
  if (!cond) process.exitCode = 1;
};

// ── Elysium ──────────────────────────────────────────────────────────────────
{
  const { viem } = await network.create("elysiumFork");
  const pub = await viem.getPublicClient();
  const [me] = await viem.getWalletClients();
  const burn = await viem.deployContract("YutoriBuyBurn", [POOL_MANAGER, TOKEN, 8388608, 200, HOOKS]);
  ok((await burn.read.poolId()).toLowerCase() === POOL_ID, "the pool key is the live YTR/HYPE pool's");

  const erc = parseAbi(["function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
  const pm = parseAbi(["function extsload(bytes32) view returns (bytes32)"]);
  const slot = toHex(BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [POOL_ID, 6n]))), { size: 32 });
  const sqrt = Number(BigInt(await pub.readContract({ address: POOL_MANAGER, abi: pm, functionName: "extsload", args: [slot] })) & ((1n << 160n) - 1n)) / 2 ** 96;
  const perHype = sqrt * sqrt;
  console.log(`     pool price: ${perHype.toFixed(0)} YTR per HYPE`);

  for (const hype of ["0.01", "0.2"]) {
    const supply0 = await pub.readContract({ address: TOKEN, abi: erc, functionName: "totalSupply" });
    const bal0 = await pub.getBalance({ address: me.account.address });
    const hash = await burn.write.buyAndBurn([1n, 1_000_000n, POOL_ID], { value: parseEther(hype) });
    const r = await pub.waitForTransactionReceipt({ hash });
    ok(r.status === "success", `buy & burn with ${hype} HYPE went through (gas ${r.gasUsed})`);
    const burned = supply0 - (await pub.readContract({ address: TOKEN, abi: erc, functionName: "totalSupply" }));
    const ideal = perHype * Number(hype);
    const got = Number(burned) / 1e18;
    console.log(`     burned ${got.toFixed(2)} YTR; at the pool price, before fees, ${ideal.toFixed(2)}: ${((1 - got / ideal) * 100).toFixed(2)}% to fees and price impact`);
    ok(burned > 0n && got > ideal * 0.8, "the supply fell by the tokens bought (within 20% of the pool price)");
    const spent = bal0 - (await pub.getBalance({ address: me.account.address })) - r.gasUsed * r.effectiveGasPrice;
    ok(spent === parseEther(hype), "all the HYPE went to the pool");
  }
  ok((await pub.readContract({ address: TOKEN, abi: erc, functionName: "balanceOf", args: [burn.address] })) === 0n, "the contract holds no tokens");
  ok((await pub.getBalance({ address: burn.address })) === 0n, "the contract holds no HYPE");
  ok((await burn.read.rounds()) === 2n, "two rounds on record");
}

// ── HyperEVM ─────────────────────────────────────────────────────────────────
{
  const { viem, networkHelpers } = await network.create("hyperEvmFork");
  const pub = await viem.getPublicClient();
  const [, keeper, buyer] = await viem.getWalletClients();
  const mod = await viem.deployContract("YutoriBuybackModule", [TREASURY, keeper.account.address, buyer.account.address, 100_000_000n]);
  const safeAbi = parseAbi(["function enableModule(address)", "function isModuleEnabled(address) view returns (bool)", "function getThreshold() view returns (uint256)"]);
  // On the copy only: act as the Safe to enable the module (on the live chain, its owners sign this).
  await networkHelpers.impersonateAccount(TREASURY);
  await networkHelpers.setBalance(TREASURY, parseEther("1"));
  const asSafe = await viem.getWalletClient(TREASURY);
  await pub.waitForTransactionReceipt({ hash: await asSafe.writeContract({ address: TREASURY, abi: safeAbi, functionName: "enableModule", args: [mod.address], chain: null }) });
  ok(await pub.readContract({ address: TREASURY, abi: safeAbi, functionName: "isModuleEnabled", args: [mod.address] }), "the module is on in the real Safe (1.4.1)");

  const asKeeper = await viem.getContractAt("YutoriBuybackModule", mod.address, { client: { wallet: keeper } });
  const hash = await asKeeper.write.pull([25_000_000n, POOL_ID]);
  const r = await pub.waitForTransactionReceipt({ hash });
  ok(r.status === "success", `pull of 25 USDC went through (gas ${r.gasUsed})`);
  const raw = await pub.getLogs({ address: WRITER, event: parseAbiItem("event RawAction(address indexed user, bytes data)"), fromBlock: r.blockNumber, toBlock: r.blockNumber });
  ok(raw.length === 1 && raw[0]!.args.user!.toLowerCase() === TREASURY.toLowerCase(), "CoreWriter got one action, from the treasury Safe");
  ok(!!raw[0]?.args.data?.startsWith("0x0100000d"), "the action is a spot transfer (sendAsset)");
  const success = parseAbiItem("event ExecutionFromModuleSuccess(address indexed module)");
  ok((await pub.getLogs({ address: TREASURY, event: success, fromBlock: r.blockNumber, toBlock: r.blockNumber })).length === 1, "the Safe logged the module's call as a success");
  const asStranger = await viem.getContractAt("YutoriBuybackModule", mod.address, { client: { wallet: buyer } });
  await asStranger.write.pull([1n, POOL_ID]).then(
    () => ok(false, "a stranger is refused"),
    () => ok(true, "a stranger is refused"),
  );
}
