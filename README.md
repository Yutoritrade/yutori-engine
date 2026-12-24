# yutori engine

Options on Hyperliquid, built from perps. You set the most you can lose.

The options book is a contract on HyperEVM. Each option runs in its own
Hyperliquid account that only the contract trades and only the option's owner
withdraws from. The engine is the keeper: it calls the contract to hedge by the
option's delta and to close at the floor, at take profit or at expiry. Anyone
can call the same keeper functions; the engine is just the one that always does.

The engine's work is prepaid as fuel on Elysium, in $YTR or in USDC, and what it
uses is burned. Stakers back Hard Floor (a gap past a trader's floor is paid back
from the pool) and earn its premiums, flywheel buybacks and part of the token's
creator fees in HYPE.

User docs: [yutori.trade/docs](https://yutori.trade/docs).

## Layout

| Path | What |
| --- | --- |
| `contracts/contracts/onchain/` | The core on HyperEVM: the options book, shapes (spreads and other payoffs), gifts, pricing and hedge modules |
| `contracts/contracts/` (rest) | $YTR on Elysium: fuel in $YTR or USDC, staking vault, cover guard, rewards, flywheel, buy and burn, owner and timelock |
| `contracts/contracts/elysium/` | Call options on Elysium tokens, hedged in Elysium's own pools |
| `contracts/deployments/` | Deployed addresses (see below) |
| `contracts/test/`, `contracts/scripts/` | Contract tests, deploy scripts, fork rehearsals |
| `src/engine/` | The engine: keeper of the books, fuel, rewards, referrals, buyback, alerts, HTTP API |
| `src/` (rest) | Option math (Black–Scholes, greeks) and a replication backtest |
| `test/` | Engine unit tests |
| `scripts/` | Smoke test, on-chain checks, end-to-end runs on a local chain |

The parts about paper mode, agent keys and the builder fee are the earlier
off-chain mode. It is closed to new positions; the code stays for its history.

## How an option works

1. The trader opens on the book contract with USDC: market, call or put (or a
   shape), strike, expiry and budget, the most they can lose.
2. The pricing module quotes the premium from realized volatility with a
   cushion; budget ÷ premium per unit = units controlled.
3. The contract opens a dedicated Hyperliquid account for the option. Only the
   book can trade in it and only the owner can withdraw from it.
4. The keeper calls `rebalance` when the option's delta and the perp it holds
   drift past a band, and `close` at the floor, at take profit or at expiry.
5. If Hard Floor is on, a gap past the floor is paid back from the staking pool,
   through a cover guard that caps what can leave the pool in a day.

## Run locally

```sh
npm install
npm test                 # engine unit tests
npm run engine:smoke     # end to end in paper mode on live prices
npm run engine           # engine, paper mode, :4100
```

Contracts:

```sh
cd contracts
npm install
npx hardhat test
```

Fork rehearsals need an RPC: `HYPEREVM_RPC=<url>` for HyperEVM, `ELYSIUM_RPC`
for Elysium (defaults to the public one).

## Engine environment

Copy `.env.example` to `.env.<network>`; those files are git-ignored. The full
list with defaults is at the top of `src/engine/main.ts`.

| Variable | Meaning |
| --- | --- |
| `ENGINE_NETWORK` | `paper` (default), `testnet`, `mainnet` |
| `ENGINE_SECRET` | 64 hex chars. Required off paper. Never change it while keys are stored. |
| `ENGINE_ALLOW_MAINNET=1` | Required in addition to `ENGINE_NETWORK=mainnet` |
| `ENGINE_ORIGIN` | The site's origin, for CORS |
| `ENGINE_ALERT_WEBHOOK` | Discord or Slack webhook for alerts (optional) |
| `ELYSIUM_ANCHOR_KEY` | Wallet with a little HYPE on Elysium for anchoring |
| `ELYSIUM_KEEPER_KEY` | Keeper wallet for the Elysium book |

## Controls while it runs

| File | Effect |
| --- | --- |
| `data/PAUSE-<network>` | No new positions; open ones keep running |
| `data/CLOSE-ALL-<network>` | Every open position is closed on the next tick |

## Deploy

```sh
docker build -t yutori-engine .
docker run -d --name yutori-engine --restart unless-stopped -p 4100:4100 \
  --env-file .env.mainnet -v yutori-data:/app/data yutori-engine
```

Put it behind HTTPS and back up the data volume.

## Live contracts

### HyperEVM (chain 999)

| Contract | Address |
| --- | --- |
| Options book | `0xe0da4c2ef54f29c443c70358707c8eb1ebe527ae` |
| Pricing module | `0xb5b180a284c408d62334306d3086708cc4cba07b` |
| Hedge module | `0x65d9eff8d1678dee22f33f3fec5cddc4d819a6b6` |
| Gift factory | `0x446bb58dcc2915c873a305e9806ee0e03863ee4e` |
| Shapes book | `0x0de4fe168eb730da6c8eeea1c8f0a748471cc179` |
| Safe (owner of the options book) | `0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f` |

### Elysium (chain 99901)

| Contract | Address |
| --- | --- |
| $YTR | `0x5ebd8efb0ff0387702365ec0baccda20621f54eb` |
| Staking vault | `0xad81960c747ba6b0e5fd604bb16439547e382bcf` |
| Fuel ($YTR) | `0xbdfb54090704abe7c7649fbca3bd99e4dea22d12` |
| Fuel (USDC) | `0x8040b349bd52fc7107b1fc9a854d7e7192f6a42f` |
| Cover guard | `0xddac1057a4e6a3a055fbb47d1aa84292c9c43e00` |
| Flywheel | `0x1ff08a7f1fb792b11dec1dbac5ea07128141a3f6` |
| Creator-fee reward stream | `0xb9226bf71092396a95183a88b32c50a482ad04f3` |
| Owner contract | `0x99b8b47b8bfbc6e6bceebfdee4584e4f507be497` |
| Timelock | `0xfc1aa0231f6e7894ffca8e03db5e617d2f13aa51` |
| Safe | `0xb67Cc777265C7400f1f490d6733F781921fc0a00` |

The full records, with every module and earlier address, are in
`contracts/deployments/`.
