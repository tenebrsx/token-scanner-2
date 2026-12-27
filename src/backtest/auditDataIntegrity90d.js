/**
 * Ruthless Data Integrity & Live-Parity Audit for /tmp/token_scanner_90d
 * Checks:
 *  1. Roster date bounds, BTC price trajectory, symbol counts
 *  2. 1m klines (chunks_v2/c1..c3): missing files, bar gaps, malformed OHLC, >40% 1m glitch candles, taker_buy_vol sanity
 *  3. 1m vs 15m cross-alignment (exact high/low/close match on sampled 15m buckets)
 *  4. metrics90d/ coverage (real oi1h, whale1h, retail1h coverage vs fallback)
 *  5. funding/ coverage across all roster symbols
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = '/tmp/token_scanner_90d';

async function main() {
  const roster = JSON.parse(await fs.readFile(path.join(BASE, 'roster_90d.json'), 'utf8'));
  const btc15 = JSON.parse(await fs.readFile(path.join(BASE, 'klines15m', 'BTCUSDT.json'), 'utf8'));
  const allSyms = new Set([...(roster.chunkSymbols[0] || []), ...(roster.chunkSymbols[1] || []), ...(roster.chunkSymbols[2] || [])]);

  console.log(`=== 1. ROSTER & BTC TIMELINE ===`);
  console.log(`Start: ${new Date(roster.startTs).toISOString()} | End: ${new Date(roster.endTs).toISOString()} | Days: ${((roster.endTs - roster.startTs) / 86400_000).toFixed(2)}`);
  console.log(`Unique roster symbols: ${allSyms.size} (C1:${roster.chunkSymbols[0]?.length}, C2:${roster.chunkSymbols[1]?.length}, C3:${roster.chunkSymbols[2]?.length})`);
  const btcInWin = btc15.filter((b) => b[0] >= roster.startTs && b[0] <= roster.endTs);
  let btcGaps = 0;
  for (let i = 1; i < btcInWin.length; i++) if (btcInWin[i][0] - btcInWin[i - 1][0] !== 900_000) btcGaps++;
  console.log(`BTC 15m bars in window: ${btcInWin.length} (expected ~8641) | Gaps: ${btcGaps} | Open: $${btcInWin[0]?.[1]} -> Close: $${btcInWin[btcInWin.length - 1]?.[4]}`);

  console.log(`\n=== 2. 1M KLINES INTEGRITY (chunks_v2/c1..c3) ===`);
  let totalFiles = 0, missingFiles = 0, totalBars = 0, totalGaps = 0, maxGapMins = 0;
  let malformedOhlc = 0, extremeSpikes = 0, zeroVolBars = 0, badTakerVol = 0;
  const spikeSamples = [];
  const gapCoins = [];

  for (let c = 0; c < 3; c++) {
    const syms = roster.chunkSymbols[c] || [];
    for (const sym of syms) {
      const p = path.join(BASE, 'chunks_v2', `c${c + 1}`, `${sym}.json`);
      let bars;
      try { bars = JSON.parse(await fs.readFile(p, 'utf8')); } catch { missingFiles++; continue; }
      totalFiles++;
      totalBars += bars.length;
      let coinGaps = 0;
      for (let i = 0; i < bars.length; i++) {
        const [ts, o, h, l, cl, v, tbv] = bars[i];
        if (!(o > 0 && h > 0 && l > 0 && cl > 0) || h < l || h < Math.max(o, cl) - 1e-12 || l > Math.min(o, cl) + 1e-12) malformedOhlc++;
        if (v === 0) zeroVolBars++;
        if (tbv < 0 || tbv > v * 1.001) badTakerVol++;
        const barRangePct = ((h - l) / Math.max(1e-12, o)) * 100;
        if (barRangePct > 40) {
          extremeSpikes++;
          if (spikeSamples.length < 8) spikeSamples.push(`c${c + 1} ${sym} ${new Date(ts).toISOString()} O:${o} H:${h} L:${l} C:${cl} (${barRangePct.toFixed(1)}%)`);
        }
        if (i > 0) {
          const dt = ts - bars[i - 1][0];
          if (dt !== 60_000) {
            totalGaps++; coinGaps++;
            const mins = Math.round(dt / 60_000);
            if (mins > maxGapMins) maxGapMins = mins;
          }
        }
      }
      if (coinGaps > 5) gapCoins.push(`c${c + 1}:${sym}(${coinGaps} gaps, ${bars.length} bars)`);
    }
  }
  console.log(`Files checked: ${totalFiles} | Missing: ${missingFiles} | Total 1m bars: ${totalBars.toLocaleString()}`);
  console.log(`Malformed OHLC: ${malformedOhlc} | Bad taker_buy_vol (>vol or <0): ${badTakerVol} | Zero-vol bars: ${zeroVolBars} (${((zeroVolBars / Math.max(1, totalBars)) * 100).toFixed(3)}%)`);
  console.log(`Time gaps (!=60s): ${totalGaps} | Max gap: ${maxGapMins} mins | Coins w/ >5 gaps: ${gapCoins.length} ${gapCoins.slice(0, 6).join(', ')}`);
  console.log(`Extreme 1m candles (>40% range): ${extremeSpikes}`);
  for (const s of spikeSamples) console.log(`  Spike: ${s}`);

  console.log(`\n=== 3. 1M vs 15M CROSS-ALIGNMENT CHECK (20 SAMPLED COINS) ===`);
  let bucketsChecked = 0, closeMatches = 0, highLowMatches = 0, maxCloseDiffPct = 0;
  const sampleSyms = [...allSyms].slice(0, 20);
  for (const sym of sampleSyms) {
    let b15, b1;
    try {
      b15 = JSON.parse(await fs.readFile(path.join(BASE, 'klines15m', `${sym}.json`), 'utf8'));
      b1 = JSON.parse(await fs.readFile(path.join(BASE, 'chunks_v2', 'c1', `${sym}.json`), 'utf8'));
    } catch { continue; }
    const m1 = new Map(b1.map((x) => [x[0], x]));
    for (let i = 100; i < b15.length && i < 120; i++) {
      const [t15, o15, h15, l15, c15] = b15[i];
      let hi = -Infinity, lo = Infinity, lastC = null, cnt = 0;
      for (let m = 0; m < 15; m++) {
        const bar = m1.get(t15 + m * 60_000);
        if (!bar) continue;
        cnt++;
        if (bar[2] > hi) hi = bar[2];
        if (bar[3] < lo) lo = bar[3];
        lastC = bar[4];
      }
      if (cnt === 15) {
        bucketsChecked++;
        const cDiff = Math.abs(lastC - c15) / Math.max(1e-12, c15) * 100;
        if (cDiff > maxCloseDiffPct) maxCloseDiffPct = cDiff;
        if (cDiff < 0.001) closeMatches++;
        if (Math.abs(hi - h15) / Math.max(1e-12, h15) < 0.0001 && Math.abs(lo - l15) / Math.max(1e-12, l15) < 0.0001) highLowMatches++;
      }
    }
  }
  console.log(`15m buckets verified against 1m rollups: ${bucketsChecked} | Exact Close match: ${closeMatches}/${bucketsChecked} | Exact High+Low match: ${highLowMatches}/${bucketsChecked} | Max Close diff: ${maxCloseDiffPct.toFixed(5)}%`);

  console.log(`\n=== 4. METRICS90D (REAL OI / WHALE / RETAIL) & FUNDING COVERAGE ===`);
  let oiFiles = 0, oiWithData = 0, whaleWithData = 0, retailWithData = 0, fundFiles = 0, fundWithData = 0;
  let totalOiHours = 0;
  for (const sym of allSyms) {
    try {
      const m = JSON.parse(await fs.readFile(path.join(BASE, 'metrics90d', `${sym}.json`), 'utf8'));
      oiFiles++;
      const oKeys = Object.keys(m.oi1h || {}).length;
      const wKeys = Object.keys(m.whale1h || {}).length;
      const rKeys = Object.keys(m.retail1h || {}).length;
      if (oKeys > 100) { oiWithData++; totalOiHours += oKeys; }
      if (wKeys > 100) whaleWithData++;
      if (rKeys > 100) retailWithData++;
    } catch {}
    try {
      const f = JSON.parse(await fs.readFile(path.join(BASE, 'funding', `${sym}.json`), 'utf8'));
      fundFiles++;
      if (Array.isArray(f) && f.length > 20) fundWithData++;
    } catch {}
  }
  console.log(`metrics90d files: ${oiFiles}/${allSyms.size} | Real OI (>100h): ${oiWithData}/${allSyms.size} (avg ${(totalOiHours / Math.max(1, oiWithData)).toFixed(0)}h/coin of ~2160h)`);
  console.log(`Real Whale L/S (>100h): ${whaleWithData}/${allSyms.size} | Real Retail L/S (>100h): ${retailWithData}/${allSyms.size}`);
  console.log(`Funding files: ${fundFiles}/${allSyms.size} | Valid funding (>20 settlements): ${fundWithData}/${allSyms.size}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
