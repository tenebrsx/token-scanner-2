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
 *              Binance rate-limit throttling (pauses whenever x-mbx-used-weight-1m >= 1050 so live
 *              scanner never gets 418 IP-banned).
 *   - Stage B: Replays every single minute (~43,200 minutes) with ZERO look-ahead bias:
 *              * Roster at minute `t` comes strictly from `prev15Bucket`
 *              * Completed 15m candles end at `prev15Bucket`, live partial candle built strictly from 1m bars <= `t`
 *              * OI, Whale, Retail come strictly from `prev1h` completed bucket
 *              * Mark/Index & BTC RS come strictly from `prev15Bucket`
 *              * SL-first conservative grading on 1m High/Low, 0.12% fee+slippage, $1,000 start / $100 margin x 3x
 *              * Zero confirmation buffer (matching live Wallet B)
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
const NOTIONAL_USD = 300;
const FEE_PCT = Number(process.argv[2] || 0.12);

const META_PATH = '/tmp/token_scanner_30d_meta.json';
const ROSTER_PATH = '/tmp/token_scanner_30d_roster.json';
const KLINES_15M_DIR = '/tmp/token_scanner_30d_klines';
const ENRICH_DIR = '/tmp/token_scanner_30d_enriched';
const COIN_1M_DIR = '/tmp/token_scanner_30d_1m_coins';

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
      if (usedWeight >= 1050) {
        rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, Date.now() + 14000);
      }
      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const pauseMs = Math.max(retryAfter * 1000, 20000 * (attempt + 1));
        rateLimitBackoffUntil = Math.max(rateLimitBackoffUntil, Date.now() + pauseMs);
        await sleep(pauseMs);
        continue;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt < retries) await sleep(1000 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// Compact 1m tuple: [time, open, high, low, close, vol, takerBuyVol]
async function fetch1mRange(urlBase, symbol, startTs, endTs) {
  const out = [];
  let cursor = startTs;
  const maxPerCall = 1000;
  while (cursor <= endTs) {
    const url = `${urlBase}?symbol=${symbol}&interval=1m&startTime=${cursor}&endTime=${endTs}&limit=${maxPerCall}`;
    const raw = await fetchJsonWithRetry(url);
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
    await sleep(80);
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
  return dedup;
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

  // Stage A: Resumable 30d 1m Perp + Spot download
  const missing = [];
  for (const sym of rotatingSymbols) {
    try { await fs.access(path.join(COIN_1M_DIR, `${sym}.json`)); } catch { missing.push(sym); }
  }
  console.log(`[30d 1m Stage A] ${rotatingSymbols.length - missing.length}/${rotatingSymbols.length} coins cached, fetching ${missing.length} remaining...`);

  if (missing.length) {
    const spotInfo = await fetchJsonWithRetry(`${sBase}/exchangeInfo`);
    const spotSet = new Set(
      (spotInfo?.symbols || []).filter((s) => s.status === 'TRADING').map((s) => s.symbol)
    );

    let done = 0;
    const t0 = Date.now();
    for (const sym of missing) {
      const perp1m = await fetch1mRange(`${fBase}/klines`, sym, startTs - 15 * 60_000, endTs);
      const spot1m = spotSet.has(sym)
        ? await fetch1mRange(`${sBase}/klines`, sym, startTs - 15 * 60_000, endTs)
        : [];
      await fs.writeFile(path.join(COIN_1M_DIR, `${sym}.json`), JSON.stringify({ perp1m, spot1m }), 'utf8');
      done++;
      if (done % 5 === 0 || done === missing.length) {
        const elapsedMin = (Date.now() - t0) / 60_000;
        const ratePerMin = done / Math.max(0.01, elapsedMin);
        const etaMin = ((missing.length - done) / Math.max(0.01, ratePerMin)).toFixed(1);
        console.log(`  1m download: ${done}/${missing.length} (${sym}, perp=${perp1m.length}, spot=${spot1m.length}) | ETA ~${etaMin}m`);
      }
      await sleep(150);
    }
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

    return { ev, b1, change24hPct, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope, fundingRate };
  }

  const configs = [
    { name: '1. VANILLA WALLET A (30-Day 1m Baseline)', fixLong: false, minOi: 0, capLongs: false, useMain: true, useWatchlist: false },
    { name: '2. LIVE WALLET B (Fixed STRONG_LONG OI>=10% + 1.8x Long SL)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: false },
    { name: '3. FIXED STRONG_LONG (No OI gate + 1.8x Long SL)', fixLong: true, minOi: 0, capLongs: true, useMain: true, useWatchlist: false },
    { name: '4. FULL STACK (Live Wallet B + Watchlist Sniper)', fixLong: true, minOi: 10, capLongs: true, useMain: true, useWatchlist: true },
    { name: '5. WATCHLIST SNIPER ONLY (Standalone Mean Reversion)', fixLong: false, minOi: 0, capLongs: false, useMain: false, useWatchlist: true }
  ];

  const states = configs.map((cfg) => ({
    cfg,
    open: new Map(),
    closed: [],
    realizedUsd: 0,
    peakEquity: START_BALANCE,
    maxDd: 0,
    skippedNoMargin: 0,
    dailyEquity: {},
    perCoinUsd: {}
  }));

  const watchlist = new Map();
  const cooldownUntil = new Map();

  for (let i = 0; i < timeline1m.length; i++) {
    const ts = timeline1m[i];
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = roster.rosterByTime[prev15] || [];

    const evalCache = new Map();
    const getEval = (sym) => {
      if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts));
      return evalCache.get(sym);
    };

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
          watchlistSignals.push({ sym, entry: price, sl, tp1, tp2 });
          watchlist.delete(sym);
          cooldownUntil.set(sym, ts + 4 * 60 * 60 * 1000);
        }
      }
    }

    for (const st of states) {
      const { fixLong, minOi, capLongs, useMain, useWatchlist } = st.cfg;

      for (const [sym, tr] of [...st.open.entries()]) {
        const ctx = symCtx.get(sym);
        const idx1 = ctx?.p1Idx.get(ts);
        if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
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
          const net = Number((gross - FEE_PCT).toFixed(3));
          const usd = Number(((net / 100) * NOTIONAL_USD).toFixed(2));
          st.realizedUsd = Number((st.realizedUsd + usd).toFixed(2));
          st.closed.push({ symbol: sym, state: tr.state, dir: tr.dir, exitReason, net, usd });
          st.perCoinUsd[sym] = Number(((st.perCoinUsd[sym] || 0) + usd).toFixed(2));
          st.open.delete(sym);
        }
      }

      if (useWatchlist) {
        for (const sig of watchlistSignals) {
          if (st.open.has(sig.sym)) continue;
          if (START_BALANCE + st.realizedUsd - st.open.size * MARGIN_USD < MARGIN_USD) {
            st.skippedNoMargin++;
            continue;
          }
          st.open.set(sig.sym, {
            state: 'WATCHLIST_SHORT',
            dir: 'SHORT',
            entry: sig.entry,
            lastPrice: sig.entry,
            sl: sig.sl,
            tp1: sig.tp1,
            tp2: sig.tp2,
            tp1Done: false,
            mins: 0
          });
        }
      }

      if (useMain) {
        for (const sym of top18) {
          if (st.open.has(sym)) continue;
          const evRes = getEval(sym);
          if (!evRes) continue;
          const { ev, b1, oiChangePct, spotCvdSlope, fundingRate } = evRes;
          const code = ev.state.code;
          if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;

          if (fixLong && code === 'STRONG_LONG') {
            const z = ev.metrics?.zScore ?? 0;
            if (spotCvdSlope >= 90) continue;
            if (z < 1.0) continue;
            if (fundingRate > 0.0001) continue;
            if (minOi > 0 && oiChangePct < minOi) continue;
          }

          if (START_BALANCE + st.realizedUsd - st.open.size * MARGIN_USD < MARGIN_USD) {
            st.skippedNoMargin++;
            continue;
          }
          let sl = ev.tradePlan.stopLoss;
          const dir = ev.tradePlan.direction;
          if (dir === 'LONG' && capLongs) {
            const atr = ev.metrics?.volRegime?.atr || b1[4] * 0.015;
            sl = Math.max(sl, b1[4] - atr * 1.8);
          }
          st.open.set(sym, {
            state: code,
            dir,
            entry: b1[4],
            lastPrice: b1[4],
            sl,
            tp1: ev.tradePlan.tp1,
            tp2: ev.tradePlan.tp2,
            tp1Done: false,
            mins: 0
          });
        }
      }

      let uUsd = 0;
      for (const t of st.open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
            calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += (raw / 100) * NOTIONAL_USD;
      }
      const eq = Number((START_BALANCE + st.realizedUsd + uUsd).toFixed(2));
      if (eq > st.peakEquity) st.peakEquity = eq;
      const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
      if (dd > st.maxDd) st.maxDd = Number(dd.toFixed(2));
      if (i % 60 === 0) st.dailyEquity[new Date(ts).toISOString().slice(0, 10)] = eq;
    }

    if ((i + 1) % 7200 === 0) {
      console.log(`  Replayed ${i + 1}/${timeline1m.length} minutes (${Math.round(((i + 1) / timeline1m.length) * 100)}%)...`);
    }
  }

  console.log('\n=== 30-DAY 1-MINUTE ZERO-LEAK FULL-ENGINE RESULTS ===');
  for (const st of states) {
    const wins = st.closed.filter((t) => t.net > 0);
    const losses = st.closed.filter((t) => t.net <= 0);
    const gw = wins.reduce((s, t) => s + t.net, 0);
    const gl = Math.abs(losses.reduce((s, t) => s + t.net, 0));
    let uUsd = 0;
    for (const t of st.open.values()) {
      const raw = t.tp1Done
        ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
      uUsd += (raw / 100) * NOTIONAL_USD;
    }
    const endEq = Number((START_BALANCE + st.realizedUsd + uUsd).toFixed(2));
    const byState = {};
    const exitReasons = {};
    for (const t of st.closed) {
      exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
      if (!byState[t.state]) byState[t.state] = { trades: 0, wins: 0, usd: 0 };
      byState[t.state].trades++;
      if (t.net > 0) byState[t.state].wins++;
      byState[t.state].usd = Number((byState[t.state].usd + t.usd).toFixed(2));
    }
    for (const k of Object.keys(byState)) byState[k].wr = Number(((byState[k].wins / byState[k].trades) * 100).toFixed(1));
    const coins = Object.entries(st.perCoinUsd).sort((a, b) => b[1] - a[1]);

    console.log(JSON.stringify({
      name: st.cfg.name,
      closedTrades: st.closed.length,
      stillOpen: st.open.size,
      skippedNoMargin: st.skippedNoMargin,
      winRatePct: Number(((wins.length / Math.max(1, st.closed.length)) * 100).toFixed(1)),
      profitFactor: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      realizedUsd: st.realizedUsd,
      unrealizedUsd: Number(uUsd.toFixed(2)),
      endingEquity: endEq,
      returnPct: Number((((endEq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDrawdownPct: st.maxDd,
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
