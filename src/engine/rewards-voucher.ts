// The engine's voucher for YutoriRewards.claim: an EIP-712 signature by the pool's signer (the
// engine's Elysium wallet) that `account` has earned `total` HYPE in all, all its stations together;
// before `deadline` the pool pays it what that adds to what it already took.

import type { LocalAccount } from "viem";

export type Hex = `0x${string}`;

export const CLAIM_TYPES = {
  Claim: [
    { name: "account", type: "address" },
    { name: "total", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const domain = (pool: Hex, chainId: number) => ({ name: "YutoriRewards", version: "2", chainId, verifyingContract: pool }) as const;

export function signVoucher(signer: LocalAccount, pool: Hex, chainId: number, account: Hex, total: bigint, deadline: bigint) {
  return signer.signTypedData({ domain: domain(pool, chainId), types: CLAIM_TYPES, primaryType: "Claim", message: { account, total, deadline } });
}
