/**
 * Built-in 9-State Scenario Engine ("sim" mode).
 * Generates realistic, live-ticking perp snapshots covering every state in the system
 * so you can inspect, calibrate, and test all IF->THEN rules and Hard Veto gates offline.
 */

function makeCandles(basePrice, pattern, jitter = 0) {
  const candles = [];
  const now = Date.now();
  let p = basePrice;

  for (let i = 0; i < 48; i++) {
    const t = now - (48 - i) * 15 * 60 * 1000;
    let open = p;
    let close = p;
    let high = p * 1.006;
    let low = p * 0.994;
    let vol = 120000 + (i % 5) * 18000;

    if (pattern === 'BREAKOUT_SQUEEZE') {
      if (i < 38) {
        close = basePrice * (1 + Math.sin(i * 0.5) * 0.008);
        high = Math.max(open, close) * 1.004;
        low = Math.min(open, close) * 0.996;
        vol = 90000;
      } else {
        close = open * (1.012 + jitter * 0.002);
        high = close * 1.005;
        low = open * 0.998;
        vol = 420000;
      }
    } else if (pattern === 'HEALTHY_UPTREND') {
      const step = i % 6 === 0 ? -0.006 : 0.008;
      close = open * (1 + step);
      high = Math.max(open, close) * 1.005;
      low = Math.min(open, close) * 0.996;
      vol = step > 0 ? 280000 : 110000;
    } else if (pattern === 'SQUEEZE_TRAP') {
      const step = i < 20 ? 0.015 : i < 42 ? 0.009 : 0.005;
      close = open * (1 + step);
      high = close * 1.008;
      low = open * 0.995;
      vol = 500000;
    } else if (pattern === 'EXHAUSTION_TOP') {
      const step = i < 36 ? 0.016 : 0.003;
      close = open * (1 + step);
      high = i >= 44 ? close * 1.032 : close * 1.007; // huge upper absorption wicks
      low = open * 0.996;
      vol = i >= 44 ? 620000 : 250000;
    } else if (pattern === 'FLIP_SHORT_SFP') {
      if (i < 34) {
        close = open * 1.014;
        high = close * 1.006;
        low = open * 0.996;
        vol = 260000;
      } else if (i === 45) {
        // SFP sweep above prior highs, closes back inside
        high = open * 1.045;
        close = open * 0.985;
        low = close * 0.995;
        vol = 750000;
      } else if (i >= 46) {
        // CHoCH breakdown below last higher low & VWAP
        close = open * 0.945;
        high = open * 1.003;
        low = close * 0.992;
        vol = 680000;
      } else {
        close = open * (1 + (i % 2 === 0 ? 0.006 : -0.005));
        high = Math.max(open, close) * 1.006;
        low = Math.min(open, close) * 0.994;
        vol = 220000;
      }
    } else if (pattern === 'STRONG_SHORT_AIRPOCKET') {
      if (i < 26) {
        close = open * 1.02; // vertical pump creates air pocket below
        high = close * 1.008;
        low = open * 0.995;
        vol = 180000;
      } else if (i < 42) {
        close = open * (1 + (i % 2 === 0 ? 0.004 : -0.005)); // distribution box
        high = Math.max(open, close) * 1.006;
        low = Math.min(open, close) * 0.994;
        vol = 520000;
      } else {
        close = open * 0.955; // clean breakdown into LVN
        high = open * 1.002;
        low = close * 0.99;
        vol = 740000;
      }
    } else if (pattern === 'CAPITULATION_FLUSH') {
      if (i < 38) {
        close = open * 0.994;
        high = open * 1.004;
        low = close * 0.995;
        vol = 180000;
      } else if (i < 46) {
        close = open * 0.955;
        high = open * 1.003;
        low = close * 0.985;
        vol = 690000;
      } else {
        // SFP low flush + spot catch
        low = open * 0.94;
        close = open * 1.015;
        high = close * 1.005;
        vol = 950000;
      }
    } else {
      // CHOP
      close = basePrice * (1 + Math.sin(i * 0.9) * 0.018);
      high = Math.max(open, close) * 1.009;
      low = Math.min(open, close) * 0.991;
      vol = 150000;
    }

    candles.push({ time: t, open, high, low, close, volume: vol });
    p = close;
  }

  return candles;
}

function makeBook(price, bidBias = 1, askBias = 1) {
  const bids = [];
  const asks = [];
  for (let i = 1; i <= 10; i++) {
    bids.push([Number((price * (1 - i * 0.0018)).toPrecision(6)), (18000 / price) * bidBias]);
    asks.push([Number((price * (1 + i * 0.0018)).toPrecision(6)), (18000 / price) * askBias]);
  }
  return { bids, asks };
}

export function fetchSimulatedUniverse() {
  const jitter = (Math.sin(Date.now() / 15000) * 0.5);
  const now = Date.now();

  const scenarios = [
    {
      symbol: 'SKYAIUSDT',
      exchange: 'SIM (MEXC)',
      pattern: 'SQUEEZE_TRAP',
      basePrice: 0.042,
      change24hPct: 78.4 + jitter,
      quoteVolume24h: 84_500_000,
      fundingRate: -0.0085, // -0.85% -> HARD VETO SQUEEZE TRAP
      fundingVelocity: -0.0042,
      nextFundingTimeMs: now + 22 * 60 * 1000, // inside T-30m snipe window!
      oiUsd: 26_400_000,
      oiChangePct: 24.5,
      oiDivergenceBearish: false,
      perpSpotBasisPct: -0.42,
      topTraderLongShortRatio: 1.45,
      retailLongRatioPct: 29,
      spotCvdSlope: 14.2,
      perpCvdSlope: 18.6,
      bidBias: 1.4,
      askBias: 0.7,
      cexNetInflowScore: -20,
      mmWalletDepositAlert: false,
      btcRelativeStrengthPct: 76.2,
      pumpAgeLegs: 2
    },
    {
      symbol: 'VOXELUSDT',
      exchange: 'SIM (MEXC)',
      pattern: 'STRONG_SHORT_AIRPOCKET',
      basePrice: 0.14,
      change24hPct: 44.2 - jitter,
      quoteVolume24h: 62_100_000,
      fundingRate: 0.00075, // +0.075% frothy longs
      fundingVelocity: 0.0003,
      nextFundingTimeMs: now + 185 * 60 * 1000,
      oiUsd: 19_200_000,
      oiChangePct: 9.4,
      oiDivergenceBearish: true,
      perpSpotBasisPct: 0.28,
      topTraderLongShortRatio: 0.72,
      retailLongRatioPct: 74,
      spotCvdSlope: -26.5,
      perpCvdSlope: -14.0,
      bidBias: 0.65,
      askBias: 1.6,
      spoofFlipDetected: true,
      cexNetInflowScore: 72,
      mmWalletDepositAlert: true,
      btcRelativeStrengthPct: 12.1,
      sectorLaggardAlert: true,
      pumpAgeLegs: 3
    },
    {
      symbol: 'ALPACAUSDT',
      exchange: 'SIM (BINANCE)',
      pattern: 'FLIP_SHORT_SFP',
      basePrice: 0.21,
      change24hPct: 58.9 + jitter,
      quoteVolume24h: 95_000_000,
      fundingRate: 0.0006,
      fundingVelocity: 0.0002,
      nextFundingTimeMs: now + 140 * 60 * 1000,
      oiUsd: 31_000_000,
      oiChangePct: -6.8,
      oiDivergenceBearish: true,
      perpSpotBasisPct: 0.21,
      topTraderLongShortRatio: 0.81,
      retailLongRatioPct: 71,
      spotCvdSlope: -11.4,
      perpCvdSlope: 15.2, // Ghost pump before flip
      bidBias: 0.8,
      askBias: 1.35,
      cexNetInflowScore: 54,
      mmWalletDepositAlert: true,
      btcRelativeStrengthPct: 48.0,
      pumpAgeLegs: 3
    },
    {
      symbol: 'FARTCOINUSDT',
      exchange: 'SIM (MEXC)',
      pattern: 'NEAR_EXHAUSTION',
      basePrice: 0.68,
      change24hPct: 52.6 + jitter,
      quoteVolume24h: 142_000_000,
      fundingRate: 0.00068,
      fundingVelocity: 0.00035,
      nextFundingTimeMs: now + 210 * 60 * 1000,
      oiUsd: 48_000_000,
      oiChangePct: -4.2,
      oiDivergenceBearish: true,
      perpSpotBasisPct: 0.19,
      topTraderLongShortRatio: 0.88,
      retailLongRatioPct: 69,
      spotCvdSlope: 1.2,
      perpCvdSlope: 21.5, // Ghost Pump
      bidBias: 0.9,
      askBias: 1.25,
      spoofFlipDetected: true,
      cexNetInflowScore: 48,
      mmWalletDepositAlert: false,
      btcRelativeStrengthPct: 41.2,
      sectorLaggardAlert: true,
      pumpAgeLegs: 3
    },
    {
      symbol: 'TAOUSDT',
      exchange: 'SIM (BINANCE)',
      pattern: 'BREAKOUT_SQUEEZE',
      basePrice: 412,
      change24hPct: 16.4 + jitter,
      quoteVolume24h: 215_000_000,
      fundingRate: -0.00015, // slightly negative = shorts skeptical
      fundingVelocity: -0.0001,
      nextFundingTimeMs: now + 240 * 60 * 1000,
      oiUsd: 89_000_000,
      oiChangePct: 11.8,
      oiDivergenceBearish: false,
      perpSpotBasisPct: -0.08,
      topTraderLongShortRatio: 1.38,
      retailLongRatioPct: 44,
      spotCvdSlope: 31.4,
      perpCvdSlope: 19.2,
      bidBias: 1.55,
      askBias: 0.75,
      cexNetInflowScore: -58,
      mmWalletDepositAlert: false,
      btcRelativeStrengthPct: 14.8,
      pumpAgeLegs: 1
    },
    {
      symbol: 'SUIUSDT',
      exchange: 'SIM (BINANCE)',
      pattern: 'HEALTHY_UPTREND',
      basePrice: 3.15,
      change24hPct: 12.1 + jitter,
      quoteVolume24h: 390_000_000,
      fundingRate: 0.0001,
      fundingVelocity: 0,
      nextFundingTimeMs: now + 190 * 60 * 1000,
      oiUsd: 165_000_000,
      oiChangePct: 1.5,
      oiDivergenceBearish: false,
      perpSpotBasisPct: 0.03,
      topTraderLongShortRatio: 1.18,
      retailLongRatioPct: 54,
      spotCvdSlope: 7.8,
      perpCvdSlope: 6.4,
      bidBias: 1.18,
      askBias: 0.95,
      cexNetInflowScore: -18,
      mmWalletDepositAlert: false,
      btcRelativeStrengthPct: 5.4,
      pumpAgeLegs: 2
    },
    {
      symbol: 'WIFUSDT',
      exchange: 'SIM (MEXC)',
      pattern: 'CAPITULATION_FLUSH',
      basePrice: 1.45,
      change24hPct: -24.8 - jitter,
      quoteVolume24h: 178_000_000,
      fundingRate: -0.0009,
      fundingVelocity: -0.0006,
      nextFundingTimeMs: now + 95 * 60 * 1000,
      oiUsd: 54_000_000,
      oiChangePct: -22.4,
      oiDivergenceBearish: false,
      perpSpotBasisPct: -0.31,
      topTraderLongShortRatio: 1.32,
      retailLongRatioPct: 38,
      spotCvdSlope: 18.6, // Whales catching knife with spot
      perpCvdSlope: -12.4,
      bidBias: 1.65,
      askBias: 0.85,
      liqFlushDetected: true,
      cexNetInflowScore: -42,
      mmWalletDepositAlert: false,
      btcRelativeStrengthPct: -21.0,
      pumpAgeLegs: 1
    },
    {
      symbol: 'ARBUSDT',
      exchange: 'SIM (BINANCE)',
      pattern: 'CHOP',
      basePrice: 0.92,
      change24hPct: 1.8 + jitter,
      quoteVolume24h: 92_000_000,
      fundingRate: 0.0001,
      fundingVelocity: 0,
      nextFundingTimeMs: now + 160 * 60 * 1000,
      oiUsd: 41_000_000,
      oiChangePct: 0.4,
      oiDivergenceBearish: false,
      perpSpotBasisPct: 0.01,
      topTraderLongShortRatio: 1.01,
      retailLongRatioPct: 50,
      spotCvdSlope: 1.1,
      perpCvdSlope: -0.8,
      bidBias: 1.0,
      askBias: 1.0,
      cexNetInflowScore: 4,
      mmWalletDepositAlert: false,
      btcRelativeStrengthPct: 0.4,
      pumpAgeLegs: 1
    }
  ];

  return scenarios.map((s) => {
    const candles = makeCandles(s.basePrice, s.pattern, jitter);
    const price = Number(candles.at(-1).close.toPrecision(6));
    return {
      ...s,
      price,
      candles,
      orderBook: makeBook(price, s.bidBias, s.askBias)
    };
  });
}
