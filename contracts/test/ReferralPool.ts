import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { elysiumReferralPool, referrals, type FeeLog } from "../../src/engine/referrals.js";
import { signVoucher } from "../../src/engine/rewards-voucher.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const E = (n: number | string) => parseEther(String(n));
const BOOK = "0x00000000000000000000000000000000000000b0" as const;

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

describe("the referral pool: a second YutoriRewards paid by the engine's referral vouchers", () => {
  it("an integrator claims what it earned, only the new part each time; its voucher is no good on the traders' pool", async () => {
    const [owner, dev, trader] = await viem.getWalletClients();
    const engine = privateKeyToAccount(generatePrivateKey()); // throwaway test key
    const pc = (await viem.getPublicClient()) as unknown as PublicClient;
    const chainId = await pc.getChainId();
    const traders = await viem.deployContract("YutoriRewards", [owner.account.address, engine.address]);
    const refPool = await viem.deployContract("YutoriRewards", [owner.account.address, engine.address]);
    await owner.sendTransaction({ to: traders.address, value: E(10) });
    await owner.sendTransaction({ to: refPool.address, value: E(10) });
    await owner.sendTransaction({ to: refPool.address, value: 0n }); // a block

    // The books: one option per trade, its fee one block later.
    const fees: { block: bigint; f: FeeLog }[] = [];
    let head = 10n;
    let t = Number(await time.latest()) * 1000;
    const trade = (owner: string, feeUsd: number) => {
      fees.push({ block: ++head, f: { id: fees.length, owner, openedAt: Math.floor(t / 1000), fee: BigInt(Math.round(feeUsd * 1e6)) } });
    };
    const r = referrals({
      file: join(mkdtempSync(join(tmpdir(), "refpool-")), "r.json"),
      books: [BOOK],
      chain: {
        latest: async () => head,
        fees: async (_b, from, to) => fees.filter((x) => x.block >= from && x.block <= to).map((x) => x.f),
      },
      pool: elysiumReferralPool("", pc),
      chainId,
      hypeUsd: async () => 20,
      sign: (pool, c, account, amount, deadline) => signVoucher(engine, pool, c, account, amount, deadline),
      operator: () => engine.address,
      now: () => t,
    });
    r.setShare(2_500); // the numbers below are at a 25% share
    await assert.rejects(r.setContract(refPool.address, dev.account.address), /owner/);
    await r.setContract(refPool.address, owner.account.address);
    r.create(dev.account.address, "devbot");
    await r.tick();
    t += 1_000;
    r.bind(trader.account.address, "devbot");
    t += 1_000;
    trade(trader.account.address.toLowerCase(), 4); // $4 fee → $1 → 0.05 HYPE at $20
    await r.tick();

    const claim = async (pool: Hex, v: { amountWei: string; deadline: string; signature: Hex }) =>
      (await viem.getContractAt("YutoriRewards", pool, { client: { wallet: dev } })).write.claim([BigInt(v.amountWei), BigInt(v.deadline), v.signature]);
    const v1 = await r.voucher(dev.account.address);
    assert.equal(v1.payWei, E("0.05").toString());
    await reverts(claim(traders.address, v1), "BadSignature"); // another pool: refused
    await pc.waitForTransactionReceipt({ hash: await claim(refPool.address, v1) });
    assert.equal(await refPool.read.claimed([dev.account.address]), E("0.05"));
    assert.equal(await traders.read.claimed([dev.account.address]), 0n);

    // more fees: the next voucher pays only the new part
    t += 6_000;
    trade(trader.account.address.toLowerCase(), 8); // $2 → 0.1 HYPE
    await r.tick();
    const v2 = await r.voucher(dev.account.address);
    assert.equal(v2.amountWei, E("0.15").toString());
    assert.equal(v2.payWei, E("0.1").toString());
    await pc.waitForTransactionReceipt({ hash: await claim(refPool.address, v2) });
    assert.equal(await refPool.read.claimed([dev.account.address]), E("0.15"));
    const s = await r.status(dev.account.address);
    assert.equal(s.claimableWei, "0");
    t += 6_000;
    await assert.rejects(r.voucher(dev.account.address), /nothing to claim/);
    // the trader never earns from the referral pool
    await assert.rejects(r.voucher(trader.account.address), /no referral code/);
  });
});
