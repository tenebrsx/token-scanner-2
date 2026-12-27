/**
 * STRIA v2.4 DUAL-ENGINE ITERATION BENCHMARK — FULL 365-DAY 2026 (Jan 1 – Dec 26, 2026)
 *
 * Implements Steps 2 & 3 of the roadmap cleanly on top of STRIA v2.2 & v2.3A
 * (NEVER modifies frozen live wallets or stateMachine.js; H2 2025 stays 100% SEALED!):
 *   1. V2_2_CTRL       : STRIA v2.2 baseline (shared s22/l22 shadow, 5% risk, passive exits)
 *   2. V2_3A_MLEX      : STRIA v2.3A (+ frozen 4m-ML Active-Exit 0.78 + BTC Crash Guard)
 *   3. V2_4A_CORRCAP   : v2.3A + Same-Direction Exposure Cap (0.5x risk past 3 same-dir, hard cap 4)
 *   4. V2_4B_ISO_SHAD  : v2.4A + Isolated Per-Family Shadow Trackers (CoreShort, WLShort, PBLong, SLV2)
 *   5. V2_4C_DUAL_SLV2 : v2.4B + 4-Layer STRONG_LONG_V2 (8h hold, 50% TP1, own 10t shadow tracker)
 *   6. V2_4D_DUAL_16H  : v2.4C w/ asymmetric long exit (35% TP1, 4.5 ATR TP2, 16h hold on longs only)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { evaluateToken } from '../engine/stateMachine.js';
import { classifyMarketRegime, createRegimeTracker } from '../engine/marketRegime.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;

const FRICTIONS = {
  REAL:   { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const W_STD = {
  leverage: 3, maxPos: 6, tp1ScaleOutPct: 0.50, catSlPct: 0.16,
  compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * HOUR_MS
};

const MODELS = [
  { id: 'V2_2_CTRL',       label: '1. STRIA v2.2 CTRL (Passive, Shared Shadow)',                   mlExitTh: 0,    btcGuard: false, corrCap: false, isoShadow: false, useSlV2: false, longRunner: false },
  { id: 'V2_3A_MLEX',      label: '2. STRIA v2.3A (+ ML Exit 0.78 + BTC Guard)',                   mlExitTh: 0.78, btcGuard: true,  corrCap: false, isoShadow: false, useSlV2: false, longRunner: false },
  { id: 'V2_4A_CORRCAP',   label: '3. v2.4A · v2.3A + Same-Dir Exposure Cap (0.5x@3, max 4)',      mlExitTh: 0.78, btcGuard: true,  corrCap: true,  isoShadow: false, useSlV2: false, longRunner: false },
  { id: 'V2_4B_ISO_SHAD',  label: '4. v2.4B · v2.4A + Isolated Per-Family Shadow Trackers',        mlExitTh: 0.78, btcGuard: true,  corrCap: true,  isoShadow: true,  useSlV2: false, longRunner: false },
  { id: 'V2_4C_DUAL_SLV2', label: '5. v2.4C · v2.4B + STRONG_LONG_V2 (50% TP1, 8h, own shadow)',   mlExitTh: 0.78, btcGuard: true,  corrCap: true,  isoShadow: true,  useSlV2: true,  longRunner: false },
  { id: 'V2_4D_DUAL_16H',  label: '6. v2.4D · v2.4C + Long Runner Exit (35% TP1, 4.5 ATR, 16h)',   mlExitTh: 0.78, btcGuard: true,  corrCap: true,  isoShadow: true,  useSlV2: true,  longRunner: true  }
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
function createShadowTracker(windowSize = 10, pausePf = 0.90, resumePf = 1.05, minClosed = 6) {
  return {
    open: new Map(), pending: [], history: [], active: true,
    windowSize, pausePf, resumePf, minClosed,
    getRollingPf() {
      if (this.history.length < this.minClosed) return 1.20;
      const slice = this.history.slice(-this.windowSize);
      let gw = 0, gl = 0;
      for (const v of slice) { if (v > 0) gw += v; else gl += Math.abs(v); }
      return gl > 0 ? gw / gl : (gw > 0 ? 3.0 : 0);
    },
    updateStatus() {
      if (this.history.length < this.minClosed) return;
      const pf = this.getRollingPf();
      if (this.active && pf < this.pausePf) this.active = false;
      else if (!this.active && pf >= this.resumePf) this.active = true;
    }
  };
}
function summarize(st) {
  const w = st.closed.filter((t) => t.usd > 0), l = st.closed.filter((t) => t.usd <= 0);
  const gw = w.reduce((a, t) => a + t.usd, 0), gl = Math.abs(l.reduce((a, t) => a + t.usd, 0));
  const eq = START_BALANCE + st.realizedUsd;
  const roi = ((eq - START_BALANCE) / START_BALANCE) * 100;
  const hardSl = st.closed.filter((t) => t.exitReason === 'HARD_SL').length;
  const activeEx = st.closed.filter((t) => t.exitReason === 'ACTIVE_EXIT').length;
  const hardSlUsd = st.closed.filter((t) => t.exitReason === 'HARD_SL').reduce((a, t) => a + t.usd, 0);
  const bySeg = {};
  for (const t of st.closed) {
    bySeg[t.seg] = bySeg[t.seg] || { n: 0, usd: 0 };
    bySeg[t.seg].n++; bySeg[t.seg].usd += t.usd;
  }
  const slv2 = st.closed.filter((t) => t.state === 'STRONG_LONG_V2');
  const slv2Usd = slv2.reduce((a, t) => a + t.usd, 0);
  const slv2Wr = slv2.length ? (slv2.filter((t) => t.usd > 0).length / slv2.length) * 100 : 0;
  return { eq, roi, trades: st.closed.length, wr: st.closed.length ? (w.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, dd: st.maxDd, liqs: st.liqCount, hardSl, activeEx, hardSlUsd, bySeg, slv2N: slv2.length, slv2Wr, slv2Usd };
}

async function main() {
  const t0 = Date.now();
  const ml = JSON.parse(await fs.readFile('/tmp/tank_4m_weights.json', 'utf8'));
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

  const states = MODELS.flatMap((p) =>
    ['REAL', 'STRESS'].map((fName) => ({
      p, fName, friction: FRICTIONS[fName],
      open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
      realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0,
      checkpoints: {}
    }))
  );

  // Shared legacy trackers + isolated per-family trackers
  const sh = {
    s22: createShadowTracker(10, 0.90, 1.05, 6),
    l22: createShadowTracker(10, 0.90, 1.05, 6),
    coreShort: createShadowTracker(10, 0.90, 1.05, 6),
    wlShort: createShadowTracker(10, 0.90, 1.05, 6),
    slV2: createShadowTracker(10, 0.90, 1.05, 6)
  };
  const regimeTracker = createRegimeTracker(2);
  const sigCooldownV2Short = new Map();
  const sigCooldownPbLong = new Map();
  const sigCooldownSlV2 = new Map();
  const wl = new Map();

  console.log(`\n=== STRIA v2.4 DUAL-ENGINE ITERATION — FULL 365-DAY 2026 (H2 2025 SEALED) ===\n`);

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

    const stepShadow = (tracker, perp1mMap, ts) => {
      const fr = FRICTIONS.REAL;
      while (tracker.pending.length) {
        const p = tracker.pending.shift();
        if (tracker.open.has(p.sym) || tracker.open.size >= 8) continue;
        const m1 = perp1mMap.get(p.sym); const idx1 = m1?.p1Idx.get(ts); if (idx1 === undefined) continue;
        const b1 = m1.perp1m[idx1];
        const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
        const isShort = p.dir === 'SHORT';
        const sl = isShort ? Number(Math.min(p.sl, fillPrice * (1 + W_STD.catSlPct)).toPrecision(6)) : Number(Math.max(p.sl, fillPrice * (1 - W_STD.catSlPct)).toPrecision(6));
        if (isShort && !(sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
        if (!isShort && !(sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;
        tracker.open.set(p.sym, { sym: p.sym, dir: p.dir, entry: fillPrice, sl, tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015, tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0 });
      }
      for (const [sym, tr] of [...tracker.open.entries()]) {
        const m1 = perp1mMap.get(sym); const idx1 = m1?.p1Idx.get(ts); if (idx1 === undefined) continue;
        const b1 = m1.perp1m[idx1]; const isShort = tr.dir === 'SHORT';
        tr.mins++;
        const favPrice = isShort ? b1[3] : b1[2];
        const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
        const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
        if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
        if (favDist > tr.mfeDist) tr.mfeDist = favDist;
        const fRate = staticCtx.get(sym)?.fMap.get(ts);
        if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - W_STD.tp1ScaleOutPct) : 1.0);
        const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
        const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
        let exitPrice = null;
        if (slHit) {
          const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
          exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
        } else if (tp2Hit) exitPrice = tr.tp2;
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
          const gross = tr.tp1Done ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * W_STD.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - W_STD.tp1ScaleOutPct) : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          tracker.history.push(gross + tr.fundingPnlPct - fr.feeRt);
          tracker.updateStatus();
          tracker.open.delete(sym);
        }
      }
    };

    for (const ch of seg.chunks) {
      const neededSet = new Set(ch.syms);
      for (const st of states) { for (const s of st.open.keys()) neededSet.add(s); for (const p of st.pending) neededSet.add(p.sym); }
      for (const tr of Object.values(sh)) { for (const s of tr.open.keys()) neededSet.add(s); for (const p of tr.pending) neededSet.add(p.sym); }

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

      const evalAt1m = (sym, ts) => {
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
        const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
        let high24h = price, low24h = price;
        for (let k = prevIdx15 - 95; k <= prevIdx15; k++) { const c = candles15Obj[k]; if (c.high > high24h) high24h = c.high; if (c.low < low24h) low24h = c.low; }
        const posIn24hRange = ((price - low24h) / Math.max(1e-9, high24h - low24h)) * 100;
        const ddFrom24hHighPct = ((high24h - price) / Math.max(1e-9, high24h)) * 100;
        let high4h = price;
        for (let k = Math.max(0, prevIdx15 - 15); k <= prevIdx15; k++) if (candles15Obj[k].high > high4h) high4h = candles15Obj[k].high;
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

        const prevC = candles15[candles15.length - 2], prevC2 = candles15[candles15.length - 3];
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
          let peakOi = 0; for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * HOUR_MS] || 0; if (v > peakOi) peakOi = v; }
          oiDivergenceBearish = peakOi > 0 && Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) && oiUsd < peakOi * 0.96;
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
        let low48 = Infinity; for (const c of candles15.slice(-48)) if (c.low < low48) low48 = c.low;
        const atr = ev.metrics?.volRegime?.atr || price * 0.015;
        return {
          ev, b1, prev1m, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiChange24hPct,
          oiDivergenceBearish, retailPct: retailLongRatioPct, posIn24hRange, ddFrom24hHighPct, ddFrom4hHighPct,
          high4h, prevC, upperWickPct, lowerWickPct, isLowerHigh15m, isHigherLow15m, rsi14, ema20_15m, ema50_15m,
          spotCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr: (price - low48) / Math.max(atr, price * 0.005),
          atr, atrPct: (atr / price) * 100, vwap: ev.metrics?.vwap || 0,
          isRed1m: b1[4] < b1[1], isGreen1m: b1[4] > b1[1],
          breakHigh1m: b1[4] > prev1m[2] && b1[4] > b1[1]
        };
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
        const btcVsEma7dPct = (bi !== undefined && ema7d[bi] > 0) ? ((btcPrice - ema7d[bi]) / ema7d[bi]) * 100 : 0;
        const btcAboveEma7d = btcVsEma7dPct >= 0;

        for (const tr of Object.values(sh)) stepShadow(tr, perp1mMap, ts);
        const evalCache = new Map();
        const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

        for (const st of states) {
          const fr = st.friction, wc = W_STD;
          const usedMargin = () => { let m = 0; for (const t of st.open.values()) m += t.margin; return m; };
          const countDir = (dir) => { let n = 0; for (const t of st.open.values()) if (t.dir === dir) n++; return n; };

          while (st.pending.length) {
            const p = st.pending.shift();
            if (st.open.has(p.sym) || (st.lossCooldown.get(p.sym) || 0) > ts || st.open.size >= wc.maxPos) continue;
            const sameDir = countDir(p.dir);
            if (st.p.corrCap && sameDir >= 4) continue;
            const m1 = perp1mMap.get(p.sym); const idx1 = m1?.p1Idx.get(ts); if (idx1 === undefined) continue;
            const b1 = m1.perp1m[idx1];
            const fillPrice = Number(applyAdverseFill(p.dir, b1[1], fr.entrySlip, true).toPrecision(6));
            const isShort = p.dir === 'SHORT';
            const sl = isShort ? Number(Math.min(p.sl, fillPrice * (1 + wc.catSlPct)).toPrecision(6)) : Number(Math.max(p.sl, fillPrice * (1 - wc.catSlPct)).toPrecision(6));
            const useRunner = st.p.longRunner && !isShort && (p.state === 'STRONG_LONG_V2' || p.state === 'BULL_PULLBACK_LONG');
            const tp1 = useRunner ? Number((fillPrice + (p.atr || fillPrice * 0.015) * 2.0).toPrecision(6)) : p.tp1;
            const tp2 = useRunner ? Number((fillPrice + (p.atr || fillPrice * 0.015) * 4.5).toPrecision(6)) : p.tp2;
            if (isShort && !(sl > fillPrice && tp1 < fillPrice && tp2 < fillPrice)) continue;
            if (!isShort && !(sl < fillPrice && tp1 > fillPrice && tp2 > fillPrice)) continue;

            const curEq = START_BALANCE + st.realizedUsd;
            let margin = Math.max(wc.minMargin, Math.min(wc.maxMargin, Number((curEq * wc.compPct).toFixed(2))));
            const slDistFrac = Math.abs(sl - fillPrice) / fillPrice;
            const dirScale = (st.p.corrCap && sameDir >= 3) ? 0.5 : 1.0;
            const riskMargin = (curEq * wc.riskCapPct * dirScale) / (wc.leverage * Math.max(0.005, slDistFrac));
            margin = Math.max(wc.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
            if (curEq - usedMargin() < margin) continue;

            st.open.set(p.sym, {
              sym: p.sym, state: p.state, dir: p.dir, entry: fillPrice, lastPrice: fillPrice, sl,
              initSlDist: Math.abs(sl - fillPrice), tp1, tp2, atr: p.atr || fillPrice * 0.015,
              liqPrice: Number(getLiqPrice(p.dir, fillPrice, wc.leverage).toPrecision(6)),
              tp1Done: false, lockActive: false, lock2Active: false,
              tp1ScalePct: useRunner ? 0.35 : wc.tp1ScaleOutPct,
              maxHold: useRunner ? 960 : MAX_HOLD_1M,
              mfeAtr: 0, maeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
              margin, notional: Number((margin * wc.leverage).toFixed(2))
            });
          }

          for (const [sym, tr] of [...st.open.entries()]) {
            const m1 = perp1mMap.get(sym); const idx1 = m1?.p1Idx.get(ts); if (idx1 === undefined) continue;
            const b1 = m1.perp1m[idx1]; const isShort = tr.dir === 'SHORT';
            tr.mins++; tr.lastPrice = b1[4];
            const atrDen = Math.max(tr.atr, tr.entry * 0.005);
            const favPrice = isShort ? b1[3] : b1[2];
            const advPrice = isShort ? b1[2] : b1[3];
            const favDist = Math.max(0, isShort ? (tr.entry - favPrice) : (favPrice - tr.entry));
            const advDist = Math.max(0, isShort ? (advPrice - tr.entry) : (tr.entry - advPrice));
            if (favDist / atrDen > tr.mfeAtr) tr.mfeAtr = favDist / atrDen;
            if (advDist / atrDen > tr.maeAtr) tr.maeAtr = advDist / atrDen;
            if (favDist > tr.mfeDist) tr.mfeDist = favDist;
            const fRate = staticCtx.get(sym)?.fMap.get(ts);
            if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - tr.tp1ScalePct) : 1.0);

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

              if (!tr.tp1Done && tr.mins >= 15 && tr.mins % 5 === 0 && st.p.mlExitTh > 0) {
                const curPnlAtr = (isShort ? (tr.entry - b1[4]) : (b1[4] - tr.entry)) / atrDen;
                const curR = (isShort ? (tr.entry - b1[4]) : (b1[4] - tr.entry)) / Math.max(1e-9, tr.initSlDist);
                const liveEval = getEval(sym);
                const prev15Close = liveEval?.prevC?.close ?? b1[4];
                const structCloseAgainst = isShort ? (prev15Close > tr.entry + atrDen * 0.9) : (prev15Close < tr.entry - atrDen * 0.9);
                const cvdBlend = computeSmoothCvd(m1.perp1m, idx1);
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
                if (pLose >= st.p.mlExitTh) {
                  exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
                  exitReason = 'ACTIVE_EXIT';
                }
              }

              if (exitPrice === null && tr.mins >= tr.maxHold) {
                exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
                exitReason = 'TIME_EXIT';
              }
            }

            if (exitPrice !== null) {
              let net, usd;
              if (exitReason === 'LIQUIDATED') { usd = Number((-tr.margin).toFixed(2)); net = -100 / wc.leverage; }
              else {
                const gross = tr.tp1Done ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * tr.tp1ScalePct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - tr.tp1ScalePct) : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
                net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
                usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
              }
              st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
              if (usd < 0) st.lossCooldown.set(sym, ts + wc.lossCdMs);
              st.closed.push({ sym: tr.sym, state: tr.state, dir: tr.dir, netPct: net, usd, exitReason, seg: seg.name });
              st.open.delete(sym);
            }
          }
        }

        const snapTokens = [];
        for (const sym of top18) { const r = getEval(sym); if (r) snapTokens.push({ change24hPct: r.change24hPct, fundingRate: r.fundingRate, atrPct: r.atrPct, oiChange24hPct: r.oiChange24hPct }); }
        const mktRaw = classifyMarketRegime({ btc1hPct, btc4hPct, btc24hPct, btc7dPct, btcVsEma7dPct, tokens: snapTokens });
        const reg = regimeTracker.update(ts, mktRaw).regime;
        const breadthGreenPct = mktRaw.breadthGreenPct;

        const sigs = [];
        const emitV22 = (sym, state, dir, sl, tp1, tp2, r) => {
          const price = r.b1[4];
          const slDistPct = (Math.abs(sl - price) / price) * 100;
          if (dir === 'SHORT' && !(slDistPct >= 4.0 && btc7dPct <= 2.0 && !(state === 'FLIP_SHORT' && reg === 'BEAR_DISTRIBUTION'))) return;
          const fam = state === 'WATCHLIST_SHORT' ? 'WL_SHORT' : 'CORE_SHORT';
          const s22 = { family: 'V22_SHORT', isoFam: fam, sym, state, dir, refPrice: price, sl: Number(sl.toPrecision(6)), tp1, tp2, atr: r.atr };
          sigs.push(s22);
          if (!sh.s22.pending.some((x) => x.sym === sym)) sh.s22.pending.push({ ...s22 });
          if (fam === 'WL_SHORT') {
            if (!sh.wlShort.pending.some((x) => x.sym === sym)) sh.wlShort.pending.push({ ...s22 });
          } else {
            if (!sh.coreShort.pending.some((x) => x.sym === sym)) sh.coreShort.pending.push({ ...s22 });
          }
        };
        const checkRegime = (state, dir, r) => {
          if (reg === 'PANIC_CAPITULATION') return false;
          const allowsLong = (reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC' || reg === 'NEUTRAL_CHOP');
          const allowsShort = (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') || ((reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC') && r.change24hPct >= 25 && r.oiChangePct < 0);
          if (dir === 'LONG') return state === 'CAPITULATION_FLIP' && r.ddFrom24hHighPct >= 35 && allowsLong;
          return dir === 'SHORT' && allowsShort && r.oiChangePct < 2 && r.atrPct >= 1.5 && (r.retailPct >= 70 || (r.posIn24hRange < 35 && r.oiChange24hPct < 15) || (r.fundingRate * 100 >= 0.05 && r.oiChangePct < 0));
        };
        const pushCoreV1 = (sym, state, dir, sl, tp1, tp2, r) => {
          if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
          if (!checkRegime(state, dir, r)) return;
          emitV22(sym, state, dir, dir === 'LONG' ? Math.max(sl, r.b1[4] - r.atr * 1.8) : sl, tp1, tp2, r);
        };

        if (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') {
          for (const sym of top18) {
            if ((sigCooldownV2Short.get(sym) || 0) > ts) continue;
            const r = getEval(sym); if (!r || r.atrPct < 2.0 || r.vol24hM < 25) continue;
            const price = r.b1[4], atr = r.atr;
            if (btc1hPct < 1.0 && r.change24hPct >= 12 && (r.rsi14 >= 64 || (r.vwap > 0 && price > r.vwap * 1.02)) && (r.upperWickPct >= 35 || r.isLowerHigh15m) && r.isRed1m && r.spotCvdSlope <= -18 && r.oiChangePct < 2.0 && r.oiChange24hPct < 15 && r.distToLowAtr >= 1.2) {
              const sl = Number(Math.max(r.prevC.high + atr * 0.5, price + atr * 2.0).toPrecision(6));
              const tp1 = Number((r.vwap > 0 && r.vwap < price - atr * 1.0 ? r.vwap : price - atr * 1.8).toPrecision(6));
              const tp2 = Number((tp1 - atr * 2.2).toPrecision(6));
              if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) { emitV22(sym, 'V2_EXHAUSTION_SHORT', 'SHORT', sl, tp1, tp2, r); sigCooldownV2Short.set(sym, ts + 2 * HOUR_MS); }
            }
          }
        }
        for (const sym of top18) {
          const r = getEval(sym); if (!r) continue;
          const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
          if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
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
            const price = r.b1[4], sl = Number((w.peakPrice + r.atr * 0.6).toPrecision(6));
            const tp1 = r.vwap > 0 && r.vwap < price ? r.vwap : Number((price - r.atr * 1.8).toPrecision(6));
            const tp2 = Number((tp1 - r.atr * 1.8).toPrecision(6));
            if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { pushCoreV1(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
          }
        }
        for (const sym of top18) {
          const r = getEval(sym); if (!r) continue;
          const code = r.ev.state.code;
          if (!r.ev.tradePlan?.stopLoss || !r.ev.tradePlan?.tp1 || !r.ev.tradePlan?.tp2) continue;
          if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP') {
            if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
            if (code === 'FLIP_SHORT' && r.distToLowAtr < 1.0) continue;
            pushCoreV1(sym, code, r.ev.tradePlan.direction, r.ev.tradePlan.stopLoss, r.ev.tradePlan.tp1, r.ev.tradePlan.tp2, r);
          }
        }

        const btcLongCrash = btc24hPct <= -3.0 || btc4hPct <= -2.0;
        if (reg !== 'PANIC_CAPITULATION' && btc1hPct > -1.0 && btc7dPct > -2.5) {
          for (const sym of top18) {
            const needPb = (sigCooldownPbLong.get(sym) || 0) <= ts;
            const needSlV2 = (sigCooldownSlV2.get(sym) || 0) <= ts && (btcAboveEma7d || btc4hPct >= -0.5) && reg !== 'BEAR_DISTRIBUTION';
            if (!needPb && !needSlV2) continue;

            const r = getEval(sym); if (!r || r.vol24hM < 25 || r.atrPct < 2.0) continue;
            const price = r.b1[4], atr = r.atr;
            const strongTrend = r.ema20_15m > r.ema50_15m && price > r.ema50_15m;
            if (!strongTrend || !r.breakHigh1m) continue;

            if (needPb && r.change24hPct >= 6 && r.change24hPct <= 30) {
              const valueRef = Math.max(r.vwap || 0, r.ema20_15m || 0);
              const cleanPullback = r.ddFrom4hHighPct >= 2.5 && r.ddFrom4hHighPct <= 6.5 && valueRef > 0 && r.prevC.low <= valueRef * 1.005 && price >= valueRef * 0.990;
              const microReclaim = r.spotCvdSlope >= 25 && (r.lowerWickPct >= 28 || r.isHigherLow15m) && r.fundingRate * 100 <= 0.03 && r.oiChangePct >= -1.5;
              if (cleanPullback && microReclaim) {
                const sl = Number(Math.min(Math.min(r.prevC.low - atr * 0.5, price - atr * 2.0), price * 0.958).toPrecision(6));
                const tp1 = Number((r.high4h >= price + atr * 1.4 ? r.high4h : price + atr * 1.8).toPrecision(6));
                const tp2 = Number((tp1 + atr * 2.2).toPrecision(6));
                if (sl < price && tp1 > price && tp2 > tp1) {
                  const longSig = { family: 'V21_LONG', isoFam: 'PB_LONG', sym, state: 'BULL_PULLBACK_LONG', dir: 'LONG', refPrice: price, sl, tp1, tp2, atr, btcLongCrash };
                  sigs.push(longSig);
                  if (!sh.l22.pending.some((x) => x.sym === sym)) sh.l22.pending.push({ ...longSig });
                  sigCooldownPbLong.set(sym, ts + 4 * HOUR_MS);
                }
              }
            }

            // 4-Layer STRONG_LONG_V2 inside STRIA's regime + isolated 10t shadow tracker
            if (needSlV2 && r.change24hPct >= 4 && r.change24hPct <= 28 && (r.change24hPct - btc24hPct) >= 3.0) {
              const atrDen = Math.max(atr, price * 0.005);
              const distEmaAtr = Math.abs(price - r.ema20_15m) / atrDen;
              const distVwapAtr = r.vwap > 0 ? (price - r.vwap) / atrDen : 0;
              if (distEmaAtr <= 1.2 && distVwapAtr >= -0.5 && distVwapAtr <= 1.8 && r.spotCvdSlope >= 20 && r.fundingRate <= 0.0002 && r.oiChangePct >= 0.0 && r.retailPct < 65) {
                const sl = Number(Math.min(r.prevC.low - atr * 0.6, price - atr * 2.0).toPrecision(6));
                const tp1 = Number((price + atr * 1.8).toPrecision(6));
                const tp2 = Number((price + atr * 4.0).toPrecision(6));
                if (sl < price && tp1 > price && tp2 > tp1) {
                  const slSig = { family: 'SL_V2', isoFam: 'SL_V2', sym, state: 'STRONG_LONG_V2', dir: 'LONG', refPrice: price, sl, tp1, tp2, atr, btcLongCrash };
                  sigs.push(slSig);
                  if (!sh.slV2.pending.some((x) => x.sym === sym)) sh.slV2.pending.push({ ...slSig });
                  sigCooldownSlV2.set(sym, ts + 4 * HOUR_MS);
                }
              }
            }
          }
        }

        for (const st of states) {
          for (const sig of sigs) {
            if (sig.state === 'STRONG_LONG_V2' && !st.p.useSlV2) continue;
            if (st.p.btcGuard && sig.dir === 'LONG' && sig.btcLongCrash) continue;

            let allow = false;
            if (st.p.isoShadow) {
              if (sig.isoFam === 'CORE_SHORT') allow = sh.coreShort.active;
              else if (sig.isoFam === 'WL_SHORT') allow = sh.wlShort.active;
              else if (sig.isoFam === 'PB_LONG') allow = sh.l22.active;
              else if (sig.isoFam === 'SL_V2') allow = sh.slV2.active;
            } else {
              allow = (sig.family === 'V22_SHORT' && sh.s22.active) || (sig.family === 'V21_LONG' && sh.l22.active);
            }
            if (!allow) continue;
            if (st.pending.some((x) => x.sym === sig.sym)) continue;
            st.pending.push(sig);
          }

          let uUsd = 0;
          for (const t of st.open.values()) {
            const raw = t.tp1Done ? calcLegPnlPct(t.dir, t.entry, t.tp1) * t.tp1ScalePct + calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - t.tp1ScalePct) : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
            uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
          }
          const eq = START_BALANCE + st.realizedUsd + uUsd;
          if (eq > st.peakEquity) st.peakEquity = eq;
          const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
          if (dd > st.maxDd) st.maxDd = dd;
        }
      }
      for (const st of states) st.checkpoints[ch.label] = Number((START_BALANCE + st.realizedUsd).toFixed(0));
    }
    console.log(`  [Done segment ${seg.name}] elapsed ${((Date.now() - t0) / 60_000).toFixed(1)} min`);
  }

  console.log(`\n=== FULL 365-DAY 2026 DUAL-ENGINE LEADERBOARD ($1,000 Start | 0 = Liq Target) ===`);
  for (const p of MODELS) {
    const r = summarize(states.find((s) => s.p.id === p.id && s.fName === 'REAL'));
    const s = summarize(states.find((s) => s.p.id === p.id && s.fName === 'STRESS'));
    const rdd = r.dd > 0 ? r.roi / r.dd : 0;
    const segStr = Object.entries(r.bySeg).map(([k, v]) => `${k} ${v.n}t (${v.usd >= 0 ? '+' : ''}$${v.usd.toFixed(0)})`).join(' | ');
    console.log(`  ${p.label}`);
    console.log(`    REAL  : $${r.eq.toFixed(0)} (${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%) | ${r.trades}t | WR ${r.wr.toFixed(1)}% | PF ${r.pf.toFixed(2)} | DD ${r.dd.toFixed(1)}% | R/DD ${rdd.toFixed(2)}x | HardSL=${r.hardSl} ActiveEx=${r.activeEx} | Liqs ${r.liqs}`);
    console.log(`    STRESS: $${s.eq.toFixed(0)} (${s.roi >= 0 ? '+' : ''}${s.roi.toFixed(1)}%) | ${s.trades}t | WR ${s.wr.toFixed(1)}% | PF ${s.pf.toFixed(2)} | DD ${s.dd.toFixed(1)}% | HardSL=${s.hardSl} ActiveEx=${s.activeEx} | Liqs ${s.liqs}`);
    console.log(`    Segs  : ${segStr}${p.useSlV2 ? ` | SL_V2=${r.slv2N}t (${r.slv2Wr.toFixed(1)}% WR, ${r.slv2Usd >= 0 ? '+' : ''}$${r.slv2Usd.toFixed(0)})` : ''}`);
  }
  console.log(`\nCompleted in ${((Date.now() - t0) / 60_000).toFixed(1)} min.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
