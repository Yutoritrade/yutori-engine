// One-off look at the XYZ builder dex: asset ids, size decimals, leverage, margin mode.
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { SymbolConverter } from "@nktkas/hyperliquid/utils";

for (const isTestnet of [false, true]) {
  const transport = new HttpTransport({ isTestnet });
  const info = new InfoClient({ transport });
  const conv = await SymbolConverter.create({ transport, dexs: ["xyz"] }).catch((e) => (console.log("converter", e.message), null));
  const meta = await info.meta({ dex: "xyz" }).catch(() => null);
  console.log(`\n${isTestnet ? "TESTNET" : "MAINNET"} xyz: ${meta?.universe.length ?? 0} assets`);
  for (const name of ["xyz:NVDA", "xyz:TSLA", "xyz:AAPL", "xyz:MSFT", "xyz:MU", "xyz:SP500", "xyz:XYZ100", "xyz:GOLD", "xyz:SILVER", "xyz:CL"]) {
    const a = meta?.universe.find((u) => u.name === name);
    console.log(name.padEnd(12), "id", conv?.getAssetId(name), "sz", a?.szDecimals, "maxLev", a?.maxLeverage, "mode", a?.marginMode ?? (a?.onlyIsolated ? "onlyIsolated" : "-"));
  }
  const main = await info.meta();
  for (const n of ["BTC", "ETH", "HYPE", "SOL"]) {
    const a = main.universe.find((u) => u.name === n);
    console.log(n.padEnd(12), "id", conv?.getAssetId(n), "maxLev", a?.maxLeverage, "mode", a?.marginMode ?? "-");
  }
}
