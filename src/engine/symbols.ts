// The markets the engine trades, by the symbol the site shows, and the
// Hyperliquid coin behind each one. Stocks, indices and commodities live on
// the XYZ builder dex (HIP-3) and carry its "xyz:" prefix.

export interface Market {
  symbol: string;
  coin: string; // Hyperliquid coin id
  dex: "" | "xyz"; // "" is Hyperliquid's main perp dex
  group: "crypto" | "stocks" | "commodities";
}

const crypto = ["BTC", "ETH", "HYPE", "SOL", "XRP", "BNB", "LINK", "AAVE", "ENA", "NEAR", "ZEC"];
const stocks = ["NVDA", "TSLA", "AAPL", "MSFT", "MU", "SP500", "XYZ100"];
const commodities = ["GOLD", "SILVER", "CL"];

export const MARKETS: Market[] = [
  ...crypto.map((s) => ({ symbol: s, coin: s, dex: "" as const, group: "crypto" as const })),
  ...stocks.map((s) => ({ symbol: s, coin: `xyz:${s}`, dex: "xyz" as const, group: "stocks" as const })),
  ...commodities.map((s) => ({ symbol: s, coin: `xyz:${s}`, dex: "xyz" as const, group: "commodities" as const })),
];

export const marketBySymbol = (symbol: string) => MARKETS.find((m) => m.symbol === symbol);
export const marketByCoin = (coin: string) => MARKETS.find((m) => m.coin === coin);
export const dexOf = (coin: string): "" | "xyz" => (coin.startsWith("xyz:") ? "xyz" : "");
