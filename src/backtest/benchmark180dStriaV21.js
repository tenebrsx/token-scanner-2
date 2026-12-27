/**
 * 180-DAY DUAL-REGIME BENCHMARK: STRIA v2.1
 * Token-Level Trigger Refinements (1m Micro-Structure Break + Value/Trend Filters)
 * + Causal Shadow-Tracked Self-Adaptive Regime Throttle (Zero BTC EMA Lag)
 *
 * Tested across:
 *   - Window A (OOS Bull): Jun 29 – Sep 27, 2026 (+40.0% BTC Bull Market, 176 coins)
 *   - Window B (IS  Bear): Sep 27 – Dec 26, 2026 (-41.4% BTC Bear Market, 178 coins)
 *   - Combined 180d Continuous ($1,000 start across full 6 months, REAL & STRESS)
 *
 * H1 2026 (Jan 1 – Jun 29, 2026) remains 100% UNTOUCHED as the final blind exam.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';
import { classifyMarketRegime, createRegimeTracker } from '../engine/marketRegime.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;

const FRICTIONS = {
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const WCFG = {
  leverage: 3, maxPos: 6, tp1ScaleOutPct: 0.50, catSlPct: 0.16,
  compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * HOUR_MS
};

const WINDOWS = [
  {
    name: 'OOS_BULL',
    label: 'OOS Bull (Jun 29 – Sep 27, BTC +40.0%)',
    rosterPath: '/tmp/token_scanner_90d_oos/roster_oos.json',
    k15Dir: '/tmp/token_scanner_90d_oos/klines15m',
    fundDir: '/tmp/token_scanner_90d_oos/funding',
    metDir: '/tmp/token_scanner_90d_oos/metrics90d',
    chunksDir: '/tmp/token_scanner_90d_oos/chunks_1m'
  },
  {
    name: 'IS_BEAR',
    label: 'IS Bear (Sep 27 – Dec 26, BTC -41.4%)',
    rosterPath: '/tmp/token_scanner_90d/roster_90d.json',
    k15Dir: '/tmp/token_scanner_90d/klines15m',
    fundDir: '/tmp/token_scanner_90d/funding',
    metDir: '/tmp/token_scanner_90d/metrics90d',
    chunksDir: '/tmp/token_scanner_90d/chunks_v2'
  }
];

function computeTakerWindowPct(bars, endIdx, lookback) {
  const start = Math.max(0, endIdx - lookback + 1);
  let net = 0, tot = 0;
  for (let i = start; i <= endIdx; i++) {
    const b = bars[i]; if (!b || b[5] <= 0) continue;
    net += b[6] - Math.max(0, b[5] - b[6]); tot += b[5];
  }
  return tot > 0 ? (net / tot) * 100 : 0;
}
function compute1mTakerCvd(bars, endIdx) {
  const b1 = computeTakerWindowPct(bars, endIdx, 1);
  const b15 = computeTakerWindowPct(bars, endIdx, 15);
  return Number(Math.max(-100, Math.min(100, (b1 * 0.7 + b15 * 0.3) * 3.5)).toFixed(1));
}
function getLatestFundingAt(fundingArr, barTime) {
  let latest = null, prev = null, nextTime = 0;
  for (let i = 0; i < fundingArr.length; i++) {
    if (fundingArr[i].time <= barTime) { prev = latest; latest = fundingArr[i]; }
    else { nextTime = fundingArr[i].time; break; }
  }
  const rate = latest ? latest.rate : 0;
  const velocity = latest && prev ? Number((latest.rate - prev.rate).toFixed(6)) : 0;
  if (!nextTime && latest) nextTime = latest.time + 8 * HOUR_MS;
  return { rate, velocity, nextTime };
}
function calcLegPnlPct(dir, entry, exit) {
  return dir === 'SHORT' ? ((entry - exit) / entry) * 100 : ((exit - entry) / entry) * 100;
}
function applyAdverseFill(dir, price, slipPct, isEntry) {
  const mult = slipPct / 100;
  const moveUp = (dir === 'LONG' && isEntry) || (dir === 'SHORT' && !isEntry);
  return moveUp ? price * (1 + mult) : price * (1 - mult);
}
function getLiqPrice(dir, entry, lev) {
  const dist = Math.max(0.01, (1 / lev) - LIQ_MMR);
  return dir === 'SHORT' ? entry * (1 + dist) : entry * (1 - dist);
}
function computeRsi14(candles) {
  if (candles.length < 16) return 50;
  let gains = 0, losses = 0;
  for (let i = candles.length - 14; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - (100 / (1 + rs));
}
function computeEmaLast(candles, period) {
  if (!candles.length) return 0;
  const k = 2 / (period + 1);
  let ema = candles[0].close;
  for (let i = 1; i < candles.length; i++) ema = candles[i].close * k + ema * (1 - k);
  return ema;
}

// Rolling Shadow-Tracked Regime Throttle (100% causal: only uses closed shadow trades)
function createShadowTracker(windowSize = 15, pausePf = 0.95, resumePf = 1.05) {
  return {
    open: new Map(),
    pending: [],
    history: [], // array of flat unit PnL ($1000 notional)
    active: true,
    windowSize, pausePf, resumePf,
    getRollingPf() {
      if (this.history.length < Math.min(8, this.windowSize)) return 1.20; // warmup neutral-active
      const slice = this.history.slice(-this.windowSize);
      let gw = 0, gl = 0;
      for (const v of slice) { if (v > 0) gw += v; else gl += Math.abs(v); }
      return gl > 0 ? gw / gl : (gw > 0 ? 3.0 : 0);
    },
    updateStatus() {
      if (this.history.length < 8) return;
      const pf = this.getRollingPf();
      if (this.active && pf < this.pausePf) this.active = false;
      else if (!this.active && pf >= this.resumePf) this.active = true;
    }
  };
}

const PORTFOLIOS = [
  { id: 'STRIA_v1_1_CTRL',   label: 'STRIA v1.1 CTRL (Baseline)',                                 mode: 'CTRL' },
  { id: 'V21A_REF_SHORTS',   label: 'STRIA v2.1A (Refined Token-Trigger Shorts Only)',            mode: 'V21A' },
  { id: 'V21B_SHORTS_THROT', label: 'STRIA v2.1B (v2.1A + Shadow PF Throttle 0x Pause)',          mode: 'V21B' },
  { id: 'V21C_REF_LONGS',    label: 'STRIA v2.1C (Selective BULL_PULLBACK_LONG Only)',            mode: 'V21C' },
  { id: 'V21D_LONGS_THROT',  label: 'STRIA v2.1D (v2.1C + Shadow PF Throttle 0x Pause)',          mode: 'V21D' },
  { id: 'V21E_COMBINED_0X',  label: 'STRIA v2.1E (Two-Sided: v2.1B Shorts + v2.1D Longs, 0x)',    mode: 'V21E' },
  { id: 'V21F_COMBINED_25X', label: 'STRIA v2.1F (Two-Sided: Soft 0.25x Throttle When Cold)',     mode: 'V21F' }
];

function getRiskMultForSignal(mode, sig, shortShadowActive, longShadowActive) {
  if (mode === 'CTRL') return sig.family === 'V1_RAW' ? 1.0 : 0;
  if (mode === 'V21A') return sig.family === 'V21_SHORT' ? 1.0 : 0;
  if (mode === 'V21B') return sig.family === 'V21_SHORT' ? (shortShadowActive ? 1.0 : 0) : 0;
  if (mode === 'V21C') return sig.family === 'V21_LONG' ? 1.0 : 0;
  if (mode === 'V21D') return sig.family === 'V21_LONG' ? (longShadowActive ? 1.0 : 0) : 0;
  if (mode === 'V21E') {
    if (sig.family === 'V21_SHORT') return shortShadowActive ? 1.0 : 0;
    if (sig.family === 'V21_LONG') return longShadowActive ? 1.0 : 0;
    return 0;
  }
  if (mode === 'V21F') {
    if (sig.family === 'V21_SHORT') return shortShadowActive ? 1.0 : 0.25;
    if (sig.family === 'V21_LONG') return longShadowActive ? 1.0 : 0.25;
    return 0;
  }
  return 0;
}

async function runWindow(winCfg, carryBundle = null) {
  const roster = JSON.parse(await fs.readFile(winCfg.rosterPath, 'utf8'));
  const btc15 = JSON.parse(await fs.readFile(path.join(winCfg.k15Dir, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const calcEma = (bars) => {
    const k = 2 / (bars + 1);
    const arr = new Float64Array(btc15.length);
    for (let i = 0; i < btc15.length; i++) arr[i] = i === 0 ? btc15[i][4] : btc15[i][4] * k + arr[i - 1] * (1 - k);
    return arr;
  };
  const btcEma7d = calcEma(672);

  const states = carryBundle ? carryBundle.states : PORTFOLIOS.flatMap((p) =>
    ['REAL', 'STRESS'].map((fName) => ({
      p, fName, friction: FRICTIONS[fName],
      open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
      realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0
    }))
  );
  const shortShadow = carryBundle ? carryBundle.shortShadow : createShadowTracker(15, 0.95, 1.05);
  const longShadow = carryBundle ? carryBundle.longShadow : createShadowTracker(15, 0.95, 1.05);

  const regimeTracker = createRegimeTracker(2);
  const sigCooldownV2Short = new Map();
  const sigCooldownPbLong = new Map();
  const wl = new Map();
  const chunkLenMs = 30 * DAY_MS;

  const stepShadowTracker = (sh, symCtx, fundingByTime, ts) => {
    const fr = FRICTIONS.REAL;
    while (sh.pending.length) {
      const p = sh.pending.shift();
      if (sh.open.has(p.sym) || sh.open.size >= 8) continue;
      const ctx = symCtx.get(p.sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
      const b1 = ctx.perp1m[idx1];
      const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
      const isShort = p.dir === 'SHORT';
      const sl = isShort ? Number(Math.min(p.sl, fillPrice * (1 + WCFG.catSlPct)).toPrecision(6)) : Number(Math.max(p.sl, fillPrice * (1 - WCFG.catSlPct)).toPrecision(6));
      if (isShort && !(sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
      if (!isShort && !(sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;
      sh.open.set(p.sym, {
        sym: p.sym, dir: p.dir, entry: fillPrice, sl, tp1: p.tp1, tp2: p.tp2,
        atr: p.atr || fillPrice * 0.015, tp1Done: false, lockActive: false, lock2Active: false,
        mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0
      });
    }
    for (const [sym, tr] of [...sh.open.entries()]) {
      const ctx = symCtx.get(sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
      const b1 = ctx.perp1m[idx1]; const isShort = tr.dir === 'SHORT';
      tr.mins++;
      const favPrice = isShort ? b1[3] : b1[2];
      const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
      const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
      if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
      if (favDist > tr.mfeDist) tr.mfeDist = favDist;
      const fRate = fundingByTime.get(sym)?.get(ts);
      if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - WCFG.tp1ScaleOutPct) : 1.0);

      const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
      const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
      const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
      let exitPrice = null;
      if (slHit) {
        const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
        exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
      } else if (tp2Hit) { exitPrice = tr.tp2; }
      else {
        if (tp1Hit) { tr.tp1Done = true; tr.sl = tr.entry; }
        if (tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
          const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
          if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) { tr.sl = Number(lockSl.toPrecision(6)); tr.lockActive = true; }
        }
        if (tr.tp1Done && !tr.lock2Active) {
          const tp2Dist = Math.abs(tr.tp2 - tr.entry);
          if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
            const lock2Sl = isShort ? (tr.entry - tp2Dist * 0.50) : (tr.entry + tp2Dist * 0.50);
            if ((isShort && lock2Sl < tr.sl) || (!isShort && lock2Sl > tr.sl)) { tr.sl = Number(lock2Sl.toPrecision(6)); tr.lock2Active = true; }
          }
        }
        if (tr.mins >= MAX_HOLD_1M) exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
      }
      if (exitPrice !== null) {
        const gross = tr.tp1Done
          ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * WCFG.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - WCFG.tp1ScaleOutPct)
          : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
        const net = gross + tr.fundingPnlPct - fr.feeRt;
        sh.history.push(net);
        sh.updateStatus();
        sh.open.delete(sym);
      }
    }
  };

  for (let cIdx = 0; cIdx < 3; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === 2 ? roster.endTs + 14 * 60_000 : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(winCfg.chunksDir, `c${cIdx + 1}`);
    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const st of states) {
      for (const sym of st.open.keys()) neededSet.add(sym);
      for (const p of st.pending) neededSet.add(p.sym);
    }
    for (const sh of [shortShadow, longShadow]) {
      for (const sym of sh.open.keys()) neededSet.add(sym);
      for (const p of sh.pending) neededSet.add(p.sym);
    }

    const symCtx = new Map(), fundingByTime = new Map();
    for (const sym of neededSet) {
      let perp1m, bars15, fundingArr, metrics;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(winCfg.k15Dir, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(winCfg.fundDir, `${sym}.json`), 'utf8'));
        metrics = JSON.parse(await fs.readFile(path.join(winCfg.metDir, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
      const p1Idx = new Map(); for (let i = 0; i < perp1m.length; i++) p1Idx.set(perp1m[i][0], i);
      const p15Idx = new Map();
      const volPref15 = new Float64Array(bars15.length + 1);
      const candles15Obj = new Array(bars15.length);
      for (let i = 0; i < bars15.length; i++) {
        const b = bars15[i]; p15Idx.set(b[0], i); volPref15[i + 1] = volPref15[i] + b[6];
        candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
      }
      const fMap = new Map();
      for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
      fundingByTime.set(sym, fMap);
      symCtx.set(sym, { perp1m, candles15Obj, fundingArr: fundingArr || [], metrics, p1Idx, p15Idx, volPref15 });
    }

    const evalAt1m = (sym, ts) => {
      const ctx = symCtx.get(sym); if (!ctx) return null;
      const { perp1m, candles15Obj, fundingArr, metrics, p1Idx, p15Idx, volPref15 } = ctx;
      const idx1 = p1Idx.get(ts); if (idx1 === undefined || idx1 < 15) return null;
      const b1 = perp1m[idx1], prev1m = perp1m[idx1 - 1], price = b1[4];
      const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
      const prev15Bucket = cur15Bucket - 900_000;
      const prevIdx15 = p15Idx.get(prev15Bucket);
      if (prevIdx15 === undefined || prevIdx15 < 96) return null;

      const close24hAgo = candles15Obj[prevIdx15 - 95].close;
      const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
      const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
      let high24h = price, low24h = price;
      for (let k = prevIdx15 - 95; k <= prevIdx15; k++) {
        const c = candles15Obj[k]; if (c.high > high24h) high24h = c.high; if (c.low < low24h) low24h = c.low;
      }
      const range24h = Math.max(1e-9, high24h - low24h);
      const posIn24hRange = ((price - low24h) / range24h) * 100;
      const ddFrom24hHighPct = ((high24h - price) / Math.max(1e-9, high24h)) * 100;

      let high4h = price;
      for (let k = Math.max(0, prevIdx15 - 15); k <= prevIdx15; k++) {
        if (candles15Obj[k].high > high4h) high4h = candles15Obj[k].high;
      }
      const ddFrom4hHighPct = ((high4h - price) / Math.max(1e-9, high4h)) * 100;

      const completed15 = candles15Obj.slice(Math.max(0, prevIdx15 - 58), prevIdx15 + 1);
      let curBar = null;
      for (let j = idx1; j >= 0; j--) {
        const c = perp1m[j]; if (c[0] < cur15Bucket) break;
        if (!curBar) curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
        else { curBar.open = c[1]; if (c[2] > curBar.high) curBar.high = c[2]; if (c[3] < curBar.low) curBar.low = c[3]; curBar.volume += c[5]; }
      }
      const candles15 = curBar ? [...completed15, curBar] : completed15;
      if (candles15.length < 30) return null;

      const prevC = candles15[candles15.length - 2];
      const prevC2 = candles15[candles15.length - 3];
      const prevRange = Math.max(1e-9, prevC.high - prevC.low);
      const upperWickPct = ((prevC.high - Math.max(prevC.open, prevC.close)) / prevRange) * 100;
      const lowerWickPct = ((Math.min(prevC.open, prevC.close) - prevC.low) / prevRange) * 100;
      const isLowerHigh15m = prevC.high < prevC2.high && price < prevC.close;
      const isHigherLow15m = prevC.low > prevC2.low && price > prevC.close;
      const rsi14 = computeRsi14(candles15);
      const ema20_15m = computeEmaLast(candles15, 20);
      const ema50_15m = computeEmaLast(candles15, 50);

      const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
      const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
      const prev1h = Math.floor(ts / HOUR_MS) * HOUR_MS - HOUR_MS;
      const oiUsd = metrics.oi1h?.[prev1h] || 0;
      let oiChangePct = 0, oiChange24hPct = 0, oiDivergenceBearish = false;
      if (oiUsd > 0) {
        const oi1hAgo = metrics.oi1h[prev1h - HOUR_MS] || oiUsd;
        const oi24hAgo = metrics.oi1h[prev1h - 24 * HOUR_MS] || oiUsd;
        oiChangePct = oi1hAgo > 0 ? ((oiUsd - oi1hAgo) / oi1hAgo) * 100 : 0;
        oiChange24hPct = oi24hAgo > 0 ? ((oiUsd - oi24hAgo) / oi24hAgo) * 100 : 0;
        let peakOi = 0;
        for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * HOUR_MS] || 0; if (v > peakOi) peakOi = v; }
        oiDivergenceBearish = peakOi > 0 &&
          Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
          oiUsd < peakOi * 0.96;
      }
      const topTraderLongShortRatio = metrics.whale1h?.[prev1h] ?? 1.0;
      const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, ts);
      const retailLongRatioPct = metrics.retail1h?.[prev1h] !== undefined ? metrics.retail1h[prev1h] : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

      const ev = evaluateToken({
        symbol: sym, exchange: 'BINANCE', price, change24hPct, quoteVolume24h,
        candles: candles15, fundingRate, fundingVelocity, nextFundingTimeMs,
        oiUsd, oiChangePct, oiDivergenceBearish, perpSpotBasisPct: 0,
        topTraderLongShortRatio, retailLongRatioPct, spotCvdSlope, perpCvdSlope,
        orderBook: { bids: [], asks: [] }, spoofFlipDetected: false,
        liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
        hasOnChainData: false, cexNetInflowScore: 0, mmWalletDepositAlert: false,
        btcRelativeStrengthPct: Number((change24hPct - (roster.btcChange24hByTime[prev15Bucket] ?? 0)).toFixed(2)),
        sectorLaggardAlert: false, pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
      });
      const slice48 = candles15.slice(-48);
      let low48 = Infinity; for (const c of slice48) if (c.low < low48) low48 = c.low;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
      return {
        ev, b1, prev1m, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiChange24hPct,
        oiDivergenceBearish, retailPct: retailLongRatioPct, posIn24hRange, ddFrom24hHighPct, ddFrom4hHighPct,
        high4h, prevC, upperWickPct, lowerWickPct, isLowerHigh15m, isHigherLow15m, rsi14, ema20_15m, ema50_15m,
        spotCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr, atrPct: (atr / price) * 100,
        vwap: ev.metrics?.vwap || 0,
        isRed1m: b1[4] < b1[1], isGreen1m: b1[4] > b1[1],
        breakLow1m: b1[4] < prev1m[3] && b1[4] < b1[1],
        breakHigh1m: b1[4] > prev1m[2] && b1[4] > b1[1]
      };
    };

    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
      const btc24hPct = roster.btcChange24hByTime[prev15] ?? 0;
      const bi = btcIdx.get(prev15);
      const btcPrice = bi !== undefined ? btc15[bi][4] : 0;
      const btc4hPct = (bi !== undefined && bi >= 16) ? ((btcPrice - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;
      const btc7dPct = (bi !== undefined && bi >= 672) ? ((btcPrice - btc15[bi - 672][4]) / btc15[bi - 672][4]) * 100 : 0;
      const btcVsEma7dPct = (bi !== undefined && btcEma7d[bi] > 0) ? ((btcPrice - btcEma7d[bi]) / btcEma7d[bi]) * 100 : 0;

      // Step shadow trackers first (strictly causal)
      stepShadowTracker(shortShadow, symCtx, fundingByTime, ts);
      stepShadowTracker(longShadow, symCtx, fundingByTime, ts);

      const evalCache = new Map();
      const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

      // 1. Fill pending & manage open positions
      for (const st of states) {
        const fr = st.friction;
        const usedMargin = () => { let m = 0; for (const t of st.open.values()) m += t.margin; return m; };
        while (st.pending.length) {
          const p = st.pending.shift();
          if (st.open.has(p.sym)) continue;
          if ((st.lossCooldown.get(p.sym) || 0) > ts) continue;
          if (st.open.size >= WCFG.maxPos) continue;
          const ctx = symCtx.get(p.sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1];
          const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
          const isShort = p.dir === 'SHORT';
          let sl = isShort ? Number(Math.min(p.sl, fillPrice * (1 + WCFG.catSlPct)).toPrecision(6)) : Number(Math.max(p.sl, fillPrice * (1 - WCFG.catSlPct)).toPrecision(6));
          if (isShort && !(sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
          if (!isShort && !(sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

          const curEq = START_BALANCE + st.realizedUsd;
          const lev = WCFG.leverage;
          const rm = p.riskMult || 1.0;
          let margin = Math.max(WCFG.minMargin * rm, Math.min(WCFG.maxMargin, Number((curEq * WCFG.compPct * rm).toFixed(2))));
          const slDistFrac = Math.abs(sl - fillPrice) / fillPrice;
          const riskMargin = (curEq * WCFG.riskCapPct * rm) / (lev * Math.max(0.005, slDistFrac));
          margin = Math.max(10, Math.min(margin, Number(riskMargin.toFixed(2))));
          if (curEq - usedMargin() < margin) continue;

          st.open.set(p.sym, {
            sym: p.sym, state: p.state, dir: p.dir, entry: fillPrice, lastPrice: fillPrice, sl,
            tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015,
            liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
            tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
            margin, leverage: lev, notional: Number((margin * lev).toFixed(2))
          });
        }

        for (const [sym, tr] of [...st.open.entries()]) {
          const ctx = symCtx.get(sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1]; const isShort = tr.dir === 'SHORT';
          tr.mins++; tr.lastPrice = b1[4];
          const favPrice = isShort ? b1[3] : b1[2];
          const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
          const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
          if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
          if (favDist > tr.mfeDist) tr.mfeDist = favDist;
          const fRate = fundingByTime.get(sym)?.get(ts);
          if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - WCFG.tp1ScaleOutPct) : 1.0);

          const liqHit = !tr.tp1Done && (isShort ? b1[2] >= tr.liqPrice : b1[3] <= tr.liqPrice);
          const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
          const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
          const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
          let exitPrice = null, exitReason = null;

          if (liqHit) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
          else if (slHit) {
            const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
            exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
            if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
            else exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
          } else if (tp2Hit) { exitPrice = tr.tp2; exitReason = 'TP2_HIT'; }
          else {
            if (tp1Hit) { tr.tp1Done = true; tr.sl = tr.entry; }
            if (tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
              const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
              if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) { tr.sl = Number(lockSl.toPrecision(6)); tr.lockActive = true; }
            }
            if (tr.tp1Done && !tr.lock2Active) {
              const tp2Dist = Math.abs(tr.tp2 - tr.entry);
              if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
                const lock2Sl = isShort ? (tr.entry - tp2Dist * 0.50) : (tr.entry + tp2Dist * 0.50);
                if ((isShort && lock2Sl < tr.sl) || (!isShort && lock2Sl > tr.sl)) { tr.sl = Number(lock2Sl.toPrecision(6)); tr.lock2Active = true; }
              }
            }
            if (tr.mins >= MAX_HOLD_1M) { exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6)); exitReason = 'TIME_EXIT'; }
          }

          if (exitPrice !== null) {
            let net, usd;
            if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = -100 / tr.leverage; }
            else {
              const gross = tr.tp1Done
                ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * WCFG.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - WCFG.tp1ScaleOutPct)
                : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
              net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
              usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
            }
            st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
            if (usd < 0) st.lossCooldown.set(sym, ts + WCFG.lossCdMs);
            st.closed.push({ sym: tr.sym, state: tr.state, dir: tr.dir, netPct: net, usd, exitReason });
            st.open.delete(sym);
          }
        }
      }

      // 2. Causal Market Regime v1.5
      const snapTokens = [];
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        snapTokens.push({ change24hPct: r.change24hPct, fundingRate: r.fundingRate, atrPct: r.atrPct, oiChange24hPct: r.oiChange24hPct });
      }
      const mktRaw = classifyMarketRegime({ btc1hPct, btc4hPct, btc24hPct, btc7dPct, btcVsEma7dPct, tokens: snapTokens });
      const reg = regimeTracker.update(ts, mktRaw).regime;
      const breadthGreenPct = mktRaw.breadthGreenPct;

      const sigs = [];
      const emitV1 = (sym, state, dir, sl, tp1, tp2, r) => {
        const price = r.b1[4];
        const slDistPct = (Math.abs(sl - price) / price) * 100;
        const baseSig = { sym, state, dir, refPrice: price, sl: Number(sl.toPrecision(6)), tp1, tp2, atr: r.atr, slDistPct };
        sigs.push({ ...baseSig, family: 'V1_RAW' });

        // Refined token-level short / capitulation trigger (V21_SHORT)
        let passV21 = true;
        if (dir === 'SHORT') {
          if (slDistPct < 4.0) passV21 = false;
          if (btc7dPct > 2.0) passV21 = false;
          if (state === 'FLIP_SHORT' && reg === 'BEAR_DISTRIBUTION') passV21 = false;
          // 1m micro-structure break-of-low confirmation (prevents shorting into rising green wicks!)
          if (!r.breakLow1m) passV21 = false;
        }
        if (passV21) {
          const refSig = { ...baseSig, family: 'V21_SHORT' };
          sigs.push(refSig);
          if (!shortShadow.pending.some((x) => x.sym === sym)) shortShadow.pending.push(refSig);
        }
      };

      const checkRegime = (state, dir, r) => {
        if (reg === 'PANIC_CAPITULATION') return false;
        const allowsLong = (reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC' || reg === 'NEUTRAL_CHOP');
        const allowsShort = (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') ||
          ((reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC') && r.change24hPct >= 25 && r.oiChangePct < 0);
        if (dir === 'LONG') return state === 'CAPITULATION_FLIP' && r.ddFrom24hHighPct >= 35 && allowsLong;
        return dir === 'SHORT' && allowsShort && r.oiChangePct < 2 && r.atrPct >= 1.5 && (
          r.retailPct >= 70 || (r.posIn24hRange < 35 && r.oiChange24hPct < 15) || (r.fundingRate * 100 >= 0.05 && r.oiChangePct < 0)
        );
      };
      const pushCoreV1 = (sym, state, dir, sl, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        if (!checkRegime(state, dir, r)) return;
        const adjSl = dir === 'LONG' ? Math.max(sl, r.b1[4] - r.atr * 1.8) : sl;
        emitV1(sym, state, dir, adjSl, tp1, tp2, r);
      };

      if (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') {
        for (const sym of top18) {
          if ((sigCooldownV2Short.get(sym) || 0) > ts) continue;
          const r = getEval(sym); if (!r) continue;
          const price = r.b1[4], atr = r.atr;
          if (r.atrPct < 2.0 || r.vol24hM < 25) continue;
          if (
            btc1hPct < 1.0 && r.change24hPct >= 12 &&
            (r.rsi14 >= 64 || (r.vwap > 0 && price > r.vwap * 1.02)) &&
            (r.upperWickPct >= 35 || r.isLowerHigh15m) &&
            r.isRed1m && r.spotCvdSlope <= -18 && r.oiChangePct < 2.0 && r.oiChange24hPct < 15 && r.distToLowAtr >= 1.2
          ) {
            const sl = Number(Math.max(r.prevC.high + atr * 0.5, price + atr * 2.0).toPrecision(6));
            const tp1 = Number((r.vwap > 0 && r.vwap < price - atr * 1.0 ? r.vwap : price - atr * 1.8).toPrecision(6));
            const tp2 = Number((tp1 - atr * 2.2).toPrecision(6));
            if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
              emitV1(sym, 'V2_EXHAUSTION_SHORT', 'SHORT', sl, tp1, tp2, r);
              sigCooldownV2Short.set(sym, ts + 2 * HOUR_MS);
            }
          }
        }
      }

      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) {
          wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
        }
      }
      for (const [sym, w] of [...wl.entries()]) {
        if (ts - w.armedTs > 12 * HOUR_MS) { wl.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > w.peakPrice) { w.peakPrice = r.b1[2]; w.peakTs = ts; }
        const minsSincePeak = (ts - w.peakTs) / 60_000;
        const pbPct = ((w.peakPrice - r.b1[4]) / w.peakPrice) * 100;
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        const oiFading = r.oiUsd === 0 || r.oiChangePct <= 1.0 || r.oiDivergenceBearish;
        if (notVetoed && minsSincePeak >= 15 && pbPct >= 1.5 && pbPct <= 6.0 && r.spotCvdSlope <= -10 && oiFading) {
          const price = r.b1[4];
          const sl = Number((w.peakPrice + r.atr * 0.6).toPrecision(6));
          const tp1 = r.vwap > 0 && r.vwap < price ? r.vwap : Number((price - r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - r.atr * 1.8).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { pushCoreV1(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
        }
      }

      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const { ev, distToLowAtr } = r;
        const code = ev.state.code;
        if (!ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
        if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP') {
          if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;
          pushCoreV1(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }

      // --- FAMILY V21_LONG: Selective Token-Triggered BULL_PULLBACK_LONG (Zero BTC EMA dependency!) ---
      if (reg !== 'PANIC_CAPITULATION' && btc1hPct > -1.0 && btc7dPct > -2.5) {
        for (const sym of top18) {
          if ((sigCooldownPbLong.get(sym) || 0) > ts) continue;
          const r = getEval(sym); if (!r) continue;
          const price = r.b1[4], atr = r.atr;
          if (r.vol24hM < 25 || r.atrPct < 2.0) continue;

          // Token-level trend + pullback into value + 1m break-of-high reclaim
          const strongTrend = r.ema20_15m > r.ema50_15m && price > r.ema50_15m && r.change24hPct >= 6 && r.change24hPct <= 30;
          const valueRef = Math.max(r.vwap || 0, r.ema20_15m || 0);
          const cleanPullback = r.ddFrom4hHighPct >= 2.5 && r.ddFrom4hHighPct <= 6.5 &&
            valueRef > 0 && r.prevC.low <= valueRef * 1.005 && price >= valueRef * 0.990;
          const microReclaim = r.breakHigh1m && r.spotCvdSlope >= 25 &&
            (r.lowerWickPct >= 28 || r.isHigherLow15m) &&
            r.fundingRate * 100 <= 0.03 && r.oiChangePct >= -1.5;

          if (strongTrend && cleanPullback && microReclaim) {
            const rawSl = Math.min(r.prevC.low - atr * 0.5, price - atr * 2.0);
            const sl = Number(Math.min(rawSl, price * 0.958).toPrecision(6));
            const tp1 = Number((r.high4h >= price + atr * 1.4 ? r.high4h : price + atr * 1.8).toPrecision(6));
            const tp2 = Number((tp1 + atr * 2.2).toPrecision(6));
            if (sl < price && tp1 > price && tp2 > tp1) {
              const longSig = { family: 'V21_LONG', sym, state: 'BULL_PULLBACK_LONG', dir: 'LONG', refPrice: price, sl, tp1, tp2, atr };
              sigs.push(longSig);
              if (!longShadow.pending.some((x) => x.sym === sym)) longShadow.pending.push(longSig);
              sigCooldownPbLong.set(sym, ts + 4 * HOUR_MS);
            }
          }
        }
      }

      for (const st of states) {
        for (const sig of sigs) {
          const rm = getRiskMultForSignal(st.p.mode, sig, shortShadow.active, longShadow.active);
          if (rm <= 0) continue;
          if (st.pending.some((x) => x.sym === sig.sym)) continue;
          st.pending.push({ ...sig, riskMult: rm });
        }
        let uUsd = 0;
        for (const t of st.open.values()) {
          const raw = t.tp1Done
            ? calcLegPnlPct(t.dir, t.entry, t.tp1) * WCFG.tp1ScaleOutPct + calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - WCFG.tp1ScaleOutPct)
            : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
          uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
        }
        const eq = START_BALANCE + st.realizedUsd + uUsd;
        if (eq > st.peakEquity) st.peakEquity = eq;
        const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
        if (dd > st.maxDd) st.maxDd = dd;
      }
    }
  }
  return { states, shortShadow, longShadow };
}

function summarize(st) {
  const wins = st.closed.filter((t) => t.usd > 0), losses = st.closed.filter((t) => t.usd <= 0);
  const gw = wins.reduce((a, t) => a + t.usd, 0), gl = Math.abs(losses.reduce((a, t) => a + t.usd, 0));
  const endEq = START_BALANCE + st.realizedUsd;
  const roi = ((endEq - START_BALANCE) / START_BALANCE) * 100;
  return { endEq, roi, trades: st.closed.length, wr: st.closed.length ? (wins.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, dd: st.maxDd, liqs: st.liqCount };
}

async function main() {
  const t0 = Date.now();
  console.log(`\n=== 180-DAY DUAL-REGIME BENCHMARK: STRIA v2.1 (TOKEN-TRIGGER REFINEMENTS + SHADOW PF THROTTLE) ===\n`);

  const bullRun = await runWindow(WINDOWS[0]);
  console.log(`[1] OOS BULL MARKET (Jun 29 – Sep 27, 2026 | BTC +40.0% | $1,000 Start)`);
  for (const p of PORTFOLIOS) {
    const r = summarize(bullRun.states.find((s) => s.p.id === p.id && s.fName === 'REAL'));
    const s = summarize(bullRun.states.find((s) => s.p.id === p.id && s.fName === 'STRESS'));
    console.log(`  ${p.label}`);
    console.log(`    REAL: $${r.endEq.toFixed(0)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) ${r.trades}t WR ${r.wr.toFixed(1)}% PF ${r.pf.toFixed(2)} DD ${r.dd.toFixed(1)}% | STRESS: $${s.endEq.toFixed(0)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) PF ${s.pf.toFixed(2)} DD ${s.dd.toFixed(1)}%`);
  }

  const contRun = await runWindow(WINDOWS[1], bullRun);
  console.log(`\n[2] CONTINUOUS 180-DAY RUN (Jun 29 – Dec 26, 2026 | +40% Bull -> -41% Bear | $1,000 Start)`);
  for (const p of PORTFOLIOS) {
    const r = summarize(contRun.states.find((s) => s.p.id === p.id && s.fName === 'REAL'));
    const s = summarize(contRun.states.find((s) => s.p.id === p.id && s.fName === 'STRESS'));
    const rdd = r.dd > 0 ? r.roi / r.dd : 0;
    console.log(`  ${p.label}`);
    console.log(`    REAL: $${r.endEq.toFixed(0)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) ${r.trades}t WR ${r.wr.toFixed(1)}% PF ${r.pf.toFixed(2)} DD ${r.dd.toFixed(1)}% R/DD ${rdd.toFixed(2)}x | STRESS: $${s.endEq.toFixed(0)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) PF ${s.pf.toFixed(2)} DD ${s.dd.toFixed(1)}%`);
  }

  const bearRun = await runWindow(WINDOWS[1]);
  console.log(`\n[3] IS BEAR MARKET STANDALONE (Sep 27 – Dec 26, 2026 | BTC -41.4% | $1,000 Start)`);
  for (const p of PORTFOLIOS) {
    const r = summarize(bearRun.states.find((s) => s.p.id === p.id && s.fName === 'REAL'));
    const s = summarize(bearRun.states.find((s) => s.p.id === p.id && s.fName === 'STRESS'));
    console.log(`  ${p.label}`);
    console.log(`    REAL: $${r.endEq.toFixed(0)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) ${r.trades}t WR ${r.wr.toFixed(1)}% PF ${r.pf.toFixed(2)} DD ${r.dd.toFixed(1)}% | STRESS: $${s.endEq.toFixed(0)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) PF ${s.pf.toFixed(2)} DD ${s.dd.toFixed(1)}%`);
  }

  console.log(`\nCompleted STRIA v2.1 180d benchmark in ${((Date.now() - t0) / 60_000).toFixed(1)} min.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
