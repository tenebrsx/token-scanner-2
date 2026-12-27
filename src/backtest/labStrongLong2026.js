/**
 * STRONG_LONG V2 LAB — FULL 365-DAY 2026 (Jan 1 – Dec 26, 2026)
 *
 * Keeps H2 2025 100% SEALED!
 * Tests why current longs are weak (50% TP1 + 8h max hold) and benchmarks
 * 4 clean, non-overfit, coin-agnostic Long architectures on REAL + STRESS:
 *   1. PB_LONG_BASE    : Current BULL_PULLBACK_LONG (50% TP1, 8h hold)
 *   2. PB_LONG_RUNNER  : Same entries, let winners breathe (35% TP1, 5.0 ATR TP2, 24h hold)
 *   3. STRONG_LONG_V2  : New 4-Layer Leader Coil Breakout (RS>3%, near EMA20/VWAP, OI>=0, Fund<=0.02%, 24h runner)
 *   4. SQUEEZE_LONG_V2 : Negative-Funding Short-Squeeze Breakout (Fund<=-0.02%, OI>=0.5%, CVD>=20, 24h runner)
 *   5. BEST_LONG_COMBO : PB_LONG_RUNNER + STRONG_LONG_V2 + SQUEEZE_LONG_V2 (5% risk cap, BTC Guard)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const START_BALANCE = 1000;
const LIQ_MMR = 0.005;

const FRICTIONS = {
  REAL:   { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const W_CFG = { leverage: 3, maxPos: 5, catSlPct: 0.10, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * HOUR_MS };

const MODELS = [
  { id: 'PB_LONG_BASE',    label: '1. BULL_PULLBACK_LONG (base: 50% TP1, 8h hold)',                  tp1Pct: 0.50, maxHold: 480,  allow: new Set(['PB_BASE']) },
  { id: 'PB_LONG_RUNNER',  label: '2. BULL_PULLBACK_LONG (runner: 35% TP1, 5 ATR TP2, 24h hold)',    tp1Pct: 0.35, maxHold: 1440, allow: new Set(['PB_RUN']) },
  { id: 'STRONG_LONG_V2',  label: '3. STRONG_LONG V2 (Leader Coil, Fund<=0.02%, OI>=0, 24h runner)', tp1Pct: 0.35, maxHold: 1440, allow: new Set(['STRONG_LONG_V2']) },
  { id: 'SQUEEZE_LONG_V2', label: '4. SQUEEZE_LONG V2 (Fund<=-0.02%, OI>=0.5%, CVD>=20, 24h)',      tp1Pct: 0.35, maxHold: 1440, allow: new Set(['SQUEEZE_LONG_V2']) },
  { id: 'BEST_LONG_COMBO', label: '5. ALL-LONG COMBO (PB_RUN + STRONG_LONG_V2 + SQUEEZE_LONG_V2)',   tp1Pct: 0.35, maxHold: 1440, allow: new Set(['PB_RUN', 'STRONG_LONG_V2', 'SQUEEZE_LONG_V2']) }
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
  let latest = null;
  for (let i = 0; i < fundingArr.length; i++) {
    if (fundingArr[i].time <= barTime) latest = fundingArr[i];
    else break;
  }
  return latest ? latest.rate : 0;
}
function applyAdverseFill(price, slipPct, isEntry) {
  const mult = slipPct / 100;
  return isEntry ? price * (1 + mult) : price * (1 - mult);
}
function getLiqPrice(entry, lev) {
  const dist = Math.max(0.01, (1 / lev) - LIQ_MMR);
  return entry * (1 - dist);
}
function computeEmaLast(candles, period) {
  if (!candles.length) return 0;
  const k = 2 / (period + 1);
  let ema = candles[0].close;
  for (let i = 1; i < candles.length; i++) ema = candles[i].close * k + ema * (1 - k);
  return ema;
}
function computeAtr14(candles) {
  if (candles.length < 15) return candles.at(-1)?.close * 0.015 || 1;
  let sum = 0;
  for (let i = candles.length - 14; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1].close;
    sum += Math.max(c.high - c.low, Math.abs(c.high - p), Math.abs(c.low - p));
  }
  return sum / 14;
}
function computeVwap(candles) {
  let pv = 0, v = 0;
  const start = Math.max(0, candles.length - 48);
  for (let i = start; i < candles.length; i++) {
    const c = candles[i];
    const tp = (c.high + c.low + c.close) / 3;
    pv += tp * c.volume; v += c.volume;
  }
  return v > 0 ? pv / v : 0;
}
function summarize(st) {
  const w = st.closed.filter((t) => t.usd > 0), l = st.closed.filter((t) => t.usd <= 0);
  const gw = w.reduce((a, t) => a + t.usd, 0), gl = Math.abs(l.reduce((a, t) => a + t.usd, 0));
  const eq = START_BALANCE + st.realizedUsd;
  const roi = ((eq - START_BALANCE) / START_BALANCE) * 100;
  const avgW = w.length ? gw / w.length : 0;
  const avgL = l.length ? -gl / l.length : 0;
  const bySeg = {};
  for (const t of st.closed) {
    bySeg[t.seg] = bySeg[t.seg] || { n: 0, w: 0, usd: 0 };
    bySeg[t.seg].n++; if (t.usd > 0) bySeg[t.seg].w++; bySeg[t.seg].usd += t.usd;
  }
  return { eq, roi, trades: st.closed.length, wins: w.length, losses: l.length, wr: st.closed.length ? (w.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : (gw > 0 ? 9.99 : 0), dd: st.maxDd, liqs: st.liqCount, avgW, avgL, bySeg };
}

async function main() {
  const t0 = Date.now();
  const h1Roster = JSON.parse(await fs.readFile('/tmp/token_scanner_2026_h1/roster_h1.json', 'utf8'));
  const q3Roster = JSON.parse(await fs.readFile('/tmp/token_scanner_90d_oos/roster_oos.json', 'utf8'));
  const q4Roster = JSON.parse(await fs.readFile('/tmp/token_scanner_90d/roster_90d.json', 'utf8'));

  const segments = [
    {
      name: 'H1_2026', gzipped: true,
      rosterPath: '/tmp/token_scanner_2026_h1/roster_h1.json',
      k15Dir: '/tmp/token_scanner_2026_h1/klines15m',
      fundDir: '/tmp/token_scanner_2026_h1/funding',
      metDir: '/tmp/token_scanner_2026_h1/metrics_h1',
      chunks: [
        { label: '2026-01', start: Date.UTC(2026, 0, 1), end: Date.UTC(2026, 1, 1) - 60_000, dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-01', syms: h1Roster.monthSymbols['2026-01'] },
        { label: '2026-02', start: Date.UTC(2026, 1, 1), end: Date.UTC(2026, 2, 1) - 60_000, dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-02', syms: h1Roster.monthSymbols['2026-02'] },
        { label: '2026-03', start: Date.UTC(2026, 2, 1), end: Date.UTC(2026, 3, 1) - 60_000, dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-03', syms: h1Roster.monthSymbols['2026-03'] },
        { label: '2026-04', start: Date.UTC(2026, 3, 1), end: Date.UTC(2026, 4, 1) - 60_000, dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-04', syms: h1Roster.monthSymbols['2026-04'] },
        { label: '2026-05', start: Date.UTC(2026, 4, 1), end: Date.UTC(2026, 5, 1) - 60_000, dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-05', syms: h1Roster.monthSymbols['2026-05'] },
        { label: '2026-06', start: Date.UTC(2026, 5, 1), end: h1Roster.endTs,                 dir: '/tmp/token_scanner_2026_h1/chunks_1m/2026-06', syms: h1Roster.monthSymbols['2026-06'] }
      ]
    },
    {
      name: 'Q3_BULL', gzipped: false,
      rosterPath: '/tmp/token_scanner_90d_oos/roster_oos.json',
      k15Dir: '/tmp/token_scanner_90d_oos/klines15m',
      fundDir: '/tmp/token_scanner_90d_oos/funding',
      metDir: '/tmp/token_scanner_90d_oos/metrics90d',
      chunks: [0, 1, 2].map((i) => ({
        label: `Q3-M${i + 1}`,
        start: q3Roster.startTs + i * 30 * DAY_MS,
        end: i === 2 ? q3Roster.endTs + 14 * 60_000 : q3Roster.startTs + (i + 1) * 30 * DAY_MS - 60_000,
        dir: `/tmp/token_scanner_90d_oos/chunks_1m/c${i + 1}`,
        syms: q3Roster.chunkSymbols[i] || []
      }))
    },
    {
      name: 'Q4_BEAR', gzipped: false,
      rosterPath: '/tmp/token_scanner_90d/roster_90d.json',
      k15Dir: '/tmp/token_scanner_90d/klines15m',
      fundDir: '/tmp/token_scanner_90d/funding',
      metDir: '/tmp/token_scanner_90d/metrics90d',
      chunks: [0, 1, 2].map((i) => ({
        label: `Q4-M${i + 1}`,
        start: q4Roster.startTs + i * 30 * DAY_MS,
        end: i === 2 ? q4Roster.endTs + 14 * 60_000 : q4Roster.startTs + (i + 1) * 30 * DAY_MS - 60_000,
        dir: `/tmp/token_scanner_90d/chunks_v2/c${i + 1}`,
        syms: q4Roster.chunkSymbols[i] || []
      }))
    }
  ];

  const states = MODELS.flatMap((m) =>
    ['REAL', 'STRESS'].map((fName) => ({
      m, fName, friction: FRICTIONS[fName],
      open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
      realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0
    }))
  );

  const cdPb = new Map();
  const cdSlv2 = new Map();
  const cdSqz = new Map();

  console.log(`\n=== STRONG_LONG V2 LAB — FULL 365-DAY 2026 (H2 2025 SEALED) ===\n`);

  for (const seg of segments) {
    const roster = JSON.parse(await fs.readFile(seg.rosterPath, 'utf8'));
    const btc15 = JSON.parse(await fs.readFile(path.join(seg.k15Dir, 'BTCUSDT.json'), 'utf8'));
    const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
    const ema7d = new Float64Array(btc15.length);
    const k7 = 2 / (672 + 1);
    for (let i = 0; i < btc15.length; i++) ema7d[i] = i === 0 ? btc15[i][4] : btc15[i][4] * k7 + ema7d[i - 1] * (1 - k7);

    const staticCtx = new Map();
    for (const sym of new Set(seg.chunks.flatMap((c) => c.syms))) {
      try {
        const bars15 = JSON.parse(await fs.readFile(path.join(seg.k15Dir, `${sym}.json`), 'utf8'));
        const fundingArr = JSON.parse(await fs.readFile(path.join(seg.fundDir, `${sym}.json`), 'utf8'));
        const metrics = JSON.parse(await fs.readFile(path.join(seg.metDir, `${sym}.json`), 'utf8'));
        const p15Idx = new Map();
        const volPref15 = new Float64Array(bars15.length + 1);
        const candles15Obj = new Array(bars15.length);
        for (let i = 0; i < bars15.length; i++) {
          const b = bars15[i]; p15Idx.set(b[0], i); volPref15[i + 1] = volPref15[i] + b[6];
          candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
        }
        const fMap = new Map();
        for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
        staticCtx.set(sym, { candles15Obj, fundingArr: fundingArr || [], metrics, p15Idx, volPref15, fMap });
      } catch { /* skip */ }
    }

    for (const ch of seg.chunks) {
      const neededSet = new Set(ch.syms);
      for (const st of states) { for (const s of st.open.keys()) neededSet.add(s); for (const p of st.pending) neededSet.add(p.sym); }

      const perp1mMap = new Map();
      for (const sym of neededSet) {
        if (!staticCtx.has(sym)) continue;
        try {
          const perp1m = seg.gzipped
            ? JSON.parse(zlib.gunzipSync(await fs.readFile(path.join(ch.dir, `${sym}.json.gz`))).toString('utf8'))
            : JSON.parse(await fs.readFile(path.join(ch.dir, `${sym}.json`), 'utf8'));
          if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
          const p1Idx = new Map();
          for (let i = 0; i < perp1m.length; i++) p1Idx.set(perp1m[i][0], i);
          perp1mMap.set(sym, { perp1m, p1Idx });
        } catch { continue; }
      }

      const evalFast = (sym, ts) => {
        const sc = staticCtx.get(sym), m1 = perp1mMap.get(sym); if (!sc || !m1) return null;
        const { candles15Obj, fundingArr, metrics, p15Idx, volPref15 } = sc;
        const { perp1m, p1Idx } = m1;
        const idx1 = p1Idx.get(ts); if (idx1 === undefined || idx1 < 15) return null;
        const b1 = perp1m[idx1], prev1m = perp1m[idx1 - 1], price = b1[4];
        const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
        const prev15Bucket = cur15Bucket - 900_000;
        const prevIdx15 = p15Idx.get(prev15Bucket);
        if (prevIdx15 === undefined || prevIdx15 < 96) return null;

        const close24hAgo = candles15Obj[prevIdx15 - 95].close;
        const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
        const vol24hM = (volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95]) / 1e6;
        if (vol24hM < 25) return null;

        let high4h = price;
        for (let k = Math.max(0, prevIdx15 - 15); k <= prevIdx15; k++) if (candles15Obj[k].high > high4h) high4h = candles15Obj[k].high;
        const ddFrom4hHighPct = ((high4h - price) / Math.max(1e-9, high4h)) * 100;

        const completed15 = candles15Obj.slice(Math.max(0, prevIdx15 - 58), prevIdx15 + 1);
        if (completed15.length < 30) return null;
        const prevC = completed15[completed15.length - 1], prevC2 = completed15[completed15.length - 2];
        const prevRange = Math.max(1e-9, prevC.high - prevC.low);
        const lowerWickPct = ((Math.min(prevC.open, prevC.close) - prevC.low) / prevRange) * 100;
        const isHigherLow15m = prevC.low > prevC2.low && price > prevC.close;
        const ema20 = computeEmaLast(completed15, 20);
        const ema50 = computeEmaLast(completed15, 50);
        const atr = computeAtr14(completed15);
        const atrPct = (atr / price) * 100;
        if (atrPct < 1.8) return null;
        const vwap = computeVwap(completed15);

        const spotCvdSlope = Number((compute1mTakerCvd(perp1m, idx1) * 0.72).toFixed(1));
        const breakHigh1m = b1[4] > prev1m[2] && b1[4] > b1[1];
        if (!breakHigh1m || spotCvdSlope < 20) return null;

        const prev1h = Math.floor(ts / HOUR_MS) * HOUR_MS - HOUR_MS;
        const oiUsd = metrics.oi1h?.[prev1h] || 0;
        const oi1hAgo = metrics.oi1h?.[prev1h - HOUR_MS] || oiUsd;
        const oiChangePct = oiUsd > 0 && oi1hAgo > 0 ? ((oiUsd - oi1hAgo) / oi1hAgo) * 100 : 0;
        const fundingRate = getLatestFundingAt(fundingArr, ts);
        const retailPct = metrics.retail1h?.[prev1h] ?? 50;

        return { b1, prevC, price, change24hPct, vol24hM, high4h, ddFrom4hHighPct, lowerWickPct, isHigherLow15m, ema20, ema50, atr, atrPct, vwap, spotCvdSlope, oiChangePct, fundingRate, retailPct };
      };

      for (let ts = ch.start; ts <= ch.end; ts += 60_000) {
        const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
        const top18 = roster.rosterByTime[prev15] || [];
        const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
        const btc24hPct = roster.btcChange24hByTime[prev15] ?? 0;
        const bi = btcIdx.get(prev15);
        const btcPrice = bi !== undefined ? btc15[bi][4] : 0;
        const btc4hPct = (bi !== undefined && bi >= 16) ? ((btcPrice - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;
        const btc7dPct = (bi !== undefined && bi >= 672) ? ((btcPrice - btc15[bi - 672][4]) / btc15[bi - 672][4]) * 100 : 0;
        const btcAboveEma7d = bi !== undefined && ema7d[bi] > 0 && btcPrice >= ema7d[bi];

        // 1. Fill pending & manage open positions
        for (const st of states) {
          const fr = st.friction;
          const usedMargin = () => { let m = 0; for (const t of st.open.values()) m += t.margin; return m; };
          while (st.pending.length) {
            const p = st.pending.shift();
            if (st.open.has(p.sym) || (st.lossCooldown.get(p.sym) || 0) > ts || st.open.size >= W_CFG.maxPos) continue;
            const m1 = perp1mMap.get(p.sym); const idx1 = m1?.p1Idx.get(ts); if (idx1 === undefined) continue;
            const b1 = m1.perp1m[idx1];
            const fillPrice = Number(applyAdverseFill(b1[1], fr.entrySlip, true).toPrecision(6));
            const sl = Number(Math.max(p.sl, fillPrice * (1 - W_CFG.catSlPct)).toPrecision(6));
            if (!(sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

            const curEq = START_BALANCE + st.realizedUsd;
            let margin = Math.max(W_CFG.minMargin, Math.min(W_CFG.maxMargin, Number((curEq * W_CFG.compPct).toFixed(2))));
            const slDistFrac = (fillPrice - sl) / fillPrice;
            const riskMargin = (curEq * W_CFG.riskCapPct) / (W_CFG.leverage * Math.max(0.005, slDistFrac));
            margin = Math.max(W_CFG.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
            if (curEq - usedMargin() < margin) continue;

            st.open.set(p.sym, {
              sym: p.sym, state: p.state, entry: fillPrice, lastPrice: fillPrice, sl,
              tp1: p.tp1, tp2: p.tp2, atr: p.atr,
              liqPrice: Number(getLiqPrice(fillPrice, W_CFG.leverage).toPrecision(6)),
              tp1Done: false, lockActive: false, lock2Active: false,
              mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
              margin, notional: Number((margin * W_CFG.leverage).toFixed(2))
            });
          }

          for (const [sym, tr] of [...st.open.entries()]) {
            const m1 = perp1mMap.get(sym); const idx1 = m1?.p1Idx.get(ts); if (idx1 === undefined) continue;
            const b1 = m1.perp1m[idx1];
            tr.mins++; tr.lastPrice = b1[4];
            const atrDen = Math.max(tr.atr, tr.entry * 0.005);
            const favDist = Math.max(0, b1[2] - tr.entry);
            if (favDist / atrDen > tr.mfeAtr) tr.mfeAtr = favDist / atrDen;
            if (favDist > tr.mfeDist) tr.mfeDist = favDist;
            const fRate = staticCtx.get(sym)?.fMap.get(ts);
            if (fRate) tr.fundingPnlPct += -fRate * 100 * (tr.tp1Done ? (1 - st.m.tp1Pct) : 1.0);

            const liqHit = !tr.tp1Done && b1[3] <= tr.liqPrice;
            const slHit = b1[3] <= tr.sl;
            const tp1Hit = !tr.tp1Done && b1[2] >= tr.tp1;
            const tp2Hit = b1[2] >= tr.tp2;
            let exitPrice = null, exitReason = null;

            if (liqHit) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
            else if (slHit) {
              const rawStop = Math.min(tr.sl, b1[1]);
              exitPrice = Number(applyAdverseFill(rawStop, fr.stopSlip, false).toPrecision(6));
              if (!tr.tp1Done && exitPrice <= tr.liqPrice) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++; }
              else exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
            } else if (tp2Hit) { exitPrice = tr.tp2; exitReason = 'TP2_HIT'; }
            else {
              if (tp1Hit) { tr.tp1Done = true; tr.sl = tr.entry; }
              if (tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
                const lockSl = tr.entry + tr.atr * 1.0;
                if (lockSl > tr.sl) { tr.sl = Number(lockSl.toPrecision(6)); tr.lockActive = true; }
              }
              if (tr.tp1Done && !tr.lock2Active) {
                const tp2Dist = tr.tp2 - tr.entry;
                if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.70) {
                  const lock2Sl = tr.entry + tp2Dist * 0.50;
                  if (lock2Sl > tr.sl) { tr.sl = Number(lock2Sl.toPrecision(6)); tr.lock2Active = true; }
                }
              }
              if (tr.mins >= st.m.maxHold) {
                exitPrice = Number(applyAdverseFill(b1[4], fr.entrySlip, false).toPrecision(6));
                exitReason = 'TIME_EXIT';
              }
            }

            if (exitPrice !== null) {
              let net, usd;
              if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = -100 / W_CFG.leverage; }
              else {
                const gross = tr.tp1Done
                  ? ((tr.tp1 - tr.entry) / tr.entry) * 100 * st.m.tp1Pct + ((exitPrice - tr.entry) / tr.entry) * 100 * (1 - st.m.tp1Pct)
                  : ((exitPrice - tr.entry) / tr.entry) * 100;
                net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
                usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
              }
              st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
              if (usd < 0) st.lossCooldown.set(sym, ts + W_CFG.lossCdMs);
              st.closed.push({ sym: tr.sym, state: tr.state, netPct: net, usd, exitReason, seg: seg.name });
              st.open.delete(sym);
            }
          }
        }

        // 2. Signals (only when BTC is NOT crashing)
        const btcCrash = btc24hPct <= -3.0 || btc4hPct <= -2.0;
        const sigs = [];
        if (!btcCrash && btc1hPct > -1.0) {
          for (const sym of top18) {
            const needPb = (cdPb.get(sym) || 0) <= ts && btc7dPct > -2.5;
            const needSlv2 = (cdSlv2.get(sym) || 0) <= ts && (btcAboveEma7d || btc4hPct >= -0.5);
            const needSqz = (cdSqz.get(sym) || 0) <= ts && btc4hPct >= -0.5;
            if (!needPb && !needSlv2 && !needSqz) continue;

            const r = evalFast(sym, ts); if (!r) continue;
            const { price, atr, ema20, ema50, vwap, change24hPct, ddFrom4hHighPct, high4h, prevC, lowerWickPct, isHigherLow15m, spotCvdSlope, fundingRate, oiChangePct, retailPct } = r;

            // A) Existing BULL_PULLBACK_LONG (base & runner exit)
            if (needPb && spotCvdSlope >= 25 && ema20 > ema50 && price > ema50 && change24hPct >= 6 && change24hPct <= 30) {
              const valueRef = Math.max(vwap || 0, ema20);
              const cleanPb = ddFrom4hHighPct >= 2.5 && ddFrom4hHighPct <= 6.5 && prevC.low <= valueRef * 1.005 && price >= valueRef * 0.990;
              if (cleanPb && (lowerWickPct >= 28 || isHigherLow15m) && fundingRate * 100 <= 0.03 && oiChangePct >= -1.5) {
                const sl = Number(Math.min(Math.min(prevC.low - atr * 0.5, price - atr * 2.0), price * 0.958).toPrecision(6));
                const tp1Base = Number((high4h >= price + atr * 1.4 ? high4h : price + atr * 1.8).toPrecision(6));
                sigs.push({ sym, state: 'PB_BASE', sl, tp1: tp1Base, tp2: Number((tp1Base + atr * 2.2).toPrecision(6)), atr });
                sigs.push({ sym, state: 'PB_RUN',  sl, tp1: Number((price + atr * 2.0).toPrecision(6)), tp2: Number((price + atr * 5.0).toPrecision(6)), atr });
                cdPb.set(sym, ts + 4 * HOUR_MS);
              }
            }

            // B) New STRONG_LONG V2 — 4-Layer Leader Coil Breakout
            const rs24h = change24hPct - btc24hPct;
            if (needSlv2 && ema20 > ema50 && price > ema50 && rs24h >= 3.0 && change24hPct >= 4 && change24hPct <= 28) {
              const distEmaAtr = Math.abs(price - ema20) / Math.max(atr, price * 0.005);
              const distVwapAtr = vwap > 0 ? (price - vwap) / Math.max(atr, price * 0.005) : 0;
              const coiledNearValue = distEmaAtr <= 1.2 && distVwapAtr >= -0.5 && distVwapAtr <= 1.8;
              const fuelOk = fundingRate <= 0.0002 && oiChangePct >= 0.0 && retailPct < 65;
              if (coiledNearValue && fuelOk) {
                const sl = Number(Math.min(prevC.low - atr * 0.6, price - atr * 2.0).toPrecision(6));
                sigs.push({ sym, state: 'STRONG_LONG_V2', sl, tp1: Number((price + atr * 2.0).toPrecision(6)), tp2: Number((price + atr * 5.0).toPrecision(6)), atr });
                cdSlv2.set(sym, ts + 4 * HOUR_MS);
              }
            }

            // C) New SQUEEZE_LONG V2 — Negative Funding Short-Squeeze Breakout
            if (needSqz && fundingRate <= -0.0002 && oiChangePct >= 0.5 && price > ema20 && change24hPct <= 30 && change24hPct >= -5) {
              const sl = Number(Math.min(prevC.low - atr * 0.6, price - atr * 2.2).toPrecision(6));
              sigs.push({ sym, state: 'SQUEEZE_LONG_V2', sl, tp1: Number((price + atr * 2.0).toPrecision(6)), tp2: Number((price + atr * 5.0).toPrecision(6)), atr });
              cdSqz.set(sym, ts + 4 * HOUR_MS);
            }
          }
        }

        for (const st of states) {
          for (const sig of sigs) {
            if (!st.m.allow.has(sig.state)) continue;
            if (st.pending.some((x) => x.sym === sig.sym)) continue;
            st.pending.push(sig);
          }
          let uUsd = 0;
          for (const t of st.open.values()) {
            const raw = t.tp1Done
              ? ((t.tp1 - t.entry) / t.entry) * 100 * st.m.tp1Pct + ((t.lastPrice - t.entry) / t.entry) * 100 * (1 - st.m.tp1Pct)
              : ((t.lastPrice - t.entry) / t.entry) * 100;
            uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
          }
          const eq = START_BALANCE + st.realizedUsd + uUsd;
          if (eq > st.peakEquity) st.peakEquity = eq;
          const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
          if (dd > st.maxDd) st.maxDd = dd;
        }
      }
    }
    console.log(`  [Done segment ${seg.name}] elapsed ${((Date.now() - t0) / 60_000).toFixed(1)} min`);
  }

  console.log(`\n=== FULL 365-DAY 2026 LONG-SIDE LEADERBOARD ($1,000 Start | BTC Crash Guard ON) ===`);
  for (const m of MODELS) {
    const r = summarize(states.find((s) => s.m.id === m.id && s.fName === 'REAL'));
    const s = summarize(states.find((s) => s.m.id === m.id && s.fName === 'STRESS'));
    const segStr = Object.entries(r.bySeg).map(([k, v]) => `${k} ${v.n}t (${v.usd >= 0 ? '+' : ''}$${v.usd.toFixed(0)})`).join(' | ');
    console.log(`  ${m.label}`);
    console.log(`    REAL  : $${r.eq.toFixed(0)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) | ${r.trades}t (${r.wins}W/${r.losses}L, ${r.wr.toFixed(1)}% WR) | PF ${r.pf.toFixed(2)} | DD ${r.dd.toFixed(1)}% | AvgW $${r.avgW.toFixed(1)} / AvgL $${r.avgL.toFixed(1)} | Liqs ${r.liqs}`);
    console.log(`    STRESS: $${s.eq.toFixed(0)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) | ${s.trades}t (${s.wr.toFixed(1)}% WR) | PF ${s.pf.toFixed(2)} | DD ${s.dd.toFixed(1)}% | Liqs ${s.liqs}`);
    console.log(`    Segs  : ${segStr}`);
  }
  console.log(`\nCompleted in ${((Date.now() - t0) / 60_000).toFixed(1)} min.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
