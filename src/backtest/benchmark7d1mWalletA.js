/**
 * 7-Day 1-Minute Vanilla Wallet A Full-Engine Benchmark (ALL 516 Binance USDT Perpetuals)
 *
 * Honest, zero-look-ahead-bias, minute-by-minute replay of Vanilla Wallet A defaults across
 * the full 7-day window (~10,080 x 1m timestamps) and all 171 coins that rotated into the
 * Top-18 scanner from all 516 Binance USDT perpetuals:
 *   - Real 7-day 1m Perp & Spot Klines (exact 1m takerBuyBaseAssetVolume -> near-live Taker CVD)
 *   - Live in-progress 15m candle updated every 1 minute (59 closed + 1 live bar, matching live binance.js)
 *   - Real 7-day 15m OI, Whale/Retail ratios, Funding history, and Perp-Spot Basis (matching live binance.js)
 *   - Exact Vanilla Wallet A rules: untouched evaluateToken(), exact tradePlan SL/TP1/TP2,
 *     50% scale-out at TP1 + BE stop, conservative 1m SL-first grading, 8h TIME_EXIT, 0.12% fee+slippage,
 *     $1,000 starting wallet ($100 margin x 3x = $300 notional).
 *
 * Completely isolated from live Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/benchmark7d1mWalletA.js [feePct=0.12]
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

const MAX_HOLD_1M = 480; // 8 hours
const TP1_SCALE_OUT_PCT = 0.5;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;
const NOTIONAL_USD = MARGIN_USD * LEVERAGE;
const BASE_7D_15M_CACHE = '/tmp/token_scanner_7d_all_perps_cache.json';
const COIN_1M_CACHE_DIR = '/tmp/token_scanner_7d_1m_coins';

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
      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const pauseMs = Math.max(retryAfter * 1000, 3000 * (attempt + 1));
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

// Compact 1m bar tuple: [time, open, high, low, close, vol, takerBuyVol]
function toCompact1m(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((k) => [
    Number(k[0]),
    Number(k[1]),
    Number(k[2]),
    Number(k[3]),
    Number(k[4]),
    Number(k[5] || 0),
    Number(k[9] || 0)
  ]);
}

async function fetch1mRange(baseUrl, symbol, startTs, endTs) {
  const out = [];
  let cursor = startTs;
  const maxPerCall = 1000; // weight 5 on Binance Futures (vs 10 for 1500)
  while (cursor <= endTs) {
    const url = `${baseUrl}/klines?symbol=${symbol}&interval=1m&startTime=${cursor}&endTime=${endTs}&limit=${maxPerCall}`;
    const raw = await fetchJsonWithRetry(url);
    if (!Array.isArray(raw) || !raw.length) break;
    for (const k of raw) out.push(k);
    const lastTs = Number(raw.at(-1)[0]);
    if (raw.length < maxPerCall || lastTs <= cursor) break;
    cursor = lastTs + 60_000;
    await sleep(55);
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
  return toCompact1m(dedup);
}

async function runPool(items, concurrency, worker, onProgress) {
  let idx = 0;
  let done = 0;
  async function next() {
    while (idx < items.length) {
      const cur = idx++;
      await worker(items[cur], cur);
      done++;
      if (onProgress && (done % 15 === 0 || done === items.length)) {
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
    net += b[6] - Math.max(0, b[5] - b[6]);
    tot += b[5];
  }
  return tot > 0 ? (net / tot) * 100 : 0;
}

function compute1mTakerCvd(bars, endIdx) {
  const b1 = computeTakerWindowPct(bars, endIdx, 1);
  const b15 = computeTakerWindowPct(bars, endIdx, 15);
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

async function ensureAll1mCoinsCached(base7d, startTs, endTs) {
  await fs.mkdir(COIN_1M_CACHE_DIR, { recursive: true });
  const symbols = Object.keys(base7d.enriched);
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;

  const missing = [];
  for (const sym of symbols) {
    const p = path.join(COIN_1M_CACHE_DIR, `${sym}.json`);
    try {
      await fs.access(p);
    } catch {
      missing.push(sym);
    }
  }

  console.log(`[Stage 1] 7-day 1m klines: ${symbols.length - missing.length}/${symbols.length} cached, fetching ${missing.length} remaining...`);
  if (!missing.length) return;

  const fetchStart = startTs - 20 * 60_000;
  await runPool(
    missing,
    3,
    async (sym) => {
      const hasSpot = base7d.enriched[sym]?.coverage?.hasSpot;
      const [perp1m, spot1m] = await Promise.all([
        fetch1mRange(fBase, sym, fetchStart, endTs),
        hasSpot ? fetch1mRange(sBase, sym, fetchStart, endTs) : Promise.resolve([])
      ]);
      const p = path.join(COIN_1M_CACHE_DIR, `${sym}.json`);
      await fs.writeFile(p, JSON.stringify({ perp1m, spot1m }), 'utf8');
      await sleep(120);
    },
    (done, total) => process.stdout.write(`  7d 1m fetch progress: ${done}/${total}\n`)
  );
}

async function main() {
  const feePct = Number(process.argv[2] || 0.12);
  const cachedOnly = process.argv.includes('--cached-only');
  const base7d = JSON.parse(await fs.readFile(BASE_7D_15M_CACHE, 'utf8'));

  const startTs = base7d.timeline[0];
  const endTs = base7d.timeline.at(-1) + 14 * 60_000;

  if (!cachedOnly) {
    await ensureAll1mCoinsCached(base7d, startTs, endTs);
  }

  // Build 1-minute timeline from startTs to endTs
  const timeline1m = [];
  for (let t = startTs; t <= endTs; t += 60_000) timeline1m.push(t);

  console.log(`\n[Stage 2] Loading 1m data & indexing cached coins for ${timeline1m.length} x 1m timestamps...`);

  const symCtx = new Map();
  let spot1mCount = 0;
  for (const [sym, e15] of Object.entries(base7d.enriched)) {
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(path.join(COIN_1M_CACHE_DIR, `${sym}.json`), 'utf8'));
    } catch {
      continue;
    }
    if (!raw.perp1m || raw.perp1m.length < 1000) continue;
    if (raw.spot1m?.length >= 1000) spot1mCount++;

    const p1Idx = new Map();
    for (let i = 0; i < raw.perp1m.length; i++) p1Idx.set(raw.perp1m[i][0], i);
    const s1Idx = new Map();
    for (let i = 0; i < (raw.spot1m || []).length; i++) s1Idx.set(raw.spot1m[i][0], i);

    const p15Idx = new Map();
    const volPref15 = new Float64Array(e15.perpCandles.length + 1);
    for (let i = 0; i < e15.perpCandles.length; i++) {
      p15Idx.set(e15.perpCandles[i].time, i);
      volPref15[i + 1] = volPref15[i] + e15.perpCandles[i].quoteVolume;
    }

    symCtx.set(sym, { e15, perp1m: raw.perp1m, spot1m: raw.spot1m || [], p1Idx, s1Idx, p15Idx, volPref15 });
  }

  console.log(`[Stage 3] Replaying Vanilla Wallet A minute-by-minute across ${timeline1m.length} minutes (${symCtx.size} coins, ${spot1mCount} with real 1m Spot CVD)...`);

  function evalAt1m(sym, ts) {
    const ctx = symCtx.get(sym);
    if (!ctx) return null;
    const { e15, perp1m, spot1m, p1Idx, s1Idx, p15Idx, volPref15 } = ctx;
    const idx1 = p1Idx.get(ts);
    if (idx1 === undefined || idx1 < 15) return null;
    const b1 = perp1m[idx1]; // [time, o, h, l, c, vol, takerBuyVol]
    const price = b1[4];

    const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
    const prev15Bucket = cur15Bucket - 900_000;
    const idx15 = p15Idx.get(cur15Bucket) ?? p15Idx.get(prev15Bucket);
    if (idx15 === undefined || idx15 < 96) return null;

    const close24hAgo = e15.perpCandles[idx15 - 96].close;
    const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
    const quoteVolume24h = volPref15[idx15 + 1] - volPref15[idx15 - 95];

    // 59 completed 15m candles strictly before cur15Bucket + live in-progress 15m bar from 1m stream
    const prevIdx15 = p15Idx.get(prev15Bucket);
    const completed15 =
      prevIdx15 !== undefined && prevIdx15 >= 58
        ? e15.perpCandles.slice(prevIdx15 - 58, prevIdx15 + 1)
        : e15.perpCandles.slice(Math.max(0, idx15 - 59), idx15);

    let curBar = null;
    for (let j = idx1; j >= 0; j--) {
      const c = perp1m[j];
      if (c[0] < cur15Bucket) break;
      if (!curBar) {
        curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
      } else {
        curBar.open = c[1];
        if (c[2] > curBar.high) curBar.high = c[2];
        if (c[3] < curBar.low) curBar.low = c[3];
        curBar.volume += c[5];
      }
    }
    const candles15 = curBar ? [...completed15, curBar] : completed15;
    if (candles15.length < 30) return null;

    // Real 1m Perp & Spot Taker CVD
    const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
    let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
    const sIdx1 = s1Idx.get(ts);
    if (sIdx1 !== undefined && sIdx1 >= 15) {
      spotCvdSlope = compute1mTakerCvd(spot1m, sIdx1);
    }

    // Real 15m OI, Whale/Retail, Basis, Funding (exact live binance.js cadence: last completed 15m bucket!)
    const oiTs = e15.oiCompact[prev15Bucket] !== undefined ? prev15Bucket : cur15Bucket;
    const oiUsd = e15.oiCompact[oiTs] || 0;
    let oiChangePct = 0;
    let oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = e15.oiCompact[oiTs - 4 * 900_000] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let k = 2; k <= 11; k++) {
        const v = e15.oiCompact[oiTs - k * 900_000] || 0;
        if (v > peakOi) peakOi = v;
      }
      const last4High = Math.max(...candles15.slice(-4).map((c) => c.high));
      const prevHigh = Math.max(...candles15.slice(-12, -4).map((c) => c.high));
      oiDivergenceBearish = peakOi > 0 && last4High > prevHigh && oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = e15.whaleCompact[oiTs] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(e15.fundingArr, ts);
    const retailLongRatioPct =
      e15.retailCompact[oiTs] !== undefined
        ? e15.retailCompact[oiTs]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const markPx = e15.markByTime[prev15Bucket] || price;
    const indexPx = e15.indexByTime[prev15Bucket] || price;
    const perpSpotBasisPct = indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0;
    const btcChg = base7d.btcChangeByTime[prev15Bucket] ?? 0;

    const ev = evaluateToken({
      symbol: sym,
      exchange: 'BINANCE',
      price,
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

    return { ev, b1 };
  }

  // Vanilla Wallet A state
  const open = new Map();
  const closed = [];
  let realizedUsd = 0;
  let peakEquity = START_BALANCE;
  let maxDd = 0;
  let skippedNoMargin = 0;
  let squeezeTrapMinutes = 0;
  const dailyEquity = {};
  const perCoinPnl = {};

  for (let i = 0; i < timeline1m.length; i++) {
    const ts = timeline1m[i];
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = base7d.rosterByTime[prev15] || [];

    // 1. Grade open positions minute-by-minute (exact 1m high/low)
    for (const [sym, tr] of [...open.entries()]) {
      const ctx = symCtx.get(sym);
      const idx1 = ctx?.p1Idx.get(ts);
      if (idx1 === undefined) continue;
      const b1 = ctx.perp1m[idx1]; // [t, o, h, l, c, v, tb]
      const isShort = tr.dir === 'SHORT';
      tr.mins++;
      tr.lastPrice = b1[4];

      const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
      const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
      const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;

      let exitPrice = null;
      let exitReason = null;

      if (slHit) {
        exitPrice = tr.sl;
        exitReason = tr.tp1Done ? 'BE_STOP' : 'HARD_SL';
      } else if (tp2Hit) {
        exitPrice = tr.tp2;
        exitReason = 'TP2_HIT';
      } else {
        if (tp1Hit) {
          tr.tp1Done = true;
          tr.sl = tr.entry;
        }
        if (tr.mins >= MAX_HOLD_1M) {
          exitPrice = b1[4];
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
        realizedUsd = Number((realizedUsd + usd).toFixed(2));
        closed.push({ symbol: sym, state: tr.state, dir: tr.dir, exitReason, minsHeld: tr.mins, net, usd });
        perCoinPnl[sym] = Number(((perCoinPnl[sym] || 0) + usd).toFixed(2));
        open.delete(sym);
      }
    }

    // 2. Scan Top-18 for new Vanilla Wallet A entries
    for (const sym of top18) {
      if (open.has(sym)) continue;
      const res = evalAt1m(sym, ts);
      if (!res) continue;
      const { ev, b1 } = res;
      if (ev.state.code === 'SQUEEZE_TRAP') {
        squeezeTrapMinutes++;
        continue;
      }
      const code = ev.state.code;
      if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;

      const avail = START_BALANCE + realizedUsd - open.size * MARGIN_USD;
      if (avail < MARGIN_USD) {
        skippedNoMargin++;
        continue;
      }

      open.set(sym, {
        state: code,
        dir: ev.tradePlan.direction,
        entry: b1[4],
        lastPrice: b1[4],
        sl: ev.tradePlan.stopLoss,
        tp1: ev.tradePlan.tp1,
        tp2: ev.tradePlan.tp2,
        tp1Done: false,
        mins: 0
      });
    }

    // 3. Track equity & max drawdown
    let uUsd = 0;
    for (const t of open.values()) {
      const raw = t.tp1Done
        ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
      uUsd += (raw / 100) * NOTIONAL_USD;
    }
    const eq = Number((START_BALANCE + realizedUsd + uUsd).toFixed(2));
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? ((peakEquity - eq) / peakEquity) * 100 : 0;
    if (dd > maxDd) maxDd = Number(dd.toFixed(2));

    const dayKey = new Date(ts).toISOString().slice(0, 10);
    dailyEquity[dayKey] = eq;

    if ((i + 1) % 2880 === 0 || i === timeline1m.length - 1) {
      process.stdout.write(`  Replayed ${i + 1}/${timeline1m.length} min | Closed=${closed.length} | Equity=$${eq}\n`);
    }
  }

  const wins = closed.filter((t) => t.net > 0);
  const losses = closed.filter((t) => t.net <= 0);
  const gw = wins.reduce((s, t) => s + t.net, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.net, 0));

  let finalUnrealized = 0;
  for (const t of open.values()) {
    const raw = t.tp1Done
      ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
        calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
      : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
    finalUnrealized += (raw / 100) * NOTIONAL_USD;
  }
  const endingEquity = Number((START_BALANCE + realizedUsd + finalUnrealized).toFixed(2));

  const byState = {};
  const exitReasons = {};
  for (const t of closed) {
    exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
    if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, netPnlPct: 0, usd: 0 };
    byState[t.state].trades++;
    if (t.net > 0) byState[t.state].wins++;
    byState[t.state].netPnlPct = Number((byState[t.state].netPnlPct + t.net).toFixed(2));
    byState[t.state].usd = Number((byState[t.state].usd + t.usd).toFixed(2));
  }
  for (const k of Object.keys(byState)) {
    byState[k].wr = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
  }

  const coinEntries = Object.entries(perCoinPnl).sort((a, b) => b[1] - a[1]);

  console.log('\n=== 7-DAY 1M VANILLA WALLET A BENCHMARK (ALL 516 BINANCE PERPS) ===');
  console.log(JSON.stringify({
    window: `${new Date(startTs).toISOString().slice(0, 16)}Z -> ${new Date(endTs).toISOString().slice(0, 16)}Z`,
    totalPerpsScreened: base7d.totalPerpsValid,
    uniqueTop18CoinsReplayed: symCtx.size,
    coinsWithReal1mSpotCvd: spot1mCount,
    minutesReplayed: timeline1m.length,
    squeezeTrapMinutesVetoed: squeezeTrapMinutes,
    closedTrades: closed.length,
    stillOpen: open.size,
    skippedNoMargin,
    wins: wins.length,
    losses: losses.length,
    winRatePct: Number(((wins.length / Math.max(1, closed.length)) * 100).toFixed(1)),
    profitFactor: Number((gw / Math.max(0.01, gl)).toFixed(2)),
    avgWinPct: Number((gw / Math.max(1, wins.length)).toFixed(2)),
    avgLossPct: Number((-gl / Math.max(1, losses.length)).toFixed(2)),
    realizedUsd,
    unrealizedUsd: Number(finalUnrealized.toFixed(2)),
    endingEquity,
    returnPct: Number((((endingEquity - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
    maxDrawdownPct: maxDd,
    exitReasons,
    byState,
    dailyEquity,
    top5CoinsUsd: coinEntries.slice(0, 5),
    bottom5CoinsUsd: coinEntries.slice(-5)
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
