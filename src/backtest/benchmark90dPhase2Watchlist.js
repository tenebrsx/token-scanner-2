/**
 * PHASE 2: Hybrid vs. Pure Watchlist-First Engine (90-Day 1m Full-OI Live-Parity Backtest)
 * Built strictly on locked Phase 1.5 Champion (P15D_V2FIX + src/engine/marketRegime.js v1.5)
 *
 * A/B Progression:
 *  - P15D_CTRL         : Locked Phase 1.5 Champion Control
 *  - P2A_HYBRID_WLLONG : P15D + Causal Desk 2 (WL_CAPITULATION_LONG replacing instant knife-catch CAP_FLIP)
 *  - P2B_HYBRID_GUARDS : P2A + Hyper-ATR (<=4.5% short / <=6.0% long) & Wide-SL (<=8.0%) Ceiling
 *  - P2C_HYBRID_PROT   : P2B + Pre-TP1 Winner Protection (at +1.2 ATR MFE, cut SL risk in half to -0.5R)
 *  - P2D_PURE_WL       : 100% Pure Watchlist-First Engine (4 Desks: WL_EXHAUSTION_SHORT, WL_CAPITULATION_LONG, WL_RETEST_SHORT, WL_FUNDING_TRAP_SHORT) + Guards + Prot
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';
import { classifyMarketRegime, createRegimeTracker } from '../engine/marketRegime.js';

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

const PORTFOLIOS = [
  { id: 'P15D_CTRL', label: 'P15D_CTRL (Locked Phase 1.5 Champion)', mode: 'CTRL', guards: false, preTp1Prot: false },
  { id: 'P2A_HYBRID_WLLONG', label: 'P2A_HYBRID_WLLONG (P15D + WL_CAPITULATION_LONG replacing instant CAP_FLIP)', mode: 'P2A', guards: false, preTp1Prot: false },
  { id: 'P2B_HYBRID_GUARDS', label: 'P2B_HYBRID_GUARDS (P2A + ATR<=4.5%/6% & SL<=8% Ceiling)', mode: 'P2A', guards: true, preTp1Prot: false },
  { id: 'P2C_HYBRID_PROT', label: 'P2C_HYBRID_PROT (P2B + Pre-TP1 +1.2 ATR Half-Risk Shield)', mode: 'P2A', guards: true, preTp1Prot: true },
  { id: 'P2D_PURE_WL', label: 'P2D_PURE_WL (100% Pure Watchlist-First: 4 Desks + Guards + Prot)', mode: 'P2D', guards: true, preTp1Prot: true },
  { id: 'P2E_PURE_WL_NOPROT', label: 'P2E_PURE_WL_NOPROT (100% Pure Watchlist-First: 4 Desks + Guards, No Pre-TP1)', mode: 'P2D', guards: true, preTp1Prot: false },
  { id: 'P2B_DIAG_MO', label: 'DIAGNOSTIC MONTHLY RULER ($1k/mo) — P2B_HYBRID_GUARDS', mode: 'P2A', guards: true, preTp1Prot: false, monthlyReset: true },
  { id: 'P2D_DIAG_MO', label: 'DIAGNOSTIC MONTHLY RULER ($1k/mo) — P2D_PURE_WL', mode: 'P2D', guards: true, preTp1Prot: true, monthlyReset: true }
];

const WCFG = { leverage: 3, maxPos: 6, tp1ScaleOutPct: 0.50, catSlPct: 0.16, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * 3600_000 };

async function main() {
  const t0 = Date.now();
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const btc15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const btcEma7d = new Float64Array(btc15.length);
  const kEma = 2 / (672 + 1);
  for (let i = 0; i < btc15.length; i++) {
    btcEma7d[i] = i === 0 ? btc15[i][4] : btc15[i][4] * kEma + btcEma7d[i - 1] * (1 - kEma);
  }

  const chunkLenMs = 30 * 86400_000;
  const states = [];
  for (const p of PORTFOLIOS) {
    for (const fName of ['REAL', 'STRESS']) {
      states.push({
        p, fName, friction: FRICTIONS[fName],
        open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
        realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0, chunkStats: [],
        audit: { maxConcurrent: 0, blkPos: 0, blkMrg: 0, blkCD: 0, blkGuard: 0, slTpCol: 0, halfRiskHits: 0 }
      });
    }
  }

  const regimeTracker = createRegimeTracker(2);
  const sigCooldownFix = new Map();
  const posPreCooldown = new Map();
  // Watchlist Desks (100% Causal)
  const wlShort = new Map();        // Desk 1: WL_EXHAUSTION_SHORT / WATCHLIST_SHORT
  const wlLong = new Map();         // Desk 2: WL_CAPITULATION_LONG
  const wlRetest = new Map();       // Desk 3: WL_RETEST_SHORT (armed from FLIP_SHORT / STRONG_SHORT)
  const wlFundTrap = new Map();     // Desk 4: WL_FUNDING_TRAP_SHORT
  const wlLongCd = new Map();
  const wlRetestCd = new Map();
  const wlFundTrapCd = new Map();

  for (let cIdx = 0; cIdx < 3; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === 2 ? roster.endTs + 14 * 60_000 : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(CHUNKS_V2_DIR, `c${cIdx + 1}`);
    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const st of states) {
      if (st.p.monthlyReset && cIdx > 0) {
        st.open.clear(); st.pending = []; st.lossCooldown.clear();
        st.realizedUsd = 0; st.peakEquity = START_BALANCE; st.maxDd = 0; st.liqCount = 0;
      }
      for (const sym of st.open.keys()) neededSet.add(sym);
      for (const p of st.pending) neededSet.add(p.sym);
    }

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

      const close24hAgo = candles15Obj[prevIdx15 - 95].close;
      const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
      const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
      let high24h = price, low24h = price;
      for (let k = prevIdx15 - 95; k <= prevIdx15; k++) {
        const c = candles15Obj[k];
        if (c.high > high24h) high24h = c.high;
        if (c.low < low24h) low24h = c.low;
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

      const prevC = candles15[candles15.length - 2];
      const prevC2 = candles15[candles15.length - 3];
      const prevRange = Math.max(1e-9, prevC.high - prevC.low);
      const upperWickPct = ((prevC.high - Math.max(prevC.open, prevC.close)) / prevRange) * 100;
      const lowerWickPct = ((Math.min(prevC.open, prevC.close) - prevC.low) / prevRange) * 100;
      const isLowerHigh15m = prevC.high < prevC2.high && price < prevC.close;
      const isHigherLow15m = prevC.low > prevC2.low && price > prevC.close;
      const rsi14 = computeRsi14(candles15);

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
      let low48 = Infinity, high48 = -Infinity;
      for (const c of slice48) { if (c.low < low48) low48 = c.low; if (c.high > high48) high48 = c.high; }
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
      const distToHighAtr = (high48 - price) / Math.max(atr, price * 0.005);
      return {
        ev, b1, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiChange24hPct,
        oiDivergenceBearish, retailPct: retailLongRatioPct, posIn24hRange, ddFrom24hHighPct,
        prevC, upperWickPct, lowerWickPct, isLowerHigh15m, isHigherLow15m, rsi14, spotCvdSlope,
        fundingRate, nextFundingTimeMs, distToLowAtr, distToHighAtr, atr, atrPct: (atr / price) * 100,
        vwap: ev.metrics?.vwap || 0, isRed1m: b1[4] < b1[1], isGreen1m: b1[4] > b1[1]
      };
    };

    const chunkSnap = states.map((s) => ({ realizedUsd: s.realizedUsd, trades: s.closed.length, liqCount: s.liqCount }));

    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
      const btc24hPct = roster.btcChange24hByTime[prev15] ?? 0;
      const bi = btcIdx.get(prev15);
      const btc4hPct = (bi !== undefined && bi >= 16) ? ((btc15[bi][4] - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;
      const btc7dPct = (bi !== undefined && bi >= 672) ? ((btc15[bi][4] - btc15[bi - 672][4]) / btc15[bi - 672][4]) * 100 : 0;
      const btcVsEma7dPct = (bi !== undefined && btcEma7d[bi] > 0) ? ((btc15[bi][4] - btcEma7d[bi]) / btcEma7d[bi]) * 100 : 0;

      const evalCache = new Map();
      const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

      // 1. Fill pending & manage open positions
      for (const st of states) {
        const fr = st.friction;
        const usedMargin = () => { let m = 0; for (const t of st.open.values()) m += t.margin; return m; };

        while (st.pending.length) {
          const p = st.pending.shift();
          if (st.open.has(p.sym)) continue;
          if ((st.lossCooldown.get(p.sym) || 0) > ts) { st.audit.blkCD++; continue; }
          if (st.open.size >= WCFG.maxPos) { st.audit.blkPos++; continue; }

          const ctx = symCtx.get(p.sym);
          const idx1 = ctx?.p1Idx.get(ts);
          if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1];
          const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
          const isShort = p.dir === 'SHORT';
          let sl = p.sl;
          if (isShort) sl = Number(Math.min(sl, fillPrice * (1 + WCFG.catSlPct)).toPrecision(6));
          else sl = Number(Math.max(sl, fillPrice * (1 - WCFG.catSlPct)).toPrecision(6));
          if (isShort && !(sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
          if (!isShort && !(sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

          const slDistPct = (Math.abs(sl - fillPrice) / fillPrice) * 100;
          if (st.p.guards) {
            const atrLim = isShort ? 4.5 : 6.0;
            if ((p.atrPct || 0) > atrLim || slDistPct > 8.0) { st.audit.blkGuard++; continue; }
          }

          const curEq = START_BALANCE + st.realizedUsd;
          const lev = WCFG.leverage;
          let margin = Math.max(WCFG.minMargin, Math.min(WCFG.maxMargin, Number((curEq * WCFG.compPct).toFixed(2))));
          const slDistFrac = Math.abs(sl - fillPrice) / fillPrice;
          const riskMargin = (curEq * WCFG.riskCapPct) / (lev * Math.max(0.005, slDistFrac));
          margin = Math.max(WCFG.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
          if (curEq - usedMargin() < margin) { st.audit.blkMrg++; continue; }

          st.open.set(p.sym, {
            sym: p.sym, state: p.state, dir: p.dir, regime: p.regime, entry: fillPrice, lastPrice: fillPrice, sl, origSl: sl,
            tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015, liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
            tp1Done: false, halfRiskActive: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
            margin, leverage: lev, notional: Number((margin * lev).toFixed(2))
          });
          if (st.open.size > st.audit.maxConcurrent) st.audit.maxConcurrent = st.open.size;
        }

        for (const [sym, tr] of [...st.open.entries()]) {
          const ctx = symCtx.get(sym);
          const idx1 = ctx?.p1Idx.get(ts);
          if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1];
          const isShort = tr.dir === 'SHORT';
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
          if (slHit && (tp1Hit || tp2Hit)) st.audit.slTpCol++;
          let exitPrice = null, exitReason = null;

          if (liqHit) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
          else if (slHit) {
            const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
            exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
            if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
            else {
              exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : (tr.halfRiskActive ? 'HALF_RISK_SL' : 'HARD_SL')));
              if (exitReason === 'HALF_RISK_SL') st.audit.halfRiskHits++;
            }
          } else if (tp2Hit) { exitPrice = tr.tp2; exitReason = 'TP2_HIT'; }
          else {
            if (tp1Hit) { tr.tp1Done = true; tr.sl = tr.entry; }
            // Pre-TP1 Half-Risk Shield: if trade reaches +1.2 ATR green, cut SL distance in half (-0.5R)
            if (st.p.preTp1Prot && !tr.tp1Done && !tr.halfRiskActive && tr.mfeAtr >= 1.2) {
              const halfSl = isShort ? (tr.entry + (tr.origSl - tr.entry) * 0.5) : (tr.entry - (tr.entry - tr.origSl) * 0.5);
              if ((isShort && halfSl < tr.sl) || (!isShort && halfSl > tr.sl)) { tr.sl = Number(halfSl.toPrecision(6)); tr.halfRiskActive = true; }
            }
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
            if (tr.mins >= MAX_HOLD_1M) {
              exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
              exitReason = 'TIME_EXIT';
            }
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
            st.closed.push({ sym: tr.sym, state: tr.state, dir: tr.dir, regime: tr.regime, netPct: net, usd, exitReason, chunk: cIdx + 1 });
            st.open.delete(sym);
          }
        }
      }

      // 2. Causal Market Regime v1.5 (with 2-bar 15m Hysteresis)
      const snapTokens = [];
      for (const sym of top18) {
        const r = getEval(sym);
        if (!r) continue;
        snapTokens.push({ change24hPct: r.change24hPct, fundingRate: r.fundingRate, atrPct: r.atrPct, oiChange24hPct: r.oiChange24hPct });
      }
      const mktRaw = classifyMarketRegime({ btc1hPct, btc4hPct, btc24hPct, btc7dPct, btcVsEma7dPct, tokens: snapTokens });
      const mkt = regimeTracker.update(ts, mktRaw);
      const reg = mkt.regime;
      const breadthGreenPct = mktRaw.breadthGreenPct;

      const sigsByMode = { CTRL: [], P2A: [], P2D: [] };
      const allowsLong = (reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC' || reg === 'NEUTRAL_CHOP');
      const allowsShortStd = (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP');

      const checkRegimeShort = (r) => {
        if (reg === 'PANIC_CAPITULATION') return false;
        const okReg = allowsShortStd || ((reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC') && r.change24hPct >= 25 && r.oiChangePct < 0);
        return okReg && r.oiChangePct < 2 && r.atrPct >= 1.5 && (
          r.retailPct >= 70 || (r.posIn24hRange < 35 && r.oiChange24hPct < 15) || (r.fundingRate * 100 >= 0.05 && r.oiChangePct < 0)
        );
      };

      // ============================================================
      // DESK 1: WL_EXHAUSTION_SHORT (Proven WATCHLIST_SHORT)
      // ============================================================
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (!wlShort.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 18 && z >= 2.0))) {
          wlShort.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
        }
      }
      for (const [sym, w] of [...wlShort.entries()]) {
        if (ts - w.armedTs > 12 * 3_600_000) { wlShort.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > w.peakPrice) { w.peakPrice = r.b1[2]; w.peakTs = ts; }
        const minsSincePeak = (ts - w.peakTs) / 60_000;
        const pbPct = ((w.peakPrice - r.b1[4]) / w.peakPrice) * 100;
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        const oiFading = r.oiUsd === 0 || r.oiChangePct <= 1.0 || r.oiDivergenceBearish;
        if (notVetoed && minsSincePeak >= 15 && pbPct >= 1.5 && pbPct <= 6.0 && r.spotCvdSlope <= -10 && oiFading && btc1hPct < 1.0) {
          const price = r.b1[4];
          const sl = Number((w.peakPrice + r.atr * 0.6).toPrecision(6));
          const tp1 = r.vwap > 0 && r.vwap < price ? r.vwap : Number((price - r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - r.atr * 1.8).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0 && checkRegimeShort(r)) {
            const sig = { sym, state: 'WATCHLIST_SHORT', dir: 'SHORT', regime: reg, refPrice: price, sl, tp1, tp2, atr: r.atr, atrPct: r.atrPct };
            sigsByMode.CTRL.push(sig);
            sigsByMode.P2A.push(sig);
            sigsByMode.P2D.push(sig);
            wlShort.delete(sym);
          }
        }
      }

      // ============================================================
      // DESK 2: WL_CAPITULATION_LONG (Mirror Long Watchlist Desk)
      // ============================================================
      for (const sym of top18) {
        if (wlLong.has(sym) || (wlLongCd.get(sym) || 0) > ts) continue;
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (code === 'CAPITULATION_FLIP' || r.ddFrom24hHighPct >= 30 || (r.change24hPct <= -14 && z <= -1.8)) {
          wlLong.set(sym, { armedTs: ts, troughTs: ts, troughPrice: r.b1[3] });
        }
      }
      for (const [sym, w] of [...wlLong.entries()]) {
        if (ts - w.armedTs > 12 * 3_600_000) { wlLong.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[3] < w.troughPrice) { w.troughPrice = r.b1[3]; w.troughTs = ts; }
        const minsSinceTrough = (ts - w.troughTs) / 60_000;
        const bouncePct = ((r.b1[4] - w.troughPrice) / Math.max(1e-9, w.troughPrice)) * 100;
        const oiStabilizing = r.oiUsd === 0 || r.oiChangePct >= -4.0;
        const chartTurn = r.isHigherLow15m || r.lowerWickPct >= 30 || r.isGreen1m;
        if (
          allowsLong && btc1hPct > -1.5 && r.atrPct >= 1.5 && r.vol24hM >= 20 &&
          minsSinceTrough >= 15 && bouncePct >= 1.5 && bouncePct <= 6.0 &&
          chartTurn && r.spotCvdSlope >= 12 && oiStabilizing && r.distToHighAtr >= 1.2
        ) {
          const price = r.b1[4];
          const sl = Number(Math.max(w.troughPrice - r.atr * 0.6, price - r.atr * 2.0).toPrecision(6));
          const tp1 = Number((r.vwap > price + r.atr * 1.0 ? r.vwap : price + r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 + r.atr * 2.2).toPrecision(6));
          if (sl < price && tp1 > price && tp2 > tp1) {
            const sig = { sym, state: 'WL_CAPITULATION_LONG', dir: 'LONG', regime: reg, refPrice: price, sl, tp1, tp2, atr: r.atr, atrPct: r.atrPct };
            sigsByMode.P2A.push(sig);
            sigsByMode.P2D.push(sig);
            wlLong.delete(sym);
            wlLongCd.set(sym, ts + 4 * 3_600_000);
          }
        }
      }

      // ============================================================
      // DESK 3: WL_RETEST_SHORT (Upgrades instant FLIP_SHORT / STRONG_SHORT)
      // ============================================================
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const { ev, distToLowAtr } = r;
        const code = ev.state.code;
        if (!ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
        if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP') {
          if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;
          const dir = ev.tradePlan.direction;
          if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) continue;
          let adjSl = ev.tradePlan.stopLoss;
          if (dir === 'LONG') adjSl = Math.max(adjSl, r.b1[4] - r.atr * 1.8);
          const sig = { sym, state: code, dir, regime: reg, refPrice: r.b1[4], sl: Number(adjSl.toPrecision(6)), tp1: ev.tradePlan.tp1, tp2: ev.tradePlan.tp2, atr: r.atr, atrPct: r.atrPct };

          if (dir === 'LONG' && code === 'CAPITULATION_FLIP' && r.ddFrom24hHighPct >= 35 && allowsLong) {
            sigsByMode.CTRL.push(sig); // CTRL keeps instant CAPITULATION_FLIP; P2A & P2D use WL_CAPITULATION_LONG!
          } else if (dir === 'SHORT' && checkRegimeShort(r)) {
            sigsByMode.CTRL.push(sig);
            sigsByMode.P2A.push(sig);
            // For P2D (Pure Watchlist), arm a 90m retest ticket instead of firing instantly!
            if (!wlRetest.has(sym) && (wlRetestCd.get(sym) || 0) <= ts) {
              wlRetest.set(sym, { armedTs: ts, origState: code, armedPrice: r.b1[4], retestHigh: r.b1[2], sawBounce: false });
            }
          }
        }
      }
      for (const [sym, w] of [...wlRetest.entries()]) {
        if (ts - w.armedTs > 90 * 60_000 || reg === 'PANIC_CAPITULATION') { wlRetest.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > w.retestHigh) w.retestHigh = r.b1[2];
        const minsSinceArm = (ts - w.armedTs) / 60_000;
        if (r.b1[2] >= w.armedPrice * 1.004) w.sawBounce = true;
        // Trigger on failed weak bounce or confirmed continuation after >= 5m with red 1m + negative CVD
        if (minsSinceArm >= 5 && (w.sawBounce || minsSinceArm >= 15) && r.isRed1m && r.spotCvdSlope <= -12 && btc1hPct < 1.0 && checkRegimeShort(r)) {
          const price = r.b1[4];
          const sl = Number(Math.max(w.retestHigh + r.atr * 0.5, price + r.atr * 1.8).toPrecision(6));
          const tp1 = Number((r.vwap > 0 && r.vwap < price - r.atr * 0.8 ? r.vwap : price - r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - r.atr * 2.0).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
            sigsByMode.P2D.push({ sym, state: 'WL_RETEST_SHORT', dir: 'SHORT', regime: reg, refPrice: price, sl, tp1, tp2, atr: r.atr, atrPct: r.atrPct });
            wlRetest.delete(sym);
            wlRetestCd.set(sym, ts + 3 * 3_600_000);
          }
        }
      }

      // ============================================================
      // DESK 4: WL_FUNDING_TRAP_SHORT (Crowded Long Flush Watchlist for P2D)
      // + POS_FUND_PRE for CTRL & P2A
      // ============================================================
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        // Desk 4 Arming (for P2D)
        if (!wlFundTrap.has(sym) && (wlFundTrapCd.get(sym) || 0) <= ts && r.fundingRate >= 0.0005 && r.retailPct >= 68 && r.atrPct >= 1.5 && r.vol24hM >= 20) {
          wlFundTrap.set(sym, { armedTs: ts, peakPrice: r.b1[2], peakTs: ts });
        }
        // Legacy POS_FUND_PRE (for CTRL & P2A)
        if ((posPreCooldown.get(sym) || 0) <= ts) {
          const minsToFunding = (r.nextFundingTimeMs - ts) / 60_000;
          if (minsToFunding >= 2 && minsToFunding <= 20 && r.fundingRate >= 0.0005 && r.spotCvdSlope <= -12 && r.b1[4] < r.b1[1]) {
            const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
            if (notVetoed && r.distToLowAtr >= 1.0 && btc1hPct < 1.0 && checkRegimeShort(r)) {
              const price = r.b1[4];
              const sl = Number((r.b1[2] + r.atr * 1.2).toPrecision(6));
              const slDistPct = ((sl - price) / price) * 100;
              if (slDistPct >= 1.2 && slDistPct <= 6.0) {
                const sig = { sym, state: 'POS_FUND_PRE', dir: 'SHORT', regime: reg, refPrice: price, sl, tp1: Number((price - r.atr * 1.5).toPrecision(6)), tp2: Number((price - r.atr * 3.2).toPrecision(6)), atr: r.atr, atrPct: r.atrPct };
                sigsByMode.CTRL.push(sig);
                sigsByMode.P2A.push(sig);
                posPreCooldown.set(sym, ts + 4 * 3_600_000);
              }
            }
          }
        }
      }
      for (const [sym, w] of [...wlFundTrap.entries()]) {
        if (ts - w.armedTs > 4 * 3_600_000 || reg === 'PANIC_CAPITULATION') { wlFundTrap.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > w.peakPrice) { w.peakPrice = r.b1[2]; w.peakTs = ts; }
        const minsSincePeak = (ts - w.peakTs) / 60_000;
        if (
          allowsShortStd && btc1hPct < 1.0 && minsSincePeak >= 10 &&
          (r.isLowerHigh15m || r.upperWickPct >= 30) && r.isRed1m &&
          r.spotCvdSlope <= -15 && r.oiChangePct < 1.5 && r.distToLowAtr >= 1.0
        ) {
          const price = r.b1[4];
          const sl = Number(Math.max(w.peakPrice + r.atr * 0.5, price + r.atr * 1.8).toPrecision(6));
          const tp1 = Number((r.vwap > 0 && r.vwap < price - r.atr * 0.8 ? r.vwap : price - r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - r.atr * 2.0).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
            sigsByMode.P2D.push({ sym, state: 'WL_FUNDING_TRAP_SHORT', dir: 'SHORT', regime: reg, refPrice: price, sl, tp1, tp2, atr: r.atr, atrPct: r.atrPct });
            wlFundTrap.delete(sym);
            wlFundTrapCd.set(sym, ts + 4 * 3_600_000);
          }
        }
      }

      // Fixed V2_EXHAUSTION_SHORT (for CTRL & P2A only — P2D is 100% Pure Watchlist!)
      if (allowsShortStd) {
        for (const sym of top18) {
          if ((sigCooldownFix.get(sym) || 0) > ts) continue;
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
              const sig = { sym, state: 'V2_EXHAUSTION_SHORT', dir: 'SHORT', regime: reg, refPrice: price, sl, tp1, tp2, atr, atrPct: r.atrPct };
              sigsByMode.CTRL.push(sig);
              sigsByMode.P2A.push(sig);
              sigCooldownFix.set(sym, ts + 2 * 3_600_000);
            }
          }
        }
      }

      for (const st of states) {
        const arr = sigsByMode[st.p.mode] || [];
        for (const sig of arr) {
          if (st.pending.some((x) => x.sym === sig.sym)) continue;
          st.pending.push(sig);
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

    for (let si = 0; si < states.length; si++) {
      const st = states[si], sn = chunkSnap[si];
      const mClosed = st.closed.slice(sn.trades);
      const mWins = mClosed.filter((t) => t.usd > 0), mLoss = mClosed.filter((t) => t.usd <= 0);
      const mGw = mWins.reduce((a, t) => a + t.usd, 0), mGl = Math.abs(mLoss.reduce((a, t) => a + t.usd, 0));
      const mCoin = new Map();
      for (const t of mClosed) mCoin.set(t.sym, (mCoin.get(t.sym) || 0) + t.usd);
      const mWorst = [...mCoin.entries()].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([k, v]) => `${k.replace('USDT', '')}(${v >= 0 ? '+' : ''}$${v.toFixed(0)})`).join(', ');
      st.chunkStats.push({
        m: cIdx + 1, trades: mClosed.length, wr: mClosed.length ? (mWins.length / mClosed.length) * 100 : 0,
        pf: mGl > 0 ? mGw / mGl : 0, delta: Number((st.realizedUsd - sn.realizedUsd).toFixed(2)),
        endEq: Number((START_BALANCE + st.realizedUsd).toFixed(2)),
        roi: Number((((START_BALANCE + st.realizedUsd - START_BALANCE) / START_BALANCE) * 100).toFixed(1)),
        maxDd: Number(st.maxDd.toFixed(1)), liqs: st.liqCount - sn.liqCount, worst: mWorst
      });
    }
  }

  console.log(`\n=== PHASE 2: HYBRID vs. PURE WATCHLIST-FIRST ENGINE (${((Date.now() - t0) / 1000).toFixed(1)}s) ===\n`);
  for (const p of PORTFOLIOS) {
    if (p.monthlyReset) continue;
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
      return { endEq, profit: st.realizedUsd, roi, maxDd: st.maxDd, rdd: st.maxDd > 0 ? roi / st.maxDd : 0, trades: st.closed.length, wr: st.closed.length ? (wins.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, liqs: st.liqCount, worstCoins, chunks: st.chunkStats, audit: st.audit };
    };
    const rs = sum(r), ss = sum(s);
    console.log(`${p.label}`);
    console.log(`  REAL   : $1,000 -> $${rs.endEq.toFixed(2)} (${rs.profit >= 0 ? '+' : ''}$${rs.profit.toFixed(2)} | ${rs.roi >= 0 ? '+' : ''}${rs.roi.toFixed(1)}%) | ${rs.trades}t | WR ${rs.wr.toFixed(1)}% | PF ${rs.pf.toFixed(2)} | DD ${rs.maxDd.toFixed(1)}% | R/DD ${rs.rdd.toFixed(2)}x | Liq ${rs.liqs}`);
    console.log(`  STRESS : $1,000 -> $${ss.endEq.toFixed(2)} (${ss.profit >= 0 ? '+' : ''}$${ss.profit.toFixed(2)} | ${ss.roi >= 0 ? '+' : ''}${ss.roi.toFixed(1)}%) | ${ss.trades}t | WR ${ss.wr.toFixed(1)}% | PF ${ss.pf.toFixed(2)} | DD ${ss.maxDd.toFixed(1)}% | Liq ${ss.liqs}`);
    console.log(`  Months : ${rs.chunks.map((c) => `M${c.m}:${c.delta >= 0 ? '+' : ''}$${c.delta.toFixed(0)}->$${c.endEq.toFixed(0)}(${c.trades}t)`).join(' | ')}`);
    console.log(`  Worst  : ${rs.worstCoins}`);
    console.log(`  Audit  : maxPos=${rs.audit.maxConcurrent} | blkPos=${rs.audit.blkPos} blkMrg=${rs.audit.blkMrg} blkCD=${rs.audit.blkCD} blkGuard=${rs.audit.blkGuard} | halfRisk=${rs.audit.halfRiskHits} | slTpCol=${rs.audit.slTpCol}\n`);
  }

  for (const id of ['P2B_HYBRID_GUARDS', 'P2D_PURE_WL']) {
    const st = states.find((s) => s.p.id === id && s.fName === 'REAL');
    console.log(`-- PER-SETUP / DESK BREAKDOWN (${id}, REAL) --`);
    const sm = new Map();
    for (const t of st.closed) {
      const s = sm.get(t.state) || { state: t.state, dir: t.dir, tot: 0, wins: 0, usd: 0, gw: 0, gl: 0, m: { 1: [0, 0], 2: [0, 0], 3: [0, 0] } };
      s.tot++; s.usd += t.usd; if (t.usd > 0) { s.wins++; s.gw += t.usd; } else s.gl += Math.abs(t.usd);
      s.m[t.chunk][0]++; s.m[t.chunk][1] += t.usd;
      sm.set(t.state, s);
    }
    for (const s of [...sm.values()].sort((a, b) => b.usd - a.usd)) {
      console.log(`  ${s.state.padEnd(22)} (${s.dir.padEnd(5)}) | ${String(s.tot).padStart(3)}t | WR ${((s.wins / s.tot) * 100).toFixed(1).padStart(5)}% | PF ${(s.gl > 0 ? s.gw / s.gl : 0).toFixed(2)} | Net ${s.usd >= 0 ? '+' : ''}$${s.usd.toFixed(0).padStart(5)} | M1:${s.m[1][1] >= 0 ? '+' : ''}$${s.m[1][1].toFixed(0)}(${s.m[1][0]}t) M2:${s.m[2][1] >= 0 ? '+' : ''}$${s.m[2][1].toFixed(0)}(${s.m[2][0]}t) M3:${s.m[3][1] >= 0 ? '+' : ''}$${s.m[3][1].toFixed(0)}(${s.m[3][0]}t)`);
    }
    console.log('');
  }

  console.log(`-- DIAGNOSTIC MONTHLY RULER ($1,000 FRESH START PER MONTH — PURELY FOR MEASURING CONSISTENCY) --`);
  for (const p of PORTFOLIOS.filter((x) => x.monthlyReset)) {
    console.log(`${p.label}`);
    for (const fName of ['REAL', 'STRESS']) {
      const st = states.find((s) => s.p.id === p.id && s.fName === fName);
      console.log(`  [${fName}]`);
      for (const c of st.chunkStats) {
        const rdd = c.maxDd > 0 ? (c.roi / c.maxDd).toFixed(2) : '0.00';
        console.log(`    M${c.m}: $1,000 -> $${c.endEq.toFixed(2)} (${c.delta >= 0 ? '+' : ''}$${c.delta.toFixed(2)} | ${c.roi >= 0 ? '+' : ''}${c.roi.toFixed(1)}%) | ${c.trades}t | WR ${c.wr.toFixed(1)}% | PF ${c.pf.toFixed(2)} | DD ${c.maxDd.toFixed(1)}% | R/DD ${rdd}x | Liq ${c.liqs} | Worst: ${c.worst}`);
      }
    }
    console.log('');
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
