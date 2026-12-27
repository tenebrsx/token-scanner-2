/**
 * Causal Market Regime & Mood Compass v1.5 (Zero Lookahead)
 * Classifies live/historical market conditions into 5 actionable regimes:
 *   - PANIC_CAPITULATION (Extreme Fear / Crash Waterfall: BTC 7d <= -8% or BTC 4h <= -2% or Breadth < 20%)
 *   - BULL_ALTSEASON     (Risk-On Altcoin Surge)
 *   - BULL_BTC           (BTC-Led Uptrend)
 *   - BEAR_DISTRIBUTION  (Controlled Bear Grind-Down: BTC 7d -4% to -8% or below 7d EMA with weak breadth)
 *   - NEUTRAL_CHOP       (Range / Rotation)
 *
 * Also provides createRegimeTracker() for causal 15m anti-flicker hysteresis
 * (instant shift into PANIC_CAPITULATION for safety; 2 consecutive 15m confirmations for recovery/shifts).
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function median(arr) {
  if (!arr || !arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function classifyMarketRegime({
  btc1hPct = 0,
  btc4hPct = 0,
  btc24hPct = 0,
  btc7dPct = 0,
  btcVsEma7dPct = 0,
  tokens = []
}) {
  const valid = tokens.filter((t) => t && Number.isFinite(t.change24hPct));
  const n = valid.length;
  const greenCnt = valid.filter((t) => t.change24hPct > 0).length;
  const breadthGreenPct = n > 0 ? (greenCnt / n) * 100 : 50;

  const alt24hList = valid.map((t) => t.change24hPct);
  const medianAlt24hPct = median(alt24hList);
  const altVsBtcSpreadPct = medianAlt24hPct - btc24hPct;

  const fundingList = valid.filter((t) => Number.isFinite(t.fundingRate)).map((t) => t.fundingRate * 100);
  const medianFundingPct = median(fundingList);

  const atrList = valid.filter((t) => Number.isFinite(t.atrPct)).map((t) => t.atrPct);
  const medianAtrPct = median(atrList);

  // Causal Fear & Greed Proxy (0-100)
  const btc7dScore = clamp(((btc7dPct + 15) / 30) * 100, 0, 100);
  const btc24hScore = clamp(((btc24hPct + 6) / 12) * 100, 0, 100);
  const fundScore = clamp(((medianFundingPct + 0.03) / 0.08) * 100, 0, 100);
  const fearGreedIndex = Number((
    breadthGreenPct * 0.40 +
    btc7dScore * 0.30 +
    btc24hScore * 0.15 +
    fundScore * 0.15
  ).toFixed(1));

  // Causal Altseason Index (0-100)
  const spreadScore = clamp(((altVsBtcSpreadPct + 6) / 14) * 100, 0, 100);
  const altseasonIndex = Number((
    spreadScore * 0.50 +
    breadthGreenPct * 0.50
  ).toFixed(1));

  let mood = 'NEUTRAL';
  if (fearGreedIndex < 25) mood = 'EXTREME_FEAR';
  else if (fearGreedIndex < 42) mood = 'FEAR';
  else if (fearGreedIndex > 75) mood = 'EXTREME_GREED';
  else if (fearGreedIndex > 58) mood = 'GREED';

  // Phase 1.5 tightened crash boundary: stop shorting/knife-catching during BTC waterfalls
  const isPanic =
    breadthGreenPct < 20 ||
    btc7dPct <= -8.0 ||
    btc4hPct <= -2.0 ||
    fearGreedIndex < 18;

  const isBullAltseason =
    !isPanic &&
    altseasonIndex >= 62 &&
    breadthGreenPct >= 58 &&
    btc7dPct > -2.0 &&
    btc4hPct > -1.5;

  const isBullBtc =
    !isPanic &&
    !isBullAltseason &&
    btc7dPct >= 4.0 &&
    btc4hPct > -1.5 &&
    breadthGreenPct >= 45;

  const isBearDistribution =
    !isPanic &&
    !isBullAltseason &&
    !isBullBtc &&
    (btc7dPct <= -4.0 || (btcVsEma7dPct <= -1.5 && breadthGreenPct < 45));

  let regime = 'NEUTRAL_CHOP';
  if (isPanic) regime = 'PANIC_CAPITULATION';
  else if (isBullAltseason) regime = 'BULL_ALTSEASON';
  else if (isBullBtc) regime = 'BULL_BTC';
  else if (isBearDistribution) regime = 'BEAR_DISTRIBUTION';

  return {
    regime,
    mood,
    fearGreedIndex,
    altseasonIndex,
    breadthGreenPct: Number(breadthGreenPct.toFixed(1)),
    medianAlt24hPct: Number(medianAlt24hPct.toFixed(2)),
    altVsBtcSpreadPct: Number(altVsBtcSpreadPct.toFixed(2)),
    medianFundingPct: Number(medianFundingPct.toFixed(4)),
    medianAtrPct: Number(medianAtrPct.toFixed(2)),
    btc1hPct: Number(btc1hPct.toFixed(2)),
    btc4hPct: Number(btc4hPct.toFixed(2)),
    btc24hPct: Number(btc24hPct.toFixed(2)),
    btc7dPct: Number(btc7dPct.toFixed(2)),
    btcVsEma7dPct: Number(btcVsEma7dPct.toFixed(2))
  };
}

/**
 * Stateful causal hysteresis tracker (evaluated on 15m bucket boundaries).
 * - Shifts into PANIC_CAPITULATION immediately (safety first).
 * - Requires confirmBars (default 2) consecutive 15m buckets to confirm any other shift.
 */
export function createRegimeTracker(confirmBars = 2) {
  let activeRegime = null;
  let pendingRegime = null;
  let pendingCount = 0;
  let lastBucket = -1;

  return {
    update(ts, rawSnap) {
      const bucket15 = Math.floor(ts / 900_000) * 900_000;
      if (!activeRegime) {
        activeRegime = rawSnap.regime;
        lastBucket = bucket15;
        return { ...rawSnap, rawRegime: rawSnap.regime, regime: activeRegime };
      }
      // Instant safety shift into PANIC_CAPITULATION even intrabar
      if (rawSnap.regime === 'PANIC_CAPITULATION') {
        activeRegime = 'PANIC_CAPITULATION';
        pendingRegime = null;
        pendingCount = 0;
        lastBucket = bucket15;
        return { ...rawSnap, rawRegime: rawSnap.regime, regime: activeRegime };
      }
      // Only step confirmation counter on new 15m boundaries
      if (bucket15 !== lastBucket) {
        lastBucket = bucket15;
        if (rawSnap.regime === activeRegime) {
          pendingRegime = null;
          pendingCount = 0;
        } else if (rawSnap.regime === pendingRegime) {
          pendingCount++;
          if (pendingCount >= confirmBars) {
            activeRegime = pendingRegime;
            pendingRegime = null;
            pendingCount = 0;
          }
        } else {
          pendingRegime = rawSnap.regime;
          pendingCount = 1;
        }
      }
      return { ...rawSnap, rawRegime: rawSnap.regime, regime: activeRegime };
    }
  };
}
