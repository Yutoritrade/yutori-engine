// Every request that acts for a user carries that user's wallet signature
// (EIP-191 personal_sign) over a fixed text, so nobody can open or close a
// position for an address they do not control. The nonce is a millisecond
// timestamp: it must be recent and newer than the last one the engine saw.

import { verifyMessage } from "viem";

export const MAX_SKEW_MS = 5 * 60_000;

export function requestText(action: string, user: string, payload: unknown, nonce: number): string {
  return [
    "yutori engine request",
    `action: ${action}`,
    `user: ${user.toLowerCase()}`,
    `payload: ${JSON.stringify(payload ?? {})}`,
    `nonce: ${nonce}`,
  ].join("\n");
}

export interface Signed<T> {
  user: `0x${string}`;
  payload: T;
  nonce: number;
  signature: `0x${string}`;
}

export async function verifyRequest<T>(
  action: string,
  req: Signed<T>,
  now: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(req.user)) return { ok: false, reason: "bad user address" };
  if (!Number.isSafeInteger(req.nonce) || Math.abs(now - req.nonce) > MAX_SKEW_MS) {
    return { ok: false, reason: "nonce is not a recent timestamp" };
  }
  const valid = await verifyMessage({
    address: req.user,
    message: requestText(action, req.user, req.payload, req.nonce),
    signature: req.signature,
  }).catch(() => false);
  return valid ? { ok: true } : { ok: false, reason: "signature does not match the user" };
}
