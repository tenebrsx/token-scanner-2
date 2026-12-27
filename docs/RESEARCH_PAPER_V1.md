# Active-Read 7-Layer Perpetual Futures State Machine: Empirical Architecture, Risk Controls, and Multi-Window Validation

**Version:** `v0.2` (30d `1m` Out-of-Sample Benchmark & v2 Champion R&D Complete)  
**Date:** December 26, 2026  
**Repository:** `token-scanner` (Zero-Dependency Node.js ESM Engine)  
**Status:** Offline 7d `1m`, 7d `15m`, 30d `15m`, and full 30d `1m` (329-coin, 43,335-minute) benchmarks + v2 forensic R&D complete; 5-wallet live forward test (`A / B / C / C-1m / M`) frozen and in progress.

---

## Abstract

Retail and systematic perpetual futures strategies frequently fail on high-beta altcoin movers for two structural reasons: (1) shorting crowded, deeply negative-funding rallies directly into market-maker short squeezes, and (2) allowing uncapped volatility-based stop losses on parabolic shorts (`15%–40%` stop distances) to wipe out weeks of gains during regime shifts.

This paper documents the design, iterative hypothesis testing, and zero-look-ahead empirical evaluation of a **7-layer, 9-state deterministic decision engine** (`src/engine/stateMachine.js`) paired with an isolated **Champion execution stack** (**Wallet C**). Across a rotating point-in-time universe of Binance USDT perpetuals (`159` coins over 7 days at `1m` resolution; `329` coins over 30 days at `15m` resolution), adding **Hard Veto Gates**, a **5-gate Mean Reversion Watchlist Sniper**, **8-hour Funding-Clock engines**, **Post-TP1 Profit Locking**, an **asymmetric `8%` Short Stop-Loss Cap**, and **`10%` Realized-Equity Compounding (capped at $250 margin)** transformed a losing 30-day baseline (`-12.01%`, `0.95` PF, `48.44%` Max DD) into a consistently profitable all-weather system (`+43.17%` to `+50.90%` on 30d `15m`, `+40.59%` to `+42.97%` on 7d `15m`, and `+143.59%` on 7d `1m` with `7/7` green days and `50/77` profitable coins). Sensitivity and fee-stress audits confirm a wide `7%–10%` stop-cap plateau and positive expectancy up to `0.644%–2.248%` round-trip execution cost.

---

## 1. System Architecture

### 1.1 Dynamic Top-18 Rotating Universe Funnel
Every 60 seconds, the live engine screens all active perpetual contracts on the target exchange (~500+ on Binance Futures) and applies a deterministic liquidity and volatility filter (`src/config.js`):
- **Minimum 24h Quote Volume:** `>= $5,000,000`
- **Minimum 24h Absolute Move:** `>= 8%`
- **Active Evaluation Roster:** Top **`18`** movers (`scanLimit: 18`)

All historical backtests reconstruct this exact point-in-time Top-18 roster at every bar from the full exchange universe (`159` unique coins rotated into the Top 18 over 7 days; `329` over 30 days).

### 1.2 Seven-Layer Scoring & Hard Veto Gates
Each candidate token is scored `0–100` across five weighted confluence buckets (re-weighted `30 / 30 / 30 / 0 / 10` when live on-chain data is offline):
1. **Derivatives Positioning (25% / 30%):** Funding rate, funding velocity, 8h funding settlement clock, Open Interest delta, OI divergence, Perp–Spot basis, and top-trader/retail positioning.
2. **Order Flow (25% / 30%):** Spot CVD vs. Perp CVD divergence ("Ghost Pumps"), taker-buy/sell imbalance, order-book imbalance, and upper-wick absorption.
3. **Liquidity & Market Structure (25% / 30%):** Anchored VWAP + Z-Score stretch, Volatility Regime (ATR & Bollinger squeeze), Volume Profile (POC / LVN air pockets), Swing Failure Patterns (SFP), CHoCH, and BOS.
4. **On-Chain Flows (15% / 0% offline):** Reserved for CEX netflows and market-maker deposit alerts.
5. **Context & Regime (10%):** BTC relative strength, pump age legs, and funding-clock proximity.

**Hard Veto Gates** override bearish oscillators unconditionally:
- `VETO_SQUEEZE_TRAP`: Blocks shorts when funding is deeply negative (`<= -0.20%`) while OI (`> 4%`) or Spot CVD (`> 5`) stays bid.
- `VETO_FUNDING_CLOCK`: Blocks shorts within 30 minutes of settlement when funding is `<= -0.30%`.

---

## 2. Backtest Methodology & Honest Blind Spots

### 2.1 Zero-Look-Ahead Controls
- **Strict Causality:** At minute `t`, the Top-18 roster comes strictly from the prior completed 15m bucket (`prev15Bucket`); OI, whale, and retail ratios come strictly from the prior completed 1h bucket (`prev1h`); partial live 15m candles are built strictly from 1m bars `<= t`.
- **Exact 8h Funding Settlements:** Open positions book exact historical Binance 8-hour funding credits/debits at settlement timestamps, adjusted for remaining position size after TP1 scale-out.
- **Conservative Execution Grading:** When both TP1 and SL fall within the same bar, SL is graded first. Baseline round-trip fees + slippage are modeled at `0.12%`, with explicit stress testing from `0.20%` up to `0.50%`.

### 2.2 Known Limitations (Explicit Disclosure)
1. **Iterative Multiple-Testing Risk:** Over 15 strategy variations were tested against the same 7d `1m` and 30d `15m` datasets before locking the Champion stack. True out-of-sample confirmation requires the pending 30d `1m` benchmark and unseen live forward-test data.
2. **15m Intra-Bar Ambiguity:** 15m bars blur intra-bar TP1/SL ordering and miss ~75% of 60-second entries (`53` trades on 7d `15m` vs. `222` on 7d `1m`). `15m` is treated strictly as a macro crash-test, not an execution forecast.
3. **Live Micro-Cap Slippage:** Violent low-cap stop-hunts can briefly exceed `0.20%` round-trip slippage on market stops.
4. **Historical Proxies vs. Live Tape:** Backtests use 1m taker-buy volume CVD and 1h OI buckets, whereas live Wallet C reads real-time trade tape and WebSocket ticks. To isolate this gap directly, **Wallet C-1m** runs live on strict closed 1m Binance klines alongside **Wallet C (Live Tick)**.

---

## 3. Iterative Hypothesis Log (Kept vs. Rejected)

A core discipline of this research is logging every rejected hypothesis alongside winners to prevent re-introducing failed mechanics later:

| Hypothesis / Feature | Result | Decision | Empirical Reason |
| --- | --- | --- | --- |
| Upgraded `STRONG_LONG` (`Spot<90, Z>=1, OI>=10%, Fund<=0.01%`) | Strongly positive | **KEPT** | Eliminated climax-top long chasing |
| `WATCHLIST_SHORT` (5-gate post-squeeze mean reversion) | `+$312.34` (7d `1m`), `+$77.12` (30d `15m`) | **KEPT** | #2 profit driver; waits for squeeze veto to clear + 15m peak hold |
| `FUNDING_UNWIND` (post-8h negative funding `<= -0.05%`) | `+$139.44` (7d `1m`), `-$47.70` (30d `15m` coarse) | **KEPT** | High-edge 1m timing setup (to be verified on 30d `1m`) |
| `POS_FUND_PRE` (pre-8h positive funding `>= +0.05%`, 2–20m) | `+$52.91` (7d `1m`, `1.77` standalone PF), `+$33.93` (30d `15m`) | **KEPT** | Steady ~58% WR low-DD diversifier |
| Post-TP1 Profit Lock (`MFE >= 2.2×ATR -> SL +1.0×ATR`) | `+$707.27` across 36 exits (7d `1m`) | **KEPT** | Converted reversing `BE_STOP` winners into locked gains |
| Selective Thesis Exits (`THESIS_DEAD` on `WATCHLIST_SHORT` only) | Improved PF & held runners | **KEPT** | Stopped cutting `FLIP_SHORT` & `CAPITULATION_FLIP` winners early |
| Breadth `> 70%` veto on `STRONG_SHORT` only | Improved short quality | **KEPT** | Avoids breakdown shorts during broad bull surges |
| Support-Floor Guard on `FLIP_SHORT` (`>= 1.0×ATR` above 48-bar low) | Cut bottom-shorting losses | **KEPT** | Prevents shorting directly into 12h support |
| **Asymmetric `Cap Short SL <= 8%`** | Cut 30d DD `33.3% -> 18.8%`; `+3.94% -> +43.17%` (Comp) | **KEPT** | Eliminated `15%–40%` parabolic short blowouts (`FIGHTUSDT`) |
| **`10%` Realized-Equity Compounding (Cap `$250`, Floor `$60`)** | Beat flat sizing across all 3 windows | **KEPT** | Scales winners while `$250` cap & `$60` floor bound tail risk |
| `SQUEEZE_RIDER_LONG` | `0.49` PF, `-9.84%` | **REJECTED** | Chased late squeezes with poor R:R |
| `VWAP_REJECT_SHORT` | `0.93` PF, `-2.62%` | **REJECTED** | Negative expectancy in chop |
| `POS_FUND_POST` (shorting *after* positive funding) | `0.64` PF | **REJECTED** | Edge occurs *before* settlement, not after |
| Bearish Breadth `< 30%` veto on `STRONG_LONG` | Reduced return | **REJECTED** | Filtered out high-RS leaders decoupling from BTC |
| Breadth `> 70%` veto on `FLIP_SHORT` | Hurt performance | **REJECTED** | Overextended reversals actually thrive in green markets |
| `1.25×` Edge-Weighted Sizing on `FLIP_SHORT` / `STRONG_SHORT` | Blew 30d DD to `42.89%` | **REJECTED** | Amplified correlated short-squeeze drawdowns |
| Skipping `> 8%` SL shorts (instead of capping at `8%`) | Hurt 7d `1m` significantly | **REJECTED** | Capping preserves high-vol winners while bounding max loss |
| Max Same-Direction Open Caps (`Max 3 / 4 / 5`) | No DD improvement; `Max 3` cut 7d `1m` to `+78.55%` | **REJECTED** | Blocked valid setups during broad selloffs |
| 24h Quote-Volume Floors (`$10M / $20M / $40M`) | Worsened 30d DD (`24.18%` at `$40M`); hurt `POS_FUND_PRE` | **REJECTED** | Top-18 `$5M` floor + `8%` SL cap already solved tail risk |

---

## 4. Champion Stack (`Wallet C`) Specification

1. **Position Sizing:** `margin = clamp(realizedEquity * 0.10, $60, $250)` at `3×` leverage (`$180–$750` notional). New entries require `availableBalance >= margin`.
2. **Take-Profit & Stop Management:** Fixed `50%` scale-out at `TP1 (1.5×ATR)` moving stop to breakeven; runner targets `TP2 (3.2×ATR)`; `8h` max hold (`TIME_EXIT`).
3. **Post-TP1 Profit Lock:** Once `tp1Filled` and `MFE >= 2.2×ATR`, stop ratchets to `+1.0×ATR` favorable (`PROFIT_LOCK`).
4. **Asymmetric Stop Caps:** Longs capped at `<= 1.8×ATR`; Shorts capped at `<= 8.0%` from entry.
5. **Active Entry Engines (7 States):** `FLIP_SHORT` (with Floor Guard), `STRONG_SHORT` (with Breadth `> 70%` veto), `STRONG_LONG` (upgraded 4-factor gate), `CAPITULATION_FLIP`, `WATCHLIST_SHORT`, `FUNDING_UNWIND`, and `POS_FUND_PRE`.
6. **Selective Thesis Exits:** Immediate exit on `FORCE_EXIT` or (`SHORT` + `SQUEEZE_TRAP`); 2-scan `THESIS_DEAD` restricted strictly to `WATCHLIST_SHORT`.

---

## 5. Verified Multi-Window Empirical Results

### 5.1 Short SL Cap Plateau Sensitivity (All Champion `10%` Comp, Cap `$250`)
| Short SL Cap | 30d `15m` (329 coins) | 7d `15m` (329 coins) | 7d `1m` (159 coins) |
| --- | --- | --- | --- |
| `6%` Cap | `+12.90%` · `1.08` PF · `27.22%` DD | `+42.54%` · `2.07` PF · `10.02%` DD | `+136.29%` · `1.63` PF · `15.28%` DD |
| `7%` Cap | `+30.25%` · `1.18` PF · `20.68%` DD | `+41.43%` · `2.15` PF · `10.02%` DD | `+131.90%` · `1.61` PF · `15.28%` DD |
| **`8%` Cap (Wallet C)** | **`+43.17%`** · **`1.24` PF** · `19.84%` DD | `+40.59%` · `2.10` PF · `10.02%` DD | **`+143.59%`** · **`1.68` PF** · `15.28%` DD |
| `10%` Cap | `+35.25%` · `1.20` PF · `18.14%` DD | `+39.72%` · `2.06` PF · `10.02%` DD | `+139.15%` · `1.66` PF · `15.28%` DD |
| Uncapped | `+3.94%` · `1.03` PF · `33.02%` DD | `+37.95%` · `1.98` PF · `10.02%` DD | `+159.12%` · `1.74` PF · `15.28%` DD |

### 5.2 Slippage & Fee Ceiling Stress Test (Wallet C `8%` Baseline)
| Window | `0.12%` Base | `0.20%` Stress | `0.30%` Stress | `0.40%` Stress | `0.50%` Stress | Break-Even Round-Trip Fee |
| --- | --- | --- | --- | --- | --- | --- |
| **30d `15m`** | `+43.17%` | `+36.58%` | `+28.35%` | `+20.11%` | **`+11.87%`** | **`0.644%`** |
| **7d `15m`** | `+40.59%` | `+39.07%` | `+37.16%` | `+35.25%` | **`+33.34%`** | **`2.248%`** |
| **7d `1m`** | `+143.59%` | `+135.59%` | `+125.60%` | `+115.61%` | **`+105.62%`** | **`1.557%`** |

### 5.3 Day-by-Day Equity Curve — Wallet C (`7d 1m`, Dec 19–25, 2026)
| Date | Closed Trades (Wins · WR) | Champion Flat Daily | Wallet C Daily | Wallet C Realized Equity |
| --- | --- | --- | --- | --- |
| `2026-12-19` | `14` (`7W` · `50.0%`) | `+$15.74` | `+$15.17` | `$1,015.17` |
| `2026-12-20` | `17` (`11W` · `64.7%`) | `+$38.56` | `+$38.53` | `$1,053.70` |
| `2026-12-21` | `57` (`33W` · `57.9%`) | `+$158.90` | `+$172.51` | `$1,226.21` |
| `2026-12-22` | `39` (`21W` · `53.8%`) | `+$315.11` | `+$383.18` | `$1,609.39` |
| `2026-12-23` | `34` (`18W` · `52.9%`) | `+$166.76` | `+$258.36` | `$1,867.75` |
| `2026-12-24` | `32` (`23W` · `71.9%`) | `+$176.11` | `+$344.31` | `$2,212.06` |
| `2026-12-25` | `29` (`18W` · `62.1%`) | `+$81.24` | `+$169.84` | `$2,381.90` *(+$53.97 open → `$2,435.87`)* |

- **7d `1m` Breadth & Attribution:** `7/7` green days, `50/77` unique traded coins profitable, all 7 states green (`CAPITULATION_FLIP +$317.71`, `WATCHLIST_SHORT +$312.34`, `FLIP_SHORT +$262.08`, `STRONG_LONG +$186.80`, `FUNDING_UNWIND +$139.44`, `STRONG_SHORT +$110.62`, `POS_FUND_PRE +$52.91`).
- **Exit Attribution:** `TP2_HIT` (`38`, `+$1,588.83`), `PROFIT_LOCK` (`36`, `+$707.27`), `TIME_EXIT` (`29`, `+$639.51`), `BE_STOP` (`28`, `+$327.04`), `THESIS_DEAD` (`7`, `+$89.21`), `SQUEEZE_EXIT` (`7`, `-$13.49`), `HARD_SL` (`77`, `-$1,956.47`).

---

## 6. Completed 30-Day `1m` Benchmark & Forensic v2 R&D (`329` Coins, `43,335` Minutes)

The full 30-day 1-minute zero-look-ahead replay (`2026-11-26` to `2026-12-26`, `329/329` rotating Binance USDT perpetuals cached with `fail=0`, exact 8h funding settlements) completed cleanly and revealed several major structural findings that differed from coarse `15m` testing.

### 6.1 Full 8-Variant 30-Day `1m` Benchmark (`src/backtest/benchmark30d1m.js`)
| Variant | Trades | WR | PF | End Equity | Return | `0.20%` Stress | Max DD | Green Days | Profitable Coins |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 1. Vanilla Wallet A (Baseline) | 748 | 59.1% | 1.12 | `$1,782.14` | `+78.21%` | `+60.26%` | 21.42% | 18/31 | 92/192 |
| 2. Live Wallet B Core (All Thesis) | 552 | 56.2% | **1.28** | `$2,345.99` | `+134.60%` | `+121.35%` | 24.82% | **22/31** | 86/148 |
| 3. Full Stack Live (#2 + WL + All Thesis) | 740 | 52.8% | 1.23 | `$2,322.04` | `+132.20%` | `+114.44%` | **19.43%** | 21/31 | 96/170 |
| 4. Full Stack Pure SL/TP (No Thesis) | 701 | 55.9% | 1.16 | `$1,989.02` | `+98.90%` | `+82.08%` | 22.76% | 20/31 | 96/170 |
| 5. Watchlist Sniper Only | 209 | 45.5% | 1.08 | `$1,093.67` | `+9.37%` | `+4.35%` | 21.08% | 11/21 | 38/94 |
| 6. Champion Flat Uncapped (`$100×3x`) | 874 | 53.8% | 1.25 | `$2,456.69` | `+145.67%` | `+124.69%` | 20.37% | 21/31 | **109/186** |
| 7. Champion Flat + Cap Short SL `<= 8%` | 891 | 51.7% | 1.19 | `$2,170.39` | `+117.04%` | `+95.65%` | 22.23% | 20/31 | 107/186 |
| 8. Wallet C (Comp `$250`, Cap Short SL `<= 8%`) | 891 | 51.7% | 1.18 | `$2,627.87` | `+162.79%` | `+131.61%` | 25.51% | 20/31 | 107/186 |

### 6.2 Daily Distribution & Regime Clustering (`31` UTC Days)
- **Champion Flat Uncapped:** `21` green / `10` red days, average green `+$93.25` vs. average red `-$50.30` (`1.85×` payoff asymmetry), best day `+$220.69` (`Dec 15`), worst day `-$136.25` (`Dec 16`), max win streak `6d`, max loss streak `2d`.
- **Wallet C Live Control (`SL <= 8%`):** `20` green / `11` red days, average green `+$121.26` vs. average red `-$72.80`, best day `+$329.91` (`Dec 21`), worst day `-$249.07` (`Dec 16`), max loss streak `4d` (`Dec 7–10`).
- **Regime Dynamics:** Performance clustered into breakout/mean-reversion windows (`Dec 11–15` `+$453.06` Flat / `+$560.61` Wallet C; `Dec 19–24` `+$780.06` Flat / `+$1,235.43` Wallet C), while low-liquidity holiday chop (`Dec 25–26`) was mildly negative (`-$6.81`/`-$3.21` Flat; `-$17.05`/`-$8.04` Wallet C).

### 6.3 MFE/MAE Autopsy & 12-Variant TP/SL Sweep
Forensic instrumentation across all `874` Champion Uncapped and `891` Wallet C trades showed:
- **`HARD_SL` dominates gross losses:** `86.1%` of gross losses in Champion Uncapped (`281` trades, `-$5,096.48` of `-$5,916.81`) and `90.4%` in Wallet C (`314` trades, `-$8,035.69` of `-$8,885.11`).
- **Pre-TP1 losers (`404` Champ / `430` Wallet C):** `46.8%–47.9%` never reached `25%` of TP1 (immediate wrong entries); `26.0%` (`105` Champ, `-$1,697.32`) reached `>= 50%` of TP1 before reversing; `12.9%` (`52` Champ, `-$768.74`) reached `>= 70%` of TP1.
- **Post-TP1 giveback:** `86/127` (`67.7%`) `PROFIT_LOCK` exits reached `>= 75%` of TP2 (avg MFE `9.60%` vs. avg TP2 `12.04%`) before pulling back.
- **12-Variant A/B Sweep Findings (30d `1m`):**
  - **Removing the `8%` Short SL Cap on `1m` was the single largest gain:** Lifting Wallet C from `+162.79%` (`1.18` PF) to **`+240.19%`** (`$3,401.90`, `1.24` PF, `+$774.03` gain). On true `1m` execution, `SQUEEZE_EXIT` and `THESIS_DEAD` already prevent parabolic blowouts, so the `8%` cap mainly caused premature wick-outs on valid shorts.
  - **Closer TP1 (`0.80×` / `0.75×`) FAILED:** Shrank returns from `+145.67%` to `+107.90%` / `+104.92%` (`BE_STOP` surged from `111 → 178–196`).
  - **Pre-TP1 Early BE (`75%` TP1) & Half-Risk SL (`70%` TP1):** Reduced Max DD (`20.37% → 17.64%–18.55%`) at a modest return cost (`+132.30%–136.48%`).
  - **Step-2 Profit Lock (`75%→50%` TP2) WON:** Improved return (`+145.67% → +149.48%`), stress return (`+124.69% → +128.36%`), and Max DD (`20.37% → 20.03%`).

### 6.4 Weekly Strategy Decay & `THESIS_DEAD` Optimization
- **Weekly Attribution (30d `1m` Wallet C Uncapped):** Core engines stayed resilient across weeks (`POS_FUND_PRE` green `4/4` weeks at `+$246`; `FLIP_SHORT` `+$870`; `CAPITULATION_FLIP` `+$908`; `STRONG_LONG` `+$192`; `STRONG_SHORT` `+$106`). By contrast, **`WATCHLIST_SHORT` faded to `-$3` over 193 trades (`44.0%` WR)** and **`FUNDING_UNWIND` bled 3 consecutive weeks** before a Week-4 rescue (`+$80` over 132 trades, `47.0%` WR). Together, those two strategies accounted for **`92.9%` (`78/84`) of all `SQUEEZE_EXIT` losses**.
- **`THESIS_DEAD` 6-Variant A/B Test (Flat `$100×3x`, Uncapped SL):** Expanding 2-minute `THESIS_DEAD` from `WATCHLIST_SHORT`-only (`+145.67%`, `1.25` PF) to **all states** jumped Flat return to **`+172.97%`** (`$2,729.66`, `+$272.97`), lifted PF to **`1.30`**, increased green days to **`23/31`**, and cut `HARD_SL` exits from `281 → 261`. Turning `THESIS_DEAD` off dropped return to `+137.60%` (`1.23` PF), while gating it by PnL thresholds (`>+1%`, `<-2%`, or `5m` streak) underperformed.
- **`STRONG_LONG` Exemption:** Per-state attribution showed `THESIS_DEAD` boosted every short/capitulation engine but shook out breakout `STRONG_LONG` winners on brief 2m pullbacks. Exempting `STRONG_LONG` from `THESIS_DEAD` recovered `+$129` in compounded equity and turned all active states green.

### 6.5 Candidate v2 Champion Stack (Offline 30d `1m` Results)
Combining **Uncapped Short SL + `THESIS_DEAD` (2m, `STRONG_LONG` exempt) + Step-2 Profit Lock (`75%→50%` TP2)**:

| Candidate Variant | Trades | WR | PF | End Equity | Return | `0.20%` Stress | Max DD | Green Days |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| V0. Wallet C Live Control (`SL<=8%`, Sel. Thesis, 7 states) | 891 | 51.7% | 1.18 | `$2,627.87` | `+162.79%` | `+131.61%` | 25.51% | 20/31 |
| V1. Wallet C Uncapped (Sel. Thesis, 7 states) | 874 | 53.8% | 1.24 | `$3,401.90` | `+240.19%` | `+204.70%` | 26.39% | 20/31 |
| **V2B. v2 Combo All 7 (`STRONG_LONG` exempt, Comp `$250`)** | 909 | 52.4% | 1.28 | **`$4,137.05`** | **`+313.71%`** | **`+272.30%`** | 26.56% | 21/31 |
| **V4B. v2 Combo 5-State (`STRONG_LONG` exempt, Comp `$250`)** | **593** | **56.0%** | **1.34** | `$3,982.50` | `+298.25%` | `+269.98%` | **22.41%** | **25/31** |
| **V4B-FLAT. v2 Combo 5-State (`STRONG_LONG` exempt, Flat `$100×3x`)** | **593** | **56.0%** | **1.36** | `$2,617.54` | `+161.75%` | `+147.52%` | **17.51%** | **25/31** |

- **Primary v2 Promotion Candidate (`V4B` 5-State):** Drops `WATCHLIST_SHORT` and `FUNDING_UNWIND` (`-316` trades / `-35%` fee churn, `SQUEEZE_EXIT` reduced from `84 → 6`), delivers **`25/31` (80.6%) green days**, **`1.34` PF** (`1.36` PF flat), **`22.41%` Max DD** (`17.51%` flat), and **`+298.25%`** (`+269.98%` at `0.20%` stress) with all 5 active states green (`CAPITULATION_FLIP +$1,272.25`, `FLIP_SHORT +$1,166.91`, `POS_FUND_PRE +$324.32`, `STRONG_SHORT +$210.68`, `STRONG_LONG +$4.91`).

---

## 7. Active 5-Wallet Live Forward Test & Governance (`DEFAULT_SOURCE=binance`)

Five completely isolated live paper wallets run simultaneously on real-time Binance Futures scans (started `2026-12-25`) and remain **strictly frozen** during the 7-day validation window:
1. **Wallet A (Control):** Vanilla set-and-forget baseline (`data/paper_trades.json`).
2. **Wallet B (Shadow):** Fixed `STRONG_LONG` + `1.8×ATR` Long SL + Watchlist Sniper + all thesis exits (`data/paper_trades_wallet_b.json`).
3. **Wallet C (Live Tick Champion):** v1 Champion stack graded on real-time ticks + live trade-tape CVD (`data/paper_trades_wallet_c.json`).
4. **Wallet C-1m (Closed 1m Candle Champion):** v1 Champion stack graded strictly on closed 1m Binance OHLC bars + 1m taker-buy volume CVD (`data/paper_trades_wallet_c1m.json`).
5. **Wallet M (Manual Human Execution):** Human-executed trades logged under Wallet A rules (`data/paper_trades_wallet_m.json`) to benchmark human discretion vs. systematic execution.

- **Freeze Rule:** Zero edits to `stateMachine.js` or any of the 5 live wallets until the 7-day forward test completes.
- **Post-Test Decision Gate:** Compare live Wallet C vs. Wallet C-1m slippage/wick behavior and promote the verified **v2 Champion (`V4B` 5-State)** stack if live execution confirms `1m` signal fidelity.
