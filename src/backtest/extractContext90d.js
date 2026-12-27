/**
 * Phase 1: 90-Day 1m Full-OI + 24h/72h Coin-History & Macro-Regime Feature Extractor
 * Extracts every candidate signal across all 90 days with rich 24h/72h coin context
 * (range position, drawdown from 24h high, 1h/4h momentum, volume climax, 4h/24h OI surge,
 * 24h cumulative funding, 24h retail/whale shifts, and BTC 4h/24h/72h/7d macro regime),
 * saves to /tmp/tape_90d_context24h.json, and audits cross-month edge consistency.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';

const BASE_DIR = '/tmp/token_scanner_90d';
const ROSTER_PATH = path.join(BASE_DIR, 'roster_90d.json');
const KLINES_15M_DIR = path.join(BASE_DIR, 'klines15m');
const FUNDING_DIR = path.join(BASE_DIR, 'funding');
const METRICS_90D_DIR = path.join(BASE_DIR, 'metrics90d');
const CHUNKS_V2_DIR = path.join(BASE_DIR, 'chunks_v2');
const OUT_TAPE = '/tmp/tape_90d_context24h.json';

const MAX_HOLD_1M = 480;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;
const FRICTION = { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 };
const NOTIONAL = 300;

function computeTakerWindowPct(bars, endIdx, lookback) {
  const start = Math.max(0, endIdx - lookback + 1);
  let net = 0, tot = 0;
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
function getFundingContextAt(fundingArr, barTime) {
  let latest = null, prev = null, nextTime = 0, cum24h = 0, oldest24h = null;
  const cutoff24h = barTime - 24 * 3_600_000;
  for (let i = 0; i < fundingArr.length; i++) {
    const f = fundingArr[i];
    if (f.time <= barTime) {
      prev = latest; latest = f;
      if (f.time >= cutoff24h) {
        cum24h += f.rate;
        if (!oldest24h) oldest24h = f;
      }
    } else { nextTime = f.time; break; }
  }
  const rate = latest ? latest.rate : 0;
  const velocity = latest && prev ? Number((latest.rate - prev.rate).toFixed(6)) : 0;
  const change24h = latest && oldest24h ? Number(((latest.rate - oldest24h.rate) * 100).toFixed(4)) : 0;
  if (!nextTime && latest) nextTime = latest.time + 8 * 60 * 60 * 1000;
  return { rate, velocity, nextTime, cum24hPct: Number((cum24h * 100).toFixed(4)), fundChange24hPct: change24h };
}
function calcLegPnlPct(dir, entry, exit) {
  return dir === 'SHORT' ? ((entry - exit) / entry) * 100 : ((exit - entry) / entry) * 100;
}
function applyAdverseFill(dir, price, slipPct, isEntry) {
  const mult = slipPct / 100;
  const moveUp = (dir === 'LONG' && isEntry) || (dir === 'SHORT' && !isEntry);
  return moveUp ? price * (1 + mult) : price * (1 - mult);
}

async function main() {
  const t0 = Date.now();
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const btc15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const chunkLenMs = 30 * 86400_000;

  const open = new Map(), pending = [], closed = [], lossCooldown = new Map();
  const fundArmed = new Map(), fundCooldown = new Map(), posPreCooldown = new Map(), wl = new Map();

  for (let cIdx = 0; cIdx < 3; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === 2 ? roster.endTs + 14 * 60_000 : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(CHUNKS_V2_DIR, `c${cIdx + 1}`);
    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const sym of open.keys()) neededSet.add(sym);
    for (const p of pending) neededSet.add(p.sym);

    const symCtx = new Map(), fundingByTime = new Map();
    for (const sym of neededSet) {
      let perp1m, bars15, fundingArr, metrics;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(FUNDING_DIR, `${sym}.json`), 'utf8'));
        metrics = JSON.parse(await fs.readFile(path.join(METRICS_90D_DIR, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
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
      symCtx.set(sym, { perp1m, candles15Obj, fundingArr: fundingArr || [], metrics, p1Idx, p15Idx, volPref15 });
    }

    const evalAt1m = (sym, ts) => {
      const ctx = symCtx.get(sym);
      if (!ctx) return null;
      const { perp1m, candles15Obj, fundingArr, metrics, p1Idx, p15Idx, volPref15 } = ctx;
      const idx1 = p1Idx.get(ts);
      if (idx1 === undefined || idx1 < 15) return null;
      const b1 = perp1m[idx1], price = b1[4];
      const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
      const prev15Bucket = cur15Bucket - 900_000;
      const prevIdx15 = p15Idx.get(prev15Bucket);
      if (prevIdx15 === undefined || prevIdx15 < 96) return null;

      // 24h / 4h / 1h Coin Historical Context
      const close24hAgo = candles15Obj[prevIdx15 - 95].close;
      const close4hAgo = candles15Obj[prevIdx15 - 15].close;
      const close1hAgo = candles15Obj[prevIdx15 - 3].close;
      const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
      const change4hPct = ((price - close4hAgo) / close4hAgo) * 100;
      const change1hPct = ((price - close1hAgo) / close1hAgo) * 100;
      const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
      const quoteVolume4h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 15];
      const volSurge4h = quoteVolume24h > 0 ? (quoteVolume4h / (quoteVolume24h / 6)) : 1.0;

      let high24h = -Infinity, low24h = Infinity;
      for (let k = prevIdx15 - 95; k <= prevIdx15; k++) {
        if (candles15Obj[k].high > high24h) high24h = candles15Obj[k].high;
        if (candles15Obj[k].low < low24h) low24h = candles15Obj[k].low;
      }
      if (b1[2] > high24h) high24h = b1[2];
      if (b1[3] < low24h) low24h = b1[3];
      const range24h = Math.max(1e-9, high24h - low24h);
      const posIn24hRange = ((price - low24h) / range24h) * 100; // 0 = 24h low, 100 = 24h high
      const ddFrom24hHighPct = ((high24h - price) / high24h) * 100;
      const bounceFrom24hLowPct = ((price - low24h) / low24h) * 100;

      const completed15 = candles15Obj.slice(Math.max(0, prevIdx15 - 58), prevIdx15 + 1);
      let curBar = null;
      for (let j = idx1; j >= 0; j--) {
        const c = perp1m[j];
        if (c[0] < cur15Bucket) break;
        if (!curBar) curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
        else { curBar.open = c[1]; if (c[2] > curBar.high) curBar.high = c[2]; if (c[3] < curBar.low) curBar.low = c[3]; curBar.volume += c[5]; }
      }
      const candles15 = curBar ? [...completed15, curBar] : completed15;
      if (candles15.length < 30) return null;

      const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
      const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
      const prev1h = Math.floor(ts / 3_600_000) * 3_600_000 - 3_600_000;
      const oiUsd = metrics.oi1h?.[prev1h] || 0;
      let oiChangePct = 0, oiChange4hPct = 0, oiChange24hPct = 0, oiDivergenceBearish = false;
      if (oiUsd > 0) {
        const oi1 = metrics.oi1h[prev1h - 3_600_000] || oiUsd;
        const oi4 = metrics.oi1h[prev1h - 4 * 3_600_000] || oiUsd;
        const oi24 = metrics.oi1h[prev1h - 24 * 3_600_000] || oiUsd;
        oiChangePct = oi1 > 0 ? ((oiUsd - oi1) / oi1) * 100 : 0;
        oiChange4hPct = oi4 > 0 ? ((oiUsd - oi4) / oi4) * 100 : 0;
        oiChange24hPct = oi24 > 0 ? ((oiUsd - oi24) / oi24) * 100 : 0;
        let peakOi = 0;
        for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * 3_600_000] || 0; if (v > peakOi) peakOi = v; }
        oiDivergenceBearish = peakOi > 0 &&
          Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
          oiUsd < peakOi * 0.96;
      }
      const topTraderLongShortRatio = metrics.whale1h?.[prev1h] ?? 1.0;
      const whale24 = metrics.whale1h?.[prev1h - 24 * 3_600_000] ?? topTraderLongShortRatio;
      const whaleChange24h = topTraderLongShortRatio - whale24;
      const fundCtx = getFundingContextAt(fundingArr, ts);
      const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs, cum24hPct, fundChange24hPct } = fundCtx;
      const retailLongRatioPct = metrics.retail1h?.[prev1h] !== undefined ? metrics.retail1h[prev1h] : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);
      const retail24 = metrics.retail1h?.[prev1h - 24 * 3_600_000] ?? retailLongRatioPct;
      const retailChange24h = retailLongRatioPct - retail24;

      const ev = evaluateToken({
        symbol: sym, exchange: 'BINANCE', price, change24hPct, quoteVolume24h,
        candles: candles15, fundingRate, fundingVelocity, nextFundingTimeMs,
        oiUsd, oiChangePct, oiDivergenceBearish, perpSpotBasisPct: 0,
        topTraderLongShortRatio, retailLongRatioPct, spotCvdSlope, perpCvdSlope,
        orderBook: { bids: [], asks: [] }, spoofFlipDetected: false,
        liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
        hasOnChainData: false, cexNetInflowScore: 0, mmWalletDepositAlert: false,
        btcRelativeStrengthPct: Number((change24hPct - (roster.btcChange24hByTime[prev15Bucket] ?? 0)).toFixed(2)),
        sectorLaggardAlert: false, pumpAgeLegs: change24hPct > 60 ? 3 : change24hPct > 25 ? 2 : 1
      });
      const slice48 = candles15.slice(-48);
      let low48 = Infinity;
      for (const c of slice48) if (c.low < low48) low48 = c.low;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
      return {
        ev, b1, change24hPct, change4hPct, change1hPct, vol24hM: quoteVolume24h / 1e6, volSurge4h,
        posIn24hRange, ddFrom24hHighPct, bounceFrom24hLowPct,
        oiUsd, oiChangePct, oiChange4hPct, oiChange24hPct, oiDivergenceBearish,
        whaleRatio: topTraderLongShortRatio, whaleChange24h, retailPct: retailLongRatioPct, retailChange24h,
        spotCvdSlope, fundingRate, cum24hPct, fundChange24hPct, nextFundingTimeMs, distToLowAtr, atr,
        atrPct: (atr / price) * 100, vwap: ev.metrics?.vwap || 0
      };
    };

    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
      const btc24hPct = roster.btcChange24hByTime[prev15] ?? 0;
      const bi = btcIdx.get(prev15);
      const btc4hPct = (bi !== undefined && bi >= 16) ? ((btc15[bi][4] - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;
      const btc72hPct = (bi !== undefined && bi >= 288) ? ((btc15[bi][4] - btc15[bi - 288][4]) / btc15[bi - 288][4]) * 100 : 0;
      const btc7dPct = (bi !== undefined && bi >= 672) ? ((btc15[bi][4] - btc15[bi - 672][4]) / btc15[bi - 672][4]) * 100 : 0;
      let btcRange24hPct = 2.0;
      if (bi !== undefined && bi >= 96) {
        let bh = -Infinity, bl = Infinity;
        for (let k = bi - 95; k <= bi; k++) { if (btc15[k][2] > bh) bh = btc15[k][2]; if (btc15[k][3] < bl) bl = btc15[k][3]; }
        btcRange24hPct = ((bh - bl) / bl) * 100;
      }

      const evalCache = new Map();
      const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

      while (pending.length) {
        const p = pending.shift();
        if (open.has(p.sym) || (lossCooldown.get(p.sym) || 0) > ts) continue;
        const ctx = symCtx.get(p.sym);
        const idx1 = ctx?.p1Idx.get(ts);
        if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const fillPrice = Number(applyAdverseFill(p.dir, b1[1], FRICTION.entrySlip, true).toPrecision(6));
        const isShort = p.dir === 'SHORT';
        if (isShort && !(p.sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
        if (!isShort && !(p.sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;
        open.set(p.sym, { ...p, openTs: ts, entry: fillPrice, lastPrice: fillPrice, initSl: p.sl, tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0 });
      }

      for (const [sym, tr] of [...open.entries()]) {
        const ctx = symCtx.get(sym);
        const idx1 = ctx?.p1Idx.get(ts);
        if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const isShort = tr.dir === 'SHORT';
        tr.mins++; tr.lastPrice = b1[4];
        const favPrice = isShort ? b1[3] : b1[2];
        const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
        const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
        if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
        if (favDist > tr.mfeDist) tr.mfeDist = favDist;
        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? 0.5 : 1.0);

        const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
        const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
        let exitPrice = null, exitReason = null;

        if (slHit) {
          const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
          exitPrice = Number(applyAdverseFill(tr.dir, rawStop, FRICTION.stopSlip, false).toPrecision(6));
          exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
        } else if (tp2Hit) { exitPrice = tr.tp2; exitReason = 'TP2_HIT'; }
        else {
          if (tp1Hit) { tr.tp1Done = true; tr.sl = tr.entry; }
          if (tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
            const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
            if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) { tr.sl = Number(lockSl.toPrecision(6)); tr.lockActive = true; }
          }
          if (tr.tp1Done && !tr.lock2Active) {
            const tp2Dist = Math.abs(tr.tp2 - tr.entry);
            if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
              const lock2Sl = isShort ? (tr.entry - tp2Dist * 0.50) : (tr.entry + tp2Dist * 0.50);
              if ((isShort && lock2Sl < tr.sl) || (!isShort && lock2Sl > tr.sl)) { tr.sl = Number(lock2Sl.toPrecision(6)); tr.lock2Active = true; }
            }
          }
          if (tr.mins >= MAX_HOLD_1M) { exitPrice = Number(applyAdverseFill(tr.dir, b1[4], FRICTION.entrySlip, false).toPrecision(6)); exitReason = 'TIME_EXIT'; }
        }

        if (exitPrice !== null) {
          const gross = tr.tp1Done
            ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * 0.50 + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * 0.50
            : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          const netPct = Number((gross + tr.fundingPnlPct - FRICTION.feeRt).toFixed(3));
          const usd = Number(((netPct / 100) * NOTIONAL).toFixed(2));
          if (usd < 0) lossCooldown.set(sym, ts + LOSS_COOLDOWN_MS);
          const slDistPct = Number((Math.abs(tr.initSl - tr.entry) / tr.entry * 100).toFixed(2));
          closed.push({
            month: cIdx + 1, sym: tr.sym, state: tr.state, dir: tr.dir, openTs: tr.openTs, closeTs: ts,
            exitReason, netPct, usd, slDistPct,
            rMult: Number((netPct / Math.max(0.5, slDistPct)).toFixed(2)),
            ...tr.ctxFeat
          });
          open.delete(sym);
        }
      }

      let greenCnt = 0, validCnt = 0;
      for (const sym of top18) { const r = getEval(sym); if (!r) continue; validCnt++; if (r.change24hPct > 0) greenCnt++; }
      const breadthGreenPct = validCnt > 0 ? (greenCnt / validCnt) * 100 : 50;

      const enqueue = (sym, state, dir, slRaw, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        if (open.has(sym) || (lossCooldown.get(sym) || 0) > ts || pending.some((x) => x.sym === sym)) return;
        let sl = slRaw;
        if (dir === 'LONG') { sl = Math.max(sl, r.b1[4] - r.atr * 1.8); sl = Math.max(sl, r.b1[4] * 0.80); }
        else sl = Math.min(sl, r.b1[4] * 1.20);
        pending.push({
          sym, state, dir, sl: Number(sl.toPrecision(6)), tp1, tp2, atr: r.atr,
          ctxFeat: {
            change24hPct: Number(r.change24hPct.toFixed(1)),
            change4hPct: Number(r.change4hPct.toFixed(1)),
            change1hPct: Number(r.change1hPct.toFixed(1)),
            posIn24hRange: Number(r.posIn24hRange.toFixed(1)),
            ddFrom24hHighPct: Number(r.ddFrom24hHighPct.toFixed(1)),
            bounceFrom24hLowPct: Number(r.bounceFrom24hLowPct.toFixed(1)),
            vol24hM: Number(r.vol24hM.toFixed(1)),
            volSurge4h: Number(r.volSurge4h.toFixed(2)),
            oiChangePct: Number(r.oiChangePct.toFixed(2)),
            oiChange4hPct: Number(r.oiChange4hPct.toFixed(2)),
            oiChange24hPct: Number(r.oiChange24hPct.toFixed(2)),
            whaleRatio: Number(r.whaleRatio.toFixed(3)),
            whaleChange24h: Number(r.whaleChange24h.toFixed(3)),
            retailPct: Number(r.retailPct.toFixed(1)),
            retailChange24h: Number(r.retailChange24h.toFixed(1)),
            fundingRatePct: Number((r.fundingRate * 100).toFixed(4)),
            cum24hPct: r.cum24hPct,
            fundChange24hPct: r.fundChange24hPct,
            atrPct: Number(r.atrPct.toFixed(2)),
            spotCvdSlope: r.spotCvdSlope,
            zScore: Number((r.ev.metrics?.zScore ?? 0).toFixed(2)),
            btc1hPct: Number(btc1hPct.toFixed(2)),
            btc4hPct: Number(btc4hPct.toFixed(2)),
            btc24hPct: Number(btc24hPct.toFixed(2)),
            btc72hPct: Number(btc72hPct.toFixed(2)),
            btc7dPct: Number(btc7dPct.toFixed(2)),
            btcRange24hPct: Number(btcRange24hPct.toFixed(2)),
            breadthGreenPct: Number(breadthGreenPct.toFixed(1))
          }
        });
      };

      for (const sym of top18) {
        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
          const r = getEval(sym); if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2] });
        }
      }
      for (const [sym, fa] of [...fundArmed.entries()]) {
        const minsSince = (ts - fa.settledTs) / 60_000;
        if (minsSince > 25) { fundArmed.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > fa.payoutHigh) fa.payoutHigh = r.b1[2];
        if (minsSince < 2) continue;
        const price = r.b1[4];
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        if (notVetoed && r.spotCvdSlope <= -10 && price < fa.payoutPrice * 0.996 && (r.vwap <= 0 || price > r.vwap * 0.98)) {
          const sl = Number((fa.payoutHigh + r.atr * 0.5).toPrecision(6));
          const slDistPct = ((sl - price) / price) * 100;
          if (slDistPct >= 1.2 && slDistPct <= 6.0) {
            enqueue(sym, 'FUNDING_UNWIND', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
            fundArmed.delete(sym); fundCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
          }
        }
      }
      for (const sym of top18) {
        if ((posPreCooldown.get(sym) || 0) > ts) continue;
        const r = getEval(sym); if (!r) continue;
        const minsToFunding = (r.nextFundingTimeMs - ts) / 60_000;
        if (minsToFunding >= 2 && minsToFunding <= 20 && r.fundingRate >= 0.0005 && r.spotCvdSlope <= -12 && r.b1[4] < r.b1[1]) {
          const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
          if (notVetoed && r.distToLowAtr >= 1.0) {
            const price = r.b1[4];
            const sl = Number((r.b1[2] + r.atr * 1.2).toPrecision(6));
            const slDistPct = ((sl - price) / price) * 100;
            if (slDistPct >= 1.2 && slDistPct <= 6.0) {
              enqueue(sym, 'POS_FUND_PRE', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r);
              posPreCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
            }
          }
        }
      }
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
      }
      for (const [sym, w] of [...wl.entries()]) {
        if (ts - w.armedTs > 12 * 3_600_000) { wl.delete(sym); continue; }
        const r = getEval(sym); if (!r) continue;
        if (r.b1[2] > w.peakPrice) { w.peakPrice = r.b1[2]; w.peakTs = ts; }
        const minsSincePeak = (ts - w.peakTs) / 60_000;
        const pbPct = ((w.peakPrice - r.b1[4]) / w.peakPrice) * 100;
        const notVetoed = r.ev.state.code !== 'SQUEEZE_TRAP' && (!r.ev.vetoes || r.ev.vetoes.length === 0);
        const oiFading = r.oiUsd === 0 || r.oiChangePct <= 1.0 || r.oiDivergenceBearish;
        if (notVetoed && minsSincePeak >= 15 && pbPct >= 1.5 && pbPct <= 6.0 && r.spotCvdSlope <= -10 && oiFading) {
          const price = r.b1[4];
          const sl = Number((w.peakPrice + r.atr * 0.6).toPrecision(6));
          const tp1 = r.vwap > 0 && r.vwap < price ? r.vwap : Number((price - r.atr * 1.8).toPrecision(6));
          const tp2 = Number((tp1 - r.atr * 1.8).toPrecision(6));
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { enqueue(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
        }
      }
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const { ev, distToLowAtr } = r;
        const code = ev.state.code;
        if (!ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
        if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP' || code === 'STRONG_LONG') {
          if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;
          if (code === 'STRONG_LONG') {
            const z = ev.metrics?.zScore ?? 0;
            const oiOk = r.oiUsd === 0 || r.oiChangePct >= 10;
            if (!(r.spotCvdSlope < 90 && z >= 1.0 && oiOk && r.fundingRate <= 0.0001)) continue;
          }
          enqueue(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }
    }
  }

  await fs.writeFile(OUT_TAPE, JSON.stringify(closed));
  console.log(`Saved ${closed.length} 24h-context enriched trades in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${OUT_TAPE}\n`);

  const auditBuckets = (title, filterArr, mapFn) => {
    console.log(`=== ${title} ===`);
    const g = new Map();
    for (const t of filterArr) { const k = mapFn(t); if (!g.has(k)) g.set(k, []); g.get(k).push(t); }
    for (const [k, arr] of [...g.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
      const mNet = [1, 2, 3].map((m) => arr.filter((t) => t.month === m).reduce((s, t) => s + t.usd, 0));
      const gw = arr.filter((t) => t.usd > 0).reduce((s, t) => s + t.usd, 0);
      const gl = Math.abs(arr.filter((t) => t.usd <= 0).reduce((s, t) => s + t.usd, 0));
      const wr = arr.length ? (arr.filter((t) => t.usd > 0).length / arr.length) * 100 : 0;
      const posM = mNet.filter((x) => x > 0).length;
      console.log(`  ${String(k).padEnd(20)} | ${String(arr.length).padStart(4)}t | WR ${wr.toFixed(1).padStart(5)}% | PF ${(gl > 0 ? gw / gl : 0).toFixed(2)} | Net ${(gw - gl >= 0 ? '+' : '') + '$' + (gw - gl).toFixed(0).padStart(5)} | M1:${mNet[0] >= 0 ? '+' : ''}$${mNet[0].toFixed(0)} M2:${mNet[1] >= 0 ? '+' : ''}$${mNet[1].toFixed(0)} M3:${mNet[2] >= 0 ? '+' : ''}$${mNet[2].toFixed(0)} [${posM}/3]`);
    }
    console.log('');
  };

  const shorts = closed.filter((t) => t.dir === 'SHORT');
  const longs = closed.filter((t) => t.dir === 'LONG');
  auditBuckets('SHORTS — 24H RANGE POSITION (0=LOW, 100=HIGH)', shorts, (t) => t.posIn24hRange < 35 ? '1. <35% (Low)' : t.posIn24hRange < 60 ? '2. 35-60% (Mid)' : t.posIn24hRange < 80 ? '3. 60-80% (Upper)' : '4. >=80% (Peak)');
  auditBuckets('SHORTS — BOUNCE FROM 24H LOW %', shorts, (t) => t.bounceFrom24hLowPct < 15 ? '1. <15%' : t.bounceFrom24hLowPct < 35 ? '2. 15-35%' : t.bounceFrom24hLowPct < 60 ? '3. 35-60%' : '4. >=60% (Blow-off)');
  auditBuckets('SHORTS — 1H MOMENTUM % (EXHAUSTION VS PARABOLIC)', shorts, (t) => t.change1hPct < -3 ? '1. <-3% (Dumping)' : t.change1hPct < 0 ? '2. -3..0% (Roll)' : t.change1hPct < 3 ? '3. 0..+3% (Flat)' : '4. >=+3% (Pumping)');
  auditBuckets('SHORTS — 4H VOLUME SURGE RATIO', shorts, (t) => t.volSurge4h < 0.8 ? '1. <0.8x (Dead)' : t.volSurge4h < 1.5 ? '2. 0.8-1.5x' : t.volSurge4h < 2.5 ? '3. 1.5-2.5x' : '4. >=2.5x (Climax)');
  auditBuckets('SHORTS — 24H OI CHANGE %', shorts, (t) => t.oiChange24hPct < -10 ? '1. <-10% (Unwind)' : t.oiChange24hPct < 10 ? '2. -10..+10%' : t.oiChange24hPct < 40 ? '3. +10..+40%' : '4. >=+40% (Bubble)');
  auditBuckets('SHORTS — 24H CUMULATIVE FUNDING %', shorts, (t) => t.cum24hPct < -0.10 ? '1. <-0.10%' : t.cum24hPct < 0 ? '2. -0.10..0%' : t.cum24hPct < 0.05 ? '3. 0..+0.05%' : '4. >=+0.05%');
  auditBuckets('SHORTS — 24H RETAIL SHIFT', shorts, (t) => t.retailChange24h < -5 ? '1. <-5% (Bailing)' : t.retailChange24h < 3 ? '2. -5..+3%' : '3. >=+3% (FOMOing)');
  auditBuckets('SHORTS — BTC 7D MACRO TREND', shorts, (t) => t.btc7dPct < -8 ? '1. <-8% (Crash)' : t.btc7dPct < -2 ? '2. -8..-2% (Bear)' : t.btc7dPct < 2 ? '3. -2..+2% (Chop)' : '4. >=+2% (Bull)');
  auditBuckets('LONGS (CAP_FLIP) — 24H DRAWDOWN FROM HIGH %', longs, (t) => t.ddFrom24hHighPct < 12 ? '1. <12%' : t.ddFrom24hHighPct < 22 ? '2. 12-22%' : t.ddFrom24hHighPct < 35 ? '3. 22-35%' : '4. >=35% (Capit)');
  auditBuckets('LONGS (CAP_FLIP) — BTC 72H TREND', longs, (t) => t.btc72hPct < -6 ? '1. <-6% (Crash)' : t.btc72hPct < -1 ? '2. -6..-1%' : t.btc72hPct < 2 ? '3. -1..+2%' : '4. >=+2%');
}

main().catch((e) => { console.error(e); process.exit(1); });
