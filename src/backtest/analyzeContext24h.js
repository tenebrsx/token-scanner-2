import fs from 'fs';

const tape = JSON.parse(fs.readFileSync('/tmp/tape_90d_context24h.json', 'utf8'));
console.log(`Loaded ${tape.length} trades. Sample dir=${tape[0].dir}, usd=${tape[0].usd}, vol24hM=${tape[0].vol24hM}`);

function stats(arr, label) {
  const n = arr.length;
  if (!n) return { label, n: 0, wr: 0, pf: 0, net: 0, m: [0, 0, 0], posM: 0 };
  let w = 0, gp = 0, gl = 0;
  const m = [0, 0, 0], mn = [0, 0, 0];
  for (const t of arr) {
    const p = t.usd;
    if (p > 0) { w++; gp += p; } else gl += Math.abs(p);
    m[t.month - 1] += p;
    mn[t.month - 1]++;
  }
  const net = gp - gl;
  const pf = gl > 0 ? gp / gl : gp > 0 ? 99 : 0;
  const wr = (w / n) * 100;
  const posM = m.filter(x => x > 0).length;
  console.log(
    `  ${label.padEnd(46)} | ${String(n).padStart(4)}t | WR ${wr.toFixed(1).padStart(5)}% | PF ${pf.toFixed(2).padStart(4)} | Net ${net >= 0 ? '+' : '-'}$${Math.abs(net).toFixed(0).padStart(5)} | M1:${m[0] >= 0 ? '+' : '-'}$${Math.abs(m[0]).toFixed(0).padStart(4)}(${String(mn[0]).padStart(3)}) M2:${m[1] >= 0 ? '+' : '-'}$${Math.abs(m[1]).toFixed(0).padStart(4)}(${String(mn[1]).padStart(3)}) M3:${m[2] >= 0 ? '+' : '-'}$${Math.abs(m[2]).toFixed(0).padStart(4)}(${String(mn[2]).padStart(3)}) [${posM}/3]`
  );
  return { label, n, wr, pf, net, m, posM };
}

const longs = tape.filter(t => t.dir === 'LONG');
const shorts = tape.filter(t => t.dir === 'SHORT');

console.log('\n=== 1. LONGS (CAPITULATION_FLIP) — CLEAN STRUCTURAL 24H CONTEXT ===');
stats(longs, 'All Longs');
stats(longs.filter(t => t.ddFrom24hHighPct >= 25), 'Longs: ddFrom24hHigh >= 25%');
stats(longs.filter(t => t.ddFrom24hHighPct >= 30), 'Longs: ddFrom24hHigh >= 30%');
stats(longs.filter(t => t.ddFrom24hHighPct >= 35), 'Longs: ddFrom24hHigh >= 35%');
stats(longs.filter(t => t.ddFrom24hHighPct >= 30 && t.vol24hM >= 50), 'Longs: dd>=30% & Vol>=50M');
stats(longs.filter(t => t.ddFrom24hHighPct >= 30 && t.vol24hM >= 100), 'Longs: dd>=30% & Vol>=100M');
stats(longs.filter(t => t.ddFrom24hHighPct >= 35 && t.vol24hM >= 50), 'Longs: dd>=35% & Vol>=50M');
stats(longs.filter(t => t.ddFrom24hHighPct >= 35 && t.vol24hM >= 100), 'Longs: dd>=35% & Vol>=100M');
stats(longs.filter(t => t.ddFrom24hHighPct >= 30 && t.atrPct >= 2.0), 'Longs: dd>=30% & ATR>=2%');
stats(longs.filter(t => t.ddFrom24hHighPct >= 35 && t.atrPct >= 2.0), 'Longs: dd>=35% & ATR>=2%');
stats(longs.filter(t => t.change24hPct <= -15), 'Longs: change24h <= -15%');
stats(longs.filter(t => t.change24hPct <= -20), 'Longs: change24h <= -20%');
stats(longs.filter(t => t.oiChange24hPct <= -15), 'Longs: OI24h <= -15% (flushed)');

console.log('\n=== 2. SHORTS — BREADTH, WHALE & 24H CHANGE BUCKETS ===');
stats(shorts.filter(t => t.breadthGreenPct < 20), 'Shorts: BreadthGreen < 20% (bloodbath)');
stats(shorts.filter(t => t.breadthGreenPct >= 20 && t.breadthGreenPct < 50), 'Shorts: BreadthGreen 20-50%');
stats(shorts.filter(t => t.breadthGreenPct >= 50), 'Shorts: BreadthGreen >= 50% (risk-on)');
stats(shorts.filter(t => t.whaleChange24h < -0.1), 'Shorts: WhaleShift24h < -0.1 (whales selling)');
stats(shorts.filter(t => t.whaleChange24h >= -0.1 && t.whaleChange24h <= 0.1), 'Shorts: WhaleShift24h flat');
stats(shorts.filter(t => t.whaleChange24h > 0.1), 'Shorts: WhaleShift24h > +0.1 (whales buying)');
stats(shorts.filter(t => t.change24hPct < 0), 'Shorts: change24h < 0% (already red)');
stats(shorts.filter(t => t.change24hPct >= 0 && t.change24hPct < 15), 'Shorts: change24h 0..+15%');
stats(shorts.filter(t => t.change24hPct >= 15 && t.change24hPct < 40), 'Shorts: change24h +15..+40%');
stats(shorts.filter(t => t.change24hPct >= 40), 'Shorts: change24h >= +40% (parabolic)');
stats(shorts.filter(t => t.oiChange4hPct < 0), 'Shorts: OI4h < 0% (unwinding)');
stats(shorts.filter(t => t.oiChange4hPct >= 0 && t.oiChange4hPct < 5), 'Shorts: OI4h 0..+5%');
stats(shorts.filter(t => t.oiChange4hPct >= 5), 'Shorts: OI4h >= +5% (expanding)');
stats(shorts.filter(t => t.btcRange24hPct < 3.5), 'Shorts: BTC 24hRange < 3.5% (calm)');
stats(shorts.filter(t => t.btcRange24hPct >= 3.5 && t.btcRange24hPct < 6), 'Shorts: BTC 24hRange 3.5-6%');
stats(shorts.filter(t => t.btcRange24hPct >= 6), 'Shorts: BTC 24hRange >= 6% (vol shock)');

console.log('\n=== 3. SHORTS — STRUCTURAL COMBINATIONS (ECONOMICALLY GROUNDED) ===');
stats(shorts.filter(t => t.btc7dPct > -8), 'S-0: BTC7d > -8%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.oiChange24hPct < 20), 'S-1: BTC7d>-8% & OI24h<+20%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.oiChange24hPct < 10), 'S-2: BTC7d>-8% & OI24h<+10%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.retailChange24h >= 0), 'S-3: BTC7d>-8% & RetailShift>=0');
stats(shorts.filter(t => t.btc7dPct > -8 && t.retailChange24h >= 3), 'S-4: BTC7d>-8% & RetailShift>=+3%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.retailPct >= 70), 'S-5: BTC7d>-8% & Retail>=70%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.posIn24hRange < 80 && t.oiChange24hPct < 20), 'S-6: BTC7d>-8% & Pos<80% & OI24h<20%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.posIn24hRange < 50 && t.oiChange24hPct < 20), 'S-7: BTC7d>-8% & Pos<50% & OI24h<20%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.posIn24hRange < 80 && t.retailChange24h >= 0 && t.oiChange24hPct < 20), 'S-8: BTC7d>-8 & Pos<80 & RetSh>=0 & OI24<20');
stats(shorts.filter(t => t.btc7dPct > -8 && t.retailPct >= 65 && t.oiChange24hPct < 20), 'S-9: BTC7d>-8% & Ret>=65% & OI24<20%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.retailPct >= 65 && t.posIn24hRange < 80), 'S-10: BTC7d>-8% & Ret>=65% & Pos<80%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.atrPct >= 2.5 && t.oiChange24hPct < 20), 'S-11: BTC7d>-8% & ATR>=2.5% & OI24<20%');
stats(shorts.filter(t => t.btc7dPct > -8 && t.atrPct >= 2.5 && t.retailChange24h >= 0), 'S-12: BTC7d>-8% & ATR>=2.5% & RetSh>=0');
stats(shorts.filter(t => t.btc7dPct > -8 && t.oiChangePct < 2 && (t.retailPct >= 70 || (t.fundingRatePct >= 0.05 && t.oiChangePct < 0) || t.posIn24hRange < 35)), 'S-13: BTC7d>-8 & OI1h<2 & (Ret>=70|F+OI-|P<35)');
stats(shorts.filter(t => t.btc7dPct > -8 && t.oiChange24hPct < 20 && (t.retailPct >= 68 || t.retailChange24h >= 3 || t.posIn24hRange < 35)), 'S-14: BTC7d>-8 & OI24<20 & (Ret>=68|Sh>=3|P<35)');
stats(shorts.filter(t => t.btc7dPct > -8 && t.oiChangePct < 2 && t.oiChange24hPct < 20 && t.retailChange24h >= -2 && t.posIn24hRange < 80), 'S-15: BTC7d>-8 & OI1h<2 & OI24<20 & Sh>=-2 & P<80');

console.log('\n=== 4. COMBINED LONG + SHORT PORTFOLIOS (FLAT $300 NOTIONAL) ===');
const longCap30 = t => t.dir === 'LONG' && t.ddFrom24hHighPct >= 30;
const longCap35 = t => t.dir === 'LONG' && t.ddFrom24hHighPct >= 35;
const shortC1 = t => t.dir === 'SHORT' && t.btc7dPct > -8 && t.oiChange24hPct < 20 && t.posIn24hRange < 80 && t.retailChange24h >= 0;
const shortC2 = t => t.dir === 'SHORT' && t.btc7dPct > -8 && t.oiChange24hPct < 15 && t.posIn24hRange < 80 && (t.retailPct >= 65 || t.retailChange24h >= 2);
const shortC3 = t => t.dir === 'SHORT' && t.btc7dPct > -8 && t.oiChangePct < 2 && t.oiChange24hPct < 20 && t.posIn24hRange < 75 && t.atrPct >= 2.0;
const shortC4 = t => t.dir === 'SHORT' && t.btc7dPct > -8 && t.oiChangePct < 2 && (t.retailPct >= 70 || (t.posIn24hRange < 35 && t.oiChange24hPct < 15) || (t.fundingRatePct >= 0.05 && t.oiChangePct < 0));

stats(tape.filter(t => longCap30(t) || shortC1(t)), 'Port 1: Long(dd>=30) + ShortC1');
stats(tape.filter(t => longCap35(t) || shortC1(t)), 'Port 2: Long(dd>=35) + ShortC1');
stats(tape.filter(t => longCap30(t) || shortC2(t)), 'Port 3: Long(dd>=30) + ShortC2');
stats(tape.filter(t => longCap35(t) || shortC2(t)), 'Port 4: Long(dd>=35) + ShortC2');
stats(tape.filter(t => longCap30(t) || shortC3(t)), 'Port 5: Long(dd>=30) + ShortC3');
stats(tape.filter(t => longCap30(t) || shortC4(t)), 'Port 6: Long(dd>=30) + ShortC4');
stats(tape.filter(t => longCap35(t) || shortC4(t)), 'Port 7: Long(dd>=35) + ShortC4');
