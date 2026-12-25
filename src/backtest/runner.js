import { evaluateToken } from '../engine/stateMachine.js';
import { computeCandleCVDProxy } from '../engine/microstructure.js';
import { CONFIG } from '../config.js';

const ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP']);

/**
 * Replays historical 15m candles bar-by-bar through the 7-layer state machine
 * using strict no-lookahead slicing, set-and-forget hard SL / TP1 / TP2 orders,
 * and round-trip fee + slippage modeling.
 */
export function runBacktestOnCandles(symbol, candles, options = {}) {
  const {
    windowSize = 48,
    maxHoldBars = 32,          // 8 hours on 15m candles
    feeAndSlippagePct = 0.12,  // 0.12% round-trip (e.g. MEXC taker + mild slippage)
    tp1ScaleOutPct = 0.5       // close 50% at TP1, trail rest to breakeven / TP2
  } = options;

  if (!candles || candles.length < windowSize + 10) {
    return {
      symbol,
      barsTested: candles?.length || 0,
      trades: [],
      summary: { totalTrades: 0, wins: 0, losses: 0, winRatePct: 0, profitFactor: 0, netPnlPct: 0, avgRr: 0, maxDrawdownPct: 0 },
      byState: {}
    };
  }

  const trades = [];
  let activeTrade = null;
  let equity = 100;
  let peakEquity = 100;
  let maxDrawdownPct = 0;

  for (let i = windowSize; i < candles.length; i++) {
    const bar = candles[i];

    // 1. Manage open position first (conservative: check SL before TP if both hit in same bar)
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
          // Move stop to breakeven after TP1 scales out 50%
          activeTrade.stopLoss = activeTrade.entryPrice;
        }
        if (activeTrade.barsHeld >= maxHoldBars) {
          exitPrice = bar.close;
          exitReason = 'TIME_EXIT';
        }
      }

      if (exitPrice !== null) {
        const calcLegPnl = (exitP) =>
          isShort
            ? ((activeTrade.entryPrice - exitP) / activeTrade.entryPrice) * 100
            : ((exitP - activeTrade.entryPrice) / activeTrade.entryPrice) * 100;

        let grossPnlPct;
        if (activeTrade.tp1Filled) {
          grossPnlPct = calcLegPnl(activeTrade.tp1) * tp1ScaleOutPct + calcLegPnl(exitPrice) * (1 - tp1ScaleOutPct);
        } else {
          grossPnlPct = calcLegPnl(exitPrice);
        }

        const netPnlPct = Number((grossPnlPct - feeAndSlippagePct).toFixed(3));
        equity *= 1 + netPnlPct / 100;
        if (equity > peakEquity) peakEquity = equity;
        const dd = ((peakEquity - equity) / peakEquity) * 100;
        if (dd > maxDrawdownPct) maxDrawdownPct = dd;

        trades.push({
          symbol,
          state: activeTrade.state,
          direction: activeTrade.direction,
          convictionScore: activeTrade.convictionScore,
          entryTime: new Date(activeTrade.entryTime).toISOString(),
          exitTime: new Date(bar.time).toISOString(),
          entryPrice: activeTrade.entryPrice,
          exitPrice,
          exitReason,
          barsHeld: activeTrade.barsHeld,
          netPnlPct
        });
        activeTrade = null;
      }
      continue;
    }

    // 2. Evaluate strictly past window [i - windowSize .. i] (zero lookahead)
    const slice = candles.slice(i - windowSize, i + 1);
    const price = bar.close;
    const ref24h = candles[Math.max(0, i - 96)].close;
    const change24hPct = ((price - ref24h) / ref24h) * 100;

    // Derive historical CVD & volume/OI proxies purely from past bars
    const cvd = computeCandleCVDProxy(slice, 10);
    const recentVol = slice.slice(-6).reduce((s, c) => s + c.volume, 0);
    const priorVol = slice.slice(-18, -6).reduce((s, c) => s + c.volume, 0) / 2;
    const volRatio = priorVol > 0 ? (recentVol - priorVol) / priorVol : 0;
    const oiChangePct = Math.max(-25, Math.min(35, volRatio * 14));

    const last6High = Math.max(...slice.slice(-6).map((c) => c.high));
    const prev6High = Math.max(...slice.slice(-12, -6).map((c) => c.high));
    const oiDivergenceBearish = last6High > prev6High && volRatio < -0.15;

    const evalRes = evaluateToken({
      symbol,
      exchange: 'BACKTEST',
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

    if (
      ENTRY_STATES.has(evalRes.state.code) &&
      evalRes.tradePlan.stopLoss &&
      evalRes.tradePlan.tp1 &&
      evalRes.tradePlan.tp2
    ) {
      activeTrade = {
        state: evalRes.state.code,
        direction: evalRes.tradePlan.direction,
        convictionScore: evalRes.convictionScore,
        entryTime: bar.time,
        entryPrice: price,
        stopLoss: evalRes.tradePlan.stopLoss,
        tp1: evalRes.tradePlan.tp1,
        tp2: evalRes.tradePlan.tp2,
        tp1Filled: false,
        barsHeld: 0
      };
    }
  }

  // Aggregate metrics overall & by state
  const wins = trades.filter((t) => t.netPnlPct > 0);
  const losses = trades.filter((t) => t.netPnlPct <= 0);
  const grossWins = wins.reduce((s, t) => s + t.netPnlPct, 0);
  const grossLosses = Math.abs(losses.reduce((s, t) => s + t.netPnlPct, 0));
  const profitFactor = grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : grossWins > 0 ? 99 : 0;

  const byState = {};
  for (const tr of trades) {
    if (!byState[tr.state]) byState[tr.state] = { trades: 0, wins: 0, netPnlPct: 0 };
    byState[tr.state].trades++;
    if (tr.netPnlPct > 0) byState[tr.state].wins++;
    byState[tr.state].netPnlPct = Number((byState[tr.state].netPnlPct + tr.netPnlPct).toFixed(2));
  }
  for (const k of Object.keys(byState)) {
    byState[k].winRatePct = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
  }

  return {
    symbol,
    barsTested: candles.length,
    trades,
    summary: {
      totalTrades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0,
      profitFactor,
      netPnlPct: Number((equity - 100).toFixed(2)),
      maxDrawdownPct: Number(maxDrawdownPct.toFixed(2))
    },
    byState
  };
}

/**
 * Generates a realistic 240-bar synthetic multi-regime 15m series (squeeze -> pump -> sweep/CHoCH -> air-pocket dump -> capitulation bounce)
 * for offline validation & unit testing.
 */
export function generateSyntheticBacktestCandles(bars = 240, basePrice = 1.0) {
  const candles = [];
  const start = Date.now() - bars * 15 * 60 * 1000;
  let p = basePrice;

  for (let i = 0; i < bars; i++) {
    const t = start + i * 15 * 60 * 1000;
    const cycle = i % 120;
    let open = p;
    let close = p;
    let high = p * 1.005;
    let low = p * 0.995;
    let vol = 120000;

    if (cycle < 30) {
      // Volatility squeeze
      close = open * (1 + Math.sin(i * 0.7) * 0.004);
      high = Math.max(open, close) * 1.003;
      low = Math.min(open, close) * 0.997;
      vol = 85000;
    } else if (cycle < 58) {
      // Parabolic pump
      close = open * 1.018;
      high = close * 1.007;
      low = open * 0.996;
      vol = 380000;
    } else if (cycle === 58) {
      // SFP Sweep high + upper wick absorption
      high = open * 1.05;
      close = open * 0.985;
      low = close * 0.994;
      vol = 820000;
    } else if (cycle < 88) {
      // Mean-reversion air-pocket dump
      close = open * 0.981;
      high = open * 1.003;
      low = close * 0.994;
      vol = 460000;
    } else if (cycle === 88) {
      // Capitulation flush + spot catch
      low = open * 0.93;
      close = open * 1.02;
      high = close * 1.006;
      vol = 950000;
    } else {
      // Relief bounce / recovery
      close = open * 1.009;
      high = close * 1.005;
      low = open * 0.997;
      vol = 240000;
    }

    candles.push({ time: t, open, high, low, close, volume: vol });
    p = close;
  }
  return candles;
}

/**
 * Fetches live 15m candles from MEXC or Binance (or synthetic in "sim" mode) and runs the backtest.
 */
export async function fetchAndBacktest({ symbol = 'BTCUSDT', source = 'sim', limit = 300 } = {}) {
  const src = source.toLowerCase();
  if (src === 'sim') {
    const candles = generateSyntheticBacktestCandles(limit, 1.0);
    return { source: 'sim', ...runBacktestOnCandles(symbol, candles) };
  }

  let candles = [];
  if (src === 'binance') {
    const url = `${CONFIG.endpoints.binanceFuturesBase}/klines?symbol=${symbol.toUpperCase()}&interval=15m&limit=${Math.min(limit, 500)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Binance klines HTTP ${res.status}`);
    const raw = await res.json();
    candles = raw.map((k) => ({
      time: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5])
    }));
  } else {
    const mexcSym = symbol.includes('_') ? symbol.toUpperCase() : symbol.toUpperCase().replace(/USDT$/, '_USDT');
    const url = `${CONFIG.endpoints.mexcContractBase}/kline/${mexcSym}?interval=Min15`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`MEXC klines HTTP ${res.status}`);
    const json = await res.json();
    const d = json?.data;
    if (d?.close) {
      for (let i = 0; i < d.close.length; i++) {
        candles.push({
          time: Number(d.time[i]) * 1000,
          open: Number(d.open[i]),
          high: Number(d.high[i]),
          low: Number(d.low[i]),
          close: Number(d.close[i]),
          volume: Number(d.vol[i])
        });
      }
    }
  }

  return { source: src, ...runBacktestOnCandles(symbol.toUpperCase(), candles) };
}

// CLI execution: `npm run backtest -- SKYAIUSDT mexc` or `npm run backtest -- SIM sim`
const isDirectRun = process.argv[1] && process.argv[1].endsWith('runner.js');
if (isDirectRun) {
  const symbol = process.argv[2] || 'SIMUSDT';
  const source = process.argv[3] || 'sim';
  fetchAndBacktest({ symbol, source })
    .then((report) => {
      console.log(`\n=== 15m Backtest Report: ${report.symbol} (${report.source.toUpperCase()}) ===`);
      console.log(`Bars Tested: ${report.barsTested}`);
      console.log('Summary:', report.summary);
      console.log('By State:', report.byState);
    })
    .catch((err) => {
      console.error('Backtest failed:', err.message);
      process.exit(1);
    });
}
