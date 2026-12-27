import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../config.js';
import { compute1mTakerCvdFromKlines } from './shadowWalletC1m.js';
import {
  loadWalletDStore,
  saveWalletDStore,
  processScanIntoWalletD,
  buildWalletDScorecard,
  fetchBtc1hChangePct
} from './shadowWalletD.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_STORE_PATH = path.join(ROOT_DIR, 'data', 'paper_trades_wallet_d1m.json');

const TP1_SCALE_OUT_PCT = 0.5;
const FEE_AND_SLIPPAGE_PCT = 0.12;
const MAX_HOLD_MS = 8 * 60 * 60 * 1000;
const PROFIT_LOCK_TRIGGER_ATR = 2.2;
const PROFIT_LOCK_LEVEL_ATR = 1.0;
const STEP2_LOCK_TRIGGER_TP2_RATIO = 0.75;
const STEP2_LOCK_LEVEL_TP2_RATIO = 0.50;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;

function calcLegPnlPct(direction, entryPrice, exitPrice) {
  return direction === 'SHORT'
    ? ((entryPrice - exitPrice) / entryPrice) * 100
    : ((exitPrice - entryPrice) / entryPrice) * 100;
}

async function fetchClosed1mKlines(urlBase, symbol, limit = 17) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${urlBase}/klines?symbol=${symbol}&interval=1m&limit=${limit}`, {
      signal: controller.signal
    });
    if (!res.ok) return null;
    const raw = await res.json();
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const now = Date.now();
    const closed = [];
    for (let i = 0; i < raw.length - 1; i++) {
      const k = raw[i];
      const closeTime = Number(k[6] || 0);
      if (closeTime > now) continue;
      closed.push([
        Number(k[0]),
        Number(k[1]),
        Number(k[2]),
        Number(k[3]),
        Number(k[4]),
        Number(k[5] || 0),
        Number(k[9] || 0)
      ]);
    }
    return closed.length ? closed : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchClosed1mBatch(symbols, concurrency = 6) {
  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const sBase = CONFIG.endpoints.binanceSpotBase;
  const out = new Map();
  for (let i = 0; i < symbols.length; i += concurrency) {
    const chunk = symbols.slice(i, i + concurrency);
    const settled = await Promise.all(
      chunk.map(async (sym) => {
        const perp = await fetchClosed1mKlines(fBase, sym, 17);
        if (!perp) return [sym, null];
        const spot = await fetchClosed1mKlines(sBase, sym, 17);
        const perpCvd = compute1mTakerCvdFromKlines(perp);
        const spotCvd = spot ? compute1mTakerCvdFromKlines(spot) : Number((perpCvd * 0.72).toFixed(1));
        return [sym, { perp, spotCvd, perpCvd, lastClosed: perp.at(-1) }];
      })
    );
    for (const [sym, data] of settled) {
      if (data) out.set(sym, data);
    }
  }
  return out;
}

export function gradeWalletDOpenTradesOnClosed1m(store, klineMap, {
  nowMs = Date.now(),
  feeAndSlippagePct = FEE_AND_SLIPPAGE_PCT,
  maxHoldMs = MAX_HOLD_MS
} = {}) {
  if (!store.lossCooldowns || typeof store.lossCooldowns !== 'object') store.lossCooldowns = {};
  let closed = 0;
  let updated = 0;
  let profitLocks = 0;
  let step2Locks = 0;
  const stillOpen = [];

  for (const trade of store.openTrades || []) {
    const kd = klineMap.get(trade.symbol);
    if (!kd?.perp?.length) {
      stillOpen.push(trade);
      continue;
    }

    const entryMs = new Date(trade.entryTime).getTime();
    const lastBarTs = trade.lastClosed1mTs || entryMs;
    const newBars = kd.perp.filter((b) => b[0] > lastBarTs);

    if (!newBars.length) {
      stillOpen.push(trade);
      continue;
    }

    const isShort = trade.direction === 'SHORT';
    const tradeAtr = trade.atr || trade.entryPrice * 0.015;
    let exitPrice = null;
    let exitReason = null;
    let exitTimeMs = nowMs;

    for (const b of newBars) {
      const [barTs, , high, low, close] = b;
      trade.lastClosed1mTs = barTs;
      trade.lastPrice = close;
      trade.lastUpdatedAt = new Date(barTs + 60_000).toISOString();
      updated++;

      const favPrice = isShort ? low : high;
      const favDist = isShort ? (trade.entryPrice - favPrice) : (favPrice - trade.entryPrice);
      const favAtr = favDist / tradeAtr;
      if (favAtr > (trade.mfeAtr || 0)) trade.mfeAtr = Number(favAtr.toFixed(2));
      if (favDist > (trade.mfeDist || 0)) trade.mfeDist = favDist;

      const slHit = isShort ? high >= trade.stopLoss : low <= trade.stopLoss;
      const tp1Hit = !trade.tp1Filled && (isShort ? low <= trade.tp1 : high >= trade.tp1);
      const tp2Hit = isShort ? low <= trade.tp2 : high >= trade.tp2;
      const ageMs = (barTs + 60_000) - entryMs;

      if (slHit) {
        exitPrice = trade.stopLoss;
        exitReason = trade.lock2Active
          ? 'PROFIT_LOCK_2'
          : trade.lockActive
            ? 'PROFIT_LOCK'
            : trade.tp1Filled
              ? 'BE_STOP'
              : trade.trailed
                ? 'TRAIL_STOP'
                : 'HARD_SL';
        exitTimeMs = barTs + 60_000;
        break;
      } else if (tp2Hit) {
        exitPrice = trade.tp2;
        exitReason = 'TP2_HIT';
        exitTimeMs = barTs + 60_000;
        break;
      } else {
        if (tp1Hit) {
          trade.tp1Filled = true;
          trade.tp1FilledAt = new Date(barTs + 60_000).toISOString();
          trade.stopLoss = trade.entryPrice;
        }
        if (trade.tp1Filled && !trade.lockActive && tradeAtr > 0 && (trade.mfeAtr || 0) >= PROFIT_LOCK_TRIGGER_ATR) {
          const lockLevel = Number((isShort
            ? trade.entryPrice - tradeAtr * PROFIT_LOCK_LEVEL_ATR
            : trade.entryPrice + tradeAtr * PROFIT_LOCK_LEVEL_ATR
          ).toPrecision(6));
          const validLock = isShort ? lockLevel < trade.stopLoss : lockLevel > trade.stopLoss;
          if (validLock) {
            trade.stopLoss = lockLevel;
            trade.lockActive = true;
            trade.lockActivatedAt = new Date(barTs + 60_000).toISOString();
            profitLocks++;
          }
        }
        if (trade.tp1Filled && !trade.lock2Active) {
          const tp2Dist = Math.abs(trade.tp2 - trade.entryPrice);
          if (tp2Dist > 0 && (trade.mfeDist || 0) >= tp2Dist * STEP2_LOCK_TRIGGER_TP2_RATIO) {
            const lock2Level = Number((isShort
              ? trade.entryPrice - tp2Dist * STEP2_LOCK_LEVEL_TP2_RATIO
              : trade.entryPrice + tp2Dist * STEP2_LOCK_LEVEL_TP2_RATIO
            ).toPrecision(6));
            const validLock2 = isShort ? lock2Level < trade.stopLoss : lock2Level > trade.stopLoss;
            if (validLock2) {
              trade.stopLoss = lock2Level;
              trade.lock2Active = true;
              trade.lock2ActivatedAt = new Date(barTs + 60_000).toISOString();
              step2Locks++;
            }
          }
        }
        if (ageMs >= maxHoldMs) {
          exitPrice = close;
          exitReason = 'TIME_EXIT';
          exitTimeMs = barTs + 60_000;
          break;
        }
      }
    }

    if (exitPrice !== null) {
      const grossPnlPct = trade.tp1Filled
        ? calcLegPnlPct(trade.direction, trade.entryPrice, trade.tp1) * TP1_SCALE_OUT_PCT +
          calcLegPnlPct(trade.direction, trade.entryPrice, exitPrice) * (1 - TP1_SCALE_OUT_PCT)
        : calcLegPnlPct(trade.direction, trade.entryPrice, exitPrice);

      const netPnlPct = Number((grossPnlPct - feeAndSlippagePct).toFixed(3));
      const tMargin = trade.marginUsd || 100;
      const tLev = trade.leverage || 3;
      const tNotional = trade.notionalUsd || Number((tMargin * tLev).toFixed(2));
      const pnlUsd = Number(((netPnlPct / 100) * tNotional).toFixed(2));

      if (pnlUsd < 0) {
        store.lossCooldowns[trade.symbol] = exitTimeMs + LOSS_COOLDOWN_MS;
      }

      store.closedTrades.push({
        ...trade,
        marginUsd: tMargin,
        leverage: tLev,
        notionalUsd: tNotional,
        exitTime: new Date(exitTimeMs).toISOString(),
        exitPrice,
        exitReason,
        netPnlPct,
        pnlUsd
      });
      closed++;
    } else {
      stillOpen.push(trade);
    }
  }

  store.openTrades = stillOpen;
  store.profitLocksCount = (store.profitLocksCount || 0) + profitLocks;
  store.step2LocksCount = (store.step2LocksCount || 0) + step2Locks;
  return { closed, updated, profitLocks, step2Locks };
}

export async function recordShadowWalletD1mScan(source, tokens, {
  snapMetaBySymbol = null,
  storePath = DEFAULT_STORE_PATH
} = {}) {
  if (source === 'sim' || !Array.isArray(tokens) || !tokens.length) {
    return { skipped: true };
  }

  const [store, btc1hPct] = await Promise.all([loadWalletDStore(storePath), fetchBtc1hChangePct()]);
  const symbolSet = new Set([
    ...tokens.map((t) => t.symbol).filter(Boolean),
    ...(store.openTrades || []).map((t) => t.symbol).filter(Boolean)
  ]);

  const klineMap = await fetchClosed1mBatch([...symbolSet], 6);
  const gradeDelta = gradeWalletDOpenTradesOnClosed1m(store, klineMap);

  const closed1mTokens = tokens.map((t) => {
    const kd = klineMap.get(t.symbol);
    if (!kd?.lastClosed) return t;
    return {
      ...t,
      price: kd.lastClosed[4],
      metrics: {
        ...(t.metrics || {}),
        spotCvdSlope: kd.spotCvd,
        perpCvdSlope: kd.perpCvd
      }
    };
  });

  const prevOpenIds = new Set((store.openTrades || []).map((t) => t.id));
  const scanDelta = processScanIntoWalletD(store, closed1mTokens, {
    isPriceOnlySync: false,
    snapMetaBySymbol,
    btc1hPct
  });

  for (const tr of store.openTrades || []) {
    if (!prevOpenIds.has(tr.id)) {
      if (tr.id.startsWith('D-')) tr.id = `D1M-${tr.id.slice(2)}`;
      const kd = klineMap.get(tr.symbol);
      tr.lastClosed1mTs = kd?.lastClosed ? kd.lastClosed[0] : Date.now();
    }
  }

  await saveWalletDStore(store, storePath);
  return { skipped: false, ...scanDelta, closed1mGraded: gradeDelta.closed };
}

export async function getWalletD1mScorecard(storePath = DEFAULT_STORE_PATH) {
  const store = await loadWalletDStore(storePath);

  let livePriceMap = null;
  if (store.openTrades?.length) {
    try {
      const res = await fetch(`${CONFIG.endpoints.binanceFuturesBase}/ticker/price`);
      if (res.ok) {
        const all = await res.json();
        if (Array.isArray(all)) {
          livePriceMap = new Map(all.map((x) => [x.symbol, Number(x.price)]));
        }
      }
    } catch {}
  }

  const displayStore = livePriceMap
    ? {
        ...store,
        openTrades: store.openTrades.map((t) => ({
          ...t,
          lastPrice: livePriceMap.get(t.symbol) || t.lastPrice || t.entryPrice
        }))
      }
    : store;

  const card = buildWalletDScorecard(displayStore);
  return {
    ...card,
    name: 'Wallet D-1m (v2 Champion · Closed 1m Candle)',
    executionMode: 'CLOSED_1M_CANDLE',
    rulesSummary: 'Strict Closed 1m OHLC Exits · 1m Taker-Vol CVD · Uncapped + 20% Cap · Pre-TP1 THESIS_DEAD (All 7) · Step-1 & Step-2 Profit Lock · BTC 1h Veto · 60m Loss Cooldown'
  };
}
