/**
 * TANK STEP 2: COIN-AGNOSTIC ML ENTRY & ACTIVE-EXIT TRAINER (STRICTLY Jan–Apr 2026)
 *
 * - Reads ONLY /tmp/tank_4m_dataset.json (Jan–Apr 2026, 271 entries, 10,569 5m trade-path snaps).
 * - Zero symbol/ticker features (100% scale-free ATR/ratio/Z-score chart geometry).
 * - Uses 4-Fold Leave-One-Month-Out Purged Cross-Validation (24h purge gap at month boundaries)
 *   grouped by tradeId so no trade's 5m snapshots ever split across train and val!
 * - Trains regularized L2 Logistic Regression for:
 *     1) Entry Meta-Model: P(win | pre-entry chart geometry)
 *     2) Active-Exit Hazard Model: P(eventually lose | live 5m open-trade graph state)
 * - Saves frozen weights to /tmp/tank_4m_weights.json.
 */
import fs from 'node:fs/promises';

const PURGE_MS = 24 * 3_600_000;

function sigmoid(z) {
  if (z > 30) return 1;
  if (z < -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

function fitStandardizer(X) {
  const d = X[0].length;
  const mean = new Array(d).fill(0);
  const std = new Array(d).fill(0);
  for (const row of X) for (let j = 0; j < d; j++) mean[j] += row[j];
  for (let j = 0; j < d; j++) mean[j] /= X.length;
  for (const row of X) for (let j = 0; j < d; j++) std[j] += (row[j] - mean[j]) ** 2;
  for (let j = 0; j < d; j++) std[j] = Math.sqrt(std[j] / X.length) || 1;
  return { mean, std };
}

function transformX(X, { mean, std }) {
  return X.map((row) => row.map((v, j) => Math.max(-4, Math.min(4, (v - mean[j]) / std[j]))));
}

function trainLogisticL2(Xraw, y, { lr = 0.08, epochs = 500, l2 = 1.5, weights = null } = {}) {
  const scaler = fitStandardizer(Xraw);
  const X = transformX(Xraw, scaler);
  const n = X.length, d = X[0].length;
  const w = new Array(d).fill(0);
  let b = 0;
  const sw = weights || new Array(n).fill(1);
  const wSum = sw.reduce((a, v) => a + v, 0);

  for (let ep = 0; ep < epochs; ep++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      const xi = X[i];
      for (let j = 0; j < d; j++) z += w[j] * xi[j];
      const err = (sigmoid(z) - y[i]) * sw[i];
      gb += err;
      for (let j = 0; j < d; j++) gw[j] += err * xi[j];
    }
    b -= lr * (gb / wSum);
    for (let j = 0; j < d; j++) {
      w[j] -= lr * ((gw[j] / wSum) + (l2 / n) * w[j]);
    }
  }
  return { scaler, w, b };
}

function predictOne(model, xRaw) {
  const { scaler, w, b } = model;
  let z = b;
  for (let j = 0; j < w.length; j++) {
    const s = Math.max(-4, Math.min(4, (xRaw[j] - scaler.mean[j]) / scaler.std[j]));
    z += w[j] * s;
  }
  return sigmoid(z);
}

function computeAuc(probs, labels) {
  const pairs = probs.map((p, i) => ({ p, y: labels[i] })).sort((a, b) => b.p - a.p);
  let pos = 0, neg = 0;
  for (const r of pairs) if (r.y === 1) pos++; else neg++;
  if (pos === 0 || neg === 0) return 0.5;
  let tp = 0, fp = 0, prevTp = 0, prevFp = 0, auc = 0;
  for (const r of pairs) {
    if (r.y === 1) tp++; else fp++;
    auc += (fp - prevFp) * (tp + prevTp) / 2;
    prevTp = tp; prevFp = fp;
  }
  return auc / (pos * neg);
}

const ENTRY_FEATS = [
  'bbWidthPct', 'atrPct', 'spike1mRatio', 'distVwapAtr', 'distEma20Atr',
  'bodyPct', 'rejectWickPct', 'rsi14', 'cvd5mSigned', 'cvd15mSigned',
  'oiChange1h', 'btc4hSigned', 'btc24hSigned', 'slDistPct',
  'isWatchlist', 'isPbLong'
];

const EXIT_FEATS = [
  'mins', 'curPnlAtr', 'curR', 'mfeAtr', 'maeAtr', 'givebackAtr',
  'signedCvd', 'liveAtrRatio', 'structCloseAgainst', 'distToSlR',
  'btc1hSigned', 'btc4hSigned', 'isShort'
];

async function main() {
  const data = JSON.parse(await fs.readFile('/tmp/tank_4m_dataset.json', 'utf8'));
  const { entryRows, pathRows } = data;
  const months = ['2026-01', '2026-02', '2026-03', '2026-04'];

  console.log(`=== TANK STEP 2: COIN-AGNOSTIC PURGED 4-FOLD CV (Jan–Apr 2026 ONLY) ===`);
  console.log(`Dataset: ${entryRows.length} entries | ${pathRows.length} live 5m trade-path snapshots\n`);

  // --- 1. ENTRY META-MODEL: P(win | pre-entry chart geometry) ---
  const entryOofP = [], entryOofY = [], entryOofRet = [];
  for (const valM of months) {
    const valRows = entryRows.filter((r) => r.chunk === valM);
    const minValTs = Math.min(...valRows.map((r) => r.entryTs));
    const maxValTs = Math.max(...valRows.map((r) => r.exitTs));
    const trRows = entryRows.filter((r) =>
      r.chunk !== valM && (r.exitTs < minValTs - PURGE_MS || r.entryTs > maxValTs + PURGE_MS)
    );
    const Xtr = trRows.map((r) => ENTRY_FEATS.map((k) => r.features[k] ?? 0));
    const ytr = trRows.map((r) => r.isWin);
    const mdl = trainLogisticL2(Xtr, ytr, { lr: 0.08, epochs: 600, l2: 6.0 });
    const vp = valRows.map((r) => predictOne(mdl, ENTRY_FEATS.map((k) => r.features[k] ?? 0)));
    const vy = valRows.map((r) => r.isWin);
    console.log(`  [Entry CV] Val ${valM} (n=${valRows.length}, tr=${trRows.length}): OOF AUC = ${computeAuc(vp, vy).toFixed(3)}`);
    for (let i = 0; i < valRows.length; i++) {
      entryOofP.push(vp[i]); entryOofY.push(vy[i]); entryOofRet.push(valRows[i].netPct);
    }
  }
  console.log(`  --> ENTRY MODEL OVERALL PURGED OOF AUC = ${computeAuc(entryOofP, entryOofY).toFixed(3)}`);
  for (const th of [0.35, 0.42, 0.48, 0.52, 0.56]) {
    const kept = entryOofP.map((p, i) => ({ p, y: entryOofY[i], r: entryOofRet[i] })).filter((x) => x.p >= th);
    const wr = kept.length ? kept.filter((x) => x.y === 1).length / kept.length * 100 : 0;
    const gw = kept.filter((x) => x.r > 0).reduce((a, x) => a + x.r, 0);
    const gl = Math.abs(kept.filter((x) => x.r <= 0).reduce((a, x) => a + x.r, 0));
    console.log(`      Gate P(win)>=${th.toFixed(2)}: ${String(kept.length).padStart(3)}/${entryOofP.length}t kept | OOF WR ${wr.toFixed(1)}% | OOF RawPF ${(gl > 0 ? gw / gl : 0).toFixed(2)}`);
  }

  // Fit final frozen Entry Model on all 4 months (strong L2=8.0 to prevent overfitting)
  const finalEntryModel = trainLogisticL2(
    entryRows.map((r) => ENTRY_FEATS.map((k) => r.features[k] ?? 0)),
    entryRows.map((r) => r.isWin),
    { lr: 0.08, epochs: 600, l2: 8.0 }
  );
  console.log(`\n  Top Entry Feature Weights (standardized, positive = higher win prob):`);
  ENTRY_FEATS.map((k, i) => ({ k, w: finalEntryModel.w[i] }))
    .sort((a, b) => Math.abs(b.w) - Math.abs(a.w))
    .slice(0, 8)
    .forEach((x) => console.log(`    ${x.k.padEnd(16)}: ${x.w >= 0 ? '+' : ''}${x.w.toFixed(3)}`));

  // --- 2. ACTIVE-EXIT HAZARD MODEL: P(eventually lose | live 5m open-trade state) ---
  // Group-weighted so long trades don't dominate short trades (weight = 1 / snapsPerTrade)
  const snapCounts = new Map();
  for (const s of pathRows) snapCounts.set(s.tradeId, (snapCounts.get(s.tradeId) || 0) + 1);

  console.log(`\n--- ACTIVE-EXIT HAZARD MODEL (Predicting P(lose) on live 5m chart snapshots) ---`);
  const exitOofP = [], exitOofY = [];
  for (const valM of months) {
    const valRows = pathRows.filter((r) => r.chunk === valM);
    const minValTs = Math.min(...valRows.map((r) => r.ts));
    const maxValTs = Math.max(...valRows.map((r) => r.ts));
    const trRows = pathRows.filter((r) =>
      r.chunk !== valM && (r.ts < minValTs - PURGE_MS || r.ts > maxValTs + PURGE_MS)
    );
    const Xtr = trRows.map((r) => EXIT_FEATS.map((k) => r[k] ?? 0));
    const ytr = trRows.map((r) => (r.finalWin === 0 ? 1 : 0)); // 1 = WILL LOSE
    const wtr = trRows.map((r) => 1 / (snapCounts.get(r.tradeId) || 1));
    const mdl = trainLogisticL2(Xtr, ytr, { lr: 0.12, epochs: 700, l2: 10.0, weights: wtr });
    const vp = valRows.map((r) => predictOne(mdl, EXIT_FEATS.map((k) => r[k] ?? 0)));
    const vy = valRows.map((r) => (r.finalWin === 0 ? 1 : 0));
    console.log(`  [Exit CV]  Val ${valM} (snaps=${valRows.length}): OOF AUC = ${computeAuc(vp, vy).toFixed(3)}`);
    for (let i = 0; i < valRows.length; i++) { exitOofP.push(vp[i]); exitOofY.push(vy[i]); }
  }
  console.log(`  --> ACTIVE-EXIT MODEL OVERALL PURGED OOF AUC = ${computeAuc(exitOofP, exitOofY).toFixed(3)}`);
  for (const th of [0.65, 0.72, 0.78, 0.84]) {
    const flagged = exitOofP.map((p, i) => ({ p, y: exitOofY[i] })).filter((x) => x.p >= th);
    const prec = flagged.length ? flagged.filter((x) => x.y === 1).length / flagged.length * 100 : 0;
    console.log(`      Hazard P(lose)>=${th.toFixed(2)}: ${String(flagged.length).padStart(4)} snaps | Precision (truly a loser) = ${prec.toFixed(1)}%`);
  }

  const finalExitModel = trainLogisticL2(
    pathRows.map((r) => EXIT_FEATS.map((k) => r[k] ?? 0)),
    pathRows.map((r) => (r.finalWin === 0 ? 1 : 0)),
    { lr: 0.12, epochs: 700, l2: 12.0, weights: pathRows.map((r) => 1 / (snapCounts.get(r.tradeId) || 1)) }
  );
  console.log(`\n  Top Active-Exit Hazard Weights (standardized, positive = higher P(lose) / EXIT NOW):`);
  EXIT_FEATS.map((k, i) => ({ k, w: finalExitModel.w[i] }))
    .sort((a, b) => Math.abs(b.w) - Math.abs(a.w))
    .slice(0, 8)
    .forEach((x) => console.log(`    ${x.k.padEnd(18)}: ${x.w >= 0 ? '+' : ''}${x.w.toFixed(3)}`));

  await fs.writeFile('/tmp/tank_4m_weights.json', JSON.stringify({
    trainedWindow: '2026-01..2026-04',
    entryFeats: ENTRY_FEATS,
    entryModel: finalEntryModel,
    exitFeats: EXIT_FEATS,
    exitModel: finalExitModel
  }, null, 2));
  console.log(`\nFrozen 4-month ML weights saved to /tmp/tank_4m_weights.json.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
