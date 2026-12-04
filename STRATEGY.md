# Strategy: Regime-Adaptive Basket Momentum & Drawdown Shield

## 1. Objective & Market Constraints
- **Scoring objective:** `score = floor(F * (1 - D))`, where `F` is final BTC (`pBTC`) after closing all positions and `D` is worst peak-to-trough equity drawdown across the 288-step (72-hour, 15-minute bar) window.
- **Friction & execution:** Every `buy` and `sell` order (`pct` integer `20..100` of total holdings `E`) executes at the next candle's `open` with a `0.30%` (`9970/10000`) fee per side (`~0.60%` round-trip hurdle). Pending buys lock BTC immediately against subsequent buys on the same step, and pending sells do not unlock BTC until filled at `t+1` open.
- **Bar:** At least 1 filled trade (`trades >= 1`) is required to rank among prize-eligible entries.

## 2. Why Single-Asset / High-Frequency Signals Bleed Out-of-Sample
- The Solana DEX pool recordings (`cbBTC/USDC` every 2s vs `WETH/SOL`, `SOL/USDC`, `RAY/USDC` every 10s) introduce negative lag-1 autocorrelation (`-0.12` to `-0.16`) on `ETH/BTC` and `SOL/BTC` and swap-fee deadband noise on `RAY/BTC`.
- Chasing isolated single-asset spikes or low-volatility fluctuations (`sigma < 0.23%`) produces repeated whipsaws whose `0.60%` round-trip fee drag destroys both `F` and `(1 - D)`.

## 3. Causal 4-Pillar Architecture (`main.ts`)
1. **Exact `BigInt` Shadow Ledger:**
   - Mirrors the grading engine's `10^-12 pBTC` integer arithmetic, pending buy reservations, pending sell bounds, `no_candle` gap expiration (`t - decidedAt !== 900_000`), and live portfolio drawdown `ddFrac`.
2. **Equal-Weight Altcoin Basket Regime Filter:**
   - Aggregates causal step-by-step log returns across `ETH`, `SOL`, and `RAY` into a composite altcoin-vs-BTC basket index (`basketIndex`) with fast (`10`-bar) and slow (`36`-bar) EMAs plus 16-bar Kaufman Efficiency Ratio (`ER16`).
   - Cancels idiosyncratic 10s DEX pool jitter by `~1.73x`, cleanly separating true broad altcoin-vs-BTC risk-on impulses from sideways chop or bear market dead-cat bounces.
3. **Volatility- & Fee-Gated Entry + Trend Continuation:**
   - **Macro Gate:** Requires `liveBasket > basketEmaSlow` and `liveBasket > basketEmaFast * 0.9999`, broad participation (`>= 2` assets above slow and medium EMAs), and sufficient realized volatility (`avgVol >= 0.00235`) so expected trend excursion clears `0.60%` round-trip fees.
   - **Primary Impulse Trigger:** `12`-bar basket return `>= 1.55%`, `24`-bar basket return `>= 1.70%`, and `ER16 >= 0.38`, paired with individual asset EMA alignment (`close > emaFast > emaMed`, `close > emaSlow`).
   - **Bull Continuation Trigger:** When an established bull regime persists (`bRet24 >= 2.9%`), permits controlled entry/re-entry on confirming assets (`r12 > 0.5%`, `close > emaFast > emaMed`) with a `6`-bar per-asset cooldown after full exit.
   - **Dynamic Conviction Sizing (`20..100` integer `pct`):** Base `32%` per asset (up to `3` assets, `~96%` max deployment), scaling to `35%` when all 3 assets align with `ER12 >= 0.40`, and throttling by `0.7x` if portfolio drawdown exceeds `1.5%` (halting new entries above `3.5%` drawdown).
4. **Drawdown-First Exit & Compliance Guard:**
   - **Hard Stop-Loss:** Exit `100%` if return from entry falls below `-max(1.8%, 3.8 * volEwma)`.
   - **Ratcheting Profit-Lock Trailing Stop:** Armed once unrealized gain exceeds `2.7%`; base trail `max(2.2%, 4.0 * volEwma)` tightens to `1.6%` above `+5.6%` gain and `1.1%` above `+8.6%` gain, modulated `1.06x` during accelerating basket uptrends and `0.90x` when short-term basket momentum rolls over.
   - **Regime-Flip Exit:** After `>= 8` bars held, exits if 24-bar basket return drops below `-1.0%` and the asset loses `emaMed`.
   - **Minimum Trade Guard (`trades >= 1`):** If zero trades have filled by bar `252..278`, executes one minimum-size `20%` round-trip (`buy 20` then `sell 100`) to guarantee constraint compliance in prolonged bear/chop markets without sacrificing drawdown.

## 4. Validation Summary
- **Determinism & Speed:** `100%` deterministic byte-for-byte across twin executions (`L1 regrade reproduced`), completing 864 lockstep messages in `< 0.25s` (well within the `300s` budget and `5s` exit window).
- **Out-of-Sample & Synthetic Stress Verification:** Tested across Dev (`288` bars), Dev Walk-Forward Half-Splits (`H1` pure chop `0..143`, `H2` rally `144..287`) and 3-way splits, plus 120 Monte Carlo paths spanning `Bull`, `Bear`, `PureChop`, `LowVolChop`, `CrashV`, and `LeadLagRotation`.
