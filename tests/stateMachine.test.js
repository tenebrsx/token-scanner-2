import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateToken } from '../src/engine/stateMachine.js';
import { fetchSimulatedUniverse } from '../src/exchanges/mockProvider.js';
import { recordAndComputeRolling, clearRollingHistory } from '../src/engine/rollingHistory.js';

test('9-State Simulator covers core active-read states accurately', () => {
  const universe = fetchSimulatedUniverse();
  const bySymbol = Object.fromEntries(universe.map((s) => [s.symbol, evaluateToken(s)]));

  // 1. SQUEEZE_TRAP with Hard Veto override
  assert.equal(bySymbol.SKYAIUSDT.state.code, 'SQUEEZE_TRAP');
  assert.ok(bySymbol.SKYAIUSDT.vetoes.some((v) => v.blocks === 'SHORT'));

  // 2. STRONG_SHORT breakdown into air pocket
  assert.equal(bySymbol.VOXELUSDT.state.code, 'STRONG_SHORT');
  assert.equal(bySymbol.VOXELUSDT.tradePlan.direction, 'SHORT');
  assert.ok(bySymbol.VOXELUSDT.convictionScore >= 75);

  // 3. FLIP_SHORT (SFP + CHoCH)
  assert.equal(bySymbol.ALPACAUSDT.state.code, 'FLIP_SHORT');
  assert.equal(bySymbol.ALPACAUSDT.tradePlan.direction, 'SHORT');

  // 4. NEAR_EXHAUSTION (Ghost pump + OI divergence + absorption)
  assert.equal(bySymbol.FARTCOINUSDT.state.code, 'NEAR_EXHAUSTION');

  // 5. STRONG_LONG (Breakout out of squeeze + Spot CVD lead)
  assert.equal(bySymbol.TAOUSDT.state.code, 'STRONG_LONG');
  assert.equal(bySymbol.TAOUSDT.tradePlan.direction, 'LONG');

  // 6. HOLD_TRAIL (Healthy uptrend above VWAP)
  assert.equal(bySymbol.SUIUSDT.state.code, 'HOLD_TRAIL');

  // 7. CAPITULATION_FLIP (Flush + Spot catching knife)
  assert.equal(bySymbol.WIFUSDT.state.code, 'CAPITULATION_FLIP');
  assert.equal(bySymbol.WIFUSDT.tradePlan.direction, 'LONG');

  // 8. CHOP_NO_TRADE
  assert.equal(bySymbol.ARBUSDT.state.code, 'CHOP_NO_TRADE');
});

test('FORCE_EXIT triggers when active short invalidation is breached', () => {
  const universe = fetchSimulatedUniverse();
  const voxel = universe.find((s) => s.symbol === 'VOXELUSDT');
  const res = evaluateToken({
    ...voxel,
    activePosition: {
      side: 'SHORT',
      invalidationPrice: voxel.price * 0.95
    }
  });
  assert.equal(res.state.code, 'FORCE_EXIT');
});

test('Dynamic weight rebalancing redistributes Layer 5 when hasOnChainData is false', () => {
  const universe = fetchSimulatedUniverse();
  const tao = universe.find((s) => s.symbol === 'TAOUSDT');
  const liveStyle = evaluateToken({
    ...tao,
    hasOnChainData: false,
    cexNetInflowScore: 0,
    mmWalletDepositAlert: false
  });
  assert.deepEqual(liveStyle.effectiveWeights, {
    derivatives: 30,
    orderFlow: 30,
    liquidityStructure: 30,
    onChainFlows: 0,
    context: 10
  });
  assert.equal(liveStyle.state.code, 'STRONG_LONG');
  assert.ok(liveStyle.convictionScore >= 75);
});

test('rollingHistory computes real OI delta, OI bearish divergence, funding velocity, and spoof-flip', () => {
  clearRollingHistory();
  const first = recordAndComputeRolling('MEXC:TESTUSDT', {
    price: 1.0,
    oiUsd: 10_000_000,
    fundingRate: 0.0001,
    whaleWallSide: 'BID_WALL',
    whaleWallMultiplier: 6.2,
    obiPct: 24
  });
  assert.equal(first.oiChangePct, null);
  assert.equal(first.spoofFlipDetected, false);

  // Price pushes up slightly, OI drops -5% (bearish OI divergence), funding accelerates
  const second = recordAndComputeRolling('MEXC:TESTUSDT', {
    price: 1.02,
    oiUsd: 9_500_000,
    fundingRate: 0.0006,
    whaleWallSide: 'BID_WALL',
    whaleWallMultiplier: 5.5,
    obiPct: 18
  });
  assert.equal(second.oiChangePct, -5);
  assert.equal(second.oiDivergenceBearish, true);
  assert.equal(second.fundingVelocity, 0.0005);

  // Price tests down toward bid wall, wall vanishes & flips to ASK_WALL -> spoof-flip!
  const third = recordAndComputeRolling('MEXC:TESTUSDT', {
    price: 1.01,
    oiUsd: 9_200_000,
    fundingRate: 0.0005,
    whaleWallSide: 'ASK_WALL',
    whaleWallMultiplier: 5.8,
    obiPct: -26
  });
  assert.equal(third.spoofFlipDetected, true);
});
