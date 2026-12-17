// A core on a local chain for rehearsing scripts/deploy-shapes.ts: the small HyperCore used by the
// tests at the real precompile addresses, a YutoriBook with BTC (live) and ETH (off), and PricingV1
// reading that book. Writes the core file to CORE_OUT. ADD=1 instead lists SOL on that core (the
// shapes book then falls out of step until it lists SOL too).
//
//   npx hardhat node                                                                      (terminal 1)
//   CORE_OUT=… npx hardhat run scripts/rehearse-shapes-setup.ts --network localhost
//   CORE_OUT=… ADD=1 npx hardhat run scripts/rehearse-shapes-setup.ts --network localhost

import { readFileSync, writeFileSync } from "node:fs";
import { network } from "hardhat";

const { viem, networkHelpers } = await network.create();
const pub = await viem.getPublicClient();
const [owner] = await viem.getWalletClients();
const OUT = process.env.CORE_OUT!;
const CORE = "0x000000000000000000000000000000000000c0DE";

const market = (asset: number, live: boolean) => ({ orderAsset: asset, readId: asset, dex: 0, szDecimals: 4, maxLeverage: 40, maxSizeX: 25, coverable: true, live });

if (process.env.ADD === "1") {
  const saved = JSON.parse(readFileSync(OUT, "utf8")) as { book: `0x${string}` };
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([5, 5, 0, 4, 40, false]);
  await core.write.setPx([5, 1_500_000n, 1_500_000n]);
  const book = await viem.getContractAt("YutoriBook", saved.book);
  await book.write.setMarket([2n, market(5, true)]);
  console.log("listed SOL as market 2 on the core");
} else {
  const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
  const place = async (name: string, at: string) => {
    const c = await viem.deployContract(name as never, []);
    await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
  };
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", "0x3333333333333333333333333333333333333333");
  const core = await viem.getContractAt("MockHyperCore", CORE);
  for (const [asset, px] of [[3, 600_000n], [4, 300_000n]] as const) {
    await core.write.setMarket([asset, asset, 0, 4, 40, false]);
    await core.write.setPx([asset, px, px]);
  }
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, owner.account.address], { libraries: { BookOps: ops.address } });
  await book.write.setMarket([0n, market(3, true)]);
  await book.write.setMarket([1n, market(4, true)]);
  await book.write.setMarket([1n, market(4, false)]); // ETH listed, then switched off
  const pricing = await viem.deployContract("PricingV1", [book.address, 11n * 10n ** 17n]);
  await book.write.setModule([pricing.address, 1, true, 10n ** 12n]);
  const out = { chainId: await pub.getChainId(), book: book.address, pricing: pricing.address };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
