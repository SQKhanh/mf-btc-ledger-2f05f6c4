# Strategy: Kaufman ER Choppiness Shield, CPPI Cushion-Scaled Sizing & Chandelier Rotation (`v3`)

## 1. Objective & Market Constraints
- **Scoring objective:** `score = floor(F * (1 - D))`, where `F` is final BTC (`pBTC`, `10^-12 BTC`) after liquidating open positions and `D` is worst peak-to-trough equity drawdown across the 288-step (72-hour, 15-minute candle) window.
- **Friction & execution:** Every `buy` and `sell` order (`pct` integer `20..100` of total holdings `E`) executes at the next candle's `open` with a `0.30%` (`9970/10000`) fee per side (`~0.60%` round-trip hurdle). Orders emitted on the final step (`elapsed >= 287`) are suppressed since they cannot fill.
- **Compliance constraint:** At least `1` filled trade (`trades >= 1`) is required to qualify for prize-eligible leaderboard places.

## 2. Microstructure & Intra-Step Arrival Alignment
- **Close/open-only DEX signal purity:** Because `high` and `low` in the feed are widened extreme ratios between altcoin USD samples (10s) and `cbBTC/USDC` (2s) across Orca/Raydium pools, `v3` computes all trend, Kaufman Efficiency Ratio (`ER`), lag-1 autocorrelation, and candle body bias indicators strictly from realized `close` and `open` prices — zero reliance on asynchronous `high`/`low` flash wicks.
- **Negative vs. positive serial correlation:** `ETH/BTC` and `SOL/BTC` carry negative lag-1 autocorrelation (`-0.12` to `-0.16`), whereas `RAY/BTC` has positive persistence (`+0.081`) with wider 15m volatility (`0.458%`), requiring wider volatility-scaled Chandelier stops and disciplined fee-hurdle filtering against noisy two-way chop.
- **Fixed arrival sequence (`ETH -> SOL -> RAY`):** Cross-sectional scoring projects un-updated peers within step `t` via the live composite return `curAvg`, tracks distinct active symbols accurately across holdings and pending orders, and reserves capital for higher-ranked assets arriving later in the step.

## 3. Causal `v3` Quant Architecture (`repo/main.ts`)
1. **Exact `BigInt` Shadow Ledger & Final-Step Rejection Guard:**
   - Tracks `btcBalance`, `holdings`, `peakEquity`, pending buy reservations, `no_candle` expirations, quantity-weighted average entry (`entryPrice`), initial entry (`initialEntryPrice`), and `scaleCount` per position.
   - Suppresses unfillable `elapsed >= 287` signals and excess-reserve/zero-quantity orders so `rejected === 0`.
2. **Kaufman Efficiency Ratio (`ER_8`, `ER_16`, `ER_36`), Body Bias & Choppiness/Autocorrelation Shield:**
   - Computes basket efficiency (`calcBasketEr` over `8`, `10`, `16`, `36` bars), projected per-asset efficiency (`calcProjectedEr` over `8`, `16` bars), 8-bar open-close directional body bias (`bodyBias8 >= 0.14`), 40-bar `bMed` crossing count (`bCross40`), and 20-bar lag-1 return autocorrelation (`calcLag1Autocorr` on basket and asset).
   - **Coiled Tight Squeeze Exemption (`tightSqueeze`):** Identifies compressed 12-hour volatility squeezes (`preSpan48 <= 1.9%`, `bEr8 >= 0.70`, `maxCoinEr8 >= 0.85`) so clean coiled breakouts deploy full size immediately.
   - **Choppiness & Drawdown-Debt Gate (`isChoppyHistory`, `inDrawdownDebt`):** Blocks false breakouts when `bEr36 < 0.27` with `>= 3` medium-EMA crossings or when both basket (`< -0.18`) and asset (`< -0.15`) lag-1 autocorrelations confirm mean-reverting chop (`bEr16 < 0.44`), and restricts stacking losses after `>= 2` fills when `curDd >= 0.5%` or `portGain <= -0.2%`.
   - **Rolling Acute Crash Washout (`washoutLookback = 76`):** Anchors `Washout Reclaim` and `V-Reversal Thrust` to the rolling 76-bar local basket peak instead of a stale session-wide peak, eliminating false reclaim triggers in multi-day sideways ranges.
3. **CPPI Cushion-Scaled Sizing, Co-Leader Confirmation Join & Scale-In:**
   - **Zero-cushion probe mode (`equity < 1.006 BTC`):** Deploys a single conservative `30%` leader probe (dropping to `24%` if `curDd >= 0.5%`) and holds Slot #2 until portfolio equity builds a positive cushion, bounding immediate reversal + `0.6%` round-trip drawdown to `< 1.0%`.
   - **Confirmed Cushion Full Deployment & Scale-In (`equity >= 1.006 BTC`, `curDd < 0.9%`):** Unlocks `coLeaderJoin` (`40%` Co-Leader #2) and single-pass `scaleCount === 0` top-ups up to `58% / 40%` (`98%` max exposure) while reserving `>= 40%` cash room when `activeCnt === 1`.
4. **Asset-Adaptive Chandelier Shield, Climax Harvest & Profit-Shield Trim:**
   - Uses volatility-scaled hard stops (`RAY: max(2.4%, 4.8 * vol)` vs `ETH/SOL: max(1.9%, 4.2 * vol)`), wide Chandelier trails (`RAY: max(4.8%, 8.8 * vol)` vs `ETH/SOL: max(3.8%, 7.4 * vol)`), `0.980 * emaMacro` protection for the 48-bar structural leader, `Vertical Climax` harvesting (`pkGain0 >= 7.0%`, `r18 >= 6.6%`), and single `24%` Profit-Shield trims (`portGain >= 7.2%`, `gain0 >= 8.8%`).
5. **True 1-Bar Calm Lowest-Volatility Compliance Guard (`trades >= 1`):**
   - If `filledTrades === 0` in `elapsed 260..283`, waits for a calm low-return bar (`|logRet| <= 0.65 * volEwma` or late cutoff `elapsed >= 278`) in the lowest-`volEwma` asset, buys `20%`, and exits at `heldBars >= 0` (the very next step's open = 1 single 15m candle).

## 4. Validation Summary
- **Determinism & Latency:** `100%` byte-for-byte deterministic across twin `makefun grade-local --driver process` runs (`< 0.3s` per 864-line replay).
- **Multi-Suite Verification:** Verified across Dev (`288` bars), Dev Walk-Forward Half/Tri-Splits (`H1..H2`, `T1..T3`), 6 synthetic stress scenarios (`src/sim_suite.mjs`), `140` real-process Monte Carlo paths (`src/mc_v2_suite.mjs`, `20 seeds × 7 regimes`), and `300` expanded real-process paths (`src/mc_v3_suite.mjs`, `30 seeds × 10 regimes` including randomized chop phase, GARCH clustering, flash-wicks, and mid-window regime switches).
