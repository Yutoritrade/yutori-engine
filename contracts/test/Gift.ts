// An option given as a gift (YutoriGift.sol) against the same small HyperCore as the book's tests:
// the giver opens it in a box that owns the account; whoever holds the link's key claims the box,
// and from then on only they close the option and take the money, to themselves.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, keccak256, toFunctionSelector, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const { viem, networkHelpers } = await network.create();
const pub = await viem.getPublicClient();

const CORE = "0x000000000000000000000000000000000000c0DE";
const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
const WRITER = "0x3333333333333333333333333333333333333333";
const SPOT = 4294967295;
const E18 = 10n ** 18n;
const USD = (n: number) => BigInt(Math.round(n * 1e6));
const DAY = 86_400;
const BTC = { orderAsset: 3, readId: 3, dex: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25, coverable: true, live: true };
const btcPx = (usd: number) => BigInt(Math.round(usd * 10));
const ST = { Funding: 1, Active: 2, Closing: 3, Closed: 4, Void: 5 };

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function place(name: string, at: string) {
  const c = await viem.deployContract(name as never, []);
  await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
}

async function setup() {
  const [owner, guardian, giver, friend, stranger] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  await core.write.setPx([BTC.readId, btcPx(60_000), btcPx(60_000)]);
  await core.write.setDead([BTC.readId, false]);
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, guardian.account.address], { libraries: { BookOps: ops.address } });
  await book.write.setMarket([0n, BTC]);
  const pricing = await viem.deployContract("FixedVolPricing", [6n * 10n ** 17n]);
  const hedge = await viem.deployContract("HedgeV1", []);
  await book.write.setModule([pricing.address, 1, true, USD(1_000_000)]);
  await book.write.setModule([hedge.address, 2, true, USD(1_000_000)]);
  const factory = await viem.deployContract("GiftFactory", [book.address]);

  /** The giver makes a gift: the link's key is fresh, its address goes on chain. */
  const makeGift = async (fund = 1_000) => {
    const key = generatePrivateKey();
    const linkKey = privateKeyToAccount(key);
    const f = await viem.getContractAt("GiftFactory", factory.address, { client: { wallet: giver } });
    const { result } = await f.simulate.create([linkKey.address], { account: giver.account });
    await f.write.create([linkKey.address]);
    const box = await viem.getContractAt("GiftBox", result as Address, { client: { wallet: giver } });
    const account = await box.read.account();
    if (fund) await core.write.fund([account, 0, USD(fund)]);
    return { box, account, linkKey };
  };
  const args = async (account: Address, days = 14) => {
    const now = Number((await pub.getBlock()).timestamp);
    return { account, marketId: 0, isCall: true, moneyness: E18, expiry: BigInt(now + days * DAY), budget: USD(100), pricing: pricing.address, hedge: hedge.address, needCover: false, minUnits: 0n };
  };
  /** The link's key signs the claim for `to` (what the site does in the friend's browser). */
  const claimSig = async (box: { read: { claimDigest: (a: [Address]) => Promise<`0x${string}`> } }, linkKey: ReturnType<typeof privateKeyToAccount>, to: Address) =>
    linkKey.sign({ hash: (await box.read.claimDigest([to])) as `0x${string}` });
  const as = (address: Address, w: typeof giver) => viem.getContractAt("GiftBox", address, { client: { wallet: w } });
  return { owner, guardian, giver, friend, stranger, core, book, factory, pricing, hedge, makeGift, args, claimSig, as };
}

describe("YutoriGift", () => {
  it("the box owns the account; the giver opens an option in it, nobody else", async () => {
    const { book, factory, makeGift, args, as, stranger, giver } = await setup();
    const { box, account } = await makeGift();
    assert.equal((await book.read.accountOwner([account])).toLowerCase(), box.address.toLowerCase());
    assert.equal(await factory.read.isGift([box.address]), true);
    assert.deepEqual((await factory.read.giftsBy([giver.account.address])).map((a) => a.toLowerCase()), [box.address.toLowerCase()]);
    await reverts((await as(box.address, stranger)).write.open([await args(account)]), "NotGiver");
    await box.write.open([await args(account)]);
    const ids = await box.read.options();
    assert.equal(ids.length, 1);
    const o = await book.read.option([ids[0]!]);
    assert.equal(o.owner.toLowerCase(), box.address.toLowerCase());
    assert.equal((await box.read.payer()).toLowerCase(), giver.account.address.toLowerCase());
  });

  it("only into its own account", async () => {
    const { makeGift, args } = await setup();
    const a = await makeGift();
    const b = await makeGift();
    await reverts(a.box.write.open([await args(b.account)]), "WrongAccount");
  });

  it("the link's key gives it to the claimer, once; after that only they act, and the money goes to them", async () => {
    const { core, book, factory, makeGift, args, claimSig, as, giver, friend, stranger } = await setup();
    const { box, account, linkKey } = await makeGift();
    await box.write.open([await args(account)]);
    const [id] = await box.read.options();
    await core.write.process();

    // Anyone may send the claim; it goes where the key signed.
    const sig = await claimSig(box, linkKey, friend.account.address);
    await (await as(box.address, stranger)).write.claim([friend.account.address, sig]);
    assert.equal((await box.read.holder()).toLowerCase(), friend.account.address.toLowerCase());
    assert.equal((await box.read.controller()).toLowerCase(), friend.account.address.toLowerCase());
    assert.equal((await box.read.claimKey()), "0x0000000000000000000000000000000000000000");
    assert.deepEqual((await factory.read.giftsTo([friend.account.address])).map((a) => a.toLowerCase()), [box.address.toLowerCase()]);
    await reverts(box.write.claim([friend.account.address, sig]), "NotClaimable");

    // The giver no longer acts: no close, no withdrawal, no new option.
    await reverts(box.write.close([id!]), "NotController");
    await reverts(box.write.open([await args(account)]), "Claimed");

    // The holder calls it off (still funding) and takes the money, to themselves only.
    const mine = await as(box.address, friend);
    await mine.write.close([id!]);
    assert.equal((await book.read.option([id!])).status, ST.Void);
    // Anyone may send the withdrawal now (the engine does): all of it, and it reaches the holder only.
    const total = BigInt(await book.read.totalOf([account, 0]));
    await reverts(box.write.withdraw([SPOT, USD(500)]), "NotAll");
    await reverts(box.write.withdraw([0, total]), "NotAll");
    await box.write.withdraw([SPOT, total]);
    await core.write.process();
    assert.ok((await core.read.spot([friend.account.address])) >= total - USD(1));
    assert.equal(await core.read.spot([giver.account.address]), 0n);

  });

  it("before the claim only the giver withdraws, to themselves", async () => {
    const { core, makeGift, as, giver, stranger } = await setup();
    const { box } = await makeGift();
    await reverts((await as(box.address, stranger)).write.withdraw([SPOT, USD(1)]), "NotController");
    await box.write.withdraw([SPOT, USD(300)]);
    await core.write.process();
    assert.equal(await core.read.spot([giver.account.address]), USD(300));
  });

  it("the holder takes any part, nobody takes anything while the option runs", async () => {
    const { core, makeGift, args, claimSig, as, friend } = await setup();
    const { box, account, linkKey } = await makeGift();
    await box.write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]);
    const mine = await as(box.address, friend);
    await mine.write.withdraw([SPOT, USD(10)]);
    await core.write.process();
    assert.ok((await core.read.spot([friend.account.address])) >= USD(9));

    const other = await makeGift();
    await other.box.write.open([await args(other.account)]);
    await other.box.write.claim([friend.account.address, await claimSig(other.box, other.linkKey, friend.account.address)]);
    await reverts((await as(other.box.address, friend)).write.withdraw([SPOT, USD(10)]), "AccountBusy");
  });

  it("an emptied gift still claims, and says it holds nothing; odd claims are refused", async () => {
    const { book, core, makeGift, claimSig, as, friend, stranger } = await setup();
    const { box, account, linkKey } = await makeGift();
    await box.write.withdraw([SPOT, BigInt(await book.read.totalOf([account, 0]))]); // the giver empties it first
    await core.write.process();
    assert.ok(BigInt(await book.read.totalOf([account, 0])) <= 0n);
    await reverts(box.write.claim(["0x0000000000000000000000000000000000000000", await claimSig(box, linkKey, "0x0000000000000000000000000000000000000000")]), "BadClaim");
    await reverts(box.write.claim([box.address, await claimSig(box, linkKey, box.address)]), "BadClaim");
    await reverts(box.write.claim([friend.account.address, "0x1234"]), "BadClaim");
    await (await as(box.address, stranger)).write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]);
    assert.equal((await box.read.holder()).toLowerCase(), friend.account.address.toLowerCase());
  });

  it("the holder settles a stuck close through the box; the template is not a gift; gifts list in order", async () => {
    const { factory, makeGift, args, claimSig, as, giver, friend } = await setup();
    assert.equal(await factory.read.isGift([await factory.read.boxImpl()]), false);
    const a = await makeGift();
    const b = await makeGift(0);
    assert.deepEqual((await factory.read.giftsBy([giver.account.address])).map((x) => x.toLowerCase()), [a.box.address.toLowerCase(), b.box.address.toLowerCase()]);
    // forceSettle passes through to the book for the holder (the book then says NotYet: nothing is closing).
    await a.box.write.open([await args(a.account)]);
    const [id] = await a.box.read.options();
    await a.box.write.claim([friend.account.address, await claimSig(a.box, a.linkKey, friend.account.address)]);
    await reverts((await as(a.box.address, friend)).write.forceSettle([id!]), "NotYet");
  });

  it("once its option is open the gift is given: the giver cannot cancel, relink, close, withdraw or open again", async () => {
    const { core, book, makeGift, args, claimSig, as, friend } = await setup();
    const { box, account, linkKey } = await makeGift();
    await box.write.open([await args(account)]);
    const [id] = await box.read.options();
    await core.write.process();
    const fresh = privateKeyToAccount(generatePrivateKey());
    await reverts(box.write.cancel(), "Given");
    await reverts(box.write.relink([fresh.address]), "Given"); // a new link would let the giver claim it back
    await reverts(box.write.close([id!]), "NotController");
    await reverts(box.write.forceSettle([id!]), "NotController");
    await reverts(box.write.open([await args(account)]), "Given");
    // Even once the option has ended, the money waits for the holder.
    await networkHelpers.time.increase(15 * DAY);
    const keeper = await viem.getContractAt("YutoriBook", book.address, { client: { wallet: friend } });
    for (let i = 0; i < 5 && (await book.read.option([id!])).status !== ST.Closed && (await book.read.option([id!])).status !== ST.Void; i++) {
      await keeper.write.close([id!]).catch(() => undefined);
      await core.write.process();
      await networkHelpers.time.increase(31);
    }
    assert.ok([ST.Closed, ST.Void].includes((await book.read.option([id!])).status));
    await reverts(box.write.withdraw([SPOT, USD(1)]), "NotController");
    // The link still works, and the holder gets it all.
    await box.write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]);
    const total = BigInt(await book.read.totalOf([account, 0]));
    await (await as(box.address, friend)).write.withdraw([SPOT, total]);
  });

  it("a claim cannot be redirected: the key signed one address", async () => {
    const { makeGift, claimSig, as, friend, stranger } = await setup();
    const { box, linkKey } = await makeGift();
    const sig = await claimSig(box, linkKey, friend.account.address);
    await reverts((await as(box.address, stranger)).write.claim([stranger.account.address, sig]), "BadClaim");
    const other = privateKeyToAccount(generatePrivateKey());
    await reverts(box.write.claim([friend.account.address, await claimSig(box, other, friend.account.address)]), "BadClaim");
  });

  it("a signature for one box does not claim another", async () => {
    const { makeGift, claimSig, friend } = await setup();
    const a = await makeGift();
    const b = await makeGift();
    const sigA = await claimSig(a.box, a.linkKey, friend.account.address);
    await reverts(b.box.write.claim([friend.account.address, sigA]), "BadClaim");
  });

  it("the claim digest commits to the chain, the box and the claimer", async () => {
    const { makeGift, friend } = await setup();
    const { box } = await makeGift();
    const chainId = BigInt(await pub.getChainId());
    const inner = keccak256(
      encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }], ["yutori gift", chainId, box.address, friend.account.address]),
    );
    const { hashMessage } = await import("viem");
    assert.equal(await box.read.claimDigest([friend.account.address]), hashMessage({ raw: inner }));
  });

  it("the giver may cancel an unclaimed link and keeps the gift; a cancelled link claims nothing", async () => {
    const { makeGift, claimSig, as, friend, stranger } = await setup();
    const { box, linkKey } = await makeGift();
    await reverts((await as(box.address, stranger)).write.cancel(), "NotGiver");
    await box.write.cancel();
    await reverts(box.write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]), "NotClaimable");
    await reverts(box.write.cancel(), "NotClaimable");
  });

  it("a gift made earlier is opened later and given: the giver opens, the friend claims it running", async () => {
    const { core, book, makeGift, args, claimSig, as, friend } = await setup();
    const { box, account, linkKey } = await makeGift(0);
    assert.equal((await box.read.options()).length, 0);
    await core.write.fund([account, 0, USD(1_000)]); // funded a day later
    await box.write.open([await args(account)]);
    const [id] = await box.read.options();
    await core.write.process();
    await (await as(box.address, friend)).write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]);
    assert.equal((await book.read.option([id!])).owner.toLowerCase(), box.address.toLowerCase());
    assert.equal((await box.read.controller()).toLowerCase(), friend.account.address.toLowerCase());
  });

  it("a lost or cancelled link is replaced by the giver only, before the claim; the old one claims nothing", async () => {
    const { makeGift, claimSig, as, friend, stranger } = await setup();
    const { box, linkKey } = await makeGift();
    const fresh = privateKeyToAccount(generatePrivateKey());
    await reverts((await as(box.address, stranger)).write.relink([fresh.address]), "NotGiver");
    await reverts(box.write.relink(["0x0000000000000000000000000000000000000000"]), "BadClaim");
    await box.write.cancel();
    await box.write.relink([fresh.address]);
    assert.equal((await box.read.claimKey()).toLowerCase(), fresh.address.toLowerCase());
    await reverts(box.write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]), "BadClaim");
    await box.write.claim([friend.account.address, await claimSig(box, fresh, friend.account.address)]);
    await reverts(box.write.relink([fresh.address]), "Claimed");
  });

  it("the holder cannot open on the giver's account, and the giver cannot open after the claim", async () => {
    const { makeGift, args, claimSig, as, friend } = await setup();
    const { box, account, linkKey } = await makeGift();
    await box.write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]);
    await reverts((await as(box.address, friend)).write.open([await args(account)]), "NotGiver");
    await reverts(box.write.open([await args(account)]), "Claimed");
  });

  it("an early close by the holder, then anyone sends the money to the holder", async () => {
    const { core, book, makeGift, args, claimSig, as, friend, stranger, owner } = await setup();
    const { box, account, linkKey } = await makeGift();
    await box.write.open([await args(account)]);
    const [id] = await box.read.options();
    await core.write.process();
    const keeper = await viem.getContractAt("YutoriBook", book.address, { client: { wallet: owner } });
    await keeper.write.rebalance([id!]);
    await core.write.process();
    assert.equal((await book.read.option([id!])).status, ST.Active);
    await box.write.claim([friend.account.address, await claimSig(box, linkKey, friend.account.address)]);
    await reverts((await as(box.address, stranger)).write.close([id!]), "NotController");
    const mine = await as(box.address, friend);
    await networkHelpers.time.increase(31);
    await mine.write.close([id!]);
    for (let i = 0; i < 4 && (await book.read.option([id!])).status !== ST.Closed; i++) {
      await core.write.process();
      await networkHelpers.time.increase(31);
      await mine.write.close([id!]);
    }
    assert.equal((await book.read.option([id!])).status, ST.Closed);
    const before = await core.read.spot([friend.account.address]);
    const total = BigInt(await book.read.totalOf([account, 0]));
    // A stranger cannot drip it out a cent at a time, only send all of it, to the holder.
    await reverts((await as(box.address, stranger)).write.withdraw([SPOT, USD(1)]), "NotAll");
    await (await as(box.address, stranger)).write.withdraw([SPOT, total]);
    await core.write.process();
    assert.ok((await core.read.spot([friend.account.address])) - before >= total - USD(1));
    // Nothing more while it lands, whoever asks.
    await reverts((await as(box.address, friend)).write.withdraw([SPOT, USD(1)]), "AccountBusy");
  });

  it("the box and the factory cannot be set up twice, and only a box notes a claim", async () => {
    const { book, factory, makeGift, stranger } = await setup();
    const { box } = await makeGift();
    await reverts(box.write.init([book.address, stranger.account.address, stranger.account.address]), "Initialized");
    const impl = await viem.getContractAt("GiftBox", await factory.read.boxImpl());
    await reverts(impl.write.init([book.address, stranger.account.address, stranger.account.address]), "Initialized");
    await reverts(factory.write.noteClaim([stranger.account.address]), "NotGift");
  });

  it("making a gift costs little gas (HyperEVM's small blocks take 2M)", async () => {
    const { factory, giver } = await setup();
    const f = await viem.getContractAt("GiftFactory", factory.address, { client: { wallet: giver } });
    const hash = await f.write.create([privateKeyToAccount(generatePrivateKey()).address]);
    const r = await pub.waitForTransactionReceipt({ hash });
    assert.ok(r.gasUsed < 600_000n, `gas ${r.gasUsed}`);
  });
});
