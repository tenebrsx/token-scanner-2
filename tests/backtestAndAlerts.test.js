import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktestOnCandles, generateSyntheticBacktestCandles } from '../src/backtest/runner.js';
import {
  shouldAlertTransition,
  formatTelegramAlert,
  clearAlertCooldowns
} from '../src/alerts/telegram.js';
import { evaluateToken } from '../src/engine/stateMachine.js';
import { fetchSimulatedUniverse } from '../src/exchanges/mockProvider.js';

test('15m backtest runner executes trades with valid SL/TP accounting and summary metrics', () => {
  const candles = generateSyntheticBacktestCandles(240, 1.0);
  const report = runBacktestOnCandles('SIMUSDT', candles);

  assert.equal(report.symbol, 'SIMUSDT');
  assert.equal(report.barsTested, 240);
  assert.ok(report.summary.totalTrades >= 1, 'Expected at least 1 trade across multi-regime synthetic series');
  assert.ok(report.summary.winRatePct >= 0 && report.summary.winRatePct <= 100);
  assert.ok(report.summary.maxDrawdownPct >= 0);

  for (const tr of report.trades) {
    assert.ok(['SHORT', 'LONG'].includes(tr.direction));
    assert.ok(['HARD_SL', 'BE_STOP', 'TP2_HIT', 'TIME_EXIT'].includes(tr.exitReason));
    assert.ok(Number.isFinite(tr.netPnlPct));
  }
});

test('Telegram transition alerter filters actionable states, enforces cooldown, and formats plan', () => {
  clearAlertCooldowns();
  const t0 = 1_700_000_000_000;

  // Non-actionable state should not alert
  assert.equal(shouldAlertTransition({ symbol: 'ARBUSDT', from: 'HOLD_TRAIL', to: 'CHOP_NO_TRADE', nowMs: t0 }), false);
  // Same state should not alert
  assert.equal(shouldAlertTransition({ symbol: 'VOXELUSDT', from: 'STRONG_SHORT', to: 'STRONG_SHORT', nowMs: t0 }), false);

  // Actionable flip alerts once, then respects cooldown
  assert.equal(
    shouldAlertTransition({ symbol: 'VOXELUSDT', from: 'NEAR_EXHAUSTION', to: 'FLIP_SHORT', cooldownMins: 30, nowMs: t0 }),
    true
  );
  assert.equal(
    shouldAlertTransition({ symbol: 'VOXELUSDT', from: 'NEAR_EXHAUSTION', to: 'FLIP_SHORT', cooldownMins: 30, nowMs: t0 + 10 * 60_000 }),
    false
  );
  assert.equal(
    shouldAlertTransition({ symbol: 'VOXELUSDT', from: 'NEAR_EXHAUSTION', to: 'FLIP_SHORT', cooldownMins: 30, nowMs: t0 + 31 * 60_000 }),
    true
  );

  // Format check
  const voxel = fetchSimulatedUniverse().find((s) => s.symbol === 'VOXELUSDT');
  const evaluated = evaluateToken(voxel);
  const msg = formatTelegramAlert(evaluated, 'NEAR_EXHAUSTION');
  assert.match(msg, /VOXELUSDT/);
  assert.match(msg, /NEAR_EXHAUSTION → Strong Short/);
  assert.match(msg, /Hard SL/);
});
