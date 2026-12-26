/**
 * SCRAPABLE EXPERIMENT — Does NOT modify any production strategy files.
 * Tests two ideas head-to-head against the exact current baseline:
 *   1. Confirmation Buffer (wait 1 bar / 1 exact minute to confirm signal still holds before entry)
 *   2. Dynamic Signal-Shift Management (track open trade against live scanner state:
 *      - Tighten SL to breakeven on NEAR_EXHAUSTION (if in profit)
 *      - Exit early on opposing state flip (LONG -> FLIP_SHORT/STRONG_SHORT/FORCE_EXIT;
 *        SHORT -> SQUEEZE_TRAP/CAPITULATION_FLIP/STRONG_LONG/FORCE_EXIT))
 */
import { evaluateToken } from '../engine/stateMachine.js';
import { computeCandleCVDProxy } from '../engine/microstructure.js';
import { CONFIG } from '../config.js';

const ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP']);
const MEGA_CAPS = new Set([
  'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'ADAUSDT',
  'DOGEUSDT', 'TRXUSDT', 'AVAXUSDT', 'DOTUSDT', 'LINKUSDT', 'LTCUSDT',
  'BCHUSDT', 'TONUSDT', 'SHIBUSDT', '1000SHIBUSDT', 'USDCUSDT', 'FDUSDUSDT'
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJsonWithRetry(url, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 429 || res.status === 418) {
        if (attempt === retries) throw new Error(`Rate limited HTTP ${res.status}`);
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      if (attempt === retries) throw err;
      await sleep(800 * (attempt + 1));
    }
  }
  throw new Error('Exhausted retries');
}

async function fetchMexcKlinesPaginated(mBase, symbol, interval, barsNeeded) {
  const intervalSec = interval === 'Min1' ? 60 : 900;
  const MAX_PER_REQ = 1500;
  let endSec = Math.floor(Date.now() / 1000);
  let remaining = barsNeeded;
  const seen = new Set();
  const candles = [];

  while (remaining > 0) {
    const chunkBars = Math.min(MAX_PER_REQ, remaining);
    const startSec = endSec - chunkBars * intervalSec;
    const url = `${mBase}/kline/${symbol}?interval=${interval}&start=${startSec}&end=${endSec}`;
    const json = await fetchJsonWithRetry(url, 2);
    const d = json?.data;
    if (!d?.time?.length) break;

    for (let i = 0; i < d.time.length; i++) {
      const tMs = Number(d.time[i]) * 1000;
      if (seen.has(tMs)) continue;
      seen.add(tMs);
      candles.push({
        time: tMs,
        open: Number(d.open[i]),
        high: Number(d.high[i]),
        low: Number(d.low[i]),
        close: Number(d.close[i]),
        volume: Number(d.vol[i])
      });
    }
    if (d.time.length < 50) break;
    endSec = Number(d.time[0]) - intervalSec;
    remaining -= d.time.length;
  }

  candles.sort((a, b) => a.time - b.time);
  return candles;
}

function evalBar(symbol, candles, i, windowSize, refLookback) {
  const slice = candles.slice(i - windowSize, i + 1);
  const price = candles[i].close;
  const refClose = candles[Math.max(0, i - refLookback)].close;
  const change24hPct = ((price - refClose) / refClose) * 100;

  const cvd = computeCandleCVDProxy(slice, 10);
  const recentVol = slice.slice(-6).reduce((s, c) => s + c.volume, 0);
  const priorVol = slice.slice(-18, -6).reduce((s, c) => s + c.volume, 0) / 2;
  const volRatio = priorVol > 0 ? (recentVol - priorVol) / priorVol : 0;
  const oiChangePct = Math.max(-25, Math.min(35, volRatio * 14));

  const last6High = Math.max(...slice.slice(-6).map((c) => c.high));
  const prev6High = Math.max(...slice.slice(-12, -6).map((c) => c.high));
  const oiDivergenceBearish = last6High > prev6High && volRatio < -0.15;

  return evaluateToken({
    symbol,
    exchange: 'EXPERIMENT',
    price,
    change24hPct,
    quoteVolume24h: recentVol * price * 16,
    candles: slice,
    fundingRate: change24hPct > 30 ? 0.0005 : 0.0001,
    oiChangePct,
    oiDivergenceBearish,
    spotCvdSlope: cvd.normalizedSlope,
    perpCvdSlope: cvd.normalizedSlope,
    liqFlushDetected: change24hPct <= -14 && volRatio > 1.0,
    hasOnChainData: false,
    btcRelativeStrengthPct: change24hPct * 0.5,
    pumpAgeLegs: change24hPct > 55 ? 3 : change24hPct > 25 ? 2 : 1
  });
}

function simulateVariant(symbol, candles, evals, {
  useBuffer = false,
  useSignalShift = false,
  windowSize = 48,
  maxHoldBars = 32,
  feeAndSlippagePct = 0.12
}) {
  const trades = [];
  let activeTrade = null;
  let pendingSignal = null; // { state, direction, atIndex }
  let skippedByBuffer = 0;

  for (let i = windowSize; i < candles.length; i++) {
    const bar = candles[i];
    const ev = evals[i];
    const code = ev.state.code;

    // 1. Manage open position
    if (activeTrade) {
      activeTrade.barsHeld++;
      const isShort = activeTrade.direction === 'SHORT';
      const slHit = isShort ? bar.high >= activeTrade.stopLoss : bar.low <= activeTrade.stopLoss;
      const tp1Hit = !activeTrade.tp1Filled && (isShort ? bar.low <= activeTrade.tp1 : bar.high >= activeTrade.tp1);
      const tp2Hit = isShort ? bar.low <= activeTrade.tp2 : bar.high >= activeTrade.tp2;

      let exitPrice = null;
      let exitReason = null;

      if (slHit) {
        exitPrice = activeTrade.stopLoss;
        exitReason = activeTrade.tp1Filled ? 'BE_STOP' : 'HARD_SL';
      } else if (tp2Hit) {
        exitPrice = activeTrade.tp2;
        exitReason = 'TP2_HIT';
      } else {
        if (tp1Hit) {
          activeTrade.tp1Filled = true;
          activeTrade.stopLoss = activeTrade.entryPrice;
        }

        // Experimental Dynamic Signal-Shift Management
        if (useSignalShift) {
          const opposingLong = !isShort && (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'FORCE_EXIT');
          const opposingShort = isShort && (code === 'SQUEEZE_TRAP' || code === 'CAPITULATION_FLIP' || code === 'STRONG_LONG' || code === 'FORCE_EXIT');

          if (opposingLong || opposingShort) {
            exitPrice = bar.close;
            exitReason = `SHIFT_${code}`;
          } else if (!isShort && code === 'NEAR_EXHAUSTION' && bar.close > activeTrade.entryPrice) {
            // Tighten stop to breakeven if scanner warns of exhaustion while in profit
            activeTrade.stopLoss = Math.max(activeTrade.stopLoss, activeTrade.entryPrice);
          }
        }

        if (exitPrice === null && activeTrade.barsHeld >= maxHoldBars) {
          exitPrice = bar.close;
          exitReason = 'TIME_EXIT';
        }
      }

      if (exitPrice !== null) {
        const legPct = (exitP) =>
          isShort
            ? ((activeTrade.entryPrice - exitP) / activeTrade.entryPrice) * 100
            : ((exitP - activeTrade.entryPrice) / activeTrade.entryPrice) * 100;

        const grossPnlPct = activeTrade.tp1Filled
          ? legPct(activeTrade.tp1) * 0.5 + legPct(exitPrice) * 0.5
          : legPct(exitPrice);

        const netPnlPct = Number((grossPnlPct - feeAndSlippagePct).toFixed(3));
        trades.push({
          symbol,
          state: activeTrade.state,
          direction: activeTrade.direction,
          exitReason,
          netPnlPct
        });
        activeTrade = null;
        pendingSignal = null;
      }
      continue;
    }

    // 2. Entry logic (instant vs 1-bar confirmation buffer)
    const isActionable =
      ENTRY_STATES.has(code) &&
      ev.tradePlan?.stopLoss &&
      ev.tradePlan?.tp1 &&
      ev.tradePlan?.tp2;

    if (!useBuffer) {
      if (isActionable) {
        activeTrade = {
          state: code,
          direction: ev.tradePlan.direction,
          entryPrice: bar.close,
          stopLoss: ev.tradePlan.stopLoss,
          tp1: ev.tradePlan.tp1,
          tp2: ev.tradePlan.tp2,
          tp1Filled: false,
          barsHeld: 0
        };
      }
    } else {
      // Check if we had a pending signal from the previous bar
      if (pendingSignal) {
        if (isActionable && ev.tradePlan.direction === pendingSignal.direction) {
          // Confirmed! Signal held after buffer -> enter now
          activeTrade = {
            state: code,
            direction: ev.tradePlan.direction,
            entryPrice: bar.close,
            stopLoss: ev.tradePlan.stopLoss,
            tp1: ev.tradePlan.tp1,
            tp2: ev.tradePlan.tp2,
            tp1Filled: false,
            barsHeld: 0
          };
          pendingSignal = null;
        } else {
          // Signal vanished or flipped during buffer -> fakeout skipped!
          skippedByBuffer++;
          pendingSignal = isActionable
            ? { state: code, direction: ev.tradePlan.direction, atIndex: i }
            : null;
        }
      } else if (isActionable) {
        pendingSignal = { state: code, direction: ev.tradePlan.direction, atIndex: i };
      }
    }
  }

  return { trades, skippedByBuffer };
}

function summarize(name, allTrades, skippedByBuffer = 0) {
  const wins = allTrades.filter((t) => t.netPnlPct > 0);
  const losses = allTrades.filter((t) => t.netPnlPct <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnlPct, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlPct, 0));
  const netPnlPct = Number((grossWin - grossLoss).toFixed(2));
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
  const wr = allTrades.length ? Number(((wins.length / allTrades.length) * 100).toFixed(2)) : 0;
  const avg = allTrades.length ? Number((netPnlPct / allTrades.length).toFixed(3)) : 0;

  const shiftExits = allTrades.filter((t) => t.exitReason.startsWith('SHIFT_')).length;
  const hardSl = allTrades.filter((t) => t.exitReason === 'HARD_SL').length;
  const tp2 = allTrades.filter((t) => t.exitReason === 'TP2_HIT').length;
  const beStop = allTrades.filter((t) => t.exitReason === 'BE_STOP').length;

  return {
    variant: name,
    trades: allTrades.length,
    skippedByBuffer,
    winRatePct: wr,
    profitFactor: pf,
    avgTradePct: avg,
    netPnlPct,
    exits: { HARD_SL: hardSl, BE_STOP: beStop, TP2_HIT: tp2, SHIFT_EXIT: shiftExits }
  };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function runExperimentSuite(label, candidates, { interval, barsNeeded, windowSize, refLookback, maxHoldBars }) {
  const mBase = CONFIG.endpoints.mexcContractBase;
  const buckets = {
    BASELINE: { trades: [], skipped: 0 },
    BUFFER_ONLY: { trades: [], skipped: 0 },
    SHIFT_ONLY: { trades: [], skipped: 0 },
    BUFFER_AND_SHIFT: { trades: [], skipped: 0 }
  };

  let tested = 0;
  await runPool(candidates, 6, async (cand) => {
    try {
      const candles = await fetchMexcKlinesPaginated(mBase, cand.symbol, interval, barsNeeded);
      if (candles.length < windowSize + 20) return;

      const evals = new Array(candles.length);
      for (let i = windowSize; i < candles.length; i++) {
        evals[i] = evalBar(cand.symbol, candles, i, windowSize, refLookback);
      }

      const rBase = simulateVariant(cand.symbol, candles, evals, { useBuffer: false, useSignalShift: false, windowSize, maxHoldBars });
      const rBuf = simulateVariant(cand.symbol, candles, evals, { useBuffer: true, useSignalShift: false, windowSize, maxHoldBars });
      const rShift = simulateVariant(cand.symbol, candles, evals, { useBuffer: false, useSignalShift: true, windowSize, maxHoldBars });
      const rBoth = simulateVariant(cand.symbol, candles, evals, { useBuffer: true, useSignalShift: true, windowSize, maxHoldBars });

      buckets.BASELINE.trades.push(...rBase.trades);
      buckets.BUFFER_ONLY.trades.push(...rBuf.trades);
      buckets.BUFFER_ONLY.skipped += rBuf.skippedByBuffer;
      buckets.SHIFT_ONLY.trades.push(...rShift.trades);
      buckets.BUFFER_AND_SHIFT.trades.push(...rBoth.trades);
      buckets.BUFFER_AND_SHIFT.skipped += rBoth.skippedByBuffer;
      tested++;
    } catch {}
  });

  return {
    label,
    interval,
    barsNeeded,
    tokensTested: tested,
    results: [
      summarize('1. BASELINE (Current)', buckets.BASELINE.trades),
      summarize('2. CONFIRM_BUFFER', buckets.BUFFER_ONLY.trades, buckets.BUFFER_ONLY.skipped),
      summarize('3. SIGNAL_SHIFT_EXIT', buckets.SHIFT_ONLY.trades),
      summarize('4. BUFFER + SHIFT', buckets.BUFFER_AND_SHIFT.trades, buckets.BUFFER_AND_SHIFT.skipped)
    ]
  };
}

async function main() {
  const mBase = CONFIG.endpoints.mexcContractBase;
  const tickerRes = await fetchJsonWithRetry(`${mBase}/ticker`, 2);
  const rawList = Array.isArray(tickerRes?.data) ? tickerRes.data : [];
  const candidates = rawList
    .filter((t) => t.symbol?.endsWith('_USDT') && !MEGA_CAPS.has(t.symbol.replace('_', '')))
    .map((t) => ({
      symbol: t.symbol,
      quoteVolume24h: Number(t.amount24 || 0),
      change24hPct: Number(t.riseFallRate || 0) * 100
    }))
    .filter((t) => t.quoteVolume24h >= 5_000_000)
    .sort((a, b) => Math.abs(b.change24hPct) - Math.abs(a.change24hPct));

  // Experiment A: Exact 1-minute candles (25 active alts x 1,500 1m bars = 25 hours) -> tests literal 1-minute buffer
  const exp1m = await runExperimentSuite('A. Exact 1-Minute Buffer Test (MEXC 1m candles)', candidates.slice(0, 25), {
    interval: 'Min1',
    barsNeeded: 1500,
    windowSize: 48,
    refLookback: 1440,
    maxHoldBars: 180 // 3 hours max hold on 1m
  });

  // Experiment B: 30-day 15m candles (35 active alts x 2,880 15m bars = 30 days) -> tests 1-bar confirmation + signal shift over 1 month
  const exp15m = await runExperimentSuite('B. 30-Day 15m Confirmation & Signal-Shift Test (MEXC 15m)', candidates.slice(0, 35), {
    interval: 'Min15',
    barsNeeded: 2880,
    windowSize: 48,
    refLookback: 96,
    maxHoldBars: 32 // 8 hours max hold on 15m
  });

  console.log(JSON.stringify({ exp1m, exp15m }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
