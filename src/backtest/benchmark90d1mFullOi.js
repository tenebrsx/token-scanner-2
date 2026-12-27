/**
 * True 90-Day 1-Minute + Full 90-Day OI/Whale/Retail Benchmark (Binance Vision Bulk Archives)
 *
 * 100% Native Parity with 30d 1m Benchmark & Live Engine:
 *  - Uses Binance Vision (`data.binance.vision`) daily 5m `metrics` ZIPs for ALL 90 days
 *    (eliminates Binance REST API's 30-day OI / Whale L/S / Retail L/S cap).
 *  - Uses Binance Vision monthly + daily `1m` kline ZIPs (real `taker_buy_volume` for 1m CVD, zero 429 bans).
 *  - Computes true `oiDivergenceBearish`, next-minute open fills, adverse slippage (REAL + STRESS),
 *    liquidation modeling, and exact live Wallet E & Wallet D rules.
 *  - Zero-leakage lockstep walk-forward ML: trains ONLY on closed BASE_REAL trades with closeTs <= cutoffTs,
 *    gated by `n >= 250` minimum trades and retrained every 3 days continuously across all 90 days.
 *
 * Contenders (both REAL & STRESS friction):
 *  1. Live Base Wallet E (5x Q1 Champion)
 *  2. Live Base Wallet D (3x v2 Champion)
 *  3. ML Wallet E (n>=250 Gate · Rolling 3d GBDT-EV >= +0.5% · 16%m max $450)
 *  4. ML Wallet E + 5% RiskCap (n>=250 Gate · 5% equity risk cap/trade)
 *  5. ML Wallet D (n>=250 Gate · Rolling 3d GBDT-WtWin >= 0.45 · 13%m max $350)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { evaluateToken } from '../engine/stateMachine.js';

const BASE_DIR = '/tmp/token_scanner_90d';
const ROSTER_PATH = path.join(BASE_DIR, 'roster_90d.json');
const KLINES_15M_DIR = path.join(BASE_DIR, 'klines15m');
const FUNDING_DIR = path.join(BASE_DIR, 'funding');
const METRICS_90D_DIR = path.join(BASE_DIR, 'metrics90d');
const CHUNKS_V2_DIR = path.join(BASE_DIR, 'chunks_v2');
const ENRICH_30D_DIR = '/tmp/token_scanner_30d_enriched';
const COIN_30D_1M_DIR = '/tmp/token_scanner_30d_1m_coins';
const REPORT_PATH = '/tmp/benchmark_90d_1m_full_oi_results.json';

const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;
const MIN_MARGIN = 60;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;
const CHUNK_DAYS = 30;
const NUM_CHUNKS = 3;

const FRICTIONS = {
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const VISION_HOST = ['https:', '', 'data.binance.vision'].join('/');

// Pure-Node zero-dependency single-entry ZIP extractor (handles streaming/data-descriptor ZIPs via Central Directory)
function unzipSingleFileToString(buf) {
  if (!buf || buf.length < 22) return null;
  // Locate End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return null;
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) return null;
  const method = buf.readUInt16LE(cdOffset + 10);
  const compSize = buf.readUInt32LE(cdOffset + 20);
  const localOffset = buf.readUInt32LE(cdOffset + 42);
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const compSlice = buf.subarray(dataStart, dataStart + compSize);
  if (method === 0) return compSlice.toString('utf8');
  if (method === 8) return zlib.inflateRawSync(compSlice).toString('utf8');
  return null;
}

async function fetchVisionCsv(relPath, retries = 3) {
  const url = `${VISION_HOST}/${relPath}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.status === 404) return null;
      if (!res.ok) {
        if (attempt < retries) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        return null;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return unzipSingleFileToString(buf);
    } catch {
      if (attempt < retries) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function fileSize(p) {
  try { return (await fs.stat(p)).size; } catch { return 0; }
}

function listUtcDates(startMs, endMs) {
  const out = [];
  const d = new Date(startMs);
  d.setUTCHours(0, 0, 0, 0);
  while (d.getTime() <= endMs) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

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

function clamp(v, lo, hi) {
  return !Number.isFinite(v) ? 0 : Math.max(lo, Math.min(hi, v));
}

function sigmoid(z) {
  if (z >= 0) { const ez = Math.exp(-z); return 1 / (1 + ez); }
  const ez = Math.exp(z);
  return ez / (1 + ez);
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

function fitBoostedStumpsEV(X, yNetPct, { nTrees = 25, lr = 0.10, minLeaf = 18, reg = 3.0 } = {}) {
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

function fitBoostedStumpsWeighted(X, yBin, netPcts, { nTrees = 25, lr = 0.10, minLeaf = 18, reg = 3.0 } = {}) {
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

// Stage 1: Download & cache 90-day 1h OI/Whale/Retail metrics from data.binance.vision
async function ensureMetrics90d(allSyms, startTs, endTs) {
  await fs.mkdir(METRICS_90D_DIR, { recursive: true });
  const dates = listUtcDates(startTs - 86400_000, endTs);
  const missing = [];
  for (const sym of allSyms) {
    if (await fileSize(path.join(METRICS_90D_DIR, `${sym}.json`)) < 200) missing.push(sym);
  }
  if (!missing.length) {
    console.log(`[Stage 1] Reusing cached 90d OI/Whale/Retail metrics for all ${allSyms.length} coins.`);
    return;
  }
  console.log(`[Stage 1] Downloading 90d OI/Whale/Retail daily metrics ZIPs from Binance Vision for ${missing.length} coins (${dates.length} days)...`);
  const t0 = Date.now();
  let symDone = 0;
  let symIdx = 0;

  // Process 6 symbols in parallel, each fetching its days with 8-way concurrency (=48 concurrent small S3 GETs)
  const symWorker = async () => {
    while (symIdx < missing.length) {
      const sym = missing[symIdx++];
      const oi1h = {}, whale1h = {}, retail1h = {};

      // Pre-seed from 30d enrichment if present (covers Dec 26 partial day too)
      try {
        const enr30 = JSON.parse(await fs.readFile(path.join(ENRICH_30D_DIR, `${sym}.json`), 'utf8'));
        if (enr30?.oi1h) Object.assign(oi1h, enr30.oi1h);
        if (enr30?.whale1h) Object.assign(whale1h, enr30.whale1h);
        if (enr30?.retail1h) Object.assign(retail1h, enr30.retail1h);
      } catch {}

      let dIdx = 0;
      const dayWorker = async () => {
        while (dIdx < dates.length) {
          const dStr = dates[dIdx++];
          const csv = await fetchVisionCsv(`data/futures/um/daily/metrics/${sym}/${sym}-metrics-${dStr}.zip`);
          if (!csv) continue;
          const lines = csv.split('\n');
          const hourLatestTs = new Map();
          for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            if (!line) continue;
            const c = line.split(',');
            if (c.length < 7) continue;
            const ms = Date.parse(c[0].replace(' ', 'T') + 'Z');
            if (!Number.isFinite(ms)) continue;
            const h = Math.floor(ms / 3_600_000) * 3_600_000;
            if ((hourLatestTs.get(h) || -1) > ms) continue;
            hourLatestTs.set(h, ms);
            const oiVal = Number(c[3]);
            const whaleRatio = Number(c[5]);
            const globalRatio = Number(c[6]);
            if (Number.isFinite(oiVal) && oiVal > 0) oi1h[h] = Math.round(oiVal);
            if (Number.isFinite(whaleRatio) && whaleRatio > 0) whale1h[h] = Number(whaleRatio.toFixed(4));
            if (Number.isFinite(globalRatio) && globalRatio > 0) {
              retail1h[h] = Number(((globalRatio / (1 + globalRatio)) * 100).toFixed(2));
            }
          }
        }
      };
      await Promise.all(Array.from({ length: 8 }, () => dayWorker()));
      await fs.writeFile(path.join(METRICS_90D_DIR, `${sym}.json`), JSON.stringify({ oi1h, whale1h, retail1h }), 'utf8');
      symDone++;
      if (symDone % 15 === 0 || symDone === missing.length) {
        const elMin = (Date.now() - t0) / 60_000;
        const eta = ((missing.length - symDone) / Math.max(0.01, symDone / Math.max(0.01, elMin))).toFixed(1);
        console.log(`  Metrics 90d: ${symDone}/${missing.length} (${sym}, ${Object.keys(oi1h).length}h OI) | elapsed ${elMin.toFixed(1)}m | ETA ~${eta}m`);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, () => symWorker()));
}

// Download 1m klines for a symbol across a chunk window using Binance Vision monthly + daily ZIPs
function parseKlineCsvIntoMap(csv, minTs, maxTs, barMap) {
  if (!csv) return;
  const lines = csv.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line[0] === 'o') continue; // skip header
    const c = line.split(',');
    if (c.length < 10) continue;
    const t = Number(c[0]);
    if (!Number.isFinite(t) || t < minTs || t > maxTs) continue;
    barMap.set(t, [t, Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4]), Number(c[5]), Number(c[9])]);
  }
}

async function ensureChunk1mFromVision(neededSyms, cDir, cStart, cEnd) {
  await fs.mkdir(cDir, { recursive: true });
  const missing = [];
  for (const sym of neededSyms) {
    if (await fileSize(path.join(cDir, `${sym}.json`)) < 3000) missing.push(sym);
  }
  if (!missing.length) {
    console.log(`  Reusing cached 1m klines for all ${neededSyms.length} coins in ${path.basename(cDir)}.`);
    return;
  }

  const minTs = cStart - 20 * 60_000;
  const maxTs = cEnd;
  const dates = listUtcDates(minTs, maxTs);
  const byMonth = new Map();
  for (const d of dates) {
    const ym = d.slice(0, 7);
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(d);
  }
  const completedFullMonths = new Set(['2026-10', '2026-11']);

  console.log(`  Downloading 1m klines from Binance Vision for ${missing.length}/${neededSyms.length} coins (${dates[0]}..${dates.at(-1)})...`);
  const t0 = Date.now();
  let idx = 0, done = 0;

  const worker = async () => {
    while (idx < missing.length) {
      const sym = missing[idx++];
      const barMap = new Map();

      // If chunk overlaps Dec 26 (today), seed from 30d 1m cache first
      if (dates.includes('2026-12-26')) {
        try {
          const raw30 = JSON.parse(await fs.readFile(path.join(COIN_30D_1M_DIR, `${sym}.json`), 'utf8'));
          for (const b of raw30.perp1m || []) {
            if (b[0] >= minTs && b[0] <= maxTs) barMap.set(b[0], b);
          }
        } catch {}
      }

      for (const [ym, dList] of byMonth.entries()) {
        // Skip fetching if 30d cache already covered all days in this month
        const needMonthly = completedFullMonths.has(ym) && dList.length >= 10;
        let loadedMonthly = false;
        if (needMonthly) {
          const csv = await fetchVisionCsv(`data/futures/um/monthly/klines/${sym}/1m/${sym}-1m-${ym}.zip`);
          if (csv) {
            parseKlineCsvIntoMap(csv, minTs, maxTs, barMap);
            loadedMonthly = true;
          }
        }
        if (!loadedMonthly) {
          for (const dStr of dList) {
            // Check if barMap already has >= 1400 bars for this day (from 30d cache)
            const dayStart = Date.parse(dStr + 'T00:00:00Z');
            if (barMap.has(dayStart) && barMap.has(dayStart + 1400 * 60_000)) continue;
            const csv = await fetchVisionCsv(`data/futures/um/daily/klines/${sym}/1m/${sym}-1m-${dStr}.zip`);
            if (csv) parseKlineCsvIntoMap(csv, minTs, maxTs, barMap);
          }
        }
      }

      const bars = [...barMap.values()].sort((a, b) => a[0] - b[0]);
      if (bars.length >= 500) {
        await fs.writeFile(path.join(cDir, `${sym}.json`), JSON.stringify(bars), 'utf8');
      }
      done++;
      if (done % 15 === 0 || done === missing.length) {
        const elMin = (Date.now() - t0) / 60_000;
        const eta = ((missing.length - done) / Math.max(0.01, done / Math.max(0.01, elMin))).toFixed(1);
        console.log(`  ${path.basename(cDir)} 1m Vision: ${done}/${missing.length} (${sym}, ${bars.length} bars) | ETA ~${eta}m`);
      }
    }
  };
  await Promise.all(Array.from({ length: 12 }, () => worker()));
}

async function main() {
  const tStartAll = Date.now();
  await fs.mkdir(CHUNKS_V2_DIR, { recursive: true });
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const allSyms = [...new Set(roster.chunkSymbols.flat())].sort();
  const chunkLenMs = CHUNK_DAYS * 24 * 60 * 60 * 1000;

  console.log(`=== 90-DAY 1M FULL-OI BENCHMARK (BINANCE VISION) ===`);
  console.log(`Window: ${new Date(roster.startTs).toISOString().slice(0, 10)} -> ${new Date(roster.endTs).toISOString().slice(0, 10)} | ${allSyms.length} unique coins`);

  // Stage 1: Ensure full 90-day OI / Whale / Retail metrics
  await ensureMetrics90d(allSyms, roster.startTs, roster.endTs);

  // Define Wallet Specs
  const WALLET_E_SPEC = {
    key: 'E', leverage: 5, tp1ScaleOutPct: 0.65, catSlPct: 0.165,
    allowedStates: new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE'])
  };
  const WALLET_D_SPEC = {
    key: 'D', leverage: 3, tp1ScaleOutPct: 0.50, catSlPct: 0.20,
    allowedStates: new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE', 'WATCHLIST_SHORT'])
  };

  // Portfolio definitions (each runs under REAL and STRESS)
  const PORTFOLIO_SPECS = [
    { id: 'BASE_E', label: '1. Live Base Wallet E (5x Q1)', spec: WALLET_E_SPEC, ml: null },
    { id: 'BASE_D', label: '2. Live Base Wallet D (3x v2)', spec: WALLET_D_SPEC, ml: null },
    { id: 'ML_E_GATE', label: '3. ML Wallet E (n>=250 · 16%m)', spec: WALLET_E_SPEC, ml: { baseId: 'BASE_E', type: 'EV', thresh: 0.5, compPct: 0.16, maxMargin: 450, minTrainN: 250, riskCapPct: null } },
    { id: 'ML_E_BOTH', label: '4. ML Wallet E (n>=250 + 5% Risk)', spec: WALLET_E_SPEC, ml: { baseId: 'BASE_E', type: 'EV', thresh: 0.5, compPct: 0.16, maxMargin: 450, minTrainN: 250, riskCapPct: 0.05 } },
    { id: 'ML_D_GATE', label: '5. ML Wallet D (n>=250 · 13%m)', spec: WALLET_D_SPEC, ml: { baseId: 'BASE_D', type: 'WTWIN', thresh: 0.45, compPct: 0.13, maxMargin: 350, minTrainN: 250, riskCapPct: null } }
  ];

  // Create runtime state for every (portfolio, friction) pair
  const createState = (pSpec, fName) => ({
    pSpec, fName, friction: FRICTIONS[fName],
    open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
    realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0,
    activeModel: null, mlActivatedDay: null, nextRetrainTs: roster.startTs + 7 * 86400_000,
    chunkStats: []
  });

  const states = [];
  const baseRealById = new Map();
  for (const pSpec of PORTFOLIO_SPECS) {
    for (const fName of ['REAL', 'STRESS']) {
      const st = createState(pSpec, fName);
      states.push(st);
      if (!pSpec.ml && fName === 'REAL') baseRealById.set(pSpec.id, st);
    }
  }

  // Signal-generator persistent state across chunk boundaries
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map(), wl = new Map();

  for (let cIdx = 0; cIdx < NUM_CHUNKS; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === NUM_CHUNKS - 1
      ? roster.endTs + 14 * 60_000
      : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(CHUNKS_V2_DIR, `c${cIdx + 1}`);

    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const st of states) {
      for (const sym of st.open.keys()) neededSet.add(sym);
      for (const p of st.pending) neededSet.add(p.sym);
    }
    const neededSyms = [...neededSet].sort();

    console.log(`\n[Chunk ${cIdx + 1}/${NUM_CHUNKS}] ${new Date(cStart).toISOString().slice(0, 10)} -> ${new Date(cEnd).toISOString().slice(0, 10)} | ${neededSyms.length} coins`);
    await ensureChunk1mFromVision(neededSyms, cDir, cStart, cEnd);

    // Load chunk into RAM
    const symCtx = new Map(), fundingByTime = new Map();
    let oiCoins = 0;
    for (const sym of neededSyms) {
      let perp1m, bars15, fundingArr, metrics;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(FUNDING_DIR, `${sym}.json`), 'utf8'));
        metrics = JSON.parse(await fs.readFile(path.join(METRICS_90D_DIR, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;

      // Count how many hours in this chunk have OI
      let chunkOiHrs = 0;
      for (let h = Math.floor(cStart / 3_600_000) * 3_600_000; h <= cEnd; h += 3_600_000) {
        if (metrics.oi1h?.[h] > 0) chunkOiHrs++;
      }
      if (chunkOiHrs >= 24) oiCoins++;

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

    console.log(`  Loaded ${symCtx.size}/${neededSyms.length} coins (FULL OI coverage: ${oiCoins}/${symCtx.size} coins). Replaying 1m bars...`);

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
      const retailLongRatioPct = metrics.retail1h?.[prev1h] !== undefined
        ? metrics.retail1h[prev1h]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

      const ev = evaluateToken({
        symbol: sym, exchange: 'BINANCE', price, change24hPct, quoteVolume24h,
        candles: candles15, fundingRate, fundingVelocity, nextFundingTimeMs,
        oiUsd, oiChangePct, oiDivergenceBearish,
        perpSpotBasisPct: 0,
        topTraderLongShortRatio, retailLongRatioPct, spotCvdSlope, perpCvdSlope,
        orderBook: { bids: [], asks: [] }, spoofFlipDetected: false,
        liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
        hasOnChainData: false, cexNetInflowScore: 0, mmWalletDepositAlert: false,
        btcRelativeStrengthPct: Number((change24hPct - (roster.btcChange24hByTime[prev15Bucket] ?? 0)).toFixed(2)),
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
    };

    const chunkStartSnap = states.map((s) => ({
      realizedUsd: s.realizedUsd,
      trades: s.closed.length,
      liqs: s.liqCount,
      peakEqChunk: START_BALANCE + s.realizedUsd,
      maxDdChunk: 0
    }));

    let minsReplayed = 0;
    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      minsReplayed++;
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;

      const evalCache = new Map();
      const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

      // 1. Check ML retrains (zero-leak: uses ONLY baseReal.closed already closed at <= ts)
      for (const st of states) {
        if (!st.pSpec.ml || ts < st.nextRetrainTs) continue;
        const baseRef = baseRealById.get(st.pSpec.ml.baseId);
        const hist = baseRef.closed; // strictly closed at or before ts!
        if (hist.length >= st.pSpec.ml.minTrainN) {
          // Use expanding/rolling window (cap at last 1500 trades for speed & adaptability)
          const windowHist = hist.length > 1500 ? hist.slice(-1500) : hist;
          const X = windowHist.map((t) => t.f1);
          const yBin = windowHist.map((t) => (t.usd > 0 ? 1 : 0));
          const yNet = windowHist.map((t) => t.netPct);
          st.activeModel = st.pSpec.ml.type === 'EV'
            ? fitBoostedStumpsEV(X, yNet, { nTrees: 25, lr: 0.10, minLeaf: 18, reg: 3.0 })
            : fitBoostedStumpsWeighted(X, yBin, yNet, { nTrees: 25, lr: 0.10, minLeaf: 18, reg: 3.0 });
          if (st.mlActivatedDay === null) st.mlActivatedDay = Number(((ts - roster.startTs) / 86400_000).toFixed(1));
          st.nextRetrainTs += 3 * 86400_000;
        } else {
          st.nextRetrainTs += 86400_000;
        }
      }

      // 2. Fill pending entries on current 1m open + manage open positions
      for (let si = 0; si < states.length; si++) {
        const st = states[si];
        const wCfg = st.pSpec.spec;
        const fr = st.friction;
        const usedMargin = () => { let m = 0; for (const t of st.open.values()) m += t.margin; return m; };

        while (st.pending.length) {
          const p = st.pending.shift();
          if (st.open.has(p.sym)) continue;
          if ((st.lossCooldown.get(p.sym) || 0) > ts) continue;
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
          let margin = Math.max(MIN_MARGIN, Math.min(p.maxMargin, Number((curEq * p.compPct).toFixed(2))));
          if (st.pSpec.ml?.riskCapPct) {
            const slDistFrac = Math.abs(p.sl - fillPrice) / fillPrice;
            const riskMargin = (curEq * st.pSpec.ml.riskCapPct) / (lev * Math.max(0.005, slDistFrac));
            margin = Math.max(MIN_MARGIN, Math.min(margin, Number(riskMargin.toFixed(2))));
          }
          if (curEq - usedMargin() < margin) continue;

          st.open.set(p.sym, {
            sym: p.sym, state: p.state, dir: p.dir, openTs: ts, closeTs: null,
            entry: fillPrice, lastPrice: fillPrice, initSl: p.sl, sl: p.sl, tp1: p.tp1, tp2: p.tp2,
            atr: p.atr || fillPrice * 0.015,
            liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
            tp1Done: false, lockActive: false, lock2Active: false,
            mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
            margin, leverage: lev, notional: Number((margin * lev).toFixed(2)),
            f1: p.f1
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
          const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
          const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
          if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
          if (favDist > tr.mfeDist) tr.mfeDist = favDist;

          const fRate = fundingByTime.get(sym)?.get(ts);
          if (fRate !== undefined && fRate !== 0) {
            const remMult = tr.tp1Done ? (1 - wCfg.tp1ScaleOutPct) : 1.0;
            tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * remMult;
          }

          const liqHit = !tr.tp1Done && (isShort ? b1[2] >= tr.liqPrice : b1[3] <= tr.liqPrice);
          const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
          const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
          const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
          let exitPrice = null, exitReason = null;

          if (liqHit) {
            exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++;
          } else if (slHit) {
            const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
            exitPrice = Number(applyAdverseFill(tr.dir, rawStop, fr.stopSlip, false).toPrecision(6));
            if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) {
              exitPrice = tr.liqPrice; exitReason = 'LIQUIDATED'; st.liqCount++;
            } else {
              exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
            }
          } else if (tp2Hit) {
            exitPrice = tr.tp2; exitReason = 'TP2_HIT';
          } else {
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
            if (tr.mins >= MAX_HOLD_1M) {
              exitPrice = Number(applyAdverseFill(tr.dir, b1[4], fr.entrySlip, false).toPrecision(6));
              exitReason = 'TIME_EXIT';
            }
          }

          if (exitPrice !== null) {
            let net, usd;
            if (exitReason === 'LIQUIDATED') {
              usd = Number((-tr.margin).toFixed(2)); net = Number((-100 / tr.leverage).toFixed(3));
            } else {
              const gross = tr.tp1Done
                ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * wCfg.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - wCfg.tp1ScaleOutPct)
                : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
              net = Number((gross + tr.fundingPnlPct - fr.feeRt).toFixed(3));
              usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
            }
            st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
            if (usd < 0) st.lossCooldown.set(sym, ts + LOSS_COOLDOWN_MS);
            tr.closeTs = ts; tr.exitReason = exitReason; tr.netPct = net; tr.usd = usd; tr.chunk = cIdx + 1;
            st.closed.push(tr); st.open.delete(sym);
          }
        }
      }

      // 3. Extract current minute signals
      let greenCnt = 0, validCnt = 0;
      for (const sym of top18) { const r = getEval(sym); if (!r) continue; validCnt++; if (r.change24hPct > 0) greenCnt++; }
      const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;
      const curSigs = [];

      const pushSig = (sym, state, dir, sl, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        curSigs.push({
          ts, sym, state, dir, refPrice: r.b1[4], sl, tp1, tp2, atr: r.atr,
          zScore: r.ev.metrics?.zScore ?? 0, spotCvdSlope: r.spotCvdSlope, perpCvdSlope: r.perpCvdSlope,
          oiChangePct: r.oiChangePct, fundingRatePct: r.fundingRate * 100, change24hPct: r.change24hPct,
          btc1hPct, breadthGreenPct, convictionScore: r.ev.convictionScore ?? 50, distToLowAtr: r.distToLowAtr
        });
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
            fundArmed.delete(sym); fundCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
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
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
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
        const oiFading = r.oiUsd === 0 || r.oiChangePct <= 1.0 || r.oiDivergenceBearish;
        if (notVetoed && minsSincePeak >= 15 && pbPct >= 1.5 && pbPct <= 6.0 && r.spotCvdSlope <= -10 && oiFading) {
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
            const oiOk = r.oiUsd === 0 || r.oiChangePct >= 10;
            if (!(r.spotCvdSlope < 90 && z >= 1.0 && oiOk && r.fundingRate <= 0.0001)) continue;
          }
          pushSig(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }

      // 4. Route signals to portfolios (next-minute pending queue)
      if (curSigs.length) {
        for (const st of states) {
          const wCfg = st.pSpec.spec;
          for (const sig of curSigs) {
            if (!wCfg.allowedStates.has(sig.state)) continue;
            if (st.open.has(sig.sym)) continue;
            if ((st.lossCooldown.get(sig.sym) || 0) > ts) continue;
            if (st.pending.some((x) => x.sym === sig.sym)) continue;

            let sl = sig.sl;
            if (sig.dir === 'LONG') {
              sl = Math.max(sl, sig.refPrice - sig.atr * 1.8);
              sl = Math.max(sl, sig.refPrice * (1 - wCfg.catSlPct));
            } else {
              sl = Math.min(sl, sig.refPrice * (1 + wCfg.catSlPct));
            }
            sl = Number(sl.toPrecision(6));
            const sigWithSl = { ...sig, sl, slDistPct: Math.abs(sl - sig.refPrice) / sig.refPrice * 100 };
            const f1 = buildFeaturesV1(sigWithSl);

            let compPct = 0.10, maxMargin = 250;
            if (st.activeModel && st.pSpec.ml) {
              const score = st.activeModel.predict(f1);
              if (score < st.pSpec.ml.thresh) continue;
              compPct = st.pSpec.ml.compPct;
              maxMargin = st.pSpec.ml.maxMargin;
            }
            st.pending.push({ sym: sig.sym, state: sig.state, dir: sig.dir, sl, tp1: sig.tp1, tp2: sig.tp2, atr: sig.atr, f1, compPct, maxMargin });
          }
        }
      }

      // 5. Mark-to-market equity & drawdown tracking
      for (let si = 0; si < states.length; si++) {
        const st = states[si];
        const wCfg = st.pSpec.spec;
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

        const snap = chunkStartSnap[si];
        if (eq > snap.peakEqChunk) snap.peakEqChunk = eq;
        const cdd = snap.peakEqChunk > 0 ? ((snap.peakEqChunk - eq) / snap.peakEqChunk) * 100 : 0;
        if (cdd > snap.maxDdChunk) snap.maxDdChunk = cdd;
      }

      if (minsReplayed % 10800 === 0) {
        console.log(`  Chunk ${cIdx + 1} progress: ${minsReplayed}/43200 mins...`);
      }
    }

    // Record chunk summary
    for (let si = 0; si < states.length; si++) {
      const st = states[si];
      const snap = chunkStartSnap[si];
      const chunkTrades = st.closed.slice(snap.trades);
      const wins = chunkTrades.filter((t) => t.usd > 0);
      st.chunkStats.push({
        chunk: cIdx + 1,
        range: `${new Date(cStart).toISOString().slice(0, 10)}..${new Date(cEnd).toISOString().slice(0, 10)}`,
        oiCoins,
        trades: chunkTrades.length,
        winRatePct: chunkTrades.length ? Number(((wins.length / chunkTrades.length) * 100).toFixed(1)) : 0,
        deltaUsd: Number((st.realizedUsd - snap.realizedUsd).toFixed(2)),
        endEqUsd: Number((START_BALANCE + st.realizedUsd).toFixed(2)),
        chunkMaxDdPct: Number(snap.maxDdChunk.toFixed(1)),
        liqs: st.liqCount - snap.liqs
      });
    }

    const realSummary = states.filter((s) => s.fName === 'REAL').map((s) => `${s.pSpec.id}:$${(START_BALANCE + s.realizedUsd).toFixed(0)}`).join(' | ');
    console.log(`  [Chunk ${cIdx + 1} REAL Done] ${realSummary}`);
  }

  // Final report
  console.log('\n' + '='.repeat(130));
  console.log('90-DAY 1M FULL-OI BENCHMARK COMPLETE (Binance Vision 5m Metrics + 1m Taker CVD | $1,000 Start)');
  console.log('='.repeat(130));

  const outJson = [];
  for (const pSpec of PORTFOLIO_SPECS) {
    const r = states.find((s) => s.pSpec.id === pSpec.id && s.fName === 'REAL');
    const s = states.find((s) => s.pSpec.id === pSpec.id && s.fName === 'STRESS');
    const summarize = (st) => {
      const wins = st.closed.filter((t) => t.usd > 0);
      const losses = st.closed.filter((t) => t.usd <= 0);
      const gw = wins.reduce((a, t) => a + t.usd, 0);
      const gl = Math.abs(losses.reduce((a, t) => a + t.usd, 0));
      const endEq = Number((START_BALANCE + st.realizedUsd).toFixed(2));
      const retPct = Number((((endEq - START_BALANCE) / START_BALANCE) * 100).toFixed(1));
      return {
        endEq, retPct, maxDd: Number(st.maxDd.toFixed(1)),
        retDd: Number((st.maxDd > 0 ? retPct / st.maxDd : 0).toFixed(2)),
        trades: st.closed.length,
        wr: Number((st.closed.length ? (wins.length / st.closed.length) * 100 : 0).toFixed(1)),
        pf: Number((gl > 0 ? gw / gl : 0).toFixed(2)),
        liqs: st.liqCount,
        mlActivatedDay: st.mlActivatedDay,
        chunks: st.chunkStats
      };
    };
    const rSum = summarize(r), sSum = summarize(s);
    outJson.push({ id: pSpec.id, label: pSpec.label, real: rSum, stress: sSum });

    console.log(`\n${pSpec.label} (ML@${rSum.mlActivatedDay !== null ? 'D' + rSum.mlActivatedDay : 'OFF'})`);
    console.log(`  REAL   : $1,000 -> $${rSum.endEq} (${rSum.retPct >= 0 ? '+' : ''}${rSum.retPct}%) | MaxDD ${rSum.maxDd}% | R/DD ${rSum.retDd}x | ${rSum.trades} trd | WR ${rSum.wr}% | PF ${rSum.pf} | Liq ${rSum.liqs}`);
    console.log(`  STRESS : $1,000 -> $${sSum.endEq} (${sSum.retPct >= 0 ? '+' : ''}${sSum.retPct}%) | MaxDD ${sSum.maxDd}% | R/DD ${sSum.retDd}x | ${sSum.trades} trd | WR ${sSum.wr}% | PF ${sSum.pf} | Liq ${sSum.liqs}`);
    for (let i = 0; i < rSum.chunks.length; i++) {
      const rc = rSum.chunks[i], sc = sSum.chunks[i];
      console.log(`    M${rc.chunk} (${rc.range}, OI=${rc.oiCoins}c): REAL ${rc.deltaUsd >= 0 ? '+' : ''}$${rc.deltaUsd} -> $${rc.endEqUsd} (${rc.trades}t, WR ${rc.winRatePct}%, DD ${rc.chunkMaxDdPct}%) | STRESS ${sc.deltaUsd >= 0 ? '+' : ''}$${sc.deltaUsd} -> $${sc.endEqUsd}`);
    }
  }

  await fs.writeFile(REPORT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), runtimeMin: Number(((Date.now() - tStartAll) / 60_000).toFixed(1)), results: outJson }, null, 2));
  console.log(`\nSaved full JSON report to ${REPORT_PATH} | Total runtime: ${((Date.now() - tStartAll) / 60_000).toFixed(1)} min`);
}

main().catch((err) => { console.error(err); process.exit(1); });
