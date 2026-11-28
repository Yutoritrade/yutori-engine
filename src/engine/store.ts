// Engine state on disk: agent keys (encrypted) and positions.
//
// Agent private keys are sealed with AES-256-GCM under ENGINE_SECRET and only
// opened in memory when an order is signed. They are never logged and never
// leave the engine. The file is rewritten atomically (temp file + rename).

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { generatePrivateKey } from "viem/accounts";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AnchorRecord } from "./anchor.js";
import type { Position } from "./position.js";

export interface AgentRecord {
  user: `0x${string}`;
  agent: `0x${string}`;
  sealed: string; // iv.tag.ciphertext, base64 parts
  createdAt: number;
  approved: boolean;
}

interface State {
  agents: Record<string, AgentRecord>; // by lowercase user address
  positions: Position[];
  lastNonce: Record<string, number>; // by lowercase user, replay guard for signed requests
  anchors: AnchorRecord[];
  /** The engine's own Elysium wallet (sealed): burns fuel, pays covers, streams rewards. */
  operator?: string;
  /** The token the admin set from the admin page (null: token off). */
  token?: TokenSettings | null;
}

export interface TokenSettings {
  chainId: number;
  token: `0x${string}`;
  vault: `0x${string}`;
  fuel: `0x${string}`;
  flywheel: `0x${string}`;
  stream?: `0x${string}`;
  /** Last known USD price (the admin's figure when priceSource is manual). */
  priceUsd: number;
  /** market: read from the token's v4 pool on Elysium; manual: the admin's figure. */
  priceSource?: "market" | "manual";
  pool?: { poolManager: `0x${string}`; id: `0x${string}` };
  symbol?: string;
  setAt: number;
}

const EMPTY: State = { agents: {}, positions: [], lastNonce: {}, anchors: [] };

export function parseSecret(hex: string | undefined): Buffer {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("ENGINE_SECRET must be 64 hex characters (32 bytes)");
  return Buffer.from(hex, "hex");
}

export function seal(secret: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}

export function unseal(secret: Buffer, sealed: string): string {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
  if (!iv || !tag || !body) throw new Error("bad sealed value");
  const decipher = createDecipheriv("aes-256-gcm", secret, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

export class Store {
  private state: State = structuredClone(EMPTY);
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private path: string,
    private secret: Buffer,
  ) {}

  async load() {
    try {
      this.state = { ...structuredClone(EMPTY), ...(JSON.parse(await readFile(this.path, "utf8")) as State) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  /** Serialised writes, so two ticks never interleave on the file. */
  save(): Promise<void> {
    const snapshot = JSON.stringify(this.state);
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, this.path);
    });
    return this.writing;
  }

  agent(user: string): AgentRecord | undefined {
    return this.state.agents[user.toLowerCase()];
  }

  putAgent(user: `0x${string}`, agent: `0x${string}`, privateKey: `0x${string}`) {
    const rec: AgentRecord = { user, agent, sealed: seal(this.secret, privateKey), createdAt: Date.now(), approved: false };
    this.state.agents[user.toLowerCase()] = rec;
    return rec;
  }

  agentKey(user: string): `0x${string}` | null {
    const rec = this.agent(user);
    return rec ? (unseal(this.secret, rec.sealed) as `0x${string}`) : null;
  }

  positions(filter?: (p: Position) => boolean) {
    return filter ? this.state.positions.filter(filter) : this.state.positions;
  }

  addPosition(p: Position) {
    this.state.positions.push(p);
  }

  anchors(filter?: (a: AnchorRecord) => boolean) {
    return filter ? this.state.anchors.filter(filter) : this.state.anchors;
  }

  async addAnchor(rec: AnchorRecord, batchJson: string) {
    this.state.anchors.push(rec);
    // The batch is what the hash commits to; keep it so anyone can re-hash it.
    const path = join(dirname(this.path), "anchors", `${rec.hash}.json`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, batchJson);
  }

  /**
   * Everything the engine keeps, in one JSON: the state (agent keys stay sealed under
   * ENGINE_SECRET, so the backup is useless without it) and every anchored batch.
   */
  async backup(): Promise<{ v: 1; createdAt: number; state: unknown; batches: Record<string, string> }> {
    await this.save();
    const state = JSON.parse(await readFile(this.path, "utf8")) as unknown;
    const batches: Record<string, string> = {};
    for (const a of this.state.anchors) {
      const b = await this.readBatch(a.hash);
      if (b) batches[a.hash] = b;
    }
    return { v: 1, createdAt: Date.now(), state, batches };
  }

  async readBatch(hash: string): Promise<string | null> {
    if (!/^0x[0-9a-f]{64}$/.test(hash)) return null;
    try {
      return await readFile(join(dirname(this.path), "anchors", `${hash}.json`), "utf8");
    } catch {
      return null;
    }
  }

  /** The engine's Elysium wallet key, made on first use and kept sealed like the agent keys. */
  operatorKey(): `0x${string}` {
    if (!this.state.operator) {
      this.state.operator = seal(this.secret, generatePrivateKey());
      void this.save();
    }
    return unseal(this.secret, this.state.operator) as `0x${string}`;
  }

  tokenSettings(): TokenSettings | null {
    return this.state.token ?? null;
  }

  setTokenSettings(t: TokenSettings | null) {
    this.state.token = t;
    return this.save();
  }

  /** Accepts a signed request only if its nonce is newer than the last one seen. */
  takeNonce(user: string, nonce: number): boolean {
    const key = user.toLowerCase();
    if (nonce <= (this.state.lastNonce[key] ?? 0)) return false;
    this.state.lastNonce[key] = nonce;
    return true;
  }
}
