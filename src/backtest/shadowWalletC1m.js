import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../config.js';
import {
  loadWalletCStore,
  saveWalletCStore,
  processScanIntoWalletC,
  buildWalletCScorecard
} from './shadowWalletC.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_STORE_PATH = path.join(ROOT_DIR, 'data', 'paper_trades_wallet_c1m.json');

const TP1_SCALE_OUT_PCT = 0.5;
const FEE_AND_SLIPPAGE_PCT = 0.12;
const MAX_HOLD_MS = 8 * 60 * 60 * 1000;
const PROFIT_LOCK_TRIGGER_ATR = 2.2;
const PROFIT_LOCK_LEVEL_ATR = 1.0;

function calcLegPnlPct(direction, entryPrice, exitPrice) {
  return direction === 'SHORT'
    ? ((entryPrice - exitPrice) / entryPrice) * 100
    : ((exitPrice - entryPrice) / entryPrice) * 100;
}

/**
 * Exact 1m taker-buy volume CVD formula used in the 7d/30d 1m backtests:
 * bars: [[openTime, open, high, low, close, volume, takerBuyVol], ...]
 */
export function compute1mTakerCvdFromKlines(bars) {
  if (!Array.isArray(bars) || !bars.length) return 0;
  const endIdx = bars.length - 1;
  const windowPct = (lookback) => {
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
  };
  const b1 = windowPct(1);
  const b15 = windowPct(15);
  return Number(Math.max(-100, Math.min(100, (b1 * 0.7 + b15 * 0.3) * 3.5)).toFixed(1));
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
    // Strictly closed 1m candles only (closeTime < now; always drop the still-forming last bar)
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

/**
 * Grade open Wallet C-1m trades strictly on newly closed 1-minute OHLC bars
 * (SL-first conservative ordering, exact Profit Lock ratchet on closed-bar MFE,
 * zero intra-minute millisecond tick stop-outs).
 */
export function gradeOpenTradesOnClosed1m(store, klineMap, {
  nowMs = Date.now(),
  feeAndSlippagePct = FEE_AND_SLIPPAGE_PCT,
  maxHoldMs = MAX_HOLD_MS
} = {}) {
  let closed = 0;
  let updated = 0;
  let profitLocks = 0;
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

      // Track MFE in ATR using closed 1m candle extreme
      const favPrice = isShort ? low : high;
      const favAtr = isShort
        ? (trade.entryPrice - favPrice) / tradeAtr
        : (favPrice - trade.entryPrice) / tradeAtr;
      if (favAtr > (trade.mfeAtr || 0)) {
        trade.mfeAtr = Number(favAtr.toFixed(2));
      }

      const slHit = isShort ? high >= trade.stopLoss : low <= trade.stopLoss;
      const tp1Hit = !trade.tp1Filled && (isShort ? low <= trade.tp1 : high >= trade.tp1);
      const tp2Hit = isShort ? low <= trade.tp2 : high >= trade.tp2;
      const ageMs = (barTs + 60_000) - entryMs;

      if (slHit) {
        exitPrice = trade.stopLoss;
        exitReason = trade.lockActive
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
  return { closed, updated, profitLocks };
}

/**
 * Wallet C-1m (Strict Closed 1m-Candle Champion):
 * Mirrors the exact 7d/30d 1m backtest execution live every 60s:
 * - Grades open SL/TP/ProfitLock strictly on closed 1m Binance Futures OHLC bars (zero millisecond tick wicks)
 * - Uses exact 1m taker-buy volume CVD + closed 1m close price for entries, Watchlist, and Funding engines
 * - Completely isolated in data/paper_trades_wallet_c1m.json
 */
export async function recordShadowWalletC1mScan(source, tokens, {
  snapMetaBySymbol = null,
  storePath = DEFAULT_STORE_PATH
} = {}) {
  if (source === 'sim' || !Array.isArray(tokens) || !tokens.length) {
    return { skipped: true };
  }

  const store = await loadWalletCStore(storePath);
  const symbolSet = new Set([
    ...tokens.map((t) => t.symbol).filter(Boolean),
    ...(store.openTrades || []).map((t) => t.symbol).filter(Boolean)
  ]);

  const klineMap = await fetchClosed1mBatch([...symbolSet], 6);

  // Step 1: Strictly grade open trades on newly closed 1m OHLC candles first
  const gradeDelta = gradeOpenTradesOnClosed1m(store, klineMap);

  // Step 2: Build 1m-candle-aligned token snapshots (closed 1m close + 1m taker-volume CVD)
  const closed1mTokens = tokens.map((t) => {
    const kd = klineMap.get(t.symbol);
    if (!kd?.lastClosed) return t;
    const closedPrice = kd.lastClosed[4];
    return {
      ...t,
      price: closedPrice,
      metrics: {
        ...(t.metrics || {}),
        spotCvdSlope: kd.spotCvd,
        perpCvdSlope: kd.perpCvd
      }
    };
  });

  // Step 3: Run Wallet C Champion logic (entries, Watchlist Sniper, Funding engines, selective thesis exits)
  const prevOpenIds = new Set((store.openTrades || []).map((t) => t.id));
  const scanDelta = processScanIntoWalletC(store, closed1mTokens, {
    isPriceOnlySync: false,
    snapMetaBySymbol
  });

  // Tag newly opened trades with the closed 1m bar timestamp & C1M ID prefix
  for (const tr of store.openTrades || []) {
    if (!prevOpenIds.has(tr.id)) {
      if (tr.id.startsWith('C-')) tr.id = `C1M-${tr.id.slice(2)}`;
      const kd = klineMap.get(tr.symbol);
      tr.lastClosed1mTs = kd?.lastClosed ? kd.lastClosed[0] : Date.now();
    }
  }

  await saveWalletCStore(store, storePath);
  return { skipped: false, ...scanDelta, closed1mGraded: gradeDelta.closed };
}

export async function getWalletC1mScorecard(storePath = DEFAULT_STORE_PATH) {
  const store = await loadWalletCStore(storePath);

  // Read-only live mark-to-market display (NEVER triggers SL/TP on live ticks!)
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

  // Clone openTrades with live display price without mutating or saving store
  const displayStore = livePriceMap
    ? {
        ...store,
        openTrades: store.openTrades.map((t) => ({
          ...t,
          lastPrice: livePriceMap.get(t.symbol) || t.lastPrice || t.entryPrice
        }))
      }
    : store;

  const card = buildWalletCScorecard(displayStore);
  return {
    ...card,
    name: 'Wallet C-1m (Closed 1m Candle · Champion)',
    executionMode: 'CLOSED_1M_CANDLE',
    rulesSummary: 'Strict Closed 1m OHLC Exits · 1m Taker-Vol CVD · 10% Comp ($60–$250 × 3x) · Short SL ≤ 8% · Profit Lock (+1×ATR) · Watchlist + 8h Funding'
  };
}
