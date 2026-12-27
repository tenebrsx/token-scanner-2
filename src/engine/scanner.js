import { fetchMarketSnapshots } from '../exchanges/index.js';
import { evaluateToken } from './stateMachine.js';
import { dispatchTransitionAlerts } from '../alerts/telegram.js';
import { recordLiveScan } from '../backtest/paperLogger.js';
import { recordShadowWalletBScan } from '../backtest/shadowWalletB.js';
import { recordShadowWalletCScan } from '../backtest/shadowWalletC.js';
import { recordShadowWalletC1mScan } from '../backtest/shadowWalletC1m.js';
import { recordShadowWalletDScan } from '../backtest/shadowWalletD.js';
import { recordShadowWalletD1mScan } from '../backtest/shadowWalletD1m.js';
import { recordShadowWalletEScan } from '../backtest/shadowWalletE.js';
import { recordShadowWalletE1mScan } from '../backtest/shadowWalletE1m.js';
import { recordShadowWalletEManualScan } from '../backtest/shadowWalletEManual.js';
import { recordManualWalletMScan } from '../backtest/manualWalletM.js';
import { CONFIG } from '../config.js';

const previousStateBySymbol = new Map();
const scanCache = new Map();
const CACHE_TTL_MS = 12_000;

/**
 * Runs a full universe scan, evaluates every token through the 7-layer state machine,
 * tracks state transitions (e.g. NEAR_EXHAUSTION -> FLIP_SHORT), and ranks by conviction.
 */
export async function runScan({ source = CONFIG.defaultSource, limit = CONFIG.scanLimit, force = false } = {}) {
  const key = `${source}:${limit}`;
  const cached = scanCache.get(key);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.payload;
  }

  const feed = await fetchMarketSnapshots(source, limit);
  const transitions = [];

  const results = feed.snapshots
    .map((snap) => {
      const evaluated = evaluateToken(snap);
      const prevState = previousStateBySymbol.get(evaluated.symbol);
      if (prevState && prevState !== evaluated.state.code) {
        transitions.push({
          symbol: evaluated.symbol,
          from: prevState,
          to: evaluated.state.code,
          at: evaluated.timestamp
        });
      }
      previousStateBySymbol.set(evaluated.symbol, evaluated.state.code);
      return evaluated;
    })
    .sort((a, b) => {
      // Surface Squeeze Traps, Flips, and High-Conviction setups first
      const priority = (code) => {
        if (code === 'FORCE_EXIT') return 9;
        if (code === 'SQUEEZE_TRAP') return 8;
        if (code === 'FLIP_SHORT' || code === 'STRONG_SHORT' || code === 'STRONG_LONG' || code === 'CAPITULATION_FLIP') return 7;
        if (code === 'NEAR_EXHAUSTION') return 6;
        if (code === 'HOLD_TRAIL') return 5;
        return 1;
      };
      const pDiff = priority(b.state.code) - priority(a.state.code);
      if (pDiff !== 0) return pDiff;
      return b.convictionScore - a.convictionScore;
    });

  // Summary counts by state
  const stateCounts = {};
  for (const r of results) {
    stateCounts[r.state.code] = (stateCounts[r.state.code] || 0) + 1;
  }

  const payload = {
    source: feed.source,
    requestedSource: source,
    isFallback: feed.isFallback,
    warning: feed.warning,
    scannedAt: new Date().toISOString(),
    totalScanned: results.length,
    stateCounts,
    transitions,
    tokens: results
  };

  // Fire opt-in Telegram alerts on actionable state transitions (non-blocking)
  if (transitions.length) {
    dispatchTransitionAlerts(transitions, results).catch(() => {});
  }

  // Forward-test paper logger: only record real live scans (skip simulator/fallback)
  if (!feed.isFallback && feed.source !== 'sim') {
    const snapMetaBySymbol = new Map();
    for (const snap of feed.snapshots) {
      const c48 = Array.isArray(snap.candles) ? snap.candles.slice(-48) : [];
      let low48 = 0;
      if (c48.length) {
        low48 = Math.min(...c48.map((c) => c.low));
      }
      snapMetaBySymbol.set(snap.symbol, { low48, nextFundingTimeMs: snap.nextFundingTimeMs || 0 });
    }
    recordLiveScan(feed.source, results).catch(() => {});
    recordShadowWalletBScan(feed.source, results).catch(() => {});
    recordShadowWalletCScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordShadowWalletC1mScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordShadowWalletDScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordShadowWalletD1mScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordShadowWalletEScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordShadowWalletE1mScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordShadowWalletEManualScan(feed.source, results, { snapMetaBySymbol }).catch(() => {});
    recordManualWalletMScan(feed.source, results).catch(() => {});
  }

  scanCache.set(key, { fetchedAt: Date.now(), payload });
  return payload;
}
