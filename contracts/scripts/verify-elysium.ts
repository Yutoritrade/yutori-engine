// Elysium's explorer (Blockscout API, keyless) does not read Sourcify: each contract already verified
// on Sourcify (scripts/verify-sourcify.ts) is sent there with the same build Sourcify matched.
//
//   npx tsx scripts/verify-elysium.ts 0xADDR [0xADDR…]

const SOURCIFY = "https://sourcify.dev/server";
const API = "https://elysium.kinetiq.xyz/api/verify";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const address of process.argv.slice(2)) {
  const have = (await fetch(`${API}?module=contract&action=getsourcecode&address=${address}`).then((r) => r.json())) as { result?: { SourceCode?: string; ContractName?: string }[] };
  if (have.result?.[0]?.SourceCode) {
    console.log(`${address}: already verified on the explorer (${have.result[0].ContractName})`);
    continue;
  }
  const s = (await fetch(`${SOURCIFY}/v2/contract/99901/${address}?fields=stdJsonInput,compilation,creationBytecode.transformationValues`).then((r) => r.json())) as {
    stdJsonInput?: unknown;
    compilation?: { compilerVersion: string; fullyQualifiedName: string };
    creationBytecode?: { transformationValues?: { constructorArguments?: string } };
  };
  if (!s.stdJsonInput || !s.compilation) {
    console.log(`${address}: not on Sourcify yet`);
    continue;
  }
  const form = new URLSearchParams({
    module: "contract",
    action: "verifysourcecode",
    contractaddress: address,
    sourceCode: JSON.stringify(s.stdJsonInput),
    codeformat: "solidity-standard-json-input",
    contractname: s.compilation.fullyQualifiedName,
    compilerversion: `v${s.compilation.compilerVersion}`,
    constructorArguements: (s.creationBytecode?.transformationValues?.constructorArguments ?? "").replace(/^0x/, ""),
  });
  const r = (await fetch(API, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form }).then((x) => x.json())) as { status: string; message: string; result: string };
  if (r.status !== "1") {
    console.log(`${address}: refused (${r.message}: ${r.result})`);
    continue;
  }
  let result = "pending";
  for (let i = 0; i < 40 && /pending|queue/i.test(result); i++) {
    await sleep(5_000);
    const st = (await fetch(`${API}?module=contract&action=checkverifystatus&guid=${r.result}`).then((x) => x.json())) as { result: string };
    result = st.result;
  }
  console.log(`${address} ${s.compilation.fullyQualifiedName.split(":")[1]}: ${result}`);
}
