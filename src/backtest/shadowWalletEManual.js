import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../config.js';
import {
  loadWalletEStore,
  saveWalletEStore,
  processScanIntoWalletE,
  buildWalletEScorecard,
  fetchBtc1hChangePct
} from './shadowWalletE.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_STORE_PATH = path.join(ROOT_DIR, 'data', 'paper_trades_wallet_e_manual.json');

const DEFAULT_LEVERAGE = 5;
const TP1_SCALE_OUT_PCT = 0.65;
const FEE_AND_SLIPPAGE_PCT = 0.12;
const CATASTROPHE_SL_PCT = 0.165;
const LIQ_MMR = 0.005;
const LOSS_COOLDOWN_MS = 60 * 60 * 1000;

function calcLegPnlPct(direction, entryPrice, exitPrice) {
  return direction === 'SHORT'
    ? ((entryPrice - exitPrice) / entryPrice) * 100
    : ((exitPrice - entryPrice) / entryPrice) * 100;
}

function getLiqPrice(direction, entryPrice, lev) {
  const dist = Math.max(0.01, (1 / lev) - LIQ_MMR);
  return direction === 'SHORT' ? entryPrice * (1 + dist) : entryPrice * (1 - dist);
}

async function loadManualEStore(storePath = DEFAULT_STORE_PATH) {
  const store = await loadWalletEStore(storePath);
  if (typeof store.autoTradeEnabled !== 'boolean') {
    store.autoTradeEnabled = false; // Strictly OFF by default
  }
  return store;
}

export async function setWalletEManualAutoTrade(enabled, storePath = DEFAULT_STORE_PATH) {
  const store = await loadManualEStore(storePath);
  store.autoTradeEnabled = Boolean(enabled);
  await saveWalletEStore(store, storePath);
  return formatManualEScorecard(store);
}

function formatManualEScorecard(store) {
  const base = buildWalletEScorecard(store);
  const closed = store.closedTrades || [];
  const open = store.openTrades || [];
  let manualOpensCount = 0;
  let manualClosesCount = 0;
  let autoClosesCount = 0;
  for (const t of open) {
    if (t.openedManually) manualOpensCount++;
  }
  for (const t of closed) {
    if (t.openedManually) manualOpensCount++;
    if (t.exitReason === 'MANUAL_CLOSE' || t.closedManually) manualClosesCount++;
    else autoClosesCount++;
  }
  return {
    ...base,
    name: 'Wallet E · Manual / Semi-Auto (5x Q1)',
    executionMode: 'MANUAL',
    autoTradeEnabled: Boolean(store.autoTradeEnabled),
    manualOpensCount,
    manualClosesCount,
    autoClosesCount,
    rulesSummary: `Auto-Trade ${store.autoTradeEnabled ? 'ON' : 'OFF'} · 5x Q1 Core-5 · 10% Comp ($60–$250) · 16.5% SL Cap · 65% TP1 -> BE · Manual Open & Close Anytime`
  };
}

export async function openWalletEManualTrade(payload = {}, storePath = DEFAULT_STORE_PATH, { nowMs = Date.now() } = {}) {
  const symbol = String(payload.symbol || '').trim().toUpperCase();
  const direction = String(payload.direction || '').trim().toUpperCase();
  const entryPrice = Number(payload.entryPrice);
  const rawSl = Number(payload.stopLoss);
  const tp1 = Number(payload.tp1);
  const tp2 = Number(payload.tp2);

  if (!symbol) throw new Error('Missing token symbol.');
  if (direction !== 'LONG' && direction !== 'SHORT') {
    throw new Error(`Invalid direction "${direction}" — must be LONG or SHORT.`);
  }
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) throw new Error('Invalid entryPrice.');
  if (!Number.isFinite(rawSl) || rawSl <= 0) throw new Error('Invalid stopLoss.');
  if (!Number.isFinite(tp1) || tp1 <= 0) throw new Error('Invalid tp1.');
  if (!Number.isFinite(tp2) || tp2 <= 0) throw new Error('Invalid tp2.');

  if (direction === 'SHORT' && !(rawSl > entryPrice && tp1 < entryPrice && tp2 < entryPrice)) {
    throw new Error('SHORT trade requires stopLoss > entryPrice and tp1/tp2 < entryPrice.');
  }
  if (direction === 'LONG' && !(rawSl < entryPrice && tp1 > entryPrice && tp2 > entryPrice)) {
    throw new Error('LONG trade requires stopLoss < entryPrice and tp1/tp2 > entryPrice.');
  }

  const store = await loadManualEStore(storePath);
  if (store.openTrades.some((t) => t.symbol.toUpperCase() === symbol)) {
    throw new Error(`${symbol} already has an open trade in Wallet E (Manual).`);
  }

  const preview = buildWalletEScorecard(store);
  const marginUsd = preview.wallet.positionMarginUsd;
  const leverage = DEFAULT_LEVERAGE;
  const notionalUsd = Number((marginUsd * leverage).toFixed(2));
  if (preview.wallet.availableBalance < marginUsd) {
    throw new Error(
      `Insufficient available balance ($${preview.wallet.availableBalance.toFixed(2)}) for $${marginUsd} margin.`
    );
  }

  // Apply 16.5% catastrophe SL cap for 5x safety
  let finalSl = rawSl;
  if (direction === 'LONG') {
    const catLongSl = entryPrice * (1 - CATASTROPHE_SL_PCT);
    if (finalSl < catLongSl) finalSl = Number(catLongSl.toPrecision(6));
  } else {
    const catShortSl = entryPrice * (1 + CATASTROPHE_SL_PCT);
    if (finalSl > catShortSl) finalSl = Number(catShortSl.toPrecision(6));
  }

  const atr = Number(payload.atr) > 0 ? Number(payload.atr) : entryPrice * 0.015;
  const trade = {
    id: `EM-${symbol}-${nowMs}`,
    symbol,
    exchange: payload.exchange || 'BINANCE',
    state: payload.state || 'MANUAL',
    currentScannerState: payload.state || 'MANUAL',
    direction,
    convictionScore: Number.isFinite(Number(payload.convictionScore)) ? Number(payload.convictionScore) : null,
    openedManually: true,
    entryTime: new Date(nowMs).toISOString(),
    entryPrice,
    lastPrice: entryPrice,
    stopLoss: finalSl,
    initialStopLoss: finalSl,
    tp1,
    tp2,
    atr,
    marginUsd,
    leverage,
    notionalUsd,
    tp1ScaleOutPct: TP1_SCALE_OUT_PCT,
    liqPrice: Number(getLiqPrice(direction, entryPrice, leverage).toPrecision(6)),
    tp1Filled: false,
    trailed: false,
    lockActive: false,
    lock2Active: false,
    mfeAtr: 0,
    mfeDist: 0,
    invalidStreak: 0,
    exhaustStreak: 0,
    snapshotMetrics: payload.snapshotMetrics || null
  };

  store.openTrades.push(trade);
  await saveWalletEStore(store, storePath);

  return {
    trade,
    scorecard: formatManualEScorecard(store)
  };
}

async function fetchLiveSymbolPrice(symbol) {
  try {
    const res = await fetch(`${CONFIG.endpoints.binanceFuturesBase}/ticker/price?symbol=${encodeURIComponent(symbol)}`);
    if (!res.ok) return null;
    const data = await res.json();
    const p = Number(data?.price);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

/**
 * Manually close ANY open trade in Wallet E (Manual) — works on both auto-opened and manually-opened trades.
 */
export async function closeWalletEManualTrade(
  { id, symbol, exitPrice } = {},
  storePath = DEFAULT_STORE_PATH,
  { nowMs = Date.now(), feeAndSlippagePct = FEE_AND_SLIPPAGE_PCT } = {}
) {
  const store = await loadManualEStore(storePath);
  const normSym = symbol ? String(symbol).trim().toUpperCase() : '';
  const idx = store.openTrades.findIndex(
    (t) => (id && t.id === id) || (normSym && t.symbol.toUpperCase() === normSym)
  );
  if (idx === -1) {
    throw new Error(`No open trade found in Wallet E (Manual) for ${symbol || id || 'request'}.`);
  }

  const trade = store.openTrades[idx];
  let resolvedExit = Number(exitPrice);
  if (!Number.isFinite(resolvedExit) || resolvedExit <= 0) {
    const live = await fetchLiveSymbolPrice(trade.symbol);
    resolvedExit = live || trade.lastPrice || trade.entryPrice;
  }

  const tMargin = trade.marginUsd || 100;
  const tLev = trade.leverage || DEFAULT_LEVERAGE;
  const tNotional = trade.notionalUsd || Number((tMargin * tLev).toFixed(2));
  const scalePct = trade.tp1ScaleOutPct ?? TP1_SCALE_OUT_PCT;

  const grossPnlPct = trade.tp1Filled
    ? calcLegPnlPct(trade.direction, trade.entryPrice, trade.tp1) * scalePct +
      calcLegPnlPct(trade.direction, trade.entryPrice, resolvedExit) * (1 - scalePct)
    : calcLegPnlPct(trade.direction, trade.entryPrice, resolvedExit);

  const netPnlPct = Number((grossPnlPct - feeAndSlippagePct).toFixed(3));
  const pnlUsd = Number(Math.max(-tMargin, (netPnlPct / 100) * tNotional).toFixed(2));

  if (pnlUsd < 0) {
    if (!store.lossCooldowns || typeof store.lossCooldowns !== 'object') store.lossCooldowns = {};
    store.lossCooldowns[trade.symbol] = nowMs + LOSS_COOLDOWN_MS;
  }

  const closedTrade = {
    ...trade,
    marginUsd: tMargin,
    leverage: tLev,
    notionalUsd: tNotional,
    tp1ScaleOutPct: scalePct,
    exitTime: new Date(nowMs).toISOString(),
    exitPrice: resolvedExit,
    exitReason: 'MANUAL_CLOSE',
    closedManually: true,
    netPnlPct,
    pnlUsd
  };

  store.openTrades.splice(idx, 1);
  store.closedTrades.push(closedTrade);
  await saveWalletEStore(store, storePath);

  return {
    trade: closedTrade,
    scorecard: formatManualEScorecard(store)
  };
}

export async function recordShadowWalletEManualScan(source, tokens, { snapMetaBySymbol = null, storePath = DEFAULT_STORE_PATH } = {}) {
  if (source === 'sim' || !Array.isArray(tokens) || !tokens.length) {
    return { skipped: true };
  }
  const [store, btc1hPct] = await Promise.all([loadManualEStore(storePath), fetchBtc1hChangePct()]);
  if (!store.autoTradeEnabled && !store.openTrades.length) {
    return { skipped: false, opened: 0, closed: 0, priceUpdated: 0 };
  }
  const prevOpenIds = new Set((store.openTrades || []).map((t) => t.id));
  const delta = processScanIntoWalletE(store, tokens, {
    isPriceOnlySync: false,
    allowAutoOpen: Boolean(store.autoTradeEnabled),
    snapMetaBySymbol,
    btc1hPct
  });
  for (const tr of store.openTrades || []) {
    if (!prevOpenIds.has(tr.id)) {
      if (tr.id.startsWith('E-')) tr.id = `EA-${tr.id.slice(2)}`;
      tr.openedManually = false;
    }
  }
  await saveWalletEStore(store, storePath);
  return { skipped: false, ...delta };
}

async function syncWalletEManualOpenPrices(store, storePath) {
  if (!store.openTrades?.length) return;
  try {
    const res = await fetch(`${CONFIG.endpoints.binanceFuturesBase}/ticker/price`);
    if (!res.ok) return;
    const all = await res.json();
    if (!Array.isArray(all)) return;

    const priceMap = new Map(all.map((x) => [x.symbol, Number(x.price)]));
    const pseudoTokens = store.openTrades
      .filter((t) => priceMap.get(t.symbol) > 0)
      .map((t) => ({ symbol: t.symbol, price: priceMap.get(t.symbol) }));

    if (!pseudoTokens.length) return;
    const delta = processScanIntoWalletE(store, pseudoTokens, { isPriceOnlySync: true, allowAutoOpen: false });
    if (delta.closed > 0 || delta.priceUpdated > 0 || delta.profitLocks > 0 || delta.step2Locks > 0) {
      await saveWalletEStore(store, storePath);
    }
  } catch {}
}

export async function getWalletEManualScorecard(storePath = DEFAULT_STORE_PATH) {
  const store = await loadManualEStore(storePath);
  await syncWalletEManualOpenPrices(store, storePath);
  return formatManualEScorecard(store);
}
