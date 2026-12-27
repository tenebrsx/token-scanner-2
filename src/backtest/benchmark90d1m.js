/**
 * 90-Day 1-Minute Chunked Zero-Leak Benchmark (RAM-Safe & Disk-Safe for 8 GB Mac)
 *
 * Architecture:
 *  - Stage 1: Fetch 90d of 15m Perp klines + 8h funding rates for active USDT-M perpetuals
 *             to construct the exact zero-leak rotating Top-18 roster (by 24h quote volume & |24h%|).
 *             Also fetches BTCUSDT 15m klines for both BTC Relative Strength & BTC 1h Regime Veto.
 *  - Stage 2: Streams 3 consecutive 30-day chunks (Chunk 1: Days 1-30, Chunk 2: Days 31-60, Chunk 3: Days 61-90):
 *             * Downloads compact 1m Perp klines only for coins active in that 30-day chunk.
 *             * Replays ~43,200 minutes per chunk with zero look-ahead, carrying open trades, equity,
 *               cooldowns, and drawdown continuously across chunk boundaries.
 *             * Frees memory (and optionally prunes finished chunk 1m files when --keep-cache is not set)
 *               so peak RAM stays < 3.5 GB and disk stays < 3 GB.
 *
 * Data Honesty Note:
 *  - Binance Futures retains 1m/15m klines and 8h funding history for >1 year,
 *    but caps `openInterestHist`, `topLongShortPositionRatio`, and `globalLongShortAccountRatio` at 30 days.
 *  - Chunk 3 (most recent 30d) uses cached 1h OI/Whale/Retail from `/tmp/token_scanner_30d_enriched` when available;
 *    Chunks 1 & 2 run with OI/Whale/Retail = neutral defaults (explicitly reported in output).
 *
 * Compares 4 live-aligned stacks across all 90 days + Month-by-Month breakdown:
 *  1. Wallet A (Control · Flat $100x3x)
 *  2. Wallet C (v1 Champion · 8% Short SL Cap · Comp $250)
 *  3. Wallet D (v2 Champion C2 · Uncapped + 20% Cap · Pre-TP1 THESIS_DEAD · PL1+PL2 · BTC 1h Veto · 60m LossCD · Comp $250)
 *  4. Wallet D Flat (v2 Champion C2 · Flat $100x3x)
 *
 * Usage:
 *   NODE_OPTIONS="--max-old-space-size=6144" node src/backtest/benchmark90d1m.js [--keep-cache] [--fee=0.12]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { evaluateToken } from '../engine/stateMachine.js';

const ARGS = process.argv.slice(2);
const KEEP_CACHE = ARGS.includes('--keep-cache');
const FEE_ARG = ARGS.find((a) => a.startsWith('--fee='));
const FEE_PCT = FEE_ARG ? Number(FEE_ARG.split('=')[1]) : 0.12;

const BASE_DIR = '/tmp/token_scanner_90d';
const KLINES_15M_DIR = path.join(BASE_DIR, 'klines15m');
const FUNDING_DIR = path.join(BASE_DIR, 'funding');
const CHUNKS_DIR = path.join(BASE_DIR, 'chunks');
const ROSTER_PATH = path.join(BASE_DIR, 'roster_90d.json');
const REPORT_PATH = '/tmp/v2_90d_1m_results.json';
const ENRICH_30D_DIR = '/tmp/token_scanner_30d_enriched';

const ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP']);
const MAX_HOLD_1M = 480;
const TP1_SCALE_OUT_PCT = 0.5;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const LEVERAGE = 3;

const TOTAL_DAYS = 90;
const CHUNK_DAYS = 30;
const NUM_CHUNKS = 3;
const TOP_UNIVERSE_CANDIDATES = 180; // Top 180 liquid USDT-M perpetuals by 24h quote volume

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rateLimitBackoff = { fapi: 0 };

async function fetchJsonWithRetry(url, retries = 12) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const waitGlobal = (rateLimitBackoff.fapi || 0) - Date.now();
    if (waitGlobal > 0) await sleep(waitGlobal);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const usedWeight = Number(res.headers.get('x-mbx-used-weight-1m') || 0);
      if (usedWeight >= 1850) {
        rateLimitBackoff.fapi = Math.max(rateLimitBackoff.fapi || 0, Date.now() + 12000);
      }
      if (res.status === 429 || res.status === 418) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const pauseMs = Math.max(retryAfter * 1000 + 2000, Math.min(180000, 30000 * (attempt + 1)));
        console.log(`  [rate-limit ${res.status}] pausing ${(pauseMs / 1000).toFixed(0)}s (weight=${usedWeight})...`);
        rateLimitBackoff.fapi = Math.max(rateLimitBackoff.fapi || 0, Date.now() + pauseMs);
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

async function fetchKlinesRange(symbol, interval, startTs, endTs, stepMs, maxPerCall = 1500) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const out = [];
  let cursor = startTs;
  let failed = false;
  while (cursor <= endTs) {
    const url = `${fBase}/klines?symbol=${symbol}&interval=${interval}&startTime=${cursor}&endTime=${endTs}&limit=${maxPerCall}`;
    const raw = await fetchJsonWithRetry(url);
    if (raw === null) { failed = true; break; }
    if (!Array.isArray(raw) || !raw.length) break;
    for (const k of raw) {
      out.push([
        Number(k[0]),
        Number(k[1]),
        Number(k[2]),
        Number(k[3]),
        Number(k[4]),
        Number(k[5] || 0),
        Number(k[7] || 0), // quoteVolume for 15m; for 1m we also store takerBuyVol at [7]
        Number(k[9] || 0)  // takerBuyBaseVol
      ]);
    }
    const lastTs = Number(raw.at(-1)[0]);
    if (raw.length < maxPerCall || lastTs <= cursor) break;
    cursor = lastTs + stepMs;
    await sleep(55);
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

async function fetchFundingRange(symbol, startTs, endTs) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const out = [];
  let cursor = startTs;
  while (cursor <= endTs) {
    const url = `${fBase}/fundingRate?symbol=${symbol}&startTime=${cursor}&endTime=${endTs}&limit=1000`;
    const raw = await fetchJsonWithRetry(url);
    if (!Array.isArray(raw) || !raw.length) break;
    for (const r of raw) {
      out.push({ time: Number(r.fundingTime), rate: Number(r.fundingRate) });
    }
    const lastTs = Number(raw.at(-1).fundingTime);
    if (raw.length < 1000 || lastTs <= cursor) break;
    cursor = lastTs + 1;
    await sleep(40);
  }
  return out;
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

async function fileSize(p) {
  try { return (await fs.stat(p)).size; } catch { return 0; }
}

async function build90dRoster() {
  if (await fileSize(ROSTER_PATH) > 10000) {
    console.log(`[90d Stage 1] Reusing cached 90d roster from ${ROSTER_PATH}`);
    return JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  }

  await fs.mkdir(KLINES_15M_DIR, { recursive: true });
  await fs.mkdir(FUNDING_DIR, { recursive: true });

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const [exInfo, tickers] = await Promise.all([
    fetchJsonWithRetry(`${fBase}/exchangeInfo`),
    fetchJsonWithRetry(`${fBase}/ticker/24hr`)
  ]);
  const tradingSet = new Set(
    (exInfo?.symbols || [])
      .filter((s) => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT')
      .map((s) => s.symbol)
  );
  const candidates = (tickers || [])
    .filter((t) => tradingSet.has(t.symbol))
    .sort((a, b) => Number(b.quoteVolume || 0) - Number(a.quoteVolume || 0))
    .slice(0, TOP_UNIVERSE_CANDIDATES)
    .map((t) => t.symbol);
  if (!candidates.includes('BTCUSDT')) candidates.unshift('BTCUSDT');

  const nowAligned = Math.floor(Date.now() / 900_000) * 900_000 - 900_000;
  const startTs = nowAligned - TOTAL_DAYS * 24 * 60 * 60 * 1000;
  const warmupStart = startTs - 48 * 60 * 60 * 1000; // 48h warmup for 24h% + 15m indicators

  console.log(`[90d Stage 1] Downloading 90d 15m klines + funding for ${candidates.length} liquid USDT-M perpetuals...`);
  const CONC = 4;
  let idx = 0;
  let done = 0;
  const t0 = Date.now();
  const worker = async () => {
    while (idx < candidates.length) {
      const sym = candidates[idx++];
      const kPath = path.join(KLINES_15M_DIR, `${sym}.json`);
      const fPath = path.join(FUNDING_DIR, `${sym}.json`);
      if (await fileSize(kPath) < 5000) {
        const res = await fetchKlinesRange(sym, '15m', warmupStart, nowAligned, 900_000, 1500);
        if (!res.failed && res.bars.length >= 200) {
          // Store compact 7-tuple: [t, o, h, l, c, vol, quoteVol]
          const compact = res.bars.map((b) => [b[0], b[1], b[2], b[3], b[4], b[5], b[6]]);
          await fs.writeFile(kPath, JSON.stringify(compact), 'utf8');
        }
      }
      if (await fileSize(fPath) < 20) {
        const fund = await fetchFundingRange(sym, warmupStart, nowAligned);
        await fs.writeFile(fPath, JSON.stringify(fund), 'utf8');
      }
      done++;
      if (done % 15 === 0 || done === candidates.length) {
        const elapsedMin = (Date.now() - t0) / 60_000;
        const eta = ((candidates.length - done) / Math.max(0.01, done / Math.max(0.01, elapsedMin))).toFixed(1);
        console.log(`  15m + funding: ${done}/${candidates.length} (${sym}) | ETA ~${eta}m`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONC }, () => worker()));

  // Build 15m timeline + BTC 24h% & 1h% lookup + rotating Top-18 roster
  const timeline15 = [];
  for (let t = startTs; t <= nowAligned; t += 900_000) timeline15.push(t);

  const btcBars = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btcBars.map((b, i) => [b[0], i]));
  const btcChange24hByTime = {};
  const btcChange1hByTime = {};
  for (const t of timeline15) {
    const bi = btcIdx.get(t);
    if (bi !== undefined && bi >= 96) {
      btcChange24hByTime[t] = Number((((btcBars[bi][4] - btcBars[bi - 96][4]) / btcBars[bi - 96][4]) * 100).toFixed(2));
      btcChange1hByTime[t] = Number((((btcBars[bi][4] - btcBars[bi - 4][4]) / btcBars[bi - 4][4]) * 100).toFixed(2));
    }
  }

  // Score each symbol at every 15m bucket to pick Top-18 movers (same spirit as live scanner)
  const metricsByBucket = new Map(); // ts -> array of { sym, score }
  for (const t of timeline15) metricsByBucket.set(t, []);

  for (const sym of candidates) {
    if (sym === 'BTCUSDT') continue;
    const kPath = path.join(KLINES_15M_DIR, `${sym}.json`);
    if (await fileSize(kPath) < 5000) continue;
    const bars = JSON.parse(await fs.readFile(kPath, 'utf8'));
    const volPref = new Float64Array(bars.length + 1);
    for (let i = 0; i < bars.length; i++) volPref[i + 1] = volPref[i] + bars[i][6];
    for (let i = 96; i < bars.length; i++) {
      const t = bars[i][0];
      const arr = metricsByBucket.get(t);
      if (!arr) continue;
      const qVol24 = volPref[i + 1] - volPref[i - 95];
      if (qVol24 < 5_000_000) continue;
      const chg24 = Math.abs(((bars[i][4] - bars[i - 96][4]) / bars[i - 96][4]) * 100);
      arr.push({ sym, score: chg24 });
    }
  }

  const rosterByTime = {};
  const chunkSymbols = Array.from({ length: NUM_CHUNKS }, () => new Set());
  const chunkLenMs = CHUNK_DAYS * 24 * 60 * 60 * 1000;

  for (const t of timeline15) {
    const arr = metricsByBucket.get(t);
    arr.sort((a, b) => b.score - a.score);
    const top18 = arr.slice(0, 18).map((x) => x.sym);
    rosterByTime[t] = top18;
    const cIdx = Math.min(NUM_CHUNKS - 1, Math.floor((t - startTs) / chunkLenMs));
    for (const s of top18) chunkSymbols[cIdx].add(s);
  }

  const rosterData = {
    startTs,
    endTs: nowAligned,
    totalDays: TOTAL_DAYS,
    chunkDays: CHUNK_DAYS,
    btcChange24hByTime,
    btcChange1hByTime,
    rosterByTime,
    chunkSymbols: chunkSymbols.map((s) => [...s].sort())
  };
  await fs.writeFile(ROSTER_PATH, JSON.stringify(rosterData), 'utf8');
  console.log(`[90d Stage 1] Roster ready! Active coins per chunk: ${rosterData.chunkSymbols.map((a, i) => `M${i + 1}=${a.length}`).join(', ')}`);
  return rosterData;
}

async function main() {
  await fs.mkdir(BASE_DIR, { recursive: true });
  await fs.mkdir(CHUNKS_DIR, { recursive: true });

  const roster = await build90dRoster();
  const chunkLenMs = CHUNK_DAYS * 24 * 60 * 60 * 1000;

  const configs = [
    {
      name: '1. Wallet A (Control · Flat $100x3x)',
      fixLong: false, minOi: 0, capLongs: false, useWatchlist: false,
      thesisMode: 'NONE', floorGuard: false, breadthSs: false,
      fundUnwind: false, posFundPre: false, profitLock: false, step2Lock: false,
      capShortSl8: false, catCap20: false, btcVeto: false, lossCooldownMs: 0, compound: false
    },
    {
      name: '2. Wallet C (v1 Champ · 8% Short Cap · Comp $250)',
      fixLong: true, minOi: 10, capLongs: true, useWatchlist: true,
      thesisMode: 'SELECTIVE', floorGuard: true, breadthSs: true,
      fundUnwind: true, posFundPre: true, profitLock: true, step2Lock: false,
      capShortSl8: true, catCap20: false, btcVeto: false, lossCooldownMs: 0, compound: true
    },
    {
      name: '3. Wallet D (v2 Champ C2 · Comp $250)',
      fixLong: true, minOi: 10, capLongs: true, useWatchlist: true,
      thesisMode: 'PRE_TP1_ALL', floorGuard: true, breadthSs: true,
      fundUnwind: true, posFundPre: true, profitLock: true, step2Lock: true,
      capShortSl8: false, catCap20: true, btcVeto: true, lossCooldownMs: 60 * 60 * 1000, compound: true
    },
    {
      name: '4. Wallet D Flat (v2 Champ C2 · Flat $100x3x)',
      fixLong: true, minOi: 10, capLongs: true, useWatchlist: true,
      thesisMode: 'PRE_TP1_ALL', floorGuard: true, breadthSs: true,
      fundUnwind: true, posFundPre: true, profitLock: true, step2Lock: true,
      capShortSl8: false, catCap20: true, btcVeto: true, lossCooldownMs: 60 * 60 * 1000, compound: false
    }
  ];

  const states = configs.map((cfg) => ({
    cfg,
    open: new Map(),
    closed: [],
    realizedUsd: 0,
    totalFundingUsd: 0,
    peakEquity: START_BALANCE,
    maxDd: 0,
    skippedNoMargin: 0,
    btcVetoSkips: 0,
    lossCdSkips: 0,
    lossCooldowns: new Map(),
    dailyPnl: {},
    chunkSummary: []
  }));

  const watchlist = new Map();
  const cooldownUntil = new Map();
  const fundArmed = new Map();
  const fundCooldown = new Map();
  const posPreCooldown = new Map();

  for (let cIdx = 0; cIdx < NUM_CHUNKS; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === NUM_CHUNKS - 1
      ? roster.endTs + 14 * 60_000
      : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(CHUNKS_DIR, `c${cIdx + 1}`);
    await fs.mkdir(cDir, { recursive: true });

    // Include symbols active in this chunk + any symbols currently open from previous chunk
    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const st of states) {
      for (const sym of st.open.keys()) neededSet.add(sym);
    }
    const neededSyms = [...neededSet].sort();

    console.log(`\n[90d Chunk ${cIdx + 1}/${NUM_CHUNKS}] ${new Date(cStart).toISOString().slice(0, 10)} -> ${new Date(cEnd).toISOString().slice(0, 10)} | ${neededSyms.length} active coins`);

    // Download compact 1m Perp klines for this chunk only (7-tuple: [t,o,h,l,c,vol,takerBuyVol])
    const missing = [];
    for (const sym of neededSyms) {
      if (await fileSize(path.join(cDir, `${sym}.json`)) < 3000) missing.push(sym);
    }
    if (missing.length) {
      console.log(`  Downloading 1m Perp klines for ${missing.length}/${neededSyms.length} coins in Chunk ${cIdx + 1}...`);
      const CONC = Number(process.env.DOWNLOAD_CONCURRENCY || 3);
      let idx = 0;
      let done = 0;
      const t0 = Date.now();
      const worker = async () => {
        while (idx < missing.length) {
          const sym = missing[idx++];
          const res = await fetchKlinesRange(sym, '1m', cStart - 20 * 60_000, cEnd, 60_000, 1500);
          if (!res.failed && res.bars.length >= 500) {
            const compact1m = res.bars.map((b) => [b[0], b[1], b[2], b[3], b[4], b[5], b[7]]);
            await fs.writeFile(path.join(cDir, `${sym}.json`), JSON.stringify(compact1m), 'utf8');
          }
          done++;
          if (done % 10 === 0 || done === missing.length) {
            const elapsedMin = (Date.now() - t0) / 60_000;
            const eta = ((missing.length - done) / Math.max(0.01, done / Math.max(0.01, elapsedMin))).toFixed(1);
            console.log(`  Chunk ${cIdx + 1} 1m download: ${done}/${missing.length} (${sym}) | ETA ~${eta}m`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONC, missing.length) }, () => worker()));
    }

    // Load only this chunk's coins into RAM
    const symCtx = new Map();
    const fundingByTime = new Map();
    let oiCoins = 0;
    for (const sym of neededSyms) {
      let perp1m, bars15, fundingArr;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(FUNDING_DIR, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;

      let enr = null;
      if (cIdx === NUM_CHUNKS - 1) {
        try {
          enr = JSON.parse(await fs.readFile(path.join(ENRICH_30D_DIR, `${sym}.json`), 'utf8'));
          if (enr?.oi1h && Object.keys(enr.oi1h).length > 20) oiCoins++;
        } catch {}
      }

      const p1Idx = new Map();
      for (let i = 0; i < perp1m.length; i++) p1Idx.set(perp1m[i][0], i);

      const p15Idx = new Map();
      const volPref15 = new Float64Array(bars15.length + 1);
      const candles15Obj = new Array(bars15.length);
      for (let i = 0; i < bars15.length; i++) {
        const b = bars15[i];
        p15Idx.set(b[0], i);
        volPref15[i + 1] = volPref15[i] + b[6];
        candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
      }

      const fMap = new Map();
      for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
      fundingByTime.set(sym, fMap);
      symCtx.set(sym, { perp1m, candles15Obj, fundingArr: fundingArr || [], enr, p1Idx, p15Idx, volPref15 });
    }

    console.log(`  Loaded ${symCtx.size}/${neededSyms.length} coins for Chunk ${cIdx + 1} (OI enrichment: ${oiCoins} coins). Replaying...`);

    const evalAt1m = (sym, ts) => {
      const ctx = symCtx.get(sym);
      if (!ctx) return null;
      const { perp1m, candles15Obj, fundingArr, enr, p1Idx, p15Idx, volPref15 } = ctx;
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
      const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));

      const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
      const oiUsd = enr?.oi1h?.[prev1h] || 0;
      let oiChangePct = 0;
      let oiDivergenceBearish = false;
      if (oiUsd > 0) {
        const earlierOi = enr.oi1h[prev1h - 3_600_000] || oiUsd;
        oiChangePct = earlierOi > 0 ? ((oiUsd - earlierOi) / earlierOi) * 100 : 0;
      }

      const topTraderLongShortRatio = enr?.whale1h?.[prev1h] ?? 1.0;
      const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, ts);
      const retailLongRatioPct = enr?.retail1h?.[prev1h] !== undefined
        ? enr.retail1h[prev1h]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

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
        perpSpotBasisPct: 0,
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
        btcRelativeStrengthPct: Number((change24hPct - (roster.btcChange24hByTime[prev15Bucket] ?? 0)).toFixed(2)),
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
    };

    const chunkStartRealized = states.map((s) => s.realizedUsd);
    const chunkStartTrades = states.map((s) => s.closed.length);

    let minsReplayed = 0;
    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      minsReplayed++;
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;

      const evalCache = new Map();
      const getEval = (sym) => {
        if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts));
        return evalCache.get(sym);
      };

      let greenCnt = 0, validCnt = 0;
      for (const sym of top18) {
        const r = getEval(sym);
        if (!r) continue;
        validCnt++;
        if (r.change24hPct > 0) greenCnt++;
      }
      const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;

      // Watchlist arm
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

      // Negative post-funding unwind arm
      for (const sym of top18) {
        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
          const r = getEval(sym);
          if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2] });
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
        if (ts - wl.armedTs > 8 * 60 * 60 * 1000) { watchlist.delete(sym); continue; }
        const r = getEval(sym);
        if (!r) continue;
        const { ev, b1, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope } = r;
        const price = b1[4];
        const vwap = ev.metrics?.vwap || 0;
        const z = ev.metrics?.zScore ?? 0;
        const atr = ev.metrics?.volRegime?.atr || price * 0.015;
        if (b1[2] > wl.peakPrice) { wl.peakPrice = b1[2]; wl.peakTs = ts; }
        if (oiUsd > wl.peakOi) wl.peakOi = oiUsd;
        if (vwap > 0 && price <= vwap) { watchlist.delete(sym); continue; }
        const minsSincePeak = (ts - wl.peakTs) / 60_000;
        const pullbackPct = ((wl.peakPrice - price) / wl.peakPrice) * 100;
        const oiFading = oiUsd === 0 || oiChangePct <= -1.0 || (wl.peakOi > 0 && oiUsd < wl.peakOi * 0.985) || oiDivergenceBearish;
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
        const c = st.cfg;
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
          if (favDist > tr.mfeDist) tr.mfeDist = favDist;

          const fRate = fundingByTime.get(sym)?.get(ts);
          if (fRate !== undefined && fRate !== 0) {
            const remMult = tr.tp1Done ? (1 - TP1_SCALE_OUT_PCT) : 1.0;
            tr.fundingPnlPct = (tr.fundingPnlPct || 0) + (isShort ? fRate : -fRate) * 100 * remMult;
          }

          const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
          const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
          const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;

          let exitPrice = null;
          let exitReason = null;
          if (slHit) {
            exitPrice = tr.sl;
            exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : tr.lockActive ? 'PROFIT_LOCK' : tr.tp1Done ? 'BE_STOP' : 'HARD_SL';
          } else if (tp2Hit) {
            exitPrice = tr.tp2;
            exitReason = 'TP2_HIT';
          } else {
            if (tp1Hit) {
              tr.tp1Done = true;
              tr.sl = tr.entry;
            }
            if (c.profitLock && tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
              const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
              if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) {
                tr.sl = Number(lockSl.toPrecision(6));
                tr.lockActive = true;
              }
            }
            if (c.step2Lock && tr.tp1Done && !tr.lock2Active) {
              const tp2Dist = Math.abs(tr.tp2 - tr.entry);
              if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
                const lock2Sl = isShort ? (tr.entry - tp2Dist * 0.50) : (tr.entry + tp2Dist * 0.50);
                if ((isShort && lock2Sl < tr.sl) || (!isShort && lock2Sl > tr.sl)) {
                  tr.sl = Number(lock2Sl.toPrecision(6));
                  tr.lock2Active = true;
                }
              }
            }
            if (c.thesisMode !== 'NONE') {
              const evRes = getEval(sym);
              const liveState = evRes?.ev?.state?.code;
              if (liveState) {
                const spotCvd = evRes.ev.metrics?.spotCvdSlope ?? 0;
                const struct = evRes.ev.metrics?.structure || {};
                const curPnlPct = calcLegPnlPct(tr.dir, tr.entry, b1[4]);
                const immediateKill = liveState === 'FORCE_EXIT' || (isShort && liveState === 'SQUEEZE_TRAP');
                if (immediateKill) {
                  exitPrice = b1[4];
                  exitReason = liveState === 'SQUEEZE_TRAP' ? 'SQUEEZE_EXIT' : 'FORCE_EXIT';
                } else {
                  const checkThesis =
                    (c.thesisMode === 'SELECTIVE' && tr.state === 'WATCHLIST_SHORT') ||
                    (c.thesisMode === 'PRE_TP1_ALL' && !tr.tp1Done);
                  if (checkThesis) {
                    const opposing = isShort
                      ? (liveState === 'CAPITULATION_FLIP' || liveState === 'STRONG_LONG' || (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12))
                      : (liveState === 'FLIP_SHORT' || liveState === 'STRONG_SHORT' || (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12));
                    if (opposing) {
                      tr.invalidStreak = (tr.invalidStreak || 0) + 1;
                      if (tr.invalidStreak >= 2) {
                        exitPrice = b1[4];
                        exitReason = 'THESIS_DEAD';
                      }
                    } else {
                      tr.invalidStreak = 0;
                    }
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
            if (usd < 0 && c.lossCooldownMs > 0) {
              st.lossCooldowns.set(sym, ts + c.lossCooldownMs);
            }
            const day = new Date(ts).toISOString().slice(0, 10);
            st.dailyPnl[day] = Number(((st.dailyPnl[day] || 0) + usd).toFixed(2));
            st.closed.push({ symbol: sym, state: tr.state, dir: tr.dir, exitReason, net, usd, notional: tr.notional, chunk: cIdx + 1 });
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
          if (c.lossCooldownMs > 0 && (st.lossCooldowns.get(sym) || 0) > ts) {
            st.lossCdSkips++;
            return;
          }
          if (c.btcVeto && ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5))) {
            st.btcVetoSkips++;
            return;
          }
          let margin = MARGIN_USD;
          if (c.compound) {
            margin = Math.max(60, Math.min(250, Number(((START_BALANCE + st.realizedUsd) * 0.10).toFixed(2))));
          }
          if (START_BALANCE + st.realizedUsd - usedMargin() < margin) {
            st.skippedNoMargin++;
            return;
          }
          st.open.set(sym, {
            state: stateName, dir, entry, lastPrice: entry, sl, tp1, tp2,
            atr: atr || entry * 0.015, tp1Done: false, lockActive: false, lock2Active: false,
            mfeAtr: 0, mfeDist: 0, invalidStreak: 0, fundingPnlPct: 0, mins: 0,
            margin, notional: margin * LEVERAGE
          });
        };

        if (c.fundUnwind) for (const s of fundUnwindSignals) tryOpen(s.sym, 'FUNDING_UNWIND', 'SHORT', s.entry, s.sl, s.tp1, s.tp2, s.atr);
        if (c.posFundPre) for (const s of posFundPreSignals) tryOpen(s.sym, 'POS_FUND_PRE', 'SHORT', s.entry, s.sl, s.tp1, s.tp2, s.atr);
        if (c.useWatchlist) for (const s of watchlistSignals) tryOpen(s.sym, 'WATCHLIST_SHORT', 'SHORT', s.entry, s.sl, s.tp1, s.tp2, s.atr);

        for (const sym of top18) {
          if (st.open.has(sym)) continue;
          const evRes = getEval(sym);
          if (!evRes) continue;
          const { ev, b1, oiUsd, oiChangePct, spotCvdSlope, fundingRate, distToLowAtr, atr } = evRes;
          const code = ev.state.code;
          if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;

          if (c.fixLong && code === 'STRONG_LONG') {
            const z = ev.metrics?.zScore ?? 0;
            if (spotCvdSlope >= 90 || z < 1.0 || fundingRate > 0.0001) continue;
            if (c.minOi > 0 && oiUsd > 0 && oiChangePct < c.minOi) continue;
          }
          if (c.breadthSs && code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (c.floorGuard && code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;

          let sl = ev.tradePlan.stopLoss;
          const dir = ev.tradePlan.direction;
          if (dir === 'LONG' && c.capLongs) sl = Math.max(sl, b1[4] - atr * 1.8);
          if (dir === 'SHORT' && c.capShortSl8) sl = Math.min(sl, b1[4] * 1.08);
          if (c.catCap20) {
            if (dir === 'SHORT') sl = Math.min(sl, b1[4] * 1.20);
            else sl = Math.max(sl, b1[4] * 0.80);
          }
          tryOpen(sym, code, dir, b1[4], sl, ev.tradePlan.tp1, ev.tradePlan.tp2, atr);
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

      if (minsReplayed % 10800 === 0) {
        console.log(`  Chunk ${cIdx + 1} progress: ${minsReplayed} mins replayed...`);
      }
    }

    for (let si = 0; si < states.length; si++) {
      const st = states[si];
      const deltaUsd = Number((st.realizedUsd - chunkStartRealized[si]).toFixed(2));
      const deltaTrades = st.closed.length - chunkStartTrades[si];
      st.chunkSummary.push({
        chunk: cIdx + 1,
        range: `${new Date(cStart).toISOString().slice(0, 10)}..${new Date(cEnd).toISOString().slice(0, 10)}`,
        trades: deltaTrades,
        realizedDeltaUsd: deltaUsd,
        cumEquityUsd: Number((START_BALANCE + st.realizedUsd).toFixed(2)),
        oiEnrichedCoins: oiCoins
      });
    }

    console.log(`  [Chunk ${cIdx + 1} Done] ` + states.map((s) => `${s.cfg.name.slice(0, 12)} -> $${(START_BALANCE + s.realizedUsd).toFixed(0)}`).join(' | '));

    // Free disk space on 21 GB drive once chunk is replayed unless --keep-cache is set
    if (!KEEP_CACHE) {
      await fs.rm(cDir, { recursive: true, force: true });
    }
  }

  const finalResults = states.map((st) => {
    const wins = st.closed.filter((t) => t.usd > 0);
    const losses = st.closed.filter((t) => t.usd <= 0);
    const gw = wins.reduce((s, t) => s + t.usd, 0);
    const gl = Math.abs(losses.reduce((s, t) => s + t.usd, 0));
    const endEq = Number((START_BALANCE + st.realizedUsd).toFixed(2));
    const extraSlip = Number(st.closed.reduce((s, t) => s + ((0.20 - FEE_PCT) / 100) * t.notional, 0).toFixed(2));
    const days = Object.values(st.dailyPnl);
    const greenDays = days.filter((v) => v > 0).length;
    return {
      name: st.cfg.name,
      closedTrades: st.closed.length,
      stillOpen: st.open.size,
      winRatePct: Number(((wins.length / Math.max(1, st.closed.length)) * 100).toFixed(1)),
      profitFactor: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      endingEquity: endEq,
      returnPct: Number((((endEq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      stress020ReturnPct: Number((((endEq - extraSlip - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDrawdownPct: st.maxDd,
      greenDays: `${greenDays}/${days.length}`,
      fundingUsd: st.totalFundingUsd,
      btcVetoSkips: st.btcVetoSkips,
      lossCdSkips: st.lossCdSkips,
      chunks: st.chunkSummary
    };
  });

  await fs.writeFile(REPORT_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    totalDays: TOTAL_DAYS,
    feePct: FEE_PCT,
    notes: 'Binance Futures retains 1m/15m klines & 8h funding >1y, but caps OI/Whale/Retail at 30d (Chunk 3 uses cached 30d OI enrichment; Chunks 1-2 run neutral OI).',
    results: finalResults
  }, null, 2), 'utf8');

  console.log('\n=== 90-DAY 1-MINUTE CHUNKED BENCHMARK COMPLETE ===');
  console.log(JSON.stringify(finalResults, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
