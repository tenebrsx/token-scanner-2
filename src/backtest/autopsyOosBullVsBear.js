/**
 * Forensic Autopsy: WHY did STRIA v1.1 lose in Jun–Sep (OOS Bull) vs win in Sep–Dec (IS Bear)?
 * Compares exact trade physics, exit reasons, MFE/SL geometry, and Winner-vs-Loser feature profiles
 * so we refine the actual strategies from hard data instead of guessing.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateToken } from '../engine/stateMachine.js';
import { classifyMarketRegime, createRegimeTracker } from '../engine/marketRegime.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const START_BALANCE = 1000;
const MAX_HOLD_1M = 480;
const LIQ_MMR = 0.005;
const FR = { feeRt: 0.10, entrySlip: 0.05, stopSlip: 0.20 };
const WCFG = {
  leverage: 3, maxPos: 6, tp1ScaleOutPct: 0.50, catSlPct: 0.16,
  compPct: 0.22, minMargin: 25, maxMargin: 1000, riskCapPct: 0.05, lossCdMs: 3 * HOUR_MS
};

const WINDOWS = [
  {
    name: 'OOS_BULL (Jun–Sep)',
    rosterPath: '/tmp/token_scanner_90d_oos/roster_oos.json',
    k15Dir: '/tmp/token_scanner_90d_oos/klines15m',
    fundDir: '/tmp/token_scanner_90d_oos/funding',
    metDir: '/tmp/token_scanner_90d_oos/metrics90d',
    chunksDir: '/tmp/token_scanner_90d_oos/chunks_1m'
  },
  {
    name: 'IS_BEAR (Sep–Dec)',
    rosterPath: '/tmp/token_scanner_90d/roster_90d.json',
    k15Dir: '/tmp/token_scanner_90d/klines15m',
    fundDir: '/tmp/token_scanner_90d/funding',
    metDir: '/tmp/token_scanner_90d/metrics90d',
    chunksDir: '/tmp/token_scanner_90d/chunks_v2'
  }
];

function computeTakerWindowPct(bars, endIdx, lookback) {
  const start = Math.max(0, endIdx - lookback + 1);
  let net = 0, tot = 0;
  for (let i = start; i <= endIdx; i++) {
    const b = bars[i]; if (!b || b[5] <= 0) continue;
    net += b[6] - Math.max(0, b[5] - b[6]); tot += b[5];
  }
  return tot > 0 ? (net / tot) * 100 : 0;
}
function compute1mTakerCvd(bars, endIdx) {
  const b1 = computeTakerWindowPct(bars, endIdx, 1);
  const b15 = computeTakerWindowPct(bars, endIdx, 15);
  return Number(Math.max(-100, Math.min(100, (b1 * 0.7 + b15 * 0.3) * 3.5)).toFixed(1));
}
function getLatestFundingAt(fundingArr, barTime) {
  let latest = null, prev = null, nextTime = 0;
  for (let i = 0; i < fundingArr.length; i++) {
    if (fundingArr[i].time <= barTime) { prev = latest; latest = fundingArr[i]; }
    else { nextTime = fundingArr[i].time; break; }
  }
  const rate = latest ? latest.rate : 0;
  const velocity = latest && prev ? Number((latest.rate - prev.rate).toFixed(6)) : 0;
  if (!nextTime && latest) nextTime = latest.time + 8 * HOUR_MS;
  return { rate, velocity, nextTime };
}
function calcLegPnlPct(dir, entry, exit) {
  return dir === 'SHORT' ? ((entry - exit) / entry) * 100 : ((exit - entry) / entry) * 100;
}
function applyAdverseFill(dir, price, slipPct, isEntry) {
  const mult = slipPct / 100;
  const moveUp = (dir === 'LONG' && isEntry) || (dir === 'SHORT' && !isEntry);
  return moveUp ? price * (1 + mult) : price * (1 - mult);
}
function getLiqPrice(dir, entry, lev) {
  const dist = Math.max(0.01, (1 / lev) - LIQ_MMR);
  return dir === 'SHORT' ? entry * (1 + dist) : entry * (1 - dist);
}
function computeRsi14(candles) {
  if (candles.length < 16) return 50;
  let gains = 0, losses = 0;
  for (let i = candles.length - 14; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff > 0) gains += diff; else losses += Math.abs(diff);
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - (100 / (1 + rs));
}

async function runAutopsy(win) {
  const roster = JSON.parse(await fs.readFile(win.rosterPath, 'utf8'));
  const btc15 = JSON.parse(await fs.readFile(path.join(win.k15Dir, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btc15.map((b, i) => [b[0], i]));
  const btcEma7d = new Float64Array(btc15.length);
  const kEma = 2 / (672 + 1);
  for (let i = 0; i < btc15.length; i++) btcEma7d[i] = i === 0 ? btc15[i][4] : btc15[i][4] * kEma + btcEma7d[i - 1] * (1 - kEma);

  const open = new Map(), pending = [], closed = [], lossCooldown = new Map();
  let realizedUsd = 0;
  const regimeTracker = createRegimeTracker(2);
  const sigCooldownFix = new Map(), wl = new Map();
  const chunkLenMs = 30 * DAY_MS;

  for (let cIdx = 0; cIdx < 3; cIdx++) {
    const cStart = roster.startTs + cIdx * chunkLenMs;
    const cEnd = cIdx === 2 ? roster.endTs + 14 * 60_000 : roster.startTs + (cIdx + 1) * chunkLenMs - 60_000;
    const cDir = path.join(win.chunksDir, `c${cIdx + 1}`);
    const neededSet = new Set(roster.chunkSymbols[cIdx] || []);
    for (const sym of open.keys()) neededSet.add(sym);
    for (const p of pending) neededSet.add(p.sym);

    const symCtx = new Map(), fundingByTime = new Map();
    for (const sym of neededSet) {
      let perp1m, bars15, fundingArr, metrics;
      try {
        perp1m = JSON.parse(await fs.readFile(path.join(cDir, `${sym}.json`), 'utf8'));
        bars15 = JSON.parse(await fs.readFile(path.join(win.k15Dir, `${sym}.json`), 'utf8'));
        fundingArr = JSON.parse(await fs.readFile(path.join(win.fundDir, `${sym}.json`), 'utf8'));
        metrics = JSON.parse(await fs.readFile(path.join(win.metDir, `${sym}.json`), 'utf8'));
      } catch { continue; }
      if (!Array.isArray(perp1m) || perp1m.length < 500) continue;
      const p1Idx = new Map(); for (let i = 0; i < perp1m.length; i++) p1Idx.set(perp1m[i][0], i);
      const p15Idx = new Map();
      const volPref15 = new Float64Array(bars15.length + 1);
      const candles15Obj = new Array(bars15.length);
      for (let i = 0; i < bars15.length; i++) {
        const b = bars15[i]; p15Idx.set(b[0], i); volPref15[i + 1] = volPref15[i] + b[6];
        candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
      }
      const fMap = new Map();
      for (const f of fundingArr || []) fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
      fundingByTime.set(sym, fMap);
      symCtx.set(sym, { perp1m, candles15Obj, fundingArr: fundingArr || [], metrics, p1Idx, p15Idx, volPref15 });
    }

    const evalAt1m = (sym, ts) => {
      const ctx = symCtx.get(sym); if (!ctx) return null;
      const { perp1m, candles15Obj, fundingArr, metrics, p1Idx, p15Idx, volPref15 } = ctx;
      const idx1 = p1Idx.get(ts); if (idx1 === undefined || idx1 < 15) return null;
      const b1 = perp1m[idx1], price = b1[4];
      const cur15Bucket = Math.floor(ts / 900_000) * 900_000;
      const prev15Bucket = cur15Bucket - 900_000;
      const prevIdx15 = p15Idx.get(prev15Bucket);
      if (prevIdx15 === undefined || prevIdx15 < 96) return null;

      const close24hAgo = candles15Obj[prevIdx15 - 95].close;
      const change24hPct = ((price - close24hAgo) / close24hAgo) * 100;
      const quoteVolume24h = volPref15[prevIdx15 + 1] - volPref15[prevIdx15 - 95];
      let high24h = price, low24h = price;
      for (let k = prevIdx15 - 95; k <= prevIdx15; k++) {
        const c = candles15Obj[k]; if (c.high > high24h) high24h = c.high; if (c.low < low24h) low24h = c.low;
      }
      const range24h = Math.max(1e-9, high24h - low24h);
      const posIn24hRange = ((price - low24h) / range24h) * 100;
      const ddFrom24hHighPct = ((high24h - price) / Math.max(1e-9, high24h)) * 100;
      const completed15 = candles15Obj.slice(Math.max(0, prevIdx15 - 58), prevIdx15 + 1);
      let curBar = null;
      for (let j = idx1; j >= 0; j--) {
        const c = perp1m[j]; if (c[0] < cur15Bucket) break;
        if (!curBar) curBar = { time: cur15Bucket, open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] };
        else { curBar.open = c[1]; if (c[2] > curBar.high) curBar.high = c[2]; if (c[3] < curBar.low) curBar.low = c[3]; curBar.volume += c[5]; }
      }
      const candles15 = curBar ? [...completed15, curBar] : completed15;
      if (candles15.length < 30) return null;

      const prevC = candles15[candles15.length - 2];
      const prevC2 = candles15[candles15.length - 3];
      const prevRange = Math.max(1e-9, prevC.high - prevC.low);
      const upperWickPct = ((prevC.high - Math.max(prevC.open, prevC.close)) / prevRange) * 100;
      const isLowerHigh15m = prevC.high < prevC2.high && price < prevC.close;
      const rsi14 = computeRsi14(candles15);
      const perpCvdSlope = compute1mTakerCvd(perp1m, idx1);
      const spotCvdSlope = Number((perpCvdSlope * 0.72).toFixed(1));
      const prev1h = Math.floor(ts / HOUR_MS) * HOUR_MS - HOUR_MS;
      const oiUsd = metrics.oi1h?.[prev1h] || 0;
      let oiChangePct = 0, oiChange24hPct = 0, oiDivergenceBearish = false;
      if (oiUsd > 0) {
        const oi1hAgo = metrics.oi1h[prev1h - HOUR_MS] || oiUsd;
        const oi24hAgo = metrics.oi1h[prev1h - 24 * HOUR_MS] || oiUsd;
        oiChangePct = oi1hAgo > 0 ? ((oiUsd - oi1hAgo) / oi1hAgo) * 100 : 0;
        oiChange24hPct = oi24hAgo > 0 ? ((oiUsd - oi24hAgo) / oi24hAgo) * 100 : 0;
        let peakOi = 0;
        for (let k = 1; k <= 3; k++) { const v = metrics.oi1h[prev1h - k * HOUR_MS] || 0; if (v > peakOi) peakOi = v; }
        oiDivergenceBearish = peakOi > 0 &&
          Math.max(...candles15.slice(-4).map((c) => c.high)) > Math.max(...candles15.slice(-12, -4).map((c) => c.high)) &&
          oiUsd < peakOi * 0.96;
      }
      const topTraderLongShortRatio = metrics.whale1h?.[prev1h] ?? 1.0;
      const { rate: fundingRate, velocity: fundingVelocity, nextTime: nextFundingTimeMs } = getLatestFundingAt(fundingArr, ts);
      const retailLongRatioPct = metrics.retail1h?.[prev1h] !== undefined ? metrics.retail1h[prev1h] : (fundingRate > 0.0003 ? 67 : fundingRate < -0.001 ? 34 : 50);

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
      let low48 = Infinity; for (const c of slice48) if (c.low < low48) low48 = c.low;
      const atr = ev.metrics?.volRegime?.atr || price * 0.015;
      const distToLowAtr = (price - low48) / Math.max(atr, price * 0.005);
      return {
        ev, b1, change24hPct, vol24hM: quoteVolume24h / 1e6, oiUsd, oiChangePct, oiChange24hPct,
        oiDivergenceBearish, retailPct: retailLongRatioPct, posIn24hRange, ddFrom24hHighPct,
        prevC, upperWickPct, isLowerHigh15m, rsi14, spotCvdSlope, fundingRate, nextFundingTimeMs,
        distToLowAtr, atr, atrPct: (atr / price) * 100, vwap: ev.metrics?.vwap || 0, isRed1m: b1[4] < b1[1]
      };
    };

    for (let ts = cStart; ts <= cEnd; ts += 60_000) {
      const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
      const top18 = roster.rosterByTime[prev15] || [];
      const btc1hPct = roster.btcChange1hByTime[prev15] ?? 0;
      const btc24hPct = roster.btcChange24hByTime[prev15] ?? 0;
      const bi = btcIdx.get(prev15);
      const btc4hPct = (bi !== undefined && bi >= 16) ? ((btc15[bi][4] - btc15[bi - 16][4]) / btc15[bi - 16][4]) * 100 : 0;
      const btc7dPct = (bi !== undefined && bi >= 672) ? ((btc15[bi][4] - btc15[bi - 672][4]) / btc15[bi - 672][4]) * 100 : 0;
      const btcVsEma7dPct = (bi !== undefined && btcEma7d[bi] > 0) ? ((btc15[bi][4] - btcEma7d[bi]) / btcEma7d[bi]) * 100 : 0;

      const evalCache = new Map();
      const getEval = (sym) => { if (!evalCache.has(sym)) evalCache.set(sym, evalAt1m(sym, ts)); return evalCache.get(sym); };

      const usedMargin = () => { let m = 0; for (const t of open.values()) m += t.margin; return m; };
      while (pending.length) {
        const p = pending.shift();
        if (open.has(p.sym) || (lossCooldown.get(p.sym) || 0) > ts || open.size >= WCFG.maxPos) continue;
        const ctx = symCtx.get(p.sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1];
        const fillPrice = Number(applyAdverseFill(p.dir, b1[1], FR.entrySlip, true).toPrecision(6));
        const isShort = p.dir === 'SHORT';
        let sl = isShort ? Number(Math.min(p.sl, fillPrice * (1 + WCFG.catSlPct)).toPrecision(6)) : Number(Math.max(p.sl, fillPrice * (1 - WCFG.catSlPct)).toPrecision(6));
        if (isShort && !(sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
        if (!isShort && !(sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

        // Flat $1000 unit sizing for pure trade-physics autopsy (no equity decay distortion!)
        const curEq = START_BALANCE;
        const lev = WCFG.leverage;
        let margin = Math.max(WCFG.minMargin, Math.min(WCFG.maxMargin, Number((curEq * WCFG.compPct).toFixed(2))));
        const slDistFrac = Math.abs(sl - fillPrice) / fillPrice;
        const riskMargin = (curEq * WCFG.riskCapPct) / (lev * Math.max(0.005, slDistFrac));
        margin = Math.max(WCFG.minMargin, Math.min(margin, Number(riskMargin.toFixed(2))));
        if (curEq - usedMargin() < margin) continue;

        open.set(p.sym, {
          sym: p.sym, state: p.state, dir: p.dir, regime: p.regime, entry: fillPrice, lastPrice: fillPrice, sl,
          tp1: p.tp1, tp2: p.tp2, atr: p.atr || fillPrice * 0.015, atrPct: p.atrPct, slDistPct: slDistFrac * 100,
          change24hPct: p.change24hPct, retailPct: p.retailPct, fundingPct: p.fundingRate * 100, oiChangePct: p.oiChangePct,
          spotCvdSlope: p.spotCvdSlope, btc24hPct, btc7dPct,
          liqPrice: Number(getLiqPrice(p.dir, fillPrice, lev).toPrecision(6)),
          tp1Done: false, lockActive: false, lock2Active: false, mfeAtr: 0, maeAtr: 0, mfeDist: 0, fundingPnlPct: 0, mins: 0,
          margin, leverage: lev, notional: Number((margin * lev).toFixed(2))
        });
      }

      for (const [sym, tr] of [...open.entries()]) {
        const ctx = symCtx.get(sym); const idx1 = ctx?.p1Idx.get(ts); if (idx1 === undefined) continue;
        const b1 = ctx.perp1m[idx1]; const isShort = tr.dir === 'SHORT';
        tr.mins++; tr.lastPrice = b1[4];
        const favPrice = isShort ? b1[3] : b1[2];
        const advPrice = isShort ? b1[2] : b1[3];
        const favDist = isShort ? (tr.entry - favPrice) : (favPrice - tr.entry);
        const advDist = isShort ? (advPrice - tr.entry) : (tr.entry - advPrice);
        const favAtr = favDist / Math.max(tr.atr, tr.entry * 0.005);
        const advAtr = advDist / Math.max(tr.atr, tr.entry * 0.005);
        if (favAtr > tr.mfeAtr) tr.mfeAtr = favAtr;
        if (advAtr > tr.maeAtr) tr.maeAtr = advAtr;
        if (favDist > tr.mfeDist) tr.mfeDist = favDist;
        const fRate = fundingByTime.get(sym)?.get(ts);
        if (fRate) tr.fundingPnlPct += (isShort ? fRate : -fRate) * 100 * (tr.tp1Done ? (1 - WCFG.tp1ScaleOutPct) : 1.0);

        const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
        const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
        const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
        let exitPrice = null, exitReason = null;

        if (slHit) {
          const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
          exitPrice = Number(applyAdverseFill(tr.dir, rawStop, FR.stopSlip, false).toPrecision(6));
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
          if (tr.mins >= MAX_HOLD_1M) { exitPrice = Number(applyAdverseFill(tr.dir, b1[4], FR.entrySlip, false).toPrecision(6)); exitReason = 'TIME_EXIT'; }
        }

        if (exitPrice !== null) {
          const gross = tr.tp1Done
            ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * WCFG.tp1ScaleOutPct + calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - WCFG.tp1ScaleOutPct)
            : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          const net = Number((gross + tr.fundingPnlPct - FR.feeRt).toFixed(3));
          const usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
          realizedUsd += usd;
          if (usd < 0) lossCooldown.set(sym, ts + WCFG.lossCdMs);
          closed.push({ ...tr, netPct: net, usd, exitReason });
          open.delete(sym);
        }
      }

      const snapTokens = [];
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        snapTokens.push({ change24hPct: r.change24hPct, fundingRate: r.fundingRate, atrPct: r.atrPct, oiChange24hPct: r.oiChange24hPct });
      }
      const mktRaw = classifyMarketRegime({ btc1hPct, btc4hPct, btc24hPct, btc7dPct, btcVsEma7dPct, tokens: snapTokens });
      const reg = regimeTracker.update(ts, mktRaw).regime;
      const breadthGreenPct = mktRaw.breadthGreenPct;

      const checkRegime = (state, dir, r) => {
        if (reg === 'PANIC_CAPITULATION') return false;
        const allowsLong = (reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC' || reg === 'NEUTRAL_CHOP');
        const allowsShort = (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') ||
          ((reg === 'BULL_ALTSEASON' || reg === 'BULL_BTC') && r.change24hPct >= 25 && r.oiChangePct < 0);
        if (dir === 'LONG') return state === 'CAPITULATION_FLIP' && r.ddFrom24hHighPct >= 35 && allowsLong;
        return dir === 'SHORT' && allowsShort && r.oiChangePct < 2 && r.atrPct >= 1.5 && (
          r.retailPct >= 70 || (r.posIn24hRange < 35 && r.oiChange24hPct < 15) || (r.fundingRate * 100 >= 0.05 && r.oiChangePct < 0)
        );
      };
      const pushSig = (sym, state, dir, sl, tp1, tp2, r) => {
        if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
        if (!checkRegime(state, dir, r)) return;
        if (pending.some((x) => x.sym === sym)) return;
        let adjSl = dir === 'LONG' ? Math.max(sl, r.b1[4] - r.atr * 1.8) : sl;
        pending.push({
          sym, state, dir, regime: reg, sl: Number(adjSl.toPrecision(6)), tp1, tp2, atr: r.atr,
          atrPct: r.atrPct, change24hPct: r.change24hPct, retailPct: r.retailPct,
          fundingRate: r.fundingRate, oiChangePct: r.oiChangePct, spotCvdSlope: r.spotCvdSlope
        });
      };

      if (reg === 'BEAR_DISTRIBUTION' || reg === 'NEUTRAL_CHOP') {
        for (const sym of top18) {
          if ((sigCooldownFix.get(sym) || 0) > ts) continue;
          const r = getEval(sym); if (!r) continue;
          const price = r.b1[4], atr = r.atr;
          if (r.atrPct < 2.0 || r.vol24hM < 25) continue;
          if (
            btc1hPct < 1.0 && r.change24hPct >= 12 &&
            (r.rsi14 >= 64 || (r.vwap > 0 && price > r.vwap * 1.02)) &&
            (r.upperWickPct >= 35 || r.isLowerHigh15m) &&
            r.isRed1m && r.spotCvdSlope <= -18 && r.oiChangePct < 2.0 && r.oiChange24hPct < 15 && r.distToLowAtr >= 1.2
          ) {
            const sl = Number(Math.max(r.prevC.high + atr * 0.5, price + atr * 2.0).toPrecision(6));
            const tp1 = Number((r.vwap > 0 && r.vwap < price - atr * 1.0 ? r.vwap : price - atr * 1.8).toPrecision(6));
            const tp2 = Number((tp1 - atr * 2.2).toPrecision(6));
            if (sl > price && tp1 < price && tp2 < tp1 && tp2 > 0) {
              if (!pending.some((x) => x.sym === sym)) {
                pending.push({
                  sym, state: 'V2_EXHAUSTION_SHORT', dir: 'SHORT', regime: reg, sl, tp1, tp2, atr,
                  atrPct: r.atrPct, change24hPct: r.change24hPct, retailPct: r.retailPct,
                  fundingRate: r.fundingRate, oiChangePct: r.oiChangePct, spotCvdSlope: r.spotCvdSlope
                });
              }
              sigCooldownFix.set(sym, ts + 2 * HOUR_MS);
            }
          }
        }
      }
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const code = r.ev.state.code, z = r.ev.metrics?.zScore ?? 0;
        if (!wl.has(sym) && (code === 'SQUEEZE_TRAP' || code === 'NEAR_EXHAUSTION' || (r.change24hPct >= 20 && z >= 2.0))) {
          wl.set(sym, { armedTs: ts, peakTs: ts, peakPrice: r.b1[2] });
        }
      }
      for (const [sym, w] of [...wl.entries()]) {
        if (ts - w.armedTs > 12 * HOUR_MS) { wl.delete(sym); continue; }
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
          if (sl > price && tp1 < price && tp2 < price && r.distToLowAtr >= 1.0) { pushSig(sym, 'WATCHLIST_SHORT', 'SHORT', sl, tp1, tp2, r); wl.delete(sym); }
        }
      }
      for (const sym of top18) {
        const r = getEval(sym); if (!r) continue;
        const { ev, distToLowAtr } = r;
        const code = ev.state.code;
        if (!ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
        if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'CAPITULATION_FLIP') {
          if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
          if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;
          pushSig(sym, code, ev.tradePlan.direction, ev.tradePlan.stopLoss, ev.tradePlan.tp1, ev.tradePlan.tp2, r);
        }
      }
    }
  }

  const avg = (arr, fn) => arr.length ? arr.reduce((s, x) => s + fn(x), 0) / arr.length : 0;
  const wins = closed.filter((t) => t.usd > 0), losses = closed.filter((t) => t.usd <= 0);
  const gw = wins.reduce((s, t) => s + t.usd, 0), gl = Math.abs(losses.reduce((s, t) => s + t.usd, 0));
  const exits = {};
  for (const t of closed) exits[t.exitReason] = (exits[t.exitReason] || 0) + 1;

  console.log(`\n=== ${win.name} (FLAT $1,000 UNIT SIZE · REAL) ===`);
  console.log(`  Trades: ${closed.length} | WR: ${((wins.length / closed.length) * 100).toFixed(1)}% | PF: ${(gw / Math.max(1, gl)).toFixed(2)} | Flat Net: ${realizedUsd >= 0 ? '+' : ''}$${realizedUsd.toFixed(0)}`);
  console.log(`  Exits : ${Object.entries(exits).map(([k, v]) => `${k}:${v}(${((v / closed.length) * 100).toFixed(0)}%)`).join(' | ')}`);
  console.log(`  Physics: TP1 ${((closed.filter((t) => t.tp1Done).length / closed.length) * 100).toFixed(1)}% | AvgMFE ${avg(closed, (t) => t.mfeAtr).toFixed(2)} ATR | AvgMAE ${avg(closed, (t) => t.maeAtr).toFixed(2)} ATR | AvgSL ${avg(closed, (t) => t.slDistPct).toFixed(2)}% | AvgATR ${avg(closed, (t) => t.atrPct).toFixed(2)}% | AvgHold ${avg(closed, (t) => t.mins).toFixed(0)}m`);
  console.log(`  W vs L : AvgWin +$${avg(wins, (t) => t.usd).toFixed(1)} vs AvgLoss -$${Math.abs(avg(losses, (t) => t.usd)).toFixed(1)}`);
  console.log(`  Losers MFE >= 1.0 ATR before HARD_SL: ${losses.filter((t) => t.exitReason === 'HARD_SL' && t.mfeAtr >= 1.0).length}/${losses.filter((t) => t.exitReason === 'HARD_SL').length}`);

  // Feature buckets on SHORTS in this window
  const shorts = closed.filter((t) => t.dir === 'SHORT');
  console.log(`  [SHORTS BY FEATURE BUCKET]`);
  const showBucket = (label, fn) => {
    const a = shorts.filter(fn);
    if (!a.length) return;
    const w = a.filter((t) => t.usd > 0), l = a.filter((t) => t.usd <= 0);
    const gW = w.reduce((s, t) => s + t.usd, 0), gL = Math.abs(l.reduce((s, t) => s + t.usd, 0));
    console.log(`    ${label.padEnd(28)}: ${String(a.length).padStart(3)}t | WR ${((w.length / a.length) * 100).toFixed(1).padStart(5)}% | PF ${(gL > 0 ? gW / gL : 99).toFixed(2).padStart(5)} | Net ${gW - gL >= 0 ? '+' : ''}$${(gW - gL).toFixed(0)}`);
  };
  showBucket('ATR% < 2.5%', (t) => t.atrPct < 2.5);
  showBucket('ATR% 2.5% - 4.5%', (t) => t.atrPct >= 2.5 && t.atrPct < 4.5);
  showBucket('ATR% >= 4.5%', (t) => t.atrPct >= 4.5);
  showBucket('SL Dist < 4%', (t) => t.slDistPct < 4);
  showBucket('SL Dist 4% - 8%', (t) => t.slDistPct >= 4 && t.slDistPct < 8);
  showBucket('SL Dist >= 8%', (t) => t.slDistPct >= 8);
  showBucket('Chg24h < 20%', (t) => t.change24hPct < 20);
  showBucket('Chg24h 20% - 40%', (t) => t.change24hPct >= 20 && t.change24hPct < 40);
  showBucket('Chg24h >= 40%', (t) => t.change24hPct >= 40);
  showBucket('Funding <= 0% (Neg)', (t) => t.fundingPct <= 0);
  showBucket('Funding > 0% (Pos)', (t) => t.fundingPct > 0);
  showBucket('BTC 7d > +2%', (t) => t.btc7dPct > 2);
  showBucket('BTC 7d -2% to +2%', (t) => t.btc7dPct >= -2 && t.btc7dPct <= 2);
  showBucket('BTC 7d < -2%', (t) => t.btc7dPct < -2);
}

async function main() {
  for (const w of WINDOWS) await runAutopsy(w);
}
main().catch((e) => { console.error(e); process.exit(1); });
