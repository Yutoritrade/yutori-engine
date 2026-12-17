// The markets the engine trades, by the symbol the site shows, and the
// Hyperliquid coin behind each one. Stocks, indices and commodities live on
// the XYZ builder dex (HIP-3) and carry its "xyz:" prefix.

export interface Market {
  symbol: string;
  coin: string; // Hyperliquid coin id
  dex: "" | "xyz"; // "" is Hyperliquid's main perp dex
  group: "crypto" | "stocks" | "commodities";
}

const crypto = ["BTC", "ETH", "HYPE", "SOL", "XRP", "BNB", "LINK", "AAVE", "ENA", "NEAR", "ZEC", "DOGE", "SUI", "ADA", "AVAX", "LTC", "UNI", "TAO", "XMR", "WLD", "ZRO"];
const stocks = ["NVDA", "TSLA", "AAPL", "MSFT", "MU", "SP500", "XYZ100", "GOOGL", "META", "AMZN", "AMD", "INTC", "TSM", "PLTR", "MSTR", "COIN", "CRCL", "HOOD", "NBIS", "RKLB", "JP225", "EWY"];
/** Added with book v5, after the markets above: the books number them in this order. */
const newCrypto = ["PUMP", "KPEPE", "LIT", "STRK", "XPL", "TRUMP", "WLFI", "MON", "ARB", "ONDO", "BCH", "HBAR"];
const newStocks = ["ANT", "SPCX"];
/** Coins Hyperliquid spells differently from the symbol shown. */
const COIN: Record<string, string> = { KPEPE: "kPEPE" };
const commodities = ["GOLD", "SILVER", "CL", "BRENTOIL", "COPPER", "NATGAS"];

export const MARKETS: Market[] = [
  ...crypto.map((s) => ({ symbol: s, coin: s, dex: "" as const, group: "crypto" as const })),
  ...stocks.map((s) => ({ symbol: s, coin: `xyz:${s}`, dex: "xyz" as const, group: "stocks" as const })),
  ...commodities.map((s) => ({ symbol: s, coin: `xyz:${s}`, dex: "xyz" as const, group: "commodities" as const })),
  ...newCrypto.map((s) => ({ symbol: s, coin: COIN[s] ?? s, dex: "" as const, group: "crypto" as const })),
  ...newStocks.map((s) => ({ symbol: s, coin: `xyz:${s}`, dex: "xyz" as const, group: "stocks" as const })),
];

export const marketBySymbol = (symbol: string) => MARKETS.find((m) => m.symbol === symbol);
export const marketByCoin = (coin: string) => MARKETS.find((m) => m.coin === coin);
export const dexOf = (coin: string): "" | "xyz" => (coin.startsWith("xyz:") ? "xyz" : "");
