/**
 * SCRAPABLE EXPERIMENT — Does NOT modify any production files.
 * Tests Position-Aware State Management (States 2, 4, 9 + hysteresis)
 * head-to-head against the exact current Baseline over 30 days of 15m candles.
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

async function fetchJsonWithRetry(url, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 429 || res.status === 418) {
        if (attempt === retries) throw new Error(`HTTP ${res.status}`);
        await sleep(1000 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      if (attempt === retries) throw err;
      await sleep(500 * (attempt + 1));
    }
  }
  throw new Error('Exhausted retries');
}

async function fetchMexcKlines30d(mBase, symbol, barsNeeded = 2880) {
  const intervalSec = 900; // 15m
  const MAX_PER_REQ = 1500;
  let endSec = Math.floor(Date.now() / 1000);
  let remaining = barsNeeded;
  const seen = new Set();
  const candles = [];

  while (remaining > 0) {
    const chunkBars = Math.min(MAX_PER_REQ, remaining);
    const startSec = endSec - chunkBars * intervalSec;
    const url = `${mBase}/kline/${symbol}?interval=Min15&start=${startSec}&end=${endSec}`;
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

function buildSnapshot(symbol, candles, i, windowSize = 48, activePosition = null) {
  const slice = candles.slice(i - windowSize, i + 1);
  const price = candles[i].close;
  const ref24h = candles[Math.max(0, i - 96)].close;
  const change24hPct = ((price - ref24h) / ref24h) * 100;

  const cvd = computeCandleCVDProxy(slice, 10);
  const recentVol = slice.slice(-6).reduce((s, c) => s + c.volume, 0);
  const priorVol = slice.slice(-18, -6).reduce((s, c) => s + c.volume, 0) / 2;
  const volRatio = priorVol > 0 ? (recentVol - priorVol) / priorVol : 0;
  const oiChangePct = Math.max(-25, Math.min(35, volRatio * 14));

  const last6High = Math.max(...slice.slice(-6).map((c) => c.high));
  const prev6High = Math.max(...slice.slice(-12, -6).map((c) => c.high));
  const oiDivergenceBearish = last6High > prev6High && volRatio < -0.15;

  return {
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
    pumpAgeLegs: change24hPct > 55 ? 3 : change24hPct > 25 ? 2 : 1,
    activePosition
  };
}

function simulateStrategy(symbol, candles, baseEvals, {
  positionAware = false,
  capSlAtr = null,         // e.g. 1.8 to prevent wide 2.8*ATR stop blowouts
  strictCapFlip = false,   // require sfpLow or bosBullish for CAPITULATION_FLIP
  disableCapFlip = false,  // disable CAPITULATION_FLIP completely
  windowSize = 48,
  maxHoldBars = 32,
  feeAndSlippagePct = 0.12
}) {
  const trades = [];
  let activeTrade = null;

  for (let i = windowSize; i < candles.length; i++) {
    const bar = candles[i];

    // 1. Manage open trade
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
        exitReason = activeTrade.tp1Filled ? 'BE_STOP' : (activeTrade.trailed ? 'TRAIL_STOP' : 'HARD_SL');
      } else if (tp2Hit) {
        exitPrice = activeTrade.tp2;
        exitReason = 'TP2_HIT';
      } else {
        if (tp1Hit) {
          activeTrade.tp1Filled = true;
          activeTrade.stopLoss = activeTrade.entryPrice;
        }

        // Position-Aware Live State Management with 2-bar hysteresis
        if (positionAware) {
          // Evaluate with activePosition wired in so State 9 FORCE_EXIT activates
          const ev = evaluateToken(
            buildSnapshot(symbol, candles, i, windowSize, {
              side: activeTrade.direction,
              invalidationPrice: activeTrade.invalidationPrice
            })
          );
          const code = ev.state.code;
          const spotCvd = ev.metrics.spotCvdSlope;
          const struct = ev.metrics.structure;
          const curPnlPct = isShort
            ? ((activeTrade.entryPrice - bar.close) / activeTrade.entryPrice) * 100
            : ((bar.close - activeTrade.entryPrice) / activeTrade.entryPrice) * 100;

          // Thesis-death detection: opposing state, State 9 FORCE_EXIT, or sustained CVD+structure breakdown while underwater
          const longInvalid = !isShort && (
            code === 'FORCE_EXIT' ||
            code === 'FLIP_SHORT' ||
            code === 'STRONG_SHORT' ||
            (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12)
          );
          const shortInvalid = isShort && (
            code === 'FORCE_EXIT' ||
            code === 'SQUEEZE_TRAP' ||
            code === 'CAPITULATION_FLIP' ||
            code === 'STRONG_LONG' ||
            (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12)
          );

          if (longInvalid || shortInvalid) {
            activeTrade.invalidStreak = (activeTrade.invalidStreak || 0) + 1;
          } else {
            activeTrade.invalidStreak = 0;
          }

          // 2-bar persistence buffer (anti-whipsaw) — or immediate on State 9 FORCE_EXIT
          if (code === 'FORCE_EXIT' || activeTrade.invalidStreak >= 2) {
            exitPrice = bar.close;
            exitReason = code === 'FORCE_EXIT' ? 'FORCE_EXIT' : 'THESIS_DEAD';
          }

          // Profit-only State 4 exhaustion trail (never chokes fresh/underwater trades)
          if (exitPrice === null && !isShort && curPnlPct >= 1.0) {
            if (code === 'NEAR_EXHAUSTION' && spotCvd <= -4) {
              activeTrade.exhaustStreak = (activeTrade.exhaustStreak || 0) + 1;
              if (activeTrade.exhaustStreak >= 2) {
                const trailLevel = Math.max(
                  activeTrade.entryPrice,
                  struct.lastHigherLow || activeTrade.entryPrice
                );
                if (trailLevel > activeTrade.stopLoss && trailLevel < bar.close) {
                  activeTrade.stopLoss = trailLevel;
                  activeTrade.trailed = true;
                }
              }
            } else {
              activeTrade.exhaustStreak = 0;
            }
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
      }
      continue;
    }

    // 2. Entry check
    const ev = baseEvals[i];
    const code = ev.state.code;
    if (!ENTRY_STATES.has(code)) continue;
    if (disableCapFlip && code === 'CAPITULATION_FLIP') continue;
    if (strictCapFlip && code === 'CAPITULATION_FLIP') {
      const st = ev.metrics.structure;
      if (!st.sfpLow && !st.bosBullish) continue;
    }

    const plan = ev.tradePlan;
    if (!plan?.stopLoss || !plan?.tp1 || !plan?.tp2) continue;

    let stopLoss = plan.stopLoss;
    const atr = ev.metrics.volRegime?.atr || bar.close * 0.015;
    if (capSlAtr) {
      if (plan.direction === 'SHORT') {
        stopLoss = Math.min(stopLoss, bar.close + atr * capSlAtr);
      } else {
        stopLoss = Math.max(stopLoss, bar.close - atr * capSlAtr);
      }
    }

    // Structural invalidation reference for State 9 FORCE_EXIT
    const invalidationPrice =
      plan.direction === 'SHORT'
        ? (ev.metrics.structure.recentSwingHigh || stopLoss)
        : (ev.metrics.structure.lastHigherLow || stopLoss);

    activeTrade = {
      state: code,
      direction: plan.direction,
      entryPrice: bar.close,
      stopLoss,
      invalidationPrice,
      tp1: plan.tp1,
      tp2: plan.tp2,
      tp1Filled: false,
      trailed: false,
      invalidStreak: 0,
      exhaustStreak: 0,
      barsHeld: 0
    };
  }

  return trades;
}

function summarize(name, trades) {
  const wins = trades.filter((t) => t.netPnlPct > 0);
  const losses = trades.filter((t) => t.netPnlPct <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnlPct, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlPct, 0));
  const netPnlPct = Number((grossWin - grossLoss).toFixed(2));
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
  const wr = trades.length ? Number(((wins.length / trades.length) * 100).toFixed(2)) : 0;
  const avg = trades.length ? Number((netPnlPct / trades.length).toFixed(3)) : 0;

  const avgWin = wins.length ? Number((grossWin / wins.length).toFixed(2)) : 0;
  const avgLoss = losses.length ? Number((-grossLoss / losses.length).toFixed(2)) : 0;

  const exits = {};
  const byState = {};
  for (const t of trades) {
    exits[t.exitReason] = (exits[t.exitReason] || 0) + 1;
    if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, netPnlPct: 0 };
    byState[t.state].trades++;
    if (t.netPnlPct > 0) byState[t.state].wins++;
    byState[t.state].netPnlPct = Number((byState[t.state].netPnlPct + t.netPnlPct).toFixed(2));
  }
  for (const k of Object.keys(byState)) {
    byState[k].winRatePct = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
  }

  return {
    variant: name,
    trades: trades.length,
    winRatePct: wr,
    profitFactor: pf,
    avgTradePct: avg,
    avgWinPct: avgWin,
    avgLossPct: avgLoss,
    netPnlPct,
    exits,
    byState
  };
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      await fn(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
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
    .sort((a, b) => Math.abs(b.change24hPct) - Math.abs(a.change24hPct))
    .slice(0, 50);

  const buckets = {
    v1: [],
    v2: [],
    v3: [],
    v4: []
  };
  let tested = 0;
  let totalBars = 0;

  await runPool(candidates, 6, async (cand) => {
    try {
      const candles = await fetchMexcKlines30d(mBase, cand.symbol, 2880);
      if (candles.length < 200) return;

      const baseEvals = new Array(candles.length);
      for (let i = 48; i < candles.length; i++) {
        baseEvals[i] = evaluateToken(buildSnapshot(cand.symbol, candles, i, 48, null));
      }

      buckets.v1.push(...simulateStrategy(cand.symbol, candles, baseEvals, { positionAware: false }));
      buckets.v2.push(...simulateStrategy(cand.symbol, candles, baseEvals, { positionAware: true }));
      buckets.v3.push(...simulateStrategy(cand.symbol, candles, baseEvals, { positionAware: true, capSlAtr: 1.8, strictCapFlip: true }));
      buckets.v4.push(...simulateStrategy(cand.symbol, candles, baseEvals, { positionAware: true, capSlAtr: 1.8, disableCapFlip: true }));

      tested++;
      totalBars += candles.length;
    } catch {}
  });

  console.log(JSON.stringify({
    dataset: '30-Day 15m Candles (MEXC Futures Low/Mid-Cap Alts)',
    tokensTested: tested,
    avgBarsPerToken: tested ? Math.round(totalBars / tested) : 0,
    feeAndSlippagePct: 0.12,
    results: [
      summarize('1. BASELINE (Current)', buckets.v1),
      summarize('2. POS_AWARE_HYSTERESIS', buckets.v2),
      summarize('3. POS_AWARE + 1.8ATR SL + STRICT CAP', buckets.v3),
      summarize('4. POS_AWARE + 1.8ATR SL + NO CAP_FLIP', buckets.v4)
    ]
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
