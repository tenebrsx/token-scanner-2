import test from 'node:test';
import assert from 'node:assert/strict';
import { processScanIntoWalletB, buildWalletBScorecard } from '../src/backtest/shadowWalletB.js';

test('Wallet B enforces upgraded STRONG_LONG gate, Longs-only 1.8x ATR SL cap, vanilla short stops, and live SQUEEZE_TRAP exit', () => {
  const store = {
    startedAt: '2026-12-25T00:00:00.000Z',
    openTrades: [],
    closedTrades: [],
    pendingEntries: { STALEUSDT: { symbol: 'STALEUSDT', firstSeenMs: 1 } },
    watchlist: {},
    watchlistCooldowns: {},
    watchlistFiresCount: 0,
    bufferSkipsCount: 0,
    thesisExitsCount: 0
  };

  const t0 = 1_700_000_000_000;

  const shortSignal = {
    symbol: 'TESTUSDT',
    exchange: 'BINANCE',
    price: 1.0,
    convictionScore: 76,
    state: { code: 'FLIP_SHORT' },
    tradePlan: { direction: 'SHORT', stopLoss: 1.06, tp1: 0.97, tp2: 0.93 },
    metrics: { volRegime: { atr: 0.02 }, spotCvdSlope: -12, structure: {} }
  };
  const climaxLong = {
    symbol: 'CLIMAXUSDT',
    exchange: 'BINANCE',
    price: 1.0,
    convictionScore: 80,
    state: { code: 'STRONG_LONG' },
    tradePlan: { direction: 'LONG', stopLoss: 0.92, tp1: 1.04, tp2: 1.08 },
    metrics: { volRegime: { atr: 0.02 }, spotCvdSlope: 95, zScore: 1.5, oiChangePct: 18, fundingRatePct: 0.005, structure: {} }
  };
  const cleanLong = {
    symbol: 'CLEANUSDT',
    exchange: 'BINANCE',
    price: 1.0,
    convictionScore: 82,
    state: { code: 'STRONG_LONG' },
    tradePlan: { direction: 'LONG', stopLoss: 0.92, tp1: 1.04, tp2: 1.08 },
    metrics: { volRegime: { atr: 0.02 }, spotCvdSlope: 65, zScore: 1.4, oiChangePct: 14, fundingRatePct: 0.005, structure: {} }
  };

  let d = processScanIntoWalletB(store, [shortSignal, climaxLong, cleanLong], { nowMs: t0 });
  assert.equal(d.opened, 2);
  assert.equal(store.openTrades.length, 2);
  assert.equal(Object.keys(store.pendingEntries).length, 0);
  const shortTr = store.openTrades.find((t) => t.symbol === 'TESTUSDT');
  const longTr = store.openTrades.find((t) => t.symbol === 'CLEANUSDT');
  assert.equal(shortTr.stopLoss, 1.06);
  assert.equal(longTr.stopLoss, 0.964);

  processScanIntoWalletB(store, [
    { ...shortSignal, price: 0.995, state: { code: 'CHOP_NO_TRADE' } },
    { ...cleanLong, price: 1.01, state: { code: 'CHOP_NO_TRADE' } }
  ], { nowMs: t0 + 60_000 });
  assert.equal(store.openTrades.length, 2);

  d = processScanIntoWalletB(store, [
    { ...shortSignal, price: 1.01, state: { code: 'SQUEEZE_TRAP' } },
    { ...cleanLong, price: 1.01, state: { code: 'HOLD_TRAIL' } }
  ], { nowMs: t0 + 120_000 });
  assert.equal(d.closed, 1);
  assert.equal(store.openTrades.length, 1);
  assert.equal(store.closedTrades[0].exitReason, 'SQUEEZE_EXIT');
  assert.equal(store.thesisExitsCount, 1);

  const card = buildWalletBScorecard(store);
  assert.equal(card.closedCount, 1);
  assert.equal(card.pendingCount, 0);
  assert.equal(card.thesisExitsCount, 1);
});

test('Mean Reversion Watchlist Sniper arms on SQUEEZE_TRAP, waits for veto clear + 15m hold + pullback + CVD/OI fade, then fires WATCHLIST_SHORT', () => {
  const store = {
    startedAt: '2026-12-25T00:00:00.000Z',
    openTrades: [],
    closedTrades: [],
    pendingEntries: {},
    watchlist: {},
    watchlistCooldowns: {},
    watchlistFiresCount: 0,
    bufferSkipsCount: 0,
    thesisExitsCount: 0
  };
  const t0 = 1_700_000_000_000;

  // 1. Coin enters SQUEEZE_TRAP -> arms watchlist, does NOT short while vetoed
  const squeezeTok = {
    symbol: 'PUMPUSDT',
    exchange: 'BINANCE',
    price: 10.0,
    change24hPct: 35,
    convictionScore: 70,
    state: { code: 'SQUEEZE_TRAP' },
    vetoes: [{ blocks: 'SHORT', reason: 'Negative funding squeeze' }],
    metrics: { vwap: 9.2, zScore: 2.6, spotCvdSlope: 40, oiUsd: 50_000_000, oiChangePct: 12, volRegime: { atr: 0.25 } }
  };
  let d = processScanIntoWalletB(store, [squeezeTok], { nowMs: t0 });
  assert.equal(d.opened, 0);
  assert.equal(Object.keys(store.watchlist).length, 1);
  assert.equal(store.watchlist.PUMPUSDT.trigger, 'SQUEEZE_TRAP');
  assert.equal(store.watchlist.PUMPUSDT.gates.vetoClear, false);

  // 2. 10 minutes later: veto clears, pulls back 3%, CVD negative, OI fading — but only 10m since peak (< 15m) -> still waiting
  const earlyPullback = {
    ...squeezeTok,
    price: 9.7,
    state: { code: 'HOLD_TRAIL' },
    vetoes: [],
    metrics: { vwap: 9.2, zScore: 1.6, spotCvdSlope: -22, oiUsd: 48_000_000, oiChangePct: -3.5, volRegime: { atr: 0.25 } }
  };
  d = processScanIntoWalletB(store, [earlyPullback], { nowMs: t0 + 10 * 60_000 });
  assert.equal(d.opened, 0);
  assert.equal(store.watchlist.PUMPUSDT.readyCount, 4);
  assert.equal(store.watchlist.PUMPUSDT.gates.hold15m, false);

  // 3. 16 minutes after peak: all 5 gates align -> fires WATCHLIST_SHORT with SL = peak + 0.5*ATR (10.125), TP1 = VWAP (9.2)
  d = processScanIntoWalletB(store, [earlyPullback], { nowMs: t0 + 16 * 60_000 });
  assert.equal(d.opened, 1);
  assert.equal(Object.keys(store.watchlist).length, 0);
  assert.equal(store.watchlistFiresCount, 1);
  assert.ok(store.watchlistCooldowns.PUMPUSDT > t0 + 16 * 60_000);
  const wlTrade = store.openTrades[0];
  assert.equal(wlTrade.state, 'WATCHLIST_SHORT');
  assert.equal(wlTrade.watchlistTrigger, 'SQUEEZE_TRAP');
  assert.equal(wlTrade.direction, 'SHORT');
  assert.equal(wlTrade.stopLoss, 10.125);
  assert.equal(wlTrade.tp1, 9.2);

  const card = buildWalletBScorecard(store);
  assert.equal(card.watchlistCount, 0);
  assert.equal(card.watchlistFiresCount, 1);
});
