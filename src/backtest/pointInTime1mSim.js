/**
 * 1-Day 1-Minute Live-Engine Point-in-Time Simulator (ALL Binance USDT Perpetuals)
 *
 * Replays the last 24 hours minute-by-minute (1,440 x 1m timestamps) across all coins
 * that rotated into the Top-18 scanner (from all 516 Binance USDT perpetuals):
 *   - Real 1m Perp & Spot Klines (with exact 1m takerBuyBaseAssetVolume -> near-live Taker CVD)
 *   - Live in-progress 15m candles updated every 1 minute (exact mid-candle live binance.js behavior)
 *   - Real 5m Open Interest, Whale/Retail ratios, Mark/Index Basis, and Funding history (from 5m cache)
 *   - Exact 1m intrabar SL / TP1 / TP2 grading + live Position-Aware Thesis-Death exits
 *
 * Compares side-by-side:
 *   1. Baseline (Wallet A)
 *   2. 1.8x ATR SL + Anti-Chase Long (block STRONG_LONG if 24h > 22% or Z > 1.8)
 *   3. 1.8x ATR SL + Anti-Chase Long + Live Thesis-Death Exits
 *   4. 1.8x ATR SL + Mean-Reversion Only (FLIP_SHORT + CAPITULATION_FLIP)
 *
 * Completely isolated from live Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/pointInTime1mSim.js [feePct=0.12]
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

const MAX_HOLD_1M = 480; // 8 hours (480 x 1m)
const TP1_SCALE_OUT_PCT = 0.5;
const SL_ATR_CAP = 1.8;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;
const NOTIONAL_USD = MARGIN_USD * LEVERAGE;
const CACHE_5M_PATH = '/tmp/token_scanner_3d_5m_cache.json';
const CACHE_1M_PATH = '/tmp/token_scanner_1d_1m_cache.json';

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

async function runPool(items, concurrency, worker, onProgress) {
  let idx = 0;
  let done = 0;
  const results = new Array(items.length);
  async function next() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
      done++;
      if (onProgress && (done % 20 === 0 || done === items.length)) {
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
 * 1m live-matched Taker CVD: 70% latest 1m bar + 30% 15m rolling taker imbalance.
 */
function compute1mTakerCvd(candles, endIdx) {
  const b1 = computeTakerWindowPct(candles, endIdx, 1);
  const b15 = computeTakerWindowPct(candles, endIdx, 15);
  const blended = b1 * 0.7 + b15 * 0.3;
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

async function loadOrBuild1mDataset(base5m, forceRefresh) {
  if (!forceRefresh) {
    try {
      const raw = await fs.readFile(CACHE_1M_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.timeline?.length >= 1000 && parsed.oneMinBySym) {
        console.log(`Loaded cached 1d 1m dataset from ${CACHE_1M_PATH} (built ${parsed.builtAt})`);
        return parsed;
      }
    } catch {}
  }

  const tEnd = base5m.timeline.at(-1);
  const cutoff24h = tEnd - 24 * 60 * 60 * 1000;
  const symSet = new Set();
  for (const ts of base5m.timeline) {
    if (ts >= cutoff24h) {
      for (const s of base5m.rosterByTime[ts] || []) symSet.add(s);
    }
  }
  const symbols = [...symSet];
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;

  console.log(`\n[Stage 1] Fetching 1-day (1,440 bars) 1m Perp + Spot klines for ${symbols.length} active Top-18 coins...`);

  const btcRaw = await fetchJsonWithRetry(`${fBase}/klines?symbol=BTCUSDT&interval=1m&limit=1500`);
  const btc1m = parseKlinesWithTaker(btcRaw);
  const timeline = btc1m.slice(-1440).map((c) => c.time);
  const startTs = timeline[0];
  const endTs = timeline.at(-1);

  const oneMinBySym = {};
  await runPool(
    symbols,
    4,
    async (sym) => {
      const [pRaw, sRaw] = await Promise.all([
        fetchJsonWithRetry(`${fBase}/klines?symbol=${sym}&interval=1m&startTime=${startTs - 20 * 60_000}&endTime=${endTs}&limit=1500`),
        base5m.enriched[sym]?.coverage?.hasSpot
          ? fetchJsonWithRetry(`${sBase}/klines?symbol=${sym}&interval=1m&startTime=${startTs - 20 * 60_000}&endTime=${endTs}&limit=1500`)
          : Promise.resolve(null)
      ]);
      const p = parseKlinesWithTaker(pRaw);
      const s = parseKlinesWithTaker(sRaw);
      if (p.length >= 1000) {
        oneMinBySym[sym] = { perp1m: p, spot1m: s };
      }
      await sleep(75);
    },
    (done, total) => process.stdout.write(`  1m fetch: ${done}/${total} (${Object.keys(oneMinBySym).length} valid)\n`)
  );

  const dataset = {
    builtAt: new Date().toISOString(),
    timeline,
    btc1m,
    coinsCount: Object.keys(oneMinBySym).length,
    oneMinBySym
  };

  await fs.writeFile(CACHE_1M_PATH, JSON.stringify(dataset), 'utf8');
  console.log(`Saved 1d 1m dataset cache to ${CACHE_1M_PATH}`);
  return dataset;
}

/**
 * Precomputes completed 15m candles from the 5m history for fast O(1) live-15m assembly at every 1m tick.
 */
function buildBase15mHistory(perp5m) {
  const buckets = new Map();
  for (const c of perp5m) {
    const b = Math.floor(c.time / 900_000) * 900_000;
    const ex = buckets.get(b);
    if (!ex) {
      buckets.set(b, { time: b, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
    } else {
      if (c.high > ex.high) ex.high = c.high;
      if (c.low < ex.low) ex.low = c.low;
      ex.close = c.close;
      ex.volume += c.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

async function main() {
  const feePct = Number(process.argv[2] || 0.12);
  const forceRefresh = process.argv.includes('--refresh');

  const base5m = JSON.parse(await fs.readFile(CACHE_5M_PATH, 'utf8'));
  const data1m = await loadOrBuild1mDataset(base5m, forceRefresh);

  // Pre-index 5m & 1m structures per symbol
  const symCtx = new Map();
  for (const [sym, m1] of Object.entries(data1m.oneMinBySym)) {
    const e5 = base5m.enriched[sym];
    if (!e5) continue;

    const p1Idx = new Map();
    for (let i = 0; i < m1.perp1m.length; i++) p1Idx.set(m1.perp1m[i].time, i);
    const s1Idx = new Map();
    for (let i = 0; i < m1.spot1m.length; i++) s1Idx.set(m1.spot1m[i].time, i);

    const p5Idx = new Map();
    const volPref5 = new Float64Array(e5.perpCandles.length + 1);
    for (let i = 0; i < e5.perpCandles.length; i++) {
      p5Idx.set(e5.perpCandles[i].time, i);
      volPref5[i + 1] = volPref5[i] + e5.perpCandles[i].quoteVolume;
    }

    const hist15m = buildBase15mHistory(e5.perpCandles);
    symCtx.set(sym, { e5, m1, p1Idx, s1Idx, p5Idx, volPref5, hist15m });
  }

  console.log(`\n[Stage 2] Running minute-by-minute live-engine simulation across ${data1m.timeline.length} x 1m timestamps (${symCtx.size} coins)...`);

  // Helper: evaluate a symbol at exact 1m timestamp `ts`
  function evalAt1m(sym, ts) {
    const ctx = symCtx.get(sym);
    if (!ctx) return null;
    const { e5, m1, p1Idx, s1Idx, p5Idx, volPref5, hist15m } = ctx;
    const idx1 = p1Idx.get(ts);
    if (idx1 === undefined || idx1 < 15) return null;
    const bar1 = m1.perp1m[idx1];

    // Nearest 5m bucket <= ts for 24h volume, OI, Whale/Retail, Basis
    const b5 = Math.floor(ts / 300_000) * 300_000;
    const idx5 = p5Idx.get(b5);
    if (idx5 === undefined || idx5 < 288) return null;

    const close24hAgo = e5.perpCandles[idx5 - 288].close;
    const change24hPct = ((bar1.close - close24hAgo) / close24hAgo) * 100;
    const quoteVolume24h = volPref5[idx5 + 1] - volPref5[idx5 - 287];

    // Build live 60 x 15m candles: 59 completed 15m bars before current bucket + live in-progress 15m bar from 1m candles
    const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
    const completed15 = [];
    for (let i = hist15m.length - 1; i >= 0 && completed15.length < 59; i--) {
      if (hist15m[i].time < cur15Bucket) completed15.push(hist15m[i]);
    }
    completed15.reverse();

    // Aggregate current in-progress 15m bar from 1m candles [cur15Bucket .. ts]
    let curBar = null;
    for (let j = idx1; j >= 0; j--) {
      const c = m1.perp1m[j];
      if (c.time < cur15Bucket) break;
      if (!curBar) {
        curBar = { time: cur15Bucket, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
      } else {
        curBar.open = c.open;
        if (c.high > curBar.high) curBar.high = c.high;
        if (c.low < curBar.low) curBar.low = c.low;
        curBar.volume += c.volume;
      }
    }
    const candles15 = curBar ? [...completed15, curBar] : completed15;
    if (candles15.length < 30) return null;

    // Real 1m Taker CVD
    const perpCvdSlope = compute1mTakerCvd(m1.perp1m, idx1);
    let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
    const sIdx1 = s1Idx.get(ts);
    if (sIdx1 !== undefined && sIdx1 >= 15) {
      spotCvdSlope = compute1mTakerCvd(m1.spot1m, sIdx1);
    }

    // Real 5m OI & divergence
    const oiUsd = e5.oiCompact[b5] || 0;
    let oiChangePct = 0;
    let oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = e5.oiCompact[e5.perpCandles[idx5 - 12]?.time] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let j = idx5 - 33; j <= idx5 - 6; j++) {
        const v = e5.oiCompact[e5.perpCandles[j]?.time] || 0;
        if (v > peakOi) peakOi = v;
      }
      const last1hHigh = Math.max(...e5.perpCandles.slice(idx5 - 11, idx5 + 1).map((c) => c.high), bar1.high);
      const prev2hHigh = Math.max(...e5.perpCandles.slice(idx5 - 35, idx5 - 11).map((c) => c.high));
      oiDivergenceBearish = peakOi > 0 && last1hHigh > prev2hHigh && oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = e5.whaleCompact[b5] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(e5.fundingArr, ts);
    const retailLongRatioPct =
      e5.retailCompact[b5] !== undefined
        ? e5.retailCompact[b5]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const markPx = e5.markByTime[b5] || bar1.close;
    const indexPx = e5.indexByTime[b5] || bar1.close;
    const perpSpotBasisPct = indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0;
    const btcChg = base5m.btcChangeByTime[b5] ?? 0;

    const ev = evaluateToken({
      symbol: sym,
      exchange: 'BINANCE',
      price: bar1.close,
      change24hPct,
      quoteVolume24h,
      candles: candles15,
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

    return { ev, bar: bar1 };
  }

  // Create 4 wallets to step in parallel at every single 1m timestamp
  const configs = [
    { id: 'A', name: '1. Baseline (Wallet A · 1m Live Engine)', slCap: null, antiChase: false, thesisExits: false, onlyMeanRev: false },
    { id: 'B1', name: '2. 1.8x ATR SL + Anti-Chase Long (24h<=22%, Z<=1.8)', slCap: 1.8, antiChase: true, thesisExits: false, onlyMeanRev: false },
    { id: 'B2', name: '3. 1.8x ATR SL + Anti-Chase Long + Live Thesis Exits', slCap: 1.8, antiChase: true, thesisExits: true, onlyMeanRev: false },
    { id: 'B3', name: '4. 1.8x ATR SL + Mean-Reversion Only (FLIP_SHORT + CAP_FLIP)', slCap: 1.8, antiChase: false, thesisExits: false, onlyMeanRev: true }
  ];

  const wallets = configs.map((c) => ({
    cfg: c,
    open: new Map(),
    closed: [],
    realizedUsd: 0,
    peakEquity: START_BALANCE,
    maxDd: 0
  }));

  let squeezeTrapVetoes = 0;

  for (let tIdx = 0; tIdx < data1m.timeline.length; tIdx++) {
    const ts = data1m.timeline[tIdx];
    const b5 = Math.floor(ts / 300_000) * 300_000;
    const top18 = base5m.rosterByTime[b5] || [];

    // Collect all symbols needing evaluation this minute (Top-18 + any open position)
    const needEval = new Set(top18);
    for (const w of wallets) for (const sym of w.open.keys()) needEval.add(sym);

    const minuteEval = new Map();
    for (const sym of needEval) {
      const res = evalAt1m(sym, ts);
      if (res) {
        minuteEval.set(sym, res);
        if (top18.includes(sym) && res.ev.state.code === 'SQUEEZE_TRAP') squeezeTrapVetoes++;
      }
    }

    // Step each wallet
    for (const w of wallets) {
      const { cfg } = w;

      // 1. Grade open trades
      for (const [sym, tr] of [...w.open.entries()]) {
        const res = minuteEval.get(sym);
        if (!res) continue;
        const { ev, bar } = res;
        const isShort = tr.dir === 'SHORT';
        tr.mins++;
        tr.lastPrice = bar.close;

        const slHit = isShort ? bar.high >= tr.sl : bar.low <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? bar.low <= tr.tp1 : bar.high >= tr.tp1);
        const tp2Hit = isShort ? bar.low <= tr.tp2 : bar.high >= tr.tp2;

        let exitPrice = null;
        let exitReason = null;

        if (slHit) {
          exitPrice = tr.sl;
          exitReason = tr.tp1Done ? 'BE_STOP' : (tr.trailed ? 'TRAIL_STOP' : 'HARD_SL');
        } else if (tp2Hit) {
          exitPrice = tr.tp2;
          exitReason = 'TP2_HIT';
        } else {
          if (tp1Hit) {
            tr.tp1Done = true;
            tr.sl = tr.entry;
          }

          if (cfg.thesisExits && ev) {
            const liveState = ev.state.code;
            const spotCvd = ev.metrics?.spotCvdSlope ?? 0;
            const struct = ev.metrics?.structure || {};
            const curPnlPct = calcLegPnlPct(tr.dir, tr.entry, bar.close);

            const immediateKill = liveState === 'FORCE_EXIT' || (isShort && liveState === 'SQUEEZE_TRAP');
            const opposing = isShort
              ? (liveState === 'CAPITULATION_FLIP' || liveState === 'STRONG_LONG' || (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12))
              : (liveState === 'FLIP_SHORT' || liveState === 'STRONG_SHORT' || (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12));

            if (immediateKill) {
              exitPrice = bar.close;
              exitReason = liveState === 'SQUEEZE_TRAP' ? 'SQUEEZE_EXIT' : 'FORCE_EXIT';
            } else if (opposing) {
              tr.invalidStreak++;
              if (tr.invalidStreak >= 2) {
                exitPrice = bar.close;
                exitReason = 'THESIS_DEAD';
              }
            } else {
              tr.invalidStreak = 0;
            }
          }

          if (exitPrice === null && tr.mins >= MAX_HOLD_1M) {
            exitPrice = bar.close;
            exitReason = 'TIME_EXIT';
          }
        }

        if (exitPrice !== null) {
          const gross = tr.tp1Done
            ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * TP1_SCALE_OUT_PCT +
              calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
            : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          const net = Number((gross - feePct).toFixed(3));
          const usd = Number(((net / 100) * NOTIONAL_USD).toFixed(2));
          w.realizedUsd = Number((w.realizedUsd + usd).toFixed(2));
          w.closed.push({ symbol: sym, state: tr.state, dir: tr.dir, exitReason, net, usd });
          w.open.delete(sym);
        }
      }

      // 2. Scan Top-18 for new entries
      for (const sym of top18) {
        if (w.open.has(sym)) continue;
        const res = minuteEval.get(sym);
        if (!res) continue;
        const { ev, bar } = res;
        const code = ev.state.code;
        if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;

        if (cfg.onlyMeanRev && (code === 'STRONG_LONG' || code === 'STRONG_SHORT')) continue;
        if (cfg.antiChase && code === 'STRONG_LONG' && (ev.change24hPct > 22 || ev.metrics.zScore > 1.8)) continue;

        const avail = START_BALANCE + w.realizedUsd - w.open.size * MARGIN_USD;
        if (avail < MARGIN_USD) continue;

        const dir = ev.tradePlan.direction;
        let sl = ev.tradePlan.stopLoss;
        if (cfg.slCap) {
          const atr = ev.metrics?.volRegime?.atr || bar.close * 0.015;
          sl = dir === 'SHORT'
            ? Math.min(sl, bar.close + atr * cfg.slCap)
            : Math.max(sl, bar.close - atr * cfg.slCap);
        }

        w.open.set(sym, {
          state: code,
          dir,
          entry: bar.close,
          lastPrice: bar.close,
          sl,
          tp1: ev.tradePlan.tp1,
          tp2: ev.tradePlan.tp2,
          tp1Done: false,
          trailed: false,
          invalidStreak: 0,
          mins: 0
        });
      }

      // 3. Equity & DD
      let uUsd = 0;
      for (const t of w.open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
            calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += (raw / 100) * NOTIONAL_USD;
      }
      const eq = START_BALANCE + w.realizedUsd + uUsd;
      if (eq > w.peakEquity) w.peakEquity = eq;
      const dd = ((w.peakEquity - eq) / w.peakEquity) * 100;
      if (dd > w.maxDd) w.maxDd = Number(dd.toFixed(2));
    }
  }

  console.log('\n=== 1-DAY 1-MINUTE LIVE-ENGINE COVERAGE ===');
  console.log({
    window: `${new Date(data1m.timeline[0]).toISOString().slice(0, 16)}Z -> ${new Date(data1m.timeline.at(-1)).toISOString().slice(0, 16)}Z`,
    minutesReplayed: data1m.timeline.length,
    activeTop18Coins: symCtx.size,
    squeezeTrap1mBarsVetoed: squeezeTrapVetoes
  });

  console.log('\n=== 1-DAY 1M LIVE-ENGINE RESULTS ===');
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
    const exitReasons = {};
    for (const t of w.closed) {
      exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
      if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, usd: 0 };
      byState[t.state].trades++;
      if (t.net > 0) byState[t.state].wins++;
      byState[t.state].usd = Number((byState[t.state].usd + t.usd).toFixed(2));
    }
    for (const k of Object.keys(byState)) byState[k].wr = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));

    console.log(JSON.stringify({
      name: w.cfg.name,
      closedTrades: w.closed.length,
      stillOpen: w.open.size,
      wr: Number(((wins.length / Math.max(1, w.closed.length)) * 100).toFixed(1)),
      pf: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      avgW: Number((gw / Math.max(1, wins.length)).toFixed(2)),
      avgL: Number((-gl / Math.max(1, losses.length)).toFixed(2)),
      realizedUsd: w.realizedUsd,
      unrealizedUsd: Number(uUsd.toFixed(2)),
      endingEquity: endEq,
      returnPct: Number((((endEq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDdPct: w.maxDd,
      exitReasons,
      byState
    }, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
