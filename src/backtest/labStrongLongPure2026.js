/**
 * PURE STRONG_LONG INDICATOR LAB & FEATURE AUTOPSY — FULL 365-DAY 2026
 *
 * - SOLELY STRONG_LONG (zero PnL from any shorts or other strategies!).
 * - Keeps H2 2025 100% SEALED!
 * - Step 1: Collects every raw STRONG_LONG_V2 trade in 2026 with full indicator snapshots
 *           (whaleRatio, retailPct, bbWidthPct, volRatio, rs24h, rs4h, distEma200Atr,
 *            oiChange1h/24h, fundingRatePct, upper/lowerWickPct, bodyPct, rsi14, btc4h/24h/7d)
 *           and prints exact WINNERS vs LOSERS separation!
 * - Step 2: Runs clean single-variable indicator ablations side-by-side (REAL + STRESS):
 *     1. SL_BASE       : Raw STRONG_LONG_V2 (no shadow tracker, 50% TP1, 8h hold)
 *     2. SL_HTF_200    : + Higher-Timeframe Trend (price > EMA200_15m & EMA50 rising)
 *     3. SL_VOL_COIL   : + Compression + Volume (bbWidth<=14% & volRatio>=1.25x & wick<35%)
 *     4. SL_WHALE_DIV  : + Whale vs Retail (whaleRatio>=1.10 & retailPct<=60%)
 *     5. SL_RS_FRESH   : + Fresh Leader (rs4h>=0.5%, change24h 4-20%, higher-low 15m)
 *     6. SL_STACK_CORE : + HTF_200 + WHALE_DIV + VOL_COIL (all 3 clean missing layers)
 *     7. SL_STACK_TIGHT: + HTF_200 + WHALE_DIV + RS_FRESH + BTC 7d > 0% (strict bull sniper)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const START_BALANCE = 1000;
const LIQ_MMR = 0.005;
const MAX_HOLD_1M = 480;

const FRICTIONS = {
  REAL:   { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const W_CFG = { leverage: 3, maxPos: 5, tp1ScaleOutPct: 0.50, catSlPct: 0.10, compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * HOUR_MS };

const MODELS = [
  { id: 'SL_BASE',        label: '1. SL_BASE (current STRONG_LONG_V2, raw, 50% TP1, 8h)',             fn: () => true },
  { id: 'SL_HTF_200',     label: '2. +HTF_200 (price > EMA200_15m & EMA50 rising)',                   fn: (f) => f.aboveEma200 && f.ema50Rising },
  { id: 'SL_VOL_COIL',    label: '3. +VOL_COIL (bbWidth<=14% & volRatio>=1.25x & upperWick<35%)',     fn: (f) => f.bbWidthPct <= 14 && f.volRatio >= 1.25 && f.upperWickPct < 35 },
  { id: 'SL_WHALE_DIV',   label: '4. +WHALE_DIV (whaleRatio>=1.10 & retailPct<=60%)',                 fn: (f) => f.whaleRatio >= 1.10 && f.retailPct <= 60 },
  { id: 'SL_RS_FRESH',    label: '5. +RS_FRESH (rs4h>=0.5%, chg 4-20%, higherLow15m)',                fn: (f) => f.rs4h >= 0.5 && f.change24hPct <= 20 && f.isHigherLow15m },
  { id: 'SL_STACK_CORE',  label: '6. +STACK_CORE (HTF_200 + WHALE_DIV + VOL_COIL)',                   fn: (f) => f.aboveEma200 && f.ema50Rising && f.whaleRatio >= 1.10 && f.retailPct <= 60 && f.bbWidthPct <= 14 && f.volRatio >= 1.25 && f.upperWickPct < 35 },
  { id: 'SL_STACK_TIGHT', label: '7. +STACK_TIGHT (HTF_200 + WHALE_DIV + RS_FRESH + BTC 7d > 0%)',    fn: (f) => f.aboveEma200 && f.ema50Rising && f.whaleRatio >= 1.10 && f.retailPct <= 60 && f.rs4h >= 0.5 && f.change24hPct <= 20 && f.btc7dPct > 0 }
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
function computeEmaSeries(candles, period) {
  const k = 2 / (period + 1);
  const out = new Float64Array(candles.length);
  for (let i = 0; i < candles.length; i++) out[i] = i === 0 ? candles[i].close : candles[i].close * k + out[i - 1] * (1 - k);
  return out;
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
function computeBbWidthPct(candles, period = 20) {
  if (candles.length < period) return 15;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) sum += candles[i].close;
  const mean = sum / period;
  if (mean <= 0) return 15;
  let sq = 0;
  for (let i = candles.length - period; i < candles.length; i++) sq += (candles[i].close - mean) ** 2;
  const std = Math.sqrt(sq / period);
  return (4 * std / mean) * 100;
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
function avg(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
function summarize(st) {
  const w = st.closed.filter((t) => t.usd > 0), l = st.closed.filter((t) => t.usd <= 0);
  const gw = w.reduce((a, t) => a + t.usd, 0), gl = Math.abs(l.reduce((a, t) => a + t.usd, 0));
  const eq = START_BALANCE + st.realizedUsd;
  const roi = ((eq - START_BALANCE) / START_BALANCE) * 100;
  const bySeg = {};
  for (const t of st.closed) {
    bySeg[t.seg] = bySeg[t.seg] || { n: 0, w: 0, usd: 0 };
    bySeg[t.seg].n++; if (t.usd > 0) bySeg[t.seg].w++; bySeg[t.seg].usd += t.usd;
  }
  return {
    eq, roi, trades: st.closed.length, wins: w.length, losses: l.length,
    wr: st.closed.length ? (w.length / st.closed.length) * 100 : 0,
    pf: gl > 0 ? gw / gl : (gw > 0 ? 9.99 : 0),
    dd: st.maxDd, liqs: st.liqCount,
    avgW: w.length ? gw / w.length : 0,
    avgL: l.length ? -gl / l.length : 0,
    bySeg
  };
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
  const cdSl = new Map();
  console.log(`\n=== PURE STRONG_LONG INDICATOR LAB & AUTOPSY — FULL 365-DAY 2026 (H2 2025 SEALED) ===\n`);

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
        const ema20Arr = computeEmaSeries(candles15Obj, 20);
        const ema50Arr = computeEmaSeries(candles15Obj, 50);
        const ema200Arr = computeEmaSeries(candles15Obj, 200);
        const fMap = new Map();
        for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
        staticCtx.set(sym, { candles15Obj, ema20Arr, ema50Arr, ema200Arr, fundingArr: fundingArr || [], metrics, p15Idx, volPref15, fMap });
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

        // 1. Manage positions & fills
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
              sym: p.sym, entry: fillPrice, lastPrice: fillPrice, sl,
              tp1: p.tp1, tp2: p.tp2, atr: p.atr, feats: p.feats,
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
            if (fRate) tr.fundingPnlPct += -fRate * 100 * (tr.tp1Done ? (1 - W_CFG.tp1ScaleOutPct) : 1.0);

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
                if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
                  const lock2Sl = tr.entry + tp2Dist * 0.50;
                  if (lock2Sl > tr.sl) { tr.sl = Number(lock2Sl.toPrecision(6)); tr.lock2Active = true; }
                }
              }
              if (tr.mins >= MAX_HOLD_1M) {
                exitPrice = Number(applyAdverseFill(b1[4], fr.entrySlip, false).toPrecision(6));
                exitReason = 'TIME_EXIT';
              }
            }

            if (exitPrice !== null) {
              let net, usd;
              if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = -100 / W_CFG.leverage; }
              else {
                const gross = tr.tp1Done
                  ? ((tr.tp1 - tr.entry) / tr.entry) * 100 * W_CFG.tp1ScaleOutPct + ((exitPrice - tr.entry) / tr.entry) * 100 * (1 - W_CFG.tp1ScaleOutPct)
                  : ((exitPrice - tr.entry) / tr.entry) * 100;
                net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
                usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
              }
              st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
              if (usd < 0) st.lossCooldown.set(sym, ts + W_CFG.lossCdMs);
              st.closed.push({ sym: tr.sym, netPct: net, usd, exitReason, seg: seg.name, feats: tr.feats });
              st.open.delete(sym);
            }
          }
        }

        // 2. Signals — PURE STRONG_LONG_V2 ONLY
        const btcCrash = btc24hPct <= -3.0 || btc4hPct <= -2.0;
        if (!btcCrash && btc1hPct > -1.0 && (btcAboveEma7d || btc4hPct >= -0.5)) {
          for (const sym of top18) {
            if ((cdSl.get(sym) || 0) > ts) continue;
            const sc = staticCtx.get(sym), m1 = perp1mMap.get(sym); if (!sc || !m1) continue;
            const idx1 = m1.p1Idx.get(ts); if (idx1 === undefined || idx1 < 15) continue;
            const b1 = m1.perp1m[idx1], prev1m = m1.perp1m[idx1 - 1], price = b1[4];
            if (!(b1[4] > prev1m[2] && b1[4] > b1[1])) continue;

            const prevIdx15 = sc.p15Idx.get(prev15);
            if (prevIdx15 === undefined || prevIdx15 < 200) continue;
            const vol24hM = (sc.volPref15[prevIdx15 + 1] - sc.volPref15[prevIdx15 - 95]) / 1e6;
            if (vol24hM < 25) continue;

            const close24h = sc.candles15Obj[prevIdx15 - 95].close;
            const close4h = sc.candles15Obj[prevIdx15 - 16].close;
            const change24hPct = ((price - close24h) / close24h) * 100;
            const change4hPct = ((price - close4h) / close4h) * 100;
            const rs24h = change24hPct - btc24hPct;
            const rs4h = change4hPct - btc4hPct;
            if (change24hPct < 4 || change24hPct > 28 || rs24h < 3.0) continue;

            const ema20 = sc.ema20Arr[prevIdx15];
            const ema50 = sc.ema50Arr[prevIdx15];
            const ema50Prev = sc.ema50Arr[prevIdx15 - 16];
            const ema200 = sc.ema200Arr[prevIdx15];
            if (!(ema20 > ema50 && price > ema50)) continue;

            const slice60 = sc.candles15Obj.slice(Math.max(0, prevIdx15 - 59), prevIdx15 + 1);
            const atr = computeAtr14(slice60);
            const atrPct = (atr / price) * 100;
            if (atrPct < 2.0) continue;

            const atrDen = Math.max(atr, price * 0.005);
            const vwap = computeVwap(slice60);
            const distEmaAtr = Math.abs(price - ema20) / atrDen;
            const distVwapAtr = vwap > 0 ? (price - vwap) / atrDen : 0;
            if (!(distEmaAtr <= 1.2 && distVwapAtr >= -0.5 && distVwapAtr <= 1.8)) continue;

            const spotCvdSlope = Number((compute1mTakerCvd(m1.perp1m, idx1) * 0.72).toFixed(1));
            if (spotCvdSlope < 20) continue;

            const prev1h = Math.floor(ts / HOUR_MS) * HOUR_MS - HOUR_MS;
            const oiUsd = sc.metrics.oi1h?.[prev1h] || 0;
            const oi1hAgo = sc.metrics.oi1h?.[prev1h - HOUR_MS] || oiUsd;
            const oi24hAgo = sc.metrics.oi1h?.[prev1h - 24 * HOUR_MS] || oiUsd;
            const oiChange1h = oiUsd > 0 && oi1hAgo > 0 ? ((oiUsd - oi1hAgo) / oi1hAgo) * 100 : 0;
            const oiChange24h = oiUsd > 0 && oi24hAgo > 0 ? ((oiUsd - oi24hAgo) / oi24hAgo) * 100 : 0;
            const fundingRate = getLatestFundingAt(sc.fundingArr, ts);
            const retailPct = sc.metrics.retail1h?.[prev1h] ?? 50;
            const whaleRatio = sc.metrics.whale1h?.[prev1h] ?? 1.0;
            if (!(fundingRate <= 0.0002 && oiChange1h >= 0.0 && retailPct < 65)) continue;

            const prevC = sc.candles15Obj[prevIdx15], prevC2 = sc.candles15Obj[prevIdx15 - 1];
            const prevRange = Math.max(1e-9, prevC.high - prevC.low);
            const upperWickPct = ((prevC.high - Math.max(prevC.open, prevC.close)) / prevRange) * 100;
            const lowerWickPct = ((Math.min(prevC.open, prevC.close) - prevC.low) / prevRange) * 100;
            const bodyPct = (Math.abs(prevC.close - prevC.open) / prevRange) * 100;
            let avgVol20 = 0; for (let k = prevIdx15 - 20; k < prevIdx15; k++) avgVol20 += sc.candles15Obj[k].volume; avgVol20 /= 20;
            const volRatio = avgVol20 > 0 ? prevC.volume / avgVol20 : 1.0;
            const bbWidthPct = computeBbWidthPct(slice60, 20);
            const rsi14 = computeRsi14(slice60);

            const feats = {
              whaleRatio, retailPct, bbWidthPct, volRatio, rs24h, rs4h, change24hPct,
              aboveEma200: price > ema200,
              ema50Rising: ema50 > ema50Prev,
              distEma200Atr: (price - ema200) / atrDen,
              distVwapAtr, distEmaAtr, oiChange1h, oiChange24h,
              fundingRatePct: fundingRate * 100,
              upperWickPct, lowerWickPct, bodyPct, rsi14,
              isHigherLow15m: prevC.low > prevC2.low && price > prevC.close,
              btc4hPct, btc24hPct, btc7dPct
            };
            const sl = Number(Math.min(prevC.low - atr * 0.6, price - atr * 2.0).toPrecision(6));
            const tp1 = Number((price + atr * 1.8).toPrecision(6));
            const tp2 = Number((price + atr * 4.0).toPrecision(6));
            if (sl < price && tp1 > price && tp2 > tp1) {
              for (const st of states) {
                if (!st.m.fn(feats)) continue;
                if (st.pending.some((x) => x.sym === sym)) continue;
                st.pending.push({ sym, sl, tp1, tp2, atr, feats });
              }
              cdSl.set(sym, ts + 4 * HOUR_MS);
            }
          }
        }

        for (const st of states) {
          let uUsd = 0;
          for (const t of st.open.values()) {
            const raw = t.tp1Done ? ((t.tp1 - t.entry) / t.entry) * 100 * W_CFG.tp1ScaleOutPct + ((t.lastPrice - t.entry) / t.entry) * 100 * (1 - W_CFG.tp1ScaleOutPct) : ((t.lastPrice - t.entry) / t.entry) * 100;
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

  console.log(`\n=== PURE STRONG_LONG ABLATION LEADERBOARD ($1,000 Start | ZERO Other Strategies) ===`);
  for (const m of MODELS) {
    const r = summarize(states.find((s) => s.m.id === m.id && s.fName === 'REAL'));
    const s = summarize(states.find((s) => s.m.id === m.id && s.fName === 'STRESS'));
    const segStr = Object.entries(r.bySeg).map(([k, v]) => `${k} ${v.n}t (${v.w}W, ${v.usd >= 0 ? '+' : ''}$${v.usd.toFixed(0)})`).join(' | ');
    console.log(`  ${m.label}`);
    console.log(`    REAL  : $${r.eq.toFixed(0)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) | ${r.trades}t (${r.wins}W/${r.losses}L, ${r.wr.toFixed(1)}% WR) | PF ${r.pf.toFixed(2)} | DD ${r.dd.toFixed(1)}% | AvgW $${r.avgW.toFixed(1)} / AvgL $${r.avgL.toFixed(1)} | Liqs ${r.liqs}`);
    console.log(`    STRESS: $${s.eq.toFixed(0)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) | ${s.trades}t (${s.wr.toFixed(1)}% WR) | PF ${s.pf.toFixed(2)} | DD ${s.dd.toFixed(1)}% | Liqs ${s.liqs}`);
    console.log(`    Segs  : ${segStr || '0 trades'}`);
  }

  // Feature autopsy on raw SL_BASE REAL trades
  const baseReal = states.find((s) => s.m.id === 'SL_BASE' && s.fName === 'REAL').closed;
  const W = baseReal.filter((t) => t.usd > 0), L = baseReal.filter((t) => t.usd <= 0);
  const fKeys = ['whaleRatio', 'retailPct', 'bbWidthPct', 'volRatio', 'rs24h', 'rs4h', 'change24hPct', 'distEma200Atr', 'distVwapAtr', 'oiChange1h', 'oiChange24h', 'fundingRatePct', 'upperWickPct', 'lowerWickPct', 'bodyPct', 'rsi14', 'btc4hPct', 'btc24hPct', 'btc7dPct'];
  console.log(`\n=== SL_BASE FEATURE AUTOPSY (${W.length}W vs ${L.length}L, REAL) ===`);
  for (const k of fKeys) {
    const wm = avg(W.map((t) => t.feats[k]));
    const lm = avg(L.map((t) => t.feats[k]));
    const diff = wm - lm;
    console.log(`  ${k.padEnd(15)} | WIN ${wm.toFixed(2).padStart(7)} | LOSS ${lm.toFixed(2).padStart(7)} | DIFF ${diff >= 0 ? '+' : ''}${diff.toFixed(2)}`);
  }
  console.log(`\nCompleted in ${((Date.now() - t0) / 60_000).toFixed(1)} min.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
