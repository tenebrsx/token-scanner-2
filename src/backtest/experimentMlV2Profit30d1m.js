import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';

const META_PATH = '/tmp/token_scanner_30d_meta.json';
const ROSTER_PATH = '/tmp/token_scanner_30d_roster.json';
const KLINES_15M_DIR = '/tmp/token_scanner_30d_klines';
const ENRICH_DIR = '/tmp/token_scanner_30d_enriched';
const COIN_1M_DIR = '/tmp/token_scanner_30d_1m_coins';

const MAX_HOLD_1M = 480;
const START_BALANCE = 1000;
const LIQ_MMR = 0.005;
const MIN_MARGIN = 60;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;

const FRICTIONS = {
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const FEATURE_NAMES_V1 = [
  'zScore', 'absZScore', 'spotCvdSlope', 'perpCvdSlope', 'cvdDiff',
  'oiChangePct', 'fundingRatePct', 'change24hPct', 'btc1hPct', 'breadthGreenPct',
  'slDistPct', 'tp1DistPct', 'rrTp1', 'convictionScore', 'distToLowAtr',
  'isShort', 'st_FLIP_SHORT', 'st_STRONG_SHORT', 'st_CAP_FLIP',
  'st_FUND_UNWIND', 'st_POS_PRE', 'st_WL_SHORT', 'st_STRONG_LONG'
];

const FEATURE_NAMES_V2 = [
  ...FEATURE_NAMES_V1,
  'btc4hPct', 'btc24hPct', 'atrPct', 'hourSin', 'hourCos',
  'recentWr20', 'recentAvgNet20', 'openPosCount'
];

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
    if (fundingArr[i].time <= barTime) {
      prev = latest;
      latest = fundingArr[i];
    } else {
      nextTime = fundingArr[i].time;
      break;
    }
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

function clamp(v, lo, hi) {
  return !Number.isFinite(v) ? 0 : Math.max(lo, Math.min(hi, v));
}

function sigmoid(z) {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

function buildFeaturesV1(sig) {
  const slDistPct = Math.abs(sig.sl - sig.refPrice) / Math.max(1e-9, sig.refPrice) * 100;
  const tp1DistPct = Math.abs(sig.tp1 - sig.refPrice) / Math.max(1e-9, sig.refPrice) * 100;
  const rrTp1 = tp1DistPct / Math.max(0.2, slDistPct);
  return [
    clamp(sig.zScore, -8, 8),
    clamp(Math.abs(sig.zScore), 0, 8),
    clamp(sig.spotCvdSlope, -100, 100),
    clamp(sig.perpCvdSlope, -100, 100),
    clamp(sig.perpCvdSlope - sig.spotCvdSlope, -100, 100),
    clamp(sig.oiChangePct, -60, 100),
    clamp(sig.fundingRatePct, -2, 2),
    clamp(sig.change24hPct, -60, 150),
    clamp(sig.btc1hPct, -5, 5),
    clamp(sig.breadthGreenPct, 0, 100),
    clamp(slDistPct, 0, 25),
    clamp(tp1DistPct, 0, 25),
    clamp(rrTp1, 0, 5),
    clamp(sig.convictionScore, 0, 100),
    clamp(sig.distToLowAtr, 0, 20),
    sig.dir === 'SHORT' ? 1 : 0,
    sig.state === 'FLIP_SHORT' ? 1 : 0,
    sig.state === 'STRONG_SHORT' ? 1 : 0,
    sig.state === 'CAPITULATION_FLIP' ? 1 : 0,
    sig.state === 'FUNDING_UNWIND' ? 1 : 0,
    sig.state === 'POS_FUND_PRE' ? 1 : 0,
    sig.state === 'WATCHLIST_SHORT' ? 1 : 0,
    sig.state === 'STRONG_LONG' ? 1 : 0
  ];
}

function buildFeaturesV2(sig, ctxState) {
  const v1 = buildFeaturesV1(sig);
  const atrPct = (sig.atr / Math.max(1e-9, sig.refPrice)) * 100;
  const utcHour = new Date(sig.ts).getUTCHours();
  const angle = (2 * Math.PI * utcHour) / 24;
  return [
    ...v1,
    clamp(sig.btc4hPct, -12, 12),
    clamp(sig.btc24hPct, -25, 25),
    clamp(atrPct, 0, 15),
    Math.sin(angle),
    Math.cos(angle),
    clamp(ctxState.recentWr20, 0, 100),
    clamp(ctxState.recentAvgNet20, -10, 10),
    clamp(ctxState.openPosCount, 0, 15)
  ];
}

function fitBoostedStumpsEV(X, yNetPct, { nTrees = 25, lr = 0.10, minLeaf = 18, reg = 3.0 } = {}) {
  const n = X.length;
  const d = X[0].length;
  const y = new Float64Array(n);
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    y[i] = clamp(yNetPct[i], -12, 18);
    sumY += y[i];
  }
  const initF = sumY / Math.max(1, n);
  const F = new Float64Array(n).fill(initF);
  const trees = [];
  const featGain = new Float64Array(d);

  for (let t = 0; t < nTrees; t++) {
    const grad = new Float64Array(n);
    let totG = 0;
    for (let i = 0; i < n; i++) {
      grad[i] = y[i] - F[i];
      totG += grad[i];
    }
    const parentScore = (totG * totG) / (n + reg);
    let bestGain = 1e-6;
    let bestTree = null;

    for (let f = 0; f < d; f++) {
      const vals = [];
      for (let i = 0; i < n; i++) vals.push(X[i][f]);
      const uniq = [...new Set(vals)].sort((a, b) => a - b);
      if (uniq.length < 2) continue;
      const step = Math.max(1, Math.floor(uniq.length / 16));
      for (let k = 0; k < uniq.length - 1; k += step) {
        const thresh = (uniq[k] + uniq[k + 1]) / 2;
        let lG = 0, lCnt = 0;
        for (let i = 0; i < n; i++) {
          if (X[i][f] <= thresh) {
            lG += grad[i];
            lCnt++;
          }
        }
        const rCnt = n - lCnt;
        if (lCnt < minLeaf || rCnt < minLeaf) continue;
        const rG = totG - lG;
        const gain = (lG * lG) / (lCnt + reg) + (rG * rG) / (rCnt + reg) - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          bestTree = {
            f, thresh,
            leftVal: clamp(lG / (lCnt + reg), -6, 6),
            rightVal: clamp(rG / (rCnt + reg), -6, 6),
            gain
          };
        }
      }
    }
    if (!bestTree) break;
    trees.push(bestTree);
    featGain[bestTree.f] += bestTree.gain;
    for (let i = 0; i < n; i++) {
      F[i] += lr * (X[i][bestTree.f] <= bestTree.thresh ? bestTree.leftVal : bestTree.rightVal);
    }
  }

  return {
    predict(x) {
      let fVal = initF;
      for (const tr of trees) fVal += lr * (x[tr.f] <= tr.thresh ? tr.leftVal : tr.rightVal);
      return fVal;
    },
    featGain: Array.from(featGain)
  };
}

function fitBoostedStumpsWeighted(X, yBin, netPcts, { nTrees = 25, lr = 0.10, minLeaf = 18, reg = 3.0 } = {}) {
  const n = X.length;
  const d = X[0].length;
  const w = new Float64Array(n);
  let wPos = 0, wTot = 0;
  for (let i = 0; i < n; i++) {
    w[i] = clamp(Math.abs(netPcts[i]) / 2.0, 0.25, 5.0);
    wTot += w[i];
    if (yBin[i] === 1) wPos += w[i];
  }
  const baseP = Math.max(0.05, Math.min(0.95, wPos / Math.max(1e-6, wTot)));
  const initF = Math.log(baseP / (1 - baseP));
  const F = new Float64Array(n).fill(initF);
  const trees = [];
  const featGain = new Float64Array(d);

  for (let t = 0; t < nTrees; t++) {
    const grad = new Float64Array(n);
    const hess = new Float64Array(n);
    let totG = 0, totH = 0;
    for (let i = 0; i < n; i++) {
      const p = sigmoid(F[i]);
      grad[i] = w[i] * (yBin[i] - p);
      hess[i] = w[i] * Math.max(1e-4, p * (1 - p));
      totG += grad[i];
      totH += hess[i];
    }
    const parentScore = (totG * totG) / (totH + reg);
    let bestGain = 1e-6;
    let bestTree = null;

    for (let f = 0; f < d; f++) {
      const vals = [];
      for (let i = 0; i < n; i++) vals.push(X[i][f]);
      const uniq = [...new Set(vals)].sort((a, b) => a - b);
      if (uniq.length < 2) continue;
      const step = Math.max(1, Math.floor(uniq.length / 16));
      for (let k = 0; k < uniq.length - 1; k += step) {
        const thresh = (uniq[k] + uniq[k + 1]) / 2;
        let lG = 0, lH = 0, lCnt = 0;
        for (let i = 0; i < n; i++) {
          if (X[i][f] <= thresh) {
            lG += grad[i];
            lH += hess[i];
            lCnt++;
          }
        }
        const rCnt = n - lCnt;
        if (lCnt < minLeaf || rCnt < minLeaf) continue;
        const rG = totG - lG;
        const rH = totH - lH;
        const gain = (lG * lG) / (lH + reg) + (rG * rG) / (rH + reg) - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          bestTree = {
            f, thresh,
            leftVal: clamp(lG / (lH + reg), -1.5, 1.5),
            rightVal: clamp(rG / (rH + reg), -1.5, 1.5),
            gain
          };
        }
      }
    }
    if (!bestTree) break;
    trees.push(bestTree);
    featGain[bestTree.f] += bestTree.gain;
    for (let i = 0; i < n; i++) {
      F[i] += lr * (X[i][bestTree.f] <= bestTree.thresh ? bestTree.leftVal : bestTree.rightVal);
    }
  }

  return {
    predict(x) {
      let fVal = initF;
      for (const tr of trees) fVal += lr * (x[tr.f] <= tr.thresh ? tr.leftVal : tr.rightVal);
      return sigmoid(fVal);
    },
    featGain: Array.from(featGain)
  };
}

function formatTopFeatures(featGain, names, topN = 5) {
  const total = featGain.reduce((a, b) => a + b, 0) || 1;
  return names.map((name, idx) => ({ name, pct: (featGain[idx] / total) * 100 }))
    .filter((x) => x.pct > 0.5)
    .sort((a, b) => b.pct - a.pct)
    .slice(0, topN)
    .map((x) => `${x.name}:${x.pct.toFixed(0)}%`)
    .join(', ');
}

async function main() {
  const t0 = Date.now();
  const meta = JSON.parse(await fs.readFile(META_PATH, 'utf8'));
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const rotatingSymbols = roster.rotatingSymbols;
  const startTs = meta.timeline[0];
  const endTs = meta.timeline.at(-1) + 14 * 60_000;
  const timeline1m = [];
  for (let t = startTs; t <= endTs; t += 60_000) timeline1m.push(t);

  const btc1hByPrev15 = new Map();
  const btc4hByPrev15 = new Map();
  const btc24hByPrev15 = new Map();
  for (const t of meta.timeline) {
    const cur = meta.btcChangeByTime[t];
    const prev1 = meta.btcChangeByTime[t - 3_600_000];
    const prev4 = meta.btcChangeByTime[t - 4 * 3_600_000];
    if (Number.isFinite(cur)) {
      btc24hByPrev15.set(t, Number(cur.toFixed(2)));
      if (Number.isFinite(prev1)) btc1hByPrev15.set(t, Number((cur - prev1).toFixed(2)));
      if (Number.isFinite(prev4)) btc4hByPrev15.set(t, Number((cur - prev4).toFixed(2)));
    }
  }

  const symCtx = new Map();
  const fundingByTime = new Map();
  for (const sym of rotatingSymbols) {
    let raw1m, bars15, enr;
    try {
      raw1m = JSON.parse(await fs.readFile(path.join(COIN_1M_DIR, `${sym}.json`), 'utf8'));
      bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
      enr = JSON.parse(await fs.readFile(path.join(ENRICH_DIR, `${sym}.json`), 'utf8'));
    } catch { continue; }
    if (!raw1m.perp1m || raw1m.perp1m.length < 1000) continue;

    const p1Idx = new Map(), s1Idx = new Map(), p15Idx = new Map();
    for (let i = 0; i < raw1m.perp1m.length; i++) p1Idx.set(raw1m.perp1m[i][0], i);
    for (let i = 0; i < (raw1m.spot1m || []).length; i++) s1Idx.set(raw1m.spot1m[i][0], i);

    const volPref15 = new Float64Array(bars15.length + 1);
    const candles15Obj = new Array(bars15.length);
    for (let i = 0; i < bars15.length; i++) {
      const b = bars15[i];
      p15Idx.set(b[0], i);
      volPref15[i + 1] = volPref15[i] + b[6];
      candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
    }
    symCtx.set(sym, { enr, candles15Obj, perp1m: raw1m.perp1m, spot1m: raw1m.spot1m || [], p1Idx, s1Idx, p15Idx, volPref15 });

    const fMap = new Map();
    for (const f of enr.fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
    fundingByTime.set(sym, fMap);
  }

  console.log(`Loaded ${symCtx.size} coins in ${((Date.now() - t0) / 1000).toFixed(1)}s. Extracting signals...`);

  function evalAt1m(sym, ts) {
    const ctx = symCtx.get(sym);
    if (!ctx) return null;
    const { enr, candles15Obj, perp1m, spot1m, p1Idx, s1Idx, p15Idx, volPref15 } = ctx;
    const idx1 = p1Idx.get(ts);
    if (idx1 === undefined || idx1 < 15) return null;

    const b1 = perp1m[idx1];
    const price = b1[4];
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
      else {
        curBar.open = c[1];
        if (c[2] > curBar.high) curBar.high = c[2];
        if (c[3] < curBar.low) curBar.low = c[3];
        curBar.volume += c[5];
      }
    }
    const candles15 = curBar ? [...completed15, curBar] : completed15;
    if (candles15.length < 30) return null;

    const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
    let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
    const sIdx1 = s1Idx.get(ts);
    if (sIdx1 !== undefined && sIdx1 >= 15) spotCvdSlope = compute1mTakerCvd(spot1m, sIdx1);

    const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
    const oiUsd = enr.oi1h[prev1h] || 0;
    let oiChangePct = 0, oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = enr.oi1h[prev1h - 3_600_000] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let k = 1; k <= 3; k++) {
        const v = enr.oi1h[prev1h - k * 3_600_000] || 0;
        if (v > peakOi) peakOi = v;
      }
      oiDivergenceBearish =
        peakOi > 0 &&
        Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
        oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = enr.whale1h[prev1h] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(enr.fundingArr, ts);
    const retailLongRatioPct =
      enr.retail1h[prev1h] !== undefined
        ? enr.retail1h[prev1h]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const markPx = enr.markByTime[prev15Bucket] || price;
    const indexPx = enr.indexByTime[prev15Bucket] || price;
    const ev = evaluateToken({
      symbol: sym, exchange: 'BINANCE', price, change24hPct, quoteVolume24h,
      candles: candles15, fundingRate, fundingVelocity, nextFundingTimeMs,
      oiUsd, oiChangePct, oiDivergenceBearish,
      perpSpotBasisPct: indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0,
      topTraderLongShortRatio, retailLongRatioPct, spotCvdSlope, perpCvdSlope,
      orderBook: { bids: [], asks: [] }, spoofFlipDetected: false,
      liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
      hasOnChainData: false, cexNetInflowScore: 0, mmWalletDepositAlert: false,
      btcRelativeStrengthPct: Number((change24hPct - (meta.btcChangeByTime[prev15Bucket] ?? 0)).toFixed(2)),
      sectorLaggardAlert: false,
      pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
    });

    const slice48 = candles15.slice(-48);
    let low48 = Infinity;
    for (const c of slice48) if (c.low < low48) low48 = c.low;
    const atr = ev.metrics?.volRegime?.atr || price * 0.015;
    const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
    const vwap = ev.metrics?.vwap || 0;

    return { ev, b1, change24hPct, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope, perpCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr, vwap };
  }

  const signalsByTs = new Map();
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map(), wl = new Map();

  for (let i = 0; i < timeline1m.length; i++) {
    const ts = timeline1m[i];
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = roster.rosterByTime[prev15] || [];
    const btc1hPct = btc1hByPrev15.get(prev15) ?? 0;
    const btc4hPct = btc4hByPrev15.get(prev15) ?? 0;
    const btc24hPct = btc24hByPrev15.get(prev15) ?? 0;

    const evalCache = new Map();
    const getEval = (sym) => {
      if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts));
      return evalCache.get(sym);
    };

    let greenCnt = 0, validCnt = 0;
    for (const sym of top18) {
      const r = getEval(sym);
      if (!r) continue;
      validCnt++;
      if (r.change24hPct > 0) greenCnt++;
    }
    const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;

    const pushSig = (sym, state, dir, sl, tp1, tp2, r) => {
      if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
      const arr = signalsByTs.get(ts) || [];
      arr.push({
        ts, sym, state, dir, refPrice: r.b1[4], sl, tp1, tp2, atr: r.atr,
        zScore: r.ev.metrics?.zScore ?? 0,
        spotCvdSlope: r.spotCvdSlope, perpCvdSlope: r.perpCvdSlope,
        oiChangePct: r.oiChangePct, fundingRatePct: r.fundingRate * 100,
        change24hPct: r.change24hPct, btc1hPct, btc4hPct, btc24hPct, breadthGreenPct,
        convictionScore: r.ev.convictionScore ?? 50, distToLowAtr: r.distToLowAtr
      });
      signalsByTs.set(ts, arr);
    };

    for (const sym of top18) {
      const fRate = fundingByTime.get(sym)?.get(ts);
      if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
        const r = getEval(sym);
        if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2], rate: fRate });
      }
    }
    for (const [sym, fa] of [...fundArmed.entries()]) {
      const minsSince = (ts - fa.settledTs) / 60_000;
      if (minsSince > 25) { fundArmed.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      if (r.b1[2] > fa.payoutHigh) fa.payoutHigh = r.b1[2];
      if (minsSince < 2) continue;
      const price = r.b1[4];
      const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
      if (notVetoed && r.spotCvdSlope <= -10 && price < fa.payoutPrice * 0.996 && (r.vwap <= 0 || price > r.vwap * 0.98)) {
        const sl = Number((fa.payoutHigh + r.atr * 0.5).toPrecision(6));
        const slDistPct = ((sl - price) / price) * 100;
        if (slDistPct >= 1.2 && slDistPct <= 6.0) {
          pushSig(sym, 'FUNDING_UNWIND', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
          fundArmed.delete(sym);
          fundCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
        }
      }
    }

    for (const sym of top18) {
      if ((posPreCooldown.get(sym) || 0) > ts) continue;
      const r = getEval(sym);
      if (!r) continue;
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
      const r = getEval(sym);
      if (!r) continue;
      const code = r.ev.state.code;
      const z = r.ev.metrics?.zScore ?? 0;
      if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) {
        wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
      }
    }
    for (const [sym, w] of [...wl.entries()]) {
      if (ts - w.armedTs > 12 * 3_600_000) { wl.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      if (r.b1[2] > w.peakPrice) { w.peakPrice = r.b1[2]; w.peakTs = ts; }
      const minsSincePeak = (ts - w.peakTs) / 60_000;
      const pbPct = ((w.peakPrice - r.b1[4]) / w.peakPrice) * 100;
      const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
      if (notVetoed && minsSincePeak >= 15 && pbPct >= 1.5 && pbPct <= 6.0 && r.spotCvdSlope <= -10 && (r.oiChangePct <= 1.0 || r.oiDivergenceBearish)) {
        const price = r.b1[4];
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
          if (!(r.spotCvdSlope < 90 && z >= 1.0 && r.oiChangePct >= 10 && r.fundingRate <= 0.0001)) continue;
        }
        pushSig(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
      }
    }
  }

  console.log(`Signals extracted in ${((Date.now() - t0) / 1000).toFixed(1)}s. Running v2 Profit & Sizing tests...`);

  function simulatePortfolio(walletCfg, friction, winStartTs, winEndTs, mlDecisionFn = null) {
    const open = new Map();
    const pending = [];
    const closed = [];
    const lossCooldown = new Map();
    let realizedUsd = 0, peakEquity = START_BALANCE, maxDd = 0, liqCount = 0, skippedByMl = 0;

    const startIdx = Math.max(0, Math.floor((winStartTs - startTs) / 60_000));
    const endIdx = Math.min(timeline1m.length - 1, Math.floor((winEndTs - startTs) / 60_000));

    const usedMargin = () => { let m = 0; for (const t of open.values()) m += t.margin; return m; };
    const getRollingHealth = () => {
      const k = Math.min(20, closed.length);
      if (k === 0) return { recentWr20: 55, recentAvgNet20: 0.5, openPosCount: open.size };
      let wins = 0, sumNet = 0;
      for (let j = closed.length - k; j < closed.length; j++) {
        if (closed[j].usd > 0) wins++;
        sumNet += closed[j].netPct;
      }
      return { recentWr20: (wins / k) * 100, recentAvgNet20: sumNet / k, openPosCount: open.size };
    };

    for (let i = startIdx; i <= endIdx; i++) {
      const ts = timeline1m[i];

      while (pending.length) {
        const p = pending.shift();
        if (open.has(p.sym)) continue;
        if ((lossCooldown.get(p.sym) || 0) > ts) continue;
        const ctx = symCtx.get(p.sym);
        const idx1 = ctx?.p1Idx.get(ts);
        if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const fillPrice = Number(applyAdverseFill(p.dir, b1[1], friction.entrySlip, true).toPrecision(6));
        const isShort = p.dir === 'SHORT';
        if (isShort && !(p.sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
        if (!isShort && !(p.sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

        const curEq = START_BALANCE + realizedUsd;
        const compPct = p.compPct ?? 0.10;
        const maxM = p.maxMargin ?? 250;
        const margin = Math.max(MIN_MARGIN, Math.min(maxM, Number((curEq * compPct).toFixed(2))));
        const lev = p.leverage ?? walletCfg.leverage;
        if (curEq - usedMargin() < margin) continue;

        open.set(p.sym, {
          sym: p.sym, state: p.state, dir: p.dir, openTs: ts, closeTs: null,
          entry: fillPrice, lastPrice: fillPrice, initSl: p.sl, sl: p.sl, tp1: p.tp1, tp2: p.tp2,
          atr: p.atr || fillPrice * 0.015,
          liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
          tp1Done: false, lockActive: false, lock2Active: false,
          mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
          margin, leverage: lev, notional: Number((margin * lev).toFixed(2)),
          f1: p.f1, f2: p.f2
        });
      }

      for (const [sym, tr] of [...open.entries()]) {
        const ctx = symCtx.get(sym);
        const idx1 = ctx?.p1Idx.get(ts);
        if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const isShort = tr.dir === 'SHORT';
        tr.mins++;
        tr.lastPrice = b1[4];

        const favPrice = isShort ? b1[3] : b1[2];
        const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
        const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
        if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
        if (favDist > tr.mfeDist) tr.mfeDist = favDist;

        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate !== undefined && fRate !== 0) {
          const remMult = tr.tp1Done ? (1 - walletCfg.tp1ScaleOutPct) : 1.0;
          tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * remMult;
        }

        const liqHit = !tr.tp1Done && (isShort ? b1[2] >= tr.liqPrice : b1[3] <= tr.liqPrice);
        const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
        const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
        let exitPrice = null, exitReason = null;

        if (liqHit) {
          exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; liqCount++;
        } else if (slHit) {
          const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
          exitPrice = Number(applyAdverseFill(tr.dir, rawStop, friction.stopSlip, false).toPrecision(6));
          if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) {
            exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; liqCount++;
          } else {
            exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
          }
        } else if (tp2Hit) {
          exitPrice = tr.tp2; exitReason = 'TP2_HIT';
        } else {
          if (tp1Hit) { tr.tp1Done = true; tr.sl = tr.entry; }
          if (tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
            const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
            if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) {
              tr.sl = Number(lockSl.toPrecision(6)); tr.lockActive = true;
            }
          }
          if (tr.tp1Done && !tr.lock2Active) {
            const tp2Dist = Math.abs(tr.tp2 - tr.entry);
            if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
              const lock2Sl = isShort ? (tr.entry - tp2Dist * 0.50) : (tr.entry + tp2Dist * 0.50);
              if ((isShort && lock2Sl < tr.sl) || (!isShort && lock2Sl > tr.sl)) {
                tr.sl = Number(lock2Sl.toPrecision(6)); tr.lock2Active = true;
              }
            }
          }
          if (tr.mins >= MAX_HOLD_1M) {
            exitPrice = Number(applyAdverseFill(tr.dir, b1[4], friction.entrySlip, false).toPrecision(6));
            exitReason = 'TIME_EXIT';
          }
        }

        if (exitPrice !== null) {
          let net, usd;
          if (exitReason === 'LIQUIDATED') {
            usd = Number((-tr.margin).toFixed(2));
            net = Number((-100 / tr.leverage).toFixed(3));
          } else {
            const gross = tr.tp1Done
              ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * walletCfg.tp1ScaleOutPct +
                calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - walletCfg.tp1ScaleOutPct)
              : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
            net = Number((gross + tr.fundingPnlPct - friction.feeRt).toFixed(3));
            usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
          }
          realizedUsd = Number((realizedUsd + usd).toFixed(2));
          if (usd < 0) lossCooldown.set(sym, ts + LOSS_COOLDOWN_MS);
          tr.closeTs = ts; tr.exitReason = exitReason; tr.netPct = net; tr.usd = usd;
          closed.push(tr);
          open.delete(sym);
        }
      }

      const sigs = signalsByTs.get(ts);
      if (sigs && sigs.length) {
        const health = getRollingHealth();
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
          const sigWithSl = { ...sig, sl };
          const f1 = buildFeaturesV1(sigWithSl);
          const f2 = buildFeaturesV2(sigWithSl, health);

          let leverage = walletCfg.leverage;
          let compPct = 0.10;
          let maxMargin = 250;
          if (mlDecisionFn) {
            const dec = mlDecisionFn(f1, f2, sigWithSl);
            if (!dec.take) { skippedByMl++; continue; }
            if (dec.leverage) leverage = dec.leverage;
            if (dec.compPct) compPct = dec.compPct;
            if (dec.maxMargin) maxMargin = dec.maxMargin;
          }

          pending.push({
            sym: sig.sym, state: sig.state, dir: sig.dir,
            sl, tp1: sig.tp1, tp2: sig.tp2, atr: sig.atr,
            f1, f2, leverage, compPct, maxMargin
          });
        }
      }

      let uUsd = 0;
      for (const t of open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * walletCfg.tp1ScaleOutPct +
            calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - walletCfg.tp1ScaleOutPct)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += Math.max(-t.margin, ((raw + t.fundingPnlPct) / 100) * t.notional);
      }
      const eq = START_BALANCE + realizedUsd + uUsd;
      if (eq > peakEquity) peakEquity = eq;
      const dd = peakEquity > 0 ? ((peakEquity - eq) / peakEquity) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
    }

    const wins = closed.filter((t) => t.usd > 0);
    const losses = closed.filter((t) => t.usd <= 0);
    const gw = wins.reduce((s, t) => s + t.usd, 0);
    const gl = Math.abs(losses.reduce((s, t) => s + t.usd, 0));
    const endEq = START_BALANCE + realizedUsd;
    const retPct = ((endEq - START_BALANCE) / START_BALANCE) * 100;
    const retDd = maxDd > 0 ? retPct / maxDd : 0;

    return { closed, trades: closed.length, skippedByMl, winRate: closed.length ? (wins.length / closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, endEq, retPct, maxDd, retDd, liqCount };
  }

  const WALLETS = [
    {
      name: 'WALLET D (3x v2)',
      key: 'D',
      leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.20,
      allowedStates: new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE', 'WATCHLIST_SHORT'])
    },
    {
      name: 'WALLET E (5x Q1)',
      key: 'E',
      leverage: 5, tp1ScaleOutPct: 0.65, catSlPct: 0.165,
      allowedStates: new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE'])
    }
  ];

  const SPLITS = [
    { label: 'SPLIT A (Train D1-18 -> Unseen D19-30)', splitTs: startTs + 18 * 86400_000 },
    { label: 'SPLIT B (Train D1-15 -> Unseen D16-30)', splitTs: startTs + 15 * 86400_000 }
  ];

  for (const wCfg of WALLETS) {
    for (const sp of SPLITS) {
      console.log('\n' + '='.repeat(116));
      console.log(`ML v2 PROFIT-MAX TEST: ${wCfg.name} | ${sp.label}`);
      console.log('='.repeat(116));

      const trainRun = simulatePortfolio(wCfg, FRICTIONS.REAL, startTs, sp.splitTs, null);
      const X1 = trainRun.closed.map((t) => t.f1);
      const X2 = trainRun.closed.map((t) => t.f2);
      const yBin = trainRun.closed.map((t) => (t.usd > 0 ? 1 : 0));
      const yNet = trainRun.closed.map((t) => t.netPct);

      const evV1 = fitBoostedStumpsEV(X1, yNet, { nTrees: 25, lr: 0.10, minLeaf: 18, reg: 3.0 });
      const wtV1 = fitBoostedStumpsWeighted(X1, yBin, yNet, { nTrees: 25, lr: 0.10, minLeaf: 18, reg: 3.0 });
      const evV2 = fitBoostedStumpsEV(X2, yNet, { nTrees: 25, lr: 0.10, minLeaf: 18, reg: 3.0 });
      const wtV2 = fitBoostedStumpsWeighted(X2, yBin, yNet, { nTrees: 25, lr: 0.10, minLeaf: 18, reg: 3.0 });

      console.log(`v2 EV top features   : ${formatTopFeatures(evV2.featGain, FEATURE_NAMES_V2, 6)}`);
      console.log(`v2 WtWin top features: ${formatTopFeatures(wtV2.featGain, FEATURE_NAMES_V2, 6)}`);

      const variants = wCfg.key === 'D' ? [
        { id: 'BASE (10%m 3x)', fn: null },
        { id: 'v1 WtWin>=0.45 10%', fn: (f1) => ({ take: wtV1.predict(f1) >= 0.45 }) },
        { id: 'v2 WtWin>=0.45 10%', fn: (_, f2) => ({ take: wtV2.predict(f2) >= 0.45 }) },
        { id: 'v1 WtWin>=0.45 13%', fn: (f1) => ({ take: wtV1.predict(f1) >= 0.45, compPct: 0.13, maxMargin: 350 }) },
        { id: 'v2 WtWin>=0.45 13%', fn: (_, f2) => ({ take: wtV2.predict(f2) >= 0.45, compPct: 0.13, maxMargin: 350 }) },
        {
          id: 'v1 WtWin Tiered',
          fn: (f1) => {
            const p = wtV1.predict(f1);
            if (p < 0.45) return { take: false };
            return p >= 0.52 ? { take: true, compPct: 0.14, maxMargin: 375, leverage: 4 } : { take: true, compPct: 0.10, maxMargin: 250, leverage: 3 };
          }
        },
        {
          id: 'v2 WtWin+EV Blend',
          fn: (_, f2) => {
            const p = wtV2.predict(f2);
            const ev = evV2.predict(f2);
            if (p < 0.44 || ev < -0.3) return { take: false };
            return (p >= 0.50 && ev >= 0.4)
              ? { take: true, compPct: 0.14, maxMargin: 375, leverage: 4 }
              : { take: true, compPct: 0.10, maxMargin: 250, leverage: 3 };
          }
        }
      ] : [
        { id: 'BASE (10%m 5x)', fn: null },
        { id: 'v1 EV>=0.5 10%m', fn: (f1) => ({ take: evV1.predict(f1) >= 0.5 }) },
        { id: 'v2 EV>=0.5 10%m', fn: (_, f2) => ({ take: evV2.predict(f2) >= 0.5 }) },
        { id: 'v1 EV>=0.5 14%m', fn: (f1) => ({ take: evV1.predict(f1) >= 0.5, compPct: 0.14, maxMargin: 400 }) },
        { id: 'v1 EV>=0.5 16%m', fn: (f1) => ({ take: evV1.predict(f1) >= 0.5, compPct: 0.16, maxMargin: 450 }) },
        { id: 'v2 EV>=0.5 14%m', fn: (_, f2) => ({ take: evV2.predict(f2) >= 0.5, compPct: 0.14, maxMargin: 400 }) },
        { id: 'v2 EV>=0.5 16%m', fn: (_, f2) => ({ take: evV2.predict(f2) >= 0.5, compPct: 0.16, maxMargin: 450 }) },
        {
          id: 'v1 EV Tiered',
          fn: (f1) => {
            const ev = evV1.predict(f1);
            if (ev < 0.0) return { take: false };
            return ev >= 0.6
              ? { take: true, compPct: 0.15, maxMargin: 425, leverage: 5 }
              : { take: true, compPct: 0.08, maxMargin: 200, leverage: 4 };
          }
        },
        {
          id: 'v2 EV Tiered',
          fn: (_, f2) => {
            const ev = evV2.predict(f2);
            if (ev < 0.0) return { take: false };
            return ev >= 0.6
              ? { take: true, compPct: 0.15, maxMargin: 425, leverage: 5 }
              : { take: true, compPct: 0.08, maxMargin: 200, leverage: 4 };
          }
        }
      ];

      console.log(
        'Variant'.padEnd(20) +
        '| REAL Ret'.padEnd(11) +
        '| REAL DD'.padEnd(10) +
        '| R/DD'.padEnd(8) +
        '| Trd(Skp)'.padEnd(11) +
        '| WR%'.padEnd(7) +
        '| PF'.padEnd(6) +
        '| Liq'.padEnd(5) +
        '|| STRESS Ret'.padEnd(13) +
        '| STR DD'.padEnd(9) +
        '| S-R/DD'.padEnd(8) +
        '| S-Liq'
      );
      console.log('-'.repeat(116));

      for (const v of variants) {
        const rReal = simulatePortfolio(wCfg, FRICTIONS.REAL, sp.splitTs, endTs, v.fn);
        const rStr = simulatePortfolio(wCfg, FRICTIONS.STRESS, sp.splitTs, endTs, v.fn);
        console.log(
          v.id.padEnd(20) +
          `| ${(rReal.retPct >= 0 ? '+' : '') + rReal.retPct.toFixed(1)}%`.padEnd(11) +
          `| ${rReal.maxDd.toFixed(1)}%`.padEnd(10) +
          `| ${rReal.retDd.toFixed(2)}x`.padEnd(8) +
          `| ${rReal.trades}(${rReal.skippedByMl})`.padEnd(11) +
          `| ${rReal.winRate.toFixed(1)}`.padEnd(7) +
          `| ${rReal.pf.toFixed(2)}`.padEnd(6) +
          `| ${rReal.liqCount}`.padEnd(5) +
          `|| ${(rStr.retPct >= 0 ? '+' : '') + rStr.retPct.toFixed(1)}%`.padEnd(13) +
          `| ${rStr.maxDd.toFixed(1)}%`.padEnd(9) +
          `| ${rStr.retDd.toFixed(2)}x`.padEnd(8) +
          `| ${rStr.liqCount}`
        );
      }
    }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
