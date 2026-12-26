import test from 'node:test';
import assert from 'node:assert/strict';
import {
  processScanIntoPaperStore,
  buildPaperScorecard
} from '../src/backtest/paperLogger.js';

test('paperLogger opens live calls, logs SQUEEZE_TRAP vetoes, scales TP1->BE, and grades TP2/SL', () => {
  const store = { startedAt: '2026-12-25T00:00:00.000Z', openTrades: [], closedTrades: [], vetoesLogged: [] };
  const t0 = 1_700_000_000_000;

  // Tick 1: Open a FLIP_SHORT on TESTUSDT and log a SQUEEZE_TRAP veto on SQZUSDT
  const res1 = processScanIntoPaperStore(
    store,
    [
      {
        symbol: 'TESTUSDT',
        exchange: 'BINANCE',
        price: 100,
        state: { code: 'FLIP_SHORT' },
        convictionScore: 76,
        tradePlan: { direction: 'SHORT', stopLoss: 104, tp1: 96, tp2: 92 },
        metrics: { fundingRatePct: 0.05, oiChangePct: -4, spotCvdSlope: -12, perpCvdSlope: -8, zScore: 2.1 },
        quadrant: { code: 'SHORT_COVERING' }
      },
      {
        symbol: 'SQZUSDT',
        exchange: 'MEXC',
        price: 1.5,
        state: { code: 'SQUEEZE_TRAP' },
        vetoes: [{ blocks: 'SHORT', reason: 'Deeply negative funding squeeze trap' }],
        metrics: { fundingRatePct: -0.85, oiChangePct: 22 }
      }
    ],
    { nowMs: t0 }
  );

  assert.equal(res1.opened, 1);
  assert.equal(res1.vetoesAdded, 1);
  assert.equal(store.openTrades.length, 1);
  assert.equal(store.vetoesLogged.length, 1);

  // Tick 2: Price drops to 95.5 (hits TP1=96) -> should scale 50% & move stop to breakeven (100)
  const res2 = processScanIntoPaperStore(
    store,
    [{ symbol: 'TESTUSDT', price: 95.5, state: { code: 'HOLD_TRAIL' } }],
    { nowMs: t0 + 15 * 60_000 }
  );
  assert.equal(res2.closed, 0);
  assert.equal(store.openTrades[0].tp1Filled, true);
  assert.equal(store.openTrades[0].stopLoss, 100);

  // Tick 3: Price drops to 91.8 (hits TP2=92) -> closes trade with profit!
  const res3 = processScanIntoPaperStore(
    store,
    [{ symbol: 'TESTUSDT', price: 91.8, state: { code: 'HOLD_TRAIL' } }],
    { nowMs: t0 + 30 * 60_000 }
  );
  assert.equal(res3.closed, 1);
  assert.equal(store.openTrades.length, 0);
  assert.equal(store.closedTrades[0].exitReason, 'TP2_HIT');
  // 50% at +4% + 50% at +8% = +6.0% gross - 0.12% fee = +5.88%
  assert.equal(store.closedTrades[0].netPnlPct, 5.88);

  const card = buildPaperScorecard(store);
  assert.equal(card.closedCount, 1);
  assert.equal(card.winRatePct, 100);
  assert.equal(card.netPnlPct, 5.88);
  assert.equal(card.vetoesLoggedCount, 1);
});
