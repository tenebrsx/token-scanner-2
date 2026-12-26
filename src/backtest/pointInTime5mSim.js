/**
 * 3-Day 5m Point-in-Time Full-Market Simulator + 1m Intrabar SL/TP & 60s Buffer Grading
 * (ALL 516 Binance USDT Perpetuals — Zero Look-Ahead Bias)
 *
 * Uses the existing 516-perp wide screen cache to identify every coin that entered the Top-18
 * over the last N days (default 3d = 864 x 5m timestamps, 114 rotating coins), then pulls:
 *   - Real 5m Perp & Spot Klines (with real takerBuyBaseAssetVolume)
 *   - Real 5m Open Interest, Whale/Top-Trader Ratio, Retail Long %, Mark/Index Basis, Funding
 *   - Builds live in-progress 15m candles at every 5m tick (matching live binance.js mid-candle behavior!)
 *   - On-demand 1m Klines around every triggered trade to grade:
 *       * Exact 1m intrabar SL vs TP1 vs TP2 ordering for BOTH Wallet A and Wallet B
 *       * Exact 60-second (1-minute) entry confirmation buffer for Wallet B ONLY
 *
 * Completely isolated from live Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/pointInTime5mSim.js [days=3] [feePct=0.12] [--refresh]
 */

import fs from 'node:fs/promises';
import { CONFIG } from '../config.js';
import { evaluateToken } from '../engine/stateMachine.js';

const ENTRY_STATES = new Set([
  'FLIP_SHORT',
  'STRONG_SHORT',
  'STRONG_LONG',
  'CAPITULATION_FLIP'
]);

const WARMUP_5M = 288; // 24h of 5m bars (also gives 96 x 15m bars for 60-bar engine window)
const MAX_HOLD_5M = 96; // 8 hours (96 x 5m)
const TP1_SCALE_OUT_PCT = 0.5;
const SL_ATR_CAP = 1.8;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;
const NOTIONAL_USD = MARGIN_USD * LEVERAGE;
const BASE_15M_CACHE = '/tmp/token_scanner_7d_all_perps_cache.json';
const CACHE_5M_PATH = '/tmp/token_scanner_3d_5m_cache.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rateLimitBackoffUntil = 0;

async function fetchJsonWithRetry(url, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const waitGlobal = rateLimitBackoffUntil - Date.now();
    if (waitGlobal > 0) await sleep(waitGlobal);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const pauseMs = Math.max(retryAfter * 1000, 2500 * (attempt + 1));
        rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, Date.now() + pauseMs);
        await sleep(pauseMs);
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt < retries) await sleep(800 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function parseKlinesWithTaker(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => ({
    time: Number(k[0]),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5] || 0),
    quoteVolume: Number(k[7] || 0),
    takerBuyVolume: Number(k[9] || 0)
  }));
}

function parseSimpleCloseMap(raw) {
  const out = {};
  if (!Array.isArray(raw)) return out;
  for (const k of raw) out[Number(k[0])] = Number(k[4]);
  return out;
}

async function fetchPaginatedKlines(baseUrl, symbol, interval, totalBars, extraParams = '') {
  const intervalMs = interval === '1m' ? 60_000 : interval === '5m' ? 300_000 : 900_000;
  const maxPerCall = 1000;
  let endTime = Date.now();
  const chunks = [];
  let fetched = 0;

  while (fetched < totalBars) {
    const limit = Math.min(maxPerCall, totalBars - fetched);
    const paramKey = extraParams.includes('pair=') ? '' : `symbol=${symbol}&`;
    const url = `${baseUrl}?${paramKey}${extraParams}interval=${interval}&limit=${limit}&endTime=${endTime}`;
    const raw = await fetchJsonWithRetry(url);
    if (!Array.isArray(raw) || !raw.length) break;
    chunks.unshift(raw);
    fetched += raw.length;
    const earliest = Number(raw[0][0]);
    if (raw.length < limit) break;
    endTime = earliest - intervalMs;
    await sleep(60);
  }

  const flat = chunks.flat();
  const seen = new Set();
  const dedup = [];
  for (const k of flat) {
    const ts = Number(k[0]);
    if (!seen.has(ts)) {
      seen.add(ts);
      dedup.push(k);
    }
  }
  return dedup.sort((a, b) => Number(a[0]) - Number(b[0]));
}

async function fetchPaginatedFuturesData(baseUrl, symbol, period, startTime, endTime) {
  const stepMs = period === '5m' ? 300_000 : 900_000;
  const out = {};
  let cursor = startTime;
  for (let page = 0; page < 4 && cursor < endTime; page++) {
    const url = `${baseUrl}?symbol=${symbol}&period=${period}&limit=500&startTime=${cursor}&endTime=${endTime}`;
    const chunk = await fetchJsonWithRetry(url);
    if (!Array.isArray(chunk) || !chunk.length) break;
    for (const row of chunk) out[Number(row.timestamp)] = row;
    const lastTs = Number(chunk.at(-1).timestamp);
    if (chunk.length < 500 || lastTs <= cursor) break;
    cursor = lastTs + stepMs;
    await sleep(90);
  }
  return out;
}

async function runPool(items, concurrency, worker, onProgress) {
  let idx = 0;
  let done = 0;
  const results = new Array(items.length);
  async function next() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
      done++;
      if (onProgress && (done % 25 === 0 || done === items.length)) {
        onProgress(done, items.length);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

function computeTakerWindowPct(candles, endIdx, lookback) {
  const start = Math.max(0, endIdx - lookback + 1);
  let netDelta = 0;
  let totalVol = 0;
  for (let i = start; i <= endIdx; i++) {
    const c = candles[i];
    if (!c || c.volume <= 0) continue;
    const buy = c.takerBuyVolume;
    const sell = Math.max(0, c.volume - buy);
    netDelta += buy - sell;
    totalVol += c.volume;
  }
  return totalVol > 0 ? (netDelta / totalVol) * 100 : 0;
}

/**
 * 5m live-matched Taker CVD: 70% latest 5m bar + 30% 6-bar (30m) taker imbalance.
 */
function compute5mTakerCvd(candles, endIdx) {
  const b1 = computeTakerWindowPct(candles, endIdx, 1);
  const b6 = computeTakerWindowPct(candles, endIdx, 6);
  const blended = b1 * 0.7 + b6 * 0.3;
  return Number(Math.max(-100, Math.min(100, blended * 3.5)).toFixed(1));
}

/**
 * Aggregates 5m candles up to `endIdx` into live 15m candles (59 completed + 1 in-progress 15m bar),
 * matching how live binance.js evaluates mid-candle 15m structure!
 */
function buildRolling15mCandles(candles5m, endIdx, targetCount = 60) {
  const bucketMap = new Map();
  const start = Math.max(0, endIdx - targetCount * 3 - 6);
  for (let i = start; i <= endIdx; i++) {
    const c = candles5m[i];
    const bucketTs = Math.floor(c.time / 900_000) * 900_000;
    const existing = bucketMap.get(bucketTs);
    if (!existing) {
      bucketMap.set(bucketTs, {
        time: bucketTs,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume
      });
    } else {
      if (c.high > existing.high) existing.high = c.high;
      if (c.low < existing.low) existing.low = c.low;
      existing.close = c.close;
      existing.volume += c.volume;
    }
  }
  const arr = [...bucketMap.values()];
  return arr.slice(-targetCount);
}

async function fetch5mSymbol(symbol, totalBars) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;
  const fDataBase = `${new URL(fBase).origin}/futures/data`;

  const perpRaw = await fetchPaginatedKlines(`${fBase}/klines`, symbol, '5m', totalBars);
  const perpCandles = parseKlinesWithTaker(perpRaw);
  if (perpCandles.length < WARMUP_5M + 20) return null;

  const firstTs = perpCandles[0].time;
  const lastTs = perpCandles.at(-1).time;

  const [spotRaw, markRaw, indexRaw, fundingRaw] = await Promise.all([
    fetchPaginatedKlines(`${sBase}/klines`, symbol, '5m', totalBars),
    fetchPaginatedKlines(`${fBase}/markPriceKlines`, symbol, '5m', totalBars),
    fetchPaginatedKlines(`${fBase}/indexPriceKlines`, symbol, '5m', totalBars, `pair=${symbol}&`),
    fetchJsonWithRetry(`${fBase}/fundingRate?symbol=${symbol}&startTime=${firstTs}&limit=100`)
  ]);

  await sleep(90);

  const [oiMap, whaleMap, retailMap] = await Promise.all([
    fetchPaginatedFuturesData(`${fDataBase}/openInterestHist`, symbol, '5m', firstTs, lastTs),
    fetchPaginatedFuturesData(`${fDataBase}/topLongShortPositionRatio`, symbol, '5m', firstTs, lastTs),
    fetchPaginatedFuturesData(`${fDataBase}/globalLongShortAccountRatio`, symbol, '5m', firstTs, lastTs)
  ]);

  const spotCandles = parseKlinesWithTaker(spotRaw);
  const markByTime = parseSimpleCloseMap(markRaw);
  const indexByTime = parseSimpleCloseMap(indexRaw);
  const fundingArr = Array.isArray(fundingRaw)
    ? fundingRaw.map((f) => ({ time: Number(f.fundingTime), rate: Number(f.fundingRate) })).sort((a, b) => a.time - b.time)
    : [];

  const oiCompact = {};
  for (const [ts, r] of Object.entries(oiMap)) oiCompact[ts] = Number(r.sumOpenInterestValue || 0);
  const whaleCompact = {};
  for (const [ts, r] of Object.entries(whaleMap)) whaleCompact[ts] = Number(r.longShortRatio || 1.0);
  const retailCompact = {};
  for (const [ts, r] of Object.entries(retailMap)) retailCompact[ts] = Number((Number(r.longAccount || 0.5) * 100).toFixed(1));

  return {
    symbol,
    perpCandles,
    spotCandles,
    markByTime,
    indexByTime,
    oiCompact,
    whaleCompact,
    retailCompact,
    fundingArr,
    coverage: {
      hasSpot: spotCandles.length >= 200,
      hasOi: Object.keys(oiCompact).length >= 200,
      hasWhale: Object.keys(whaleCompact).length >= 200,
      hasRetail: Object.keys(retailCompact).length >= 200,
      hasFunding: fundingArr.length >= 2,
      hasBasis: Object.keys(markByTime).length >= 200 && Object.keys(indexByTime).length >= 200
    }
  };
}

async function loadOrBuild5mDataset(days, forceRefresh) {
  if (!forceRefresh) {
    try {
      const raw = await fs.readFile(CACHE_5M_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.days === days && parsed.rosterByTime && parsed.enriched) {
        console.log(`Loaded cached ${days}d 5m dataset from ${CACHE_5M_PATH} (built ${parsed.builtAt})`);
        return parsed;
      }
    } catch {}
  }

  // Pull candidate universe from our 516-perp 7-day wide screen cache
  const baseRaw = await fs.readFile(BASE_15M_CACHE, 'utf8');
  const base15m = JSON.parse(baseRaw);
  const tEnd = base15m.timeline.at(-1);
  const cutoff = tEnd - (days + 0.5) * 86_400_000;
  const candidateSet = new Set();
  for (const ts of base15m.timeline) {
    if (ts >= cutoff) {
      for (const sym of base15m.rosterByTime[ts] || []) candidateSet.add(sym);
    }
  }
  const symbols = [...candidateSet];
  const totalBars = days * 288 + WARMUP_5M + 12;

  console.log(`\n[Stage 1] Fetching BTCUSDT 5m + ${days}d 5m full 7-layer data for ${symbols.length} active mover coins (from all 516 perps)...`);
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const btcRaw = await fetchPaginatedKlines(`${fBase}/klines`, 'BTCUSDT', '5m', totalBars);
  const btcCandles = parseKlinesWithTaker(btcRaw);
  const timeline = btcCandles.slice(WARMUP_5M).map((c) => c.time);
  const btcChangeByTime = {};
  for (let i = WARMUP_5M; i < btcCandles.length; i++) {
    btcChangeByTime[btcCandles[i].time] =
      ((btcCandles[i].close - btcCandles[i - 288].close) / btcCandles[i - 288].close) * 100;
  }

  const enriched = {};
  await runPool(
    symbols,
    3,
    async (sym) => {
      const res = await fetch5mSymbol(sym, totalBars);
      if (res) enriched[sym] = res;
      await sleep(160);
    },
    (done, total) => process.stdout.write(`  5m 7-layer fetch: ${done}/${total} (${Object.keys(enriched).length} valid)\n`)
  );

  // Stage 2: Exact point-in-time Top-18 roster at every 5m timestamp
  console.log(`\n[Stage 2] Reconstructing point-in-time Top-${CONFIG.scanLimit} roster at every 5m bar (${timeline.length} timestamps)...`);
  const timeIdxBySym = new Map();
  const volPrefBySym = new Map();
  for (const [sym, d] of Object.entries(enriched)) {
    const m = new Map();
    const pref = new Float64Array(d.perpCandles.length + 1);
    for (let i = 0; i < d.perpCandles.length; i++) {
      m.set(d.perpCandles[i].time, i);
      pref[i + 1] = pref[i] + d.perpCandles[i].quoteVolume;
    }
    timeIdxBySym.set(sym, m);
    volPrefBySym.set(sym, pref);
  }

  const rosterByTime = {};
  for (const ts of timeline) {
    const cands = [];
    for (const [sym, d] of Object.entries(enriched)) {
      const idx = timeIdxBySym.get(sym).get(ts);
      if (idx === undefined || idx < WARMUP_5M) continue;
      const curClose = d.perpCandles[idx].close;
      const prevClose = d.perpCandles[idx - 288].close;
      if (!curClose || !prevClose) continue;
      const chg24h = ((curClose - prevClose) / prevClose) * 100;
      if (Math.abs(chg24h) < CONFIG.minAbs24hChangePct) continue;
      const pref = volPrefBySym.get(sym);
      const vol24h = pref[idx + 1] - pref[idx - 287];
      if (vol24h < CONFIG.min24hQuoteVolume) continue;
      cands.push({ sym, absChg: Math.abs(chg24h) });
    }
    cands.sort((a, b) => b.absChg - a.absChg);
    rosterByTime[ts] = cands.slice(0, CONFIG.scanLimit).map((c) => c.sym);
  }

  const dataset = {
    builtAt: new Date().toISOString(),
    days,
    totalPerpsScreened: base15m.totalPerpsValid,
    coinsEnriched: Object.keys(enriched).length,
    timeline,
    btcChangeByTime,
    rosterByTime,
    enriched
  };

  await fs.writeFile(CACHE_5M_PATH, JSON.stringify(dataset), 'utf8');
  console.log(`Saved ${days}d 5m dataset cache to ${CACHE_5M_PATH}`);
  return dataset;
}

function getLatestFundingAt(fundingArr, barTime) {
  let latest = null;
  let prev = null;
  let nextTime = 0;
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

function calcLegPnlPct(direction, entryPrice, exitPrice) {
  return direction === 'SHORT'
    ? ((entryPrice - exitPrice) / entryPrice) * 100
    : ((exitPrice - entryPrice) / entryPrice) * 100;
}

function buildEvaluatorIndexes(dataset) {
  const idxMap = new Map();
  for (const [sym, d] of Object.entries(dataset.enriched)) {
    const perpByTime = new Map();
    const volPref = new Float64Array(d.perpCandles.length + 1);
    for (let i = 0; i < d.perpCandles.length; i++) {
      perpByTime.set(d.perpCandles[i].time, i);
      volPref[i + 1] = volPref[i] + d.perpCandles[i].quoteVolume;
    }
    const spotByTime = new Map();
    for (let i = 0; i < d.spotCandles.length; i++) spotByTime.set(d.spotCandles[i].time, i);
    idxMap.set(sym, { data: d, perpByTime, spotByTime, volPref });
  }
  return idxMap;
}

function evaluateSymbolAt5m(symEntry, ts, btcChangePct) {
  const { data, perpByTime, spotByTime, volPref } = symEntry;
  const idx = perpByTime.get(ts);
  if (idx === undefined || idx < WARMUP_5M) return null;

  const { perpCandles, spotCandles, markByTime, indexByTime, oiCompact, whaleCompact, retailCompact, fundingArr } = data;
  const bar = perpCandles[idx];
  const rolling15m = buildRolling15mCandles(perpCandles, idx, 60);

  const bar24hAgo = perpCandles[idx - 288];
  const change24hPct = ((bar.close - bar24hAgo.close) / bar24hAgo.close) * 100;
  const quoteVolume24h = volPref[idx + 1] - volPref[idx - 287];

  const perpCvdSlope = compute5mTakerCvd(perpCandles, idx);
  let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
  const spotIdx = spotByTime.get(ts);
  if (spotIdx !== undefined && spotIdx >= 6) {
    spotCvdSlope = compute5mTakerCvd(spotCandles, spotIdx);
  }

  // Real 5m OI & 1h (12 x 5m) OI Delta + Divergence
  const oiUsd = oiCompact[ts] || 0;
  let oiChangePct = 0;
  let oiDivergenceBearish = false;
  if (oiUsd > 0) {
    const earlierOi = oiCompact[perpCandles[idx - 12]?.time] || oiUsd;
    oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
    let peakOi = 0;
    for (let j = idx - 33; j <= idx - 6; j++) {
      const v = oiCompact[perpCandles[j]?.time] || 0;
      if (v > peakOi) peakOi = v;
    }
    const last1hHigh = Math.max(...perpCandles.slice(idx - 11, idx + 1).map((c) => c.high));
    const prev2hHigh = Math.max(...perpCandles.slice(idx - 35, idx - 11).map((c) => c.high));
    oiDivergenceBearish = peakOi > 0 && last1hHigh > prev2hHigh && oiUsd < peakOi * 0.96;
  }

  const topTraderLongShortRatio = whaleCompact[ts] ?? 1.0;
  const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, ts);
  const retailLongRatioPct =
    retailCompact[ts] !== undefined
      ? retailCompact[ts]
      : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

  const markPx = markByTime[ts] || bar.close;
  const indexPx = indexByTime[ts] || bar.close;
  const perpSpotBasisPct = indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0;
  const btcRelativeStrengthPct = Number((change24hPct - btcChangePct).toFixed(2));

  const ev = evaluateToken({
    symbol: data.symbol,
    exchange: 'BINANCE',
    price: bar.close,
    change24hPct,
    quoteVolume24h,
    candles: rolling15m,
    fundingRate,
    fundingVelocity,
    nextFundingTimeMs,
    oiUsd,
    oiChangePct,
    oiDivergenceBearish,
    perpSpotBasisPct,
    topTraderLongShortRatio,
    retailLongRatioPct,
    spotCvdSlope,
    perpCvdSlope,
    orderBook: { bids: [], asks: [] },
    spoofFlipDetected: false,
    liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
    hasOnChainData: false,
    cexNetInflowScore: 0,
    mmWalletDepositAlert: false,
    btcRelativeStrengthPct,
    sectorLaggardAlert: false,
    pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
  });

  return { ev, bar };
}

// On-demand 1m klines fetcher for exact intrabar SL/TP ordering & Wallet B 60s buffer
const oneMinCache = new Map();
async function get1mSlice(symbol, startMs, endMs) {
  const key = `${symbol}:${startMs}:${endMs}`;
  if (oneMinCache.has(key)) return oneMinCache.get(key);
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const raw = await fetchJsonWithRetry(
    `${fBase}/klines?symbol=${symbol}&interval=1m&startTime=${startMs}&endTime=${endMs}&limit=500`
  );
  const parsed = parseKlinesWithTaker(raw);
  oneMinCache.set(key, parsed);
  await sleep(45);
  return parsed;
}

/**
 * Grades a single trade minute-by-minute using real 1m candles (exact SL vs TP1 vs TP2 ordering).
 * For Wallet B, also applies the real 60-second entry confirmation buffer on minute 0 -> minute 1!
 */
async function gradeTradeWith1m(candidate, variant, feePct, evalTimelineForSym) {
  const { symbol, direction, triggerTs, triggerPrice, stopLoss: initSl, tp1, tp2 } = candidate;
  const maxEndTs = triggerTs + MAX_HOLD_5M * 300_000;
  const candles1m = await get1mSlice(symbol, triggerTs, maxEndTs);
  if (!candles1m.length) return null;

  let entryIdx = 0;
  let entryPrice = triggerPrice;
  let sl = initSl;

  // Wallet B ONLY: real 60-second entry confirmation buffer
  if (variant === 'WALLET_B') {
    if (candles1m.length < 2) return { skippedByBuffer: true };
    const m0 = candles1m[0];
    const m1 = candles1m[1];
    // Confirm the 60s candle did not immediately reverse against direction & break trigger momentum
    const confirmed = direction === 'SHORT'
      ? m0.close <= triggerPrice * 1.0015 && m1.open <= triggerPrice * 1.0015
      : m0.close >= triggerPrice * 0.9985 && m1.open >= triggerPrice * 0.9985;
    if (!confirmed) {
      return { skippedByBuffer: true };
    }
    entryIdx = 1;
    entryPrice = m1.open;
  }

  const isShort = direction === 'SHORT';
  let tp1Filled = false;
  let trailed = false;
  let invalidStreak = 0;
  let exhaustStreak = 0;
  let last5mChecked = 0;

  let exitPrice = null;
  let exitReason = null;
  let exitTs = candles1m.at(-1).time;

  for (let i = entryIdx; i < candles1m.length; i++) {
    const m = candles1m[i];
    const slHit = isShort ? m.high >= sl : m.low <= sl;
    const tp1Hit = !tp1Filled && (isShort ? m.low <= tp1 : m.high >= tp1);
    const tp2Hit = isShort ? m.low <= tp2 : m.high >= tp2;

    if (slHit) {
      exitPrice = sl;
      exitReason = tp1Filled ? 'BE_STOP' : (trailed ? 'TRAIL_STOP' : 'HARD_SL');
      exitTs = m.time;
      break;
    }
    if (tp2Hit) {
      exitPrice = tp2;
      exitReason = 'TP2_HIT';
      exitTs = m.time;
      break;
    }
    if (tp1Hit) {
      tp1Filled = true;
      sl = entryPrice;
    }

    // Wallet B live 5m thesis-death evaluation on each 5m boundary
    if (variant === 'WALLET_B') {
      const b5 = Math.floor(m.time / 300_000) * 300_000;
      if (b5 > last5mChecked && b5 > triggerTs) {
        last5mChecked = b5;
        const ev = evalTimelineForSym.get(b5);
        if (ev) {
          const liveState = ev.state.code;
          const spotCvd = ev.metrics?.spotCvdSlope ?? 0;
          const struct = ev.metrics?.structure || {};
          const curPnlPct = calcLegPnlPct(direction, entryPrice, m.close);

          const immediateKill =
            liveState === 'FORCE_EXIT' ||
            (isShort && liveState === 'SQUEEZE_TRAP');

          const opposingSignal = isShort
            ? (liveState === 'CAPITULATION_FLIP' || liveState === 'STRONG_LONG' || (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12))
            : (liveState === 'FLIP_SHORT' || liveState === 'STRONG_SHORT' || (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12));

          if (immediateKill) {
            exitPrice = m.close;
            exitReason = liveState === 'SQUEEZE_TRAP' ? 'SQUEEZE_EXIT' : 'FORCE_EXIT';
            exitTs = m.time;
            break;
          } else if (opposingSignal) {
            invalidStreak++;
            if (invalidStreak >= 2) {
              exitPrice = m.close;
              exitReason = 'THESIS_DEAD';
              exitTs = m.time;
              break;
            }
          } else {
            invalidStreak = 0;
          }

          if (!isShort && curPnlPct >= 1.0) {
            if (liveState === 'NEAR_EXHAUSTION' && spotCvd <= -4) {
              exhaustStreak++;
              if (exhaustStreak >= 2) {
                const trail = Math.max(entryPrice, struct.lastHigherLow || entryPrice);
                if (trail > sl && trail < m.close) {
                  sl = trail;
                  trailed = true;
                }
              }
            } else {
              exhaustStreak = 0;
            }
          }
        }
      }
    }
  }

  if (exitPrice === null) {
    exitPrice = candles1m.at(-1).close;
    exitReason = 'TIME_EXIT';
    exitTs = candles1m.at(-1).time;
  }

  const grossPct = tp1Filled
    ? calcLegPnlPct(direction, entryPrice, tp1) * TP1_SCALE_OUT_PCT +
      calcLegPnlPct(direction, entryPrice, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
    : calcLegPnlPct(direction, entryPrice, exitPrice);

  const netPnlPct = Number((grossPct - feePct).toFixed(3));
  const pnlUsd = Number(((netPnlPct / 100) * NOTIONAL_USD).toFixed(2));

  return {
    skippedByBuffer: false,
    symbol,
    state: candidate.state,
    direction,
    entryTs: candles1m[entryIdx].time,
    exitTs,
    entryPrice,
    exitPrice,
    exitReason,
    netPnlPct,
    pnlUsd
  };
}

function summarize(name, trades, bufferSkips = 0) {
  const wins = trades.filter((t) => t.netPnlPct > 0);
  const losses = trades.filter((t) => t.netPnlPct <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnlPct, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlPct, 0));
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
  const wr = trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0;
  const avgWin = wins.length ? Number((grossWin / wins.length).toFixed(2)) : 0;
  const avgLoss = losses.length ? Number((-grossLoss / losses.length).toFixed(2)) : 0;

  let equity = START_BALANCE;
  let peak = START_BALANCE;
  let maxDd = 0;
  const sorted = [...trades].sort((a, b) => a.exitTs - b.exitTs);
  for (const t of sorted) {
    equity = Number((equity + t.pnlUsd).toFixed(2));
    if (equity > peak) peak = equity;
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDd) maxDd = Number(dd.toFixed(2));
  }

  const byState = {};
  const exitReasons = {};
  for (const t of trades) {
    exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
    if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, netPnlPct: 0, pnlUsd: 0 };
    byState[t.state].trades++;
    if (t.netPnlPct > 0) byState[t.state].wins++;
    byState[t.state].netPnlPct = Number((byState[t.state].netPnlPct + t.netPnlPct).toFixed(2));
    byState[t.state].pnlUsd = Number((byState[t.state].pnlUsd + t.pnlUsd).toFixed(2));
  }
  for (const k of Object.keys(byState)) {
    byState[k].winRatePct = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
  }

  return {
    name,
    closedTrades: trades.length,
    bufferSkips,
    wins: wins.length,
    losses: losses.length,
    winRatePct: wr,
    profitFactor: pf,
    avgWinPct: avgWin,
    avgLossPct: avgLoss,
    endingEquity: equity,
    returnPct: Number((((equity - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
    maxDrawdownPct: maxDd,
    exitReasons,
    byState
  };
}

async function main() {
  const days = Number(process.argv[2] || 3);
  const feePct = Number(process.argv[3] || 0.12);
  const forceRefresh = process.argv.includes('--refresh');

  const dataset = await loadOrBuild5mDataset(days, forceRefresh);
  const idxMap = buildEvaluatorIndexes(dataset);

  console.log(`\n[Stage 3] Evaluating real 7-layer engine across ${dataset.timeline.length} x 5m timestamps...`);

  // Collect all triggered entry candidates (respecting 1 open trade per symbol per wallet)
  const evalsBySym = new Map();
  let squeezeVetoes = 0;

  // Pre-evaluate all Top-18 appearances
  for (const ts of dataset.timeline) {
    const top18 = dataset.rosterByTime[ts] || [];
    const btcChg = dataset.btcChangeByTime[ts] ?? 0;
    for (const sym of top18) {
      const entry = idxMap.get(sym);
      if (!entry) continue;
      const res = evaluateSymbolAt5m(entry, ts, btcChg);
      if (!res) continue;
      if (!evalsBySym.has(sym)) evalsBySym.set(sym, new Map());
      evalsBySym.get(sym).set(ts, res.ev);
      if (res.ev.state.code === 'SQUEEZE_TRAP') squeezeVetoes++;
    }
  }

  console.log(`[Stage 4] Grading triggered trades with exact 1m intrabar SL/TP + Wallet B 60s buffer...`);

  async function runWallet(variant) {
    const busyUntil = new Map(); // sym -> exitTs
    const trades = [];
    let bufferSkips = 0;

    for (const ts of dataset.timeline) {
      const top18 = dataset.rosterByTime[ts] || [];
      for (const sym of top18) {
        if ((busyUntil.get(sym) || 0) > ts) continue;
        const ev = evalsBySym.get(sym)?.get(ts);
        if (!ev) continue;
        const code = ev.state.code;
        if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) {
          continue;
        }

        const dir = ev.tradePlan.direction;
        let sl = ev.tradePlan.stopLoss;
        if (variant === 'WALLET_B') {
          const atr = ev.metrics?.volRegime?.atr || ev.price * 0.015;
          sl = dir === 'SHORT'
            ? Math.min(sl, ev.price + atr * SL_ATR_CAP)
            : Math.max(sl, ev.price - atr * SL_ATR_CAP);
        }

        const res = await gradeTradeWith1m(
          {
            symbol: sym,
            state: code,
            direction: dir,
            triggerTs: ts,
            triggerPrice: ev.price,
            stopLoss: sl,
            tp1: ev.tradePlan.tp1,
            tp2: ev.tradePlan.tp2
          },
          variant,
          feePct,
          evalsBySym.get(sym) || new Map()
        );

        if (!res) continue;
        if (res.skippedByBuffer) {
          bufferSkips++;
          // Cooldown 15m so the same fading signal isn't retried every 5m
          busyUntil.set(sym, ts + 900_000);
        } else {
          trades.push(res);
          busyUntil.set(sym, res.exitTs);
        }
      }
    }
    return { trades, bufferSkips };
  }

  const resA = await runWallet('WALLET_A');
  const resB = await runWallet('WALLET_B');

  console.log('\n=== 5M FULL-ENGINE + 1M INTRABAR COVERAGE ===');
  console.log({
    window: `${new Date(dataset.timeline[0]).toISOString().slice(0, 16)}Z -> ${new Date(dataset.timeline.at(-1)).toISOString().slice(0, 16)}Z`,
    totalPerpsScreened: dataset.totalPerpsScreened,
    uniqueTop18CoinsEnrichedAt5m: dataset.coinsEnriched,
    timestampsReplayed5m: dataset.timeline.length,
    squeezeTrap5mBarsVetoed: squeezeVetoes,
    oneMinSlicesFetched: oneMinCache.size
  });

  console.log('\n=== WALLET A vs WALLET B (5M FULL-ENGINE + 1M INTRABAR SL/TP & 60S BUFFER) ===');
  console.log(JSON.stringify(summarize('WALLET A (Live Baseline · 5m Engine + 1m SL/TP)', resA.trades, 0), null, 2));
  console.log(JSON.stringify(summarize('WALLET B (60s Buffer + 1.8x ATR SL + Thesis Exits · 5m + 1m)', resB.trades, resB.bufferSkips), null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
