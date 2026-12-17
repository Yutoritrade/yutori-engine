// Every transaction the engine itself signs on Elysium, by hash. The sentinel compares the engine
// wallet's history on chain against this list: a transaction from that wallet that is not here was
// signed by someone else holding the key.

const sent = new Map<string, number>();
const KEEP_MS = 3 * 86_400_000;

export function noteSent(hash: string, now = Date.now()) {
  sent.set(hash.toLowerCase(), now);
  if (sent.size > 20_000) for (const [h, t] of sent) if (now - t > KEEP_MS) sent.delete(h);
}

export function wasSent(hash: string) {
  return sent.has(hash.toLowerCase());
}
