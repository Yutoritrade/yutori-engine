// Fuel bought with USDC: a kept grant that asks for a conversion has its USDC turned into fuel
// before any allowance is used, once; a conversion the chain refuses for good is dropped and the
// grant still works as a plain grant.
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatEther, parseEther, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  AUTH_TYPES,
  conversionSalt,
  ensureAllowance,
  fuelDomain,
  grantDigest,
  GrantStore,
  parseConversion,
  type Allowance,
  type Authorization,
  type UsdcConversion,
} from "../src/engine/grants.js";

const FUEL = "0x00000000000000000000000000000000000000f1" as const;
const UF = "0x00000000000000000000000000000000000000c5" as const;
const T0 = 1_800_000_000;
const trader = privateKeyToAccount(generatePrivateKey()); // throwaway test key
const tmp = () => join(tmpdir(), `yutori-uf-${randomBytes(4).toString("hex")}.json`);

async function signConv(reserve: number, c: Omit<UsdcConversion, "inner">) {
  const conv: UsdcConversion = { ...c, inner: toHex(randomBytes(32)) };
  const auth = { user: trader.address, premium: "0", reserve: parseEther(String(reserve)).toString(), burn: "0", deadline: String(T0 + 86_400), salt: conversionSalt(UF, conv) };
  const message: Authorization = { user: auth.user, premium: 0n, reserve: BigInt(auth.reserve), burn: 0n, deadline: BigInt(auth.deadline), salt: auth.salt };
  const signature = await trader.signTypedData({ domain: fuelDomain(FUEL), types: AUTH_TYPES, primaryType: "Authorization", message });
  return { auth, signature, digest: grantDigest(FUEL, auth), conversion: conv };
}

function chain(refuse?: string) {
  const t = {
    deployment: { fuel: FUEL },
    allowance: { premium: 0, reserve: 0, burn: 0 } as Allowance,
    fuel: 0,
    calls: [] as string[],
    async allowanceOf() {
      return { ...t.allowance };
    },
    async authorize(auth: Authorization) {
      t.calls.push("authorize");
      t.allowance.reserve += Number(formatEther(auth.reserve));
      return "0xa";
    },
    async convertUsdc(_a: Authorization, _s: Hex, c: UsdcConversion) {
      t.calls.push("convert");
      if (refuse) throw new Error(`The contract function "convert" reverted. Error: ${refuse}`);
      t.fuel += Number(formatEther(BigInt(c.minYtr)));
      return "0xc";
    },
  };
  return t;
}

describe("USDC fuel", () => {
  it("converts first, then authorizes, and converts once", async () => {
    const store = new GrantStore(tmp());
    const g = await signConv(100, { usdcIn: "1000000", minYtr: parseEther("2000").toString() });
    store.add(g, FUEL, T0 * 1000);
    const t = chain();
    const r = await ensureAllowance(t, { store }, trader.address, "reserve", 100, T0 * 1000);
    expect(r.state).toBe("ok");
    expect(t.calls).toEqual(["convert", "authorize"]);
    expect(t.fuel).toBe(2000);
    expect(store.toConvert(trader.address, T0 * 1000)).toHaveLength(0);
    // Allowance already there: nothing more goes out.
    await ensureAllowance(t, { store }, trader.address, "reserve", 50, T0 * 1000);
    expect(t.calls).toEqual(["convert", "authorize"]);
  });

  it("converts even when the allowance is already enough", async () => {
    const store = new GrantStore(tmp());
    store.add(await signConv(10, { usdcIn: "1000000", minYtr: "1" }), FUEL, T0 * 1000);
    const t = chain();
    t.allowance.reserve = 1_000;
    await ensureAllowance(t, { store }, trader.address, "reserve", 10, T0 * 1000);
    expect(t.calls).toEqual(["convert"]);
  });

  it("a conversion refused for good (price under the minimum) is dropped; the grant still authorizes", async () => {
    const store = new GrantStore(tmp());
    store.add(await signConv(100, { usdcIn: "1000000", minYtr: "1" }), FUEL, T0 * 1000);
    const t = chain("Short(uint256 got, uint256 min)");
    const refused: string[] = [];
    const r = await ensureAllowance(t, { store }, trader.address, "reserve", 100, T0 * 1000, undefined, undefined, (g) => refused.push(g.digest));
    expect(r.state).toBe("ok");
    expect(t.calls).toEqual(["convert", "authorize"]);
    expect(refused).toHaveLength(1);
  });

  it("any other revert (a pool hook, an unset pool) also ends the conversion, with an alert, and the grant still works", async () => {
    const alerts: string[] = [];
    const store = new GrantStore(tmp(), (m) => alerts.push(m));
    store.add(await signConv(100, { usdcIn: "2500000", minYtr: "1" }), FUEL, T0 * 1000);
    const t = chain("WrappedError(address,bytes4,bytes,bytes)");
    const r = await ensureAllowance(t, { store }, trader.address, "reserve", 100, T0 * 1000);
    expect(r.state).toBe("ok");
    expect(t.calls).toEqual(["convert", "authorize"]);
    expect(store.toConvert(trader.address, T0 * 1000)).toHaveLength(0);
    expect(alerts[0]).toMatch(/\.50 not converted/);
  });

  it("an RPC failure is not taken as a refusal: the conversion stays for the next pass", async () => {
    const store = new GrantStore(tmp());
    store.add(await signConv(100, { usdcIn: "1000000", minYtr: "1" }), FUEL, T0 * 1000);
    const t = chain();
    t.convertUsdc = async () => {
      throw new Error("fetch failed");
    };
    await expect(ensureAllowance(t, { store }, trader.address, "reserve", 100, T0 * 1000)).rejects.toThrow(/fetch failed/);
    expect(store.toConvert(trader.address, T0 * 1000)).toHaveLength(1);
  });

  it("each conversion counts against the pass's sends", async () => {
    const store = new GrantStore(tmp());
    store.add(await signConv(100, { usdcIn: "1000000", minYtr: "1" }), FUEL, T0 * 1000);
    const t = chain();
    const r = await ensureAllowance(t, { store }, trader.address, "reserve", 100, T0 * 1000, { until: Date.now() + 60_000, sends: 1 });
    expect(r.state).toBe("budget");
    expect(t.calls).toEqual(["convert"]);
  });

  it("parses the usdcFuel field and refuses bad ones", () => {
    const inner = toHex(randomBytes(32));
    expect(parseConversion({ usdcIn: "5000000", minYtr: "1", inner })).toEqual({ usdcIn: "5000000", minYtr: "1", inner });
    expect(() => parseConversion({ usdcIn: "0", minYtr: "1", inner })).toThrow(/usdcIn/);
    expect(() => parseConversion({ usdcIn: "10000000001", minYtr: "1", inner })).toThrow(/10,000/);
    expect(() => parseConversion({ usdcIn: "1", minYtr: "1", inner: "0x12" })).toThrow(/inner/);
  });
});
