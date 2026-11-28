import { describe, expect, it } from "vitest";
import { serial } from "../src/engine/signer.js";

describe("one transaction at a time per wallet", () => {
  it("runs sends from the same wallet strictly one after another, even after a failure", async () => {
    const log: string[] = [];
    const job = (name: string, ms: number, fail = false) => async () => {
      log.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`${name} end`);
      if (fail) throw new Error(name);
      return name;
    };
    const a = serial("0xAbC", job("burn", 30));
    const b = serial("0xabc", job("anchor", 5, true)); // same wallet, other case
    const c = serial("0xabc", job("drip", 5));
    await expect(a).resolves.toBe("burn");
    await expect(b).rejects.toThrow("anchor");
    await expect(c).resolves.toBe("drip");
    expect(log).toEqual(["burn start", "burn end", "anchor start", "anchor end", "drip start", "drip end"]);
  });
});
