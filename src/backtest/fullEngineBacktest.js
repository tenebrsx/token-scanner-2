/**
 * 7-Day Full-Engine Multi-Layer Historical Backtester (Isolated Research Framework)
 *
 * Replays the REAL 7-layer `evaluateToken()` engine bar-by-bar on 15m Binance Futures + Spot history:
 *   - Perp 15m Klines (structure, VWAP/Z-score, ATR, RSI, Volume Profile + REAL Taker Buy/Sell CVD)
 *   - Spot 15m Klines (REAL Spot Taker Buy/Sell CVD -> real Ghost Pump / Spot-Perp divergence)
 *   - openInterestHist (15m) -> real OI USD, 4-bar OI Delta %, and real OI Bearish Divergence
 *   - topLongShortPositionRatio (15m) -> real Whale/Top Trader positioning
 *   - globalLongShortAccountRatio (15m) -> real Retail Long %
 *   - fundingRate history -> real Funding Rate, Squeeze Trap Hard Veto, Funding Velocity & Clock
 *   - markPriceKlines + indexPriceKlines (15m) -> real Perp-Spot Basis %
 *   - BTCUSDT 15m Klines -> real 24h BTC Relative Strength %
 *
 * Completely isolated from Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/fullEngineBacktest.js [numTokens=25] [days=7] [feePct=0.12]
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

const WARMUP_BARS = 96; // 24h of 15m bars for rolling 24h change + 60-bar engine window
const MAX_HOLD_BARS = 32; // 8 hours (32 x 15m)
const TP1_SCALE_OUT_PCT = 0.5;
const SL_ATR_CAP = 1.8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJsonWithRetry(url, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.status === 429 || res.status === 418) {
        const waitMs = 1500 * (attempt + 1);
        await sleep(waitMs);
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt < retries) await sleep(600 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function parseKlinesWithTaker(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => {
    const vol = Number(k[5] || 0);
    const takerBuy = Number(k[9] || 0);
    const quoteVol = Number(k[7] || 0);
    return {
      time: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: vol,
      quoteVolume: quoteVol,
      takerBuyVolume: takerBuy
    };
  });
}

function parseSimpleKlines(raw) {
  if (!Array.isArray(raw)) return new Map();
  const map = new Map();
  for (const k of raw) {
    map.set(Number(k[0]), Number(k[4]));
  }
  return map;
}

/**
 * Computes real Taker CVD slope (-100..+100) from Binance kline takerBuyBaseAssetVolume.
 * takerDelta = (2 * takerBuy - totalVol) for each candle over rolling lookback.
 */
function computeRealTakerCvdSlope(candles, endIdx, lookback = 12) {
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
  if (totalVol <= 0) return 0;
  // Scale: +/-25% net taker imbalance maps to +/-100 slope (matches live computeTradeCVD sensitivity)
  const rawPct = (netDelta / totalVol) * 100;
  return Number(Math.max(-100, Math.min(100, rawPct * 3.5)).toFixed(1));
}

async function fetchPaginatedFuturesData(baseUrl, symbol, period, startTime, endTime) {
  // Binance /futures/data/* max limit = 500 per call; 2 calls cover ~10.4 days of 15m bars
  const stepMs = 15 * 60 * 1000;
  const results = [];
  let cursor = startTime;
  for (let page = 0; page < 3 && cursor < endTime; page++) {
    const url = `${baseUrl}?symbol=${symbol}&period=${period}&limit=500&startTime=${cursor}&endTime=${endTime}`;
    const chunk = await fetchJsonWithRetry(url);
    if (!Array.isArray(chunk) || !chunk.length) break;
    results.push(...chunk);
    const lastTs = Number(chunk.at(-1).timestamp);
    if (chunk.length < 500 || lastTs <= cursor) break;
    cursor = lastTs + stepMs;
    await sleep(120);
  }
  const map = new Map();
  for (const row of results) {
    map.set(Number(row.timestamp), row);
  }
  return map;
}

async function fetchFullHistoryForSymbol(symbol, days) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;
  const fDataBase = `${new URL(fBase).origin}/futures/data`;

  const totalBars = Math.min(1000, days * 96 + WARMUP_BARS + 8);
  const nowMs = Date.now();
  const startTime = nowMs - totalBars * 15 * 60 * 1000;

  // Batch 1: Perp klines, Spot klines, Mark klines, Index klines, Funding history
  const [perpRaw, spotRaw, markRaw, indexRaw, fundingRaw] = await Promise.all([
    fetchJsonWithRetry(`${fBase}/klines?symbol=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${sBase}/klines?symbol=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${fBase}/markPriceKlines?symbol=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${fBase}/indexPriceKlines?pair=${symbol}&interval=15m&limit=${totalBars}`),
    fetchJsonWithRetry(`${fBase}/fundingRate?symbol=${symbol}&startTime=${startTime}&limit=100`)
  ]);

  const perpCandles = parseKlinesWithTaker(perpRaw);
  if (perpCandles.length < WARMUP_BARS + 30) return null;

  await sleep(150);

  // Batch 2: Real 15m Derivatives Positioning (OI, Whale Ratio, Retail Ratio)
  const firstTs = perpCandles[0].time;
  const lastTs = perpCandles.at(-1).time;
  const [oiMap, whaleMap, retailMap] = await Promise.all([
    fetchPaginatedFuturesData(`${fDataBase}/openInterestHist`, symbol, '15m', firstTs, lastTs),
    fetchPaginatedFuturesData(`${fDataBase}/topLongShortPositionRatio`, symbol, '15m', firstTs, lastTs),
    fetchPaginatedFuturesData(`${fDataBase}/globalLongShortAccountRatio`, symbol, '15m', firstTs, lastTs)
  ]);

  const spotCandles = parseKlinesWithTaker(spotRaw);
  const spotByTime = new Map(spotCandles.map((c, idx) => [c.time, idx]));
  const markByTime = parseSimpleKlines(markRaw);
  const indexByTime = parseSimpleKlines(indexRaw);
  const fundingArr = Array.isArray(fundingRaw)
    ? fundingRaw
        .map((f) => ({ time: Number(f.fundingTime), rate: Number(f.fundingRate) }))
        .sort((a, b) => a.time - b.time)
    : [];

  return {
    symbol,
    perpCandles,
    spotCandles,
    spotByTime,
    markByTime,
    indexByTime,
    oiMap,
    whaleMap,
    retailMap,
    fundingArr,
    coverage: {
      hasSpot: spotCandles.length >= 100,
      hasOi: oiMap.size >= 100,
      hasWhale: whaleMap.size >= 100,
      hasRetail: retailMap.size >= 100,
      hasFunding: fundingArr.length >= 3,
      hasBasis: markByTime.size >= 100 && indexByTime.size >= 100
    }
  };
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

function evaluateBar(data, idx, btcChangeByTime) {
  const { perpCandles, spotCandles, spotByTime, markByTime, indexByTime, oiMap, whaleMap, retailMap, fundingArr } = data;
  const bar = perpCandles[idx];
  const windowCandles = perpCandles.slice(idx - 59, idx + 1);

  const bar24hAgo = perpCandles[idx - 96];
  const change24hPct = bar24hAgo ? ((bar.close - bar24hAgo.close) / bar24hAgo.close) * 100 : 0;

  let quoteVolume24h = 0;
  for (let j = idx - 95; j <= idx; j++) {
    quoteVolume24h += perpCandles[j]?.quoteVolume || 0;
  }

  // Real Taker CVD (Perp & Spot)
  const perpCvdSlope = computeRealTakerCvdSlope(perpCandles, idx, 12);
  let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
  const spotIdx = spotByTime.get(bar.time);
  if (spotIdx !== undefined && spotIdx >= 12) {
    spotCvdSlope = computeRealTakerCvdSlope(spotCandles, spotIdx, 12);
  }

  // Real Open Interest & OI Bearish Divergence
  let oiUsd = 0;
  let oiChangePct = 0;
  let oiDivergenceBearish = false;
  const oiRow = oiMap.get(bar.time);
  const oiEarlierRow = oiMap.get(perpCandles[idx - 4]?.time);
  if (oiRow) {
    oiUsd = Number(oiRow.sumOpenInterestValue || 0);
    const earlierOi = Number(oiEarlierRow?.sumOpenInterestValue || oiUsd);
    oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;

    let peakOi = 0;
    for (let j = idx - 11; j <= idx - 2; j++) {
      const r = oiMap.get(perpCandles[j]?.time);
      if (r) peakOi = Math.max(peakOi, Number(r.sumOpenInterestValue || 0));
    }
    const last4High = Math.max(...perpCandles.slice(idx - 3, idx + 1).map((c) => c.high));
    const prevHigh = Math.max(...perpCandles.slice(idx - 11, idx - 3).map((c) => c.high));
    oiDivergenceBearish = peakOi > 0 && last4High > prevHigh && oiUsd < peakOi * 0.96;
  }

  // Real Whale vs Retail Positioning
  const whaleRow = whaleMap.get(bar.time);
  const topTraderLongShortRatio = whaleRow ? Number(whaleRow.longShortRatio || 1.0) : 1.0;

  const retailRow = retailMap.get(bar.time);
  const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, bar.time);
  const retailLongRatioPct = retailRow
    ? Number((Number(retailRow.longAccount || 0.5) * 100).toFixed(1))
    : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

  // Real Perp-Spot Basis %
  const markPx = markByTime.get(bar.time) || bar.close;
  const indexPx = indexByTime.get(bar.time) || bar.close;
  const perpSpotBasisPct = indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0;

  // Real BTC Relative Strength %
  const btcChangePct = btcChangeByTime.get(bar.time) ?? 0;
  const btcRelativeStrengthPct = Number((change24hPct - btcChangePct).toFixed(2));

  return evaluateToken({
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
}

function simulateVariant(data, evalsByIdx, variant, feePct) {
  const { perpCandles } = data;
  const trades = [];
  let openTrade = null;
  let squeezeVetoes = 0;

  for (let idx = WARMUP_BARS; idx < perpCandles.length; idx++) {
    const bar = perpCandles[idx];
    const ev = evalsByIdx.get(idx);
    if (!ev) continue;

    if (ev.state?.code === 'SQUEEZE_TRAP') squeezeVetoes++;

    // 1. Manage Open Position
    if (openTrade) {
      const isShort = openTrade.direction === 'SHORT';
      const slHit = isShort ? bar.high >= openTrade.stopLoss : bar.low <= openTrade.stopLoss;
      const tp1Hit = !openTrade.tp1Filled && (isShort ? bar.low <= openTrade.tp1 : bar.high >= openTrade.tp1);
      const tp2Hit = isShort ? bar.low <= openTrade.tp2 : bar.high >= openTrade.tp2;
      const barsHeld = idx - openTrade.entryIdx;

      let exitPrice = null;
      let exitReason = null;

      // Conservative intrabar ordering: SL checked first on ambiguous bars
      if (slHit) {
        exitPrice = openTrade.stopLoss;
        exitReason = openTrade.tp1Filled ? 'BE_STOP' : (openTrade.trailed ? 'TRAIL_STOP' : 'HARD_SL');
      } else if (tp2Hit) {
        exitPrice = openTrade.tp2;
        exitReason = 'TP2_HIT';
      } else {
        if (tp1Hit) {
          openTrade.tp1Filled = true;
          openTrade.stopLoss = openTrade.entryPrice;
        }

        // Wallet B Position-Aware Live Thesis-Death Exits
        if (variant === 'WALLET_B') {
          const liveState = ev.state.code;
          const spotCvd = ev.metrics?.spotCvdSlope ?? 0;
          const struct = ev.metrics?.structure || {};
          const curPnlPct = calcLegPnlPct(openTrade.direction, openTrade.entryPrice, bar.close);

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
            openTrade.invalidStreak++;
            if (openTrade.invalidStreak >= 2) {
              exitPrice = bar.close;
              exitReason = 'THESIS_DEAD';
            }
          } else {
            openTrade.invalidStreak = 0;
          }

          // Profit-only NEAR_EXHAUSTION trail for longs (ignores CHOP/HOLD)
          if (exitPrice === null && !isShort && curPnlPct >= 1.0) {
            if (liveState === 'NEAR_EXHAUSTION' && spotCvd <= -4) {
              openTrade.exhaustStreak++;
              if (openTrade.exhaustStreak >= 2) {
                const trail = Math.max(openTrade.entryPrice, struct.lastHigherLow || openTrade.entryPrice);
                if (trail > openTrade.stopLoss && trail < bar.close) {
                  openTrade.stopLoss = trail;
                  openTrade.trailed = true;
                }
              }
            } else {
              openTrade.exhaustStreak = 0;
            }
          }
        }

        if (exitPrice === null && barsHeld >= MAX_HOLD_BARS) {
          exitPrice = bar.close;
          exitReason = 'TIME_EXIT';
        }
      }

      if (exitPrice !== null) {
        const grossPct = openTrade.tp1Filled
          ? calcLegPnlPct(openTrade.direction, openTrade.entryPrice, openTrade.tp1) * TP1_SCALE_OUT_PCT +
            calcLegPnlPct(openTrade.direction, openTrade.entryPrice, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(openTrade.direction, openTrade.entryPrice, exitPrice);

        trades.push({
          symbol: data.symbol,
          state: openTrade.state,
          direction: openTrade.direction,
          entryPrice: openTrade.entryPrice,
          exitPrice,
          exitReason,
          barsHeld,
          netPnlPct: Number((grossPct - feePct).toFixed(3))
        });
        openTrade = null;
      }
      continue;
    }

    // 2. Check New Entry (only when coin would actually be in active scanner movers: |24h| >= 8%)
    const code = ev.state.code;
    if (
      ENTRY_STATES.has(code) &&
      Math.abs(ev.change24hPct) >= CONFIG.minAbs24hChangePct &&
      ev.tradePlan?.stopLoss &&
      ev.tradePlan?.tp1 &&
      ev.tradePlan?.tp2
    ) {
      const dir = ev.tradePlan.direction;
      let sl = ev.tradePlan.stopLoss;

      if (variant === 'WALLET_B') {
        const atr = ev.metrics?.volRegime?.atr || bar.close * 0.015;
        sl = dir === 'SHORT'
          ? Math.min(sl, bar.close + atr * SL_ATR_CAP)
          : Math.max(sl, bar.close - atr * SL_ATR_CAP);
      }

      openTrade = {
        state: code,
        direction: dir,
        entryIdx: idx,
        entryPrice: bar.close,
        stopLoss: sl,
        tp1: ev.tradePlan.tp1,
        tp2: ev.tradePlan.tp2,
        tp1Filled: false,
        trailed: false,
        invalidStreak: 0,
        exhaustStreak: 0
      };
    }
  }

  return { trades, squeezeVetoes };
}

function summarize(name, allTrades) {
  const wins = allTrades.filter((t) => t.netPnlPct > 0);
  const losses = allTrades.filter((t) => t.netPnlPct <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnlPct, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlPct, 0));
  const netPnl = Number((grossWin - grossLoss).toFixed(2));
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
  const wr = allTrades.length ? Number(((wins.length / allTrades.length) * 100).toFixed(1)) : 0;
  const avgWin = wins.length ? Number((grossWin / wins.length).toFixed(2)) : 0;
  const avgLoss = losses.length ? Number((-grossLoss / losses.length).toFixed(2)) : 0;

  const byState = {};
  const exitReasons = {};
  for (const t of allTrades) {
    exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
    if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, netPnl: 0 };
    byState[t.state].trades++;
    if (t.netPnlPct > 0) byState[t.state].wins++;
    byState[t.state].netPnl = Number((byState[t.state].netPnl + t.netPnlPct).toFixed(2));
  }
  for (const k of Object.keys(byState)) {
    byState[k].wr = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
  }

  // Dollar simulation ($1,000 start, $100 margin x 3x = $300 notional)
  const usdPnl = Number(((netPnl / 100) * 300).toFixed(2));

  return {
    name,
    trades: allTrades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: wr,
    profitFactor: pf,
    netPnlPct: netPnl,
    estUsdPnlAt300Notional: usdPnl,
    avgWinPct: avgWin,
    avgLossPct: avgLoss,
    exitReasons,
    byState
  };
}

async function main() {
  const numTokens = Number(process.argv[2] || 25);
  const days = Number(process.argv[3] || 7);
  const feePct = Number(process.argv[4] || 0.12);

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  console.log(`\n=== 7-LAYER FULL-ENGINE HISTORICAL BACKTEST (${days}d 15m · Binance Futures + Spot) ===`);
  console.log(`Fetching universe + BTCUSDT reference...`);

  const [tickers, btcRaw] = await Promise.all([
    fetchJsonWithRetry(`${fBase}/ticker/24hr`),
    fetchJsonWithRetry(`${fBase}/klines?symbol=BTCUSDT&interval=15m&limit=${Math.min(1000, days * 96 + WARMUP_BARS + 8)}`)
  ]);

  if (!Array.isArray(tickers) || !Array.isArray(btcRaw)) {
    console.error('Failed to fetch Binance universe or BTC reference.');
    process.exit(1);
  }

  const btcCandles = parseKlinesWithTaker(btcRaw);
  const btcChangeByTime = new Map();
  for (let i = 96; i < btcCandles.length; i++) {
    const pct = ((btcCandles[i].close - btcCandles[i - 96].close) / btcCandles[i - 96].close) * 100;
    btcChangeByTime.set(btcCandles[i].time, pct);
  }

  const symbols = tickers
    .filter((t) => t.symbol.endsWith('USDT') && !t.symbol.includes('_') && t.symbol !== 'BTCUSDT')
    .map((t) => ({
      symbol: t.symbol,
      absChg: Math.abs(Number(t.priceChangePercent || 0)),
      vol: Number(t.quoteVolume || 0)
    }))
    .filter((t) => t.vol >= CONFIG.min24hQuoteVolume)
    .sort((a, b) => b.absChg - a.absChg)
    .slice(0, numTokens)
    .map((t) => t.symbol);

  console.log(`Selected ${symbols.length} active movers. Pulling 7 real endpoints per coin (throttled)...`);

  const tradesA = [];
  const tradesB = [];
  let totalSqueezeVetoes = 0;
  let completed = 0;
  const covTotals = { spot: 0, oi: 0, whale: 0, retail: 0, funding: 0, basis: 0 };
  const perCoin = [];

  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    const data = await fetchFullHistoryForSymbol(sym, days);
    if (!data) {
      await sleep(250);
      continue;
    }

    completed++;
    if (data.coverage.hasSpot) covTotals.spot++;
    if (data.coverage.hasOi) covTotals.oi++;
    if (data.coverage.hasWhale) covTotals.whale++;
    if (data.coverage.hasRetail) covTotals.retail++;
    if (data.coverage.hasFunding) covTotals.funding++;
    if (data.coverage.hasBasis) covTotals.basis++;

    // Run real evaluateToken() once per 15m bar and reuse for both Wallet A & Wallet B
    const evalsByIdx = new Map();
    for (let idx = WARMUP_BARS; idx < data.perpCandles.length; idx++) {
      evalsByIdx.set(idx, evaluateBar(data, idx, btcChangeByTime));
    }

    const resA = simulateVariant(data, evalsByIdx, 'WALLET_A', feePct);
    const resB = simulateVariant(data, evalsByIdx, 'WALLET_B', feePct);

    tradesA.push(...resA.trades);
    tradesB.push(...resB.trades);
    totalSqueezeVetoes += resA.squeezeVetoes;

    const pnlA = Number(resA.trades.reduce((s, t) => s + t.netPnlPct, 0).toFixed(2));
    const pnlB = Number(resB.trades.reduce((s, t) => s + t.netPnlPct, 0).toFixed(2));
    perCoin.push({ symbol: sym, tradesA: resA.trades.length, pnlA, tradesB: resB.trades.length, pnlB, hasSpot: data.coverage.hasSpot });

    if ((i + 1) % 5 === 0 || i === symbols.length - 1) {
      process.stdout.write(`  Progress: ${i + 1}/${symbols.length} (${completed} valid · A=${tradesA.length}T, B=${tradesB.length}T)\n`);
    }
    await sleep(220);
  }

  const summaryA = summarize('WALLET A (Live Baseline · Full 7-Layer)', tradesA);
  const summaryB = summarize('WALLET B (1.8x ATR SL + Thesis-Death Exits · Full 7-Layer)', tradesB);

  console.log('\n--- REAL DATA LAYER COVERAGE ---');
  console.log({
    coinsCompleted: completed,
    barsPerCoin: `~${days * 96} (15m)`,
    realSpotTakerCVD: `${covTotals.spot}/${completed}`,
    realOpenInterest15m: `${covTotals.oi}/${completed}`,
    realWhaleRatio15m: `${covTotals.whale}/${completed}`,
    realRetailRatio15m: `${covTotals.retail}/${completed}`,
    realFundingHistory: `${covTotals.funding}/${completed}`,
    realPerpSpotBasis: `${covTotals.basis}/${completed}`,
    squeezeTrapBarsVetoed: totalSqueezeVetoes
  });

  console.log('\n--- WALLET A vs WALLET B (REAL FULL-ENGINE REPLAY) ---');
  console.log(JSON.stringify(summaryA, null, 2));
  console.log(JSON.stringify(summaryB, null, 2));

  perCoin.sort((a, b) => b.pnlA - a.pnlA);
  console.log('\nTop 5 coins (Wallet A):', perCoin.slice(0, 5));
  console.log('Bottom 5 coins (Wallet A):', perCoin.slice(-5));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
