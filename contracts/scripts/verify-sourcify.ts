// Publishes the deployed contracts' source on Sourcify (keyless), which the HyperEVM and Elysium
// explorers read. For each address: the build in artifacts/build-info whose runtime code has the
// on-chain code's length (metadata aside) is sent; Sourcify recompiles it and checks the bytecode.
//
//   npx tsx scripts/verify-sourcify.ts            (from contracts/, after `npx hardhat compile`)
//
// Reads deployments/core-999.v2.json (CORE to name another), deployments/99901-switch.json and, once
// deployed, deployments/shapes-999.json. GIFTS names the gift factories' files (comma-separated).
// Sends source code only, and only the files the contract is made of: a build holds every contract
// in the folder, unreleased ones too. DRY=1 lists the files and sends nothing.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createPublicClient, http, parseAbi } from "viem";

const API = "https://sourcify.dev/server";
const RPC: Record<number, string> = { 999: "https://rpc.hyperliquid.xyz/evm", 99901: "https://rpc.elysium.kinetiq.xyz" };
type Target = { chainId: number; address: `0x${string}`; contract: string; what: string };

const core = JSON.parse(readFileSync(process.env.CORE ?? "deployments/core-999.v2.json", "utf8"));
const sw = JSON.parse(readFileSync("deployments/99901-switch.json", "utf8"));
const hevm = createPublicClient({ transport: http(RPC[999]) });
const accountImpl = await hevm.readContract({ address: core.book, abi: parseAbi(["function accountImpl() view returns (address)"]), functionName: "accountImpl" });

const targets: Target[] = [
  { chainId: 999, address: core.book, contract: "contracts/onchain/YutoriBook.sol:YutoriBook", what: "book" },
  { chainId: 999, address: core.ops, contract: "contracts/onchain/BookOps.sol:BookOps", what: "book library" },
  { chainId: 999, address: accountImpl, contract: "contracts/onchain/OptionAccount.sol:OptionAccount", what: "option account (implementation)" },
  { chainId: 999, address: core.pricing, contract: core.pricingVersion === 4 ? "contracts/onchain/PricingV4.sol:PricingV4" : core.pricingVersion === 3 ? "contracts/onchain/PricingV3.sol:PricingV3" : "contracts/onchain/PricingV2.sol:PricingV2", what: "pricing" },
  { chainId: 999, address: core.hedge, contract: "contracts/onchain/HedgeV1.sol:HedgeV1", what: "hedge" },
  { chainId: 999, address: core.bookOwner, contract: "contracts/onchain/BookOwner.sol:BookOwner", what: "book owner" },
  { chainId: 999, address: core.timelock, contract: "contracts/YutoriTimelock.sol:YutoriTimelock", what: "core timelock" },
  { chainId: 99901, address: sw.fuel, contract: "contracts/YutoriFuel.sol:YutoriFuel", what: "fuel tank" },
  { chainId: 99901, address: sw.guard, contract: "contracts/YutoriCoverGuard.sol:YutoriCoverGuard", what: "cover guard" },
  { chainId: 99901, address: sw.ownerContract, contract: "contracts/YutoriOwner.sol:YutoriOwner", what: "pool owner" },
  { chainId: 99901, address: sw.timelock, contract: "contracts/YutoriTimelock.sol:YutoriTimelock", what: "pool timelock" },
  { chainId: 99901, address: sw.kept.vault, contract: "contracts/legacy/YutoriVaultV1.sol:YutoriVaultV1", what: "staking pool (vault)" },
  { chainId: 99901, address: sw.kept.flywheel, contract: "contracts/YutoriFlywheel.sol:YutoriFlywheel", what: "flywheel" },
  { chainId: 99901, address: sw.kept.stream, contract: "contracts/YutoriRewardStream.sol:YutoriRewardStream", what: "reward stream" },
  { chainId: 99901, address: sw.replaced.oldFuel, contract: "contracts/legacy/YutoriFuelV1.sol:YutoriFuelV1", what: "old fuel tank" },
];
// Gift factories and their box template (scripts/deploy-gift.ts).
for (const f of (process.env.GIFTS ?? "deployments/gift-999.json").split(",").filter((x) => existsSync(x))) {
  const g = JSON.parse(readFileSync(f, "utf8"));
  targets.push(
    { chainId: 999, address: g.factory, contract: "contracts/onchain/YutoriGift.sol:GiftFactory", what: "gift factory" },
    { chainId: 999, address: g.boxImpl, contract: "contracts/onchain/YutoriGift.sol:GiftBox", what: "gift box (template)" },
  );
}
// The redone switch, once deployed: the escrow guard and its owner.
if (existsSync("deployments/99901-switch2.json")) {
  const s2 = JSON.parse(readFileSync("deployments/99901-switch2.json", "utf8"));
  targets.push(
    { chainId: 99901, address: s2.guard, contract: "contracts/YutoriEscrowGuard.sol:YutoriEscrowGuard", what: "escrow cover guard" },
    { chainId: 99901, address: s2.ownerContract, contract: "contracts/YutoriOwner.sol:YutoriOwner", what: "pool owner (2)" },
  );
}

// The shapes book beside the core, once deployed (scripts/deploy-shapes.ts).
if (existsSync("deployments/shapes-999.json")) {
  const sh = JSON.parse(readFileSync("deployments/shapes-999.json", "utf8"));
  const shapeImpl = await hevm.readContract({ address: sh.book, abi: parseAbi(["function accountImpl() view returns (address)"]), functionName: "accountImpl" });
  targets.push(
    { chainId: 999, address: sh.book, contract: "contracts/onchain/YutoriShapeBook.sol:YutoriShapeBook", what: "shapes book" },
    { chainId: 999, address: sh.ops, contract: "contracts/onchain/BookOps.sol:BookOps", what: "shapes book library" },
    { chainId: 999, address: sh.shapeOps, contract: "contracts/onchain/ShapeOps.sol:ShapeOps", what: "shapes library" },
    { chainId: 999, address: sh.hedge, contract: "contracts/onchain/HedgeShapesV1.sol:HedgeShapesV1", what: "shapes hedge" },
    { chainId: 999, address: sh.bookOwner, contract: "contracts/onchain/BookOwner.sol:BookOwner", what: "shapes book owner" },
    { chainId: 999, address: shapeImpl, contract: "contracts/onchain/OptionAccount.sol:OptionAccount", what: "shapes option account (implementation)" },
  );
}

// Every build that compiled each contract, newest first.
type Build = { file: string; mtime: number; input: { sources: Record<string, { content: string }>; settings?: { remappings?: string[] } }; long: string; runtime: Map<string, string> };
const dir = "artifacts/build-info";
const builds: Build[] = [];
for (const f of readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".output.json"))) {
  const b = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
  const o = JSON.parse(readFileSync(`${dir}/${f.replace(/\.json$/, ".output.json")}`, "utf8"));
  const out = o.output?.contracts ?? o.contracts ?? {};
  const runtime = new Map<string, string>();
  for (const [src, cs] of Object.entries(out as Record<string, Record<string, { evm?: { deployedBytecode?: { object?: string } } }>>)) {
    for (const [name, c] of Object.entries(cs)) runtime.set(`${src.replace(/^project\//, "")}:${name}`, c.evm?.deployedBytecode?.object ?? "");
  }
  builds.push({ file: f, mtime: Number(readFileSync(`${dir}/${f}`).length), input: b.input, long: b.solcLongVersion, runtime });
}
/** A contract's file and all it imports, one through another; null if an import is not found in the build. */
function closure(input: Build["input"], start: string): string[] | null {
  const maps = (input.settings?.remappings ?? []).map((m) => {
    const [from, to] = m.split("=") as [string, string];
    const i = from.indexOf(":");
    return { ctx: i < 0 ? "" : from.slice(0, i), prefix: from.slice(i + 1), to };
  });
  const seen = new Set<string>();
  const todo = [start];
  while (todo.length) {
    const f = todo.pop()!;
    if (seen.has(f)) continue;
    const text = input.sources[f]?.content;
    if (text === undefined) return null;
    seen.add(f);
    for (const m of text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/^\s*import\s[^;]*?["']([^"']+)["']\s*;/gm)) {
      let to = m[1]!;
      if (to.startsWith(".")) {
        const at = f.split("/").slice(0, -1);
        for (const part of to.split("/")) part === ".." ? at.pop() : part !== "." && at.push(part);
        to = at.join("/");
      }
      const map = maps.filter((x) => f.startsWith(x.ctx) && to.startsWith(x.prefix)).sort((a, b) => b.ctx.length - a.ctx.length || b.prefix.length - a.prefix.length)[0];
      todo.push(map ? map.to + to.slice(map.prefix.length) : to);
    }
  }
  return [...seen];
}
/** Runtime code without its CBOR metadata tail (its length is in the last two bytes). */
const body = (hex: string) => {
  const h = hex.replace(/^0x/, "");
  if (h.length < 4) return h;
  const n = parseInt(h.slice(-4), 16);
  return h.slice(0, h.length - (n + 2) * 2);
};

const clients: Record<number, ReturnType<typeof createPublicClient>> = { 999: hevm, 99901: createPublicClient({ transport: http(RPC[99901]) }) };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const t of targets.filter((x) => x.address)) {
  const label = `${t.chainId} ${t.what} ${t.address}`;
  const known = await fetch(`${API}/v2/contract/${t.chainId}/${t.address}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (known?.match) {
    console.log(`${label}: already verified (${known.match})`);
    continue;
  }
  const code = await clients[t.chainId]!.getCode({ address: t.address });
  if (!code || code === "0x") {
    console.log(`${label}: no code at this address`);
    continue;
  }
  const want = body(code).length;
  const candidates = builds.filter((b) => b.runtime.has(t.contract) && body(b.runtime.get(t.contract)!).length === want);
  if (!candidates.length) {
    console.log(`${label}: no local build of ${t.contract} has this code's size (the source changed since it was deployed)`);
    continue;
  }
  let done = false;
  for (const b of candidates) {
    const source = Object.keys(b.input.sources).find((s) => s.endsWith(t.contract.split(":")[0]!))!;
    const own = closure(b.input, source);
    if (!own) {
      console.log(`${label}: an import is missing from build ${b.file.slice(0, 22)}: not sent`);
      continue;
    }
    if (process.env.DRY) {
      console.log(`${label}: would send ${own.map((x) => x.split("/").at(-1)).join(", ")}`);
      done = true;
      break;
    }
    const stdJsonInput = { ...b.input, sources: Object.fromEntries(own.map((x) => [x, b.input.sources[x]])) };
    const r = await fetch(`${API}/v2/verify/${t.chainId}/${t.address}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stdJsonInput, compilerVersion: b.long, contractIdentifier: `${source}:${t.contract.split(":")[1]}` }),
    });
    const j = (await r.json()) as { verificationId?: string; message?: string; customCode?: string };
    if (!j.verificationId) {
      console.log(`${label}: refused (${j.customCode ?? r.status}: ${j.message ?? ""})`);
      if (j.customCode === "already_verified") done = true;
      break;
    }
    for (let i = 0; i < 60; i++) {
      await sleep(5_000);
      const s = (await fetch(`${API}/v2/verify/${j.verificationId}`).then((x) => x.json())) as { isJobCompleted: boolean; error?: { customCode: string; message: string }; contract?: { match?: string } };
      if (!s.isJobCompleted) continue;
      if (s.contract?.match) {
        console.log(`${label}: verified (${s.contract.match})`);
        done = true;
      } else console.log(`${label}: build ${b.file.slice(0, 22)} did not match (${s.error?.customCode ?? "?"})`);
      break;
    }
    if (done) break;
  }
  if (!done) console.log(`${label}: NOT verified`);
}
