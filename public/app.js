let currentSource = 'mexc';
let activeFilter = 'ALL';
let lastPayload = null;
let selectedSymbol = null;
let refreshTimer = null;

const $ = (id) => document.getElementById(id);

function fmtUsd(n) {
  if (!n) return '$0';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${n}`;
}

function fmtPrice(p) {
  if (p == null) return '—';
  if (p >= 100) return `$${Number(p).toFixed(2)}`;
  if (p >= 1) return `$${Number(p).toFixed(4)}`;
  return `$${Number(p).toPrecision(5)}`;
}

async function fetchScan(force = false) {
  $('refreshBtn').textContent = 'Scanning…';
  $('refreshBtn').disabled = true;
  try {
    const res = await fetch(`/api/scan?source=${currentSource}&force=${force ? 1 : 0}`);
    const data = await res.json();
    lastPayload = data;

    // Warning banner if fallback occurred
    const banner = $('warningBanner');
    if (data.warning) {
      banner.textContent = data.warning;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    $('scanMeta').textContent = `Source: ${data.source.toUpperCase()} · ${data.totalScanned} tokens · Updated ${new Date(data.scannedAt).toLocaleTimeString()}`;

    renderFilters(data);
    renderTable(data);

    // Auto-select first token if none selected
    if (!selectedSymbol && data.tokens.length) {
      selectedSymbol = data.tokens[0].symbol;
    }
    const sel = data.tokens.find((t) => t.symbol === selectedSymbol) || data.tokens[0];
    if (sel) {
      selectedSymbol = sel.symbol;
      renderInspector(sel);
    }
  } catch (err) {
    $('scannerBody').innerHTML = `<tr><td colspan="8" class="empty-cell neg">Scan error: ${err.message}</td></tr>`;
  } finally {
    $('refreshBtn').textContent = 'Scan Now';
    $('refreshBtn').disabled = false;
  }
}

function renderFilters(data) {
  const counts = data.stateCounts || {};
  const pills = [
    { code: 'ALL', label: `All (${data.totalScanned})` },
    { code: 'SQUEEZE_TRAP', label: `Squeeze Trap (${counts.SQUEEZE_TRAP || 0})` },
    { code: 'STRONG_SHORT', label: `Strong Short (${counts.STRONG_SHORT || 0})` },
    { code: 'FLIP_SHORT', label: `Flip Short (${counts.FLIP_SHORT || 0})` },
    { code: 'NEAR_EXHAUSTION', label: `Exhaustion (${counts.NEAR_EXHAUSTION || 0})` },
    { code: 'STRONG_LONG', label: `Strong Long (${counts.STRONG_LONG || 0})` },
    { code: 'HOLD_TRAIL', label: `Hold (${counts.HOLD_TRAIL || 0})` },
    { code: 'CAPITULATION_FLIP', label: `Capitulation (${counts.CAPITULATION_FLIP || 0})` },
    { code: 'CHOP_NO_TRADE', label: `Chop (${counts.CHOP_NO_TRADE || 0})` }
  ];

  $('stateFilters').innerHTML = pills
    .map(
      (p) =>
        `<button class="pill ${activeFilter === p.code ? 'active' : ''}" data-filter="${p.code}">${p.label}</button>`
    )
    .join('');

  $('stateFilters').querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter;
      renderFilters(lastPayload);
      renderTable(lastPayload);
    });
  });
}

function renderTable(data) {
  const tokens =
    activeFilter === 'ALL'
      ? data.tokens
      : data.tokens.filter((t) => t.state.code === activeFilter);

  if (!tokens.length) {
    $('scannerBody').innerHTML = `<tr><td colspan="8" class="empty-cell">No tokens currently in this state.</td></tr>`;
    return;
  }

  $('scannerBody').innerHTML = tokens
    .map((t) => {
      const m = t.metrics;
      const chgCls = t.change24hPct >= 0 ? 'pos' : 'neg';
      const fundCls = m.fundingRatePct <= -0.2 ? 'warn' : m.fundingRatePct >= 0.05 ? 'neg' : '';
      const spotCls = m.spotCvdSlope >= 6 ? 'pos' : m.spotCvdSlope <= -6 ? 'neg' : '';
      const perpCls = m.perpCvdSlope >= 6 ? 'pos' : m.perpCvdSlope <= -6 ? 'neg' : '';
      const zCls = m.zScore >= 2.3 ? 'neg' : m.zScore <= -2.3 ? 'pos' : '';
      const vetoHtml = t.vetoes.length
        ? `<div><span class="veto-chip">HARD VETO: NO SHORT</span></div>`
        : '';

      return `
        <tr data-sym="${t.symbol}" class="${t.symbol === selectedSymbol ? 'selected' : ''}">
          <td>
            <div class="sym">${t.symbol}</div>
            <div class="sub-val">${fmtPrice(t.price)} · Vol ${fmtUsd(t.quoteVolume24h)}</div>
          </td>
          <td>
            <span class="badge badge-${t.state.color}">${t.state.label}</span>
            ${vetoHtml}
          </td>
          <td>
            <div class="score-wrap">
              <strong>${t.convictionScore}</strong>
              <div class="score-bar"><div class="score-fill" style="width:${t.convictionScore}%"></div></div>
            </div>
            <div class="sub-val">L:${t.longScore} / S:${t.shortScore}</div>
          </td>
          <td class="${chgCls}">${t.change24hPct > 0 ? '+' : ''}${t.change24hPct}%</td>
          <td>
            <div class="${fundCls}">${m.fundingRatePct > 0 ? '+' : ''}${m.fundingRatePct}%</div>
            <div class="sub-val">${m.fundingClock.minsRemaining}m to settle${m.fundingClock.inSnipeWindow ? ' ⚡' : ''}</div>
          </td>
          <td>
            <div>Spot: <span class="${spotCls}">${m.spotCvdSlope > 0 ? '+' : ''}${m.spotCvdSlope}</span></div>
            <div class="sub-val">Perp: <span class="${perpCls}">${m.perpCvdSlope > 0 ? '+' : ''}${m.perpCvdSlope}</span></div>
          </td>
          <td>
            <div class="${zCls}">${m.zScore > 0 ? '+' : ''}${m.zScore}σ</div>
            <div class="sub-val">VWAP ${fmtPrice(m.vwap)}</div>
          </td>
          <td>
            <div>OI Δ ${m.oiChangePct > 0 ? '+' : ''}${m.oiChangePct}%</div>
            <div class="sub-val">${t.quadrant.code.replace(/_/g, ' ')}</div>
          </td>
        </tr>
      `;
    })
    .join('');

  $('scannerBody').querySelectorAll('tr[data-sym]').forEach((row) => {
    row.addEventListener('click', () => {
      selectedSymbol = row.dataset.sym;
      renderTable(lastPayload);
      const token = lastPayload.tokens.find((x) => x.symbol === selectedSymbol);
      if (token) renderInspector(token);
    });
  });
}

function renderInspector(t) {
  const m = t.metrics;
  const p = t.tradePlan;

  const vetoBlock = t.vetoes.length
    ? t.vetoes
        .map(
          (v) => `<div class="veto-box"><strong>HARD VETO (${v.blocks} BLOCKED):</strong> ${v.reason}</div>`
        )
        .join('')
    : '';

  const w = t.effectiveWeights || { derivatives: 25, orderFlow: 25, liquidityStructure: 25, onChainFlows: 15, context: 10 };
  const layers = [
    [`Derivatives (${w.derivatives}%)`, t.layerScores.derivatives],
    [`Order Flow (${w.orderFlow}%)`, t.layerScores.orderFlow],
    [`Structure/Liq (${w.liquidityStructure}%)`, t.layerScores.liquidityStructure],
    [w.onChainFlows ? `On-Chain (${w.onChainFlows}%)` : 'On-Chain (Offline)', t.layerScores.onChainFlows],
    [`Context (${w.context}%)`, t.layerScores.context]
  ];

  const rulesHtml = t.triggeredRules.length
    ? `<ul class="rules-list">${t.triggeredRules.map((r) => `<li>${r}</li>`).join('')}</ul>`
    : `<p class="muted" style="margin:0">No special alpha triggers active — baseline positioning only.</p>`;

  $('inspectorPanel').innerHTML = `
    <div class="ins-header">
      <div>
        <h2 class="ins-title">${t.symbol} <span class="sub-val">${t.exchange}</span></h2>
        <div class="sub-val">${fmtPrice(t.price)} · RSI(14) ${m.rsi14} · Regime: ${m.volRegime.regime.replace(/_/g, ' ')}</div>
      </div>
      <span class="badge badge-${t.state.color}">${t.state.label}</span>
    </div>

    ${vetoBlock}

    <div class="card">
      <h4>Active Read & Action</h4>
      <p style="margin:0 0 6px;font-weight:600">${t.state.action}</p>
      <p class="muted" style="margin:0">${t.state.summary}</p>
    </div>

    <div class="card">
      <h4>Weighted Conviction Breakdown (${t.convictionScore}/100 · ${t.confidenceTier.replace('_', ' ')})</h4>
      ${layers
        .map(
          ([name, val]) => `
        <div class="layer-row">
          <span>${name}</span>
          <div class="layer-bar"><div class="layer-fill" style="width:${val}%"></div></div>
          <strong>${val}</strong>
        </div>`
        )
        .join('')}
    </div>

    <div class="card">
      <h4>Triggered IF → THEN Signals</h4>
      ${rulesHtml}
    </div>

    <div class="card">
      <h4>Set-and-Forget Trade Plan (${p.direction})</h4>
      <div class="plan-grid">
        <div class="kv"><div class="k">Entry Zone</div><div class="v">${fmtPrice(p.entryZone)}</div></div>
        <div class="kv"><div class="k">Hard Stop-Loss</div><div class="v neg">${fmtPrice(p.stopLoss)}</div></div>
        <div class="kv"><div class="k">TP 1 (VWAP / Target)</div><div class="v pos">${fmtPrice(p.tp1)}</div></div>
        <div class="kv"><div class="k">TP 2 (POC / Extension)</div><div class="v pos">${fmtPrice(p.tp2)}</div></div>
      </div>
      <div class="sub-val" style="margin-top:8px">
        ${p.rrRatio ? `Est. Risk: ${p.riskPct}% · R:R ${p.rrRatio}x · ` : ''}${p.leverageCap}
      </div>
    </div>

    <div class="card">
      <h4>Microstructure & Liquidity Snapshot</h4>
      <div class="plan-grid">
        <div class="kv"><div class="k">Quadrant</div><div class="v" style="font-size:11.5px">${t.quadrant.code.replace(/_/g, ' ')}</div></div>
        <div class="kv"><div class="k">Perp–Spot Basis</div><div class="v">${m.perpSpotBasisPct}%</div></div>
        <div class="kv"><div class="k">Order Book Imbalance</div><div class="v">${m.orderBook.obiPct}% (${m.orderBook.thinnerSide.replace(/_/g, ' ')})</div></div>
        <div class="kv"><div class="k">Liq Magnet</div><div class="v" style="font-size:11.5px">${m.liqMagnets.dominantMagnet.replace(/_/g, ' ')}</div></div>
        <div class="kv"><div class="k">Volume POC / Air Pocket</div><div class="v">${fmtPrice(m.volumeProfile.poc)} ${m.volumeProfile.inAirPocket ? '(LVN)' : ''}</div></div>
        <div class="kv"><div class="k">BTC Rel. Strength</div><div class="v">${m.btcRelativeStrengthPct > 0 ? '+' : ''}${m.btcRelativeStrengthPct}%</div></div>
      </div>
    </div>
  `;
}

// Event bindings
$('sourceSwitcher').querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('sourceSwitcher').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentSource = btn.dataset.source;
    selectedSymbol = null;
    fetchScan(true);
  });
});

$('refreshBtn').addEventListener('click', () => fetchScan(true));

function setupAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if ($('autoRefresh').checked) {
    refreshTimer = setInterval(() => fetchScan(false), 20000);
  }
}
$('autoRefresh').addEventListener('change', setupAutoRefresh);

fetchScan(true);
setupAutoRefresh();
