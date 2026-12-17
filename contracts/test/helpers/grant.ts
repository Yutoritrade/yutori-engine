// A trader's signed grant to the fuel tank (YutoriFuel.Authorization), signed the way the site has
// a wallet sign it: EIP-712 typed data whose domain has no chain id.
import { keccak256, toHex } from "viem";

export const AUTH_TYPES = {
  Authorization: [
    { name: "user", type: "address" },
    { name: "premium", type: "uint256" },
    { name: "reserve", type: "uint256" },
    { name: "burn", type: "uint256" },
    { name: "deadline", type: "uint64" },
    { name: "salt", type: "bytes32" },
  ],
} as const;

type Signer = { account: { address: `0x${string}` }; signTypedData: (args: never) => Promise<`0x${string}`> };
let n = 0;

/** Sign a grant for `who` and have anyone send it to the fuel tank. */
export async function signGrant(fuel: `0x${string}`, who: Signer, amounts: { premium?: bigint; reserve?: bigint; burn?: bigint }, deadline = 2n ** 63n) {
  const auth = {
    user: who.account.address,
    premium: amounts.premium ?? 0n,
    reserve: amounts.reserve ?? 0n,
    burn: amounts.burn ?? 0n,
    deadline,
    salt: keccak256(toHex(`grant-${Date.now()}-${n++}`)),
  };
  const signature = await who.signTypedData({
    account: who.account,
    domain: { name: "yutori fuel", version: "1", verifyingContract: fuel },
    types: AUTH_TYPES,
    primaryType: "Authorization",
    message: auth,
  } as never);
  return { auth, signature };
}

/** Sign and send a grant in one go (tests that only need the engine to be allowed to spend). */
export async function grant(fuelContract: { address: `0x${string}`; write: { authorize: (args: never, opts?: never) => Promise<unknown> } }, who: Signer, amounts: { premium?: bigint; reserve?: bigint; burn?: bigint }) {
  const { auth, signature } = await signGrant(fuelContract.address, who, amounts);
  await fuelContract.write.authorize([auth, signature] as never);
}
