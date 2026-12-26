import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBacktestOnCandles } from './runner.js';
import { CONFIG } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const OUT_DIR = path.join(ROOT_DIR, 'data');

const MEGA_CAPS = new Set([
  'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT',
  'ADAUSDT', 'DOGEUSDT', 'TRXUSDT', 'AVAXUSDT', 'DOTUSDT',
  'LINKUSDT', 'LTCUSDT', 'BCHUSDT', 'TONUSDT', 'SHIBUSDT',
  '1000SHIBUSDT', 'USDCUSDT', 'FDUSDUSDT', 'BTCDOMUSDT', 'DEFIUSDT'
]);

async function fetchJson(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function fetchKlinesPaginated(fBase, symbol, barsNeeded, timeoutMs = 12000) {
  const MAX_PER_REQ = 1500;
  let remaining = barsNeeded;
  let endTime = null;
  const chunks = [];

  while (remaining > 0) {
    const limit = Math.min(MAX_PER_REQ, remaining);
    const qs = `symbol=${symbol}&interval=15m&limit=${limit}${endTime ? `&endTime=${endTime}` : ''}`;
    const raw = await fetchJson(`${fBase}/klines?${qs}`, timeoutMs);
    if (!Array.isArray(raw) || raw.length === 0) break;
    chunks.unshift(raw);
    if (raw.length < limit) break;
    endTime = Number(raw[0][0]) - 1;
    remaining -= raw.length;
  }

  const seen = new Set();
  const candles = [];
  for (const chunk of chunks) {
    for (const k of chunk) {
      const t = Number(k[0]);
      if (seen.has(t)) continue;
      seen.add(t);
      candles.push({
        time: t,
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5])
      });
    }
  }
  candles.sort((a, b) => a.time - b.time);
  return candles;
}

export async function runUniverseBacktest({
  targetTokens = 200,
  days = 14,
  minQuoteVolume24h = 2_000_000,
  feeAndSlippagePct = 0.12,
  concurrency = 10,
  saveReport = true
} = {}) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const barsNeeded = days * 24 * 4; // 96 x 15m bars per day (e.g. 30d = 2,880 bars)

  console.log(`\nFetching Binance Futures universe for ${targetTokens} low/mid-cap alpha alts (${days}d / ${barsNeeded} x 15m bars)...`);
  const tickers = await fetchJson(`${fBase}/ticker/24hr`);

  // Filter for active USDT perpetuals, exclude mega-caps, prioritize active low/mid-cap movers
  const candidates = tickers
    .filter((t) => t.symbol.endsWith('USDT') && !t.symbol.includes('_') && !MEGA_CAPS.has(t.symbol))
    .map((t) => ({
      symbol: t.symbol,
      quoteVolume24h: Number(t.quoteVolume || 0),
      change24hPct: Number(t.priceChangePercent || 0)
    }))
    .filter((t) => t.quoteVolume24h >= minQuoteVolume24h)
    // Sort by absolute volatility / move first so pump-heavy alpha alts lead the 200-token sample
    .sort((a, b) => Math.abs(b.change24hPct) - Math.abs(a.change24hPct))
    .slice(0, targetTokens);

  console.log(`Selected ${candidates.length} tokens. Downloading 15m candles (concurrency=${concurrency})...`);
  const startedAt = Date.now();
  let completed = 0;

  const reports = await runPool(candidates, concurrency, async (cand) => {
    try {
      const candles = await fetchKlinesPaginated(fBase, cand.symbol, barsNeeded, 12000);
      if (candles.length < 120) return null;

      const bt = runBacktestOnCandles(cand.symbol, candles, { feeAndSlippagePct });
      completed++;
      if (completed % 40 === 0) {
        console.log(`  ...processed ${completed}/${candidates.length} tokens (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
      }
      return {
        symbol: cand.symbol,
        quoteVolume24h: cand.quoteVolume24h,
        change24hPct: cand.change24hPct,
        barsTested: bt.barsTested,
        summary: bt.summary,
        byState: bt.byState,
        trades: bt.trades
      };
    } catch {
      return null;
    }
  });

  const valid = reports.filter(Boolean);
  const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));

  // Aggregate portfolio-wide statistics
  let totalTrades = 0;
  let totalWins = 0;
  let grossWins = 0;
  let grossLosses = 0;
  let sumNetPnlPct = 0;
  let tokensPositive = 0;
  let tokensNegative = 0;
  let tokensZero = 0;
  let totalBars = 0;
  let maxDdSum = 0;

  const exitReasons = {};
  const byStateAgg = {};
  const tokenPnls = [];

  for (const r of valid) {
    totalBars += r.barsTested;
    sumNetPnlPct += r.summary.netPnlPct;
    maxDdSum += r.summary.maxDrawdownPct;
    tokenPnls.push(r.summary.netPnlPct);

    if (r.summary.totalTrades === 0) tokensZero++;
    else if (r.summary.netPnlPct > 0) tokensPositive++;
    else tokensNegative++;

    totalTrades += r.summary.totalTrades;
    totalWins += r.summary.wins;

    for (const tr of r.trades) {
      exitReasons[tr.exitReason] = (exitReasons[tr.exitReason] || 0) + 1;
      if (tr.netPnlPct > 0) grossWins += tr.netPnlPct;
      else grossLosses += Math.abs(tr.netPnlPct);

      if (!byStateAgg[tr.state]) {
        byStateAgg[tr.state] = { trades: 0, wins: 0, grossWin: 0, grossLoss: 0, netPnlPct: 0 };
      }
      const st = byStateAgg[tr.state];
      st.trades++;
      if (tr.netPnlPct > 0) {
        st.wins++;
        st.grossWin += tr.netPnlPct;
      } else {
        st.grossLoss += Math.abs(tr.netPnlPct);
      }
      st.netPnlPct += tr.netPnlPct;
    }
  }

  for (const k of Object.keys(byStateAgg)) {
    const st = byStateAgg[k];
    st.winRatePct = Number(((st.wins / st.trades) * 100).toFixed(1));
    st.profitFactor = st.grossLoss > 0 ? Number((st.grossWin / st.grossLoss).toFixed(2)) : 99;
    st.netPnlPct = Number(st.netPnlPct.toFixed(2));
    st.avgTradePct = Number((st.netPnlPct / st.trades).toFixed(3));
    delete st.grossWin;
    delete st.grossLoss;
  }

  tokenPnls.sort((a, b) => a - b);
  const medianPnl = tokenPnls.length
    ? tokenPnls[Math.floor(tokenPnls.length / 2)]
    : 0;

  const winRatePct = totalTrades ? Number(((totalWins / totalTrades) * 100).toFixed(2)) : 0;
  const profitFactor = grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : 0;
  const avgTradePct = totalTrades ? Number(((grossWins - grossLosses) / totalTrades).toFixed(3)) : 0;

  const ranked = [...valid].sort((a, b) => b.summary.netPnlPct - a.summary.netPnlPct);
  const top10 = ranked.slice(0, 10).map((r) => ({
    symbol: r.symbol,
    trades: r.summary.totalTrades,
    winRatePct: r.summary.winRatePct,
    profitFactor: r.summary.profitFactor,
    netPnlPct: r.summary.netPnlPct,
    maxDdPct: r.summary.maxDrawdownPct
  }));
  const bottom10 = ranked.slice(-10).reverse().map((r) => ({
    symbol: r.symbol,
    trades: r.summary.totalTrades,
    winRatePct: r.summary.winRatePct,
    profitFactor: r.summary.profitFactor,
    netPnlPct: r.summary.netPnlPct,
    maxDdPct: r.summary.maxDrawdownPct
  }));

  const finalSummary = {
    generatedAt: new Date().toISOString(),
    elapsedSec,
    days,
    feeAndSlippagePct,
    tokensRequested: targetTokens,
    tokensTested: valid.length,
    avgBarsPerToken: valid.length ? Math.round(totalBars / valid.length) : 0,
    tokensPositive,
    tokensNegative,
    tokensZero,
    pctTokensProfitable: valid.length - tokensZero > 0
      ? Number(((tokensPositive / (valid.length - tokensZero)) * 100).toFixed(1))
      : 0,
    totalTrades,
    totalWins,
    totalLosses: totalTrades - totalWins,
    winRatePct,
    profitFactor,
    avgTradePct,
    combinedAdditivePnlPct: Number(sumNetPnlPct.toFixed(2)),
    avgNetPnlPerTokenPct: valid.length ? Number((sumNetPnlPct / valid.length).toFixed(2)) : 0,
    medianNetPnlPerTokenPct: Number(medianPnl.toFixed(2)),
    avgMaxDrawdownPct: valid.length ? Number((maxDdSum / valid.length).toFixed(2)) : 0,
    exitReasons,
    byState: byStateAgg,
    top10,
    bottom10
  };

  if (saveReport) {
    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(
      path.join(OUT_DIR, 'backtest_universe_200.json'),
      JSON.stringify(finalSummary, null, 2),
      'utf8'
    );
  }

  return finalSummary;
}

const isDirectRun = process.argv[1] && process.argv[1].endsWith('universeBacktest.js');
if (isDirectRun) {
  const count = Number(process.argv[2] || 200);
  const days = Number(process.argv[3] || 14);
  const fee = Number(process.argv[4] || 0.12);
  runUniverseBacktest({ targetTokens: count, days, feeAndSlippagePct: fee })
    .then((summary) => {
      console.log('\n=== 200-TOKEN LOW/MID-CAP ALPHA BACKTEST SUMMARY ===');
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error('Universe backtest failed:', err);
      process.exit(1);
    });
}
