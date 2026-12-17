/**
 * Rehearses the terminal's HyperEVM deposits on a HyperEVM fork, with the live contracts:
 *   USDC  approve, then Circle's CoreDepositWallet deposit(amount, 0)
 *   HYPE  a plain transfer to the HYPE system address
 * What reaches Hyperliquid itself happens off the EVM and cannot be seen on a fork: this checks that
 * each call goes through, from an ordinary wallet, and moves the money where it should.
 *
 *   HYPEREVM_RPC=https://rpc.hypurrscan.io node node_modules/hardhat/dist/src/cli.js run scripts/rehearse-hl-deposit.ts
 */

import { network } from "hardhat";
import { parseAbi, parseEther, parseUnits, type Address } from "viem";

const USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f" as Address;
const CORE_DEPOSIT = "0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24" as Address;
const HYPE_SYSTEM = "0x2222222222222222222222222222222222222222" as Address;

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
]);
const DEPOSIT = parseAbi(["function deposit(uint256 amount, uint32 destinationDex)", "function token() view returns (address)", "function paused() view returns (bool)"]);

const ok = (cond: boolean, what: string) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${what}`);
  if (!cond) process.exitCode = 1;
};

const { viem, networkHelpers } = await network.create("hyperEvmFork");
const pub = await viem.getPublicClient();
const [me] = await viem.getWalletClients();
// Reads on the fork block itself are refused by the simulator: one new block first.
await networkHelpers.mine();

ok((await pub.readContract({ address: CORE_DEPOSIT, abi: DEPOSIT, functionName: "token" })).toLowerCase() === USDC.toLowerCase(), "the deposit wallet takes native USDC");
ok(!(await pub.readContract({ address: CORE_DEPOSIT, abi: DEPOSIT, functionName: "paused" })), "the deposit wallet is not paused");

// Some USDC for an ordinary wallet, from the deposit wallet's own balance.
await networkHelpers.impersonateAccount(CORE_DEPOSIT);
await networkHelpers.setBalance(CORE_DEPOSIT, parseEther("1"));
const whale = await viem.getWalletClient(CORE_DEPOSIT);
await whale.writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [me.account.address, parseUnits("25", 6)], chain: null });
ok((await pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [me.account.address] })) === parseUnits("25", 6), "the wallet holds 25 USDC");

// USDC: approve, then deposit to dex 0 (Hyperliquid's main perps).
const amt = parseUnits("12.5", 6);
const inBefore = await pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [CORE_DEPOSIT] });
await pub.waitForTransactionReceipt({ hash: await me.writeContract({ address: USDC, abi: ERC20, functionName: "approve", args: [CORE_DEPOSIT, amt] }) });
const dep = await pub.waitForTransactionReceipt({ hash: await me.writeContract({ address: CORE_DEPOSIT, abi: DEPOSIT, functionName: "deposit", args: [amt, 0] }) });
ok(dep.status === "success", `deposit(12.5 USDC, 0) goes through (gas ${dep.gasUsed})`);
const inAfter = await pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [CORE_DEPOSIT] });
const mine = await pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [me.account.address] });
ok(mine === parseUnits("12.5", 6), "12.5 USDC left the wallet");
console.log(`     the deposit wallet's USDC moved by ${Number(inAfter - inBefore) / 1e6} (it may pass it on at once)`);
console.log(`     logs: ${dep.logs.length}, from ${[...new Set(dep.logs.map((l) => l.address.toLowerCase()))].join(", ")}`);

// Without an approval: refused, nothing moves.
const refused = await me.writeContract({ address: CORE_DEPOSIT, abi: DEPOSIT, functionName: "deposit", args: [amt, 0] }).then(
  () => false,
  () => true,
);
ok(refused, "a deposit with no approval left is refused");

// HYPE: a plain transfer to the system address.
const hypeBefore = await pub.getBalance({ address: me.account.address });
const h = await pub.waitForTransactionReceipt({ hash: await me.sendTransaction({ to: HYPE_SYSTEM, value: parseEther("0.5") }) });
ok(h.status === "success", `0.5 HYPE to 0x2222…2222 goes through (gas ${h.gasUsed}, logs ${h.logs.length})`);
ok(hypeBefore - (await pub.getBalance({ address: me.account.address })) >= parseEther("0.5"), "0.5 HYPE left the wallet");

// ── Edge cases ───────────────────────────────────────────────────────────────
const bal = () => pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [me.account.address] });
const tryDeposit = (amount: bigint) =>
  me.writeContract({ address: CORE_DEPOSIT, abi: DEPOSIT, functionName: "deposit", args: [amount, 0] }).then(
    async (h) => (await pub.waitForTransactionReceipt({ hash: h })).status === "success",
    () => false,
  );

// An allowance larger than one deposit: the next deposit needs no new approval (the panel skips it).
await pub.waitForTransactionReceipt({ hash: await me.writeContract({ address: USDC, abi: ERC20, functionName: "approve", args: [CORE_DEPOSIT, parseUnits("12.5", 6)] }) });
ok(await tryDeposit(parseUnits("5", 6)), "5 USDC (the panel's minimum) goes through");
ok(await tryDeposit(parseUnits("5", 6)), "a second deposit rides on the allowance left, no new approval");
ok((await bal()) === parseUnits("2.5", 6), "2.5 USDC left in the wallet");
ok(!(await tryDeposit(parseUnits("2.5", 6) + 1n)), "more than the allowance left is refused");
await pub.waitForTransactionReceipt({ hash: await me.writeContract({ address: USDC, abi: ERC20, functionName: "approve", args: [CORE_DEPOSIT, parseUnits("100", 6)] }) });
ok(!(await tryDeposit(parseUnits("2.5", 6) + 1n)), "more than the wallet holds is refused, whatever the allowance");
ok((await bal()) === parseUnits("2.5", 6), "a refused deposit moves nothing");
const zero = await tryDeposit(0n);
console.log(`     a deposit of 0: ${zero ? "goes through (harmless: nothing moves)" : "refused"}`);
const one = await tryDeposit(parseUnits("1", 6));
console.log(`     a deposit of 1 USDC: ${one ? "goes through (the deposit wallet has no minimum of its own)" : "refused (a minimum above 1)"}`);
