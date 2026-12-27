/**
 * Background Downloader: H1 2026 (Jan 1 – Jun 29, 2026) — Binance Vision 15m, Funding, OI/Whale/Retail, 1m
 * Saves into /tmp/token_scanner_2026_h1/ (6 monthly 1m chunks: 2026-01 .. 2026-06)
 * so we have the ENTIRE YEAR of 2026 (Jan 1 – Dec 26, 2026) cached locally for true 12-month testing!
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { CONFIG } from '../config.js';

const BASE_DIR = '/tmp/token_scanner_2026_h1';
const ROSTER_PATH = path.join(BASE_DIR, 'roster_h1.json');
const KLINES_15M_DIR = path.join(BASE_DIR, 'klines15m');
const FUNDING_DIR = path.join(BASE_DIR, 'funding');
const METRICS_DIR = path.join(BASE_DIR, 'metrics_h1');
const CHUNKS_DIR = path.join(BASE_DIR, 'chunks_1m');

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const H1_START_TS = Date.parse('2026-01-01T00:00:00.000Z');
const H1_END_TS = Date.parse('2026-06-29T18:00:00.000Z');
const WARMUP_START_TS = Date.parse('2025-12-30T00:00:00.000Z');
const TOP_UNIVERSE_CANDIDATES = 180;
const VISION_HOST = ['https:', '', 'data.binance.vision'].join('/');

function unzipSingleFileToString(buf) {
  if (!buf || buf.length < 22) return null;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return null;
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) return null;
  const method = buf.readUInt16LE(cdOffset + 10);
  const compSize = buf.readUInt32LE(cdOffset + 20);
  const localOffset = buf.readUInt32LE(cdOffset + 42);
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const compSlice = buf.subarray(dataStart, dataStart + compSize);
  if (method === 0) return compSlice.toString('utf8');
  if (method === 8) return zlib.inflateRawSync(compSlice).toString('utf8');
  return null;
}

async function fetchVisionCsv(relPath, retries = 3) {
  const url = `${VISION_HOST}/${relPath}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.status === 404) return null;
      if (!res.ok) {
        if (attempt < retries) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        return null;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return unzipSingleFileToString(buf);
    } catch {
      if (attempt < retries) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
  return null;
}

async function fetchJson(url, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try { const res = await fetch(url, { signal: controller.signal }); if (res.ok) return await res.json(); }
    catch {} finally { clearTimeout(timer); }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
  return null;
}

async function fileSize(p) { try { return (await fs.stat(p)).size; } catch { return 0; } }

function listUtcDates(startMs, endMs) {
  const out = [];
  const d = new Date(startMs);
  d.setUTCHours(0, 0, 0, 0);
  while (d.getTime() <= endMs) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

async function main() {
  const t0 = Date.now();
  await fs.mkdir(KLINES_15M_DIR, { recursive: true });
  await fs.mkdir(FUNDING_DIR, { recursive: true });
  await fs.mkdir(METRICS_DIR, { recursive: true });
  await fs.mkdir(CHUNKS_DIR, { recursive: true });

  const fBase = CONFIG.endpoints.binanceFuturesBase;
  const [exInfo, tickers] = await Promise.all([
    fetchJson(`${fBase}/exchangeInfo`),
    fetchJson(`${fBase}/ticker/24hr`)
  ]);
  const tradingSet = new Set(
    (exInfo?.symbols || [])
      .filter((s) => s.status === 'TRADING' && s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT')
      .map((s) => s.symbol)
  );
  const candidates = (tickers || [])
    .filter((t) => tradingSet.has(t.symbol))
    .sort((a, b) => Number(b.quoteVolume || 0) - Number(a.quoteVolume || 0))
    .slice(0, TOP_UNIVERSE_CANDIDATES)
    .map((t) => t.symbol);
  if (!candidates.includes('BTCUSDT')) candidates.unshift('BTCUSDT');

  const yms15 = ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'];
  console.log(`[H1 2026 Stage 1] Downloading 15m klines + funding (${yms15.join(', ')}) for ${candidates.length} coins...`);

  let idx = 0, done = 0;
  const w1 = async () => {
    while (idx < candidates.length) {
      const sym = candidates[idx++];
      const kPath = path.join(KLINES_15M_DIR, `${sym}.json`);
      const fPath = path.join(FUNDING_DIR, `${sym}.json`);
      if (await fileSize(kPath) < 3000) {
        const barMap = new Map();
        for (const ym of yms15) {
          const csv = await fetchVisionCsv(`data/futures/um/monthly/klines/${sym}/15m/${sym}-15m-${ym}.zip`);
          if (!csv) continue;
          const lines = csv.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line || line[0] === 'o') continue;
            const c = line.split(',');
            if (c.length < 8) continue;
            const t = Number(c[0]);
            if (!Number.isFinite(t) || t < WARMUP_START_TS || t > H1_END_TS + 15 * 60_000) continue;
            barMap.set(t, [t, Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4]), Number(c[5]), Number(c[7])]);
          }
        }
        const bars = [...barMap.values()].sort((a, b) => a[0] - b[0]);
        if (bars.length >= 200) await fs.writeFile(kPath, JSON.stringify(bars), 'utf8');
      }
      if (await fileSize(fPath) < 20) {
        const fundMap = new Map();
        for (const ym of yms15) {
          const csv = await fetchVisionCsv(`data/futures/um/monthly/fundingRate/${sym}/${sym}-fundingRate-${ym}.zip`);
          if (!csv) continue;
          const lines = csv.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line || line[0] === 'c') continue;
            const c = line.split(',');
            if (c.length < 3) continue;
            const t = Number(c[0]);
            const rate = Number(c[2]);
            if (!Number.isFinite(t) || !Number.isFinite(rate) || t < WARMUP_START_TS || t > H1_END_TS + 15 * 60_000) continue;
            fundMap.set(t, { time: t, rate });
          }
        }
        const fund = [...fundMap.values()].sort((a, b) => a.time - b.time);
        await fs.writeFile(fPath, JSON.stringify(fund), 'utf8');
      }
      done++;
      if (done % 30 === 0 || done === candidates.length) {
        console.log(`  H1 15m+funding: ${done}/${candidates.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
      }
    }
  };
  await Promise.all(Array.from({ length: 12 }, () => w1()));

  // Build H1 2026 Roster (6 monthly chunks: 2026-01 .. 2026-06)
  const timeline15 = [];
  for (let t = H1_START_TS; t <= H1_END_TS; t += 900_000) timeline15.push(t);
  const btcBars = JSON.parse(await fs.readFile(path.join(KLINES_15M_DIR, 'BTCUSDT.json'), 'utf8'));
  const btcIdx = new Map(btcBars.map((b, i) => [b[0], i]));
  const btcChange24hByTime = {}, btcChange1hByTime = {};
  for (const t of timeline15) {
    const bi = btcIdx.get(t);
    if (bi !== undefined && bi >= 96) {
      btcChange24hByTime[t] = Number((((btcBars[bi][4] - btcBars[bi - 96][4]) / btcBars[bi - 96][4]) * 100).toFixed(2));
      btcChange1hByTime[t] = Number((((btcBars[bi][4] - btcBars[bi - 4][4]) / btcBars[bi - 4][4]) * 100).toFixed(2));
    }
  }
  const metricsByBucket = new Map();
  for (const t of timeline15) metricsByBucket.set(t, []);
  for (const sym of candidates) {
    if (sym === 'BTCUSDT') continue;
    const kPath = path.join(KLINES_15M_DIR, `${sym}.json`);
    if (await fileSize(kPath) < 3000) continue;
    const bars = JSON.parse(await fs.readFile(kPath, 'utf8'));
    const volPref = new Float64Array(bars.length + 1);
    for (let i = 0; i < bars.length; i++) volPref[i + 1] = volPref[i] + bars[i][6];
    for (let i = 96; i < bars.length; i++) {
      const t = bars[i][0];
      const arr = metricsByBucket.get(t);
      if (!arr) continue;
      if (volPref[i + 1] - volPref[i - 95] < 5_000_000) continue;
      const chg24 = Math.abs(((bars[i][4] - bars[i - 96][4]) / bars[i - 96][4]) * 100);
      arr.push({ sym, score: chg24 });
    }
  }
  const rosterByTime = {};
  const months = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'];
  const monthSymbols = Object.fromEntries(months.map((m) => [m, new Set()]));
  for (const t of timeline15) {
    const arr = metricsByBucket.get(t);
    arr.sort((a, b) => b.score - a.score);
    const top18 = arr.slice(0, 18).map((x) => x.sym);
    rosterByTime[t] = top18;
    const ym = new Date(t).toISOString().slice(0, 7);
    if (monthSymbols[ym]) for (const s of top18) monthSymbols[ym].add(s);
  }
  const allSyms = [...new Set(Object.values(monthSymbols).flatMap((s) => [...s]))].sort();
  await fs.writeFile(ROSTER_PATH, JSON.stringify({
    startTs: H1_START_TS, endTs: H1_END_TS, btcChange24hByTime, btcChange1hByTime, rosterByTime,
    monthSymbols: Object.fromEntries(months.map((m) => [m, [...monthSymbols[m]].sort()]))
  }), 'utf8');
  console.log(`[H1 2026 Stage 1] Roster ready! ${allSyms.length} unique coins across Jan-Jun 2026.`);

  // Stage 2: Download 1h OI/Whale/Retail metrics (Jan 1 - Jun 29, 2026)
  const dates = listUtcDates(H1_START_TS - DAY_MS, H1_END_TS);
  const missingMet = [];
  for (const sym of allSyms) if (await fileSize(path.join(METRICS_DIR, `${sym}.json`)) < 200) missingMet.push(sym);
  if (missingMet.length) {
    console.log(`[H1 2026 Stage 2] Downloading daily OI/Whale/Retail metrics for ${missingMet.length} coins (${dates.length} days)...`);
    let si = 0, sd = 0;
    const sw = async () => {
      while (si < missingMet.length) {
        const sym = missingMet[si++];
        const oi1h = {}, whale1h = {}, retail1h = {};
        let di = 0;
        const dw = async () => {
          while (di < dates.length) {
            const dStr = dates[di++];
            const csv = await fetchVisionCsv(`data/futures/um/daily/metrics/${sym}/${sym}-metrics-${dStr}.zip`);
            if (!csv) continue;
            const lines = csv.split('\n');
            const hourLatest = new Map();
            for (let i = 1; i < lines.length; i++) {
              const line = lines[i]; if (!line) continue;
              const c = line.split(','); if (c.length < 7) continue;
              const ms = Date.parse(c[0].replace(' ', 'T') + 'Z');
              if (!Number.isFinite(ms)) continue;
              const h = Math.floor(ms / HOUR_MS) * HOUR_MS;
              if ((hourLatest.get(h) || -1) > ms) continue;
              hourLatest.set(h, ms);
              const oiVal = Number(c[3]), whaleR = Number(c[5]), globR = Number(c[6]);
              if (Number.isFinite(oiVal) && oiVal > 0) oi1h[h] = Math.round(oiVal);
              if (Number.isFinite(whaleR) && whaleR > 0) whale1h[h] = Number(whaleR.toFixed(4));
              if (Number.isFinite(globR) && globR > 0) retail1h[h] = Number(((globR / (1 + globR)) * 100).toFixed(2));
            }
          }
        };
        await Promise.all(Array.from({ length: 8 }, () => dw()));
        await fs.writeFile(path.join(METRICS_DIR, `${sym}.json`), JSON.stringify({ oi1h, whale1h, retail1h }), 'utf8');
        sd++;
        if (sd % 20 === 0 || sd === missingMet.length) {
          console.log(`  H1 Metrics: ${sd}/${missingMet.length} (${sym}, ${Object.keys(oi1h).length}h OI)`);
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, () => sw()));
  }

  // Stage 3: Download 1m monthly ZIPs compressed (.json.gz to stay disk-safe ~1.5 GB total!)
  for (const ym of months) {
    const mDir = path.join(CHUNKS_DIR, ym);
    await fs.mkdir(mDir, { recursive: true });
    const syms = [...monthSymbols[ym]].sort();
    const missing = [];
    for (const sym of syms) if (await fileSize(path.join(mDir, `${sym}.json.gz`)) < 1000) missing.push(sym);
    if (!missing.length) { console.log(`[H1 2026 Stage 3] ${ym} already cached (${syms.length} coins).`); continue; }
    console.log(`[H1 2026 Stage 3] Downloading ${ym} 1m klines (gzipped) for ${missing.length} coins...`);
    let mi = 0, md = 0;
    const mw = async () => {
      while (mi < missing.length) {
        const sym = missing[mi++];
        const csv = await fetchVisionCsv(`data/futures/um/monthly/klines/${sym}/1m/${sym}-1m-${ym}.zip`);
        if (csv) {
          const bars = [];
          const lines = csv.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line || line[0] === 'o') continue;
            const c = line.split(',');
            if (c.length < 10) continue;
            const t = Number(c[0]);
            if (!Number.isFinite(t)) continue;
            bars.push([t, Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4]), Number(c[5]), Number(c[9])]);
          }
          if (bars.length >= 500) {
            const gz = zlib.gzipSync(JSON.stringify(bars));
            await fs.writeFile(path.join(mDir, `${sym}.json.gz`), gz);
          }
        }
        md++;
        if (md % 25 === 0 || md === missing.length) console.log(`  ${ym} 1m: ${md}/${missing.length} (${sym})`);
      }
    };
    await Promise.all(Array.from({ length: 10 }, () => mw()));
  }

  console.log(`\n=== FULL H1 2026 (Jan-Jun) DOWNLOAD COMPLETE in ${((Date.now() - t0) / 60_000).toFixed(1)} min! ===`);
}

main().catch((e) => { console.error(e); process.exit(1); });
