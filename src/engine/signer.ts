// One queue per signing wallet. The engine's Elysium wallet sends fuel burns, Hard Floor premiums
// and covers, reserve drips and trade anchors, from different timers. Sent at the same moment,
// two of them pick the same nonce and one is refused ("nonce lower than the current nonce").
// Everything that signs with a wallet goes through here: one transaction, mined, then the next.

const queues = new Map<string, Promise<unknown>>();

export function serial<T>(signer: string, send: () => Promise<T>): Promise<T> {
  const key = signer.toLowerCase();
  const run = (queues.get(key) ?? Promise.resolve()).then(send, send);
  queues.set(
    key,
    run.catch(() => undefined),
  );
  return run;
}
