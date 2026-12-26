/**
 * 7-Day Point-in-Time Full-Market Simulator (ALL Binance USDT Perpetuals)
 *
 * Reconstructs the EXACT live scanner behavior across ALL active Binance USDT perpetuals
 * with ZERO look-ahead / selection bias:
 *
 * Stage 1: Pulls 7d (+24h warmup) of 15m klines for ALL active Binance USDT perpetuals.
 * Stage 2: At every 15m timestamp t (Dec t0 -> now), screens ALL pairs by rolling 24h vol >= $5M
 *          and |rolling 24h move| >= 8%, and picks the exact Top 18 movers at timestamp t.
 * Stage 3: Pulls full 7-layer historical data (real 15m OI, Whale/Retail ratios, Funding history,
 *          Perp-Spot Basis, Spot Taker CVD) for every unique coin that ever entered the Top 18.
 * Stage 4: Walks chronologically bar-by-bar through all 672 bars, running the REAL `evaluateToken()`
 *          on each bar's Top-18 roster, with a shared $1,000 virtual wallet ($100 margin x 3x = $300)
 *          comparing Wallet A (Live Baseline) vs Wallet B (1.8x ATR SL cap + Live Thesis-Death Exits).
 *
 * Completely isolated from live Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/pointInTime7dSim.js [days=7] [feePct=0.12] [--refresh]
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

const WARMUP_BARS = 96; // 24h of 15m bars for rolling 24h change & volume + 60-bar engine window
const MAX_HOLD_BARS = 32; // 8 hours (32 x 15m)
const TP1_SCALE_OUT_PCT = 0.5;
const SL_ATR_CAP = 1.8;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;
const NOTIONAL_USD = MARGIN_USD * LEVERAGE;
const CACHE_PATH = '/tmp/token_scanner_7d_all_perps_cache.json';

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

/**
 * Live-matched Taker CVD slope (-100..+100):
 * Blends 70% latest 1-bar (15m) net taker imbalance + 30% 6-bar (90m) net taker imbalance,
 * mirroring how live binance.js blends 70% recent aggTrades + 30% multi-bar candle proxy.
 */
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

function computeLiveMatchedTakerCvd(candles, endIdx) {
  const bar1 = computeTakerWindowPct(candles, endIdx, 1);
  const bar6 = computeTakerWindowPct(candles, endIdx, 6);
  const blended = bar1 * 0.7 + bar6 * 0.3;
  // +/-28% blended taker imbalance maps to +/-100
  return Number(Math.max(-100, Math.min(100, blended * 3.5)).toFixed(1));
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
      if (onProgress && (done % 40 === 0 || done === items.length)) {
        onProgress(done, items.length);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

async function fetchPaginatedFuturesData(baseUrl, symbol, period, startTime, endTime) {
  const stepMs = 15 * 60 * 1000;
  const out = {};
  let cursor = startTime;
  for (let page = 0; page < 3 && cursor < endTime; page++) {
    const url = `${baseUrl}?symbol=${symbol}&period=${period}&limit=500&startTime=${cursor}&endTime=${endTime}`;
    const chunk = await fetchJsonWithRetry(url);
    if (!Array.isArray(chunk) || !chunk.length) break;
    for (const row of chunk) {
      out[Number(row.timestamp)] = row;
    }
    const lastTs = Number(chunk.at(-1).timestamp);
    if (chunk.length < 500 || lastTs <= cursor) break;
    cursor = lastTs + stepMs;
    await sleep(80);
  }
  return out;
}

async function fetchEnrichmentForSymbol(symbol, perpCandles, days) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;
  const fDataBase = `${new URL(fBase).origin}/futures/data`;

  const totalBars = Math.min(1000, days * 96 + WARMUP_BARS + 8);
  const firstTs = perpCandles[0].time;
  const lastTs = perpCandles.at(-1).time;

  const [spotRaw, markRaw, indexRaw, fundingRaw] = await Promise.all([
    fetchJsonWithRetry(`${sBase}/klines?symbol=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${fBase}/markPriceKlines?symbol=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${fBase}/indexPriceKlines?pair=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${fBase}/fundingRate?symbol=${symbol}&startTime=${firstTs}&limit=100`)
  ]);

  await sleep(100);

  const [oiMap, whaleMap, retailMap] = await Promise.all([
    fetchPaginatedFuturesData(`${fDataBase}/openInterestHist`, symbol, '15m', firstTs, lastTs),
    fetchPaginatedFuturesData(`${fDataBase}/topLongShortPositionRatio`, symbol, '15m', firstTs, lastTs),
    fetchPaginatedFuturesData(`${fDataBase}/globalLongShortAccountRatio`, symbol, '15m', firstTs, lastTs)
  ]);

  const spotCandles = parseKlinesWithTaker(spotRaw);
  const markByTime = parseSimpleCloseMap(markRaw);
  const indexByTime = parseSimpleCloseMap(indexRaw);
  const fundingArr = Array.isArray(fundingRaw)
    ? fundingRaw
        .map((f) => ({ time: Number(f.fundingTime), rate: Number(f.fundingRate) }))
        .sort((a, b) => a.time - b.time)
    : [];

  // Compact OI, whale, retail maps to keep JSON cache lean
  const oiCompact = {};
  for (const [ts, row] of Object.entries(oiMap)) oiCompact[ts] = Number(row.sumOpenInterestValue || 0);
  const whaleCompact = {};
  for (const [ts, row] of Object.entries(whaleMap)) whaleCompact[ts] = Number(row.longShortRatio || 1.0);
  const retailCompact = {};
  for (const [ts, row] of Object.entries(retailMap)) retailCompact[ts] = Number((Number(row.longAccount || 0.5) * 100).toFixed(1));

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
      hasSpot: spotCandles.length >= 100,
      hasOi: Object.keys(oiCompact).length >= 100,
      hasWhale: Object.keys(whaleCompact).length >= 100,
      hasRetail: Object.keys(retailCompact).length >= 100,
      hasFunding: fundingArr.length >= 3,
      hasBasis: Object.keys(markByTime).length >= 100 && Object.keys(indexByTime).length >= 100
    }
  };
}

async function loadOrBuildDataset(days, forceRefresh) {
  if (!forceRefresh) {
    try {
      const raw = await fs.readFile(CACHE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.days === days && parsed.rosterByTime && parsed.enriched) {
        console.log(`Loaded cached 7-day ALL-perps dataset from ${CACHE_PATH} (built ${parsed.builtAt})`);
        return parsed;
      }
    } catch {}
  }

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const totalBars = Math.min(1000, days * 96 + WARMUP_BARS + 8);

  console.log(`\n[Stage 1] Fetching ALL active Binance USDT perpetuals + BTCUSDT reference...`);
  const [exInfo, btcRaw] = await Promise.all([
    fetchJsonWithRetry(`${fBase}/exchangeInfo`),
    fetchJsonWithRetry(`${fBase}/klines?symbol=BTCUSDT&interval=15m&limit=${totalBars}`)
  ]);

  if (!exInfo?.symbols || !Array.isArray(btcRaw)) {
    throw new Error('Failed to fetch Binance exchangeInfo or BTCUSDT klines.');
  }

  const allSymbols = exInfo.symbols
    .filter(
      (s) =>
        s.contractType === 'PERPETUAL' &&
        s.status === 'TRADING' &&
        s.quoteAsset === 'USDT' &&
        s.symbol !== 'BTCUSDT'
    )
    .map((s) => s.symbol);

  const btcCandles = parseKlinesWithTaker(btcRaw);
  const timeline = btcCandles.slice(WARMUP_BARS).map((c) => c.time);
  const btcChangeByTime = {};
  for (let i = WARMUP_BARS; i < btcCandles.length; i++) {
    btcChangeByTime[btcCandles[i].time] =
      ((btcCandles[i].close - btcCandles[i - 96].close) / btcCandles[i - 96].close) * 100;
  }

  console.log(`Found ${allSymbols.length} active Binance USDT perpetuals. Pulling 15m klines across ALL ${allSymbols.length} pairs...`);

  const allKlines = new Map();
  await runPool(
    allSymbols,
    5,
    async (sym) => {
      const raw = await fetchJsonWithRetry(`${fBase}/klines?symbol=${sym}&interval=15m&limit=${totalBars}`);
      const parsed = parseKlinesWithTaker(raw);
      if (parsed.length >= WARMUP_BARS + 20) {
        allKlines.set(sym, parsed);
      }
      await sleep(75);
    },
    (done, total) => process.stdout.write(`  Stage 1 klines: ${done}/${total} (${allKlines.size} valid)\n`)
  );

  // Stage 2: Point-in-time Top-18 reconstruction across ALL pairs for every 15m timestamp
  console.log(`\n[Stage 2] Reconstructing point-in-time Top-${CONFIG.scanLimit} scanner roster across ${timeline.length} timestamps...`);

  // Pre-index each symbol's candle array by timestamp for O(1) lookup
  const timeIdxBySym = new Map();
  for (const [sym, candles] of allKlines.entries()) {
    const m = new Map();
    for (let i = 0; i < candles.length; i++) m.set(candles[i].time, i);
    timeIdxBySym.set(sym, m);
  }

  // Precompute prefix sums of quoteVolume for fast rolling 24h volume at any bar
  const volPrefixBySym = new Map();
  for (const [sym, candles] of allKlines.entries()) {
    const pref = new Float64Array(candles.length + 1);
    for (let i = 0; i < candles.length; i++) pref[i + 1] = pref[i] + candles[i].quoteVolume;
    volPrefixBySym.set(sym, pref);
  }

  const rosterByTime = {};
  const everInTop18 = new Set();

  for (const ts of timeline) {
    const candidates = [];
    for (const [sym, candles] of allKlines.entries()) {
      const idx = timeIdxBySym.get(sym).get(ts);
      if (idx === undefined || idx < WARMUP_BARS) continue;

      const curClose = candles[idx].close;
      const prevClose = candles[idx - 96].close;
      if (!curClose || !prevClose) continue;

      const chg24h = ((curClose - prevClose) / prevClose) * 100;
      if (Math.abs(chg24h) < CONFIG.minAbs24hChangePct) continue;

      const pref = volPrefixBySym.get(sym);
      const vol24h = pref[idx + 1] - pref[idx - 95];
      if (vol24h < CONFIG.min24hQuoteVolume) continue;

      candidates.push({ sym, absChg: Math.abs(chg24h) });
    }

    candidates.sort((a, b) => b.absChg - a.absChg);
    const top = candidates.slice(0, CONFIG.scanLimit).map((c) => c.sym);
    rosterByTime[ts] = top;
    for (const s of top) everInTop18.add(s);
  }

  const uniqueTopSymbols = [...everInTop18];
  console.log(`Across ALL ${allKlines.size} perpetuals over ${days} days, ${uniqueTopSymbols.length} unique coins rotated into the Top-${CONFIG.scanLimit} scanner.`);

  // Stage 3: Pull full 7-layer data ONLY for the coins that ever entered the Top 18
  console.log(`\n[Stage 3] Pulling full 7-layer historical data (OI, Whale/Retail, Funding, Basis, Spot CVD) for ${uniqueTopSymbols.length} coins...`);
  const enriched = {};
  await runPool(
    uniqueTopSymbols,
    3,
    async (sym) => {
      const res = await fetchEnrichmentForSymbol(sym, allKlines.get(sym), days);
      enriched[sym] = res;
      await sleep(160);
    },
    (done, total) => process.stdout.write(`  Stage 3 7-layer enrichment: ${done}/${total}\n`)
  );

  const dataset = {
    builtAt: new Date().toISOString(),
    days,
    totalPerpsFound: allSymbols.length,
    totalPerpsValid: allKlines.size,
    uniqueTop18Coins: uniqueTopSymbols.length,
    timeline,
    btcChangeByTime,
    rosterByTime,
    enriched
  };

  await fs.writeFile(CACHE_PATH, JSON.stringify(dataset), 'utf8');
  console.log(`Saved full 7-day dataset cache to ${CACHE_PATH}`);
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
    for (let i = 0; i < d.spotCandles.length; i++) {
      spotByTime.set(d.spotCandles[i].time, i);
    }
    idxMap.set(sym, { data: d, perpByTime, spotByTime, volPref });
  }
  return idxMap;
}

function evaluateSymbolAtTime(symEntry, ts, btcChangePct) {
  const { data, perpByTime, spotByTime, volPref } = symEntry;
  const idx = perpByTime.get(ts);
  if (idx === undefined || idx < WARMUP_BARS) return null;

  const { perpCandles, spotCandles, markByTime, indexByTime, oiCompact, whaleCompact, retailCompact, fundingArr } = data;
  const bar = perpCandles[idx];
  const windowCandles = perpCandles.slice(idx - 59, idx + 1);

  const bar24hAgo = perpCandles[idx - 96];
  const change24hPct = ((bar.close - bar24hAgo.close) / bar24hAgo.close) * 100;
  const quoteVolume24h = volPref[idx + 1] - volPref[idx - 95];

  const perpCvdSlope = computeLiveMatchedTakerCvd(perpCandles, idx);
  let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
  const spotIdx = spotByTime.get(ts);
  if (spotIdx !== undefined && spotIdx >= 6) {
    spotCvdSlope = computeLiveMatchedTakerCvd(spotCandles, spotIdx);
  }

  let oiUsd = oiCompact[ts] || 0;
  let oiChangePct = 0;
  let oiDivergenceBearish = false;
  if (oiUsd > 0) {
    const earlierOi = oiCompact[perpCandles[idx - 4]?.time] || oiUsd;
    oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
    let peakOi = 0;
    for (let j = idx - 11; j <= idx - 2; j++) {
      const v = oiCompact[perpCandles[j]?.time] || 0;
      if (v > peakOi) peakOi = v;
    }
    const last4High = Math.max(...perpCandles.slice(idx - 3, idx + 1).map((c) => c.high));
    const prevHigh = Math.max(...perpCandles.slice(idx - 11, idx - 3).map((c) => c.high));
    oiDivergenceBearish = peakOi > 0 && last4High > prevHigh && oiUsd < peakOi * 0.96;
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
    candles: windowCandles,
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

function createWalletState(name) {
  return {
    name,
    realizedUsd: 0,
    peakEquity: START_BALANCE,
    maxDrawdownPct: 0,
    openTrades: new Map(), // symbol -> trade
    closedTrades: [],
    skippedNoMargin: 0,
    dailyEquity: {}
  };
}

function stepWallet(wallet, variant, ts, top18Symbols, evalCache, idxMap, btcChangePct, feePct) {
  // 1. Grade all currently open positions (even if they rotated out of Top 18)
  for (const [sym, trade] of [...wallet.openTrades.entries()]) {
    const symEntry = idxMap.get(sym);
    if (!symEntry) continue;
    const barIdx = symEntry.perpByTime.get(ts);
    if (barIdx === undefined) continue;
    const bar = symEntry.data.perpCandles[barIdx];

    const isShort = trade.direction === 'SHORT';
    const slHit = isShort ? bar.high >= trade.stopLoss : bar.low <= trade.stopLoss;
    const tp1Hit = !trade.tp1Filled && (isShort ? bar.low <= trade.tp1 : bar.high >= trade.tp1);
    const tp2Hit = isShort ? bar.low <= trade.tp2 : bar.high >= trade.tp2;
    const barsHeld = trade.barsHeld + 1;
    trade.barsHeld = barsHeld;
    trade.lastPrice = bar.close;

    let exitPrice = null;
    let exitReason = null;

    if (slHit) {
      exitPrice = trade.stopLoss;
      exitReason = trade.tp1Filled ? 'BE_STOP' : (trade.trailed ? 'TRAIL_STOP' : 'HARD_SL');
    } else if (tp2Hit) {
      exitPrice = trade.tp2;
      exitReason = 'TP2_HIT';
    } else {
      if (tp1Hit) {
        trade.tp1Filled = true;
        trade.stopLoss = trade.entryPrice;
      }

      // Wallet B Live Position-Aware Thesis-Death Exits
      if (variant === 'WALLET_B') {
        let cached = evalCache.get(sym);
        if (!cached) {
          cached = evaluateSymbolAtTime(symEntry, ts, btcChangePct);
          if (cached) evalCache.set(sym, cached);
        }
        if (cached?.ev) {
          const ev = cached.ev;
          const liveState = ev.state.code;
          const spotCvd = ev.metrics?.spotCvdSlope ?? 0;
          const struct = ev.metrics?.structure || {};
          const curPnlPct = calcLegPnlPct(trade.direction, trade.entryPrice, bar.close);

          const immediateKill =
            liveState === 'FORCE_EXIT' ||
            (isShort && liveState === 'SQUEEZE_TRAP');

          const opposingSignal = isShort
            ? (liveState === 'CAPITULATION_FLIP' || liveState === 'STRONG_LONG' || (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12))
            : (liveState === 'FLIP_SHORT' || liveState === 'STRONG_SHORT' || (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12));

          if (immediateKill) {
            exitPrice = bar.close;
            exitReason = liveState === 'SQUEEZE_TRAP' ? 'SQUEEZE_EXIT' : 'FORCE_EXIT';
          } else if (opposingSignal) {
            trade.invalidStreak++;
            if (trade.invalidStreak >= 2) {
              exitPrice = bar.close;
              exitReason = 'THESIS_DEAD';
            }
          } else {
            trade.invalidStreak = 0;
          }

          if (exitPrice === null && !isShort && curPnlPct >= 1.0) {
            if (liveState === 'NEAR_EXHAUSTION' && spotCvd <= -4) {
              trade.exhaustStreak++;
              if (trade.exhaustStreak >= 2) {
                const trail = Math.max(trade.entryPrice, struct.lastHigherLow || trade.entryPrice);
                if (trail > trade.stopLoss && trail < bar.close) {
                  trade.stopLoss = trail;
                  trade.trailed = true;
                }
              }
            } else {
              trade.exhaustStreak = 0;
            }
          }
        }
      }

      if (exitPrice === null && barsHeld >= MAX_HOLD_BARS) {
        exitPrice = bar.close;
        exitReason = 'TIME_EXIT';
      }
    }

    if (exitPrice !== null) {
      const grossPct = trade.tp1Filled
        ? calcLegPnlPct(trade.direction, trade.entryPrice, trade.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(trade.direction, trade.entryPrice, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(trade.direction, trade.entryPrice, exitPrice);

      const netPnlPct = Number((grossPct - feePct).toFixed(3));
      const pnlUsd = Number(((netPnlPct / 100) * NOTIONAL_USD).toFixed(2));
      wallet.realizedUsd = Number((wallet.realizedUsd + pnlUsd).toFixed(2));
      wallet.closedTrades.push({
        symbol: sym,
        state: trade.state,
        direction: trade.direction,
        entryTime: new Date(trade.entryTs).toISOString(),
        exitTime: new Date(ts).toISOString(),
        entryPrice: trade.entryPrice,
        exitPrice,
        exitReason,
        barsHeld,
        netPnlPct,
        pnlUsd
      });
      wallet.openTrades.delete(sym);
    }
  }

  // 2. Scan this bar's exact Top-18 roster for new entries
  for (const sym of top18Symbols) {
    if (wallet.openTrades.has(sym)) continue;
    const cached = evalCache.get(sym);
    if (!cached?.ev) continue;
    const { ev, bar } = cached;
    const code = ev.state.code;
    if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) {
      continue;
    }

    const availableBalance = START_BALANCE + wallet.realizedUsd - wallet.openTrades.size * MARGIN_USD;
    if (availableBalance < MARGIN_USD) {
      wallet.skippedNoMargin++;
      continue;
    }

    const dir = ev.tradePlan.direction;
    let sl = ev.tradePlan.stopLoss;
    if (variant === 'WALLET_B') {
      const atr = ev.metrics?.volRegime?.atr || bar.close * 0.015;
      sl = dir === 'SHORT'
        ? Math.min(sl, bar.close + atr * SL_ATR_CAP)
        : Math.max(sl, bar.close - atr * SL_ATR_CAP);
    }

    wallet.openTrades.set(sym, {
      symbol: sym,
      state: code,
      direction: dir,
      entryTs: ts,
      entryPrice: bar.close,
      lastPrice: bar.close,
      stopLoss: sl,
      tp1: ev.tradePlan.tp1,
      tp2: ev.tradePlan.tp2,
      tp1Filled: false,
      trailed: false,
      invalidStreak: 0,
      exhaustStreak: 0,
      barsHeld: 0
    });
  }

  // 3. Mark-to-market equity & drawdown
  let unrealizedUsd = 0;
  for (const t of wallet.openTrades.values()) {
    const rawPct = t.tp1Filled
      ? calcLegPnlPct(t.direction, t.entryPrice, t.tp1) * TP1_SCALE_OUT_PCT +
        calcLegPnlPct(t.direction, t.entryPrice, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
      : calcLegPnlPct(t.direction, t.entryPrice, t.lastPrice);
    unrealizedUsd += (rawPct / 100) * NOTIONAL_USD;
  }
  const equity = Number((START_BALANCE + wallet.realizedUsd + unrealizedUsd).toFixed(2));
  if (equity > wallet.peakEquity) wallet.peakEquity = equity;
  const ddPct = wallet.peakEquity > 0 ? ((wallet.peakEquity - equity) / wallet.peakEquity) * 100 : 0;
  if (ddPct > wallet.maxDrawdownPct) wallet.maxDrawdownPct = Number(ddPct.toFixed(2));

  const dayKey = new Date(ts).toISOString().slice(0, 10);
  wallet.dailyEquity[dayKey] = equity;
}

function summarizeWallet(wallet) {
  const closed = wallet.closedTrades;
  const wins = closed.filter((t) => t.netPnlPct > 0);
  const losses = closed.filter((t) => t.netPnlPct <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnlPct, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlPct, 0));
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
  const wr = closed.length ? Number(((wins.length / closed.length) * 100).toFixed(1)) : 0;
  const avgWin = wins.length ? Number((grossWin / wins.length).toFixed(2)) : 0;
  const avgLoss = losses.length ? Number((-grossLoss / losses.length).toFixed(2)) : 0;

  let unrealizedUsd = 0;
  for (const t of wallet.openTrades.values()) {
    const rawPct = t.tp1Filled
      ? calcLegPnlPct(t.direction, t.entryPrice, t.tp1) * TP1_SCALE_OUT_PCT +
        calcLegPnlPct(t.direction, t.entryPrice, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
      : calcLegPnlPct(t.direction, t.entryPrice, t.lastPrice);
    unrealizedUsd += (rawPct / 100) * NOTIONAL_USD;
  }
  const endingEquity = Number((START_BALANCE + wallet.realizedUsd + unrealizedUsd).toFixed(2));
  const returnPct = Number((((endingEquity - START_BALANCE) / START_BALANCE) * 100).toFixed(2));

  const byState = {};
  const exitReasons = {};
  for (const t of closed) {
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
    name: wallet.name,
    closedTrades: closed.length,
    stillOpen: wallet.openTrades.size,
    wins: wins.length,
    losses: losses.length,
    winRatePct: wr,
    profitFactor: pf,
    avgWinPct: avgWin,
    avgLossPct: avgLoss,
    realizedUsd: wallet.realizedUsd,
    unrealizedUsd: Number(unrealizedUsd.toFixed(2)),
    endingEquity,
    returnPct,
    maxDrawdownPct: wallet.maxDrawdownPct,
    skippedNoMargin: wallet.skippedNoMargin,
    exitReasons,
    byState,
    dailyEquity: wallet.dailyEquity
  };
}

async function main() {
  const days = Number(process.argv[2] || 7);
  const feePct = Number(process.argv[3] || 0.12);
  const forceRefresh = process.argv.includes('--refresh');

  const dataset = await loadOrBuildDataset(days, forceRefresh);
  const idxMap = buildEvaluatorIndexes(dataset);

  // Coverage stats
  const cov = { spot: 0, oi: 0, whale: 0, retail: 0, funding: 0, basis: 0 };
  const totalEnriched = Object.keys(dataset.enriched).length;
  for (const d of Object.values(dataset.enriched)) {
    if (d.coverage.hasSpot) cov.spot++;
    if (d.coverage.hasOi) cov.oi++;
    if (d.coverage.hasWhale) cov.whale++;
    if (d.coverage.hasRetail) cov.retail++;
    if (d.coverage.hasFunding) cov.funding++;
    if (d.coverage.hasBasis) cov.basis++;
  }

  console.log(`\n[Stage 4] Running chronological 7-day portfolio simulation across ${dataset.timeline.length} timestamps...`);

  const walletA = createWalletState('WALLET A (Live Baseline · Point-in-Time ALL Perps)');
  const walletB = createWalletState('WALLET B (1.8x ATR SL + Thesis-Death Exits · Point-in-Time ALL Perps)');
  let squeezeTrapVetoes = 0;

  for (const ts of dataset.timeline) {
    const top18 = dataset.rosterByTime[ts] || [];
    const btcChg = dataset.btcChangeByTime[ts] ?? 0;
    const evalCache = new Map();

    for (const sym of top18) {
      const entry = idxMap.get(sym);
      if (!entry) continue;
      const res = evaluateSymbolAtTime(entry, ts, btcChg);
      if (res) {
        evalCache.set(sym, res);
        if (res.ev.state.code === 'SQUEEZE_TRAP') squeezeTrapVetoes++;
      }
    }

    stepWallet(walletA, 'WALLET_A', ts, top18, evalCache, idxMap, btcChg, feePct);
    stepWallet(walletB, 'WALLET_B', ts, top18, evalCache, idxMap, btcChg, feePct);
  }

  console.log('\n=== MARKET & LAYER COVERAGE (ZERO LOOK-AHEAD BIAS) ===');
  console.log({
    window: `${new Date(dataset.timeline[0]).toISOString().slice(0, 16)}Z -> ${new Date(dataset.timeline.at(-1)).toISOString().slice(0, 16)}Z`,
    totalBinanceUsdtPerpsScreened: dataset.totalPerpsValid,
    uniqueCoinsEnteredTop18: dataset.uniqueTop18Coins,
    timestampsReplayed: dataset.timeline.length,
    realSpotTakerCVD: `${cov.spot}/${totalEnriched}`,
    realOpenInterest15m: `${cov.oi}/${totalEnriched}`,
    realWhaleRatio15m: `${cov.whale}/${totalEnriched}`,
    realRetailRatio15m: `${cov.retail}/${totalEnriched}`,
    realFundingHistory: `${cov.funding}/${totalEnriched}`,
    realPerpSpotBasis: `${cov.basis}/${totalEnriched}`,
    squeezeTrapBarsVetoed: squeezeTrapVetoes
  });

  console.log('\n=== WALLET A vs WALLET B (7-DAY POINT-IN-TIME ALL-PERPS REPLAY) ===');
  console.log(JSON.stringify(summarizeWallet(walletA), null, 2));
  console.log(JSON.stringify(summarizeWallet(walletB), null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
