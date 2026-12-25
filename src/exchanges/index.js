import { fetchMexcUniverse } from './mexc.js';
import { fetchBinanceUniverse } from './binance.js';
import { fetchSimulatedUniverse } from './mockProvider.js';
import { CONFIG } from '../config.js';

/**
 * Unified market-data router.
 * Supports "mexc", "binance", or "sim". Automatically falls back to "sim"
 * with a clear status flag if live exchange endpoints fail or are offline.
 */
export async function fetchMarketSnapshots(source = CONFIG.defaultSource, limit = CONFIG.scanLimit) {
  const mode = (source || CONFIG.defaultSource).toLowerCase();

  if (mode === 'sim') {
    return {
      source: 'sim',
      isFallback: false,
      warning: null,
      snapshots: fetchSimulatedUniverse()
    };
  }

  try {
    const snapshots =
      mode === 'binance'
        ? await fetchBinanceUniverse(limit)
        : await fetchMexcUniverse(limit);

    if (!snapshots.length) {
      throw new Error(`No qualifying tokens returned from ${mode.toUpperCase()}`);
    }

    return {
      source: mode,
      isFallback: false,
      warning: null,
      snapshots
    };
  } catch (err) {
    return {
      source: 'sim',
      isFallback: true,
      warning: `Live ${mode.toUpperCase()} feed unavailable (${err.message}). Showing 9-state simulator.`,
      snapshots: fetchSimulatedUniverse()
    };
  }
}
