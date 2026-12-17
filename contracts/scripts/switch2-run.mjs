// Runs the pool switch (deploy-switch2) once its timelocks open: the two timelock executions, then
// the new owner accepts the vault, flywheel and fuel tank. Idempotent: a step already done is
// skipped, so it is safe to run again. Each call is simulated first; any failure stops the run.
// Waits up to WAIT_MIN minutes (default 120) for the timelocks to open.
//
//   node scripts/switch2-run.mjs            (key from ../.env.elysium, never printed)
//   ELYSIUM_RPC=http://127.0.0.1:8545 node scripts/switch2-run.mjs   (rehearsal on a fork)
//
// Appends to switch2-run.log next to this repo's contracts folder.
import { appendFileSync, readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, decodeFunctionData, defineChain, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const LOG = new URL("../switch2-run.log", import.meta.url);
const log = (s) => {
  const line = `${new Date().toISOString()} ${s}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
};

const env = Object.fromEntries(
  readFileSync(new URL("../../.env.elysium", import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "")]),
);
const key = env.DEPLOYER_PRIVATE_KEY;
if (!key) throw new Error("DEPLOYER_PRIVATE_KEY missing in .env.elysium");
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);

const d = JSON.parse(readFileSync(new URL("../deployments/99901-switch2.json", import.meta.url), "utf8"));
const rpc = process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz";
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ chain, account, transport: http(rpc) });

const tl = parseAbi([
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) view returns (bytes32)",
  "function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) view returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);
const own = parseAbi(["function owner() view returns (address)", "function pendingOwner() view returns (address)"]);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

const send = async (to, data, what) => {
  await pub.call({ account, to, data }); // simulate: throws on revert
  const gas = (await pub.estimateGas({ account, to, data })) * 13n / 10n;
  const hash = await wallet.sendTransaction({ to, data, gas });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success") throw new Error(`${what}: reverted in ${hash}`);
  log(`OK ${what}  tx ${hash}`);
};

const opState = async (t) => {
  const { functionName, args } = decodeFunctionData({ abi: tl, data: t.data });
  const id = await pub.readContract({ address: t.to, abi: tl, functionName: functionName === "executeBatch" ? "hashOperationBatch" : "hashOperation", args });
  return Number(await pub.readContract({ address: t.to, abi: tl, functionName: "getTimestamp", args: [id] }));
};

try {
  log(`start  rpc ${new URL(rpc).host}  from ${account.address}  balance ${Number(await pub.getBalance({ address: account.address })) / 1e18} HYPE`);
  const waitUntil = Date.now() + Number(process.env.WAIT_MIN ?? 120) * 60_000;

  for (const t of d.afterDelay.slice(0, 2)) {
    for (;;) {
      const ts = await opState(t);
      const now = Number((await pub.getBlock()).timestamp);
      if (ts === 1) { log(`skip ${t.what}: already done`); break; }
      if (ts === 0) throw new Error(`${t.what}: not scheduled on the timelock`);
      if (ts <= now) { await send(t.to, t.data, t.what); break; }
      if (Date.now() > waitUntil) throw new Error(`${t.what}: still locked until ${new Date(ts * 1000).toISOString()}`);
      log(`wait ${t.what}: opens ${new Date(ts * 1000).toISOString()}`);
      await new Promise((r) => setTimeout(r, Math.min(5 * 60_000, Math.max(15_000, (ts - now + 20) * 1000))));
    }
  }

  for (const t of d.afterDelay.slice(2)) {
    const target = `0x${t.data.slice(-40)}`;
    const owner = await pub.readContract({ address: target, abi: own, functionName: "owner" });
    if (same(owner, d.ownerContract)) { log(`skip ${t.what}: already owned`); continue; }
    await send(t.to, t.data, t.what);
  }

  for (const [name, a] of [["vault", d.kept.vault], ["flywheel", d.kept.flywheel], ["fuel", d.fuel]]) {
    const o = await pub.readContract({ address: a, abi: own, functionName: "owner" });
    log(`${same(o, d.ownerContract) ? "DONE" : "NOT DONE"} ${name} owner ${o}`);
  }
} catch (e) {
  log(`FAILED ${e.shortMessage ?? e.message}`);
  process.exitCode = 1;
}
