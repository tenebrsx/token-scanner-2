/**
 * 30-Day 1-Minute Zero-Leak Full-Engine Benchmark (ALL Rotating Binance USDT Perpetuals)
 *
 * Prerequisite: Run `node src/backtest/benchmark30dWalletA.js 30 0.12` first to build:
 *   - /tmp/token_scanner_30d_meta.json
 *   - /tmp/token_scanner_30d_roster.json
 *   - /tmp/token_scanner_30d_klines/<SYM>.json
 *   - /tmp/token_scanner_30d_enriched/<SYM>.json
 *
 * This script:
 *   - Stage A: Downloads 30 days of real 1-minute Perp + Spot klines for every rotating Top-18 coin
 *              into resumable per-coin cache `/tmp/token_scanner_30d_1m_coins/<SYM>.json` with strict
 *              Binance rate-limit throttling & 429/418 backoff (never caches empty 0-bar failures).
 *   - Stage B: Replays every single minute (~43,200 minutes) with ZERO look-ahead bias:
 *              * Roster at minute `t` comes strictly from `prev15Bucket`
 *              * Completed 15m candles end at `prev15Bucket`, live partial candle built strictly from 1m bars <= `t`
 *              * OI, Whale, Retail come strictly from `prev1h` completed bucket
 *              * Mark/Index & BTC RS come strictly from `prev15Bucket`
 *              * Exact 8h funding settlement PnL + 0.12% fee+slippage + 0.20% slippage stress column
 *              * Includes Vanilla Wallet A, Live Wallet B, Full Stack, Watchlist Sniper, and Champion stacks
 *
 * Completely isolated from live Wallet A and Wallet B.
 * Usage: node src/backtest/benchmark30d1m.js [feePct=0.12]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { evaluateToken } from '../engine/stateMachine.js';

const ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP']);
const MAX_HOLD_1M = 480; // 8 hours
const TP1_SCALE_OUT_PCT = 0.5;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;
const FEE_PCT = Number(process.argv[2] || 0.12);

const META_PATH = '/tmp/token_scanner_30d_meta.json';
const ROSTER_PATH = '/tmp/token_scanner_30d_roster.json';
const KLINES_15M_DIR = '/tmp/token_scanner_30d_klines';
const ENRICH_DIR = '/tmp/token_scanner_30d_enriched';
const COIN_1M_DIR = '/tmp/token_scanner_30d_1m_coins';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rateLimitBackoff = { fapi: 0, spot: 0 };

async function fetchJsonWithRetry(url, bucket = 'fapi', retries = 12) {
  const softWeightCap = bucket === 'spot' ? 4500 : 1850;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const waitGlobal = (rateLimitBackoff[bucket] || 0) - Date.now();
    if (waitGlobal > 0) await sleep(waitGlobal);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const usedWeight = Number(res.headers.get('x-mbx-used-weight-1m') || 0);
      if (usedWeight >= softWeightCap) {
        rateLimitBackoff[bucket] = Math.max(rateLimitBackoff[bucket] || 0, Date.now() + 12000);
      }
      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const pauseMs = Math.max(retryAfter * 1000 + 2000, Math.min(180000, 30000 * (attempt + 1)));
        console.log(`  [rate-limit ${bucket} ${res.status}] pausing ${(pauseMs / 1000).toFixed(0)}s (usedWeight=${usedWeight})...`);
        rateLimitBackoff[bucket] = Math.max(rateLimitBackoff[bucket] || 0, Date.now() + pauseMs);
        await sleep(pauseMs);
        continue;
      }
      if (res.status >= 500) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt < retries) await sleep(2000 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// Compact 1m tuple: [time, open, high, low, close, vol, takerBuyVol]
async function fetch1mRange(urlBase, symbol, startTs, endTs, { maxPerCall = 1000, bucket = 'fapi' } = {}) {
  const out = [];
  let cursor = startTs;
  let failed = false;
  while (cursor <= endTs) {
    const url = `${urlBase}?symbol=${symbol}&interval=1m&startTime=${cursor}&endTime=${endTs}&limit=${maxPerCall}`;
    const raw = await fetchJsonWithRetry(url, bucket);
    if (raw === null) {
      failed = true;
      break;
    }
    if (!Array.isArray(raw) || !raw.length) break;
    for (const k of raw) {
      out.push([
        Number(k[0]),
        Number(k[1]),
        Number(k[2]),
        Number(k[3]),
        Number(k[4]),
        Number(k[5] || 0),
        Number(k[9] || 0)
      ]);
    }
    const lastTs = Number(raw.at(-1)[0]);
    if (raw.length < maxPerCall || lastTs <= cursor) break;
    cursor = lastTs + 60_000;
    await sleep(60);
  }
  const seen = new Set();
  const dedup = [];
  for (const k of out) {
    if (!seen.has(k[0])) {
      seen.add(k[0]);
      dedup.push(k);
    }
  }
  dedup.sort((a, b) => a[0] - b[0]);
  return { bars: dedup, failed };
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
  return Number(Math.max(-100, Math.min(100, (b1 * 0.7 + b15 * 0.3) * 3.5)).toFixed(1));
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

function calcLegPnlPct(dir, entry, exit) {
  return dir === 'SHORT' ? ((entry - exit) / entry) * 100 : ((exit - entry) / entry) * 100;
}

async function main() {
  await fs.mkdir(COIN_1M_DIR, { recursive: true });

  const meta = JSON.parse(await fs.readFile(META_PATH, 'utf8'));
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const rotatingSymbols = roster.rotatingSymbols;
  const startTs = meta.timeline[0];
  const endTs = meta.timeline.at(-1) + 14 * 60_000;

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;

  // Stage A: Resumable 30d 1m Perp + Spot download (skip only valid >=1000-bar caches)
  const missing = [];
  for (const sym of rotatingSymbols) {
    const p = path.join(COIN_1M_DIR, `${sym}.json`);
    try {
      const st = await fs.stat(p);
      if (st.size < 5000) {
        missing.push(sym);
      }
    } catch {
      missing.push(sym);
    }
  }
  console.log(`[30d 1m Stage A] ${rotatingSymbols.length - missing.length}/${rotatingSymbols.length} valid coins cached, fetching ${missing.length} remaining...`);

  if (missing.length) {
    const spotInfo = await fetchJsonWithRetry(`${sBase}/exchangeInfo`, 'spot');
    const spotSet = new Set(
      (spotInfo?.symbols || []).filter((s) => s.status === 'TRADING').map((s) => s.symbol)
    );

    const CONCURRENCY = Number(process.env.DOWNLOAD_CONCURRENCY || 3);
    let nextIdx = 0;
    let done = 0;
    let saved = 0;
    let skippedFail = 0;
    const t0 = Date.now();

    const worker = async () => {
      while (nextIdx < missing.length) {
        const sym = missing[nextIdx++];
        const hasSpot = spotSet.has(sym);
        const [perpRes, spotRes] = await Promise.all([
          fetch1mRange(`${fBase}/klines`, sym, startTs - 15 * 60_000, endTs, { maxPerCall: 1500, bucket: 'fapi' }),
          hasSpot
            ? fetch1mRange(`${sBase}/klines`, sym, startTs - 15 * 60_000, endTs, { maxPerCall: 1000, bucket: 'spot' })
            : Promise.resolve({ bars: [], failed: false })
        ]);
        if (perpRes.failed || perpRes.bars.length < 1000) {
          skippedFail++;
          done++;
          console.log(`  [warn] ${sym} incomplete (perp=${perpRes.bars.length}, failed=${perpRes.failed}) — NOT cached`);
          continue;
        }
        await fs.writeFile(
          path.join(COIN_1M_DIR, `${sym}.json`),
          JSON.stringify({ perp1m: perpRes.bars, spot1m: spotRes.bars }),
          'utf8'
        );
        saved++;
        done++;
        if (done % 5 === 0 || done === missing.length) {
          const elapsedMin = (Date.now() - t0) / 60_000;
          const ratePerMin = done / Math.max(0.01, elapsedMin);
          const etaMin = ((missing.length - done) / Math.max(0.01, ratePerMin)).toFixed(1);
          console.log(`  1m download: ${done}/${missing.length} (saved=${saved}, fail=${skippedFail}, ${sym}, perp=${perpRes.bars.length}, spot=${spotRes.bars.length}) | ETA ~${etaMin}m`);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, () => worker()));
  }

  // Stage B: Chronological 30d 1m Replay (~43,200 minutes)
  console.log(`\n[30d 1m Stage B] Loading ${rotatingSymbols.length} coins into memory for zero-leak 1m replay...`);
  const timeline1m = [];
  for (let t = startTs; t <= endTs; t += 60_000) timeline1m.push(t);

  const symCtx = new Map();
  let spotCov = 0;
  for (const sym of rotatingSymbols) {
    let raw1m, bars15, enr;
    try {
      raw1m = JSON.parse(await fs.readFile(path.join(COIN_1M_DIR, `${sym}.json`), 'utf8'));
      bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
      enr = JSON.parse(await fs.readFile(path.join(ENRICH_DIR, `${sym}.json`), 'utf8'));
    } catch { continue; }
    if (!raw1m.perp1m || raw1m.perp1m.length < 1000) continue;

    const p1Idx = new Map();
    const s1Idx = new Map();
    const p15Idx = new Map();
    for (let i = 0; i < raw1m.perp1m.length; i++) p1Idx.set(raw1m.perp1m[i][0], i);
    for (let i = 0; i < (raw1m.spot1m || []).length; i++) s1Idx.set(raw1m.spot1m[i][0], i);
    if ((raw1m.spot1m || []).length >= 1000) spotCov++;

    const volPref15 = new Float64Array(bars15.length + 1);
    const candles15Obj = new Array(bars15.length);
    for (let i = 0; i < bars15.length; i++) {
      const b = bars15[i];
      p15Idx.set(b[0], i);
      volPref15[i + 1] = volPref15[i] + b[6];
      candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
    }
    symCtx.set(sym, { enr, candles15Obj, perp1m: raw1m.perp1m, spot1m: raw1m.spot1m || [], p1Idx, s1Idx, p15Idx, volPref15 });
  }

  console.log(`Loaded ${symCtx.size}/${rotatingSymbols.length} coins (${spotCov} with real 1m Spot CVD). Replaying ${timeline1m.length} minutes...`);

  function evalAt1m(sym, ts) {
    const ctx = symCtx.get(sym);
    if (!ctx) return null;
    const { enr, candles15Obj, perp1m, spot1m, p1Idx, s1Idx, p15Idx, volPref15 } = ctx;
    const idx1 = p1Idx.get(ts);
    if (idx1 === undefined || idx1 < 15) return null;

    const b1 = perp1m[idx1];
    const price = b1[4];
    const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
    const prev15Bucket = cur15Bucket - 900_000;
    const prevIdx15 = p15Idx.get(prev15Bucket);
    if (prevIdx15 === undefined || prevIdx15 < 96) return null;

    const close24hAgo = candles15Obj[prevIdx15 - 95].close;
    const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
    const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];

    const completed15 = candles15Obj.slice(Math.max(0, prevIdx15 - 58), prevIdx15 + 1);
    let curBar = null;
    for (let j = idx1; j >= 0; j--) {
      const c = perp1m[j];
      if (c[0] < cur15Bucket) break;
      if (!curBar) curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
      else {
        curBar.open = c[1];
        if (c[2] > curBar.high) curBar.high = c[2];
        if (c[3] < curBar.low) curBar.low = c[3];
        curBar.volume += c[5];
      }
    }
    const candles15 = curBar ? [...completed15, curBar] : completed15;
    if (candles15.length < 30) return null;

    const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
    let spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
    const sIdx1 = s1Idx.get(ts);
    if (sIdx1 !== undefined && sIdx1 >= 15) spotCvdSlope = compute1mTakerCvd(spot1m, sIdx1);

    // Strict previous completed 1h bucket (zero future peek)
    const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
    const oiUsd = enr.oi1h[prev1h] || 0;
    let oiChangePct = 0;
    let oiDivergenceBearish = false;
    if (oiUsd > 0) {
      const earlierOi = enr.oi1h[prev1h - 3_600_000] || oiUsd;
      oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      let peakOi = 0;
      for (let k = 1; k <= 3; k++) {
        const v = enr.oi1h[prev1h - k * 3_600_000] || 0;
        if (v > peakOi) peakOi = v;
      }
      oiDivergenceBearish =
        peakOi > 0 &&
        Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
        oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = enr.whale1h[prev1h] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(enr.fundingArr, ts);
    const retailLongRatioPct =
      enr.retail1h[prev1h] !== undefined
        ? enr.retail1h[prev1h]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const markPx = enr.markByTime[prev15Bucket] || price;
    const indexPx = enr.indexByTime[prev15Bucket] || price;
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
      perpSpotBasisPct: indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0,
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
      btcRelativeStrengthPct: Number((change24hPct - (meta.btcChangeByTime[prev15Bucket] ?? 0)).toFixed(2)),
      sectorLaggardAlert: false,
      pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
    });

    const slice48 = candles15.slice(-48);
    let low48 = Infinity;
    for (const c of slice48) if (c.low < low48) low48 = c.low;
    const atr = ev.metrics?.volRegime?.atr || price * 0.015;
    const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
    const vwap = ev.metrics?.vwap || 0;

    return { ev, b1, change24hPct, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope, fundingRate, nextFundingTimeMs, distToLowAtr, atr, vwap };
  }

  const configs = [
    { name: '1. VANILLA WALLET A (Baseline, Pure SL/TP)', fixLong: false, minOi: 0, capLongs: false, useMain: true, useWatchlist: false, thesisMode: 'NONE', floorGuard: false, breadthSs: false, fundUnwind: false, posFundPre: false, profitLock: false, tierSize: false },
    { name: '2. LIVE WALLET B CORE (#2 Fixed STRONG_LONG + 1.8x Long SL + All Thesis)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: false, thesisMode: 'ALL', floorGuard: false, breadthSs: false, fundUnwind: false, posFundPre: false, profitLock: false, tierSize: false },
    { name: '3. FULL STACK LIVE (#2 + Watchlist Sniper + All Thesis)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, thesisMode: 'ALL', floorGuard: false, breadthSs: false, fundUnwind: false, posFundPre: false, profitLock: false, tierSize: false },
    { name: '4. FULL STACK PURE SL/TP (#2 + Watchlist Sniper, No Thesis)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, thesisMode: 'NONE', floorGuard: false, breadthSs: false, fundUnwind: false, posFundPre: false, profitLock: false, tierSize: false },
    { name: '5. WATCHLIST SNIPER ONLY (Standalone + Thesis)', fixLong: false, minOi: 0, capLongs: false, useMain: false, useWatchlist: true, thesisMode: 'ALL', floorGuard: false, breadthSs: false, fundUnwind: false, posFundPre: false, profitLock: false, tierSize: false },
    { name: '6. CHAMPION FLAT ($100x3x: Sel.Thesis + Floor + Breadth>70 + FundUnwind + PosFundPre + ProfitLock)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, thesisMode: 'SELECTIVE', floorGuard: true, breadthSs: true, fundUnwind: true, posFundPre: true, profitLock: true, tierSize: false, capShortSl8: false, compound: false },
    { name: '7. CHAMPION FLAT + CAP SHORT SL <= 8%', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, thesisMode: 'SELECTIVE', floorGuard: true, breadthSs: true, fundUnwind: true, posFundPre: true, profitLock: true, tierSize: false, capShortSl8: true, compound: false },
    { name: '8. WALLET C: CHAMPION + 10% COMP (CAP $250) + CAP SHORT SL <= 8%', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true, thesisMode: 'SELECTIVE', floorGuard: true, breadthSs: true, fundUnwind: true, posFundPre: true, profitLock: true, tierSize: false, capShortSl8: true, compound: true }
  ];

  // Index funding settlement timestamps per symbol for O(1) exact 8h funding PnL lookup
  const fundingByTime = new Map();
  for (const [sym, ctx] of symCtx.entries()) {
    const fMap = new Map();
    for (const f of ctx.enr.fundingArr || []) {
      const aligned = Math.floor(f.time / 60_000) * 60_000;
      fMap.set(aligned, f.rate);
    }
    fundingByTime.set(sym, fMap);
  }

  const states = configs.map((cfg) => ({
    cfg,
    open: new Map(),
    closed: [],
    realizedUsd: 0,
    totalFundingUsd: 0,
    peakEquity: START_BALANCE,
    maxDd: 0,
    skippedNoMargin: 0,
    dailyPnl: {},
    perCoinUsd: {}
  }));

  const watchlist = new Map();
  const cooldownUntil = new Map();
  const fundArmed = new Map();
  const fundCooldown = new Map();
  const posPreCooldown = new Map();

  for (let i = 0; i < timeline1m.length; i++) {
    const ts = timeline1m[i];
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = roster.rosterByTime[prev15] || [];

    const evalCache = new Map();
    const getEval = (sym) => {
      if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts));
      return evalCache.get(sym);
    };

    let greenCnt = 0;
    let validCnt = 0;
    for (const sym of top18) {
      const r = getEval(sym);
      if (!r) continue;
      validCnt++;
      if (r.change24hPct > 0) greenCnt++;
    }
    const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;

    // Watchlist Sniper arm
    for (const sym of top18) {
      if (watchlist.has(sym) || (cooldownUntil.get(sym) || 0) > ts) continue;
      const r = getEval(sym);
      if (!r) continue;
      const code = r.ev.state.code;
      const z = r.ev.metrics?.zScore ?? 0;
      if (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0)) {
        watchlist.set(sym, { armedTs: ts, peakPrice: r.b1[2], peakTs: ts, peakOi: r.oiUsd || 0 });
      }
    }

    // Negative Post-Funding Unwind arm
    for (const sym of top18) {
      const fRate = fundingByTime.get(sym)?.get(ts);
      if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
        const r = getEval(sym);
        if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2], rate: fRate });
      }
    }

    const fundUnwindSignals = [];
    for (const [sym, fa] of [...fundArmed.entries()]) {
      const minsSince = (ts - fa.settledTs) / 60_000;
      if (minsSince > 25) { fundArmed.delete(sym); continue; }
      const r = getEval(sym);
      if (!r) continue;
      if (r.b1[2] > fa.payoutHigh) fa.payoutHigh = r.b1[2];
      if (minsSince < 2) continue;
      const price = r.b1[4];
      const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
      if (notVetoed && r.spotCvdSlope <= -10 && price < fa.payoutPrice * 0.996 && (r.vwap <= 0 || price > r.vwap * 0.98)) {
        const sl = Number((fa.payoutHigh + r.atr * 0.5).toPrecision(6));
        const slDistPct = ((sl - price) / price) * 100;
        if (slDistPct >= 1.2 && slDistPct <= 6.0) {
          fundUnwindSignals.push({ sym, entry: price, sl, tp1: Number((price - r.atr * 1.5).toPrecision(6)), tp2: Number((price - r.atr * 3.2).toPrecision(6)), atr: r.atr });
          fundArmed.delete(sym);
          fundCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
        }
      }
    }

    // Positive Pre-Funding Unwind (T-20m to T-2m before 8h clock when funding >= +0.05%)
    const posFundPreSignals = [];
    for (const sym of top18) {
      if ((posPreCooldown.get(sym) || 0) > ts) continue;
      const r = getEval(sym);
      if (!r) continue;
      const minsToFunding = (r.nextFundingTimeMs - ts) / 60_000;
      if (minsToFunding >= 2 && minsToFunding <= 20 && r.fundingRate >= 0.0005 && r.spotCvdSlope <= -12 && r.b1[4] < r.b1[1]) {
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        if (notVetoed && r.distToLowAtr >= 1.0) {
          const price = r.b1[4];
          const sl = Number((r.b1[2] + r.atr * 1.2).toPrecision(6));
          const slDistPct = ((sl - price) / price) * 100;
          if (slDistPct >= 1.2 && slDistPct <= 6.0) {
            posFundPreSignals.push({ sym, entry: price, sl, tp1: Number((price - r.atr * 1.5).toPrecision(6)), tp2: Number((price - r.atr * 3.2).toPrecision(6)), atr: r.atr });
            posPreCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
          }
        }
      }
    }

    const watchlistSignals = [];
    for (const [sym, wl] of [...watchlist.entries()]) {
      if (ts - wl.armedTs > 8 * 60 * 60 * 1000) {
        watchlist.delete(sym);
        continue;
      }
      const r = getEval(sym);
      if (!r) continue;
      const { ev, b1, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope } = r;
      const price = b1[4];
      const vwap = ev.metrics?.vwap || 0;
      const z = ev.metrics?.zScore ?? 0;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      if (b1[2] > wl.peakPrice) {
        wl.peakPrice = b1[2];
        wl.peakTs = ts;
      }
      if (oiUsd > wl.peakOi) wl.peakOi = oiUsd;
      if (vwap > 0 && price <= vwap) {
        watchlist.delete(sym);
        continue;
      }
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

    for (const st of states) {
      const { fixLong, minOi, capLongs, useMain, useWatchlist, thesisMode, floorGuard, breadthSs, fundUnwind, posFundPre, profitLock, tierSize, capShortSl8, compound } = st.cfg;

      for (const [sym, tr] of [...st.open.entries()]) {
        const ctx = symCtx.get(sym);
        const idx1 = ctx?.p1Idx.get(ts);
        if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const isShort = tr.dir === 'SHORT';
        tr.mins++;
        tr.lastPrice = b1[4];

        const favPrice = isShort ? b1[3] : b1[2];
        const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
        const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
        if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;

        // Book exact 8h funding settlement if an open position crosses a settlement minute
        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate !== undefined && fRate !== 0) {
          const remMult = tr.tp1Done ? (1 - TP1_SCALE_OUT_PCT) : 1.0;
          const fPnlPct = (isShort ? fRate : -fRate) * 100 * remMult;
          tr.fundingPnlPct = (tr.fundingPnlPct || 0) + fPnlPct;
        }

        const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
        const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
        let exitPrice = null;
        let exitReason = null;
        if (slHit) {
          exitPrice = tr.sl;
          exitReason = tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : (tr.trailed ? 'TRAIL_STOP' : 'HARD_SL'));
        } else if (tp2Hit) {
          exitPrice = tr.tp2;
          exitReason = 'TP2_HIT';
        } else {
          if (tp1Hit) {
            tr.tp1Done = true;
            tr.sl = tr.entry;
          }

          if (profitLock && tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
            const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
            if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) {
              tr.sl = Number(lockSl.toPrecision(6));
              tr.lockActive = true;
            }
          }

          if (thesisMode === 'ALL' || thesisMode === 'SELECTIVE') {
            const evRes = getEval(sym);
            const liveState = evRes?.ev?.state?.code;
            if (liveState) {
              const spotCvd = evRes.ev.metrics?.spotCvdSlope ?? 0;
              const struct = evRes.ev.metrics?.structure || {};
              const curPnlPct = calcLegPnlPct(tr.dir, tr.entry, b1[4]);

              const immediateKill =
                liveState === 'FORCE_EXIT' ||
                (isShort && liveState === 'SQUEEZE_TRAP');

              if (immediateKill) {
                exitPrice = b1[4];
                exitReason = liveState === 'SQUEEZE_TRAP' ? 'SQUEEZE_EXIT' : 'FORCE_EXIT';
              } else if (thesisMode === 'ALL' || tr.state === 'WATCHLIST_SHORT') {
                const opposingSignal = isShort
                  ? (liveState === 'CAPITULATION_FLIP' || liveState === 'STRONG_LONG' || (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12))
                  : (liveState === 'FLIP_SHORT' || liveState === 'STRONG_SHORT' || (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12));

                if (opposingSignal) {
                  tr.invalidStreak = (tr.invalidStreak || 0) + 1;
                  if (tr.invalidStreak >= 2) {
                    exitPrice = b1[4];
                    exitReason = 'THESIS_DEAD';
                  }
                } else {
                  tr.invalidStreak = 0;
                }
              }

              if (thesisMode === 'ALL' && exitPrice === null && !isShort && curPnlPct >= 1.0) {
                if (liveState === 'NEAR_EXHAUSTION' && spotCvd <= -4) {
                  tr.exhaustStreak = (tr.exhaustStreak || 0) + 1;
                  if (tr.exhaustStreak >= 2) {
                    const trailLevel = Number(Math.max(tr.entry, struct.lastHigherLow || tr.entry).toPrecision(6));
                    if (trailLevel > tr.sl && trailLevel < b1[4]) {
                      tr.sl = trailLevel;
                      tr.trailed = true;
                    }
                  }
                } else {
                  tr.exhaustStreak = 0;
                }
              }
            }
          }

          if (exitPrice === null && tr.mins >= MAX_HOLD_1M) {
            exitPrice = b1[4];
            exitReason = 'TIME_EXIT';
          }
        }
        if (exitPrice !== null) {
          const gross = tr.tp1Done
            ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * TP1_SCALE_OUT_PCT +
              calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
            : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          const fundingPct = tr.fundingPnlPct || 0;
          const net = Number((gross + fundingPct - FEE_PCT).toFixed(3));
          const usd = Number(((net / 100) * tr.notional).toFixed(2));
          const fundUsd = Number(((fundingPct / 100) * tr.notional).toFixed(2));
          st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
          st.totalFundingUsd = Number((st.totalFundingUsd + fundUsd).toFixed(2));
          const day = new Date(ts).toISOString().slice(0, 10);
          st.dailyPnl[day] = Number(((st.dailyPnl[day] || 0) + usd).toFixed(2));
          st.closed.push({ symbol: sym, state: tr.state, dir: tr.dir, exitReason, net, usd, fundUsd, notional: tr.notional });
          st.perCoinUsd[sym] = Number(((st.perCoinUsd[sym] || 0) + usd).toFixed(2));
          st.open.delete(sym);
        }
      }

      const usedMargin = () => {
        let m = 0;
        for (const t of st.open.values()) m += t.margin;
        return m;
      };

      const tryOpen = (sym, stateName, dir, entry, sl, tp1, tp2, atr) => {
        if (st.open.has(sym)) return;
        let margin = MARGIN_USD;
        if (compound) {
          const curEq = START_BALANCE + st.realizedUsd;
          margin = Math.max(60, Math.min(250, Number((curEq * 0.10).toFixed(2))));
        } else if (tierSize && (stateName === 'FLIP_SHORT' || stateName === 'STRONG_SHORT')) {
          margin = MARGIN_USD * 1.25;
        }
        if (START_BALANCE + st.realizedUsd - usedMargin() < margin) {
          st.skippedNoMargin++;
          return;
        }
        st.open.set(sym, {
          state: stateName,
          dir,
          entry,
          lastPrice: entry,
          sl,
          tp1,
          tp2,
          atr: atr || entry * 0.015,
          tp1Done: false,
          lockActive: false,
          mfeAtr: 0,
          trailed: false,
          invalidStreak: 0,
          exhaustStreak: 0,
          fundingPnlPct: 0,
          mins: 0,
          margin,
          notional: margin * LEVERAGE
        });
      };

      if (fundUnwind) for (const s of fundUnwindSignals) tryOpen(s.sym, 'FUNDING_UNWIND', 'SHORT', s.entry, s.sl, s.tp1, s.tp2, s.atr);
      if (posFundPre) for (const s of posFundPreSignals) tryOpen(s.sym, 'POS_FUND_PRE', 'SHORT', s.entry, s.sl, s.tp1, s.tp2, s.atr);
      if (useWatchlist) for (const s of watchlistSignals) tryOpen(s.sym, 'WATCHLIST_SHORT', 'SHORT', s.entry, s.sl, s.tp1, s.tp2, s.atr);

      if (useMain) {
        for (const sym of top18) {
          if (st.open.has(sym)) continue;
          const evRes = getEval(sym);
          if (!evRes) continue;
          const { ev, b1, oiChangePct, spotCvdSlope, fundingRate, distToLowAtr, atr } = evRes;
          const code = ev.state.code;
          if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;

          if (fixLong && code === 'STRONG_LONG') {
            const z = ev.metrics?.zScore ?? 0;
            if (spotCvdSlope >= 90) continue;
            if (z < 1.0) continue;
            if (fundingRate > 0.0001) continue;
            if (minOi > 0 && oiChangePct < minOi) continue;
          }
          if (breadthSs && code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (floorGuard && code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;

          let sl = ev.tradePlan.stopLoss;
          const dir = ev.tradePlan.direction;
          if (dir === 'LONG' && capLongs) {
            sl = Math.max(sl, b1[4] - atr * 1.8);
          }
          if (dir === 'SHORT' && capShortSl8) {
            sl = Math.min(sl, b1[4] * 1.08);
          }
          tryOpen(sym, code, dir, b1[4], sl, ev.tradePlan.tp1, ev.tradePlan.tp2, atr);
        }
      }

      let uUsd = 0;
      for (const t of st.open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
            calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += ((raw + (t.fundingPnlPct || 0)) / 100) * t.notional;
      }
      const eq = Number((START_BALANCE + st.realizedUsd + uUsd).toFixed(2));
      if (eq > st.peakEquity) st.peakEquity = eq;
      const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
      if (dd > st.maxDd) st.maxDd = Number(dd.toFixed(2));
    }

    if ((i + 1) % 7200 === 0) {
      console.log(`  Replayed ${i + 1}/${timeline1m.length} minutes (${Math.round(((i + 1) / timeline1m.length) * 100)}%)...`);
    }
  }

  console.log('\n=== 30-DAY 1-MINUTE ZERO-LEAK FULL-ENGINE RESULTS (WITH 8H FUNDING + CHAMPION STACKS) ===');
  for (const st of states) {
    const wins = st.closed.filter((t) => t.usd > 0);
    const losses = st.closed.filter((t) => t.usd <= 0);
    const gw = wins.reduce((s, t) => s + t.usd, 0);
    const gl = Math.abs(losses.reduce((s, t) => s + t.usd, 0));
    let uUsd = 0;
    for (const t of st.open.values()) {
      const raw = t.tp1Done
        ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
      uUsd += ((raw + (t.fundingPnlPct || 0)) / 100) * t.notional;
    }
    const endEq = Number((START_BALANCE + st.realizedUsd + uUsd).toFixed(2));
    const extraSlipUsd = Number(st.closed.reduce((s, t) => s + ((0.20 - FEE_PCT) / 100) * t.notional, 0).toFixed(2));
    const stress020Eq = Number((endEq - extraSlipUsd).toFixed(2));
    const byState = {};
    const exitReasons = {};
    for (const t of st.closed) {
      exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
      if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, usd: 0 };
      byState[t.state].trades++;
      if (t.usd > 0) byState[t.state].wins++;
      byState[t.state].usd = Number((byState[t.state].usd + t.usd).toFixed(2));
    }
    for (const k of Object.keys(byState)) byState[k].wr = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
    const coins = Object.entries(st.perCoinUsd).sort((a, b) => b[1] - a[1]);
    const days = Object.values(st.dailyPnl);
    const greenDays = days.filter((v) => v > 0).length;

    console.log(JSON.stringify({
      name: st.cfg.name,
      closedTrades: st.closed.length,
      stillOpen: st.open.size,
      skippedNoMargin: st.skippedNoMargin,
      winRatePct: Number(((wins.length / Math.max(1, st.closed.length)) * 100).toFixed(1)),
      profitFactor: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      realizedUsd: st.realizedUsd,
      fundingUsd: st.totalFundingUsd,
      unrealizedUsd: Number(uUsd.toFixed(2)),
      endingEquity: endEq,
      returnPct: Number((((endEq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      stress020Equity: stress020Eq,
      stress020ReturnPct: Number((((stress020Eq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDrawdownPct: st.maxDd,
      greenDays: `${greenDays}/${days.length}`,
      uniqueCoins: coins.length,
      profitableCoins: coins.filter(([, v]) => v > 0).length,
      exitReasons,
      byState,
      top5CoinsUsd: coins.slice(0, 5),
      bottom5CoinsUsd: coins.slice(-5)
    }, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
