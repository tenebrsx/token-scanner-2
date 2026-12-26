/**
 * 30-Day Full-Engine Benchmark (ALL 516 Binance USDT Perpetuals — Stage 1: 15m + 7-Layer Cache)
 *
 * Honest, zero-look-ahead-bias, chronological ~29-day replay across ALL active Binance USDT perpetuals:
 *   - Stage 1: Pulls 30d (+24h warmup) of 15m klines across ALL active Binance USDT perpetuals
 *              (resumable per-coin cache in /tmp/token_scanner_30d_klines).
 *   - Stage 2: Reconstructs exact point-in-time Top-18 scanner roster at every 15m bar (strictly <= t)
 *              and saves /tmp/token_scanner_30d_roster.json for Stage 2 (30d 1m engine).
 *   - Stage 3: Pulls real 7-layer data for every rotating Top-18 coin (resumable & auto-backfills OI/Whale/Retail):
 *              * Real 15m Spot Taker CVD (for Spot-listed pairs) & 15m Perp Taker CVD
 *              * Real 1h Open Interest, Whale/Top-Trader Ratio, Retail Long % (clamped strictly inside Binance's 30d window)
 *              * Real 30d Funding Rate history (real Squeeze Trap Hard Vetoes & Funding Velocity)
 *              * Real 15m Mark/Index Perp-Spot Basis & BTC Relative Strength
 *   - Stage 4: Runs exact untouched `evaluateToken()` comparing 7 variants head-to-head:
 *              1. Vanilla Wallet A (Baseline)
 *              2. Live Wallet B (Fixed STRONG_LONG OI>=10% + 1.8x Long SL)
 *              3. Fixed STRONG_LONG (No OI gate + 1.8x Long SL)
 *              4. Full Stack (Live Wallet B + Watchlist Sniper)
 *              5. Watchlist Sniper ONLY (Standalone)
 *              6. Post-Squeeze Short ONLY (Dedicated Post-Squeeze Breakdown)
 *              7. Full Stack + Dynamic TP2 Shorts (1.5x ATR trail + CVD/Flip harvest, +0.15% extra slippage)
 *
 * Completely isolated from live Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/benchmark30dWalletA.js [days=30] [feePct=0.12]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { evaluateToken } from '../engine/stateMachine.js';

const ENTRY_STATES = new Set([
  'FLIP_SHORT',
  'STRONG_SHORT',
  'STRONG_LONG',
  'CAPITULATION_FLIP'
]);

const WARMUP_15M = 96; // 24h
const MAX_HOLD_15M = 32; // 8 hours
const TP1_SCALE_OUT_PCT = 0.5;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;
const NOTIONAL_USD = MARGIN_USD * LEVERAGE;
const BINANCE_FUTURES_DATA_WINDOW_MS = Math.floor(29.2 * 24 * 60 * 60 * 1000);

const KLINES_DIR = '/tmp/token_scanner_30d_klines';
const ENRICH_DIR = '/tmp/token_scanner_30d_enriched';
const META_PATH = '/tmp/token_scanner_30d_meta.json';
const ROSTER_PATH = '/tmp/token_scanner_30d_roster.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rateLimitBackoffUntil = 0;

async function fetchJsonWithRetry(url, retries = 5) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const waitGlobal = rateLimitBackoffUntil - Date.now();
    if (waitGlobal > 0) await sleep(waitGlobal);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const usedWeight = Number(res.headers.get('x-mbx-used-weight-1m') || 0);
      if (usedWeight >= 1100) {
        rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, Date.now() + 12000);
      }
      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const pauseMs = Math.max(retryAfter * 1000, 15000 * (attempt + 1));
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

// Compact tuple: [time, open, high, low, close, vol, quoteVol, takerBuyVol]
function toCompact15m(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => [
    Number(k[0]),
    Number(k[1]),
    Number(k[2]),
    Number(k[3]),
    Number(k[4]),
    Number(k[5] || 0),
    Number(k[7] || 0),
    Number(k[9] || 0)
  ]);
}

async function fetch15mRange(urlBase, symbol, startTs, endTs, extra = '') {
  const out = [];
  let cursor = startTs;
  const maxPerCall = 1000;
  while (cursor <= endTs) {
    const symParam = extra.includes('pair=') ? '' : `symbol=${symbol}&`;
    const url = `${urlBase}?${symParam}${extra}interval=15m&startTime=${cursor}&endTime=${endTs}&limit=${maxPerCall}`;
    const raw = await fetchJsonWithRetry(url);
    if (!Array.isArray(raw) || !raw.length) break;
    for (const k of raw) out.push(k);
    const lastTs = Number(raw.at(-1)[0]);
    if (raw.length < maxPerCall || lastTs <= cursor) break;
    cursor = lastTs + 900_000;
    await sleep(60);
  }
  const seen = new Set();
  const dedup = [];
  for (const k of out) {
    const t = Number(k[0]);
    if (!seen.has(t)) {
      seen.add(t);
      dedup.push(k);
    }
  }
  dedup.sort((a, b) => Number(a[0]) - Number(b[0]));
  return dedup;
}

async function fetchFuturesData1h(baseUrl, symbol, startTs, endTs) {
  const out = {};
  // Binance /futures/data/* strictly rejects startTime older than 30.0 days
  const minAllowed = Date.now() - BINANCE_FUTURES_DATA_WINDOW_MS;
  let cursor = Math.max(startTs, minAllowed);
  const clampedEnd = Math.min(endTs, Date.now());
  for (let page = 0; page < 3 && cursor < clampedEnd; page++) {
    const url = `${baseUrl}?symbol=${symbol}&period=1h&limit=500&startTime=${cursor}&endTime=${clampedEnd}`;
    const chunk = await fetchJsonWithRetry(url);
    if (!Array.isArray(chunk) || !chunk.length) break;
    for (const row of chunk) out[Number(row.timestamp)] = row;
    const lastTs = Number(chunk.at(-1).timestamp);
    if (chunk.length < 500 || lastTs <= cursor) break;
    cursor = lastTs + 3_600_000;
    await sleep(90);
  }
  return out;
}

async function runPool(items, concurrency, worker, onProgress) {
  let idx = 0;
  let done = 0;
  async function next() {
    while (idx < items.length) {
      const cur = idx++;
      await worker(items[cur], cur);
      done++;
      if (onProgress && (done % 40 === 0 || done === items.length)) {
        onProgress(done, items.length);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
}

function computeTakerWindowPct(bars, endIdx, lookback) {
  const start = Math.max(0, endIdx - lookback + 1);
  let net = 0;
  let tot = 0;
  for (let i = start; i <= endIdx; i++) {
    const b = bars[i];
    if (!b || b[5] <= 0) continue;
    net += b[7] - Math.max(0, b[5] - b[7]);
    tot += b[5];
  }
  return tot > 0 ? (net / tot) * 100 : 0;
}

function compute15mTakerCvd(bars, endIdx) {
  const b1 = computeTakerWindowPct(bars, endIdx, 1);
  const b6 = computeTakerWindowPct(bars, endIdx, 6);
  const blended = b1 * 0.7 + b6 * 0.3;
  return Number(Math.max(-100, Math.min(100, blended * 3.5)).toFixed(1));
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

async function main() {
  const days = Number(process.argv[2] || 30);
  const feePct = Number(process.argv[3] || 0.12);

  await fs.mkdir(KLINES_DIR, { recursive: true });
  await fs.mkdir(ENRICH_DIR, { recursive: true });

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;
  const fDataBase = `${new URL(fBase).origin}/futures/data`;

  // Load or fetch meta
  let meta = null;
  try {
    const raw = JSON.parse(await fs.readFile(META_PATH, 'utf8'));
    if (raw.days === days && raw.allSymbols?.length > 400 && raw.timeline?.length > 2000) {
      meta = raw;
      console.log(`Loaded cached 30d meta (${meta.allSymbols.length} perps, ${meta.timeline.length} timestamps).`);
    }
  } catch {}

  if (!meta) {
    console.log(`\n[Stage 1a] Fetching ALL active Binance USDT perpetuals + ${days}d BTCUSDT 15m reference...`);
    const endTs = Math.floor(Date.now() / 900_000) * 900_000 - 900_000;
    const startTs = endTs - (days * 96 + WARMUP_15M + 8) * 900_000;

    const [exInfo, btcRaw] = await Promise.all([
      fetchJsonWithRetry(`${fBase}/exchangeInfo`),
      fetch15mRange(`${fBase}/klines`, 'BTCUSDT', startTs, endTs)
    ]);

    const allSymbols = exInfo.symbols
      .filter((s) => s.contractType === 'PERPETUAL' && s.status === 'TRADING' && s.quoteAsset === 'USDT' && s.symbol !== 'BTCUSDT')
      .map((s) => s.symbol);

    const btcCompact = toCompact15m(btcRaw);
    const timeline = btcCompact.slice(WARMUP_15M).map((b) => b[0]);
    const btcChangeByTime = {};
    for (let i = WARMUP_15M; i < btcCompact.length; i++) {
      btcChangeByTime[btcCompact[i][0]] = ((btcCompact[i][4] - btcCompact[i - 96][4]) / btcCompact[i - 96][4]) * 100;
    }

    meta = { builtAt: new Date().toISOString(), days, startTs, endTs, allSymbols, timeline, btcChangeByTime };
    await fs.writeFile(META_PATH, JSON.stringify(meta), 'utf8');
  }

  // Stage 1b: 15m Perp klines
  const missingKlines = [];
  for (const sym of meta.allSymbols) {
    try { await fs.access(path.join(KLINES_DIR, `${sym}.json`)); } catch { missingKlines.push(sym); }
  }
  console.log(`[Stage 1b] 30d 15m klines: ${meta.allSymbols.length - missingKlines.length}/${meta.allSymbols.length} cached.`);
  if (missingKlines.length) {
    await runPool(
      missingKlines,
      4,
      async (sym) => {
        const raw = await fetch15mRange(`${fBase}/klines`, sym, meta.startTs, meta.endTs);
        await fs.writeFile(path.join(KLINES_DIR, `${sym}.json`), JSON.stringify(toCompact15m(raw)), 'utf8');
        await sleep(90);
      },
      (done, total) => process.stdout.write(`  Stage 1b klines: ${done}/${total}\n`)
    );
  }

  // Stage 2: Load klines & roster
  const allPerpKlines = new Map();
  const timeIdxBySym = new Map();
  const volPrefBySym = new Map();

  for (const sym of meta.allSymbols) {
    let bars;
    try { bars = JSON.parse(await fs.readFile(path.join(KLINES_DIR, `${sym}.json`), 'utf8')); } catch { continue; }
    if (!Array.isArray(bars) || bars.length < WARMUP_15M + 20) continue;
    allPerpKlines.set(sym, bars);
    const m = new Map();
    const pref = new Float64Array(bars.length + 1);
    for (let i = 0; i < bars.length; i++) {
      m.set(bars[i][0], i);
      pref[i + 1] = pref[i] + bars[i][6];
    }
    timeIdxBySym.set(sym, m);
    volPrefBySym.set(sym, pref);
  }

  let rosterByTime = null;
  let rotatingSymbols = null;
  try {
    const r = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
    if (r.days === days && Array.isArray(r.rotatingSymbols) && r.rotatingSymbols.length > 50) {
      rosterByTime = r.rosterByTime;
      rotatingSymbols = r.rotatingSymbols;
      console.log(`[Stage 2] Loaded cached Top-${CONFIG.scanLimit} roster (${rotatingSymbols.length} rotating coins).`);
    }
  } catch {}

  if (!rosterByTime) {
    console.log(`\n[Stage 2] Reconstructing point-in-time Top-${CONFIG.scanLimit} roster across ${meta.timeline.length} x 15m timestamps...`);
    rosterByTime = {};
    const everInTop18 = new Set();
    for (const ts of meta.timeline) {
      const cands = [];
      for (const [sym, bars] of allPerpKlines.entries()) {
        const idx = timeIdxBySym.get(sym).get(ts);
        if (idx === undefined || idx < WARMUP_15M) continue;
        const curClose = bars[idx][4];
        const prevClose = bars[idx - 96][4];
        if (!curClose || !prevClose) continue;
        const chg24h = ((curClose - prevClose) / prevClose) * 100;
        if (Math.abs(chg24h) < CONFIG.minAbs24hChangePct) continue;
        const pref = volPrefBySym.get(sym);
        const vol24h = pref[idx + 1] - pref[idx - 95];
        if (vol24h < CONFIG.min24hQuoteVolume) continue;
        cands.push({ sym, absChg: Math.abs(chg24h) });
      }
      cands.sort((a, b) => b.absChg - a.absChg);
      const top = cands.slice(0, CONFIG.scanLimit).map((c) => c.sym);
      rosterByTime[ts] = top;
      for (const s of top) everInTop18.add(s);
    }
    rotatingSymbols = [...everInTop18];
    await fs.writeFile(ROSTER_PATH, JSON.stringify({ builtAt: new Date().toISOString(), days, rotatingSymbols, rosterByTime }), 'utf8');
  }

  // Stage 3: Enrichment + fast OI/Whale/Retail backfill for existing files missing OI
  const missingFull = [];
  const missingOiOnly = [];
  for (const sym of rotatingSymbols) {
    const p = path.join(ENRICH_DIR, `${sym}.json`);
    try {
      const e = JSON.parse(await fs.readFile(p, 'utf8'));
      if (Object.keys(e.oi1h || {}).length < 50) missingOiOnly.push(sym);
    } catch {
      missingFull.push(sym);
    }
  }
  console.log(`\n[Stage 3] Enrichment: ${rotatingSymbols.length - missingFull.length - missingOiOnly.length}/${rotatingSymbols.length} complete, ${missingOiOnly.length} need OI/Whale/Retail backfill, ${missingFull.length} need full fetch...`);

  if (missingOiOnly.length) {
    await runPool(
      missingOiOnly,
      4,
      async (sym) => {
        const p = path.join(ENRICH_DIR, `${sym}.json`);
        const existing = JSON.parse(await fs.readFile(p, 'utf8'));
        const bars = allPerpKlines.get(sym);
        const firstTs = bars[0][0];
        const lastTs = bars.at(-1)[0];

        const [oiMap, whaleMap, retailMap] = await Promise.all([
          fetchFuturesData1h(`${fDataBase}/openInterestHist`, sym, firstTs, lastTs),
          fetchFuturesData1h(`${fDataBase}/topLongShortPositionRatio`, sym, firstTs, lastTs),
          fetchFuturesData1h(`${fDataBase}/globalLongShortAccountRatio`, sym, firstTs, lastTs)
        ]);

        const oi1h = {};
        for (const [ts, r] of Object.entries(oiMap)) oi1h[ts] = Number(r.sumOpenInterestValue || 0);
        const whale1h = {};
        for (const [ts, r] of Object.entries(whaleMap)) whale1h[ts] = Number(r.longShortRatio || 1.0);
        const retail1h = {};
        for (const [ts, r] of Object.entries(retailMap)) retail1h[ts] = Number((Number(r.longAccount || 0.5) * 100).toFixed(1));

        await fs.writeFile(p, JSON.stringify({ ...existing, oi1h, whale1h, retail1h }), 'utf8');
        await sleep(160);
      },
      (done, total) => process.stdout.write(`  Stage 3 OI/Whale/Retail backfill: ${done}/${total}\n`)
    );
  }

  if (missingFull.length) {
    const spotInfo = await fetchJsonWithRetry(`${sBase}/exchangeInfo`);
    const spotSet = new Set((spotInfo?.symbols || []).filter((s) => s.status === 'TRADING').map((s) => s.symbol));
    await runPool(
      missingFull,
      3,
      async (sym) => {
        const bars = allPerpKlines.get(sym);
        const firstTs = bars[0][0];
        const lastTs = bars.at(-1)[0];
        const [spotRaw, markRaw, indexRaw, fundingRaw] = await Promise.all([
          spotSet.has(sym) ? fetch15mRange(`${sBase}/klines`, sym, firstTs, lastTs) : Promise.resolve([]),
          fetch15mRange(`${fBase}/markPriceKlines`, sym, firstTs, lastTs),
          fetch15mRange(`${fBase}/indexPriceKlines`, sym, firstTs, lastTs, `pair=${sym}&`),
          fetchJsonWithRetry(`${fBase}/fundingRate?symbol=${sym}&startTime=${firstTs}&limit=200`)
        ]);
        await sleep(120);
        const [oiMap, whaleMap, retailMap] = await Promise.all([
          fetchFuturesData1h(`${fDataBase}/openInterestHist`, sym, firstTs, lastTs),
          fetchFuturesData1h(`${fDataBase}/topLongShortPositionRatio`, sym, firstTs, lastTs),
          fetchFuturesData1h(`${fDataBase}/globalLongShortAccountRatio`, sym, firstTs, lastTs)
        ]);
        const spotCompact = toCompact15m(spotRaw);
        const markByTime = {};
        for (const k of markRaw) markByTime[Number(k[0])] = Number(k[4]);
        const indexByTime = {};
        for (const k of indexRaw) indexByTime[Number(k[0])] = Number(k[4]);
        const fundingArr = Array.isArray(fundingRaw)
          ? fundingRaw.map((f) => ({ time: Number(f.fundingTime), rate: Number(f.fundingRate) })).sort((a, b) => a.time - b.time)
          : [];
        const oi1h = {};
        for (const [ts, r] of Object.entries(oiMap)) oi1h[ts] = Number(r.sumOpenInterestValue || 0);
        const whale1h = {};
        for (const [ts, r] of Object.entries(whaleMap)) whale1h[ts] = Number(r.longShortRatio || 1.0);
        const retail1h = {};
        for (const [ts, r] of Object.entries(retailMap)) retail1h[ts] = Number((Number(r.longAccount || 0.5) * 100).toFixed(1));
        await fs.writeFile(
          path.join(ENRICH_DIR, `${sym}.json`),
          JSON.stringify({ spotCompact, markByTime, indexByTime, fundingArr, oi1h, whale1h, retail1h }),
          'utf8'
        );
        await sleep(200);
      },
      (done, total) => process.stdout.write(`  Stage 3 full enrichment: ${done}/${total}\n`)
    );
  }

  // Stage 4: Load enriched data & align replay start to OI availability
  const enrichMap = new Map();
  const cov = { spot: 0, oi: 0, whale: 0, retail: 0, funding: 0, basis: 0 };
  let minOiTsGlobal = Infinity;

  for (const sym of rotatingSymbols) {
    let e;
    try { e = JSON.parse(await fs.readFile(path.join(ENRICH_DIR, `${sym}.json`), 'utf8')); } catch { continue; }
    const spotByTime = new Map();
    for (let i = 0; i < (e.spotCompact || []).length; i++) spotByTime.set(e.spotCompact[i][0], i);
    enrichMap.set(sym, { ...e, spotByTime });

    if ((e.spotCompact || []).length >= 200) cov.spot++;
    const oiKeys = Object.keys(e.oi1h || {}).map(Number);
    if (oiKeys.length >= 100) {
      cov.oi++;
      const firstOi = Math.min(...oiKeys);
      if (firstOi < minOiTsGlobal) minOiTsGlobal = firstOi;
    }
    if (Object.keys(e.whale1h || {}).length >= 100) cov.whale++;
    if (Object.keys(e.retail1h || {}).length >= 100) cov.retail++;
    if ((e.fundingArr || []).length >= 10) cov.funding++;
    if (Object.keys(e.markByTime || {}).length >= 200) cov.basis++;
  }

  // Start replay 4 hours after OI begins so lookbacks (prev1h - 3h) are 100% populated
  const replayStartTs = Number.isFinite(minOiTsGlobal) ? minOiTsGlobal + 4 * 3_600_000 : meta.timeline[0];
  const activeTimeline = meta.timeline.filter((ts) => ts >= replayStartTs);
  console.log(`\n[Stage 4] Replaying ${activeTimeline.length} x 15m bars (${((activeTimeline.at(-1) - activeTimeline[0]) / 86_400_000).toFixed(1)} days) with full 7-layer OI/Whale/Retail data...`);

  function evalSymbolAt15m(sym, ts) {
    const bars = allPerpKlines.get(sym);
    const e = enrichMap.get(sym);
    const idx = timeIdxBySym.get(sym)?.get(ts);
    if (!bars || !e || idx === undefined || idx < WARMUP_15M) return null;

    const b = bars[idx];
    const price = b[4];
    const change24hPct = ((price - bars[idx - 96][4]) / bars[idx - 96][4]) * 100;
    const pref = volPrefBySym.get(sym);
    const quoteVolume24h = pref[idx + 1] - pref[idx - 95];

    const candles = bars.slice(idx - 59, idx + 1).map((c) => ({
      time: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5]
    }));

    const perpCvdSlope = compute15mTakerCvd(bars, idx);
    let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
    const sIdx = e.spotByTime.get(ts);
    if (sIdx !== undefined && sIdx >= 6) spotCvdSlope = compute15mTakerCvd(e.spotCompact, sIdx);

    const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
    const oiUsd = e.oi1h[prev1h] || 0;
    let oiChangePct = 0;
    let oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = e.oi1h[prev1h - 3_600_000] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let k = 1; k <= 3; k++) {
        const v = e.oi1h[prev1h - k * 3_600_000] || 0;
        if (v > peakOi) peakOi = v;
      }
      const last4High = Math.max(...candles.slice(-4).map((c) => c.high));
      const prevHigh = Math.max(...candles.slice(-12, -4).map((c) => c.high));
      oiDivergenceBearish = peakOi > 0 && last4High > prevHigh && oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = e.whale1h[prev1h] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(e.fundingArr, ts);
    const retailLongRatioPct =
      e.retail1h[prev1h] !== undefined
        ? e.retail1h[prev1h]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const markPx = e.markByTime[ts] || price;
    const indexPx = e.indexByTime[ts] || price;
    const perpSpotBasisPct = indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0;
    const btcChg = meta.btcChangeByTime[ts] ?? 0;

    const ev = evaluateToken({
      symbol: sym,
      exchange: 'BINANCE',
      price,
      change24hPct,
      quoteVolume24h,
      candles,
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
      btcRelativeStrengthPct: Number((change24hPct - btcChg).toFixed(2)),
      sectorLaggardAlert: false,
      pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
    });

    return { ev, b, change24hPct, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope, fundingRate, fundingVelocity };
  }

  const configs = [
    { name: '1. VANILLA WALLET A (29d 15m Baseline)', fixLong: false, minOi: 0, capLongs: false, useMain: true, useWatchlist: false, usePostSqueeze: false, dynTp2: false },
    { name: '2. LIVE WALLET B (Fixed STRONG_LONG OI>=10% + 1.8x Long SL)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: false, usePostSqueeze: false, dynTp2: false },
    { name: '3. FIXED STRONG_LONG (No OI gate + 1.8x Long SL)', fixLong: true, minOi: 0, capLongs: true, useMain: true, useWatchlist: false, usePostSqueeze: false, dynTp2: false },
    { name: '4. FULL STACK (Live Wallet B + Watchlist Sniper)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, usePostSqueeze: false, dynTp2: false },
    { name: '5. WATCHLIST SNIPER ONLY (Standalone)', fixLong: false, minOi: 0, capLongs: false, useMain: false, useWatchlist: true, usePostSqueeze: false, dynTp2: false },
    { name: '6. POST-SQUEEZE SHORT ONLY (Dedicated Post-Squeeze Breakdown)', fixLong: false, minOi: 0, capLongs: false, useMain: false, useWatchlist: false, usePostSqueeze: true, dynTp2: false },
    { name: '7. FULL STACK + DYNAMIC TP2 SHORTS (+0.15% extra slippage)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, usePostSqueeze: false, dynTp2: true }
  ];

  const wallets = configs.map((cfg) => ({
    cfg,
    open: new Map(),
    closed: [],
    realizedUsd: 0,
    peakEquity: START_BALANCE,
    maxDd: 0,
    skippedNoMargin: 0,
    perCoinUsd: {}
  }));

  const watchlist = new Map();
  const cooldownUntil = new Map();
  const postSqueezeWl = new Map();
  const postSqueezeCd = new Map();
  let squeezeTrapBars = 0;

  for (let tIdx = 0; tIdx < activeTimeline.length; tIdx++) {
    const ts = activeTimeline[tIdx];
    const top18 = rosterByTime[ts] || [];
    const evalCache = new Map();
    const getEval = (sym) => {
      if (!evalCache.has(sym)) evalCache.set(sym, evalSymbolAt15m(sym, ts));
      return evalCache.get(sym);
    };

    for (const sym of top18) {
      const res = getEval(sym);
      if (!res) continue;
      const code = res.ev.state.code;
      const z = res.ev.metrics?.zScore ?? 0;
      if (code === 'SQUEEZE_TRAP') {
        squeezeTrapBars++;
        if (!postSqueezeWl.has(sym) && (postSqueezeCd.get(sym) || 0) <= ts) {
          postSqueezeWl.set(sym, { armedTs: ts, peakPrice: res.b[2], peakTs: ts, peakOi: res.oiUsd || 0 });
        }
      }
      if (!watchlist.has(sym) && (cooldownUntil.get(sym) || 0) <= ts) {
        if (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (res.change24hPct >= 20 && z >= 2.0)) {
          watchlist.set(sym, { armedTs: ts, peakPrice: res.b[2], peakTs: ts, peakOi: res.oiUsd || 0 });
        }
      }
    }

    // Standard Watchlist Sniper
    const watchlistSignals = [];
    for (const [sym, wl] of [...watchlist.entries()]) {
      if (ts - wl.armedTs > 8 * 60 * 60 * 1000) { watchlist.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      const { ev, b, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope } = r;
      const price = b[4];
      const vwap = ev.metrics?.vwap || 0;
      const z = ev.metrics?.zScore ?? 0;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      if (b[2] > wl.peakPrice) { wl.peakPrice = b[2]; wl.peakTs = ts; }
      if (oiUsd > wl.peakOi) wl.peakOi = oiUsd;
      if (vwap > 0 && price <= vwap) { watchlist.delete(sym); continue; }
      const minsSincePeak = (ts - wl.peakTs) / 60_000;
      const pullbackPct = ((wl.peakPrice - price) / wl.peakPrice) * 100;
      const oiFading = oiChangePct <= -1.0 || (wl.peakOi > 0 && oiUsd < wl.peakOi * 0.985) || oiDivergenceBearish;
      const notVetoed = ev.state.code !== 'SQUEEZE_TRAP' && (!ev.vetoes || ev.vetoes.length === 0);
      if (notVetoed && minsSincePeak >= 15 && pullbackPct >= 1.5 && pullbackPct <= 6.0 && z >= 0.8 && vwap > 0 && price > vwap * 1.015 && spotCvdSlope <= -15 && oiFading) {
        const sl = Number((wl.peakPrice + atr * 0.5).toPrecision(6));
        const slDistPct = ((sl - price) / price) * 100;
        const tp1 = Number(vwap.toPrecision(6));
        const tp1DistPct = ((price - tp1) / price) * 100;
        if (slDistPct >= 1.2 && slDistPct <= 8.0 && tp1DistPct >= 1.5) {
          const tp2 = Number(Math.max(price * 0.7, Math.min(vwap - atr * 1.5, price - (sl - price) * 1.8)).toPrecision(6));
          watchlistSignals.push({ sym, entry: price, sl, tp1, tp2, atr });
          watchlist.delete(sym);
          cooldownUntil.set(sym, ts + 4 * 60 * 60 * 1000);
        }
      }
    }

    // Dedicated Post-Squeeze Breakdown Short (unlocks even while funding is still negative once squeeze dies)
    const postSqueezeSignals = [];
    for (const [sym, ps] of [...postSqueezeWl.entries()]) {
      if (ts - ps.armedTs > 12 * 60 * 60 * 1000) { postSqueezeWl.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      const { ev, b, oiUsd, oiChangePct, spotCvdSlope, fundingVelocity } = r;
      const price = b[4];
      const vwap = ev.metrics?.vwap || 0;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      const struct = ev.metrics?.structure || {};
      if (b[2] > ps.peakPrice) { ps.peakPrice = b[2]; ps.peakTs = ts; }
      if (oiUsd > ps.peakOi) ps.peakOi = oiUsd;
      if (vwap > 0 && price <= vwap) { postSqueezeWl.delete(sym); continue; }
      const minsSincePeak = (ts - ps.peakTs) / 60_000;
      const pullbackPct = ((ps.peakPrice - price) / ps.peakPrice) * 100;
      const oiUnwound = (ps.peakOi > 0 && oiUsd <= ps.peakOi * 0.95) || oiChangePct <= -3.0;
      const fundingStabilized = fundingVelocity >= 0 || ev.state.code !== 'SQUEEZE_TRAP';
      const structCracked = Boolean(struct.chochBearish || struct.bosBearish);
      if (minsSincePeak >= 30 && pullbackPct >= 1.5 && pullbackPct <= 8.0 && vwap > 0 && price > vwap * 1.015 && spotCvdSlope <= -15 && oiUnwound && fundingStabilized && structCracked) {
        const sl = Number((ps.peakPrice + atr * 0.5).toPrecision(6));
        const slDistPct = ((sl - price) / price) * 100;
        const tp1 = Number(vwap.toPrecision(6));
        const tp1DistPct = ((price - tp1) / price) * 100;
        if (slDistPct >= 1.2 && slDistPct <= 9.0 && tp1DistPct >= 1.5) {
          const tp2 = Number(Math.max(price * 0.7, Math.min(vwap - atr * 1.5, price - (sl - price) * 1.8)).toPrecision(6));
          postSqueezeSignals.push({ sym, entry: price, sl, tp1, tp2, atr });
          postSqueezeWl.delete(sym);
          postSqueezeCd.set(sym, ts + 6 * 60 * 60 * 1000);
        }
      }
    }

    for (const w of wallets) {
      // 1. Grade open trades
      for (const [sym, tr] of [...w.open.entries()]) {
        const bars = allPerpKlines.get(sym);
        const idx = timeIdxBySym.get(sym)?.get(ts);
        if (!bars || idx === undefined) continue;
        const b = bars[idx];
        const isShort = tr.dir === 'SHORT';
        tr.bars++;
        tr.lastPrice = b[4];
        if (isShort && b[3] < tr.minLow) tr.minLow = b[3];

        const slHit = isShort ? b[2] >= tr.sl : b[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b[3] <= tr.tp1 : b[2] >= tr.tp1);
        const useFixedTp2 = !isShort || !w.cfg.dynTp2;
        const tp2Hit = useFixedTp2 && (isShort ? b[3] <= tr.tp2 : b[2] >= tr.tp2);

        let exitPrice = null;
        let exitReason = null;
        let extraSlip = 0;

        if (slHit) {
          exitPrice = tr.sl;
          exitReason = tr.tp1Done ? (tr.trailed ? 'DYN_TRAIL' : 'BE_STOP') : 'HARD_SL';
          if (tr.trailed) extraSlip = 0.15;
        } else if (tp2Hit) {
          exitPrice = tr.tp2;
          exitReason = 'TP2_HIT';
        } else {
          if (tp1Hit) {
            tr.tp1Done = true;
            tr.sl = tr.entry;
          }
          if (isShort && tr.tp1Done && w.cfg.dynTp2) {
            const candSl = tr.minLow + tr.atr * 1.5;
            if (candSl < tr.sl && candSl > b[4]) {
              tr.sl = candSl;
              tr.trailed = true;
            }
            if (((tr.entry - b[4]) / tr.entry) * 100 >= 1.5) {
              const evRes = getEval(sym);
              if (evRes) {
                const lc = evRes.ev.state.code;
                if (lc === 'SQUEEZE_TRAP' || lc === 'CAPITULATION_FLIP' || lc === 'STRONG_LONG' || evRes.spotCvdSlope >= 15) {
                  exitPrice = b[4];
                  exitReason = 'DYN_HARVEST';
                  extraSlip = 0.15;
                }
              }
            }
          }
          if (exitPrice === null && tr.bars >= MAX_HOLD_15M) {
            exitPrice = b[4];
            exitReason = 'TIME_EXIT';
          }
        }

        if (exitPrice !== null) {
          const gross = tr.tp1Done
            ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * TP1_SCALE_OUT_PCT +
              calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
            : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          const net = Number((gross - feePct - extraSlip).toFixed(3));
          const usd = Number(((net / 100) * NOTIONAL_USD).toFixed(2));
          w.realizedUsd = Number((w.realizedUsd + usd).toFixed(2));
          w.closed.push({ symbol: sym, state: tr.state, dir: tr.dir, exitReason, net, usd });
          w.perCoinUsd[sym] = Number(((w.perCoinUsd[sym] || 0) + usd).toFixed(2));
          w.open.delete(sym);
        }
      }

      // 2a. Watchlist Sniper entries
      if (w.cfg.useWatchlist) {
        for (const sig of watchlistSignals) {
          if (w.open.has(sig.sym)) continue;
          if (START_BALANCE + w.realizedUsd - w.open.size * MARGIN_USD < MARGIN_USD) { w.skippedNoMargin++; continue; }
          w.open.set(sig.sym, { state: 'WATCHLIST_SHORT', dir: 'SHORT', entry: sig.entry, lastPrice: sig.entry, minLow: sig.entry, sl: sig.sl, tp1: sig.tp1, tp2: sig.tp2, atr: sig.atr, tp1Done: false, trailed: false, bars: 0 });
        }
      }

      // 2b. Post-Squeeze Short entries
      if (w.cfg.usePostSqueeze) {
        for (const sig of postSqueezeSignals) {
          if (w.open.has(sig.sym)) continue;
          if (START_BALANCE + w.realizedUsd - w.open.size * MARGIN_USD < MARGIN_USD) { w.skippedNoMargin++; continue; }
          w.open.set(sig.sym, { state: 'POST_SQUEEZE_SHORT', dir: 'SHORT', entry: sig.entry, lastPrice: sig.entry, minLow: sig.entry, sl: sig.sl, tp1: sig.tp1, tp2: sig.tp2, atr: sig.atr, tp1Done: false, trailed: false, bars: 0 });
        }
      }

      // 2c. Main entries
      if (w.cfg.useMain) {
        for (const sym of top18) {
          if (w.open.has(sym)) continue;
          const res = getEval(sym);
          if (!res) continue;
          const { ev, b, oiChangePct, spotCvdSlope, fundingRate } = res;
          const code = ev.state.code;
          if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
          if (w.cfg.fixLong && code === 'STRONG_LONG') {
            const z = ev.metrics?.zScore ?? 0;
            if (spotCvdSlope >= 90 || z < 1.0 || fundingRate > 0.0001 || (w.cfg.minOi > 0 && oiChangePct < w.cfg.minOi)) continue;
          }
          if (START_BALANCE + w.realizedUsd - w.open.size * MARGIN_USD < MARGIN_USD) { w.skippedNoMargin++; continue; }
          const dir = ev.tradePlan.direction;
          const atr = ev.metrics?.volRegime?.atr || b[4] * 0.015;
          let sl = ev.tradePlan.stopLoss;
          if (w.cfg.capLongs && dir === 'LONG') sl = Math.max(sl, b[4] - atr * 1.8);
          w.open.set(sym, { state: code, dir, entry: b[4], lastPrice: b[4], minLow: b[4], sl, tp1: ev.tradePlan.tp1, tp2: ev.tradePlan.tp2, atr, tp1Done: false, trailed: false, bars: 0 });
        }
      }

      let uUsd = 0;
      for (const t of w.open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
            calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += (raw / 100) * NOTIONAL_USD;
      }
      const eq = Number((START_BALANCE + w.realizedUsd + uUsd).toFixed(2));
      if (eq > w.peakEquity) w.peakEquity = eq;
      const dd = w.peakEquity > 0 ? ((w.peakEquity - eq) / w.peakEquity) * 100 : 0;
      if (dd > w.maxDd) w.maxDd = Number(dd.toFixed(2));
    }
  }

  console.log('\n=== 29-DAY FULL-ENGINE COVERAGE (ALL 516 BINANCE PERPS) ===');
  console.log({
    window: `${new Date(activeTimeline[0]).toISOString().slice(0, 16)}Z -> ${new Date(activeTimeline.at(-1)).toISOString().slice(0, 16)}Z`,
    totalPerpsScreened: allPerpKlines.size,
    uniqueTop18CoinsEnriched: enrichMap.size,
    bars15mReplayed: activeTimeline.length,
    realSpotTakerCVD: `${cov.spot}/${enrichMap.size}`,
    realOpenInterest1h: `${cov.oi}/${enrichMap.size}`,
    realWhaleRatio1h: `${cov.whale}/${enrichMap.size}`,
    realRetailRatio1h: `${cov.retail}/${enrichMap.size}`,
    realFundingHistory: `${cov.funding}/${enrichMap.size}`,
    realPerpSpotBasis: `${cov.basis}/${enrichMap.size}`,
    squeezeTrapBarsVetoed: squeezeTrapBars
  });

  console.log('\n=== 29-DAY 15M FULL-ENGINE BENCHMARK RESULTS ===');
  for (const w of wallets) {
    const wins = w.closed.filter((t) => t.net > 0);
    const losses = w.closed.filter((t) => t.net <= 0);
    const gw = wins.reduce((s, t) => s + t.net, 0);
    const gl = Math.abs(losses.reduce((s, t) => s + t.net, 0));
    let uUsd = 0;
    for (const t of w.open.values()) {
      const raw = t.tp1Done
        ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
      uUsd += (raw / 100) * NOTIONAL_USD;
    }
    const endEq = Number((START_BALANCE + w.realizedUsd + uUsd).toFixed(2));
    const byState = {};
    for (const t of w.closed) {
      if (!byState[t.state]) byState[t.state] = { n: 0, w: 0, usd: 0 };
      byState[t.state].n++;
      if (t.net > 0) byState[t.state].w++;
      byState[t.state].usd = Number((byState[t.state].usd + t.usd).toFixed(2));
    }
    for (const k of Object.keys(byState)) byState[k].wr = Number(((byState[k].w / byState[k].n) * 100).toFixed(1));
    console.log(JSON.stringify({
      name: w.cfg.name,
      closed: w.closed.length,
      wr: Number(((wins.length / Math.max(1, w.closed.length)) * 100).toFixed(1)),
      pf: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      endingEquity: endEq,
      retPct: Number((((endEq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDd: w.maxDd,
      byState
    }));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
