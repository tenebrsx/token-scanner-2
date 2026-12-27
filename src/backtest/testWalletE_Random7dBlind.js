/**
 * RANDOM 7-DAY BLIND TEST — WALLET E (5x Q1)
 *
 * - Draws ONE truly random 7-day window from H1 2026 (Jan–Jun) or Q3 2026 (Jul–Sep).
 * - Keeps H2 2025 100% SEALED and excludes Q4 2026 (in-sample for Wallet E).
 * - Replicates exact live Wallet E (5x Q1) rules on 1-minute Binance Vision candles:
 *     5x lev, 65% TP1 scale-out, 16.5% cat SL cap, Step-1/2 profit locks,
 *     Core-5 (FLIP_SHORT, STRONG_SHORT, CAPITULATION_FLIP, FUNDING_UNWIND, POS_FUND_PRE),
 *     10% comp margin ($60 min / $250 max), 60m loss cooldown, BTC 1h veto.
 * - Reports both REAL and STRESS friction + full trade-by-trade tape.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { evaluateToken } from '../engine/stateMachine.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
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
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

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
function fmtDate(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

async function main() {
  const t0 = Date.now();
  const h1Roster = JSON.parse(await fs.readFile('/tmp/token_scanner_2026_h1/roster_h1.json', 'utf8'));
  const q3Roster = JSON.parse(await fs.readFile('/tmp/token_scanner_90d_oos/roster_oos.json', 'utf8'));

  const pool = [
    ...['2026-01', '2026-02', '2026-03', '2026-04', '2026-05'].map((ym, i) => ({
      label: ym, gzipped: true,
      roster: h1Roster,
      k15Dir: '/tmp/token_scanner_2026_h1/klines15m',
      fundDir: '/tmp/token_scanner_2026_h1/funding',
      metDir: '/tmp/token_scanner_2026_h1/metrics_h1',
      dir: `/tmp/token_scanner_2026_h1/chunks_1m/${ym}`,
      syms: h1Roster.monthSymbols[ym],
      start: Date.UTC(2026, i, 1),
      end: Date.UTC(2026, i + 1, 1) - 60_000
    })),
    {
      label: '2026-06', gzipped: true,
      roster: h1Roster,
      k15Dir: '/tmp/token_scanner_2026_h1/klines15m',
      fundDir: '/tmp/token_scanner_2026_h1/funding',
      metDir: '/tmp/token_scanner_2026_h1/metrics_h1',
      dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-06',
      syms: h1Roster.monthSymbols['2026-06'],
      start: Date.UTC(2026, 5, 1),
      end: h1Roster.endTs
    },
    ...[0, 1, 2].map((i) => ({
      label: `Q3-M${i + 1}`, gzipped: false,
      roster: q3Roster,
      k15Dir: '/tmp/token_scanner_90d_oos/klines15m',
      fundDir: '/tmp/token_scanner_90d_oos/funding',
      metDir: '/tmp/token_scanner_90d_oos/metrics90d',
      dir: `/tmp/token_scanner_90d_oos/chunks_1m/c${i + 1}`,
      syms: q3Roster.chunkSymbols[i] || [],
      start: q3Roster.startTs + i * 30 * DAY_MS,
      end: i === 2 ? q3Roster.endTs + 14 * 60_000 : q3Roster.startTs + (i + 1) * 30 * DAY_MS - 60_000
    }))
  ];

  // Truly random draw via crypto.randomInt
  const chunk = pool[crypto.randomInt(0, pool.length)];
  const maxStart = chunk.end - 7 * DAY_MS;
  const maxDayOffset = Math.max(0, Math.floor((maxStart - chunk.start) / DAY_MS));
  const dayOffset = crypto.randomInt(0, maxDayOffset + 1);
  const winStart = chunk.start + dayOffset * DAY_MS;
  const winEnd = winStart + 7 * DAY_MS - 60_000;

  // BTC context over this random 7-day window
  const btc15 = JSON.parse(await fs.readFile(path.join(chunk.k15Dir, 'BTCUSDT.json'), 'utf8'));
  const btcInWin = btc15.filter((b) => b[0] >= winStart && b[0] <= winEnd);
  const btcOpen = btcInWin[0]?.[1] ?? 0;
  const btcClose = btcInWin.at(-1)?.[4] ?? 0;
  const btcRetPct = btcOpen > 0 ? ((btcClose - btcOpen) / btcOpen) * 100 : 0;

  console.log(`\n=== RANDOM 7-DAY BLIND TEST — WALLET E (5x Q1) ===`);
  console.log(`Source Pool : H1 2026 + Q3 2026 (H2 2025 SEALED, Q4 2026 IS excluded)`);
  console.log(`Random Draw : Chunk ${chunk.label} | ${fmtDate(winStart)} -> ${fmtDate(winEnd)}`);
  console.log(`BTC 7d Move : $${btcOpen.toFixed(0)} -> $${btcClose.toFixed(0)} (${btcRetPct >= 0 ? '+' : ''}${btcRetPct.toFixed(2)}%)\n`);

  // Load 1m, 15m, funding, metrics
  const symCtx = new Map();
  const fundingByTime = new Map();
  for (const sym of chunk.syms) {
    try {
      let perp1m;
      if (chunk.gzipped) {
        const gz = await fs.readFile(path.join(chunk.dir, `${sym}.json.gz`));
        perp1m = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
      } else {
        perp1m = JSON.parse(await fs.readFile(path.join(chunk.dir, `${sym}.json`), 'utf8'));
      }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
      const bars15 = JSON.parse(await fs.readFile(path.join(chunk.k15Dir, `${sym}.json`), 'utf8'));
      const fundingArr = JSON.parse(await fs.readFile(path.join(chunk.fundDir, `${sym}.json`), 'utf8'));
      const metrics = JSON.parse(await fs.readFile(path.join(chunk.metDir, `${sym}.json`), 'utf8'));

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
      btcRelativeStrengthPct: Number((change24hPct - (chunk.roster.btcChange24hByTime[prev15Bucket] ?? 0)).toFixed(2)),
      sectorLaggardAlert: false, pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
    });

    const slice48 = candles15.slice(-48);
    let low48 = Infinity; for (const c of slice48) if (c.low < low48) low48 = c.low;
    const atr = ev.metrics?.volRegime?.atr || price * 0.015;
    const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
    const vwap = ev.metrics?.vwap || 0;
    return { ev, b1, change24hPct, spotCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr, vwap };
  };

  const states = ['REAL', 'STRESS'].map((fName) => ({
    fName, friction: FRICTIONS[fName],
    open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
    realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0
  }));
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map();

  for (let ts = winStart; ts <= winEnd; ts += 60_000) {
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = chunk.roster.rosterByTime[prev15] || [];
    const btc1hPct = chunk.roster.btcChange1hByTime[prev15] ?? 0;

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
          sl: p.sl, tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015,
          liqPrice: Number(getLiqPrice(p.dir, fillPrice, LEVERAGE).toPrecision(6)),
          tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0,
          fundingPnlPct: 0, mins: 0, margin, notional: Number((margin * LEVERAGE).toFixed(2))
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
          if (tr.mins >= MAX_HOLD_1M) { exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6)); exitReason = 'TIME_EXIT'; }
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
            sym: tr.sym, state: tr.state, dir: tr.dir, openTs: tr.openTs, closeTs: ts,
            entry: tr.entry, exit: exitPrice, mins: tr.mins, netPct: net, usd, exitReason, margin: tr.margin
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

  console.log(`\n=== SUMMARY ($1,000 START) ===`);
  for (const st of states) {
    const w = st.closed.filter((t) => t.usd > 0), l = st.closed.filter((t) => t.usd <= 0);
    const gw = w.reduce((a, t) => a + t.usd, 0), gl = Math.abs(l.reduce((a, t) => a + t.usd, 0));
    const eq = START_BALANCE + st.realizedUsd;
    const roi = ((eq - START_BALANCE) / START_BALANCE) * 100;
    console.log(`  ${st.fName.padEnd(6)}: $${eq.toFixed(2)} (${roi >= 0 ? '+' : ''}${roi.toFixed(1)}%) | ${st.closed.length}t (${w.length}W/${l.length}L, ${st.closed.length ? (w.length / st.closed.length * 100).toFixed(1) : '0.0'}% WR) | PF ${gl > 0 ? (gw / gl).toFixed(2) : 'n/a'} | MaxDD ${st.maxDd.toFixed(1)}% | Liqs ${st.liqCount} | OpenAtEnd ${st.open.size}`);
  }

  const real = states[0];
  console.log(`\n=== REAL TRADE-BY-TRADE TAPE (${real.closed.length} closed trades) ===`);
  for (const t of real.closed) {
    console.log(`  ${fmtDate(t.openTs)} | ${t.sym.padEnd(13)} | ${t.state.padEnd(17)} | ${t.dir.padEnd(5)} | ${String(t.mins).padStart(3)}m | ${t.exitReason.padEnd(13)} | ${t.netPct >= 0 ? '+' : ''}${t.netPct.toFixed(2)}% | ${t.usd >= 0 ? '+' : ''}$${t.usd.toFixed(2)}`);
  }
  if (real.open.size) {
    console.log(`\n  (Open at end of 7d window: ${[...real.open.values()].map((t) => `${t.sym} ${t.dir} ${t.mins}m`).join(', ')})`);
  }
  console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
