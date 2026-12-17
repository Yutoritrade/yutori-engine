// The cover guard's queue on Elysium. The guard no longer pays a cover when the engine asks: it
// queues it, and anyone may pay it out (`execute`) once its 12-hour delay has passed, unless the
// Safe stops the guard first. The engine pays out its own queued covers once ready, and reads the
// guard's logs every pass: a cover queued by a transaction the engine did not send means someone
// else holds the engine's key, and the Safe has those 12 hours to stop it.
//
// Runs inside the engine's trading lock with the other Elysium steps. The log scan reads only, so
// it runs first in the pass and outside its send budget (`scan`); payouts send, within it (`payOut`).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { budgetLeft, chainBudget, receiptWait, rpcReason, type ChainBudget, type OwnCover } from "./onchain.js";
import { wasSent } from "./sent.js";
import type { GuardEvent } from "./token.js";

export interface GuardToken {
  guardLogs(from: bigint | null, maxBlocks?: number): Promise<{ guard: `0x${string}`; from: bigint; to: bigint; head?: bigint; events: GuardEvent[] }>;
  executeCover(id: string, waitMs?: number): Promise<{ hash: string; paid?: number; dropped?: boolean }>;
}

/** A guard event with the guard it came from (queue ids start over on a new guard). */
export type SeenEvent = GuardEvent & { guard?: string };

interface Waiting {
  ref: string;
  to: string;
  amount: number;
  /** ms */
  readyAt: number;
  tx: string;
  /** An execute that went out without its receipt seen: tried again after a minute (a second one reverts `Gone`). */
  triedAt?: number;
}

interface QueueState {
  guard?: string;
  /** The next block to read the guard's logs from. */
  cursor?: string;
  /** The engine's own queued covers not yet paid out, by queue id. */
  waiting: Record<string, Waiting>;
  /** Foreign queue ids already reported. */
  alerted: string[];
  /** Ids found gone on execute (paid out or dropped by anyone): not taken back into `waiting`. */
  gone?: string[];
}

/** Blocks read per pass at most; a backlog is caught up over the next passes. */
const SCAN_BLOCKS = 2_000;
/** The scan not at the chain's head for this long: covers queued with a stolen key could go unseen. */
export const SCAN_LAG_MS = 10 * 60_000;
/** At the chain's head, the next scan waits this long: the public RPC counts every request, and a queued cover waits 12 hours. */
export const SCAN_EVERY_MS = 60_000;
/** The scan failing for this long is worth a word; one failed read is made up for by the next pass. */
const SCAN_FAIL_MS = 3 * 60_000;
/** Queue ids the site's Safe page is given, at most. */
export const MAX_OWN_IDS = 1_000;
/** Paid or dropped covers stay on that list this long. */
export const OWN_IDS_KEEP_MS = 7 * 86_400_000;

/**
 * Every queue id on `guard` the engine queued itself: those waiting, and those paid or dropped in
 * the last week. The site's Safe page flags any other id as foreign. The newest first past the cap.
 */
export function ownQueueIds(guard: string | null, waiting: string[], known: OwnCover[], now: number): string[] {
  const ids = new Map<string, number>();
  for (const id of waiting) ids.set(id, Number.POSITIVE_INFINITY);
  for (const q of known) {
    if (guard && q.guard && q.guard.toLowerCase() !== guard.toLowerCase()) continue;
    const ended = q.paid !== undefined || q.dropped;
    const at = q.paidAt ?? q.droppedAt ?? q.readyAt;
    if (ended && now - at > OWN_IDS_KEEP_MS) continue;
    ids.set(q.id, Math.max(ids.get(q.id) ?? 0, ended ? at : Number.POSITIVE_INFINITY));
  }
  return [...ids]
    .sort((a, b) => b[1] - a[1] || Number(b[0]) - Number(a[0]))
    .slice(0, MAX_OWN_IDS)
    .map(([id]) => id)
    .sort((a, b) => Number(a) - Number(b));
}

export class CoverQueue {
  private state: QueueState = { waiting: {}, alerted: [] };
  /** Separate throttles: a failing payout never hides a failing scan, nor the other way round. */
  private scanAlertAt = 0;
  private payAlertAt = 0;
  /** No scan before this. */
  private nextScanAt = 0;
  /** Since when every scan has failed (undefined: the last one went through). */
  private failingSince?: number;
  private lagAlertAt = 0;
  /** When the scan last reached the chain's head (from the first scan on). */
  private caughtUpAt?: number;

  constructor(
    private readonly opts: {
      token: () => GuardToken | null;
      /** Whether a queued cover is the engine's own (a cover transaction it sent, or a queue id it holds). */
      owns: (ev: SeenEvent) => boolean;
      /** Tells the cover's owner (Hard Floor entry or position) what became of it. */
      settled: (ev: SeenEvent, now: number) => void;
      /** A new guard: its owners drop what the old one still held queued, so it is owed again. */
      guardChanged?: (guard: string, now: number) => void;
      /** Covers the owners know they queued and are not yet paid or dropped: paid out even if the scan missed them. */
      known?: () => OwnCover[];
      file?: string;
      alert?: (text: string) => void;
      log?: (line: string) => void;
    },
  ) {
    if (opts.file && existsSync(opts.file)) {
      try {
        this.state = { ...this.state, ...(JSON.parse(readFileSync(opts.file, "utf8")) as Partial<QueueState>) };
      } catch (e) {
        renameSync(opts.file, `${opts.file}.broken-${Date.now()}`);
        opts.alert?.(`cover queue state file unreadable, kept aside and started over: ${(e as Error).message}`);
      }
    }
  }

  private log(line: string) {
    (this.opts.log ?? console.log)(`[cover queue ${new Date().toISOString()}] ${line}`);
  }

  private save() {
    if (!this.opts.file) return;
    writeFileSync(`${this.opts.file}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.opts.file}.tmp`, this.opts.file);
  }

  /** The engine's own covers still waiting to be paid out. */
  list() {
    return Object.entries(this.state.waiting).map(([id, w]) => ({ id, ...w }));
  }

  /** The guard the queue reads (null before its first scan). */
  get guard(): string | null {
    return this.state.guard ?? null;
  }

  /** Both halves of a pass: the scan, then the payouts. */
  async tick(now: number, budget: ChainBudget = chainBudget()) {
    await this.scan(now);
    await this.payOut(now, budget);
  }

  /** Reads the guard's logs from where the last scan stopped. Read-only: never held back by the pass's sends. */
  async scan(now: number) {
    const token = this.opts.token();
    if (!token || now < this.nextScanAt) return;
    this.caughtUpAt ??= now;
    try {
      const r = await token.guardLogs(this.state.cursor === undefined ? null : BigInt(this.state.cursor), SCAN_BLOCKS);
      this.failingSince = undefined;
      if (this.state.guard && this.state.guard.toLowerCase() !== r.guard.toLowerCase()) {
        // A new guard: its queue ids start over. The old one's queued covers can no longer be paid
        // through the vault, so their owners drop them and owe them again. The scan goes on from
        // the same block, now on the new guard, and what it just read is processed below.
        this.log(`the guard is now ${r.guard} (was ${this.state.guard}); ${Object.keys(this.state.waiting).length} cover(s) left on the old one`);
        this.state.waiting = {};
        this.state.alerted = [];
        this.state.gone = [];
        this.state.guard = r.guard;
        this.opts.guardChanged?.(r.guard, now);
      }
      this.state.guard = r.guard;
      for (const ev of r.events) this.seen({ ...ev, guard: r.guard }, now);
      this.state.cursor = (r.to + 1n).toString();
      if (r.head === undefined || r.to >= r.head) {
        this.caughtUpAt = now;
        this.nextScanAt = now + SCAN_EVERY_MS;
      }
    } catch (e) {
      // The queue still pays out what it knows; the scan picks up where it was next pass.
      if (this.failingSince === undefined) this.log(`reading the guard's logs failed, read again next pass: ${rpcReason(e)}`);
      this.failingSince ??= now;
      if (now - this.failingSince >= SCAN_FAIL_MS && now - this.scanAlertAt > 3_600_000) {
        this.scanAlertAt = now;
        this.opts.alert?.(`cover queue: reading the guard's logs has failed for ${Math.round((now - this.failingSince) / 60_000)} min: ${rpcReason(e)}`);
      }
    }
    if (now - this.caughtUpAt > SCAN_LAG_MS && now - this.lagAlertAt > 3_600_000) {
      this.lagAlertAt = now;
      this.opts.alert?.(`SECURITY: the cover guard's log scan has been behind the chain's head for ${Math.round((now - this.caughtUpAt) / 60_000)} min: a cover queued with a stolen engine key could go unseen. Check the guard's queue by hand (the site's Safe page).`);
    }
    this.save();
  }

  /** Pays out the engine's own covers that are ready, within the pass's budget. */
  async payOut(now: number, budget: ChainBudget = chainBudget()) {
    const token = this.opts.token();
    if (!token) return;
    // What the owners know they queued, also when the scan never saw it (a lost cursor, a first run).
    if (this.state.guard && this.opts.known) {
      const gone = new Set(this.state.gone ?? []);
      for (const q of this.opts.known()) {
        if (q.paid !== undefined || q.dropped || gone.has(q.id) || this.state.waiting[q.id]) continue;
        if (q.guard && q.guard.toLowerCase() !== this.state.guard.toLowerCase()) continue;
        this.state.waiting[q.id] = { ref: q.ref, to: q.to, amount: q.amount, readyAt: q.readyAt, tx: q.tx ?? "" };
      }
    }
    if (budgetLeft(budget) <= 0) return this.save();
    const ready = Object.entries(this.state.waiting)
      .filter(([, w]) => w.readyAt <= now && now - (w.triedAt ?? 0) >= 60_000)
      .sort((a, b) => a[1].readyAt - b[1].readyAt);
    for (const [id, w] of ready) {
      if (budgetLeft(budget) <= 0) break;
      budget.sends--;
      try {
        const x = await token.executeCover(id, receiptWait(budget));
        this.forget(id);
        const ev: GuardEvent = x.dropped
          ? { kind: "dropped", id, ref: w.ref as `0x${string}`, amount: w.amount, tx: x.hash as `0x${string}` }
          : { kind: "paid", id, ref: w.ref as `0x${string}`, amount: x.paid ?? w.amount, tx: x.hash as `0x${string}` };
        this.opts.settled({ ...ev, guard: this.state.guard }, now);
        this.log(`cover #${id} ${ev.kind} ${ev.amount.toFixed(4)} $YTR (${x.hash})`);
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        // Paid out already (anyone may): its CoverPaid or CoverDropped log says how.
        if (/\bGone\b/.test(msg)) this.forget(id);
        else w.triedAt = now;
        if (!/\bGone\b|\bNotReady\b|sentHash|receipt not seen|out of time/.test(msg) && now - this.payAlertAt > 3_600_000) {
          this.payAlertAt = now;
          this.opts.alert?.(`cover queue: paying out cover #${id} failed: ${msg.split("\n")[0]}`);
        }
      }
    }
    this.save();
  }

  /** Off the waiting list for good on this guard. */
  private forget(id: string) {
    delete this.state.waiting[id];
    const gone = (this.state.gone ??= []);
    if (!gone.includes(id)) gone.push(id);
    if (gone.length > 1_000) gone.splice(0, gone.length - 1_000);
  }

  private seen(ev: SeenEvent, now: number) {
    if (ev.kind === "queued") {
      if (wasSent(ev.tx) || this.opts.owns(ev)) {
        if (!(this.state.gone ?? []).includes(ev.id)) this.state.waiting[ev.id] ??= { ref: ev.ref, to: ev.to, amount: ev.amount, readyAt: ev.readyAt, tx: ev.tx };
        this.opts.settled(ev, now);
        return;
      }
      // Only the engine's wallet can queue a cover: one it did not send means its key is used elsewhere.
      if (this.state.alerted.includes(ev.id)) return;
      this.state.alerted.push(ev.id);
      if (this.state.alerted.length > 500) this.state.alerted.splice(0, this.state.alerted.length - 500);
      this.opts.alert?.(
        `SECURITY: the cover guard queued cover #${ev.id} of ${ev.amount.toFixed(4)} $YTR to ${ev.to} (ref ${ev.ref}, tx ${ev.tx}) that this engine did not send. Someone else is using the engine key. It can be paid out from ${new Date(ev.readyAt).toISOString()}: stop the guard from the Safe before then.`,
      );
      return;
    }
    // Paid out or dropped, by the engine or anyone else.
    this.forget(ev.id);
    this.opts.settled(ev, now);
  }
}
