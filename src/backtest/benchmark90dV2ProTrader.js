/**
 * 90-Day 1m Full-OI V2 Pro-Trader Indicator & Active Live-Position Monitor Benchmark
 * Standalone research engine (NEVER modifies frozen stateMachine.js or Wallets A-E).
 *
 * Tests:
 *  1. 4 Pro-Trader Graph-History Setups (Exhaustion Short, Crowd Fade Short, Confirmed Pushback Long, Bear Breakdown Short)
 *  2. Active Live-Position Monitor (3h Stagnation Cut, Active Invalidation Cut, Active Exhaustion Harvest)
 *  3. Hybrid V4 + V2 Bear-Breakdown + Pushback Long + Active Monitor
 *  4. Full REAL & STRESS friction + per-setup & per-exit-reason diagnostics
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';

const BASE_DIR = '/tmp/token_scanner_90d';
const ROSTER_PATH = path.join(BASE_DIR, 'roster_90d.json');
const KLINES_15M_DIR = path.join(BASE_DIR, 'klines15m');
const FUNDING_DIR = path.join(BASE_DIR, 'funding');
const METRICS_90D_DIR = path.join(BASE_DIR, 'metrics90d');
const CHUNKS_V2_DIR = path.join(BASE_DIR, 'chunks_v2');

const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;

const FRICTIONS = {
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

function computeTakerWindowPct(bars, endIdx, lookback) {
  const start = Math.max(0, endIdx - lookback + 1);
  let net = 0, tot = 0;
  for (let i = start; i <= endIdx; i++) {
    const b = bars[i];
    if (!b || b[5] <= 0) continue;
    net += b[6] - Math.max(0, b[5] - b[6]);
    tot += b[5];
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
  if (!nextTime && latest) nextTime = latest.time + 8 * 60 * 60 * 1000;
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
  const start = candles.length - 14;
  for (let i = start; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - (100 / (1 + rs));
}
function computeEma(candles, period) {
  if (!candles.length) return 0;
  const k = 2 / (period + 1);
  let ema = candles[Math.max(0, candles.length - period * 2)].close;
  for (let i = Math.max(1, candles.length - period * 2 + 1); i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
  }
  return ema;
}

const PORTFOLIOS = [
  {
    id: 'V2_STATIC_3X', label: 'V2 Pro-Trader 3x (Static Legacy Exits · 5%Risk)',
    source: 'V2', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 0, earlyInv: false, earlyHarvest: false }
  },
  {
    id: 'V2_ACTIVE_FULL_3X', label: 'V2 Pro-Trader 3x (+ Full Active Monitor · 5%Risk)',
    source: 'V2', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 180, earlyInv: true, earlyHarvest: true }
  },
  {
    id: 'V2_ACTIVE_STAG_HARV_3X', label: 'V2 Pro-Trader 3x (+ 3h Stagnation + Harvest · 5%Risk)',
    source: 'V2', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 180, earlyInv: false, earlyHarvest: true }
  },
  {
    id: 'V2_ACTIVE_FULL_4X', label: 'V2 Pro-Trader 4x (+ Full Active Monitor · 5%Risk)',
    source: 'V2', leverage: 4, tp1ScaleOutPct: 0.50, catSlPct: 0.14, compPct: 0.22, minMargin: 25, maxMargin: 1200, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 180, earlyInv: true, earlyHarvest: true }
  },
  {
    id: 'HYBRID_STATIC_3X', label: 'Hybrid (V4-Macro + V2 BearBrkdn + Pushback · Static · 5%Risk)',
    source: 'HYBRID', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 0, earlyInv: false, earlyHarvest: false }
  },
  {
    id: 'HYBRID_ACTIVE_3X', label: 'Hybrid (V4-Macro + V2 BearBrkdn + Pushback · Full Active Mon)',
    source: 'HYBRID', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 180, earlyInv: true, earlyHarvest: true }
  },
  {
    id: 'HYBRID_STAG_HARV_3X', label: 'Hybrid (V4-Macro + V2 BearBrkdn + Pushback · 3h Stag + Harv)',
    source: 'HYBRID', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000,
    monitor: { stagnationMin: 180, earlyInv: false, earlyHarvest: true }
  }
];

async function main() {
  const t0 = Date.now();
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const btc15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const chunkLenMs = 30 * 86400_000;

  const states = [];
  for (const p of PORTFOLIOS) {
    for (const fName of ['REAL', 'STRESS']) {
      states.push({
        p, fName, friction: FRICTIONS[fName],
        open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
        realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0, chunkStats: []
      });
    }
  }

  const sigCooldown = new Map();
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map(), wl = new Map();

  for (let cIdx = 0; cIdx < 3; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === 2 ? roster.endTs + 14 * 60_000 : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(CHUNKS_V2_DIR, `c${cIdx + 1}`);
    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const st of states) { for (const sym of st.open.keys()) neededSet.add(sym); for (const p of st.pending) neededSet.add(p.sym); }

    const symCtx = new Map(), fundingByTime = new Map();
    for (const sym of neededSet) {
      let perp1m, bars15, fundingArr, metrics;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(FUNDING_DIR, `${sym}.json`), 'utf8'));
        metrics = JSON.parse(await fs.readFile(path.join(METRICS_90D_DIR, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
      const p1Idx = new Map();
      for (let i = 0; i < perp1m.length; i++) p1Idx.set(perp1m[i][0], i);
      const p15Idx = new Map();
      const volPref15 = new Float64Array(bars15.length + 1);
      const candles15Obj = new Array(bars15.length);
      for (let i = 0; i < bars15.length; i++) {
        const b = bars15[i];
        p15Idx.set(b[0], i);
        volPref15[i + 1] = volPref15[i] + b[6];
        candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
      }
      const fMap = new Map();
      for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
      fundingByTime.set(sym, fMap);
      symCtx.set(sym, { perp1m, candles15Obj, fundingArr: fundingArr || [], metrics, p1Idx, p15Idx, volPref15 });
    }

    const evalAt1m = (sym, ts) => {
      const ctx = symCtx.get(sym);
      if (!ctx) return null;
      const { perp1m, candles15Obj, fundingArr, metrics, p1Idx, p15Idx, volPref15 } = ctx;
      const idx1 = p1Idx.get(ts);
      if (idx1 === undefined || idx1 < 15) return null;
      const b1 = perp1m[idx1], price = b1[4];
      const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
      const prev15Bucket = cur15Bucket - 900_000;
      const prevIdx15 = p15Idx.get(prev15Bucket);
      if (prevIdx15 === undefined || prevIdx15 < 96) return null;

      // 24h & 4h graph history
      const close24hAgo = candles15Obj[prevIdx15 - 95].close;
      const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
      const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
      let high24h = price, low24h = price, high4h = price, low4h = price;
      for (let k = prevIdx15 - 95; k <= prevIdx15; k++) {
        const c = candles15Obj[k];
        if (c.high > high24h) high24h = c.high;
        if (c.low < low24h) low24h = c.low;
        if (k >= prevIdx15 - 15) {
          if (c.high > high4h) high4h = c.high;
          if (c.low < low4h) low4h = c.low;
        }
      }
      const range24h = Math.max(1e-9, high24h - low24h);
      const posIn24hRange = ((price - low24h) / range24h) * 100;
      const ddFrom24hHighPct = ((high24h - price) / Math.max(1e-9, high24h)) * 100;

      const completed15 = candles15Obj.slice(Math.max(0, prevIdx15 - 58), prevIdx15 + 1);
      let curBar = null;
      for (let j = idx1; j >= 0; j--) {
        const c = perp1m[j];
        if (c[0] < cur15Bucket) break;
        if (!curBar) curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
        else { curBar.open = c[1]; if (c[2] > curBar.high) curBar.high = c[2]; if (c[3] < curBar.low) curBar.low = c[3]; curBar.volume += c[5]; }
      }
      const candles15 = curBar ? [...completed15, curBar] : completed15;
      if (candles15.length < 30) return null;

      // Candlestick micro-structure (last completed 15m candle)
      const prevC = candles15[candles15.length - 2];
      const prevC2 = candles15[candles15.length - 3];
      const prevRange = Math.max(1e-9, prevC.high - prevC.low);
      const upperWickPct = ((prevC.high - Math.max(prevC.open, prevC.close)) / prevRange) * 100;
      const lowerWickPct = ((Math.min(prevC.open, prevC.close) - prevC.low) / prevRange) * 100;
      const isLowerHigh15m = prevC.high < prevC2.high && price < prevC.close;
      const isHigherLow15m = prevC.low > prevC2.low && price > prevC.close;
      const rsi14 = computeRsi14(candles15);
      const ema20 = computeEma(candles15, 20);
      const ema50 = computeEma(candles15, 50);

      const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
      const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
      const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
      const oiUsd = metrics.oi1h?.[prev1h] || 0;
      let oiChangePct = 0, oiChange24hPct = 0, oiDivergenceBearish = false;
      if (oiUsd > 0) {
        const oi1hAgo = metrics.oi1h[prev1h - 3_600_000] || oiUsd;
        const oi24hAgo = metrics.oi1h[prev1h - 24 * 3_600_000] || oiUsd;
        oiChangePct = oi1hAgo > 0 ? ((oiUsd - oi1hAgo) / oi1hAgo) * 100 : 0;
        oiChange24hPct = oi24hAgo > 0 ? ((oiUsd - oi24hAgo) / oi24hAgo) * 100 : 0;
        let peakOi = 0;
        for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * 3_600_000] || 0; if (v > peakOi) peakOi = v; }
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
      let low48 = Infinity;
      for (const c of slice48) if (c.low < low48) low48 = c.low;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
      return {
        ev, b1, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiChange24hPct,
        oiDivergenceBearish, retailPct: retailLongRatioPct, posIn24hRange, ddFrom24hHighPct,
        high4h, low4h, prevC, upperWickPct, lowerWickPct, isLowerHigh15m, isHigherLow15m,
        rsi14, ema20, ema50, spotCvdSlope, perpCvdSlope, fundingRate, nextFundingTimeMs,
        distToLowAtr, atr, atrPct: (atr / price) * 100, vwap: ev.metrics?.vwap || 0,
        isRed1m: b1[4] < b1[1], isGreen1m: b1[4] > b1[1]
      };
    };

    const chunkSnap = states.map((s) => ({ realizedUsd: s.realizedUsd, trades: s.closed.length }));

    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
      const bi = btcIdx.get(prev15);
      const btc4hPct = (bi !== undefined && bi >= 16) ? ((btc15[bi][4] - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;
      const btc7dPct = (bi !== undefined && bi >= 672) ? ((btc15[bi][4] - btc15[bi - 672][4]) / btc15[bi - 672][4]) * 100 : 0;

      const evalCache = new Map();
      const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

      // 1. Manage open positions (including ACTIVE LIVE-POSITION MONITOR)
      for (const st of states) {
        const wCfg = st.p;
        const fr = st.friction;
        const mon = wCfg.monitor;
        const usedMargin = () => { let m = 0; for (const t of st.open.values()) m += t.margin; return m; };

        while (st.pending.length) {
          const p = st.pending.shift();
          if (st.open.has(p.sym) || (st.lossCooldown.get(p.sym) || 0) > ts) continue;
          const ctx = symCtx.get(p.sym);
          const idx1 = ctx?.p1Idx.get(ts);
          if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1];
          const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
          const isShort = p.dir === 'SHORT';
          if (isShort && !(p.sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
          if (!isShort && !(p.sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

          const curEq = START_BALANCE + st.realizedUsd;
          const lev = wCfg.leverage;
          let margin = Math.max(wCfg.minMargin, Math.min(wCfg.maxMargin, Number((curEq * wCfg.compPct).toFixed(2))));
          if (wCfg.riskCapPct) {
            const slDistFrac = Math.abs(p.sl - fillPrice) / fillPrice;
            const riskMargin = (curEq * wCfg.riskCapPct) / (lev * Math.max(0.005, slDistFrac));
            margin = Math.max(wCfg.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
          }
          if (curEq - usedMargin() < margin) continue;

          st.open.set(p.sym, {
            sym: p.sym, state: p.state, dir: p.dir, entry: fillPrice, lastPrice: fillPrice, sl: p.sl, tp1: p.tp1, tp2: p.tp2,
            atr: p.atr || fillPrice * 0.015, liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
            tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
            adverseStreak: 0, margin, leverage: lev, notional: Number((margin * lev).toFixed(2))
          });
        }

        for (const [sym, tr] of [...st.open.entries()]) {
          const ctx = symCtx.get(sym);
          const idx1 = ctx?.p1Idx.get(ts);
          if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1];
          const isShort = tr.dir === 'SHORT';
          tr.mins++; tr.lastPrice = b1[4];
          const isAdverseBar = isShort ? (b1[4] > b1[1]) : (b1[4] < b1[1]);
          tr.adverseStreak = isAdverseBar ? (tr.adverseStreak + 1) : 0;

          const favPrice = isShort ? b1[3] : b1[2];
          const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
          const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
          if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
          if (favDist > tr.mfeDist) tr.mfeDist = favDist;
          const fRate = fundingByTime.get(sym)?.get(ts);
          if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - wCfg.tp1ScaleOutPct) : 1.0);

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

            // ACTIVE LIVE-POSITION MONITOR (runs every 1m while trade is open!)
            const curRawPct = calcLegPnlPct(tr.dir, tr.entry, b1[4]);
            if (mon.stagnationMin > 0 && tr.mins >= mon.stagnationMin && !tr.tp1Done && curRawPct < 0.8 && tr.mfeAtr < 1.2) {
              exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
              exitReason = 'STAGNATION_EXIT';
            } else if (mon.earlyInv && tr.mins >= 15 && !tr.tp1Done && curRawPct <= -1.8 && tr.adverseStreak >= 3) {
              const liveCvd = compute1mTakerCvd(ctx.perp1m, idx1);
              const adverseCvd = isShort ? (liveCvd >= 40) : (liveCvd <= -40);
              if (adverseCvd) {
                exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
                exitReason = 'ACTIVE_INVALIDATION';
              }
            } else if (mon.earlyHarvest && tr.tp1Done && curRawPct >= 2.5 && tr.adverseStreak >= 2) {
              const liveCvd = compute1mTakerCvd(ctx.perp1m, idx1);
              const snapBack = isShort ? (liveCvd >= 50) : (liveCvd <= -50);
              if (snapBack) {
                exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
                exitReason = 'ACTIVE_HARVEST';
              }
            } else if (tr.mins >= MAX_HOLD_1M) {
              exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
              exitReason = 'TIME_EXIT';
            }
          }

          if (exitPrice !== null) {
            let net, usd;
            if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = -100 / tr.leverage; }
            else {
              const gross = tr.tp1Done
                ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * wCfg.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - wCfg.tp1ScaleOutPct)
                : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
              net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
              usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
            }
            st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
            if (usd < 0) st.lossCooldown.set(sym, ts + wCfg.lossCdMs);
            st.closed.push({ sym: tr.sym, state: tr.state, dir: tr.dir, netPct: net, usd, exitReason, chunk: cIdx + 1 });
            st.open.delete(sym);
          }
        }
      }

      // 2. Scan Top-18 Roster & Generate V2 + Hybrid Signals
      let greenCnt = 0, validCnt = 0;
      for (const sym of top18) { const r = getEval(sym); if (!r) continue; validCnt++; if (r.change24hPct > 0) greenCnt++; }
      const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;

      const v2Sigs = [];
      const hybridSigs = [];

      // 2A. V2 Pro-Trader Indicator Engine (4 High-Conviction Reactive Setups)
      for (const sym of top18) {
        if ((sigCooldown.get(sym) || 0) > ts) continue;
        const r = getEval(sym); if (!r) continue;
        const price = r.b1[4], atr = r.atr;
        if (r.atrPct < 2.0 || r.vol24hM < 25) continue; // Ban dead/flat coins!

        // Setup 1: V2_EXHAUSTION_SHORT (Graph rejection after pump, normal/chop macro)
        if (
          btc1hPct < 1.0 && btc4hPct > -2.0 && btc7dPct > -8.0 && breadthGreenPct >= 20 &&
          (r.change24hPct >= 12 || r.rsi14 >= 68 || (r.vwap > 0 && price > r.vwap * 1.03)) &&
          (r.upperWickPct >= 35 || r.isLowerHigh15m) &&
          r.isRed1m && r.spotCvdSlope <= -18 && r.oiChangePct < 2.5 && r.oiChange24hPct < 30 && r.distToLowAtr >= 1.2
        ) {
          const sl = Number(Math.min(price * 1.16, Math.max(r.prevC.high + atr * 0.5, price + atr * 2.0)).toPrecision(6));
          const tp1 = Number((r.vwap > 0 && r.vwap < price - atr * 1.0 ? r.vwap : price - atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - atr * 2.2).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
            v2Sigs.push({ sym, state: 'V2_EXHAUSTION_SHORT', dir: 'SHORT', refPrice: price, sl, tp1, tp2, atr });
            sigCooldown.set(sym, ts + 2 * 3600_000);
            continue;
          }
        }

        // Setup 2: V2_CROWD_FADE_SHORT (Crowded retail / funding rollover / 24h breakdown)
        if (
          btc1hPct < 1.0 && btc4hPct > -2.0 && btc7dPct > -8.0 && breadthGreenPct >= 20 &&
          r.oiChangePct < 2.0 && r.isRed1m && r.spotCvdSlope <= -14 && r.distToLowAtr >= 1.0 && (
            r.retailPct >= 68 ||
            (r.fundingRate * 100 >= 0.04 && r.oiChangePct < 0) ||
            (r.posIn24hRange < 35 && r.oiChange24hPct < 15)
          )
        ) {
          const sl = Number(Math.min(price * 1.16, price + atr * 2.2).toPrecision(6));
          const tp1 = Number((price - atr * 1.8).toPrecision(6));
          const tp2 = Number((price - atr * 3.8).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
            v2Sigs.push({ sym, state: 'V2_CROWD_FADE_SHORT', dir: 'SHORT', refPrice: price, sl, tp1, tp2, atr });
            sigCooldown.set(sym, ts + 2 * 3600_000);
            continue;
          }
        }

        // Setup 3: V2_BEAR_BREAKDOWN_SHORT (Bear-regime momentum continuation — built to profit in M2 crashes!)
        if (
          (btc4hPct <= -1.2 || btc7dPct <= -6.0) && btc1hPct < 0.5 &&
          price < r.ema20 && r.ema20 < r.ema50 && (r.vwap <= 0 || price < r.vwap) &&
          price <= r.low4h * 1.006 && r.rsi14 > 24 && r.change24hPct > -20 &&
          r.isRed1m && r.spotCvdSlope <= -22 && r.oiChangePct < 5.0
        ) {
          const sl = Number(Math.min(price * 1.14, Math.max(r.ema20 + atr * 0.5, price + atr * 2.0)).toPrecision(6));
          const tp1 = Number((price - atr * 1.8).toPrecision(6));
          const tp2 = Number((price - atr * 4.0).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
            const sig = { sym, state: 'V2_BEAR_BREAKDOWN', dir: 'SHORT', refPrice: price, sl, tp1, tp2, atr };
            v2Sigs.push(sig);
            hybridSigs.push(sig);
            sigCooldown.set(sym, ts + 2 * 3600_000);
            continue;
          }
        }

        // Setup 4: V2_PUSHBACK_LONG (Confirmed buyer pushback after real flush — never flat/blind!)
        if (
          btc1hPct > -1.0 && btc4hPct > -2.5 && btc7dPct > -8.0 &&
          (r.ddFrom24hHighPct >= 22 || r.rsi14 <= 28) &&
          (r.lowerWickPct >= 30 || r.isHigherLow15m) &&
          r.isGreen1m && r.spotCvdSlope >= 22
        ) {
          const sl = Number(Math.max(price * 0.86, Math.min(r.prevC.low - atr * 0.4, price - atr * 1.8)).toPrecision(6));
          const tp1 = Number((price + atr * 1.8).toPrecision(6));
          const tp2 = Number((price + atr * 3.8).toPrecision(6));
          if (sl < price && tp1 > price && tp2 > tp1) {
            const sig = { sym, state: 'V2_PUSHBACK_LONG', dir: 'LONG', refPrice: price, sl, tp1, tp2, atr };
            v2Sigs.push(sig);
            hybridSigs.push(sig);
            sigCooldown.set(sym, ts + 2 * 3600_000);
            continue;
          }
        }
      }

      // 2B. Add proven V4-Final Macro signals into Hybrid
      const pushV4 = (sym, state, dir, sl, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        const okLong = state === 'CAPITULATION_FLIP' && r.ddFrom24hHighPct >= 35 && btc4hPct > -2 && btc7dPct > -8;
        const okShort = dir === 'SHORT' && btc4hPct > -2 && btc7dPct > -8 && breadthGreenPct >= 20 && r.oiChangePct < 2 && r.atrPct >= 1.5 && (
          r.retailPct >= 70 || (r.posIn24hRange < 35 && r.oiChange24hPct < 15) || (r.fundingRate * 100 >= 0.05 && r.oiChangePct < 0)
        );
        if (okLong || okShort) {
          let adjSl = sl;
          if (dir === 'LONG') adjSl = Math.max(sl, r.b1[4] - r.atr * 1.8, r.b1[4] * 0.84);
          else adjSl = Math.min(sl, r.b1[4] * 1.16);
          hybridSigs.push({ sym, state, dir, refPrice: r.b1[4], sl: Number(adjSl.toPrecision(6)), tp1, tp2, atr: r.atr });
        }
      };

      for (const sym of top18) {
        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
          const r = getEval(sym); if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2] });
        }
      }
      for (const [sym, fa] of [...fundArmed.entries()]) {
        const minsSince = (ts - fa.settledTs) / 60_000;
        if (minsSince > 25) { fundArmed.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > fa.payoutHigh) fa.payoutHigh = r.b1[2];
        if (minsSince < 2) continue;
        const price = r.b1[4];
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        if (notVetoed && r.spotCvdSlope <= -10 && price < fa.payoutPrice * 0.996 && (r.vwap <= 0 || price > r.vwap * 0.98)) {
          const sl = Number((fa.payoutHigh + r.atr * 0.5).toPrecision(6));
          const slDistPct = ((sl - price) / price) * 100;
          if (slDistPct >= 1.2 && slDistPct <= 6.0) {
            pushV4(sym, 'FUNDING_UNWIND', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
            fundArmed.delete(sym); fundCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
          }
        }
      }
      for (const sym of top18) {
        if ((posPreCooldown.get(sym) || 0) > ts) continue;
        const r = getEval(sym); if (!r) continue;
        const minsToFunding = (r.nextFundingTimeMs - ts) / 60_000;
        if (minsToFunding >= 2 && minsToFunding <= 20 && r.fundingRate >= 0.0005 && r.spotCvdSlope <= -12 && r.b1[4] < r.b1[1]) {
          const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
          if (notVetoed && r.distToLowAtr >= 1.0) {
            const price = r.b1[4];
            const sl = Number((r.b1[2] + r.atr * 1.2).toPrecision(6));
            const slDistPct = ((sl - price) / price) * 100;
            if (slDistPct >= 1.2 && slDistPct <= 6.0) {
              pushV4(sym, 'POS_FUND_PRE', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
              posPreCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
            }
          }
        }
      }
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
      }
      for (const [sym, w] of [...wl.entries()]) {
        if (ts - w.armedTs > 12 * 3_600_000) { wl.delete(sym); continue; }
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
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { pushV4(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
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
          pushV4(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }

      // Queue pending entries
      for (const st of states) {
        const sigs = st.p.source === 'V2' ? v2Sigs : hybridSigs;
        for (const sig of sigs) {
          if (st.open.has(sig.sym) || (st.lossCooldown.get(sig.sym) || 0) > ts || st.pending.some((x) => x.sym === sig.sym)) continue;
          st.pending.push(sig);
        }
      }

      // Track drawdown
      for (const st of states) {
        const wCfg = st.p;
        let uUsd = 0;
        for (const t of st.open.values()) {
          const raw = t.tp1Done
            ? calcLegPnlPct(t.dir, t.entry, t.tp1) * wCfg.tp1ScaleOutPct + calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - wCfg.tp1ScaleOutPct)
            : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
          uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
        }
        const eq = START_BALANCE + st.realizedUsd + uUsd;
        if (eq > st.peakEquity) st.peakEquity = eq;
        const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
        if (dd > st.maxDd) st.maxDd = dd;
      }
    }

    for (let si = 0; si < states.length; si++) {
      const st = states[si], sn = chunkSnap[si];
      st.chunkStats.push({
        m: cIdx + 1,
        trades: st.closed.length - sn.trades,
        delta: Number((st.realizedUsd - sn.realizedUsd).toFixed(2)),
        endEq: Number((START_BALANCE + st.realizedUsd).toFixed(2))
      });
    }
  }

  console.log(`\n=== 90-DAY 1M FULL-OI V2 PRO-TRADER & ACTIVE MONITOR RESULTS (${((Date.now() - t0) / 1000).toFixed(1)}s) ===\n`);
  for (const p of PORTFOLIOS) {
    const r = states.find((s) => s.p.id === p.id && s.fName === 'REAL');
    const s = states.find((s) => s.p.id === p.id && s.fName === 'STRESS');
    const sum = (st) => {
      const wins = st.closed.filter((t) => t.usd > 0), losses = st.closed.filter((t) => t.usd <= 0);
      const gw = wins.reduce((a, t) => a + t.usd, 0), gl = Math.abs(losses.reduce((a, t) => a + t.usd, 0));
      const endEq = START_BALANCE + st.realizedUsd;
      const roi = ((endEq - START_BALANCE) / START_BALANCE) * 100;
      const byCoin = new Map();
      for (const t of st.closed) byCoin.set(t.sym, (byCoin.get(t.sym) || 0) + t.usd);
      const worstCoins = [...byCoin.entries()].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([k, v]) => `${k.replace('USDT', '')}(${v >= 0 ? '+' : ''}$${v.toFixed(0)})`).join(', ');
      return { endEq, profit: st.realizedUsd, roi, maxDd: st.maxDd, rdd: st.maxDd > 0 ? roi / st.maxDd : 0, trades: st.closed.length, wr: st.closed.length ? (wins.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, liqs: st.liqCount, worstCoins, chunks: st.chunkStats };
    };
    const rs = sum(r), ss = sum(s);
    console.log(`${p.label}`);
    console.log(`  REAL   : $1,000 -> $${rs.endEq.toFixed(2)} (${rs.profit >= 0 ? '+' : ''}$${rs.profit.toFixed(2)} | ${rs.roi >= 0 ? '+' : ''}${rs.roi.toFixed(1)}%) | ${rs.trades}t | WR ${rs.wr.toFixed(1)}% | PF ${rs.pf.toFixed(2)} | DD ${rs.maxDd.toFixed(1)}% | R/DD ${rs.rdd.toFixed(2)}x | Liq ${rs.liqs}`);
    console.log(`  STRESS : $1,000 -> $${ss.endEq.toFixed(2)} (${ss.profit >= 0 ? '+' : ''}$${ss.profit.toFixed(2)} | ${ss.roi >= 0 ? '+' : ''}${ss.roi.toFixed(1)}%) | ${ss.trades}t | WR ${ss.wr.toFixed(1)}% | PF ${ss.pf.toFixed(2)} | DD ${ss.maxDd.toFixed(1)}% | Liq ${ss.liqs}`);
    console.log(`  Months : ${rs.chunks.map((c) => `M${c.m}:${c.delta >= 0 ? '+' : ''}$${c.delta.toFixed(0)}->$${c.endEq.toFixed(0)}(${c.trades}t)`).join(' | ')}`);
    console.log(`  Worst  : ${rs.worstCoins}`);

    if (p.id === 'V2_ACTIVE_FULL_3X' || p.id === 'HYBRID_ACTIVE_3X') {
      const bySetup = new Map(), byExit = new Map();
      for (const t of r.closed) {
        const bs = bySetup.get(t.state) || { n: 0, w: 0, usd: 0 };
        bs.n++; if (t.usd > 0) bs.w++; bs.usd += t.usd; bySetup.set(t.state, bs);
        const be = byExit.get(t.exitReason) || { n: 0, w: 0, usd: 0 };
        be.n++; if (t.usd > 0) be.w++; be.usd += t.usd; byExit.set(t.exitReason, be);
      }
      console.log('  Setups : ' + [...bySetup.entries()].map(([k, v]) => `${k}:${v.n}t/${(v.w/v.n*100).toFixed(0)}%/${v.usd>=0?'+':''}$${v.usd.toFixed(0)}`).join(' | '));
      console.log('  Exits  : ' + [...byExit.entries()].map(([k, v]) => `${k}:${v.n}t/${v.usd>=0?'+':''}$${v.usd.toFixed(0)}`).join(' | '));
    }
    console.log('');
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
