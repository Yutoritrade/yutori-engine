# yutori engine

Options on Hyperliquid, built from perps.

A trader picks a market, call or put, a strike, a number of days and the most
they are willing to lose. The engine holds a perp in the trader's own
Hyperliquid account sized by the option's delta, resizes it as price moves, and
closes it at the floor, at expiry or on request. Every decision is logged,
hashed and anchored on Elysium so anyone can check the record.

The engine runs on $YTR: work is prepaid as fuel and burned by the hour. Stakers
back Hard Floor (a gap past a trader's floor is paid back from the pool) and
earn its premiums, half of every flywheel buyback and the token's creator fees
in HYPE.

## Layout

| Path | What |
| --- | --- |
| `src/engine/` | The engine: decisions, Hyperliquid orders, sealed agent keys, HTTP API, Elysium anchoring, token hooks |
| `src/` (rest) | Option math (Black–Scholes, delta) and a replication backtest |
| `test/` | Unit tests for the engine core, the runner and the tokenomics |
| `contracts/` | Solidity: staking vault, fuel tank, flywheel, creator-fee reward stream, with tests |
| `scripts/` | Smoke test, account check, on-chain deployment check, explorer verification, flywheel round, market probes, a multisig rehearsal on a fork |

## How a position works

1. The trader's wallet signs the request (EIP-191). The engine checks the
   signature, a one-time nonce, the limits, the fuel balance and the free
   margin on Hyperliquid.
2. If Hard Floor is on, its premium (2% of the budget, in $YTR) moves from the
   trader's fuel into the staking pool.
3. The option is priced with Black–Scholes on market implied volatility plus a
   tier-based cushion. Budget ÷ premium per unit = units controlled.
4. Every 5 seconds the engine compares the option's delta to the perp it holds
   and resizes when they differ by more than 5% of the units.
5. It closes when the result reaches 97% of the budget (the rest is room for
   the closing fill), at expiry, or when the trader closes.
6. In isolated margin, the engine keeps the position's margin at the whole
   budget plus maintenance, so the floor always comes before a liquidation.
   If Hyperliquid closes the perp anyway, the option is closed, never reopened.
7. Resizes smaller than Hyperliquid's $10 minimum order wait until the gap is
   worth an order.
8. Orders go through a per-wallet Hyperliquid agent key. Agent keys can trade
   but cannot withdraw; Hyperliquid enforces that. Keys are stored sealed with
   AES-GCM under `ENGINE_SECRET`.

## The record on Elysium

Every open, resize and close is written to a log. Every 10 minutes, and on
every close, the new entries become a batch in canonical JSON. The batch's
keccak256 goes on Elysium as transaction data: `"yut1"` followed by the 32-byte
hash. The batch itself is served at `GET /anchors/<hash>`, so anyone can
download it, hash it and match it to the transaction.

## Run locally

```sh
npm install
npm test                 # unit tests
npm run engine:smoke     # end to end in paper mode on live prices
npm run engine           # engine, paper mode, :4100
```

Paper mode needs no keys: it trades against live Hyperliquid prices and books
fills locally.

Contracts:

```sh
cd contracts
npm install
npx hardhat test
```

## Environment

Copy `.env.example` to `.env.<network>`; those files are git-ignored. The full
list with defaults is at the top of `src/engine/main.ts`.

| Variable | Meaning |
| --- | --- |
| `ENGINE_NETWORK` | `paper` (default), `testnet`, `mainnet` |
| `ENGINE_SECRET` | 64 hex chars, seals agent keys. Required off paper. Never change it while keys are stored. |
| `ENGINE_ALLOW_MAINNET=1` | Required in addition to `ENGINE_NETWORK=mainnet` |
| `ENGINE_ALLOWED_USERS` / `ENGINE_OPEN=1` | Mainnet needs an allowlist, or an explicit choice to open it to every wallet |
| `ENGINE_MAX_BUDGET` | Per-position cap in USD (mainnet default 20) |
| `ENGINE_BUILDER_ADDRESS` / `ENGINE_BUILDER_FEE` | Builder code and fee in tenths of a bp (50 = 0.05%). Hyperliquid requires the builder to hold 100 USDC in its perps account. |
| `ENGINE_ADMIN` | The one wallet that may use the admin API |
| `ENGINE_ORIGIN` | Allowed site origins, for CORS |
| `ELYSIUM_ANCHOR_KEY` | Optional anchor wallet; on mainnet the engine's own sealed wallet is used when it is not set |

## Guards

- One open at a time per wallet, and one yutori position per coin per account.
- Ticks, opens and closes run strictly one after another.
- Reads that reach Hyperliquid or Elysium are cached, and each client IP is
  rate-limited, so polling cannot get the engine's own IP throttled.
- Only an empty fuel tank closes a position for fuel; an RPC error is retried.

## Controls while it runs

| File in `data/` | Effect |
| --- | --- |
| `PAUSE-<network>` | No new positions; open ones keep running |
| `CLOSE-ALL-<network>` | Every open position is closed on the next tick |

The same switches are available through the admin API.

## Deploy

```sh
docker build -t yutori-engine .
docker run -d --name yutori-engine --restart unless-stopped -p 4100:4100 \
  --env-file .env.mainnet -v yutori-data:/app/data yutori-engine
```

Put it behind HTTPS. Back up the data volume: it holds the sealed agent keys,
positions and anchor batches.

## Live contracts (Elysium mainnet, chain 99901)

| Contract | Address |
| --- | --- |
| $YTR | `0x5ebd8efb0ff0387702365ec0baccda20621f54eb` |
| Staking vault | `0xad81960c747ba6b0e5fd604bb16439547e382bcf` |
| Fuel tank | `0x18bff1c4fecb4f8d5e853e4a65bf37643a7a3754` |
| Flywheel | `0x1ff08a7f1fb792b11dec1dbac5ea07128141a3f6` |
| Creator-fee reserve | `0xb9226bf71092396a95183a88b32c50a482ad04f3` |

All four protocol contracts are verified on the Elysium explorer. To check the
live wiring yourself: `ENGINE_URL=https://<engine> npm run token:check`.
