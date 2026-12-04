# Strategy: Synchronized Breadth Ignition, Leader-Concentrated Rotation & Chandelier Shield (`v2`)

## 1. Objective & Market Constraints
- **Scoring objective:** `score = floor(F * (1 - D))`, where `F` is final BTC (`pBTC`) after closing all positions and `D` is worst peak-to-trough equity drawdown across the 288-step (72-hour, 15-minute bar) window.
- **Friction & execution:** Every `buy` and `sell` order (`pct` integer `20..100` of total holdings `E`) executes at the next candle's `open` with a `0.30%` (`9970/10000`) fee per side (`~0.60%` round-trip hurdle). Pending buys lock BTC immediately against subsequent buys on the same step, and pending sells do not unlock BTC until filled at `t+1` open.
- **Compliance constraint:** At least 1 filled trade (`trades >= 1`) is required to rank among prize-eligible entries.

## 2. Microstructure & Intra-Step Order Insights
- **Solana DEX sampling & asset asymmetry:** The underlying pool recordings (`cbBTC/USDC` at 2s vs `WETH/SOL`, `SOL/USDC`, `RAY/USDC` at 10s) create negative lag-1 autocorrelation (`-0.12` to `-0.16`) on `ETH/BTC` and `SOL/BTC`, whereas `RAY/BTC` carries positive lag-1 persistence (`+0.081`) with wider 15-minute amplitude (`0.458%`). Tight fixed trailing stops trigger repeated premature shakeouts and `0.60%` fee churn.
- **Fixed lockstep arrival (`ETH -> SOL -> RAY`):** Because candles arrive sequentially within the same step `t`, naive cross-sectional ranking compares a freshly updated `ETH(t)` against stale `SOL(t-1)`/`RAY(t-1)` closes, and naive sequential buying lets a secondary asset consume cash needed for a higher-ranked `RAY` leader arriving later in the same step.

## 3. Causal 5-Pillar Architecture (`v2` in `main.ts`)
1. **Exact `BigInt` Shadow Ledger & Zero-Latency Order Book Tracking:**
   - Mirrors the grading engine's `10^-12 pBTC` integer arithmetic, pending buy reservations, pending sell bounds, `no_candle` gap expiration (`t - decidedAt !== 900_000`), and position mode metadata (`trend` vs `compliance`).
2. **BTC-Neutral Intra-Step Cross-Sectional Synchronization & Order-Independent Sizing:**
   - Projects un-updated peers within the current step `t` using the live composite return `curAvg` so all three assets are ranked on a synchronized timestamp basis.
   - Scores relative strength across macro EMA spread (`76`-bar), slow EMA spread (`42`-bar), `12`-bar momentum, and `16`-bar off-low impulse.
   - Concentrates up to `98%` into the top `2` non-submerged leaders (`58%` rank-1 / `40%` rank-2), reserving `58%` cash whenever a higher-ranked asset arrives later in the same step (`ETH -> SOL -> RAY`) and excluding submerged laggards (`myMacGap - bestMacGap < -1.6%` on breakouts).
3. **4-Gate Early Breadth Ignition & Washout Reclaim Engine:**
   - **Cyclical Crest Guard:** Blocks initial flat-to-long entries after an already-extended `36`-bar basket run (`bRet36 > 3.6%`), preventing late entries into choppy peaks.
   - **Breadth Unanimity (`3/3`):** Fires when all 3 assets align above `emaMacro` (`76`) and `emaMed` (`18`) with `minR12 >= 1.0%`, `bRet12 >= 1.65%`, `bEr16 >= 0.37`, `liveB - bSlowLive >= 1.15%`, and sufficient realized volatility (`avgVol >= 0.00225`).
   - **Leader Breakout Ignition:** Fires when a coil-compressed (`minSub96 >= -2.6%`) structural leader hits a fresh `60`-bar high with `>= 2/3` breadth participation, `minBnc16 >= 1.1%`, and `maxBnc16 >= 2.4%`.
   - **Washout Reclaim & V-Reversal Thrust:** Detects `>= 3.4%` (`-4.5%` for V-crash) composite basket drawdowns followed by high-efficiency synchronized EMA reclaims (`bRet8 >= 1.7%`, `bRet12 >= 2.0%`, `bEr10 >= 0.48`), capturing sharp V-recoveries early.
   - **Bull Rotation:** After profitable harvests (`filledTrades >= 2`), deploys freed BTC (`44%`) into confirming high-momentum catch-up leaders (`mySub96 >= -1.0%`, `r12 >= 0.8%`).
4. **Asset-Differentiated Chandelier Shield, Parabolic Climax Harvest & Portfolio Profit-Shield Trim:**
   - **Asset-Adaptive Risk Floor & Chandelier Trail:** Uses wider volatility-scaled bands for high-beta `RAY` (`hardStop = max(2.4%, 4.8 * vol)`, `trail = max(4.8%, 8.8 * vol)`) and tighter bands for `ETH`/`SOL` (`hardStop = max(1.9%, 4.2 * vol)`, `trail = max(3.8%, 7.4 * vol)`), avoiding shakeouts during normal bull pullbacks (`SYN_Bull_Breakout`).
   - **Structural Leader Macro Protection:** Grants the `48`-bar relative-strength leader wider macro EMA room (`0.980 * emaMacro` vs `0.994 * emaMacro`) on slow structure exits.
   - **Vertical Climax Harvest:** Exits parabolic single-wave spikes (`peakGain >= 7.0%`, `r18 >= 6.6%`) on the first red bar or `0.5%` reversal (`pull >= 0.3%`), locking peak gains and freeing BTC to rotate into lagging catch-up assets.
   - **Portfolio Profit-Shield Trim:** When holding `>= 2` positions with portfolio gain `>= +7.2%` and an individual asset gain `>= +8.8%` (non-climax), trims `24%` once per position to dampen late-window drawdown.
5. **1-Bar Lowest-Volatility Compliance Guard (`trades >= 1`):**
   - If zero trades have filled by elapsed bar `264..282`, buys `20%` of the asset with the lowest `volEwma` and automatically closes `100%` after `heldBars >= 1` (`~0.12%` portfolio cost, preserving `> 0.996 BTC` in bear/chop markets).

## 4. Validation Summary
- **Determinism & Speed:** `100%` deterministic byte-for-byte across twin `makefun grade-local --driver process` runs (`864` lockstep messages in `< 0.25s`, well inside the `300s` cap and `5s` exit timeout).
- **Walk-Forward & Multi-Regime Stress Verification:** Verified across Dev (`288` bars), Dev Walk-Forward Half-Splits (`H1` `0..143`, `H2` `144..287`) and 3-way splits (`T1..T3`), 6 synthetic scenarios (`Bull_Breakout`, `Sustained_Bull`, `Bear_Crash`, `Sideways_Chop`, `Flash_Crash_V_Recovery`, `Lead_Lag_Rotation`), and `140` real-process Monte Carlo paths (`20 seeds × 7 regimes`).
