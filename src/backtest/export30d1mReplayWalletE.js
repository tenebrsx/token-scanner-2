import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateToken } from '../engine/stateMachine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const OUT_PATH = path.join(ROOT_DIR, 'public', 'replay_30d1m_wallet_e_q1.json');

// Wallet E (Q1 Champion): 5x Core-5 + 65% TP1 + 16.5% SL cap + Step-1/2 PL + BTC 1h Veto + 60m Loss Cooldown
const ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP']);
const MAX_HOLD_1M = 480;
const TP1_SCALE_OUT_PCT = 0.65;
const START_BALANCE = 1000;
const LEVERAGE = 5;
const CAT_SL_PCT = 0.165;
const LIQ_MMR = 0.005;
const COMP_PCT = 0.10;
const MIN_MARGIN = 60;
const MAX_MARGIN = 250;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;

// Cold-honest REAL execution friction (t+1 open fill + adverse entry/stop slip)
const FEE_RT_PCT = 0.10;
const ENTRY_SLIP_PCT = 0.05;
const STOP_SLIP_PCT = 0.20;

const META_PATH = '/tmp/token_scanner_30d_meta.json';
const ROSTER_PATH = '/tmp/token_scanner_30d_roster.json';
const KLINES_15M_DIR = '/tmp/token_scanner_30d_klines';
const ENRICH_DIR = '/tmp/token_scanner_30d_enriched';
const COIN_1M_DIR = '/tmp/token_scanner_30d_1m_coins';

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

function applyAdverseFill(dir, price, slipPct, isEntry) {
  const mult = slipPct / 100;
  const moveUp = (dir === 'LONG' && isEntry) || (dir === 'SHORT' && !isEntry);
  return moveUp ? price * (1 + mult) : price * (1 - mult);
}

function getLiqPrice(dir, entry, lev) {
  const dist = Math.max(0.01, (1 / lev) - LIQ_MMR);
  return dir === 'SHORT' ? entry * (1 + dist) : entry * (1 - dist);
}

async function main() {
  const meta = JSON.parse(await fs.readFile(META_PATH, 'utf8'));
  const roster = JSON.parse(await fs.readFile(ROSTER_PATH, 'utf8'));
  const rotatingSymbols = roster.rotatingSymbols;
  const startTs = meta.timeline[0];
  const endTs = meta.timeline.at(-1) + 14 * 60_000;
  const timeline1m = [];
  for (let t = startTs; t <= endTs; t += 60_000) timeline1m.push(t);

  // Build BTC 1h change map strictly from completed 15m buckets
  const btc1hByPrev15 = new Map();
  for (const t of meta.timeline) {
    const cur = meta.btcChangeByTime[t];
    const prev = meta.btcChangeByTime[t - 3_600_000];
    if (Number.isFinite(cur) && Number.isFinite(prev)) {
      btc1hByPrev15.set(t, Number((cur - prev).toFixed(2)));
    }
  }

  const symCtx = new Map();
  const fundingByTime = new Map();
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

    const volPref15 = new Float64Array(bars15.length + 1);
    const candles15Obj = new Array(bars15.length);
    for (let i = 0; i < bars15.length; i++) {
      const b = bars15[i];
      p15Idx.set(b[0], i);
      volPref15[i + 1] = volPref15[i] + b[6];
      candles15Obj[i] = { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] };
    }
    symCtx.set(sym, { enr, candles15Obj, perp1m: raw1m.perp1m, spot1m: raw1m.spot1m || [], p1Idx, s1Idx, p15Idx, volPref15 });

    const fMap = new Map();
    for (const f of enr.fundingArr || []) {
      fMap.set(Math.floor(f.time / 60_000) * 60_000, f.rate);
    }
    fundingByTime.set(sym, fMap);
  }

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
      symbol: sym, exchange: 'BINANCE', price, change24hPct, quoteVolume24h,
      candles: candles15, fundingRate, fundingVelocity, nextFundingTimeMs,
      oiUsd, oiChangePct, oiDivergenceBearish,
      perpSpotBasisPct: indexPx > 0 ? ((markPx - indexPx) / indexPx) * 100 : 0,
      topTraderLongShortRatio, retailLongRatioPct, spotCvdSlope, perpCvdSlope,
      orderBook: { bids: [], asks: [] }, spoofFlipDetected: false,
      liqFlushDetected: change24hPct <= -14 && oiChangePct <= -8,
      hasOnChainData: false, cexNetInflowScore: 0, mmWalletDepositAlert: false,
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

  const open = new Map();
  const pending = []; // t+1 open fill queue
  const allTrades = [];
  let tradeSeq = 1;
  let realizedUsd = 0;
  let peakEquity = START_BALANCE;
  let maxDd = 0;
  let liqCount = 0;
  const events = [];
  const frames = [];

  const fundArmed = new Map();
  const fundCooldown = new Map();
  const posPreCooldown = new Map();
  const lossCooldown = new Map();

  for (let i = 0; i < timeline1m.length; i++) {
    const ts = timeline1m[i];
    const prev15 = Math.floor(ts / 900_000) * 900_000 - 900_000;
    const top18 = roster.rosterByTime[prev15] || [];
    const btc1hPct = btc1hByPrev15.get(prev15) ?? 0;

    let hadEvent = false;

    const usedMargin = () => {
      let m = 0;
      for (const t of open.values()) m += t.margin;
      return m;
    };

    // 1. Fill queued t+1 entries at current minute's open + adverse entry slippage
    while (pending.length) {
      const p = pending.shift();
      if (open.has(p.sym)) continue;
      if ((lossCooldown.get(p.sym) || 0) > ts) continue;
      const ctx = symCtx.get(p.sym);
      const idx1 = ctx?.p1Idx.get(ts);
      if (idx1 === undefined) continue;
      const b1 = ctx.perp1m[idx1];
      const rawOpen = b1[1];
      const fillPrice = Number(applyAdverseFill(p.dir, rawOpen, ENTRY_SLIP_PCT, true).toPrecision(6));
      const isShort = p.dir === 'SHORT';
      if (isShort && !(p.sl > fillPrice && p.tp1 < fillPrice && p.tp2 < fillPrice)) continue;
      if (!isShort && !(p.sl < fillPrice && p.tp1 > fillPrice && p.tp2 > fillPrice)) continue;

      const curEq = START_BALANCE + realizedUsd;
      const margin = Math.max(MIN_MARGIN, Math.min(MAX_MARGIN, Number((curEq * COMP_PCT).toFixed(2))));
      if (curEq - usedMargin() < margin) continue;

      const tr = {
        id: tradeSeq++,
        sym: p.sym, state: p.state, dir: p.dir,
        openTs: ts, closeTs: null,
        entry: fillPrice, lastPrice: fillPrice,
        initSl: p.sl, sl: p.sl, tp1: p.tp1, tp2: p.tp2,
        atr: p.atr || fillPrice * 0.015,
        liqPrice: Number(getLiqPrice(p.dir, fillPrice, LEVERAGE).toPrecision(6)),
        tp1Done: false, tp1Ts: null,
        lockActive: false, lockTs: null, lockSl: null,
        lock2Active: false, lock2Ts: null, lock2Sl: null,
        mfeAtr: 0, mfeDist: 0, invalidStreak: 0, fundingPnlPct: 0, mins: 0,
        margin, leverage: LEVERAGE, tp1ScaleOutPct: TP1_SCALE_OUT_PCT,
        notional: Number((margin * LEVERAGE).toFixed(2)),
        exitPrice: null, exitReason: null, netPct: null, usd: null,
        path: [[ts, fillPrice]]
      };
      open.set(p.sym, tr);
      allTrades.push(tr);
      events.push({ ts, type: 'OPEN', id: tr.id, sym: p.sym, state: p.state, dir: p.dir, price: fillPrice, margin, leverage: LEVERAGE });
      hadEvent = true;
    }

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

    // 2. Grade open trades on current 1m bar (worst-case order: LIQ -> SL -> TP2 -> TP1)
    for (const [sym, tr] of [...open.entries()]) {
      const ctx = symCtx.get(sym);
      const idx1 = ctx?.p1Idx.get(ts);
      if (idx1 === undefined) continue;
      const b1 = ctx.perp1m[idx1];
      const isShort = tr.dir === 'SHORT';
      tr.mins++;
      tr.lastPrice = b1[4];

      if (tr.mins % 10 === 0) tr.path.push([ts, b1[4]]);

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

      const liqHit = !tr.tp1Done && (isShort ? b1[2] >= tr.liqPrice : b1[3] <= tr.liqPrice);
      const slHit = isShort ? b1[2] >= tr.sl : b1[3] <= tr.sl;
      const tp1Hit = !tr.tp1Done && (isShort ? b1[3] <= tr.tp1 : b1[2] >= tr.tp1);
      const tp2Hit = isShort ? b1[3] <= tr.tp2 : b1[2] >= tr.tp2;
      let exitPrice = null;
      let exitReason = null;

      if (liqHit) {
        exitPrice = tr.liqPrice;
        exitReason = 'LIQUIDATED';
        liqCount++;
      } else if (slHit) {
        const rawStop = isShort ? Math.max(tr.sl, b1[1]) : Math.min(tr.sl, b1[1]);
        exitPrice = Number(applyAdverseFill(tr.dir, rawStop, STOP_SLIP_PCT, false).toPrecision(6));
        if (!tr.tp1Done && (isShort ? exitPrice >= tr.liqPrice : exitPrice <= tr.liqPrice)) {
          exitPrice = tr.liqPrice;
          exitReason = 'LIQUIDATED';
          liqCount++;
        } else {
          exitReason = tr.lock2Active ? 'PROFIT_LOCK_2' : (tr.lockActive ? 'PROFIT_LOCK' : (tr.tp1Done ? 'BE_STOP' : 'HARD_SL'));
        }
      } else if (tp2Hit) {
        exitPrice = tr.tp2;
        exitReason = 'TP2_HIT';
      } else {
        if (tp1Hit) {
          tr.tp1Done = true;
          tr.tp1Ts = ts;
          tr.sl = tr.entry;
          events.push({ ts, type: 'TP1', id: tr.id, sym, state: tr.state, dir: tr.dir, price: tr.tp1 });
          hadEvent = true;
        }

        if (tr.tp1Done && !tr.lockActive && tr.mfeAtr >= 2.2) {
          const lockSl = isShort ? (tr.entry - tr.atr * 1.0) : (tr.entry + tr.atr * 1.0);
          if ((isShort && lockSl < tr.sl) || (!isShort && lockSl > tr.sl)) {
            tr.sl = Number(lockSl.toPrecision(6));
            tr.lockActive = true;
            tr.lockTs = ts;
            tr.lockSl = tr.sl;
            events.push({ ts, type: 'LOCK', id: tr.id, sym, state: tr.state, dir: tr.dir, price: tr.sl });
            hadEvent = true;
          }
        }

        if (tr.tp1Done && !tr.lock2Active) {
          const tp2Dist = Math.abs(tr.tp2 - tr.entry);
          if (tp2Dist > 0 && tr.mfeDist >= tp2Dist * 0.75) {
            const lock2Sl = isShort ? (tr.entry - tp2Dist * 0.50) : (tr.entry + tp2Dist * 0.50);
            if ((isShort && lock2Sl < tr.sl) || (!isShort && lock2Sl > tr.sl)) {
              tr.sl = Number(lock2Sl.toPrecision(6));
              tr.lock2Active = true;
              tr.lock2Ts = ts;
              tr.lock2Sl = tr.sl;
              events.push({ ts, type: 'LOCK', id: tr.id, sym, state: tr.state, dir: tr.dir, price: tr.sl });
              hadEvent = true;
            }
          }
        }

        const evRes = getEval(sym);
        const liveState = evRes?.ev?.state?.code;
        if (liveState) {
          const spotCvd = evRes.ev.metrics?.spotCvdSlope ?? 0;
          const struct = evRes.ev.metrics?.structure || {};
          const curPnlPct = calcLegPnlPct(tr.dir, tr.entry, b1[4]);
          if (liveState === 'FORCE_EXIT' || (isShort && liveState === 'SQUEEZE_TRAP')) {
            exitPrice = Number(applyAdverseFill(tr.dir, b1[4], ENTRY_SLIP_PCT, false).toPrecision(6));
            exitReason = liveState === 'SQUEEZE_TRAP' ? 'SQUEEZE_EXIT' : 'FORCE_EXIT';
          } else if (!tr.tp1Done) {
            const opposing = isShort
              ? (liveState === 'CAPITULATION_FLIP' || liveState === 'STRONG_LONG' || (curPnlPct < -0.5 && struct.bosBullish && spotCvd >= 12))
              : (liveState === 'FLIP_SHORT' || liveState === 'STRONG_SHORT' || (curPnlPct < -0.5 && struct.chochBearish && spotCvd <= -12));
            if (opposing) {
              tr.invalidStreak = (tr.invalidStreak || 0) + 1;
              if (tr.invalidStreak >= 2) {
                exitPrice = Number(applyAdverseFill(tr.dir, b1[4], ENTRY_SLIP_PCT, false).toPrecision(6));
                exitReason = 'THESIS_DEAD';
              }
            } else tr.invalidStreak = 0;
          }
        }

        if (exitPrice === null && tr.mins >= MAX_HOLD_1M) {
          exitPrice = Number(applyAdverseFill(tr.dir, b1[4], ENTRY_SLIP_PCT, false).toPrecision(6));
          exitReason = 'TIME_EXIT';
        }
      }

      if (exitPrice !== null) {
        let net;
        let usd;
        if (exitReason === 'LIQUIDATED') {
          usd = Number((-tr.margin).toFixed(2));
          net = Number((-100 / LEVERAGE).toFixed(3));
        } else {
          const gross = tr.tp1Done
            ? calcLegPnlPct(tr.dir, tr.entry, tr.tp1) * TP1_SCALE_OUT_PCT +
              calcLegPnlPct(tr.dir, tr.entry, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
            : calcLegPnlPct(tr.dir, tr.entry, exitPrice);
          const fundingPct = tr.fundingPnlPct || 0;
          net = Number((gross + fundingPct - FEE_RT_PCT).toFixed(3));
          usd = Number(Math.max(-tr.margin, (net / 100) * tr.notional).toFixed(2));
        }
        realizedUsd = Number((realizedUsd + usd).toFixed(2));
        if (usd < 0) lossCooldown.set(sym, ts + LOSS_COOLDOWN_MS);

        tr.closeTs = ts;
        tr.exitPrice = exitPrice;
        tr.exitReason = exitReason;
        tr.netPct = net;
        tr.usd = usd;
        if (!tr.path.length || tr.path.at(-1)[0] !== ts) tr.path.push([ts, exitPrice]);

        events.push({ ts, type: 'CLOSE', id: tr.id, sym, state: tr.state, dir: tr.dir, price: exitPrice, reason: exitReason, usd, netPct: net });
        hadEvent = true;
        open.delete(sym);
      }
    }

    // 3. Signal generation (Core-5 only — drops WATCHLIST_SHORT & STRONG_LONG) -> queue for t+1 open
    const queueEntry = (sym, stateName, dir, sl, tp1, tp2, atr) => {
      if (open.has(sym)) return;
      if ((lossCooldown.get(sym) || 0) > ts) return;
      if ((dir === 'SHORT' && btc1hPct >= 1.0) || (dir === 'LONG' && btc1hPct <= -1.5)) return;
      if (pending.some((x) => x.sym === sym)) return;
      pending.push({ sym, state: stateName, dir, sl, tp1, tp2, atr });
    };

    for (const sym of top18) {
      const fRate = fundingByTime.get(sym)?.get(ts);
      if (fRate !== undefined && fRate <= -0.0005 && (fundCooldown.get(sym) || 0) <= ts) {
        const r = getEval(sym);
        if (r) fundArmed.set(sym, { settledTs: ts, payoutPrice: r.b1[4], payoutHigh: r.b1[2], rate: fRate });
      }
    }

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
          queueEntry(sym, 'FUNDING_UNWIND', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r.atr);
          fundArmed.delete(sym);
          fundCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
        }
      }
    }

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
            queueEntry(sym, 'POS_FUND_PRE', 'SHORT', sl, Number((price - r.atr * 1.5).toPrecision(6)), Number((price - r.atr * 3.2).toPrecision(6)), r.atr);
            posPreCooldown.set(sym, ts + 4 * 60 * 60 * 1000);
          }
        }
      }
    }

    for (const sym of top18) {
      if (open.has(sym)) continue;
      const evRes = getEval(sym);
      if (!evRes) continue;
      const { ev, b1, distToLowAtr, atr } = evRes;
      const code = ev.state.code;
      if (!ENTRY_STATES.has(code) || !ev.tradePlan?.stopLoss || !ev.tradePlan?.tp1 || !ev.tradePlan?.tp2) continue;
      if (code === 'STRONG_SHORT' && breadthGreenPct > 70) continue;
      if (code === 'FLIP_SHORT' && distToLowAtr < 1.0) continue;

      let sl = ev.tradePlan.stopLoss;
      const dir = ev.tradePlan.direction;
      if (dir === 'LONG') {
        sl = Math.max(sl, b1[4] - atr * 1.8);
        sl = Math.max(sl, b1[4] * (1 - CAT_SL_PCT));
      } else {
        sl = Math.min(sl, b1[4] * (1 + CAT_SL_PCT));
      }
      queueEntry(sym, code, dir, Number(sl.toPrecision(6)), ev.tradePlan.tp1, ev.tradePlan.tp2, atr);
    }

    let uUsd = 0;
    for (const t of open.values()) {
      const raw = t.tp1Done
        ? calcLegPnlPct(t.dir, t.entry, t.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(t.dir, t.entry, t.lastPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(t.dir, t.entry, t.lastPrice);
      uUsd += Math.max(-t.margin, ((raw + (t.fundingPnlPct || 0)) / 100) * t.notional);
    }
    const eq = Number((START_BALANCE + realizedUsd + uUsd).toFixed(2));
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? Number((((peakEquity - eq) / peakEquity) * 100).toFixed(2)) : 0;
    if (dd > maxDd) maxDd = dd;

    if (i % 15 === 0 || hadEvent || i === timeline1m.length - 1) {
      const closedSoFar = allTrades.filter((t) => t.closeTs !== null);
      const winsSoFar = closedSoFar.filter((t) => t.usd > 0).length;
      frames.push([
        ts,
        eq,
        Number(realizedUsd.toFixed(2)),
        Number(uUsd.toFixed(2)),
        dd,
        open.size,
        closedSoFar.length,
        winsSoFar,
        Math.round(breadthGreenPct)
      ]);
    }
  }

  for (const tr of open.values()) {
    if (!tr.path.length || tr.path.at(-1)[0] !== endTs) tr.path.push([endTs, tr.lastPrice]);
  }

  const compactTrades = allTrades.map((tr) => {
    const ctx = symCtx.get(tr.sym);
    const candles = [];
    if (ctx) {
      const cStart = tr.openTs - 15 * 60_000;
      const cEnd = (tr.closeTs || endTs) + 10 * 60_000;
      const rawSlice = [];
      for (const bar of ctx.perp1m) {
        if (bar[0] >= cStart && bar[0] <= cEnd) rawSlice.push(bar);
      }
      const bucket = rawSlice.length > 240 ? 5 : rawSlice.length > 100 ? 3 : rawSlice.length > 60 ? 2 : 1;
      for (let k = 0; k < rawSlice.length; k += bucket) {
        const g = rawSlice.slice(k, k + bucket);
        candles.push([
          g[0][0],
          g[0][1],
          Math.max(...g.map((x) => x[2])),
          Math.min(...g.map((x) => x[3])),
          g[g.length - 1][4]
        ]);
      }
    }
    return {
      id: tr.id, sym: tr.sym, state: tr.state, dir: tr.dir,
      openTs: tr.openTs, closeTs: tr.closeTs,
      entry: tr.entry, initSl: tr.initSl, sl: tr.sl, tp1: tr.tp1, tp2: tr.tp2,
      tp1Ts: tr.tp1Ts, lockTs: tr.lockTs, lockSl: tr.lockSl,
      lock2Ts: tr.lock2Ts, lock2Sl: tr.lock2Sl,
      exitPrice: tr.exitPrice, exitReason: tr.exitReason,
      netPct: tr.netPct, usd: tr.usd,
      margin: tr.margin, leverage: tr.leverage, tp1ScaleOutPct: tr.tp1ScaleOutPct,
      notional: tr.notional, lastPrice: tr.lastPrice,
      path: tr.path, candles
    };
  });

  const closedTrades = compactTrades.filter((t) => t.closeTs !== null);
  const wins = closedTrades.filter((t) => t.usd > 0);
  const losses = closedTrades.filter((t) => t.usd <= 0);
  const gw = wins.reduce((s, t) => s + t.usd, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.usd, 0));
  const finalFrame = frames.at(-1);

  const payload = {
    meta: {
      title: 'Wallet E (5x Q1) · 30-Day 1m Cold-Honest Replay',
      walletLabel: 'Wallet E (5x Q1)',
      leverage: LEVERAGE,
      tp1ScaleOutPct: TP1_SCALE_OUT_PCT,
      startTs,
      endTs,
      coinsMonitored: symCtx.size,
      totalTrades: compactTrades.length,
      closedCount: closedTrades.length,
      openAtEndCount: compactTrades.length - closedTrades.length,
      liqCount,
      winRatePct: Number(((wins.length / Math.max(1, closedTrades.length)) * 100).toFixed(1)),
      profitFactor: Number((gw / Math.max(0.01, gl)).toFixed(2)),
      endEquity: finalFrame[1],
      returnPct: Number((((finalFrame[1] - START_BALANCE) / START_BALANCE) * 100).toFixed(2)),
      maxDdPct: maxDd,
      frameCount: frames.length,
      eventCount: events.length
    },
    frames,
    events,
    trades: compactTrades
  };

  await fs.writeFile(OUT_PATH, JSON.stringify(payload), 'utf8');
  const stat = await fs.stat(OUT_PATH);
  console.log('REPLAY_30D_WALLET_E_OK', JSON.stringify({
    ...payload.meta,
    fileSizeMB: Number((stat.size / (1024 * 1024)).toFixed(2))
  }));
}

main().catch((err) => { console.error(err); process.exit(1); });
