/**
 * WALLET E BETA TEST — Applying STRIA v2.3A ML Active-Exit (P(lose) >= 0.78) to Wallet E (5x Q1)
 *
 * - Runs on the EXACT SAME already-opened blind week from H2 2025:
 *     2025-12-04 00:00Z -> 2025-12-10 23:59Z (BTC -1.50%)
 *   (Does NOT consume any additional sealed weeks of H2 2025!)
 * - Compares side-by-side (identical Wallet E 5x Q1 entries & sizing):
 *     1. WALLET_E_CTRL : Exact live Wallet E (passive exits only)
 *     2. WALLET_E_BETA : Wallet E + STRIA v2.3A frozen 4m-ML 5m Active-Exit (P(lose) >= 0.78)
 * - Reports REAL + STRESS friction, HardSL/ActiveEx/Liq counts, and exit breakdowns.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { evaluateToken } from '../engine/stateMachine.js';

const HOUR_MS = 3_600_000;
const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;

const LEVERAGE = 5;
const TP1_SCALE_OUT_PCT = 0.65;
const CAT_SL_PCT = 0.165;
const COMP_PCT = 0.10;
const MIN_MARGIN = 60;
const MAX_MARGIN = 250;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;
const CORE_5 = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE']);

const FRICTIONS = {
  REAL:   { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const MODELS = [
  { id: 'WALLET_E_CTRL', label: 'Wallet E CTRL (5x Q1, Passive Exits)',               mlExitTh: 0 },
  { id: 'WALLET_E_BETA', label: 'Wallet E BETA (5x Q1 + v2.3A ML Active-Exit 0.78)',  mlExitTh: 0.78 }
];

function sigmoid(z) { return z > 30 ? 1 : (z < -30 ? 0 : 1 / (1 + Math.exp(-z))); }
function predictLinear(model, feats, obj) {
  const { scaler, w, b } = model;
  let z = b;
  for (let j = 0; j < w.length; j++) {
    const raw = obj[feats[j]] ?? 0;
    const s = Math.max(-4, Math.min(4, (raw - scaler.mean[j]) / scaler.std[j]));
    z += w[j] * s;
  }
  return sigmoid(z);
}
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
function computeSmoothCvd(bars, endIdx) {
  const b3 = computeTakerWindowPct(bars, endIdx, 3);
  const b5 = computeTakerWindowPct(bars, endIdx, 5);
  const b15 = computeTakerWindowPct(bars, endIdx, 15);
  return Number(Math.max(-100, Math.min(100, (b3 * 0.35 + b5 * 0.35 + b15 * 0.30) * 3.2)).toFixed(1));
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
function fmtDate(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}
function summarize(st) {
  const w = st.closed.filter((t) => t.usd > 0), l = st.closed.filter((t) => t.usd <= 0);
  const gw = w.reduce((a, t) => a + t.usd, 0), gl = Math.abs(l.reduce((a, t) => a + t.usd, 0));
  const eq = START_BALANCE + st.realizedUsd;
  const roi = ((eq - START_BALANCE) / START_BALANCE) * 100;
  const hardSl = st.closed.filter((t) => t.exitReason === 'HARD_SL').length;
  const activeEx = st.closed.filter((t) => t.exitReason === 'ACTIVE_EXIT').length;
  const hardSlUsd = st.closed.filter((t) => t.exitReason === 'HARD_SL').reduce((a, t) => a + t.usd, 0);
  const activeExUsd = st.closed.filter((t) => t.exitReason === 'ACTIVE_EXIT').reduce((a, t) => a + t.usd, 0);
  return {
    eq, roi, trades: st.closed.length, wins: w.length, losses: l.length,
    wr: st.closed.length ? (w.length / st.closed.length) * 100 : 0,
    pf: gl > 0 ? gw / gl : (gw > 0 ? 9.99 : 0),
    dd: st.maxDd, liqs: st.liqCount, hardSl, activeEx, hardSlUsd, activeExUsd, openAtEnd: st.open.size
  };
}

async function main() {
  const t0 = Date.now();
  const baseDir = '/tmp/token_scanner_2025_h2';
  const k15Dir = path.join(baseDir, 'klines15m');
  const fundDir = path.join(baseDir, 'funding');
  const metDir = path.join(baseDir, 'metrics_h2_2025');
  const chDir = path.join(baseDir, 'chunks_1m', '2025-12');
  const ml = JSON.parse(await fs.readFile('/tmp/tank_4m_weights.json', 'utf8'));
  const roster = JSON.parse(await fs.readFile(path.join(baseDir, 'roster_h2_2025.json'), 'utf8'));

  // Exact same already-opened blind week from H2 2025
  const winStart = Date.UTC(2025, 11, 4, 0, 0, 0);
  const winEnd = Date.UTC(2025, 11, 10, 23, 59, 0);
  const syms = roster.monthSymbols['2025-12'] || [];

  const btc15 = JSON.parse(await fs.readFile(path.join(k15Dir, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const btcInWin = btc15.filter((b) => b[0] >= winStart && b[0] <= winEnd);
  const btcOpen = btcInWin[0]?.[1] ?? 0;
  const btcClose = btcInWin.at(-1)?.[4] ?? 0;
  const btcRetPct = btcOpen > 0 ? ((btcClose - btcOpen) / btcOpen) * 100 : 0;

  console.log(`\n=== WALLET E BETA TEST — H2 2025 BLIND WEEK (APPLES-TO-APPLES) ===`);
  console.log(`Window      : ${fmtDate(winStart)} -> ${fmtDate(winEnd)} (same week as STRIA v2.3A)`);
  console.log(`BTC 7d Move : $${btcOpen.toFixed(0)} -> $${btcClose.toFixed(0)} (${btcRetPct >= 0 ? '+' : ''}${btcRetPct.toFixed(2)}%)\n`);

  const symCtx = new Map();
  const fundingByTime = new Map();
  for (const sym of syms) {
    try {
      const gz = await fs.readFile(path.join(chDir, `${sym}.json.gz`));
      const perp1m = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
      const bars15 = JSON.parse(await fs.readFile(path.join(k15Dir, `${sym}.json`), 'utf8'));
      const fundingArr = JSON.parse(await fs.readFile(path.join(fundDir, `${sym}.json`), 'utf8'));
      const metrics = JSON.parse(await fs.readFile(path.join(metDir, `${sym}.json`), 'utf8'));

      const p1Idx = new Map();
      for (let i = 0; i < perp1m.length; i++) p1Idx.set(perp1m[i][0], i);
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
    } catch { /* skip */ }
  }
  console.log(`Loaded ${symCtx.size} coins with 1m candles + funding + OI/Whale/Retail metrics.`);

  const evalAt1m = (sym, ts) => {
    const ctx = symCtx.get(sym); if (!ctx) return null;
    const { perp1m, candles15Obj, fundingArr, metrics, p1Idx, p15Idx, volPref15 } = ctx;
    const idx1 = p1Idx.get(ts); if (idx1 === undefined || idx1 < 15) return null;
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
      const c = perp1m[j]; if (c[0] < cur15Bucket) break;
      if (!curBar) curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
      else { curBar.open = c[1]; if (c[2] > curBar.high) curBar.high = c[2]; if (c[3] < curBar.low) curBar.low = c[3]; curBar.volume += c[5]; }
    }
    const candles15 = curBar ? [...completed15, curBar] : completed15;
    if (candles15.length < 30) return null;

    const prevC = candles15[candles15.length - 2];
    const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
    const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));

    const prev1h = Math.floor(ts / HOUR_MS) * HOUR_MS - HOUR_MS;
    const oiUsd = metrics.oi1h?.[prev1h] || 0;
    let oiChangePct = 0, oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = metrics.oi1h[prev1h - HOUR_MS] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * HOUR_MS] || 0; if (v > peakOi) peakOi = v; }
      oiDivergenceBearish = peakOi > 0 &&
        Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
        oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = metrics.whale1h?.[prev1h] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, ts);
    const retailLongRatioPct = metrics.retail1h?.[prev1h] !== undefined
      ? metrics.retail1h[prev1h]
      : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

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
    const vwap = ev.metrics?.vwap || 0;
    return { ev, b1, prevC, change24hPct, spotCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr, vwap };
  };

  const states = MODELS.flatMap((m) =>
    ['REAL', 'STRESS'].map((fName) => ({
      m, fName, friction: FRICTIONS[fName],
      open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
      realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0
    }))
  );
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map();

  for (let ts = winStart; ts <= winEnd; ts += 60_000) {
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = roster.rosterByTime[prev15] || [];
    const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
    const bi = btcIdx.get(prev15);
    const btcPrice = bi !== undefined ? btc15[bi][4] : 0;
    const btc4hPct = (bi !== undefined && bi >= 16) ? ((btcPrice - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;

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
        const ctx = symCtx.get(p.sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
        const isShort = p.dir === 'SHORT';
        if (isShort && !(p.sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
        if (!isShort && !(p.sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

        const curEq = START_BALANCE + st.realizedUsd;
        const margin = Math.max(MIN_MARGIN, Math.min(MAX_MARGIN, Number((curEq * COMP_PCT).toFixed(2))));
        if (curEq - usedMargin() < margin) continue;

        st.open.set(p.sym, {
          sym: p.sym, state: p.state, dir: p.dir, openTs: ts, entry: fillPrice, lastPrice: fillPrice,
          sl: p.sl, initSlDist: Math.abs(p.sl - fillPrice), tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015,
          liqPrice: Number(getLiqPrice(p.dir, fillPrice, LEVERAGE).toPrecision(6)),
          tp1Done: false, lockActive: false, lock2Active: false,
          mfeAtr: 0, maeAtr: 0, mfeDist: 0,
          fundingPnlPct: 0, mins: 0, margin, notional: Number((margin * LEVERAGE).toFixed(2))
        });
      }

      for (const [sym, tr] of [...st.open.entries()]) {
        const ctx = symCtx.get(sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1]; const isShort = tr.dir === 'SHORT';
        tr.mins++; tr.lastPrice = b1[4];

        const atrDen = Math.max(tr.atr, tr.entry * 0.005);
        const favPrice = isShort ? b1[3] : b1[2];
        const advPrice = isShort ? b1[2] : b1[3];
        const favDist = Math.max(0, isShort ? (tr.entry - favPrice) : (favPrice - tr.entry));
        const advDist = Math.max(0, isShort ? (advPrice - tr.entry) : (tr.entry - advPrice));
        if (favDist / atrDen > tr.mfeAtr) tr.mfeAtr = favDist / atrDen;
        if (advDist / atrDen > tr.maeAtr) tr.maeAtr = advDist / atrDen;
        if (favDist > tr.mfeDist) tr.mfeDist = favDist;

        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - TP1_SCALE_OUT_PCT) : 1.0);

        const liqHit = !tr.tp1Done && (isShort ? b1[2] >= tr.liqPrice : b1[3] <= tr.liqPrice);
        const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
        const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
        let exitPrice = null, exitReason = null;

        if (liqHit) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
        else if (slHit) {
          const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
          exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
          if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) {
            exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++;
          } else {
            exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
          }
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

          // STRIA v2.3A Live 5m ML Active-Exit Monitor (only on WALLET_E_BETA)
          if (!tr.tp1Done && tr.mins >= 15 && tr.mins % 5 === 0 && st.m.mlExitTh > 0) {
            const curPnlAtr = (isShort ? (tr.entry - b1[4]) : (b1[4] - tr.entry)) / atrDen;
            const curR = (isShort ? (tr.entry - b1[4]) : (b1[4] - tr.entry)) / Math.max(1e-9, tr.initSlDist);
            const liveEval = getEval(sym);
            const prev15Close = liveEval?.prevC?.close ?? b1[4];
            const structCloseAgainst = isShort ? (prev15Close > tr.entry + atrDen * 0.9) : (prev15Close < tr.entry - atrDen * 0.9);
            const cvdBlend = computeSmoothCvd(ctx.perp1m, idx1);
            const pLose = predictLinear(ml.exitModel, ml.exitFeats, {
              mins: tr.mins, curPnlAtr, curR, mfeAtr: tr.mfeAtr, maeAtr: tr.maeAtr,
              givebackAtr: tr.mfeAtr - curPnlAtr,
              signedCvd: isShort ? -cvdBlend : cvdBlend,
              liveAtrRatio: liveEval ? (liveEval.atr / atrDen) : 1.0,
              structCloseAgainst: structCloseAgainst ? 1 : 0,
              distToSlR: 1 + curR,
              btc1hSigned: isShort ? -btc1hPct : btc1hPct,
              btc4hSigned: isShort ? -btc4hPct : btc4hPct,
              isShort: isShort ? 1 : 0
            });
            if (pLose >= st.m.mlExitTh) {
              exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
              exitReason = 'ACTIVE_EXIT';
            }
          }

          if (exitPrice === null && tr.mins >= MAX_HOLD_1M) {
            exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
            exitReason = 'TIME_EXIT';
          }
        }

        if (exitPrice !== null) {
          let net, usd;
          if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = Number((-100 / LEVERAGE).toFixed(3)); }
          else {
            const gross = tr.tp1Done
              ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * TP1_SCALE_OUT_PCT + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
              : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
            net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
            usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
          }
          st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
          if (usd < 0) st.lossCooldown.set(sym, ts + LOSS_COOLDOWN_MS);
          st.closed.push({
            sym: tr.sym, state: tr.state, dir: tr.dir, openTs: tr.openTs,
            mins: tr.mins, netPct: net, usd, exitReason
          });
          st.open.delete(sym);
        }
      }
    }

    // 2. Signals (Exact Wallet E Core-5)
    let greenCnt = 0, validCnt = 0;
    for (const sym of top18) { const r = getEval(sym); if (!r) continue; validCnt++; if (r.change24hPct > 0) greenCnt++; }
    const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;
    const curSigs = [];

    const pushSig = (sym, state, dir, sl, tp1, tp2, r) => {
      if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
      if (!CORE_5.has(state)) return;
      const price = r.b1[4];
      const adjSl = dir === 'LONG'
        ? Math.max(sl, price - r.atr * 1.8, price * (1 - CAT_SL_PCT))
        : Math.min(sl, price * (1 + CAT_SL_PCT));
      curSigs.push({ sym, state, dir, sl: Number(adjSl.toPrecision(6)), tp1, tp2, atr: r.atr });
    };

    for (const sym of top18) {
      const fRate = fundingByTime.get(sym)?.get(ts);
      if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
        const r = getEval(sym);
        if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2] });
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
          fundArmed.delete(sym); fundCooldown.set(sym, ts + 4 * HOUR_MS);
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
            posPreCooldown.set(sym, ts + 4 * HOUR_MS);
          }
        }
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
        pushSig(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
      }
    }

    for (const st of states) {
      for (const sig of curSigs) {
        if (st.open.has(sig.sym)) continue;
        if ((st.lossCooldown.get(sig.sym) || 0) > ts) continue;
        if (st.pending.some((x) => x.sym === sig.sym)) continue;
        st.pending.push(sig);
      }
      let uUsd = 0;
      for (const t of st.open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT + calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
      }
      const eq = START_BALANCE + st.realizedUsd + uUsd;
      if (eq > st.peakEquity) st.peakEquity = eq;
      const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
      if (dd > st.maxDd) st.maxDd = dd;
    }
  }

  console.log(`\n=== 7-DAY HEAD-TO-HEAD SUMMARY ($1,000 START | 2025-12-04 -> 2025-12-10) ===`);
  for (const m of MODELS) {
    const r = summarize(states.find((s) => s.m.id === m.id && s.fName === 'REAL'));
    const s = summarize(states.find((s) => s.m.id === m.id && s.fName === 'STRESS'));
    console.log(`  ${m.label}`);
    console.log(`    REAL  : $${r.eq.toFixed(2)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) | ${r.trades}t (${r.wins}W/${r.losses}L, ${r.wr.toFixed(1)}% WR) | PF ${r.pf.toFixed(2)} | DD ${r.dd.toFixed(1)}% | HardSL=${r.hardSl} ($${r.hardSlUsd.toFixed(2)}) ActiveEx=${r.activeEx} ($${r.activeExUsd.toFixed(2)}) | Liqs ${r.liqs} | Open ${r.openAtEnd}`);
    console.log(`    STRESS: $${s.eq.toFixed(2)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) | ${s.trades}t (${s.wins}W/${s.losses}L, ${s.wr.toFixed(1)}% WR) | PF ${s.pf.toFixed(2)} | DD ${s.dd.toFixed(1)}% | HardSL=${s.hardSl} ActiveEx=${s.activeEx} | Liqs ${s.liqs}`);
  }

  for (const m of MODELS) {
    const st = states.find((s) => s.m.id === m.id && s.fName === 'REAL');
    const byReason = {};
    for (const t of st.closed) {
      byReason[t.exitReason] = byReason[t.exitReason] || { n: 0, usd: 0 };
      byReason[t.exitReason].n++;
      byReason[t.exitReason].usd += t.usd;
    }
    console.log(`\n=== EXIT BREAKDOWN (${m.id} REAL) ===`);
    for (const [k, v] of Object.entries(byReason)) {
      console.log(`  ${k.padEnd(14)}: ${String(v.n).padStart(3)}t | ${v.usd >= 0 ? '+' : ''}$${v.usd.toFixed(2)}`);
    }
  }

  for (const m of MODELS) {
    const st = states.find((s) => s.m.id === m.id && s.fName === 'REAL');
    const byCoin = {};
    for (const t of st.closed) byCoin[t.sym] = (byCoin[t.sym] || 0) + t.usd;
    const sorted = Object.entries(byCoin).sort((a, b) => b[1] - a[1]);
    console.log(`\n=== TOP WINNERS / LOSERS (${m.id} REAL) ===`);
    console.log(`  Winners: ${sorted.slice(0, 4).map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}$${v.toFixed(0)}`).join(', ')}`);
    console.log(`  Losers : ${sorted.slice(-4).reverse().map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}$${v.toFixed(0)}`).join(', ')}`);
  }

  console.log(`\nCompleted in ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
