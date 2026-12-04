[![BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?ref=xp2qk1pz)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/SQKhanh/mf-btc-ledger-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?ref=xp2qk1pz)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/SQKhanh/mf-btc-ledger-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?ref=xp2qk1pz)

# BTC Ledger — Regime-Adaptive Relative Strength & Drawdown Shield

Causal 15-minute trading bot for [make.fun's BTC Ledger competition](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?ref=xp2qk1pz) on [make.fun](https://make.fun?ref=xp2qk1pz).

## Overview
- **Entrypoint:** [`main.ts`](./main.ts) (Node.js 22 native TypeScript, zero external dependencies, deterministic `agent-fun/btc-ledger/v1` stdin/stdout protocol).
- **Strategy Design:** [`STRATEGY.md`](./STRATEGY.md) — exact `BigInt` (`10^-12 pBTC`) shadow ledger, composite altcoin-vs-BTC basket regime & efficiency filtering, volatility/fee-hurdle gating, ratcheting profit-lock trailing stops, and drawdown-throttled sizing (`20..100` integer `pct`).

## Run Locally
```bash
node main.ts < candles.ndjson
```
