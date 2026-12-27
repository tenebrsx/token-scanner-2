import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';

const BASE_90D = '/tmp/token_scanner_90d';
const KLINES_15M_DIR = path.join(BASE_90D, 'klines15m');
const FUNDING_DIR = path.join(BASE_90D, 'funding');
const ROSTER_PATH = path.join(BASE_90D, 'roster_90d.json');
const ENRICH_30D_DIR = '/tmp/token_scanner_30d_enriched';

const START_BALANCE = 1000;
const LIQ_MMR = 0.005;
const MIN_MARGIN = 60;
const MAX_HOLD_15M = 32; // 8 hours = 32 x 15m bars
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;

const FRICTIONS = {
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

function clamp(v, lo, hi) { return !Number.isFinite(v) ? 0 : Math.max(lo, Math.min(hi, v)); }
function sigmoid(z) { if (z >= 0) { const e = Math.exp(-z); return 1 / (1 + e); } const e = Math.exp(z); return e / (1 + e); }
function calcLegPnlPct(dir, entry, exit) { return dir === 'SHORT' ? ((entry - exit) / entry) * 100 : ((exit - entry) / entry) * 100; }
function applyAdverseFill(dir, price, slipPct, isEntry) {
  const mult = slipPct / 100;
  const moveUp = (dir === 'LONG' && isEntry) || (dir === 'SHORT' && !isEntry);
  return moveUp ? price * (1 + mult) : price * (1 - mult);
}
function getLiqPrice(dir, entry, lev) {
  const dist = Math.max(0.01, (1 / lev) - LIQ_MMR);
  return dir === 'SHORT' ? entry * (1 + dist) : entry * (1 - dist);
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

// 15m candle body-direction proxy for CVD (matches evaluateToken scale [-100, 100])
function compute15mCvdProxy(bars15, idx) {
  const start = Math.max(0, idx - 3);
  let net = 0, tot = 0;
  for (let i = start; i <= idx; i++) {
    const b = bars15[i];
    const rng = Math.max(1e-9, b[2] - b[3]);
    const dirFrac = (b[4] - b[1]) / rng; // [-1, 1]
    const w = i === idx ? 2.5 : 1.0;
    net += dirFrac * b[5] * w;
    tot += b[5] * w;
  }
  return Number(clamp((tot > 0 ? (net / tot) * 100 : 0) * 1.4, -100, 100).toFixed(1));
}

function buildFeaturesV1(sig) {
  const slDistPct = Math.abs(sig.sl - sig.refPrice) / Math.max(1e-9, sig.refPrice) * 100;
  const tp1DistPct = Math.abs(sig.tp1 - sig.refPrice) / Math.max(1e-9, sig.refPrice) * 100;
  const rrTp1 = tp1DistPct / Math.max(0.2, slDistPct);
  return [
    clamp(sig.zScore, -8, 8), clamp(Math.abs(sig.zScore), 0, 8),
    clamp(sig.spotCvdSlope, -100, 100), clamp(sig.perpCvdSlope, -100, 100),
    clamp(sig.perpCvdSlope - sig.spotCvdSlope, -100, 100),
    clamp(sig.oiChangePct, -60, 100), clamp(sig.fundingRatePct, -2, 2),
    clamp(sig.change24hPct, -60, 150), clamp(sig.btc1hPct, -5, 5),
    clamp(sig.breadthGreenPct, 0, 100), clamp(slDistPct, 0, 25),
    clamp(tp1DistPct, 0, 25), clamp(rrTp1, 0, 5),
    clamp(sig.convictionScore, 0, 100), clamp(sig.distToLowAtr, 0, 20),
    sig.dir === 'SHORT' ? 1 : 0,
    sig.state === 'FLIP_SHORT' ? 1 : 0, sig.state === 'STRONG_SHORT' ? 1 : 0,
    sig.state === 'CAPITULATION_FLIP' ? 1 : 0, sig.state === 'FUNDING_UNWIND' ? 1 : 0,
    sig.state === 'POS_FUND_PRE' ? 1 : 0, sig.state === 'WATCHLIST_SHORT' ? 1 : 0,
    sig.state === 'STRONG_LONG' ? 1 : 0
  ];
}

function fitBoostedStumpsEV(X, yNetPct, { nTrees = 25, lr = 0.10, minLeaf = 20, reg = 4.0 } = {}) {
  const n = X.length, d = X[0].length;
  const y = new Float64Array(n);
  let sumY = 0;
  for (let i = 0; i < n; i++) { y[i] = clamp(yNetPct[i], -12, 18); sumY += y[i]; }
  const initF = sumY / Math.max(1, n);
  const F = new Float64Array(n).fill(initF);
  const trees = [];

  for (let t = 0; t < nTrees; t++) {
    const grad = new Float64Array(n);
    let totG = 0;
    for (let i = 0; i < n; i++) { grad[i] = y[i] - F[i]; totG += grad[i]; }
    const parentScore = (totG * totG) / (n + reg);
    let bestGain = 1e-6, bestTree = null;

    for (let f = 0; f < d; f++) {
      const vals = [];
      for (let i = 0; i < n; i++) vals.push(X[i][f]);
      const uniq = [...new Set(vals)].sort((a, b) => a - b);
      if (uniq.length < 2) continue;
      const step = Math.max(1, Math.floor(uniq.length / 16));
      for (let k = 0; k < uniq.length - 1; k += step) {
        const thresh = (uniq[k] + uniq[k + 1]) / 2;
        let lG = 0, lCnt = 0;
        for (let i = 0; i < n; i++) if (X[i][f] <= thresh) { lG += grad[i]; lCnt++; }
        const rCnt = n - lCnt;
        if (lCnt < minLeaf || rCnt < minLeaf) continue;
        const rG = totG - lG;
        const gain = (lG * lG) / (lCnt + reg) + (rG * rG) / (rCnt + reg) - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          bestTree = { f, thresh, leftVal: clamp(lG / (lCnt + reg), -6, 6), rightVal: clamp(rG / (rCnt + reg), -6, 6) };
        }
      }
    }
    if (!bestTree) break;
    trees.push(bestTree);
    for (let i = 0; i < n; i++) F[i] += lr * (X[i][bestTree.f] <= bestTree.thresh ? bestTree.leftVal : bestTree.rightVal);
  }
  return {
    predict(x) {
      let fVal = initF;
      for (const tr of trees) fVal += lr * (x[tr.f] <= tr.thresh ? tr.leftVal : tr.rightVal);
      return fVal;
    }
  };
}

function fitBoostedStumpsWeighted(X, yBin, netPcts, { nTrees = 25, lr = 0.10, minLeaf = 20, reg = 4.0 } = {}) {
  const n = X.length, d = X[0].length;
  const w = new Float64Array(n);
  let wPos = 0, wTot = 0;
  for (let i = 0; i < n; i++) {
    w[i] = clamp(Math.abs(netPcts[i]) / 2.0, 0.25, 5.0);
    wTot += w[i]; if (yBin[i] === 1) wPos += w[i];
  }
  const baseP = Math.max(0.05, Math.min(0.95, wPos / Math.max(1e-6, wTot)));
  const initF = Math.log(baseP / (1 - baseP));
  const F = new Float64Array(n).fill(initF);
  const trees = [];

  for (let t = 0; t < nTrees; t++) {
    const grad = new Float64Array(n), hess = new Float64Array(n);
    let totG = 0, totH = 0;
    for (let i = 0; i < n; i++) {
      const p = sigmoid(F[i]);
      grad[i] = w[i] * (yBin[i] - p);
      hess[i] = w[i] * Math.max(1e-4, p * (1 - p));
      totG += grad[i]; totH += hess[i];
    }
    const parentScore = (totG * totG) / (totH + reg);
    let bestGain = 1e-6, bestTree = null;

    for (let f = 0; f < d; f++) {
      const vals = [];
      for (let i = 0; i < n; i++) vals.push(X[i][f]);
      const uniq = [...new Set(vals)].sort((a, b) => a - b);
      if (uniq.length < 2) continue;
      const step = Math.max(1, Math.floor(uniq.length / 16));
      for (let k = 0; k < uniq.length - 1; k += step) {
        const thresh = (uniq[k] + uniq[k + 1]) / 2;
        let lG = 0, lH = 0, lCnt = 0;
        for (let i = 0; i < n; i++) if (X[i][f] <= thresh) { lG += grad[i]; lH += hess[i]; lCnt++; }
        const rCnt = n - lCnt;
        if (lCnt < minLeaf || rCnt < minLeaf) continue;
        const rG = totG - lG, rH = totH - lH;
        const gain = (lG * lG) / (lH + reg) + (rG * rG) / (rH + reg) - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          bestTree = { f, thresh, leftVal: clamp(lG / (lH + reg), -1.5, 1.5), rightVal: clamp(rG / (rH + reg), -1.5, 1.5) };
        }
      }
    }
    if (!bestTree) break;
    trees.push(bestTree);
    for (let i = 0; i < n; i++) F[i] += lr * (X[i][bestTree.f] <= bestTree.thresh ? bestTree.leftVal : bestTree.rightVal);
  }
  return {
    predict(x) {
      let fVal = initF;
      for (const tr of trees) fVal += lr * (x[tr.f] <= tr.thresh ? tr.leftVal : tr.rightVal);
      return sigmoid(fVal);
    }
  };
}

async function main() {
  const t0 = Date.now();
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const startTs = roster.startTs;
  const endTs = roster.endTs;
  const chunkLenMs = 30 * 86400_000;
  const m1End = startTs + chunkLenMs;
  const m2End = startTs + 2 * chunkLenMs;

  const timeline15 = [];
  for (let t = startTs; t <= endTs; t += 900_000) timeline15.push(t);

  const allSyms = new Set();
  for (const arr of roster.chunkSymbols) for (const s of arr) allSyms.add(s);

  const symCtx = new Map(), fundingBy15 = new Map();
  let oiEnrichedCount = 0;
  for (const sym of allSyms) {
    let bars15, fundingArr;
    try {
      bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
      fundingArr = JSON.parse(await fs.readFile(path.join(FUNDING_DIR, `${sym}.json`), 'utf8'));
    } catch { continue; }
    if (!Array.isArray(bars15) || bars15.length < 200) continue;

    let enr = null;
    try {
      enr = JSON.parse(await fs.readFile(path.join(ENRICH_30D_DIR, `${sym}.json`), 'utf8'));
      if (enr?.oi1h && Object.keys(enr.oi1h).length > 20) oiEnrichedCount++;
    } catch {}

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
    for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 900_000) * 900_000, f.rate);
    fundingBy15.set(sym, fMap);
    symCtx.set(sym, { bars15, candles15Obj, fundingArr: fundingArr || [], enr, p15Idx, volPref15 });
  }

  console.log(`Loaded ${symCtx.size} coins (${timeline15.length} 15m bars, 90 days, M3 OI-enriched=${oiEnrichedCount}) in ${((Date.now() - t0) / 1000).toFixed(1)}s. Extracting 90d signals...`);

  function evalAt15(sym, ts) {
    const ctx = symCtx.get(sym);
    if (!ctx) return null;
    const { bars15, candles15Obj, fundingArr, enr, p15Idx, volPref15 } = ctx;
    const idx = p15Idx.get(ts);
    if (idx === undefined || idx < 96) return null;

    const b = bars15[idx];
    const price = b[4];
    const close24hAgo = candles15Obj[idx - 95].close;
    const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
    const quoteVolume24h = volPref15[idx + 1] - volPref15[idx - 95];
    const candles15 = candles15Obj.slice(Math.max(0, idx - 59), idx + 1);
    if (candles15.length < 30) return null;

    const perpCvdSlope = compute15mCvdProxy(bars15, idx);
    const spotCvdSlope = Number((perpCvdSlope * 0.78).toFixed(1));

    const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
    const oiUsd = enr?.oi1h?.[prev1h] || 0;
    let oiChangePct = 0, oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = enr.oi1h[prev1h - 3_600_000] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let k = 1; k <= 3; k++) { const v = enr.oi1h[prev1h - k * 3_600_000] || 0; if (v > peakOi) peakOi = v; }
      oiDivergenceBearish = peakOi > 0 &&
        Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
        oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = enr?.whale1h?.[prev1h] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, ts);
    const retailLongRatioPct = enr?.retail1h?.[prev1h] !== undefined
      ? enr.retail1h[prev1h]
      : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const ev = evaluateToken({
      symbol: sym, exchange: 'BINANCE', price, change24hPct, quoteVolume24h,
      candles: candles15, fundingRate, fundingVelocity, nextFundingTimeMs,
      oiUsd, oiChangePct, oiDivergenceBearish, perpSpotBasisPct: 0,
      topTraderLongShortRatio, retailLongRatioPct, spotCvdSlope, perpCvdSlope,
      orderBook: { bids: [], asks: [] }, spoofFlipDetected: false,
      liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
      hasOnChainData: false, cexNetInflowScore: 0, mmWalletDepositAlert: false,
      btcRelativeStrengthPct: Number((change24hPct - (roster.btcChange24hByTime[ts] ?? 0)).toFixed(2)),
      sectorLaggardAlert: false,
      pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
    });

    const slice48 = candles15.slice(-48);
    let low48 = Infinity;
    for (const c of slice48) if (c.low < low48) low48 = c.low;
    const atr = ev.metrics?.volRegime?.atr || price * 0.015;
    const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
    const vwap = ev.metrics?.vwap || 0;
    return { ev, b, change24hPct, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope, perpCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr, vwap };
  }

  const signalsByTs = new Map();
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map(), wl = new Map();

  for (let i = 0; i < timeline15.length; i++) {
    const ts = timeline15[i];
    const top18 = roster.rosterByTime[ts] || [];
    const btc1hPct = roster.btcChange1hByTime[ts] ?? 0;

    const evalCache = new Map();
    const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt15(sym, ts)); return evalCache.get(sym); };

    let greenCnt = 0, validCnt = 0;
    for (const sym of top18) { const r = getEval(sym); if (!r) continue; validCnt++; if (r.change24hPct > 0) greenCnt++; }
    const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;

    const pushSig = (sym, state, dir, sl, tp1, tp2, r) => {
      if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
      const arr = signalsByTs.get(ts) || [];
      arr.push({
        ts, sym, state, dir, refPrice: r.b[4], sl, tp1, tp2, atr: r.atr,
        zScore: r.ev.metrics?.zScore ?? 0, spotCvdSlope: r.spotCvdSlope, perpCvdSlope: r.perpCvdSlope,
        oiChangePct: r.oiChangePct, fundingRatePct: r.fundingRate * 100, change24hPct: r.change24hPct,
        btc1hPct, breadthGreenPct, convictionScore: r.ev.convictionScore ?? 50, distToLowAtr: r.distToLowAtr
      });
      signalsByTs.set(ts, arr);
    };

    for (const sym of top18) {
      const fRate = fundingBy15.get(sym)?.get(ts);
      if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
        const r = getEval(sym);
        if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b[4], payoutHigh: r.b[2] });
      }
    }
    for (const [sym, fa] of [...fundArmed.entries()]) {
      const minsSince = (ts - fa.settledTs) / 60_000;
      if (minsSince > 30) { fundArmed.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      if (r.b[2] > fa.payoutHigh) fa.payoutHigh = r.b[2];
      if (minsSince < 15) continue;
      const price = r.b[4];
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
      const r = getEval(sym);
      if (!r) continue;
      const minsToFunding = (r.nextFundingTimeMs - ts) / 60_000;
      if (minsToFunding >= 1 && minsToFunding <= 30 && r.fundingRate >= 0.0005 && r.spotCvdSlope <= -12 && r.b[4] < r.b[1]) {
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        if (notVetoed && r.distToLowAtr >= 1.0) {
          const price = r.b[4];
          const sl = Number((r.b[2] + r.atr * 1.2).toPrecision(6));
          const slDistPct = ((sl - price) / price) * 100;
          if (slDistPct >= 1.2 && slDistPct <= 6.0) {
            pushSig(sym, 'POS_FUND_PRE', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
            posPreCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
          }
        }
      }
    }

    for (const sym of top18) {
      const r = getEval(sym);
      if (!r) continue;
      const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
      if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) {
        wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b[2] });
      }
    }
    for (const [sym, w] of [...wl.entries()]) {
      if (ts - w.armedTs > 8 * 3_600_000) { wl.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      if (r.b[2] > w.peakPrice) { w.peakPrice = r.b[2]; w.peakTs = ts; }
      const minsSincePeak = (ts - w.peakTs) / 60_000;
      const pbPct = ((w.peakPrice - r.b[4]) / w.peakPrice) * 100;
      const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
      if (notVetoed && minsSincePeak >= 15 && pbPct >= 1.5 && pbPct <= 6.0 && r.spotCvdSlope <= -10 && (r.oiUsd === 0 || r.oiChangePct <= 1.0 || r.oiDivergenceBearish)) {
        const price = r.b[4];
        const sl = Number((w.peakPrice + r.atr * 0.6).toPrecision(6));
        const tp1 = r.vwap > 0 && r.vwap < price ? r.vwap : Number((price - r.atr * 1.8).toPrecision(6));
        const tp2 = Number((tp1 - r.atr * 1.8).toPrecision(6));
        if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) {
          pushSig(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r);
          wl.delete(sym);
        }
      }
    }

    for (const sym of top18) {
      const r = getEval(sym);
      if (!r) continue;
      const { ev, distToLowAtr } = r;
      const code = ev.state.code;
      if (!ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
      if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP' || code === 'STRONG_LONG') {
        if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
        if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;
        if (code === 'STRONG_LONG') {
          const z = ev.metrics?.zScore ?? 0;
          if (!(r.spotCvdSlope < 90 && z >= 1.0 && (r.oiUsd === 0 || r.oiChangePct >= 10) && r.fundingRate <= 0.0001)) continue;
        }
        pushSig(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
      }
    }
  }

  console.log(`90d signal extraction done in ${((Date.now() - t0) / 1000).toFixed(1)}s. Running 90-day head-to-head...`);

  function simulate90d(walletCfg, friction, opts = {}) {
    const open = new Map(), pending = [], closed = [], lossCooldown = new Map();
    let realizedUsd = 0, peakEquity = START_BALANCE, maxDd = 0, liqCount = 0, skippedByMl = 0;
    let activeModel = null;
    let lastRetrainTs = 0;
    const chunkEq = { m1Start: START_BALANCE, m1End: START_BALANCE, m2End: START_BALANCE, m3End: START_BALANCE };

    const usedMargin = () => { let m = 0; for (const t of open.values()) m += t.margin; return m; };

    for (let i = 0; i < timeline15.length; i++) {
      const ts = timeline15[i];

      // Rolling retraining strictly after minSamples closed trades are available
      if (opts.retrainFn && (ts - lastRetrainTs) >= opts.retrainEveryMs) {
        const res = opts.retrainFn(ts);
        if (res && res.trainCount >= (opts.minSamples || 250)) {
          activeModel = res.model;
          lastRetrainTs = ts;
        }
      }

      while (pending.length) {
        const p = pending.shift();
        if (open.has(p.sym)) continue;
        if ((lossCooldown.get(p.sym) || 0) > ts) continue;
        const ctx = symCtx.get(p.sym);
        const idx = ctx?.p15Idx.get(ts);
        if (idx === undefined) continue;
        const b = ctx.bars15[idx];
        const fillPrice = Number(applyAdverseFill(p.dir, b[1], friction.entrySlip, true).toPrecision(6));
        const isShort = p.dir === 'SHORT';
        if (isShort && !(p.sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
        if (!isShort && !(p.sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

        const curEq = START_BALANCE + realizedUsd;
        const lev = p.leverage ?? walletCfg.leverage;
        let margin;
        if (opts.riskPerTradePct) {
          // Risk-based sizing: cap single-trade stop loss at riskPerTradePct of equity
          const slDistFrac = Math.max(0.015, Math.abs(p.sl - fillPrice) / fillPrice);
          const riskUsd = curEq * (opts.riskPerTradePct / 100);
          const riskMargin = riskUsd / (slDistFrac * lev);
          const compCap = curEq * (p.compPct ?? 0.14);
          margin = Math.max(MIN_MARGIN, Math.min(p.maxMargin ?? 350, compCap, riskMargin));
        } else {
          const compPct = p.compPct ?? 0.10;
          margin = Math.max(MIN_MARGIN, Math.min(p.maxMargin ?? 250, curEq * compPct));
        }
        margin = Number(margin.toFixed(2));
        if (curEq - usedMargin() < margin) continue;

        open.set(p.sym, {
          sym: p.sym, state: p.state, dir: p.dir, openTs: ts, closeTs: null,
          entry: fillPrice, lastPrice: fillPrice, sl: p.sl, tp1: p.tp1, tp2: p.tp2,
          atr: p.atr || fillPrice * 0.015,
          liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
          tp1Done: false, lockActive: false, lock2Active: false,
          mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, bars: 0,
          margin, leverage: lev, notional: Number((margin * lev).toFixed(2)),
          f1: p.f1
        });
      }

      for (const [sym, tr] of [...open.entries()]) {
        const ctx = symCtx.get(sym);
        const idx = ctx?.p15Idx.get(ts);
        if (idx === undefined) continue;
        const b = ctx.bars15[idx];
        const isShort = tr.dir === 'SHORT';
        tr.bars++; tr.lastPrice = b[4];

        const favPrice = isShort ? b[3] : b[2];
        const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
        const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
        if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
        if (favDist > tr.mfeDist) tr.mfeDist = favDist;

        const fRate = fundingBy15.get(sym)?.get(ts);
        if (fRate !== undefined && fRate !== 0) {
          const remMult = tr.tp1Done ? (1 - walletCfg.tp1ScaleOutPct) : 1.0;
          tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * remMult;
        }

        const liqHit = !tr.tp1Done && (isShort ? b[2] >= tr.liqPrice : b[3] <= tr.liqPrice);
        const slHit = isShort ? b[2] >= tr.sl : b[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b[3] <= tr.tp1 : b[2] >= tr.tp1);
        const tp2Hit = isShort ? b[3] <= tr.tp2 : b[2] >= tr.tp2;
        let exitPrice = null, exitReason = null;

        if (liqHit) { exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; liqCount++; }
        else if (slHit) {
          const rawStop = isShort ? Math.max(tr.sl, b[1]) : Math.min(tr.sl, b[1]);
          exitPrice = Number(applyAdverseFill(tr.dir, rawStop, friction.stopSlip, false).toPrecision(6));
          if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) {
            exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; liqCount++;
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
          if (tr.bars >= MAX_HOLD_15M) {
            exitPrice = Number(applyAdverseFill(tr.dir, b[4], friction.entrySlip, false).toPrecision(6));
            exitReason = 'TIME_EXIT';
          }
        }

        if (exitPrice !== null) {
          let net, usd;
          if (exitReason === 'LIQUIDATED') {
            usd = Number((-tr.margin).toFixed(2)); net = Number((-100 / tr.leverage).toFixed(3));
          } else {
            const gross = tr.tp1Done
              ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * walletCfg.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - walletCfg.tp1ScaleOutPct)
              : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
            net = Number((gross + tr.fundingPnlPct - friction.feeRt).toFixed(3));
            usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
          }
          realizedUsd = Number((realizedUsd + usd).toFixed(2));
          if (usd < 0) lossCooldown.set(sym, ts + LOSS_COOLDOWN_MS);
          tr.closeTs = ts; tr.exitReason = exitReason; tr.netPct = net; tr.usd = usd;
          closed.push(tr); open.delete(sym);
        }
      }

      const sigs = signalsByTs.get(ts);
      if (sigs && sigs.length) {
        for (const sig of sigs) {
          if (!walletCfg.allowedStates.has(sig.state)) continue;
          if (open.has(sig.sym)) continue;
          if ((lossCooldown.get(sig.sym) || 0) > ts) continue;
          if (pending.some((x) => x.sym === sig.sym)) continue;

          let sl = sig.sl;
          if (sig.dir === 'LONG') {
            sl = Math.max(sl, sig.refPrice - sig.atr * 1.8);
            sl = Math.max(sl, sig.refPrice * (1 - walletCfg.catSlPct));
          } else {
            sl = Math.min(sl, sig.refPrice * (1 + walletCfg.catSlPct));
          }
          sl = Number(sl.toPrecision(6));
          const f1 = buildFeaturesV1({ ...sig, sl });

          let compPct = opts.baseCompPct ?? 0.10, maxMargin = opts.baseMaxMargin ?? 250;
          if (activeModel && opts.decideFn) {
            const dec = opts.decideFn(f1, activeModel);
            if (!dec.take) { skippedByMl++; continue; }
            if (dec.compPct) compPct = dec.compPct;
            if (dec.maxMargin) maxMargin = dec.maxMargin;
          }
          pending.push({ sym: sig.sym, state: sig.state, dir: sig.dir, sl, tp1: sig.tp1, tp2: sig.tp2, atr: sig.atr, f1, compPct, maxMargin });
        }
      }

      let uUsd = 0;
      for (const t of open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * walletCfg.tp1ScaleOutPct + calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - walletCfg.tp1ScaleOutPct)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
      }
      const eq = START_BALANCE + realizedUsd + uUsd;
      if (eq > peakEquity) peakEquity = eq;
      const dd = peakEquity > 0 ? ((peakEquity - eq) / peakEquity) * 100 : 0;
      if (dd > maxDd) maxDd = dd;

      if (ts <= m1End) chunkEq.m1End = START_BALANCE + realizedUsd;
      else if (ts <= m2End) chunkEq.m2End = START_BALANCE + realizedUsd;
      chunkEq.m3End = START_BALANCE + realizedUsd;
    }

    const wins = closed.filter((t) => t.usd > 0);
    const losses = closed.filter((t) => t.usd <= 0);
    const gw = wins.reduce((s, t) => s + t.usd, 0);
    const gl = Math.abs(losses.reduce((s, t) => s + t.usd, 0));
    const endEq = START_BALANCE + realizedUsd;
    const retPct = ((endEq - START_BALANCE) / START_BALANCE) * 100;

    // Month-by-month PnL deltas
    const m1Delta = chunkEq.m1End - START_BALANCE;
    const m2Delta = chunkEq.m2End - chunkEq.m1End;
    const m3Delta = chunkEq.m3End - chunkEq.m2End;

    return { closed, trades: closed.length, skippedByMl, winRate: closed.length ? (wins.length / closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, endEq, retPct, maxDd, retDd: maxDd > 0 ? retPct / maxDd : 0, liqCount, m1Delta, m2Delta, m3Delta };
  }

  const WALLETS = [
    {
      name: 'WALLET E (Live 5x Q1 Champion)', key: 'E', leverage: 5, tp1ScaleOutPct: 0.65, catSlPct: 0.165,
      allowedStates: new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE'])
    },
    {
      name: 'WALLET D (Live 3x v2 Champion)', key: 'D', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.20,
      allowedStates: new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE', 'WATCHLIST_SHORT'])
    }
  ];

  for (const wCfg of WALLETS) {
    console.log('\n' + '='.repeat(124));
    console.log(`90-DAY HEAD-TO-HEAD (Sep 27 -> Dec 26 | M1 & M2: No OI | M3: Full OI): ${wCfg.name}`);
    console.log('='.repeat(124));

    const basePool = simulate90d(wCfg, FRICTIONS.REAL, {}).closed;

    // Rolling 5-day causal retrain on last 45 days of closed trades (min 250 trades before ML activates!)
    const retrainFn = (cutoffTs) => {
      const windowStart = cutoffTs - 45 * 86400_000;
      const hist = basePool.filter((t) => t.closeTs <= cutoffTs && t.closeTs >= windowStart);
      if (hist.length < 250) return { model: null, trainCount: hist.length };
      const X = hist.map((t) => t.f1);
      const yBin = hist.map((t) => (t.usd > 0 ? 1 : 0));
      const yNet = hist.map((t) => t.netPct);
      const model = wCfg.key === 'E'
        ? fitBoostedStumpsEV(X, yNet, { nTrees: 25, lr: 0.10, minLeaf: 20, reg: 4.0 })
        : fitBoostedStumpsWeighted(X, yBin, yNet, { nTrees: 25, lr: 0.10, minLeaf: 20, reg: 4.0 });
      return { model, trainCount: hist.length };
    };

    const variants = wCfg.key === 'E' ? [
      { id: 'BASE Live (10%m 5x)', opts: {} },
      { id: 'BASE + RiskCap 4.5%', opts: { riskPerTradePct: 4.5, baseCompPct: 0.14, baseMaxMargin: 350 } },
      { id: 'ML EV>=0.5 (10%m)', opts: { retrainEveryMs: 5 * 86400_000, minSamples: 250, retrainFn, decideFn: (f, m) => ({ take: m.predict(f) >= 0.5, compPct: 0.10, maxMargin: 250 }) } },
      { id: 'ML EV>=0.5+RiskCap5%', opts: { riskPerTradePct: 5.0, retrainEveryMs: 5 * 86400_000, minSamples: 250, retrainFn, decideFn: (f, m) => ({ take: m.predict(f) >= 0.5, compPct: 0.16, maxMargin: 450 }) } },
      { id: 'ML EV>=0.2+RiskCap5%', opts: { riskPerTradePct: 5.0, retrainEveryMs: 5 * 86400_000, minSamples: 250, retrainFn, decideFn: (f, m) => ({ take: m.predict(f) >= 0.2, compPct: 0.16, maxMargin: 450 }) } }
    ] : [
      { id: 'BASE Live (10%m 3x)', opts: {} },
      { id: 'BASE + RiskCap 4.0%', opts: { riskPerTradePct: 4.0, baseCompPct: 0.13, baseMaxMargin: 350 } },
      { id: 'ML Wt>=0.45 (10%m)', opts: { retrainEveryMs: 5 * 86400_000, minSamples: 250, retrainFn, decideFn: (f, m) => ({ take: m.predict(f) >= 0.45, compPct: 0.10, maxMargin: 250 }) } },
      { id: 'ML Wt>=0.45+RiskCap4', opts: { riskPerTradePct: 4.0, retrainEveryMs: 5 * 86400_000, minSamples: 250, retrainFn, decideFn: (f, m) => ({ take: m.predict(f) >= 0.45, compPct: 0.13, maxMargin: 350 }) } },
      { id: 'ML Wt>=0.48+RiskCap4', opts: { riskPerTradePct: 4.0, retrainEveryMs: 5 * 86400_000, minSamples: 250, retrainFn, decideFn: (f, m) => ({ take: m.predict(f) >= 0.48, compPct: 0.13, maxMargin: 350 }) } }
    ];

    console.log(
      'Variant'.padEnd(22) +
      '| 90d REAL'.padEnd(11) +
      '| DD%'.padEnd(8) +
      '| Trd(Skp)'.padEnd(11) +
      '| WR%'.padEnd(7) +
      '| PF'.padEnd(6) +
      '| M1$ / M2$ / M3$'.padEnd(25) +
      '|| 90d STRESS'.padEnd(13) +
      '| S-DD%'.padEnd(8) +
      '| Liq'
    );
    console.log('-'.repeat(124));

    for (const v of variants) {
      const rR = simulate90d(wCfg, FRICTIONS.REAL, v.opts);
      const rS = simulate90d(wCfg, FRICTIONS.STRESS, v.opts);
      const mStr = `${rR.m1Delta >= 0 ? '+' : ''}${rR.m1Delta.toFixed(0)}/${rR.m2Delta >= 0 ? '+' : ''}${rR.m2Delta.toFixed(0)}/${rR.m3Delta >= 0 ? '+' : ''}${rR.m3Delta.toFixed(0)}`;
      console.log(
        v.id.padEnd(22) +
        `| ${(rR.retPct >= 0 ? '+' : '') + rR.retPct.toFixed(1)}%`.padEnd(11) +
        `| ${rR.maxDd.toFixed(1)}%`.padEnd(8) +
        `| ${rR.trades}(${rR.skippedByMl})`.padEnd(11) +
        `| ${rR.winRate.toFixed(1)}`.padEnd(7) +
        `| ${rR.pf.toFixed(2)}`.padEnd(6) +
        `| ${mStr}`.padEnd(25) +
        `|| ${(rS.retPct >= 0 ? '+' : '') + rS.retPct.toFixed(1)}%`.padEnd(13) +
        `| ${rS.maxDd.toFixed(1)}%`.padEnd(8) +
        `| ${rR.liqCount}/${rS.liqCount}`
      );
    }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
