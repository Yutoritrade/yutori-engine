import { describe, expect, it } from "vitest";

import { shortenAddresses } from "../src/engine/server.js";

describe("public anchor batches", () => {
  it("cut every wallet address short and keep transaction hashes whole", () => {
    const tx = "0x" + "ab".repeat(32);
    const batch = JSON.stringify({ user: "0x1f384b5494c5d5c4d64cAAAAbbbbCCCCddddEEEE", agent: "0x0000000000000000000000000000000000000001", tx, n: 1 });
    const out = shortenAddresses(batch);
    expect(out).toContain('"user":"0x1f38…EEEE"');
    expect(out).toContain('"agent":"0x0000…0001"');
    expect(out).toContain(tx);
    expect(out).not.toMatch(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/);
    expect(JSON.parse(out).n).toBe(1);
  });
});
