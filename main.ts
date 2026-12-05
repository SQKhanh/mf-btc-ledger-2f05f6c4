import readline from 'node:readline';

interface CandleMsg {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  decidedAt: number;
  mode?: 'trend' | 'compliance';
}

interface PositionState {
  entryPrice: number;
  initialEntryPrice: number;
  peakPrice: number;
  entryBar: number;
  mode: 'trend' | 'compliance';
  trimmed: boolean;
  scaleCount: number;
}

interface AssetSeries {
  closes: number[];
  opens: number[];
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  emaMacro: number;
  volEwma: number;
  lastT: number;
}

type DecisionOut = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

const PBTC_SCALE = 1_000_000_000_000n;
const FEE_KEEP_NUM = 9970n;
const FEE_KEEP_DEN = 10_000n;
const BAR_MS = 900_000;
const ASSET_ORDER: Record<string, number> = { ETH: 0, SOL: 1, RAY: 2 };

const PARAMS = {
  fastSpan: 6,
  medSpan: 18,
  slowSpan: 42,
  macroSpan: 76,
  bFastSpan: 8,
  bMedSpan: 20,
  bSlowSpan: 40,
  warmupBars: 36,
  washoutLookback: 76,
  chopEr36Max: 0.27,
  chopCross40Min: 3,
  minCoinEr8: 0.40,
  minCoinEr16: 0.34,
  minBodyBias8: 0.14,
  minBuEr16: 0.42,
  minBuEr8: 0.46,
  minLbiEr8: 0.55,
  minLbiEr16: 0.36,
  minBasketSub96: -0.006,
  cppiCushionFloor: 0.006,
  cppiProbePct: 30,
  cppiDebtPct: 24,
  cppiDebtDd: 0.005,
  maxRankScoreGap: 0.035,
  minAvgVol: 0.00225,
  climaxGain: 0.070,
  climaxR18: 0.066,
  maxPositions: 2,
  leaderSizePct: 58,
  secondSizePct: 40,
  rotationSizePct: 44,
  trimPortGain: 0.072,
  trimAssetGain: 0.088,
  trimSellPct: 24,
  cooldownBase: 6,
  cooldownHighBeta: 12,
};

class LedgerBot {
  private btcBalance: bigint = PBTC_SCALE;
  private readonly holdings = new Map<string, bigint>();
  private readonly latestClose = new Map<string, bigint>();
  private pending: PendingOrder[] = [];
  private currentT: number | null = null;
  private firstT: number | null = null;
  private barIndex = -1;
  private filledTrades = 0;

  private readonly seriesMap = new Map<string, AssetSeries>();
  private readonly positions = new Map<string, PositionState>();
  private readonly lastExitBar = new Map<string, number>();

  private peakEquity: bigint = PBTC_SCALE;
  private readonly basketIndex: number[] = [];
  private readonly bMedHistory: number[] = [];
  private basketPeak = 0;
  private readonly stepLogReturns = new Map<string, number>();
  private bFast = 0;
  private bMed = 0;
  private bSlow = 0;
  private lastAssetLogRet = 0;

  private computeEquity(): bigint {
    let total = this.btcBalance;
    for (const [asset, qty] of this.holdings) {
      if (qty <= 0n) continue;
      const px = this.latestClose.get(asset);
      if (px !== undefined) {
        total += (qty * px) / PBTC_SCALE;
      }
    }
    return total;
  }

  private finalizeBasketBar(): void {
    if (this.stepLogReturns.size === 0) return;
    let sumRet = 0;
    for (const r of this.stepLogReturns.values()) {
      sumRet += r;
    }
    const meanRet = sumRet / this.stepLogReturns.size;
    const prevVal = this.basketIndex.length > 0 ? this.basketIndex[this.basketIndex.length - 1]! : 0;
    const nextVal = prevVal + meanRet;
    this.basketIndex.push(nextVal);
    if (nextVal > this.basketPeak) {
      this.basketPeak = nextVal;
    }
    if (this.basketIndex.length === 1) {
      this.bFast = nextVal;
      this.bMed = nextVal;
      this.bSlow = nextVal;
    } else {
      this.bFast += (2 / (PARAMS.bFastSpan + 1)) * (nextVal - this.bFast);
      this.bMed += (2 / (PARAMS.bMedSpan + 1)) * (nextVal - this.bMed);
      this.bSlow += (2 / (PARAMS.bSlowSpan + 1)) * (nextVal - this.bSlow);
    }
    this.bMedHistory.push(this.bMed);
    this.stepLogReturns.clear();
  }

  private settleAssetPending(asset: string, openPx: bigint, t: number): void {
    const remaining: PendingOrder[] = [];
    const openNum = Number(openPx);
    for (const order of this.pending) {
      if (order.asset !== asset) {
        remaining.push(order);
        continue;
      }
      if (t - order.decidedAt !== BAR_MS) {
        continue;
      }
      if (order.side === 'buy') {
        const netSpend = (order.amount * FEE_KEEP_NUM) / FEE_KEEP_DEN;
        const qtyBought = (netSpend * PBTC_SCALE) / openPx;
        if (qtyBought > 0n && this.btcBalance >= order.amount) {
          this.btcBalance -= order.amount;
          const prevQty = this.holdings.get(asset) ?? 0n;
          this.holdings.set(asset, prevQty + qtyBought);
          this.filledTrades += 1;
          const prevPos = this.positions.get(asset);
          if (!prevPos) {
            this.positions.set(asset, {
              entryPrice: openNum,
              initialEntryPrice: openNum,
              peakPrice: openNum,
              entryBar: this.barIndex,
              mode: order.mode ?? 'trend',
              trimmed: false,
              scaleCount: 0,
            });
          } else {
            const wOld = Number(prevQty);
            const wNew = Number(qtyBought);
            prevPos.entryPrice = (prevPos.entryPrice * wOld + openNum * wNew) / (wOld + wNew);
            prevPos.scaleCount += 1;
            if (openNum > prevPos.peakPrice) prevPos.peakPrice = openNum;
          }
        }
      } else {
        const heldQty = this.holdings.get(asset) ?? 0n;
        const sellQty = order.amount >= heldQty ? heldQty : order.amount;
        if (sellQty > 0n) {
          const gross = (sellQty * openPx) / PBTC_SCALE;
          const proceeds = (gross * FEE_KEEP_NUM) / FEE_KEEP_DEN;
          this.btcBalance += proceeds;
          const leftQty = heldQty - sellQty;
          this.holdings.set(asset, leftQty);
          this.filledTrades += 1;
          if (leftQty === 0n) {
            this.positions.delete(asset);
            this.lastExitBar.set(asset, this.barIndex);
          }
        }
      }
    }
    this.pending = remaining;
  }

  private updateAssetStats(asset: string, openNum: number, closeNum: number, t: number): AssetSeries {
    let st = this.seriesMap.get(asset);
    if (!st) {
      st = {
        closes: [],
        opens: [],
        emaFast: closeNum,
        emaMed: closeNum,
        emaSlow: closeNum,
        emaMacro: closeNum,
        volEwma: 0.0028,
        lastT: t,
      };
      this.seriesMap.set(asset, st);
    }
    st.closes.push(closeNum);
    st.opens.push(openNum);
    st.lastT = t;
    const n = st.closes.length;
    if (n > 1) {
      const prevClose = st.closes[n - 2]!;
      const logRet = Math.log(closeNum / prevClose);
      this.lastAssetLogRet = logRet;
      this.stepLogReturns.set(asset, logRet);
      st.volEwma = 0.92 * st.volEwma + 0.08 * Math.max(0.0008, Math.abs(logRet));
      st.emaFast += (2 / (PARAMS.fastSpan + 1)) * (closeNum - st.emaFast);
      st.emaMed += (2 / (PARAMS.medSpan + 1)) * (closeNum - st.emaMed);
      st.emaSlow += (2 / (PARAMS.slowSpan + 1)) * (closeNum - st.emaSlow);
      st.emaMacro += (2 / (PARAMS.macroSpan + 1)) * (closeNum - st.emaMacro);
    } else {
      this.lastAssetLogRet = 0;
    }
    return st;
  }

  private minRecent(arr: number[], lookback: number): number {
    const start = Math.max(0, arr.length - lookback);
    let m = Infinity;
    for (let i = start; i < arr.length; i++) {
      if (arr[i]! < m) m = arr[i]!;
    }
    return m;
  }

  private maxRecent(arr: number[], lookback: number, excludeTail = 1): number {
    const end = arr.length - excludeTail;
    const start = Math.max(0, end - lookback);
    let m = -Infinity;
    for (let i = start; i < end; i++) {
      if (arr[i]! > m) m = arr[i]!;
    }
    return m;
  }

  private calcProjectedEr(closes: number[], projClose: number, synced: boolean, lookback: number): number {
    const sn = closes.length;
    if (sn < lookback + (synced ? 1 : 0)) return 0;
    if (synced) {
      let path = 0;
      for (let i = sn - lookback; i < sn; i++) {
        path += Math.abs(closes[i]! - closes[i - 1]!);
      }
      return path > 0 ? Math.abs(closes[sn - 1]! - closes[sn - 1 - lookback]!) / path : 0;
    }
    let path = Math.abs(projClose - closes[sn - 1]!);
    for (let i = sn - lookback + 1; i < sn; i++) {
      path += Math.abs(closes[i]! - closes[i - 1]!);
    }
    return path > 0 ? Math.abs(projClose - closes[sn - lookback]!) / path : 0;
  }

  private calcBasketEr(liveB: number, curAvg: number, lookback: number): number {
    const bn = this.basketIndex.length;
    if (bn < lookback) return 0;
    let path = Math.abs(curAvg);
    for (let i = bn - lookback + 1; i < bn; i++) {
      path += Math.abs(this.basketIndex[i]! - this.basketIndex[i - 1]!);
    }
    return path > 0 ? Math.abs(liveB - this.basketIndex[bn - lookback]!) / path : 0;
  }

  private calcLag1Autocorr(arr: number[], window: number, useLog: boolean): number {
    const m = arr.length;
    if (m <= window + 1) return 0;
    const diffs: number[] = [];
    for (let i = m - window; i < m; i++) {
      diffs.push(useLog ? Math.log(arr[i]! / arr[i - 1]!) : arr[i]! - arr[i - 1]!);
    }
    let mean = 0;
    for (const d of diffs) mean += d;
    mean /= diffs.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < diffs.length; i++) {
      const dev = diffs[i]! - mean;
      den += dev * dev;
      if (i > 0) num += dev * (diffs[i - 1]! - mean);
    }
    return den > 1e-12 ? num / den : 0;
  }

  public onCandle(candle: CandleMsg): DecisionOut {
    const openPx = BigInt(candle.open);
    const closePx = BigInt(candle.close);
    const openNum = Number(openPx);
    const closeNum = Number(closePx);

    if (this.firstT === null) this.firstT = candle.t;
    if (this.currentT === null || candle.t !== this.currentT) {
      if (this.currentT !== null) {
        this.finalizeBasketBar();
        if (candle.t - this.currentT > BAR_MS) {
          this.pending = [];
        } else {
          this.pending = this.pending.filter((o) => candle.t - o.decidedAt === BAR_MS);
        }
      }
      this.currentT = candle.t;
      this.barIndex += 1;
    }

    this.settleAssetPending(candle.asset, openPx, candle.t);
    this.latestClose.set(candle.asset, closePx);
    const st = this.updateAssetStats(candle.asset, openNum, closeNum, candle.t);

    const totalEq = this.computeEquity();
    if (totalEq > this.peakEquity) this.peakEquity = totalEq;
    const portGain = Number(totalEq - PBTC_SCALE) / Number(PBTC_SCALE);
    const curDd = Number(this.peakEquity - totalEq) / Number(this.peakEquity);
    const elapsed = Math.round((candle.t - this.firstT) / BAR_MS);
    if (elapsed >= 287) {
      return { action: 'hold' };
    }

    const heldQty = this.holdings.get(candle.asset) ?? 0n;
    const pos = this.positions.get(candle.asset);
    if (pos && heldQty > 0n && closeNum > pos.peakPrice) {
      pos.peakPrice = closeNum;
    }

    // Live basket indicators
    let curAvg = 0;
    if (this.stepLogReturns.size > 0) {
      for (const r of this.stepLogReturns.values()) curAvg += r;
      curAvg /= this.stepLogReturns.size;
    }
    const bn = this.basketIndex.length;
    const liveB = (bn > 0 ? this.basketIndex[bn - 1]! : 0) + curAvg;
    const localBPeak = bn >= 4 ? Math.max(this.maxRecent(this.basketIndex, PARAMS.washoutLookback, 0), liveB) : liveB;
    const recentBLow16 = bn >= 16 ? Math.min(this.minRecent(this.basketIndex, 16), liveB) : liveB;
    const recentWashout = recentBLow16 - localBPeak;
    const bRet8 = bn >= 8 ? liveB - this.basketIndex[bn - 8]! : 0;
    const bRet12 = bn >= 12 ? liveB - this.basketIndex[bn - 12]! : 0;
    const bRet24 = bn >= 24 ? liveB - this.basketIndex[bn - 24]! : 0;
    const bRet36 = bn >= 36 ? liveB - this.basketIndex[bn - 36]! : bRet24;
    const bFastLive = bn > 0 ? this.bFast + (2 / (PARAMS.bFastSpan + 1)) * (liveB - this.bFast) : liveB;
    const bMedLive = bn > 0 ? this.bMed + (2 / (PARAMS.bMedSpan + 1)) * (liveB - this.bMed) : liveB;
    const bSlowLive = bn > 0 ? this.bSlow + (2 / (PARAMS.bSlowSpan + 1)) * (liveB - this.bSlow) : liveB;

    const bEr8 = this.calcBasketEr(liveB, curAvg, 8);
    const bEr10 = this.calcBasketEr(liveB, curAvg, 10);
    const bEr16 = this.calcBasketEr(liveB, curAvg, 16);
    const bEr36 = this.calcBasketEr(liveB, curAvg, 36);
    const bFull = [...this.basketIndex, liveB];
    const bAc1 = this.calcLag1Autocorr(bFull, 20, false);
    const bSub96 = liveB - this.maxRecent(bFull, 96, 0);

    let bCross40 = 0;
    for (let i = Math.max(1, bn - 39); i < bn; i++) {
      if ((this.basketIndex[i]! - this.bMedHistory[i]!) * (this.basketIndex[i - 1]! - this.bMedHistory[i - 1]!) < 0) {
        bCross40 += 1;
      }
    }
    let preSpan48 = 9;
    if (bn >= 54) {
      const preSlice = this.basketIndex.slice(bn - 54, bn - 6);
      let loPre = Infinity;
      let hiPre = -Infinity;
      for (const v of preSlice) {
        if (v < loPre) loPre = v;
        if (v > hiPre) hiPre = v;
      }
      preSpan48 = hiPre - loPre;
    }

    // Intra-step synchronized cross-sectional projection
    let aboveMacro = 0;
    let aboveMed = 0;
    let aboveSlow = 0;
    let volSum = 0;
    let seenAssets = 0;
    let maxCoinEr8 = 0;
    let minR12 = Infinity;
    let minBnc16 = Infinity;
    let maxBnc16 = 0;
    let minSub96 = 0;
    let bestMacGap = -Infinity;
    let bestR48 = -Infinity;
    let freshHighLeader = false;
    const scores: { sym: string; sc: number }[] = [];

    for (const [sym, s] of this.seriesMap.entries()) {
      const sn = s.closes.length;
      if (sn === 0) continue;
      seenAssets += 1;
      volSum += s.volEwma;
      const synced = s.lastT === candle.t;
      const projC = synced ? s.closes[sn - 1]! : s.closes[sn - 1]! * Math.exp(curAvg);
      const sEr8 = this.calcProjectedEr(s.closes, projC, synced, 8);
      if (sEr8 > maxCoinEr8) maxCoinEr8 = sEr8;

      if (projC > s.emaMacro) aboveMacro += 1;
      if (projC > s.emaSlow) aboveSlow += 1;
      if (projC > s.emaMed) aboveMed += 1;

      const idx12 = synced ? sn - 13 : sn - 12;
      const r12s = idx12 >= 0 ? Math.log(projC / s.closes[idx12]!) : 0;
      if (r12s < minR12) minR12 = r12s;

      const idx48 = synced ? sn - 49 : sn - 48;
      const r48s = idx48 >= 0 ? Math.log(projC / s.closes[idx48]!) : r12s;
      if (r48s > bestR48) bestR48 = r48s;

      const hi96 = Math.max(this.maxRecent(s.closes, 96, 0), projC);
      const sub96 = projC / hi96 - 1;
      if (sub96 < minSub96) minSub96 = sub96;

      const low16s = this.minRecent(s.closes, 16);
      const bnc16 = Math.log(projC / low16s);
      if (bnc16 < minBnc16) minBnc16 = bnc16;
      if (bnc16 > maxBnc16) maxBnc16 = bnc16;

      const hi60Prev = sn > 16 ? this.maxRecent(s.closes, 60, synced ? 1 : 0) : projC;
      if (sn >= PARAMS.warmupBars && projC >= hi60Prev * 0.999 && projC > s.emaMacro * 1.003 && sub96 >= -0.002) {
        freshHighLeader = true;
      }

      const macGap = projC / s.emaMacro - 1;
      if (macGap > bestMacGap) bestMacGap = macGap;

      const sc =
        1.4 * Math.log(projC / s.emaMacro) +
        1.0 * Math.log(projC / s.emaSlow) +
        0.85 * r12s +
        0.55 * bnc16;
      scores.push({ sym, sc });
    }
    if (seenAssets < 3) {
      minR12 = 0;
      minBnc16 = 0;
      bestMacGap = 0;
      bestR48 = 0;
    }
    scores.sort((a, b) => b.sc - a.sc);
    const myRank = scores.findIndex((x) => x.sym === candle.asset);
    const avgVol = seenAssets > 0 ? volSum / seenAssets : st.volEwma;

    let activePositions = 0;
    const activeSyms = new Set<string>();
    for (const [sym, q] of this.holdings.entries()) {
      if (q > 0n) {
        activePositions += 1;
        activeSyms.add(sym);
      }
    }
    for (const o of this.pending) {
      if (o.side === 'buy') activeSyms.add(o.asset);
    }
    const activeCnt = activeSyms.size;

    const cEr8 = this.calcProjectedEr(st.closes, closeNum, true, 8);
    const cEr16 = this.calcProjectedEr(st.closes, closeNum, true, 16);
    const cAc1 = this.calcLag1Autocorr(st.closes, 20, true);
    const n = st.closes.length;
    let bodyNet = 0;
    let bodyAbs = 0;
    for (let i = Math.max(0, n - 8); i < n; i++) {
      const d = st.closes[i]! - st.opens[i]!;
      bodyNet += d;
      bodyAbs += Math.abs(d);
    }
    const bodyBias8 = bodyAbs > 0 ? bodyNet / bodyAbs : 0;
    const isHighBeta = candle.asset === 'RAY' || st.volEwma > 0.0041;
    const r18 = n > 18 ? Math.log(closeNum / st.closes[n - 19]!) : 0;
    const r12 = n > 12 ? Math.log(closeNum / st.closes[n - 13]!) : 0;
    const r48 = n > 48 ? Math.log(closeNum / st.closes[n - 49]!) : r12;
    const myMacGap = closeNum / st.emaMacro - 1;
    const isStructuralLeader = r48 >= bestR48 - 0.005;

    const hasPendingSell = this.pending.some((o) => o.side === 'sell' && o.asset === candle.asset);
    const hasPendingBuy = this.pending.some((o) => o.side === 'buy' && o.asset === candle.asset);

    let decision: DecisionOut = { action: 'hold' };
    let pendingMode: 'trend' | 'compliance' | undefined;

    // 1. Exit & Profit Protection (Chandelier + Macro-EMA Structure + Vertical Climax + Trim)
    if (heldQty > 0n && pos && !hasPendingSell) {
      const heldBars = this.barIndex - pos.entryBar;
      const gain = closeNum / pos.entryPrice - 1;
      const gain0 = closeNum / pos.initialEntryPrice - 1;
      const pkGain = pos.peakPrice / pos.entryPrice - 1;
      const pkGain0 = pos.peakPrice / pos.initialEntryPrice - 1;
      const pull = 1 - closeNum / pos.peakPrice;

      if (pos.mode === 'compliance') {
        if (heldBars >= 0) {
          decision = { action: 'sell', pct: 100 };
        }
      } else {
        const hardStop = isHighBeta ? Math.max(0.024, 4.8 * st.volEwma) : Math.max(0.019, 4.2 * st.volEwma);
        const trail = isHighBeta ? Math.max(0.048, 8.8 * st.volEwma) : Math.max(0.038, 7.4 * st.volEwma);
        const verticalClimax =
          pkGain0 >= PARAMS.climaxGain &&
          r18 >= PARAMS.climaxR18 &&
          (closeNum < openNum || pull >= 0.005) &&
          pull >= 0.003;
        const macroThresh = isStructuralLeader ? 0.980 : 0.994;
        const macroBreak =
          heldBars >= 14 &&
          closeNum < st.emaMacro * macroThresh &&
          closeNum < st.emaSlow * 0.994 &&
          st.emaFast < st.emaMed &&
          liveB < bSlowLive &&
          r12 < -0.006;

        if (gain < -hardStop || verticalClimax || (pkGain > 0.036 && pull > trail) || macroBreak) {
          decision = { action: 'sell', pct: 100 };
        } else if (
          !pos.trimmed &&
          activePositions >= 2 &&
          portGain >= PARAMS.trimPortGain &&
          gain0 >= PARAMS.trimAssetGain &&
          r18 < PARAMS.climaxR18
        ) {
          pos.trimmed = true;
          decision = { action: 'sell', pct: PARAMS.trimSellPct };
        }
      }
    }

    // 2. Entry Logic & CPPI Cushion Scale-In (Kaufman ER Choppiness Shield + Co-Leader Join)
    const lastEx = this.lastExitBar.get(candle.asset) ?? -999;
    const cooldownOk = this.barIndex - lastEx >= (isHighBeta ? PARAMS.cooldownHighBeta : PARAMS.cooldownBase);
    const notTooLate = !(this.filledTrades >= 1 && elapsed >= 274);

    if (decision.action === 'hold' && n >= PARAMS.warmupBars && notTooLate) {
      let reservedBuy = 0n;
      for (const o of this.pending) {
        if (o.side === 'buy') reservedBuy += o.amount;
      }
      const availPct = Math.floor((Number(this.btcBalance - reservedBuy) * 100) / Number(totalEq));

      const washoutReclaimThrust =
        recentWashout <= -0.034 &&
        aboveSlow === 3 &&
        aboveMed === 3 &&
        bRet8 >= 0.017 &&
        bRet12 >= 0.020 &&
        bEr10 >= 0.48 &&
        minBnc16 >= 0.016 &&
        bFastLive > bMedLive &&
        avgVol >= PARAMS.minAvgVol;

      const vReversalThrust =
        recentWashout <= -0.045 &&
        minR12 >= 0.024 &&
        bRet12 >= 0.028 &&
        bEr16 >= 0.52 &&
        aboveMed === 3 &&
        avgVol >= PARAMS.minAvgVol;

      const isReclaimEntry = washoutReclaimThrust || vReversalThrust;
      const tightSqueeze = bn >= 54 && preSpan48 <= 0.019 && bEr8 >= 0.70 && maxCoinEr8 >= 0.85;
      const isChoppyHistory =
        !isReclaimEntry &&
        !tightSqueeze &&
        bn >= 36 &&
        ((bEr36 < PARAMS.chopEr36Max && bCross40 >= PARAMS.chopCross40Min) ||
          (bAc1 < -0.18 && cAc1 < -0.15 && bEr16 < 0.44));
      const inDrawdownDebt = this.filledTrades >= 2 && (curDd >= PARAMS.cppiDebtDd || portGain <= -0.002);
      const hasCushion = portGain >= PARAMS.cppiCushionFloor && curDd < 0.009;

      // 2a. CPPI Scale-In on Held Trend Leader once trend & cushion confirm
      if (heldQty > 0n && pos && pos.mode === 'trend' && pos.scaleCount === 0 && !hasPendingBuy && !hasPendingSell && availPct >= 22) {
        const gain0 = closeNum / pos.initialEntryPrice - 1;
        const curPosPct = Math.floor((Number((heldQty * closePx) / PBTC_SCALE) * 100) / Number(totalEq));
        const targetFull = myRank === 0 ? PARAMS.leaderSizePct : PARAMS.secondSizePct;
        const maxAdd =
          activeCnt === 1
            ? Math.min(availPct - 41, targetFull - curPosPct)
            : Math.min(availPct - 1, targetFull - curPosPct);
        if (
          maxAdd >= 20 &&
          (hasCushion || (gain0 >= 0.014 && portGain >= 0.0035 && !isChoppyHistory)) &&
          gain0 >= 0.008 &&
          closeNum > st.emaFast &&
          st.emaFast > st.emaMed &&
          bFastLive > bMedLive &&
          bEr8 >= 0.46 &&
          bEr16 >= 0.36
        ) {
          decision = { action: 'buy', pct: maxAdd };
          pendingMode = 'trend';
        }
      }

      // 2b. New Entry Gates & Cushion-Scaled Allocation
      if (decision.action === 'hold' && heldQty === 0n && !hasPendingBuy && cooldownOk) {
        const hi96Self = Math.max(this.maxRecent(st.closes, 96, 0), closeNum);
        const mySub96 = closeNum / hi96Self - 1;
        const notCyclicalCrest = !(activeCnt === 0 && this.filledTrades === 0 && bRet36 > 0.036);
        const coinErOk = isReclaimEntry
          ? cEr8 >= 0.34 || cEr16 >= 0.34
          : cEr8 >= PARAMS.minCoinEr8 || cEr16 >= PARAMS.minCoinEr16 || tightSqueeze;
        const bodyOk = isReclaimEntry || bodyBias8 >= PARAMS.minBodyBias8 || tightSqueeze;

        const breadthUnanimity =
          !isChoppyHistory &&
          !inDrawdownDebt &&
          notCyclicalCrest &&
          aboveMacro === 3 &&
          aboveMed === 3 &&
          minR12 >= 0.010 &&
          bRet12 >= 0.0165 &&
          bEr16 >= PARAMS.minBuEr16 &&
          bEr8 >= PARAMS.minBuEr8 &&
          coinErOk &&
          bodyOk &&
          liveB - bSlowLive >= 0.0115 &&
          bFastLive > bMedLive &&
          avgVol >= PARAMS.minAvgVol;

        const leaderBreakoutIgnition =
          !isChoppyHistory &&
          !inDrawdownDebt &&
          notCyclicalCrest &&
          freshHighLeader &&
          (bSub96 >= PARAMS.minBasketSub96 || tightSqueeze) &&
          minSub96 >= -0.025 &&
          aboveMacro >= 2 &&
          aboveSlow >= 2 &&
          aboveMed >= 2 &&
          minBnc16 >= 0.011 &&
          maxBnc16 >= 0.024 &&
          minR12 >= 0.002 &&
          bFastLive > bSlowLive &&
          liveB > bSlowLive + 0.003 &&
          (tightSqueeze || (bEr8 >= PARAMS.minLbiEr8 && (bEr16 >= PARAMS.minLbiEr16 || bEr8 >= 0.72))) &&
          coinErOk &&
          bodyOk &&
          avgVol >= PARAMS.minAvgVol;

        const coLeaderJoin =
          hasCushion &&
          activeCnt === 1 &&
          !isChoppyHistory &&
          aboveMacro >= 2 &&
          aboveSlow >= 2 &&
          liveB > bSlowLive + 0.008 &&
          bFastLive > bMedLive &&
          mySub96 >= -0.012 &&
          (cEr8 >= 0.36 || cEr16 >= 0.32) &&
          closeNum > st.emaFast &&
          st.emaFast > st.emaMed &&
          closeNum > st.emaSlow &&
          closeNum > st.emaMacro &&
          r12 >= 0.008;

        const bullRotation =
          this.filledTrades >= 2 &&
          portGain >= 0.004 &&
          curDd < 0.012 &&
          !isChoppyHistory &&
          liveB > bSlowLive + 0.011 &&
          bFastLive > bMedLive &&
          bRet24 >= 0.020 &&
          bEr16 >= 0.34 &&
          (cEr16 >= 0.28 || cEr8 >= 0.42) &&
          aboveMacro >= 2 &&
          mySub96 >= -0.010 &&
          closeNum > st.emaFast &&
          st.emaFast > st.emaMed &&
          closeNum > st.emaSlow &&
          closeNum > st.emaMacro &&
          r12 >= 0.008;

        const notLaggardTrap = isReclaimEntry ? myMacGap - bestMacGap >= -0.025 : myMacGap - bestMacGap >= -0.016;
        const selfReady =
          closeNum > st.emaFast &&
          st.emaFast > st.emaMed &&
          ((breadthUnanimity && closeNum > st.emaMacro * 1.001) ||
            (leaderBreakoutIgnition && closeNum > st.emaSlow && closeNum > st.emaMacro) ||
            (washoutReclaimThrust && closeNum > st.emaSlow) ||
            (vReversalThrust && r12 >= 0.025));

        const scoreGapOk =
          isReclaimEntry ||
          tightSqueeze ||
          coLeaderJoin ||
          bullRotation ||
          myRank === 0 ||
          (scores.length >= 2 && scores[0]!.sc - scores[myRank]!.sc <= PARAMS.maxRankScoreGap);

        if (
          availPct >= 20 &&
          activeCnt < PARAMS.maxPositions &&
          myRank >= 0 &&
          myRank < PARAMS.maxPositions &&
          scoreGapOk &&
          notLaggardTrap &&
          (selfReady || coLeaderJoin || bullRotation)
        ) {
          const cppiFull = hasCushion || tightSqueeze || (isReclaimEntry && !inDrawdownDebt && curDd < 0.008);
          const leadSz = cppiFull
            ? PARAMS.leaderSizePct
            : curDd >= PARAMS.cppiDebtDd
              ? PARAMS.cppiDebtPct
              : PARAMS.cppiProbePct;
          const secSz = cppiFull ? PARAMS.secondSizePct : 0;

          if (!(myRank === 1 && secSz < 20 && !cppiFull)) {
            const orderIdx = ASSET_ORDER[candle.asset] ?? 0;
            let reserve = 0;
            if (activeCnt === 0 && secSz >= 20) {
              for (const cand of scores.slice(0, PARAMS.maxPositions)) {
                const cIdx = ASSET_ORDER[cand.sym] ?? 0;
                if (cIdx > orderIdx && cand.sc > scores[myRank]!.sc) {
                  reserve = leadSz;
                }
              }
            }
            if (availPct - reserve >= 20) {
              let targetSz: number;
              if (bullRotation && this.filledTrades >= 3) {
                targetSz = hasCushion ? PARAMS.rotationSizePct : 28;
              } else if (activeCnt === 1) {
                targetSz = cppiFull ? availPct - 1 : secSz;
              } else {
                targetSz = myRank === 0 ? leadSz : secSz;
              }
              const sz = Math.min(availPct - reserve - 1, targetSz);
              if (sz >= 20) {
                decision = { action: 'buy', pct: sz };
                pendingMode = 'trend';
              }
            }
          }
        }
      }
    }

    // 3. 1-Bar Calm Lowest-Vol Minimum Activity Compliance Guard
    if (
      decision.action === 'hold' &&
      this.filledTrades === 0 &&
      elapsed >= 260 &&
      elapsed <= 283 &&
      heldQty === 0n &&
      !hasPendingBuy &&
      this.pending.length === 0
    ) {
      let lowestSym = candle.asset;
      let lowestVol = Infinity;
      for (const [sym, s] of this.seriesMap.entries()) {
        if (s.volEwma < lowestVol) {
          lowestVol = s.volEwma;
          lowestSym = sym;
        }
      }
      const calmBar = Math.abs(this.lastAssetLogRet) <= 0.65 * st.volEwma || elapsed >= 278;
      if ((candle.asset === lowestSym || elapsed >= 278) && calmBar && (totalEq * 20n) / 100n <= this.btcBalance) {
        decision = { action: 'buy', pct: 20 };
        pendingMode = 'compliance';
      }
    }

    // Record pending shadow order (and suppress any invalid order)
    if (decision.action !== 'hold') {
      const want = (totalEq * BigInt(decision.pct)) / 100n;
      if (decision.action === 'buy') {
        let reservedBuy = 0n;
        for (const o of this.pending) {
          if (o.side === 'buy') reservedBuy += o.amount;
        }
        if (want <= this.btcBalance - reservedBuy) {
          this.pending.push({ asset: candle.asset, side: 'buy', amount: want, decidedAt: candle.t, mode: pendingMode });
        } else {
          decision = { action: 'hold' };
        }
      } else {
        let reservedSell = 0n;
        for (const o of this.pending) {
          if (o.side === 'sell' && o.asset === candle.asset) reservedSell += o.amount;
        }
        const left = heldQty - reservedSell;
        if (left > 0n) {
          const sellQty = (want * PBTC_SCALE) / closePx;
          if (sellQty > 0n) {
            this.pending.push({
              asset: candle.asset,
              side: 'sell',
              amount: sellQty >= left ? left : sellQty,
              decidedAt: candle.t,
            });
          } else {
            decision = { action: 'hold' };
          }
        } else {
          decision = { action: 'hold' };
        }
      }
    }

    return decision;
  }
}

async function main(): Promise<void> {
  const bot = new LedgerBot();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const candle = JSON.parse(trimmed) as CandleMsg;
    const out = bot.onCandle(candle);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`${String(err)}\n`);
  process.exitCode = 1;
});
