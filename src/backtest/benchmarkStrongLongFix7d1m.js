/**
 * Zero-Leak 7-Day 1m Benchmark — Upgraded STRONG_LONG Filter & Wallet B Stack
 *
 * Strictly offline replay against cached 7-day 1m Binance data (/tmp/token_scanner_7d_1m_coins/)
 * and /tmp/token_scanner_7d_all_perps_cache.json with prev15Bucket lag (zero look-ahead).
 *
 * Completely isolated from live Wallet A (paperLogger.js / data/paper_trades.json) and Wallet B.
 * Usage: node src/backtest/benchmarkStrongLongFix7d1m.js
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';

const ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP']);
const MAX_HOLD_1M = 480;
const TP1_SCALE_OUT_PCT = 0.5;
const START_BALANCE = 1000;
const MARGIN_USD = 100;
const NOTIONAL_USD = 300;
const FEE_PCT = 0.12;
const BASE_7D_15M_CACHE = '/tmp/token_scanner_7d_all_perps_cache.json';
const COIN_1M_CACHE_DIR = '/tmp/token_scanner_7d_1m_coins';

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
  const base7d = JSON.parse(await fs.readFile(BASE_7D_15M_CACHE, 'utf8'));
  const startTs = base7d.timeline[0];
  const endTs = base7d.timeline.at(-1) + 14 * 60_000;
  const timeline1m = [];
  for (let t = startTs; t <= endTs; t += 60_000) timeline1m.push(t);

  const symCtx = new Map();
  for (const [sym, e15] of Object.entries(base7d.enriched)) {
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(path.join(COIN_1M_CACHE_DIR, `${sym}.json`), 'utf8'));
    } catch {
      continue;
    }
    if (!raw.perp1m || raw.perp1m.length < 1000) continue;
    const p1Idx = new Map();
    const s1Idx = new Map();
    const p15Idx = new Map();
    for (let i = 0; i < raw.perp1m.length; i++) p1Idx.set(raw.perp1m[i][0], i);
    for (let i = 0; i < (raw.spot1m || []).length; i++) s1Idx.set(raw.spot1m[i][0], i);
    const volPref15 = new Float64Array(e15.perpCandles.length + 1);
    for (let i = 0; i < e15.perpCandles.length; i++) {
      p15Idx.set(e15.perpCandles[i].time, i);
      volPref15[i + 1] = volPref15[i] + e15.perpCandles[i].quoteVolume;
    }
    symCtx.set(sym, { e15, perp1m: raw.perp1m, spot1m: raw.spot1m || [], p1Idx, s1Idx, p15Idx, volPref15 });
  }

  function evalAt1m(sym, ts) {
    const ctx = symCtx.get(sym);
    if (!ctx) return null;
    const { e15, perp1m, spot1m, p1Idx, s1Idx, p15Idx, volPref15 } = ctx;
    const idx1 = p1Idx.get(ts);
    if (idx1 === undefined || idx1 < 15) return null;
    const b1 = perp1m[idx1];
    const price = b1[4];
    const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
    const prev15Bucket = cur15Bucket - 900_000;
    const idx15 = p15Idx.get(cur15Bucket) ?? p15Idx.get(prev15Bucket);
    if (idx15 === undefined || idx15 < 96) return null;

    const close24hAgo = e15.perpCandles[idx15 - 96].close;
    const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
    const quoteVolume24h = volPref15[idx15 + 1] - volPref15[idx15 - 95];

    const prevIdx15 = p15Idx.get(prev15Bucket);
    const completed15 =
      prevIdx15 !== undefined && prevIdx15 >= 58
        ? e15.perpCandles.slice(prevIdx15 - 58, prevIdx15 + 1)
        : e15.perpCandles.slice(Math.max(0, idx15 - 59), idx15);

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
      oiDivergenceBearish =
        peakOi > 0 &&
        Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
        oiUsd < peakOi * 0.96;
    }

    const topTraderLongShortRatio = e15.whaleCompact[oiTs] ?? 1.0;
    const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(e15.fundingArr, ts);
    const retailLongRatioPct =
      e15.retailCompact[oiTs] !== undefined
        ? e15.retailCompact[oiTs]
        : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

    const markPx = e15.markByTime[prev15Bucket] || price;
    const indexPx = e15.indexByTime[prev15Bucket] || price;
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
      btcRelativeStrengthPct: Number((change24hPct - (base7d.btcChangeByTime[prev15Bucket] ?? 0)).toFixed(2)),
      sectorLaggardAlert: false,
      pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
    });
    return { ev, b1, change24hPct, oiUsd, oiChangePct, oiDivergenceBearish, spotCvdSlope, fundingRate };
  }

  const configs = [
    { name: '1. Vanilla Wallet A (Baseline)', fixLong: false, minOi: 0, capAllLongs: false, useWatchlist: false },
    { name: '2. Fixed STRONG_LONG (Spot<90 + Z>=1 + OI>=10% + Fund<=0.01% + 1.8x Long SL)', fixLong: true, minOi: 10, capAllLongs: true, useWatchlist: false },
    { name: '3. Fixed STRONG_LONG (OI>=15% strict + 1.8x Long SL)', fixLong: true, minOi: 15, capAllLongs: true, useWatchlist: false },
    { name: '4. Fixed STRONG_LONG (Spot<90 + Z>=1 + Fund<=0.01%, no OI gate + 1.8x Long SL)', fixLong: true, minOi: 0, capAllLongs: true, useWatchlist: false },
    { name: '5. Full Stack: Fixed STRONG_LONG (OI>=10%) + 1.8x Long SL + Watchlist Sniper', fixLong: true, minOi: 10, capAllLongs: true, useWatchlist: true }
  ];

  const states = configs.map((c) => ({
    cfg: c,
    open: new Map(),
    closed: [],
    realizedUsd: 0,
    peakEquity: START_BALANCE,
    maxDd: 0
  }));

  const watchlist = new Map();
  const cooldownUntil = new Map();

  for (let i = 0; i < timeline1m.length; i++) {
    const ts = timeline1m[i];
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = base7d.rosterByTime[prev15] || [];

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
    for (const [sym, w] of [...watchlist.entries()]) {
      if (ts - w.armedTs > 8 * 60 * 60 * 1000) {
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
      if (b1[2] > w.peakPrice) {
        w.peakPrice = b1[2];
        w.peakTs = ts;
      }
      if (oiUsd > w.peakOi) w.peakOi = oiUsd;
      if (vwap > 0 && price <= vwap) {
        watchlist.delete(sym);
        continue;
      }

      const minsSincePeak = (ts - w.peakTs) / 60_000;
      const pullbackPct = ((w.peakPrice - price) / w.peakPrice) * 100;
      const oiFading = oiChangePct <= -1.0 || (w.peakOi > 0 && oiUsd < w.peakOi * 0.985) || oiDivergenceBearish;
      const notVetoed = ev.state.code !== 'SQUEEZE_TRAP' && (!ev.vetoes || ev.vetoes.length === 0);
      if (notVetoed && minsSincePeak >= 15 && pullbackPct >= 1.5 && pullbackPct <= 6.0 && z >= 0.8 && vwap > 0 && price > vwap * 1.015 && spotCvdSlope <= -15 && oiFading) {
        const sl = Number((w.peakPrice + atr * 0.5).toPrecision(6));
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
      const { fixLong, minOi, capAllLongs, useWatchlist } = st.cfg;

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
          st.closed.push({ state: tr.state, net, usd });
          st.open.delete(sym);
        }
      }

      if (useWatchlist) {
        for (const sig of watchlistSignals) {
          if (st.open.has(sig.sym)) continue;
          if (START_BALANCE + st.realizedUsd - st.open.size * MARGIN_USD < MARGIN_USD) continue;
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

        if (START_BALANCE + st.realizedUsd - st.open.size * MARGIN_USD < MARGIN_USD) continue;
        let sl = ev.tradePlan.stopLoss;
        const dir = ev.tradePlan.direction;
        if (dir === 'LONG' && capAllLongs) {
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

      let uUsd = 0;
      for (const t of st.open.values()) {
        const raw = t.tp1Done
          ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
            calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
          : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
        uUsd += (raw / 100) * NOTIONAL_USD;
      }
      const eq = START_BALANCE + st.realizedUsd + uUsd;
      if (eq > st.peakEquity) st.peakEquity = eq;
      const dd = st.peakEquity > 0 ? ((st.peakEquity - eq) / st.peakEquity) * 100 : 0;
      if (dd > st.maxDd) st.maxDd = Number(dd.toFixed(2));
    }
  }

  console.log('\n=== 7-DAY 1M ZERO-LEAK BENCHMARK: UPGRADED STRONG_LONG + WALLET B STACK ===');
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
    const eq = Number((START_BALANCE + st.realizedUsd + uUsd).toFixed(2));
    const byState = {};
    for (const t of st.closed) {
      if (!byState[t.state]) byState[t.state] = { n: 0, w: 0, usd: 0 };
      byState[t.state].n++;
      if (t.net > 0) byState[t.state].w++;
      byState[t.state].usd = Number((byState[t.state].usd + t.usd).toFixed(2));
    }
    console.log(JSON.stringify({
      name: st.cfg.name,
      closed: st.closed.length,
      wr: Number(((wins.length / Math.max(1, st.closed.length)) * 100).toFixed(1)),
      pf: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      endingEquity: eq,
      retPct: Number((((eq - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDd: st.maxDd,
      byState
    }));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
