# token-scanner

A zero-dependency, 7-layer perpetual futures & token active-read indication system built on Node.js (ESM).

## Architecture

- **7-Layer Scoring Engine (`src/engine/`)**:
  - **Derivatives (25%)**: Open Interest delta, OI divergence (hollow tops), Funding rate & velocity, Perp–Spot basis.
  - **Order Flow (25%)**: Spot vs. Perp CVD (Ghost Pump detection), upper-wick absorption, Order Book Imbalance (OBI), slippage asymmetry, and spoof-flip flags.
  - **Liquidity & Structure (25%)**: Anchored VWAP + Z-Score stretch, Bollinger volatility compression/expansion, Volume Profile (`POC`, `VAH/VAL`, `LVN` air pockets), Swing Failure Patterns (`SFP`), `CHoCH` / `BOS`, and liquidation cluster magnets.
  - **On-Chain Flows (15%)**: Pluggable hooks for CEX net inflows/outflows and market-maker wallet deposits (Arkham/CoinGlass ready).
  - **Context (10%)**: BTC relative strength, funding-clock snipe window (`T-30m`), pump-age leg decay, and sector laggard alerts.
- **9-State Active-Read Machine (`src/engine/stateMachine.js`)**:
  - `STRONG_LONG`, `HOLD_TRAIL`, `SQUEEZE_TRAP`, `NEAR_EXHAUSTION`, `FLIP_SHORT`, `STRONG_SHORT`, `CAPITULATION_FLIP`, `CHOP_NO_TRADE`, `FORCE_EXIT`.
  - Enforces **Hard Veto Gates** (auto-blocking shorts when funding is deeply negative and OI/Spot buyers are still active).
- **Live & Simulator Feeds (`src/exchanges/`)**:
  - **MEXC Futures + Spot** public endpoints (no API key required).
  - **Binance Futures + Spot** public endpoints (no API key required).
  - **9-State Simulator (`sim`)**: Offline scenario engine for testing, UI inspection, and threshold calibration.

## Quick Start

```bash
# Run unit tests (verifies all 9 states + Hard Veto Gate)
npm test

# Start the dashboard & API on http://localhost:3040
npm start
```

## API Endpoints

- `GET /api/scan?source=mexc|binance|sim&limit=18&force=1` — Run/fetch full universe scan.
- `POST /api/evaluate` — Evaluate any custom token snapshot JSON through the 9-state engine (for backtesting or piping external bot/on-chain data).
- `GET /api/rules` — Inspect active weights, thresholds, and state definitions.
- `GET /api/health` — Health check.
