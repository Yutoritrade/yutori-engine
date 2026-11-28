// Rehearsal of the /multisig page's flow on a local fork of Elysium, with Hardhat's public test
// accounts: create a 2-of-3 Safe, offer two live contracts to it from the (impersonated) owner,
// accept both in one MultiSend Safe transaction, then change one setting through the Safe.
//   npx hardhat node --fork https://rpc.elysium.kinetiq.xyz --chain-id 99901 --port 8547   (in contracts/)
//   OWNER=0x… VAULT=0x… FUEL=0x… npx tsx scripts/multisig-rehearsal.ts
import {
  concat,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  encodeFunctionData,
  encodePacked,
  http,
  parseAbi,
  parseEther,
  size,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";

const RPC = "http://127.0.0.1:8547";
const chain = defineChain({ id: 99901, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const SAFE_L2 = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
const FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const MULTISEND = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const ZERO = "0x0000000000000000000000000000000000000000";
const OWNER = process.env.OWNER as `0x${string}`;
const VAULT = process.env.VAULT as `0x${string}`;
const FUEL = process.env.FUEL as `0x${string}`;

const SAFE_ABI = parseAbi([
  "function setup(address[],uint256,address,bytes,address,address,uint256,address)",
  "function nonce() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
]);
const FACTORY_ABI = parseAbi(["function createProxyWithNonce(address,bytes,uint256) returns (address)", "event ProxyCreation(address indexed proxy, address singleton)"]);
const OWN_ABI = parseAbi(["function owner() view returns (address)", "function transferOwnership(address)", "function acceptOwnership()", "function setCoverCap(uint256)", "function coverCapBps() view returns (uint256)"]);
const TYPES = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

const pub = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const MN = "test test test test test test test test test test test junk"; // Hardhat's public test mnemonic
const owners = [0, 1, 2].map((i) => mnemonicToAccount(MN, { addressIndex: i }));
const w = (account: (typeof owners)[number]) => createWalletClient({ chain, account, transport: http(RPC) });

let ok = 0;
const check = (label: string, pass: boolean, detail: unknown) => {
  if (!pass) throw new Error(`FAIL ${label}: ${String(detail)}`);
  ok++;
  console.log(`ok   ${label}: ${String(detail)}`);
};

// 1. Create the Safe, as the page does.
const init = encodeFunctionData({ abi: SAFE_ABI, functionName: "setup", args: [owners.map((o) => o.address), 2n, ZERO, "0x", HANDLER, ZERO, 0n, ZERO] });
const h1 = await w(owners[0]!).writeContract({ address: FACTORY, abi: FACTORY_ABI, functionName: "createProxyWithNonce", args: [SAFE_L2, init, BigInt(Date.now())] });
const r1 = await pub.waitForTransactionReceipt({ hash: h1 });
let safe: `0x${string}` | null = null;
for (const log of r1.logs) {
  try {
    const ev = decodeEventLog({ abi: FACTORY_ABI, data: log.data, topics: log.topics });
    if (ev.eventName === "ProxyCreation") safe = ev.args.proxy;
  } catch {}
}
check("safe created", !!safe, safe);
check("2 of 3 owners", (await pub.readContract({ address: safe!, abi: SAFE_ABI, functionName: "getOwners" })).length === 3, "3 owners");

// 2. The live owner offers vault and fuel to the Safe (impersonated on the fork only).
await test.impersonateAccount({ address: OWNER });
await test.setBalance({ address: OWNER, value: parseEther("1") });
const ownerWallet = createWalletClient({ chain, account: OWNER, transport: http(RPC) });
for (const c of [VAULT, FUEL]) await pub.waitForTransactionReceipt({ hash: await ownerWallet.writeContract({ address: c, abi: OWN_ABI, functionName: "transferOwnership", args: [safe!] }) });

async function execSafe(calls: { to: `0x${string}`; data: Hex }[], signers: typeof owners) {
  const one = calls.length === 1;
  const packed = concat(calls.map((c) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, 0n, BigInt(size(c.data)), c.data])));
  const tx = one
    ? { to: calls[0]!.to, data: calls[0]!.data, operation: 0 as const }
    : { to: MULTISEND as `0x${string}`, data: encodeFunctionData({ abi: parseAbi(["function multiSend(bytes)"]), functionName: "multiSend", args: [packed] }), operation: 1 as const };
  const nonce = await pub.readContract({ address: safe!, abi: SAFE_ABI, functionName: "nonce" });
  const message = { ...tx, value: 0n, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ZERO as `0x${string}`, refundReceiver: ZERO as `0x${string}`, nonce };
  const sigs = await Promise.all(signers.map(async (s) => ({ a: s.address, sig: await s.signTypedData({ domain: { chainId: 99901, verifyingContract: safe! }, types: TYPES, primaryType: "SafeTx", message }) })));
  const signatures = concat(sigs.sort((x, y) => (BigInt(x.a) < BigInt(y.a) ? -1 : 1)).map((x) => x.sig));
  const hash = await w(owners[0]!).writeContract({ address: safe!, abi: SAFE_ABI, functionName: "execTransaction", args: [tx.to, 0n, tx.data, tx.operation, 0n, 0n, 0n, ZERO, ZERO, signatures] });
  return pub.waitForTransactionReceipt({ hash });
}

// 3. One Safe transaction accepts both, signed by owners 2 and 3 (not the one who sends it).
const accept = encodeFunctionData({ abi: OWN_ABI, functionName: "acceptOwnership" });
const r3 = await execSafe([{ to: VAULT, data: accept }, { to: FUEL, data: accept }], [owners[1]!, owners[2]!]);
check("accept tx", r3.status === "success", r3.transactionHash);
check("vault owner is the Safe", (await pub.readContract({ address: VAULT, abi: OWN_ABI, functionName: "owner" })).toLowerCase() === safe!.toLowerCase(), safe);
check("fuel owner is the Safe", (await pub.readContract({ address: FUEL, abi: OWN_ABI, functionName: "owner" })).toLowerCase() === safe!.toLowerCase(), safe);

// 4. The old owner wallet can no longer change anything; the Safe can.
await ownerWallet.writeContract({ address: VAULT, abi: OWN_ABI, functionName: "setCoverCap", args: [900n] }).then(
  () => check("old owner blocked", false, "it went through"),
  () => check("old owner blocked", true, "reverted"),
);
await execSafe([{ to: VAULT, data: encodeFunctionData({ abi: OWN_ABI, functionName: "setCoverCap", args: [900n] }) }], [owners[0]!, owners[2]!]);
check("cover cap via Safe", (await pub.readContract({ address: VAULT, abi: OWN_ABI, functionName: "coverCapBps" })) === 900n, "900 bps");
// One signature is not enough.
await execSafe([{ to: VAULT, data: encodeFunctionData({ abi: OWN_ABI, functionName: "setCoverCap", args: [800n] }) }], [owners[1]!]).then(
  () => check("one signature refused", false, "it went through"),
  () => check("one signature refused", true, "reverted"),
);
console.log(`\n${ok} ok`);
