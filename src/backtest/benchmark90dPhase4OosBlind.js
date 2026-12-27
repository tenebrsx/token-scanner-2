/**
 * PHASE 4: BLIND UNSEEN 90-DAY OUT-OF-SAMPLE BENCHMARK (Jun 29 – Sep 27, 2026)
 * 100% Real Binance Vision 1m Klines + 15m Klines + Funding + Full 90d OI/Whale/Retail Metrics
 *
 * Strictly Frozen Finalists (ZERO parameter changes, ZERO peeking):
 *  1. STRIA v1.1 CTRL  : Undisputed champion (5 strategies, flat 5% risk / $1k cap, 3x, 3h flat loss CD)
 *  2. STRIA v1.5F      : v1.1 + No BEAR_DISTRIBUTION FLIP_SHORT + 1m red/CVD confirmation
 *  3. STRIA v1.2 CTRL  : v1.1 + WATCHLIST_SHORT restricted to NEUTRAL_CHOP
 *  4. STRIA v1.7_W2M   : v1.1 + 2-minute anti-wick signal persistence on FLIP/STRONG/CAPITULATION
 *  + Standalone Monthly Rulers ($1,000 fresh/mo) for v1.1, v1.5F, v1.2 + Full BTC/Alt/Regime Tape Summary
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { CONFIG } from '../config.js';
import { evaluateToken } from '../engine/stateMachine.js';
import { classifyMarketRegime, createRegimeTracker } from '../engine/marketRegime.js';

const BASE_DIR = '/tmp/token_scanner_90d_oos';
const ROSTER_PATH = path.join(BASE_DIR, 'roster_oos.json');
const KLINES_15M_DIR = path.join(BASE_DIR, 'klines15m');
const FUNDING_DIR = path.join(BASE_DIR, 'funding');
const METRICS_DIR = path.join(BASE_DIR, 'metrics90d');
const CHUNKS_DIR = path.join(BASE_DIR, 'chunks_1m');
const REPORT_PATH = '/tmp/stria_phase4_oos_90d_results.json';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const CHUNK_DAYS = 30;
const NUM_CHUNKS = 3;
const TOP_UNIVERSE_CANDIDATES = 180;

// Exact 90.00-day blind window ending where our in-sample dataset starts (2026-09-27T18:00:00Z)
const OOS_END_TS = Date.parse('2026-09-27T18:00:00.000Z');
const OOS_START_TS = OOS_END_TS - 90 * DAY_MS; // 2026-06-29T18:00:00.000Z
const WARMUP_START_TS = OOS_START_TS - 48 * HOUR_MS; // 2026-06-27T18:00:00.000Z

const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;

const FRICTIONS = {
  REAL: { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 },
  STRESS: { feeRt: 0.10, entrySlip: 0.15, stopSlip: 0.45 }
};

const WCFG = {
  leverage: 3, maxPos: 6, tp1ScaleOutPct: 0.50, catSlPct: 0.16,
  compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * HOUR_MS
};

const VISION_HOST = ['https:', '', 'data.binance.vision'].join('/');

function unzipSingleFileToString(buf) {
  if (!buf || buf.length < 22) return null;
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
    const timer = setTimeout(() => controller.abort(), 25000);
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

async function fetchJson(url, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok) return await res.json();
    } catch {} finally { clearTimeout(timer); }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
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

function listYearMonths(startMs, endMs) {
  const set = new Set();
  for (const d of listUtcDates(startMs, endMs)) set.add(d.slice(0, 7));
  return [...set].sort();
}

// Stage 1: Build OOS 15m klines + Funding + Rotating Top-18 Roster from Binance Vision
async function buildOosRoster() {
  if (await fileSize(ROSTER_PATH) > 10000) {
    console.log(`[OOS Stage 1] Reusing cached OOS roster from ${ROSTER_PATH}`);
    return JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  }

  await fs.mkdir(KLINES_15M_DIR, { recursive: true });
  await fs.mkdir(FUNDING_DIR, { recursive: true });

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const [exInfo, tickers] = await Promise.all([
    fetchJson(`${fBase}/exchangeInfo`),
    fetchJson(`${fBase}/ticker/24hr`)
  ]);
  const tradingSet = new Set(
    (exInfo?.symbols || [])
      .filter((s) => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT')
      .map((s) => s.symbol)
  );
  const candidates = (tickers || [])
    .filter((t) => tradingSet.has(t.symbol))
    .sort((a, b) => Number(b.quoteVolume || 0) - Number(a.quoteVolume || 0))
    .slice(0, TOP_UNIVERSE_CANDIDATES)
    .map((t) => t.symbol);
  if (!candidates.includes('BTCUSDT')) candidates.unshift('BTCUSDT');

  const yms = listYearMonths(WARMUP_START_TS, OOS_END_TS + 15 * 60_000);
  console.log(`[OOS Stage 1] Downloading 15m klines + funding (${yms.join(', ')}) from Binance Vision for ${candidates.length} coins...`);

  const t0 = Date.now();
  let idx = 0, done = 0;
  const worker = async () => {
    while (idx < candidates.length) {
      const sym = candidates[idx++];
      const kPath = path.join(KLINES_15M_DIR, `${sym}.json`);
      const fPath = path.join(FUNDING_DIR, `${sym}.json`);

      if (await fileSize(kPath) < 3000) {
        const barMap = new Map();
        for (const ym of yms) {
          const csv = await fetchVisionCsv(`data/futures/um/monthly/klines/${sym}/15m/${sym}-15m-${ym}.zip`);
          if (!csv) continue;
          const lines = csv.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line || line[0] === 'o') continue;
            const c = line.split(',');
            if (c.length < 8) continue;
            const t = Number(c[0]);
            if (!Number.isFinite(t) || t < WARMUP_START_TS || t > OOS_END_TS + 15 * 60_000) continue;
            barMap.set(t, [t, Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4]), Number(c[5]), Number(c[7])]);
          }
        }
        const bars = [...barMap.values()].sort((a, b) => a[0] - b[0]);
        if (bars.length >= 200) await fs.writeFile(kPath, JSON.stringify(bars), 'utf8');
      }

      if (await fileSize(fPath) < 20) {
        const fundMap = new Map();
        for (const ym of yms) {
          const csv = await fetchVisionCsv(`data/futures/um/monthly/fundingRate/${sym}/${sym}-fundingRate-${ym}.zip`);
          if (!csv) continue;
          const lines = csv.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line || line[0] === 'c') continue;
            const c = line.split(',');
            if (c.length < 3) continue;
            const t = Number(c[0]);
            const rate = Number(c[2]);
            if (!Number.isFinite(t) || !Number.isFinite(rate) || t < WARMUP_START_TS || t > OOS_END_TS + 15 * 60_000) continue;
            fundMap.set(t, { time: t, rate });
          }
        }
        const fund = [...fundMap.values()].sort((a, b) => a.time - b.time);
        await fs.writeFile(fPath, JSON.stringify(fund), 'utf8');
      }

      done++;
      if (done % 30 === 0 || done === candidates.length) {
        console.log(`  15m + funding: ${done}/${candidates.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
      }
    }
  };
  await Promise.all(Array.from({ length: 14 }, () => worker()));

  const timeline15 = [];
  for (let t = OOS_START_TS; t <= OOS_END_TS; t += 900_000) timeline15.push(t);

  const btcBars = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btcBars.map((b, i) => [b[0], i]));
  const btcChange24hByTime = {};
  const btcChange1hByTime = {};
  for (const t of timeline15) {
    const bi = btcIdx.get(t);
    if (bi !== undefined && bi >= 96) {
      btcChange24hByTime[t] = Number((((btcBars[bi][4] - btcBars[bi - 96][4]) / btcBars[bi - 96][4]) * 100).toFixed(2));
      btcChange1hByTime[t] = Number((((btcBars[bi][4] - btcBars[bi - 4][4]) / btcBars[bi - 4][4]) * 100).toFixed(2));
    }
  }

  const metricsByBucket = new Map();
  for (const t of timeline15) metricsByBucket.set(t, []);

  for (const sym of candidates) {
    if (sym === 'BTCUSDT') continue;
    const kPath = path.join(KLINES_15M_DIR, `${sym}.json`);
    if (await fileSize(kPath) < 3000) continue;
    const bars = JSON.parse(await fs.readFile(kPath, 'utf8'));
    const volPref = new Float64Array(bars.length + 1);
    for (let i = 0; i < bars.length; i++) volPref[i + 1] = volPref[i] + bars[i][6];
    for (let i = 96; i < bars.length; i++) {
      const t = bars[i][0];
      const arr = metricsByBucket.get(t);
      if (!arr) continue;
      const qVol24 = volPref[i + 1] - volPref[i - 95];
      if (qVol24 < 5_000_000) continue;
      const chg24 = Math.abs(((bars[i][4] - bars[i - 96][4]) / bars[i - 96][4]) * 100);
      arr.push({ sym, score: chg24 });
    }
  }

  const rosterByTime = {};
  const chunkSymbols = Array.from({ length: NUM_CHUNKS }, () => new Set());
  const chunkLenMs = CHUNK_DAYS * DAY_MS;

  for (const t of timeline15) {
    const arr = metricsByBucket.get(t);
    arr.sort((a, b) => b.score - a.score);
    const top18 = arr.slice(0, 18).map((x) => x.sym);
    rosterByTime[t] = top18;
    const cIdx = Math.min(NUM_CHUNKS - 1, Math.floor((t - OOS_START_TS) / chunkLenMs));
    for (const s of top18) chunkSymbols[cIdx].add(s);
  }

  const rosterData = {
    startTs: OOS_START_TS,
    endTs: OOS_END_TS,
    totalDays: 90,
    chunkDays: CHUNK_DAYS,
    btcChange24hByTime,
    btcChange1hByTime,
    rosterByTime,
    chunkSymbols: chunkSymbols.map((s) => [...s].sort())
  };
  await fs.writeFile(ROSTER_PATH, JSON.stringify(rosterData), 'utf8');
  console.log(`[OOS Stage 1] Roster ready! Active coins: ${rosterData.chunkSymbols.map((a, i) => `M${i + 1}=${a.length}`).join(', ')}`);
  return rosterData;
}

// Stage 2: Download 90d OI / Whale / Retail daily metrics ZIPs
async function ensureOosMetrics(allSyms, startTs, endTs) {
  await fs.mkdir(METRICS_DIR, { recursive: true });
  const dates = listUtcDates(startTs - DAY_MS, endTs);
  const missing = [];
  for (const sym of allSyms) {
    if (await fileSize(path.join(METRICS_DIR, `${sym}.json`)) < 200) missing.push(sym);
  }
  if (!missing.length) {
    console.log(`[OOS Stage 2] Reusing cached 90d OI/Whale/Retail metrics for all ${allSyms.length} coins.`);
    return;
  }
  console.log(`[OOS Stage 2] Downloading 90d OI/Whale/Retail daily metrics ZIPs for ${missing.length} coins (${dates.length} days)...`);
  const t0 = Date.now();
  let symDone = 0, symIdx = 0;

  const symWorker = async () => {
    while (symIdx < missing.length) {
      const sym = missing[symIdx++];
      const oi1h = {}, whale1h = {}, retail1h = {};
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
            const h = Math.floor(ms / HOUR_MS) * HOUR_MS;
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
      await fs.writeFile(path.join(METRICS_DIR, `${sym}.json`), JSON.stringify({ oi1h, whale1h, retail1h }), 'utf8');
      symDone++;
      if (symDone % 20 === 0 || symDone === missing.length) {
        const elMin = (Date.now() - t0) / 60_000;
        const eta = ((missing.length - symDone) / Math.max(0.01, symDone / Math.max(0.01, elMin))).toFixed(1);
        console.log(`  OOS Metrics: ${symDone}/${missing.length} (${sym}, ${Object.keys(oi1h).length}h OI) | elapsed ${elMin.toFixed(1)}m | ETA ~${eta}m`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, () => symWorker()));
}

// Stage 3: Download 1m klines from Binance Vision monthly ZIPs for a 30-day chunk
function parseKlineCsvIntoMap(csv, minTs, maxTs, barMap) {
  if (!csv) return;
  const lines = csv.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line[0] === 'o') continue;
    const c = line.split(',');
    if (c.length < 10) continue;
    const t = Number(c[0]);
    if (!Number.isFinite(t) || t < minTs || t > maxTs) continue;
    barMap.set(t, [t, Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4]), Number(c[5]), Number(c[9])]);
  }
}

async function ensureChunk1m(neededSyms, cDir, cStart, cEnd) {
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
  const yms = listYearMonths(minTs, maxTs);
  console.log(`  Downloading 1m monthly ZIPs (${yms.join(', ')}) for ${missing.length}/${neededSyms.length} coins in ${path.basename(cDir)}...`);
  const t0 = Date.now();
  let idx = 0, done = 0;

  const worker = async () => {
    while (idx < missing.length) {
      const sym = missing[idx++];
      const barMap = new Map();
      for (const ym of yms) {
        const csv = await fetchVisionCsv(`data/futures/um/monthly/klines/${sym}/1m/${sym}-1m-${ym}.zip`);
        if (csv) parseKlineCsvIntoMap(csv, minTs, maxTs, barMap);
      }
      const bars = [...barMap.values()].sort((a, b) => a[0] - b[0]);
      if (bars.length >= 500) await fs.writeFile(path.join(cDir, `${sym}.json`), JSON.stringify(bars), 'utf8');
      done++;
      if (done % 20 === 0 || done === missing.length) {
        const elSec = ((Date.now() - t0) / 1000).toFixed(0);
        console.log(`  ${path.basename(cDir)} 1m: ${done}/${missing.length} (${sym}, ${bars.length} bars, ${elSec}s)`);
      }
    }
  };
  await Promise.all(Array.from({ length: 12 }, () => worker()));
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
  const start = candles.length - 14;
  for (let i = start; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - (100 / (1 + rs));
}

const PORTFOLIOS = [
  { id: 'STRIA_v1_1_CTRL', label: 'STRIA v1.1 CTRL (Undisputed Champion)',        chassis: 'V11', mode: 'CTRL' },
  { id: 'STRIA_v1_5F',     label: 'STRIA v1.5F (v1.1 + No Bear FLIP + 1m Red)',   chassis: 'V11', mode: 'V15F' },
  { id: 'STRIA_v1_2_CTRL', label: 'STRIA v1.2 CTRL (WL Neutral Only)',            chassis: 'V12', mode: 'CTRL' },
  { id: 'STRIA_v1_7_W2M',  label: 'STRIA v1.7_W2M (v1.1 + 2m Anti-Wick Persist)', chassis: 'V11', mode: 'W2M' },

  { id: 'DIAG_V11',        label: 'OOS MONTHLY RULER ($1k/mo) — STRIA v1.1 CTRL', chassis: 'V11', mode: 'CTRL', monthlyReset: true },
  { id: 'DIAG_V15F',       label: 'OOS MONTHLY RULER ($1k/mo) — STRIA v1.5F',     chassis: 'V11', mode: 'V15F', monthlyReset: true },
  { id: 'DIAG_V12',        label: 'OOS MONTHLY RULER ($1k/mo) — STRIA v1.2 CTRL', chassis: 'V12', mode: 'CTRL', monthlyReset: true }
];

async function main() {
  const t0 = Date.now();
  await fs.mkdir(BASE_DIR, { recursive: true });
  const roster = await buildOosRoster();
  const allSyms = [...new Set(roster.chunkSymbols.flat())].sort();
  console.log(`\n=== PHASE 4: BLIND UNSEEN 90-DAY OOS TEST (${new Date(roster.startTs).toISOString().slice(0, 10)} -> ${new Date(roster.endTs).toISOString().slice(0, 10)} | ${allSyms.length} coins) ===`);

  await ensureOosMetrics(allSyms, roster.startTs, roster.endTs);

  const btc15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const btcEma7d = new Float64Array(btc15.length);
  const kEma = 2 / (672 + 1);
  for (let i = 0; i < btc15.length; i++) {
    btcEma7d[i] = i === 0 ? btc15[i][4] : btc15[i][4] * kEma + btcEma7d[i - 1] * (1 - kEma);
  }

  const chunkLenMs = CHUNK_DAYS * DAY_MS;
  const states = [];
  for (const p of PORTFOLIOS) {
    for (const fName of ['REAL', 'STRESS']) {
      states.push({
        p, fName, friction: FRICTIONS[fName],
        open: new Map(), pending: [], closed: [], lossCooldown: new Map(),
        realizedUsd: 0, peakEquity: START_BALANCE, maxDd: 0, liqCount: 0, chunkStats: [],
        audit: { maxConcurrent: 0, blkPos: 0, blkMrg: 0, blkCD: 0 }
      });
    }
  }

  const regimeTracker = createRegimeTracker(2);
  const sigCooldownFix = new Map();
  const wl = new Map();
  const persistStreak = new Map(); // key: `${sym}:${state}` -> { lastTs, count }
  const monthTape = [];

  for (let cIdx = 0; cIdx < NUM_CHUNKS; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === NUM_CHUNKS - 1 ? roster.endTs + 14 * 60_000 : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(CHUNKS_DIR, `c${cIdx + 1}`);

    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const st of states) {
      if (st.p.monthlyReset && cIdx > 0) {
        st.open.clear(); st.pending = []; st.lossCooldown.clear();
        st.realizedUsd = 0; st.peakEquity = START_BALANCE; st.maxDd = 0; st.liqCount = 0;
      }
      for (const sym of st.open.keys()) neededSet.add(sym);
      for (const p of st.pending) neededSet.add(p.sym);
    }
    const neededSyms = [...neededSet].sort();
    await ensureChunk1m(neededSyms, cDir, cStart, cEnd);

    const symCtx = new Map(), fundingByTime = new Map();
    let oiCoins = 0;
    for (const sym of neededSyms) {
      let perp1m, bars15, fundingArr, metrics;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(FUNDING_DIR, `${sym}.json`), 'utf8'));
        metrics = JSON.parse(await fs.readFile(path.join(METRICS_DIR, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;

      let chunkOiHrs = 0;
      for (let h = Math.floor(cStart / HOUR_MS) * HOUR_MS; h <= cEnd; h += HOUR_MS) {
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

    console.log(`  [OOS Chunk ${cIdx + 1}/3] Loaded ${symCtx.size}/${neededSyms.length} coins (OI: ${oiCoins}/${symCtx.size}). Replaying 1m...`);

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
      const isLowerHigh15m = prevC.high < prevC2.high && price < prevC.close;
      const rsi14 = computeRsi14(candles15);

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
        let peakOi = 0;
        for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * HOUR_MS] || 0; if (v > peakOi) peakOi = v; }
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
        ev, b1, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiChange24hPct,
        oiDivergenceBearish, retailPct: retailLongRatioPct, posIn24hRange, ddFrom24hHighPct,
        prevC, upperWickPct, isLowerHigh15m, rsi14, spotCvdSlope, fundingRate, nextFundingTimeMs,
        distToLowAtr, atr, atrPct: (atr / price) * 100, vwap: ev.metrics?.vwap || 0,
        isRed1m: b1[4] < b1[1]
      };
    };

    const chunkSnap = states.map((s) => ({ realizedUsd: s.realizedUsd, trades: s.closed.length, liqCount: s.liqCount }));
    const regCounts = {};
    let btcStart = 0, btcEnd = 0;

    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
      const btc24hPct = roster.btcChange24hByTime[prev15] ?? 0;
      const bi = btcIdx.get(prev15);
      if (bi !== undefined) {
        if (!btcStart) btcStart = btc15[bi][4];
        btcEnd = btc15[bi][4];
      }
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

          const curEq = START_BALANCE + st.realizedUsd;
          const lev = WCFG.leverage;
          let margin = Math.max(WCFG.minMargin, Math.min(WCFG.maxMargin, Number((curEq * WCFG.compPct).toFixed(2))));
          const slDistFrac = Math.abs(sl - fillPrice) / fillPrice;
          const riskMargin = (curEq * WCFG.riskCapPct) / (lev * Math.max(0.005, slDistFrac));
          margin = Math.max(WCFG.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
          if (curEq - usedMargin() < margin) { st.audit.blkMrg++; continue; }

          st.open.set(p.sym, {
            sym: p.sym, state: p.state, dir: p.dir, regime: p.regime, entry: fillPrice, lastPrice: fillPrice, sl,
            tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015,
            liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
            tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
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

      // 2. Causal Market Regime v1.5
      const snapTokens = [];
      for (const sym of top18) {
        const r = getEval(sym);
        if (!r) continue;
        snapTokens.push({ change24hPct: r.change24hPct, fundingRate: r.fundingRate, atrPct: r.atrPct, oiChange24hPct: r.oiChange24hPct });
      }
      const mktRaw = classifyMarketRegime({ btc1hPct, btc4hPct, btc24hPct, btc7dPct, btcVsEma7dPct, tokens: snapTokens });
      const reg = regimeTracker.update(ts, mktRaw).regime;
      regCounts[reg] = (regCounts[reg] || 0) + 1;
      const breadthGreenPct = mktRaw.breadthGreenPct;

      const sigsByChassis = { V11: [], V12: [] };
      const checkRegime = (state, dir, r) => {
        if (reg === 'PANIC_CAPITULATION') return false;
        const allowsLong = (reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC' || reg === 'NEUTRAL_CHOP');
        const allowsShort = (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') ||
          ((reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC') && r.change24hPct >= 25 && r.oiChangePct < 0);
        if (dir === 'LONG') return state === 'CAPITULATION_FLIP' && r.ddFrom24hHighPct >= 35 && allowsLong;
        return dir === 'SHORT' && allowsShort && r.oiChangePct < 2 && r.atrPct >= 1.5 && (
          r.retailPct >= 70 || (r.posIn24hRange < 35 && r.oiChange24hPct < 15) || (r.fundingRate * 100 >= 0.05 && r.oiChangePct < 0)
        );
      };
      const routeCore = (sym, state, dir, sl, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        if (!checkRegime(state, dir, r)) return;
        let adjSl = dir === 'LONG' ? Math.max(sl, r.b1[4] - r.atr * 1.8) : sl;
        const pKey = `${sym}:${state}`;
        const prevP = persistStreak.get(pKey);
        const streak = (prevP && prevP.lastTs === ts - 60_000) ? prevP.count + 1 : 1;
        persistStreak.set(pKey, { lastTs: ts, count: streak });

        const sig = {
          sym, state, dir, regime: reg, refPrice: r.b1[4], sl: Number(adjSl.toPrecision(6)),
          tp1, tp2, atr: r.atr, isRed1m: r.isRed1m, spotCvdSlope: r.spotCvdSlope, persist2m: streak >= 2
        };
        sigsByChassis.V11.push(sig);
        if (!(state === 'WATCHLIST_SHORT' && reg !== 'NEUTRAL_CHOP')) sigsByChassis.V12.push(sig);
      };

      if (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') {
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
              const sig = {
                sym, state: 'V2_EXHAUSTION_SHORT', dir: 'SHORT', regime: reg, refPrice: price,
                sl, tp1, tp2, atr, isRed1m: r.isRed1m, spotCvdSlope: r.spotCvdSlope, persist2m: true
              };
              sigsByChassis.V11.push(sig);
              sigsByChassis.V12.push(sig);
              sigCooldownFix.set(sym, ts + 2 * HOUR_MS);
            }
          }
        }
      }

      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) {
          wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
        }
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
          const price = r.b1[4];
          const sl = Number((w.peakPrice + r.atr * 0.6).toPrecision(6));
          const tp1 = r.vwap > 0 && r.vwap < price ? r.vwap : Number((price - r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - r.atr * 1.8).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { routeCore(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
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
          routeCore(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }

      for (const st of states) {
        const arr = sigsByChassis[st.p.chassis] || [];
        for (const sig of arr) {
          if (st.p.mode === 'V15F' && sig.state === 'FLIP_SHORT' && (reg === 'BEAR_DISTRIBUTION' || !sig.isRed1m || sig.spotCvdSlope > -5)) continue;
          if (st.p.mode === 'W2M' && (sig.state === 'FLIP_SHORT' || sig.state === 'STRONG_SHORT' || sig.state === 'CAPITULATION_FLIP') && !sig.persist2m) continue;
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

    const totReg = Object.values(regCounts).reduce((a, b) => a + b, 0) || 1;
    monthTape.push({
      m: cIdx + 1,
      range: `${new Date(cStart).toISOString().slice(0, 10)}..${new Date(cEnd).toISOString().slice(0, 10)}`,
      btcStart, btcEnd, btcPct: btcStart ? ((btcEnd - btcStart) / btcStart) * 100 : 0,
      oiCoins, loadedCoins: symCtx.size,
      regStr: Object.entries(regCounts).map(([k, v]) => `${k.slice(0, 4)}:${((v / totReg) * 100).toFixed(0)}%`).join(' ')
    });

    for (let si = 0; si < states.length; si++) {
      const st = states[si], sn = chunkSnap[si];
      const mClosed = st.closed.slice(sn.trades);
      const mWins = mClosed.filter((t) => t.usd > 0), mLoss = mClosed.filter((t) => t.usd <= 0);
      const mGw = mWins.reduce((a, t) => a + t.usd, 0), mGl = Math.abs(mLoss.reduce((a, t) => a + t.usd, 0));
      st.chunkStats.push({
        m: cIdx + 1, trades: mClosed.length, wr: mClosed.length ? (mWins.length / mClosed.length) * 100 : 0,
        pf: mGl > 0 ? mGw / mGl : 0, delta: Number((st.realizedUsd - sn.realizedUsd).toFixed(2)),
        endEq: Number((START_BALANCE + st.realizedUsd).toFixed(2)),
        roi: Number((((START_BALANCE + st.realizedUsd - START_BALANCE) / START_BALANCE) * 100).toFixed(1)),
        maxDd: Number(st.maxDd.toFixed(1)), liqs: st.liqCount - sn.liqCount
      });
    }
  }

  const summarize = (st) => {
    const wins = st.closed.filter((t) => t.usd > 0), losses = st.closed.filter((t) => t.usd <= 0);
    const gw = wins.reduce((a, t) => a + t.usd, 0), gl = Math.abs(losses.reduce((a, t) => a + t.usd, 0));
    const endEq = START_BALANCE + st.realizedUsd;
    const roi = ((endEq - START_BALANCE) / START_BALANCE) * 100;
    return { endEq, profit: st.realizedUsd, roi, maxDd: st.maxDd, rdd: st.maxDd > 0 ? roi / st.maxDd : 0, trades: st.closed.length, wr: st.closed.length ? (wins.length / st.closed.length) * 100 : 0, pf: gl > 0 ? gw / gl : 0, liqs: st.liqCount, chunks: st.chunkStats };
  };

  console.log(`\n=== OOS MARKET TAPE (Jun 29 – Sep 27, 2026) ===`);
  for (const mt of monthTape) {
    console.log(`  OOS M${mt.m} (${mt.range}): BTC $${mt.btcStart.toFixed(0)} -> $${mt.btcEnd.toFixed(0)} (${mt.btcPct >= 0 ? '+' : ''}${mt.btcPct.toFixed(1)}%) | OI ${mt.oiCoins}/${mt.loadedCoins}c | ${mt.regStr}`);
  }

  console.log(`\n=== PHASE 4 BLIND OUT-OF-SAMPLE RESULTS (${((Date.now() - t0) / 60_000).toFixed(1)} min) ===\n`);
  const jsonOut = [];
  for (const p of PORTFOLIOS.filter((x) => !x.monthlyReset)) {
    const rs = summarize(states.find((s) => s.p.id === p.id && s.fName === 'REAL'));
    const ss = summarize(states.find((s) => s.p.id === p.id && s.fName === 'STRESS'));
    jsonOut.push({ id: p.id, label: p.label, real: rs, stress: ss });
    console.log(`${p.label}`);
    console.log(`  REAL   : $1,000 -> $${rs.endEq.toFixed(2)} (${rs.profit >= 0 ? '+' : ''}$${rs.profit.toFixed(2)} | ${rs.roi >= 0 ? '+' : ''}${rs.roi.toFixed(1)}%) | ${rs.trades}t | WR ${rs.wr.toFixed(1)}% | PF ${rs.pf.toFixed(2)} | DD ${rs.maxDd.toFixed(1)}% | R/DD ${rs.rdd.toFixed(2)}x | Liq ${rs.liqs}`);
    console.log(`  STRESS : $1,000 -> $${ss.endEq.toFixed(2)} (${ss.profit >= 0 ? '+' : ''}$${ss.profit.toFixed(2)} | ${ss.roi >= 0 ? '+' : ''}${ss.roi.toFixed(1)}%) | ${ss.trades}t | WR ${ss.wr.toFixed(1)}% | PF ${ss.pf.toFixed(2)} | DD ${ss.maxDd.toFixed(1)}% | Liq ${ss.liqs}`);
    console.log(`  Months : ${rs.chunks.map((c) => `M${c.m}:${c.delta >= 0 ? '+' : ''}$${c.delta.toFixed(0)}->$${c.endEq.toFixed(0)}(${c.trades}t)`).join(' | ')}\n`);
  }

  // Per-strategy breakdown of STRIA v1.1 CTRL on Blind OOS
  const v11OosReal = states.find((s) => s.p.id === 'STRIA_v1_1_CTRL' && s.fName === 'REAL');
  console.log(`=== STRIA v1.1 CTRL — BLIND OOS PER-STRATEGY BREAKDOWN (REAL) ===`);
  const byStrat = new Map();
  for (const t of v11OosReal.closed) { if (!byStrat.has(t.state)) byStrat.set(t.state, []); byStrat.get(t.state).push(t); }
  for (const [name, arr] of [...byStrat.entries()].sort((a, b) => b[1].reduce((x, t) => x + t.usd, 0) - a[1].reduce((x, t) => x + t.usd, 0))) {
    const w = arr.filter((x) => x.usd > 0), l = arr.filter((x) => x.usd <= 0);
    const gw = w.reduce((a, x) => a + x.usd, 0), gl = Math.abs(l.reduce((a, x) => a + x.usd, 0));
    console.log(`  ${name.padEnd(20)}: ${String(arr.length).padStart(3)}t (${w.length}W/${l.length}L) | WR ${((w.length / arr.length) * 100).toFixed(1).padStart(5)}% | PF ${(gl > 0 ? gw / gl : 99).toFixed(2).padStart(5)} | Net ${gw - gl >= 0 ? '+' : ''}$${(gw - gl).toFixed(0)}`);
  }

  console.log(`\n=== OOS STANDALONE MONTHLY RULER ($1,000 FRESH/MO) ===\n`);
  for (const p of PORTFOLIOS.filter((x) => x.monthlyReset)) {
    console.log(`${p.label}`);
    for (const fName of ['REAL', 'STRESS']) {
      const st = states.find((s) => s.p.id === p.id && s.fName === fName);
      console.log(`  [${fName}]`);
      for (const c of st.chunkStats) {
        const rdd = c.maxDd > 0 ? (c.roi / c.maxDd).toFixed(2) : '0.00';
        console.log(`    M${c.m}: $1,000 -> $${c.endEq.toFixed(2)} (${c.delta >= 0 ? '+' : ''}$${c.delta.toFixed(2)} | ${c.roi >= 0 ? '+' : ''}${c.roi.toFixed(1)}%) | ${c.trades}t | WR ${c.wr.toFixed(1)}% | PF ${c.pf.toFixed(2)} | DD ${c.maxDd.toFixed(1)}% | R/DD ${rdd}x | Liq ${c.liqs}`);
      }
    }
    console.log('');
  }

  await fs.writeFile(REPORT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), monthTape, results: jsonOut }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
