import fs from 'fs';

const tape = JSON.parse(fs.readFileSync('/tmp/tape_90d_context24h.json', 'utf8'));
const core5 = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP', 'FUNDING_UNWIND', 'POS_FUND_PRE']);
const tapeE = tape.filter(t => core5.has(t.state));

function bucketReport(title, arr, groups) {
  console.log(`\n=== ${title} (n=${arr.length}) ===`);
  for (const [label, fn] of groups) {
    const sub = arr.filter(fn);
    if (!sub.length) continue;
    let w = 0, gp = 0, gl = 0;
    const m = [0, 0, 0];
    for (const t of sub) {
      if (t.usd > 0) { w++; gp += t.usd; } else gl += Math.abs(t.usd);
      m[t.month - 1] += t.usd;
    }
    const net = gp - gl;
    const pf = gl > 0 ? gp / gl : 99;
    const avgW = w ? gp / w : 0;
    const avgL = (sub.length - w) ? gl / (sub.length - w) : 0;
    console.log(
      `  ${label.padEnd(32)} | ${String(sub.length).padStart(4)}t | WR ${(w/sub.length*100).toFixed(1).padStart(5)}% | PF ${pf.toFixed(2).padStart(4)} | AvgW +$${avgW.toFixed(1).padStart(5)} AvgL -$${avgL.toFixed(1).padStart(5)} | Net ${net>=0?'+':'-'}$${Math.abs(net).toFixed(0).padStart(6)} | M1:${m[0]>=0?'+':'-'}$${Math.abs(m[0]).toFixed(0).padStart(4)} M2:${m[1]>=0?'+':'-'}$${Math.abs(m[1]).toFixed(0).padStart(4)} M3:${m[2]>=0?'+':'-'}$${Math.abs(m[2]).toFixed(0).padStart(4)}`
    );
  }
}

console.log('*** WALLET D UNIVERSE (ALL 7 STATES — FLAT $300 NOTIONAL) ***');
bucketReport('1. BY EXIT REASON (WHERE DOES THE MONEY GO?)', tape, [
  ['HARD_SL (stopped out)', t => t.exitReason === 'HARD_SL'],
  ['BE_STOP (hit TP1 -> BE)', t => t.exitReason === 'BE_STOP'],
  ['PROFIT_LOCK (PL1)', t => t.exitReason === 'PROFIT_LOCK'],
  ['PROFIT_LOCK_2 (PL2)', t => t.exitReason === 'PROFIT_LOCK_2'],
  ['TP2_HIT', t => t.exitReason === 'TP2_HIT'],
  ['TIME_EXIT (8h hold)', t => t.exitReason === 'TIME_EXIT']
]);

bucketReport('2. BY STATE (WHICH STATES BLEED?)', tape, [
  ['WATCHLIST_SHORT', t => t.state === 'WATCHLIST_SHORT'],
  ['FLIP_SHORT', t => t.state === 'FLIP_SHORT'],
  ['CAPITULATION_FLIP (LONG)', t => t.state === 'CAPITULATION_FLIP'],
  ['FUNDING_UNWIND', t => t.state === 'FUNDING_UNWIND'],
  ['POS_FUND_PRE', t => t.state === 'POS_FUND_PRE'],
  ['STRONG_SHORT', t => t.state === 'STRONG_SHORT'],
  ['STRONG_LONG', t => t.state === 'STRONG_LONG']
]);

bucketReport('3. BY SL DISTANCE % (EXECUTION STOP WIDTH)', tape, [
  ['SL < 2.0% (hyper tight)', t => t.slDistPct < 2.0],
  ['SL 2.0 - 3.5%', t => t.slDistPct >= 2.0 && t.slDistPct < 3.5],
  ['SL 3.5 - 5.5%', t => t.slDistPct >= 3.5 && t.slDistPct < 5.5],
  ['SL 5.5 - 8.5%', t => t.slDistPct >= 5.5 && t.slDistPct < 8.5],
  ['SL 8.5 - 12%', t => t.slDistPct >= 8.5 && t.slDistPct < 12.0],
  ['SL >= 12% (catastrophic)', t => t.slDistPct >= 12.0]
]);

bucketReport('4. BY HOLD DURATION (FAST STOP-OUTS VS RUNNERS)', tape, [
  ['< 15 mins (instant stop)', t => (t.closeTs - t.openTs) < 15 * 60_000],
  ['15 - 60 mins', t => (t.closeTs - t.openTs) >= 15 * 60_000 && (t.closeTs - t.openTs) < 60 * 60_000],
  ['1 - 3 hours', t => (t.closeTs - t.openTs) >= 60 * 60_000 && (t.closeTs - t.openTs) < 180 * 60_000],
  ['3 - 7.9 hours', t => (t.closeTs - t.openTs) >= 180 * 60_000 && (t.closeTs - t.openTs) < 475 * 60_000],
  ['8h TIME_EXIT', t => t.exitReason === 'TIME_EXIT']
]);

bucketReport('5. DEAD / FLAT COINS (ATR % & VOL SURGE)', tape, [
  ['DEAD: ATR < 1.5%', t => t.atrPct < 1.5],
  ['LOW:  ATR 1.5 - 2.5%', t => t.atrPct >= 1.5 && t.atrPct < 2.5],
  ['MID:  ATR 2.5 - 4.0%', t => t.atrPct >= 2.5 && t.atrPct < 4.0],
  ['HOT:  ATR >= 4.0%', t => t.atrPct >= 4.0],
  ['DEAD VOL: 4hSurge < 0.7x', t => t.volSurge4h < 0.7],
  ['ACTIVE VOL: 4hSurge >= 0.7x', t => t.volSurge4h >= 0.7]
]);

bucketReport('6. WALLET E CORE-5 ONLY — BY EXIT REASON', tapeE, [
  ['HARD_SL', t => t.exitReason === 'HARD_SL'],
  ['BE_STOP', t => t.exitReason === 'BE_STOP'],
  ['PROFIT_LOCK / PL2', t => t.exitReason === 'PROFIT_LOCK' || t.exitReason === 'PROFIT_LOCK_2'],
  ['TP2_HIT', t => t.exitReason === 'TP2_HIT'],
  ['TIME_EXIT', t => t.exitReason === 'TIME_EXIT']
]);

bucketReport('7. WALLET E CORE-5 ONLY — BY SL DISTANCE %', tapeE, [
  ['SL < 3.0%', t => t.slDistPct < 3.0],
  ['SL 3.0 - 6.0%', t => t.slDistPct >= 3.0 && t.slDistPct < 6.0],
  ['SL 6.0 - 10.0%', t => t.slDistPct >= 6.0 && t.slDistPct < 10.0],
  ['SL >= 10.0%', t => t.slDistPct >= 10.0]
]);

// Top 10 biggest single-trade losses in Wallet D & E
const worst20 = [...tape].sort((a, b) => a.usd - b.usd).slice(0, 15);
console.log('\n=== 8. TOP 15 BIGGEST SINGLE-TRADE LOSSES (FLAT $300 NOTIONAL) ===');
for (const t of worst20) {
  const mins = Math.round((t.closeTs - t.openTs) / 60_000);
  console.log(`  M${t.month} ${t.sym.padEnd(14)} ${t.state.padEnd(17)} ${t.dir.padEnd(5)} | $${t.usd.toFixed(1).padStart(6)} (${t.netPct.toFixed(1)}%) | SL:${t.slDistPct.toFixed(1)}% ATR:${t.atrPct.toFixed(1)}% | ${mins}m ${t.exitReason} | chg24:${t.change24hPct.toFixed(0)}% oi1h:${t.oiChangePct.toFixed(1)}%`);
}
