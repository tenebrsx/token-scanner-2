import { CONFIG } from '../config.js';
import { analyzeOrderBook, computeCandleCVDProxy, computeTradeCVD } from '../engine/microstructure.js';
import { recordAndComputeRolling } from '../engine/rollingHistory.js';

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches top moving perpetual futures contracts from MEXC public API (no API key required)
 * and enriches each with live klines, depth, Perp+Spot trade-tape CVD, funding, and rolling OI/spoof tracking.
 */
export async function fetchMexcUniverse(limit = CONFIG.scanLimit) {
  const base = CONFIG.endpoints.mexcContractBase;
  const tickerRes = await fetchJson(`${base}/ticker`);
  const all = Array.isArray(tickerRes?.data) ? tickerRes.data : [];

  const btcTicker = all.find((t) => t.symbol === 'BTC_USDT');
  const btcChangePct = btcTicker ? Number(btcTicker.riseFallRate || 0) * 100 : 0;

  const candidates = all
    .filter((t) => t.symbol?.endsWith('_USDT'))
    .map((t) => ({
      symbol: t.symbol,
      price: Number(t.lastPrice || 0),
      change24hPct: Number(t.riseFallRate || 0) * 100,
      quoteVolume24h: Number(t.amount24 || 0),
      fundingRate: Number(t.fundingRate || 0),
      oiContracts: Number(t.holdVol || 0),
      fairPrice: Number(t.fairPrice || t.lastPrice || 0),
      indexPrice: Number(t.indexPrice || t.lastPrice || 0)
    }))
    .filter(
      (t) =>
        t.price > 0 &&
        t.quoteVolume24h >= CONFIG.min24hQuoteVolume &&
        Math.abs(t.change24hPct) >= CONFIG.minAbs24hChangePct
    )
    .sort((a, b) => Math.abs(b.change24hPct) - Math.abs(a.change24hPct))
    .slice(0, limit);

  const enriched = await Promise.all(
    candidates.map(async (c) => {
      try {
        return await enrichMexcToken(c, btcChangePct);
      } catch {
        return null;
      }
    })
  );

  return enriched.filter(Boolean);
}

async function enrichMexcToken(t, btcChangePct) {
  const base = CONFIG.endpoints.mexcContractBase;
  const spotBase = CONFIG.endpoints.mexcSpotBase;
  const spotSymbol = t.symbol.replace('_', '');

  const [klineRes, depthRes, dealsRes, fundingRes, spotKlineRes, spotTradesRes] =
    await Promise.allSettled([
      fetchJson(`${base}/kline/${t.symbol}?interval=Min15`),
      fetchJson(`${base}/depth/${t.symbol}?limit=20`),
      fetchJson(`${base}/deals/${t.symbol}?limit=100`),
      fetchJson(`${base}/funding_rate/${t.symbol}`),
      fetchJson(`${spotBase}/klines?symbol=${spotSymbol}&interval=15m&limit=36`),
      fetchJson(`${spotBase}/trades?symbol=${spotSymbol}&limit=100`)
    ]);

  // Perp 15m klines
  let candles = [];
  if (klineRes.status === 'fulfilled' && klineRes.value?.data?.close) {
    const d = klineRes.value.data;
    const len = d.close.length;
    const start = Math.max(0, len - 60);
    for (let i = start; i < len; i++) {
      candles.push({
        time: Number(d.time[i]) * 1000,
        open: Number(d.open[i]),
        high: Number(d.high[i]),
        low: Number(d.low[i]),
        close: Number(d.close[i]),
        volume: Number(d.vol[i])
      });
    }
  }

  // Spot 15m klines (fallback if trades unavailable)
  let spotCandles = [];
  if (spotKlineRes.status === 'fulfilled' && Array.isArray(spotKlineRes.value)) {
    spotCandles = spotKlineRes.value.map((k) => ({
      time: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5])
    }));
  }

  // Order book depth
  let orderBook = { bids: [], asks: [] };
  if (depthRes.status === 'fulfilled' && depthRes.value?.data) {
    orderBook = {
      bids: (depthRes.value.data.bids || []).map((b) => [Number(b[0]), Number(b[1])]),
      asks: (depthRes.value.data.asks || []).map((a) => [Number(a[0]), Number(a[1])])
    };
  }
  const bookMetrics = analyzeOrderBook(orderBook.bids, orderBook.asks, t.price);

  // Live Perp CVD from trade tape + candle blend
  const perpCandleCvd = computeCandleCVDProxy(candles, 12).normalizedSlope;
  let perpCvdSlope = perpCandleCvd;
  if (dealsRes.status === 'fulfilled' && Array.isArray(dealsRes.value?.data)) {
    const trades = dealsRes.value.data.map((d) => ({
      price: Number(d.p),
      qty: Number(d.v),
      side: Number(d.T) === 1 ? 'BUY' : 'SELL'
    }));
    const tradeCvd = computeTradeCVD(trades);
    perpCvdSlope = Number((tradeCvd.normalizedSlope * 0.7 + perpCandleCvd * 0.3).toFixed(1));
  }

  // Live Spot CVD from Spot trade tape + candle blend
  const spotCandleCvd = spotCandles.length
    ? computeCandleCVDProxy(spotCandles, 12).normalizedSlope
    : Number((perpCvdSlope * 0.7).toFixed(1));
  let spotCvdSlope = spotCandleCvd;
  if (spotTradesRes.status === 'fulfilled' && Array.isArray(spotTradesRes.value)) {
    const sTrades = spotTradesRes.value.map((tr) => ({
      price: Number(tr.price),
      qty: Number(tr.qty),
      isBuyerMaker: Boolean(tr.isBuyerMaker)
    }));
    const sTradeCvd = computeTradeCVD(sTrades);
    spotCvdSlope = Number((sTradeCvd.normalizedSlope * 0.7 + spotCandleCvd * 0.3).toFixed(1));
  }

  const nextFundingTimeMs =
    fundingRes.status === 'fulfilled' ? Number(fundingRes.value?.data?.nextSettleTime || 0) : 0;

  const perpSpotBasisPct =
    t.indexPrice > 0 ? ((t.price - t.indexPrice) / t.indexPrice) * 100 : 0;

  // True OI USD + rolling cross-scan tracking
  const oiUsd = t.oiContracts * t.price;
  const rolling = recordAndComputeRolling(`MEXC:${spotSymbol}`, {
    time: Date.now(),
    price: t.price,
    oiUsd,
    fundingRate: t.fundingRate,
    whaleWallSide: bookMetrics.whaleWallSide,
    whaleWallMultiplier: bookMetrics.whaleWallMultiplier,
    obiPct: bookMetrics.obiPct
  });

  // Fallback to volume ratio only on the very first scan before 2+ OI samples exist
  const recentVol = candles.slice(-6).reduce((s, c) => s + c.volume, 0);
  const priorVol = candles.slice(-18, -6).reduce((s, c) => s + c.volume, 0) / 2;
  const volRatio = priorVol > 0 ? (recentVol - priorVol) / priorVol : 0;
  const oiChangePct =
    rolling.oiChangePct !== null
      ? rolling.oiChangePct
      : Number(Math.max(-25, Math.min(35, volRatio * 14)).toFixed(2));

  const last6High = candles.length >= 12 ? Math.max(...candles.slice(-6).map((c) => c.high)) : t.price;
  const prev6High = candles.length >= 12 ? Math.max(...candles.slice(-12, -6).map((c) => c.high)) : t.price;
  const oiDivergenceBearish =
    rolling.oiDivergenceBearish !== null
      ? rolling.oiDivergenceBearish
      : last6High > prev6High && volRatio < -0.15;

  return {
    symbol: spotSymbol,
    exchange: 'MEXC',
    price: t.price,
    change24hPct: t.change24hPct,
    quoteVolume24h: t.quoteVolume24h,
    candles,
    fundingRate: t.fundingRate,
    fundingVelocity: rolling.fundingVelocity,
    nextFundingTimeMs,
    oiUsd,
    oiChangePct,
    oiDivergenceBearish,
    perpSpotBasisPct,
    topTraderLongShortRatio: 1.0,
    retailLongRatioPct: t.fundingRate > 0.0003 ? 68 : t.fundingRate < -0.001 ? 35 : 52,
    spotCvdSlope,
    perpCvdSlope,
    orderBook,
    spoofFlipDetected: rolling.spoofFlipDetected,
    liqFlushDetected: t.change24hPct <= -14 && (oiChangePct <= -8 || volRatio > 1.2),
    hasOnChainData: false,
    cexNetInflowScore: 0,
    mmWalletDepositAlert: false,
    btcRelativeStrengthPct: Number((t.change24hPct - btcChangePct).toFixed(2)),
    sectorLaggardAlert: false,
    pumpAgeLegs: t.change24hPct > 60 ? 3 : t.change24hPct > 25 ? 2 : 1
  };
}
