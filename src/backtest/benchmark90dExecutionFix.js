/**
 * 90-Day 1m Full-OI Execution Engine Benchmark
 * Tests whether EXECUTION GEOMETRY (SL/TP/Trail/TP1 scale-out/early cut/entry confirmation)
 * is the #1 profit driver on HIGH-FREQUENCY Wallet D & E signals (600-1,500+ trades / 90d).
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

const CORE5 = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE']);

// Clean high-frequency entry filter: ONLY remove dead/flat coins (ATR < 2.0%) & active OI squeezes (OI1h >= +3%)
// Plus on CAP_FLIP longs require clear 1m buyer pushback (green 1m bar + spotCvdSlope >= +10)
const isAliveConfirmed = (s) => {
  if (s.atrPct < 2.0) return false;
  if (s.dir === 'SHORT') return s.oiChangePct < 3.0 && s.isRed1m;
  return s.isGreen1m && s.spotCvdSlope >= 10; // Long pushback confirmation
};

// Same + basic macro crash protection (BTC7d > -8%, Breadth >= 20% on shorts) — still high frequency!
const isAliveMacro = (s) => {
  if (!isAliveConfirmed(s)) return false;
  if (s.btc4hPct <= -2.0) return false;
  if (s.dir === 'SHORT' && (s.btc7dPct <= -8.0 || s.breadthGreenPct < 20)) return false;
  return true;
};

const PORTFOLIOS = [
  // 1. Live Base Wallet D & E (unchanged execution)
  {
    id: 'BASE_E', label: 'Live Base Wallet E (5x · Unchanged Exec)',
    leverage: 5, execMode: 'LEGACY', tp1ScaleOutPct: 0.65, catSlPct: 0.165, maxHold: 480,
    compPct: 0.10, minMargin: 60, maxMargin: 250, riskCapPct: null, lossCdMs: 3600_000,
    accept: (s) => CORE5.has(s.state)
  },
  {
    id: 'BASE_D', label: 'Live Base Wallet D (3x · Unchanged Exec)',
    leverage: 3, execMode: 'LEGACY', tp1ScaleOutPct: 0.50, catSlPct: 0.20, maxHold: 480,
    compPct: 0.10, minMargin: 60, maxMargin: 250, riskCapPct: null, lossCdMs: 3600_000,
    accept: () => true
  },

  // 2. EXEC FIX ONLY on ALL Wallet D signals (zero signal filtering! pure execution test)
  {
    id: 'EXEC_RR_ALL', label: 'Exec-Fix A (ALL D Sigs · 2.2xATR SL · 30%TP1@2x · Trail)',
    leverage: 3, execMode: 'ATR_TRAIL', slAtr: 2.2, minSlPct: 3.0, maxSlPct: 12.0,
    tp1Atr: 2.0, tp1ScaleOutPct: 0.30, tp2Atr: 5.5, trailStartAtr: 2.2, trailDistAtr: 1.5, maxHold: 720,
    compPct: 0.15, minMargin: 25, maxMargin: 600, riskCapPct: 0.04, lossCdMs: 2 * 3600_000,
    accept: () => true
  },

  // 3. EXEC FIX + DEAD-COIN/PUSHBACK FILTER (High Frequency ~900-1,200 trades!)
  {
    id: 'EXEC_ALIVE_TRAIL', label: 'Exec-Fix B (Alive ATR>=2% + Pushback · 2.2xSL · 30%TP1 · Trail)',
    leverage: 3, execMode: 'ATR_TRAIL', slAtr: 2.2, minSlPct: 3.0, maxSlPct: 12.0,
    tp1Atr: 2.0, tp1ScaleOutPct: 0.30, tp2Atr: 5.5, trailStartAtr: 2.2, trailDistAtr: 1.5, maxHold: 720,
    compPct: 0.15, minMargin: 25, maxMargin: 600, riskCapPct: 0.04, lossCdMs: 2 * 3600_000,
    accept: isAliveConfirmed
  },

  // 4. EXEC FIX + WIDE RUNNER (NO EARLY TP1 CHOKE! Full position rides Chandelier Trail!)
  {
    id: 'EXEC_RUNNER_ALIVE', label: 'Exec-Fix C (Alive + Pushback · NO TP1 Choke · 2.5xSL · Trail)',
    leverage: 3, execMode: 'PURE_TRAIL', slAtr: 2.5, minSlPct: 3.5, maxSlPct: 14.0,
    tp1Atr: 0, tp1ScaleOutPct: 0.0, tp2Atr: 7.0, trailStartAtr: 2.0, trailDistAtr: 1.6, maxHold: 720,
    compPct: 0.15, minMargin: 25, maxMargin: 600, riskCapPct: 0.04, lossCdMs: 2 * 3600_000,
    accept: isAliveConfirmed
  },

  // 5. EXEC FIX + ALIVE + MACRO SHIELD (High Frequency + Execution + Macro)
  {
    id: 'EXEC_MACRO_TRAIL', label: 'Exec-Fix D (Alive + Macro + Pushback · 2.2xSL · 30%TP1 · Trail)',
    leverage: 3, execMode: 'ATR_TRAIL', slAtr: 2.2, minSlPct: 3.0, maxSlPct: 12.0,
    tp1Atr: 2.0, tp1ScaleOutPct: 0.30, tp2Atr: 5.5, trailStartAtr: 2.2, trailDistAtr: 1.5, maxHold: 720,
    compPct: 0.18, minMargin: 25, maxMargin: 800, riskCapPct: 0.04, lossCdMs: 2 * 3600_000,
    accept: isAliveMacro
  },

  // 6. EXEC FIX + PURE RUNNER + MACRO SHIELD (3x & 4x)
  {
    id: 'EXEC_MACRO_RUNNER', label: 'Exec-Fix E (Alive + Macro + Pushback · Pure Trail · 5%Risk)',
    leverage: 3, execMode: 'PURE_TRAIL', slAtr: 2.5, minSlPct: 3.5, maxSlPct: 14.0,
    tp1Atr: 0, tp1ScaleOutPct: 0.0, tp2Atr: 7.0, trailStartAtr: 2.0, trailDistAtr: 1.6, maxHold: 720,
    compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 2 * 3600_000,
    accept: isAliveMacro
  },

  // 7. LEGACY EXEC + ALIVE + MACRO (Control group: isolate how much is Exec vs Filter!)
  {
    id: 'LEGACY_ALIVE_MACRO', label: 'Control (Alive + Macro + Pushback · LEGACY Exec · 4%Risk)',
    leverage: 3, execMode: 'LEGACY', tp1ScaleOutPct: 0.50, catSlPct: 0.18, maxHold: 480,
    compPct: 0.18, minMargin: 25, maxMargin: 800, riskCapPct: 0.04, lossCdMs: 2 * 3600_000,
    accept: isAliveMacro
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
      const close24hAgo = candles15Obj[prevIdx15 - 95].close;
      const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
      const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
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
      const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
      const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
      const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
      const oiUsd = metrics.oi1h?.[prev1h] || 0;
      let oiChangePct = 0, oiDivergenceBearish = false;
      if (oiUsd > 0) {
        const earlierOi = metrics.oi1h[prev1h - 3_600_000] || oiUsd;
        oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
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
        ev, b1, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiDivergenceBearish,
        retailPct: retailLongRatioPct, spotCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr,
        atrPct: (atr / price) * 100, vwap: ev.metrics?.vwap || 0,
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

      for (const st of states) {
        const wCfg = st.p;
        const fr = st.friction;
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
          const atr = p.atr || fillPrice * 0.015;

          // Build execution geometry based on execMode
          let sl = p.sl, tp1 = p.tp1, tp2 = p.tp2;
          if (wCfg.execMode === 'ATR_TRAIL' || wCfg.execMode === 'PURE_TRAIL') {
            let slDist = atr * wCfg.slAtr;
            const minSl = fillPrice * (wCfg.minSlPct / 100);
            const maxSl = fillPrice * (wCfg.maxSlPct / 100);
            slDist = Math.max(minSl, Math.min(maxSl, slDist));
            sl = Number((isShort ? fillPrice + slDist : fillPrice - slDist).toPrecision(6));
            tp1 = wCfg.tp1Atr > 0
              ? Number((isShort ? fillPrice - atr * wCfg.tp1Atr : fillPrice + atr * wCfg.tp1Atr).toPrecision(6))
              : 0;
            tp2 = Number((isShort ? fillPrice - atr * wCfg.tp2Atr : fillPrice + atr * wCfg.tp2Atr).toPrecision(6));
            if (isShort && tp2 <= 0) tp2 = Number((fillPrice * 0.4).toPrecision(6));
          } else {
            if (isShort && !(sl > fillPrice && tp1 < fillPrice && tp2 < fillPrice)) continue;
            if (!isShort && !(sl < fillPrice && tp1 > fillPrice && tp2 > fillPrice)) continue;
          }

          const curEq = START_BALANCE + st.realizedUsd;
          const lev = wCfg.leverage;
          let margin = Math.max(wCfg.minMargin, Math.min(wCfg.maxMargin, Number((curEq * wCfg.compPct).toFixed(2))));
          if (wCfg.riskCapPct) {
            const slDistFrac = Math.abs(sl - fillPrice) / fillPrice;
            const riskMargin = (curEq * wCfg.riskCapPct) / (lev * Math.max(0.005, slDistFrac));
            margin = Math.max(wCfg.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
          }
          if (curEq - usedMargin() < margin) continue;

          st.open.set(p.sym, {
            sym: p.sym, state: p.state, dir: p.dir, entry: fillPrice, lastPrice: fillPrice, sl, tp1, tp2,
            atr, liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
            tp1Done: false, lockActive: false, lock2Active: false, trailActive: false,
            bestFavPrice: fillPrice, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
            margin, leverage: lev, notional: Number((margin * lev).toFixed(2))
          });
        }

        for (const [sym, tr] of [...st.open.entries()]) {
          const ctx = symCtx.get(sym);
          const idx1 = ctx?.p1Idx.get(ts);
          if (idx1 === undefined) continue;
          const b1 = ctx.perp1m[idx1];
          const isShort = tr.dir === 'SHORT';
          tr.mins++; tr.lastPrice = b1[4];
          const favPrice = isShort ? b1[3] : b1[2];
          if ((isShort && favPrice < tr.bestFavPrice) || (!isShort && favPrice > tr.bestFavPrice)) tr.bestFavPrice = favPrice;
          const favDist = isShort ? (tr.entry - tr.bestFavPrice) : (tr.bestFavPrice - tr.entry);
          const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
          if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
          if (favDist > tr.mfeDist) tr.mfeDist = favDist;
          const fRate = fundingByTime.get(sym)?.get(ts);
          if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - wCfg.tp1ScaleOutPct) : 1.0);

          const liqHit = !tr.tp1Done && (isShort ? b1[2] >= tr.liqPrice : b1[3] <= tr.liqPrice);
          const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
          const tp1Hit = tr.tp1 > 0 && !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
          const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
          let exitPrice = null, exitReason = null;

          if (liqHit) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
          else if (slHit) {
            const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
            exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
            if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
            else exitReason = tr.trailActive ? 'TRAIL_STOP' : (tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL')));
          } else if (tp2Hit) { exitPrice = tr.tp2; exitReason = 'TP2_HIT'; }
          else {
            if (wCfg.execMode === 'LEGACY') {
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
            } else {
              // ATR_TRAIL or PURE_TRAIL: Don't move to tight BE instantly on TP1! Use smooth Chandelier Trail once MFE >= trailStartAtr
              if (tp1Hit && wCfg.tp1ScaleOutPct > 0) {
                tr.tp1Done = true;
                // Move SL to -0.5x ATR (breathing room, not instant BE wick-out!)
                const breatheSl = isShort ? (tr.entry + tr.atr * 0.5) : (tr.entry - tr.atr * 0.5);
                if ((isShort && breatheSl < tr.sl) || (!isShort && breatheSl > tr.sl)) tr.sl = Number(breatheSl.toPrecision(6));
              }
              if (tr.mfeAtr >= wCfg.trailStartAtr) {
                const trailSl = isShort
                  ? (tr.bestFavPrice + tr.atr * wCfg.trailDistAtr)
                  : (tr.bestFavPrice - tr.atr * wCfg.trailDistAtr);
                if ((isShort && trailSl < tr.sl) || (!isShort && trailSl > tr.sl)) {
                  tr.sl = Number(trailSl.toPrecision(6));
                  tr.trailActive = true;
                }
              }
            }
            if (tr.mins >= wCfg.maxHold) { exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6)); exitReason = 'TIME_EXIT'; }
          }

          if (exitPrice !== null) {
            let net, usd;
            if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = -100 / tr.leverage; }
            else {
              const gross = (tr.tp1Done && wCfg.tp1ScaleOutPct > 0)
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

      let greenCnt = 0, validCnt = 0;
      for (const sym of top18) { const r = getEval(sym); if (!r) continue; validCnt++; if (r.change24hPct > 0) greenCnt++; }
      const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;
      const curSigs = [];
      const pushSig = (sym, state, dir, sl, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        curSigs.push({
          sym, state, dir, refPrice: r.b1[4], sl, tp1, tp2, atr: r.atr, atrPct: r.atrPct,
          btc1hPct, btc4hPct, btc7dPct, breadthGreenPct, vol24hM: r.vol24hM,
          retailPct: r.retailPct, oiChangePct: r.oiChangePct, fundingRatePct: r.fundingRate * 100,
          spotCvdSlope: r.spotCvdSlope, isRed1m: r.isRed1m, isGreen1m: r.isGreen1m
        });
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
            pushSig(sym, 'FUNDING_UNWIND', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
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
              pushSig(sym, 'POS_FUND_PRE', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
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
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { pushSig(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
        }
      }
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const { ev, distToLowAtr } = r;
        const code = ev.state.code;
        if (!ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
        if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP' || code === 'STRONG_LONG') {
          if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;
          if (code === 'STRONG_LONG') {
            const z = ev.metrics?.zScore ?? 0;
            const oiOk = r.oiUsd === 0 || r.oiChangePct >= 10;
            if (!(r.spotCvdSlope < 90 && z >= 1.0 && oiOk && r.fundingRate <= 0.0001)) continue;
          }
          pushSig(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }

      if (curSigs.length) {
        for (const st of states) {
          const wCfg = st.p;
          for (const sig of curSigs) {
            if (!wCfg.accept(sig) || st.open.has(sig.sym) || (st.lossCooldown.get(sig.sym) || 0) > ts || st.pending.some((x) => x.sym === sig.sym)) continue;
            let sl = sig.sl;
            if (wCfg.execMode === 'LEGACY') {
              if (sig.dir === 'LONG') { sl = Math.max(sl, sig.refPrice - sig.atr * 1.8); sl = Math.max(sl, sig.refPrice * (1 - wCfg.catSlPct)); }
              else sl = Math.min(sl, sig.refPrice * (1 + wCfg.catSlPct));
              sl = Number(sl.toPrecision(6));
            }
            st.pending.push({ sym: sig.sym, state: sig.state, dir: sig.dir, sl, tp1: sig.tp1, tp2: sig.tp2, atr: sig.atr });
          }
        }
      }

      for (const st of states) {
        const wCfg = st.p;
        let uUsd = 0;
        for (const t of st.open.values()) {
          const raw = (t.tp1Done && wCfg.tp1ScaleOutPct > 0)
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

  console.log(`\n=== 90-DAY 1M FULL-OI EXECUTION ENGINE BENCHMARK (${((Date.now() - t0) / 1000).toFixed(1)}s) ===\n`);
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
      const avgW = wins.length ? gw / wins.length : 0;
      const avgL = losses.length ? gl / losses.length : 0;
      return { endEq, profit: st.realizedUsd, roi, maxDd: st.maxDd, rdd: st.maxDd > 0 ? roi / st.maxDd : 0, trades: st.closed.length, wr: st.closed.length ? (wins.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, avgW, avgL, liqs: st.liqCount, worstCoins, chunks: st.chunkStats };
    };
    const rs = sum(r), ss = sum(s);
    console.log(`${p.label}`);
    console.log(`  REAL   : $1,000 -> $${rs.endEq.toFixed(2)} (${rs.profit >= 0 ? '+' : ''}$${rs.profit.toFixed(2)} | ${rs.roi >= 0 ? '+' : ''}${rs.roi.toFixed(1)}%) | ${rs.trades}t | WR ${rs.wr.toFixed(1)}% | PF ${rs.pf.toFixed(2)} | AvgW +$${rs.avgW.toFixed(1)} / AvgL -$${rs.avgL.toFixed(1)} | DD ${rs.maxDd.toFixed(1)}% | R/DD ${rs.rdd.toFixed(2)}x | Liq ${rs.liqs}`);
    console.log(`  STRESS : $1,000 -> $${ss.endEq.toFixed(2)} (${ss.profit >= 0 ? '+' : ''}$${ss.profit.toFixed(2)} | ${ss.roi >= 0 ? '+' : ''}${ss.roi.toFixed(1)}%) | ${ss.trades}t | WR ${ss.wr.toFixed(1)}% | PF ${ss.pf.toFixed(2)} | DD ${ss.maxDd.toFixed(1)}% | Liq ${ss.liqs}`);
    console.log(`  Months : ${rs.chunks.map((c) => `M${c.m}:${c.delta >= 0 ? '+' : ''}$${c.delta.toFixed(0)}->$${c.endEq.toFixed(0)}(${c.trades}t)`).join(' | ')}`);
    console.log(`  Worst  : ${rs.worstCoins}\n`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
