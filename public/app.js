let currentSource = 'mexc';
let activeView = 'scanner';
let activeWallet = 'A'; // Top-level tab: 'A' | 'B' | 'C' (v1) | 'D' (v2) | 'E' (5x) | 'M' (Manual)
const execModeByWallet = { C: 'LIVE', D: 'LIVE', E: 'LIVE' }; // 'LIVE' | '1M'
let activeFilter = 'ALL';
let searchQuery = '';
let pinnedLookupToken = null;
let lastPayload = null;
let selectedSymbol = null;
let refreshTimer = null;
let paperSyncTimer = null;
let paperInFlight = false;
let latestPaperCardA = null;
let latestPaperCardB = null;
let latestPaperCardC = null;
let latestPaperCardC1m = null;
let latestPaperCardD = null;
let latestPaperCardD1m = null;
let latestPaperCardE = null;
let latestPaperCardE1m = null;
let latestPaperCardEManual = null;
let latestPaperCardM = null;

function getEffectiveWalletKey() {
  if (activeWallet === 'C') return execModeByWallet.C === '1M' ? 'C1M' : 'C';
  if (activeWallet === 'D') return execModeByWallet.D === '1M' ? 'D1M' : 'D';
  if (activeWallet === 'E') {
    if (execModeByWallet.E === '1M') return 'E1M';
    if (execModeByWallet.E === 'MANUAL') return 'EMANUAL';
    return 'E';
  }
  return activeWallet;
}

const MANUAL_ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'STRONG_LONG', 'CAPITULATION_FLIP']);

// Direct exchange WebSocket state for millisecond-level live ticks
let priceWs = null;
let priceWsKey = '';
let priceWsReconnectTimer = null;
let lastTriggerSyncMs = 0;
let wsConnected = false;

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

function fmtUsdSigned(n) {
  const num = Number(n || 0);
  return `${num > 0 ? '+' : num < 0 ? '-' : ''}$${Math.abs(num).toFixed(2)}`;
}

function calcTradeUnrealized(tr, curPrice, defaultMargin, defaultLev) {
  const margin = tr.marginUsd ?? defaultMargin;
  const lev = tr.leverage ?? defaultLev;
  const notional = margin * lev;
  const legPct = (exitP) =>
    tr.direction === 'SHORT'
      ? ((tr.entryPrice - exitP) / tr.entryPrice) * 100
      : ((exitP - tr.entryPrice) / tr.entryPrice) * 100;

  const scalePct = tr.tp1ScaleOutPct ?? 0.5;
  const rawPct = tr.tp1Filled
    ? legPct(tr.tp1) * scalePct + legPct(curPrice) * (1 - scalePct)
    : legPct(curPrice);
  const uUsd = (rawPct / 100) * notional;
  return {
    pct: Number(rawPct.toFixed(2)),
    usd: Number(uUsd.toFixed(2))
  };
}

function formatMsTime(ms) {
  const d = new Date(ms || Date.now());
  return `${d.toLocaleTimeString()}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function updateLiveBadge(eventMs) {
  const el = $('liveTickBadge');
  if (!el) return;
  if (wsConnected) {
    el.className = 'live-pill';
    el.innerHTML = `<span class="live-dot"></span>LIVE WS · ${formatMsTime(eventMs)}`;
  } else {
    el.className = 'live-pill offline';
    el.innerHTML = `<span class="live-dot"></span>REST SYNC · ${formatMsTime(eventMs)}`;
  }
}

function disconnectPriceWs() {
  if (priceWsReconnectTimer) {
    clearTimeout(priceWsReconnectTimer);
    priceWsReconnectTimer = null;
  }
  if (priceWs) {
    priceWs.onclose = null;
    priceWs.onerror = null;
    priceWs.onmessage = null;
    try { priceWs.close(); } catch {}
    priceWs = null;
  }
  priceWsKey = '';
  wsConnected = false;
}

function syncPriceWebSocket() {
  const base = latestPaperCardA?.wsStreamBase || latestPaperCardB?.wsStreamBase || latestPaperCardC?.wsStreamBase || latestPaperCardC1m?.wsStreamBase || latestPaperCardD?.wsStreamBase || latestPaperCardD1m?.wsStreamBase || latestPaperCardE?.wsStreamBase || latestPaperCardE1m?.wsStreamBase || latestPaperCardEManual?.wsStreamBase || latestPaperCardM?.wsStreamBase;
  const allOpen = [
    ...(latestPaperCardA?.openTrades || []),
    ...(latestPaperCardB?.openTrades || []),
    ...(latestPaperCardC?.openTrades || []),
    ...(latestPaperCardC1m?.openTrades || []),
    ...(latestPaperCardD?.openTrades || []),
    ...(latestPaperCardD1m?.openTrades || []),
    ...(latestPaperCardE?.openTrades || []),
    ...(latestPaperCardE1m?.openTrades || []),
    ...(latestPaperCardEManual?.openTrades || []),
    ...(latestPaperCardM?.openTrades || [])
  ];
  if (!base || !allOpen.length || !$('autoRefresh').checked) {
    disconnectPriceWs();
    return;
  }

  const symbols = [...new Set(allOpen.map((t) => t.symbol.toUpperCase()))].sort();
  const nextKey = `${base}|${symbols.join(',')}`;
  if (priceWs && priceWsKey === nextKey && priceWs.readyState <= 1) {
    return;
  }

  disconnectPriceWs();
  priceWsKey = nextKey;

  const streams = symbols.map((s) => `${s.toLowerCase()}@aggTrade`).join('/');
  const wsUrl = `${base}?streams=${streams}`;

  try {
    const ws = new WebSocket(wsUrl);
    priceWs = ws;

    ws.onopen = () => {
      wsConnected = true;
      updateLiveBadge(Date.now());
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        const payload = msg?.data || msg;
        const sym = payload?.s;
        const price = Number(payload?.p);
        const eventMs = Number(payload?.E) || Date.now();
        if (!sym || !Number.isFinite(price) || price <= 0) return;
        applyLiveTick(sym, price, eventMs);
      } catch {}
    };

    ws.onclose = () => {
      wsConnected = false;
      updateLiveBadge(Date.now());
      if (priceWs === ws) {
        priceWs = null;
        priceWsKey = '';
        if ($('autoRefresh').checked) {
          priceWsReconnectTimer = setTimeout(syncPriceWebSocket, 2000);
        }
      }
    };

    ws.onerror = () => {
      wsConnected = false;
    };
  } catch {
    wsConnected = false;
  }
}

function updateCardOnTick(card, walletKey, symbol, livePrice) {
  if (!card?.openTrades?.length) return false;
  const w = card.wallet || {
    startingBalance: 1000,
    realizedPnlUsd: 0,
    positionMarginUsd: 100,
    leverage: 3
  };

  let matched = false;
  let totalUnrealizedUsd = 0;
  let crossedTrigger = false;

  for (const tr of card.openTrades) {
    if (tr.symbol === symbol) {
      const prevPrice = tr.lastPrice ?? tr.entryPrice;
      tr.lastPrice = livePrice;
      matched = true;

      const u = calcTradeUnrealized(tr, livePrice, w.positionMarginUsd, w.leverage);
      tr.unrealizedPnlPct = u.pct;
      tr.unrealizedPnlUsd = u.usd;

      const effKey = getEffectiveWalletKey();
      if (effKey === walletKey) {
        const priceEl = $(`live-price-${symbol}`);
        if (priceEl) {
          priceEl.textContent = fmtPrice(livePrice);
          if (livePrice !== prevPrice) {
            priceEl.classList.remove('tick-up', 'tick-down');
            void priceEl.offsetWidth;
            priceEl.classList.add(livePrice > prevPrice ? 'tick-up' : 'tick-down');
          }
        }
        const pnlEl = $(`live-pnl-${symbol}`);
        if (pnlEl) {
          pnlEl.className = `sub-val ${u.usd >= 0 ? 'pos' : 'neg'}`;
          pnlEl.textContent = `${fmtUsdSigned(u.usd)} (${u.pct > 0 ? '+' : ''}${u.pct.toFixed(2)}%)`;
        }
      }

      const isShort = tr.direction === 'SHORT';
      const slHit = isShort ? livePrice >= tr.stopLoss : livePrice <= tr.stopLoss;
      const tp1Hit = !tr.tp1Filled && (isShort ? livePrice <= tr.tp1 : livePrice >= tr.tp1);
      const tp2Hit = isShort ? livePrice <= tr.tp2 : livePrice >= tr.tp2;
      if (slHit || tp1Hit || tp2Hit) crossedTrigger = true;
    }

    totalUnrealizedUsd += Number(tr.unrealizedPnlUsd || 0);
  }

  if (!matched) return false;

  totalUnrealizedUsd = Number(totalUnrealizedUsd.toFixed(2));
  const equity = Number((w.startingBalance + w.realizedPnlUsd + totalUnrealizedUsd).toFixed(2));
  const returnPct = Number((((equity - w.startingBalance) / w.startingBalance) * 100).toFixed(2));
  w.unrealizedPnlUsd = totalUnrealizedUsd;
  w.equity = equity;
  w.returnPct = returnPct;

  // Update comparison strip live
  const abEq = $(`ab-eq-${walletKey}`);
  if (abEq) {
    abEq.textContent = `$${equity.toFixed(2)}`;
    abEq.className = `ab-eq ${equity > w.startingBalance ? 'pos' : equity < w.startingBalance ? 'neg' : ''}`;
  }
  const abRet = $(`ab-ret-${walletKey}`);
  if (abRet) {
    abRet.textContent = `${returnPct > 0 ? '+' : ''}${returnPct}%`;
  }
  const altEq = $(`ab-alt-${walletKey}`);
  if (altEq) {
    altEq.textContent = `$${equity.toFixed(2)}`;
  }

  if (getEffectiveWalletKey() === walletKey) {
    const eqEl = $('kpi-equity');
    if (eqEl) {
      eqEl.textContent = `$${equity.toFixed(2)}`;
      eqEl.className = `value ${equity > w.startingBalance ? 'pos' : equity < w.startingBalance ? 'neg' : ''}`;
    }
    const eqSubEl = $('kpi-equity-sub');
    if (eqSubEl) {
      eqSubEl.textContent = `${returnPct > 0 ? '+' : ''}${returnPct}% total`;
    }
    const uEl = $('kpi-upnl');
    if (uEl) {
      uEl.textContent = fmtUsdSigned(totalUnrealizedUsd);
      uEl.className = `value ${totalUnrealizedUsd > 0 ? 'pos' : totalUnrealizedUsd < 0 ? 'neg' : ''}`;
    }
  }

  return crossedTrigger;
}

function applyLiveTick(symbol, livePrice, eventMs) {
  const hitA = updateCardOnTick(latestPaperCardA, 'A', symbol, livePrice);
  const hitB = updateCardOnTick(latestPaperCardB, 'B', symbol, livePrice);
  const hitC = updateCardOnTick(latestPaperCardC, 'C', symbol, livePrice);
  // C1M, D1M & E1M update display equity live, but never trigger early REST close on intra-minute wicks
  updateCardOnTick(latestPaperCardC1m, 'C1M', symbol, livePrice);
  const hitD = updateCardOnTick(latestPaperCardD, 'D', symbol, livePrice);
  updateCardOnTick(latestPaperCardD1m, 'D1M', symbol, livePrice);
  const hitE = updateCardOnTick(latestPaperCardE, 'E', symbol, livePrice);
  updateCardOnTick(latestPaperCardE1m, 'E1M', symbol, livePrice);
  const hitEM = updateCardOnTick(latestPaperCardEManual, 'EMANUAL', symbol, livePrice);
  const hitM = updateCardOnTick(latestPaperCardM, 'M', symbol, livePrice);
  updateLiveBadge(eventMs);

  if ((hitA || hitB || hitC || hitD || hitE || hitEM || hitM) && Date.now() - lastTriggerSyncMs > 1500) {
    lastTriggerSyncMs = Date.now();
    fetchPaperScorecard();
  }
}

async function fetchScan(force = false) {
  $('refreshBtn').textContent = 'Scanning…';
  $('refreshBtn').disabled = true;
  try {
    const res = await fetch(`/api/scan?source=${currentSource}&force=${force ? 1 : 0}`);
    const data = await res.json();
    lastPayload = data;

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
    if (activeView === 'paper' && (activeWallet === 'M' || getEffectiveWalletKey() === 'EMANUAL')) {
      renderManualSignalsTable();
    }

    if (!pinnedLookupToken) {
      if (!selectedSymbol && data.tokens.length) {
        selectedSymbol = data.tokens[0].symbol;
      }
      const sel = data.tokens.find((t) => t.symbol === selectedSymbol) || data.tokens[0];
      if (sel) {
        selectedSymbol = sel.symbol;
        renderInspector(sel);
      }
    }
  } catch (err) {
    $('scannerBody').innerHTML = `<tr><td colspan="8" class="empty-cell neg">Scan error: ${err.message}</td></tr>`;
  } finally {
    $('refreshBtn').textContent = 'Scan Now';
    $('refreshBtn').disabled = false;
  }
}

function renderAbCompareBar() {
  const a = latestPaperCardA;
  const b = latestPaperCardB;
  const c = latestPaperCardC;
  const c1m = latestPaperCardC1m;
  const d = latestPaperCardD;
  const d1m = latestPaperCardD1m;
  const e = latestPaperCardE;
  const e1m = latestPaperCardE1m;
  const em = latestPaperCardEManual;
  const m = latestPaperCardM;
  if (!a || !b) return;
  const wa = a.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0 };
  const wb = b.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0 };
  const wm = m?.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0, positionMarginUsd: 100, leverage: 3 };
  const clsA = wa.equity > wa.startingBalance ? 'pos' : wa.equity < wa.startingBalance ? 'neg' : '';
  const clsB = wb.equity > wb.startingBalance ? 'pos' : wb.equity < wb.startingBalance ? 'neg' : '';
  const clsM = wm.equity > wm.startingBalance ? 'pos' : wm.equity < wm.startingBalance ? 'neg' : '';

  const buildDualCard = (tabKey, titlePrefix, liveCard, m1Card, manCard = null) => {
    if (!liveCard && !m1Card && !manCard) return '';
    const mode = execModeByWallet[tabKey] || 'LIVE';
    const is1m = mode === '1M';
    const isMan = mode === 'MANUAL' && manCard;
    const prim = (isMan ? manCard : is1m ? m1Card : liveCard) || liveCard || m1Card || manCard;
    const alt = is1m ? liveCard : m1Card;
    const primKey = isMan ? `${tabKey}MANUAL` : is1m ? `${tabKey}1M` : tabKey;
    const altKey = is1m ? tabKey : `${tabKey}1M`;
    const wp = prim.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0, positionMarginUsd: 100, leverage: 3 };
    const wAlt = alt?.wallet;
    const clsP = wp.equity > wp.startingBalance ? 'pos' : wp.equity < wp.startingBalance ? 'neg' : '';
    const modeTag = isMan ? `Manual (Auto ${prim.autoTradeEnabled ? 'ON' : 'OFF'})` : is1m ? '1m' : 'Live';
    const altStr = !isMan && wAlt ? ` · ${is1m ? 'Live' : '1m'}: <strong id="ab-alt-${altKey}">$${wAlt.equity.toFixed(2)}</strong>` : '';
    return `
      <div class="ab-card ${activeWallet === tabKey ? 'active' : ''}" data-pick="${tabKey}">
        <div class="ab-top">
          <span class="ab-title">${titlePrefix} · ${modeTag}</span>
          <span id="ab-eq-${primKey}" class="ab-eq ${clsP}">$${wp.equity.toFixed(2)}</span>
        </div>
        <div class="sub-val">
          Return <strong id="ab-ret-${primKey}">${wp.returnPct > 0 ? '+' : ''}${wp.returnPct}%</strong> ·
          ${prim.openCount} open / ${prim.closedCount} closed · WR ${prim.winRatePct}% (PF ${prim.profitFactor})${altStr}
        </div>
      </div>`;
  };

  const cardCHtml = buildDualCard('C', 'Wallet C (v1)', c, c1m);
  const cardDHtml = buildDualCard('D', 'Wallet D (v2)', d, d1m);
  const cardEHtml = buildDualCard('E', 'Wallet E (5x Q1)', e, e1m, em);

  const cardMHtml = m ? `
    <div class="ab-card ${activeWallet === 'M' ? 'active' : ''}" data-pick="M">
      <div class="ab-top">
        <span class="ab-title">Wallet M · Manual (A Rules)</span>
        <span id="ab-eq-M" class="ab-eq ${clsM}">$${wm.equity.toFixed(2)}</span>
      </div>
      <div class="sub-val">
        Return <strong id="ab-ret-M">${wm.returnPct > 0 ? '+' : ''}${wm.returnPct}%</strong> ·
        ${m.openCount} open / ${m.closedCount} closed · WR ${m.winRatePct}% (PF ${m.profitFactor}) ·
        Human exec · Auto SL/TP
      </div>
    </div>` : '';

  $('abCompareBar').innerHTML = `
    <div class="ab-card ${activeWallet === 'A' ? 'active' : ''}" data-pick="A">
      <div class="ab-top">
        <span class="ab-title">Wallet A · Control</span>
        <span id="ab-eq-A" class="ab-eq ${clsA}">$${wa.equity.toFixed(2)}</span>
      </div>
      <div class="sub-val">
        Return <strong id="ab-ret-A">${wa.returnPct > 0 ? '+' : ''}${wa.returnPct}%</strong> ·
        ${a.openCount} open / ${a.closedCount} closed · WR ${a.winRatePct}% (PF ${a.profitFactor}) ·
        Set-and-forget SL/TP
      </div>
    </div>
    <div class="ab-card ${activeWallet === 'B' ? 'active' : ''}" data-pick="B">
      <div class="ab-top">
        <span class="ab-title">Wallet B · Shadow</span>
        <span id="ab-eq-B" class="ab-eq ${clsB}">$${wb.equity.toFixed(2)}</span>
      </div>
      <div class="sub-val">
        Return <strong id="ab-ret-B">${wb.returnPct > 0 ? '+' : ''}${wb.returnPct}%</strong> ·
        ${b.openCount} open / ${b.closedCount} closed · WR ${b.winRatePct}% (PF ${b.profitFactor}) ·
        WL: <strong>${b.watchlistCount || 0}</strong> (${b.watchlistFiresCount || 0} fired)
      </div>
    </div>
    ${cardCHtml}
    ${cardDHtml}
    ${cardEHtml}
    ${cardMHtml}
  `;

  $('abCompareBar').querySelectorAll('.ab-card').forEach((el) => {
    el.addEventListener('click', () => {
      setActiveWallet(el.dataset.pick);
    });
  });
}

function setActiveWallet(wKey) {
  activeWallet = wKey;
  $('walletSwitcher').querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.wallet === wKey);
  });
  renderAbCompareBar();
  renderActiveWalletDetails();
}

function setExecMode(mode) {
  if (activeWallet !== 'C' && activeWallet !== 'D' && activeWallet !== 'E') return;
  execModeByWallet[activeWallet] = mode;
  renderAbCompareBar();
  renderActiveWalletDetails();
}

let manualStatusTimer = null;
function showManualStatus(msg, isError = false) {
  const el = $('manualActionMsg');
  if (!el) return;
  el.textContent = msg;
  el.className = `manual-status${isError ? ' err' : ''}`;
  if (manualStatusTimer) clearTimeout(manualStatusTimer);
  manualStatusTimer = setTimeout(() => el.classList.add('hidden'), 5000);
}

async function openManualTradeFromToken(token, btnEl = null) {
  if (!token?.tradePlan) return;
  const p = token.tradePlan;
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Opening…'; }
  try {
    const res = await fetch('/api/paper/m/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: token.symbol,
        exchange: token.exchange,
        state: token.state?.code || 'MANUAL',
        direction: p.direction,
        convictionScore: token.convictionScore,
        entryPrice: token.price,
        stopLoss: p.stopLoss,
        tp1: p.tp1,
        tp2: p.tp2,
        snapshotMetrics: {
          fundingRatePct: token.metrics?.fundingRatePct,
          fundingVelocityPct: token.metrics?.fundingVelocityPct,
          oiChangePct: token.metrics?.oiChangePct,
          spotCvdSlope: token.metrics?.spotCvdSlope,
          perpCvdSlope: token.metrics?.perpCvdSlope,
          zScore: token.metrics?.zScore,
          obiPct: token.metrics?.orderBook?.obiPct,
          quadrant: token.quadrant?.code
        }
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not open trade');
    latestPaperCardM = data.scorecard;
    if ($('walletMBadge')) {
      $('walletMBadge').textContent = String((latestPaperCardM.openCount || 0) + (latestPaperCardM.closedCount || 0));
    }
    showManualStatus(`Opened ${token.symbol} (${p.direction}) in Wallet M`, false);
    renderAbCompareBar();
    renderActiveWalletDetails();
    syncPriceWebSocket();
    if (pinnedLookupToken?.symbol === token.symbol) {
      renderInspector(pinnedLookupToken, true);
    } else if (selectedSymbol === token.symbol && lastPayload) {
      const sel = lastPayload.tokens.find((x) => x.symbol === selectedSymbol);
      if (sel) renderInspector(sel, false);
    }
  } catch (err) {
    showManualStatus(err.message, true);
    if (btnEl) { btnEl.disabled = false; btnEl.textContent = 'Take Trade ($100×3x)'; }
  }
}

async function closeManualTrade({ id, symbol, exitPrice }, btnEl = null) {
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Closing…'; }
  try {
    const res = await fetch('/api/paper/m/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, symbol, exitPrice })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not close trade');
    latestPaperCardM = data.scorecard;
    if ($('walletMBadge')) {
      $('walletMBadge').textContent = String((latestPaperCardM.openCount || 0) + (latestPaperCardM.closedCount || 0));
    }
    const pnlPct = data.trade?.netPnlPct ?? 0;
    showManualStatus(`Closed ${symbol} manually (${pnlPct > 0 ? '+' : ''}${pnlPct}%)`, false);
    renderAbCompareBar();
    renderActiveWalletDetails();
    syncPriceWebSocket();
    if (pinnedLookupToken?.symbol === symbol) {
      renderInspector(pinnedLookupToken, true);
    } else if (selectedSymbol === symbol && lastPayload) {
      const sel = lastPayload.tokens.find((x) => x.symbol === selectedSymbol);
      if (sel) renderInspector(sel, false);
    }
  } catch (err) {
    showManualStatus(err.message, true);
    if (btnEl) { btnEl.disabled = false; btnEl.textContent = 'Close Now'; }
  }
}

const E_MANUAL_ENTRY_STATES = new Set(['FLIP_SHORT', 'STRONG_SHORT', 'CAPITULATION_FLIP']);

async function toggleWalletEAutoTrade(enabled) {
  try {
    const res = await fetch('/api/paper/e-manual/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: Boolean(enabled) })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Toggle failed');
    latestPaperCardEManual = data.scorecard;
    showManualStatus(`Wallet E Auto-Trade ${enabled ? 'ENABLED (Core-5 signals will auto-open)' : 'DISABLED (manual only)'}`, false);
    renderAbCompareBar();
    renderActiveWalletDetails();
  } catch (err) {
    showManualStatus(err.message, true);
  }
}

async function openWalletEManualFromToken(token, btnEl = null) {
  if (!token?.tradePlan) return;
  const p = token.tradePlan;
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Opening…'; }
  try {
    const res = await fetch('/api/paper/e-manual/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: token.symbol,
        exchange: token.exchange,
        state: token.state?.code || 'MANUAL',
        direction: p.direction,
        convictionScore: token.convictionScore,
        entryPrice: token.price,
        stopLoss: p.stopLoss,
        tp1: p.tp1,
        tp2: p.tp2,
        atr: token.metrics?.volRegime?.atr
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not open trade');
    latestPaperCardEManual = data.scorecard;
    showManualStatus(`Opened ${token.symbol} (${p.direction} 5x) in Wallet E Manual`, false);
    renderAbCompareBar();
    renderActiveWalletDetails();
    syncPriceWebSocket();
  } catch (err) {
    showManualStatus(err.message, true);
    if (btnEl) { btnEl.disabled = false; btnEl.textContent = 'Take Trade (5x)'; }
  }
}

async function closeWalletEManualTradeUi({ id, symbol, exitPrice }, btnEl = null) {
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Closing…'; }
  try {
    const res = await fetch('/api/paper/e-manual/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, symbol, exitPrice })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not close trade');
    latestPaperCardEManual = data.scorecard;
    const pnlPct = data.trade?.netPnlPct ?? 0;
    showManualStatus(`Closed ${symbol} manually in Wallet E (${pnlPct > 0 ? '+' : ''}${pnlPct}%)`, false);
    renderAbCompareBar();
    renderActiveWalletDetails();
    syncPriceWebSocket();
  } catch (err) {
    showManualStatus(err.message, true);
    if (btnEl) { btnEl.disabled = false; btnEl.textContent = 'Close Now'; }
  }
}

function renderManualSignalsTable() {
  const body = $('manualSignalsBody');
  if (!body) return;
  const isEM = getEffectiveWalletKey() === 'EMANUAL';
  const allowed = isEM ? E_MANUAL_ENTRY_STATES : MANUAL_ENTRY_STATES;
  const activeCard = isEM ? latestPaperCardEManual : latestPaperCardM;
  const nextMargin = activeCard?.wallet?.positionMarginUsd ?? 100;
  const nextLev = activeCard?.wallet?.leverage ?? (isEM ? 5 : 3);
  const tokens = (lastPayload?.tokens || []).filter(
    (t) => allowed.has(t.state?.code) && t.tradePlan?.stopLoss && t.tradePlan?.tp1 && t.tradePlan?.tp2
  );
  if ($('manualSignalsBadge')) {
    $('manualSignalsBadge').textContent = `${tokens.length} Live`;
  }
  if (!tokens.length) {
    const waitTxt = isEM
      ? 'No actionable Core-5 signals right now (waiting for FLIP SHORT, STRONG SHORT, or CAPITULATION FLIP).'
      : 'No actionable bot signals right now (waiting for FLIP SHORT, STRONG SHORT, STRONG LONG, or CAPITULATION FLIP). You can also open any coin with a Trade Plan from the Live Scanner Inspector.';
    body.innerHTML = `<tr><td colspan="6" class="empty-cell">${waitTxt}</td></tr>`;
    return;
  }
  const openMap = new Map((activeCard?.openTrades || []).map((tr) => [tr.symbol, tr]));
  body.innerHTML = tokens.map((t) => {
    const p = t.tradePlan;
    const openTr = openMap.get(t.symbol);
    const actionBtn = openTr
      ? `<button class="btn-manual-close" data-msig-close="${t.symbol}">Close Open Trade</button>`
      : `<button class="btn-manual-open" data-msig-open="${t.symbol}">Take Trade ($${nextMargin}×${nextLev}x)</button>`;
    return `
      <tr>
        <td><div class="sym">${t.symbol}</div><div class="sub-val">${t.exchange} · 24h ${t.change24hPct > 0 ? '+' : ''}${t.change24hPct}%</div></td>
        <td><span class="badge badge-${t.state.color}">${t.state.label}</span><div class="sub-val">Conviction ${t.convictionScore}/100 · ${p.direction}</div></td>
        <td><strong>${fmtPrice(t.price)}</strong></td>
        <td class="neg">${fmtPrice(p.stopLoss)}</td>
        <td class="pos">${fmtPrice(p.tp1)} / ${fmtPrice(p.tp2)}</td>
        <td>${actionBtn}</td>
      </tr>
    `;
  }).join('');

  body.querySelectorAll('button[data-msig-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tok = tokens.find((x) => x.symbol === btn.dataset.msigOpen);
      if (!tok) return;
      if (isEM) openWalletEManualFromToken(tok, btn);
      else openManualTradeFromToken(tok, btn);
    });
  });
  body.querySelectorAll('button[data-msig-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const openTr = openMap.get(btn.dataset.msigClose);
      if (!openTr) return;
      if (isEM) closeWalletEManualTradeUi({ id: openTr.id, symbol: openTr.symbol, exitPrice: openTr.lastPrice }, btn);
      else closeManualTrade({ id: openTr.id, symbol: openTr.symbol, exitPrice: openTr.lastPrice }, btn);
    });
  });
}

function renderActiveWalletDetails() {
  const effKey = getEffectiveWalletKey();
  const cardMap = {
    A: latestPaperCardA,
    B: latestPaperCardB,
    C: latestPaperCardC,
    C1M: latestPaperCardC1m,
    D: latestPaperCardD,
    D1M: latestPaperCardD1m,
    E: latestPaperCardE,
    E1M: latestPaperCardE1m,
    EMANUAL: latestPaperCardEManual,
    M: latestPaperCardM
  };
  const card = cardMap[effKey];
  if (!card) return;

  // Inline Live Tick / Closed 1m / Manual toggle bar (shown for Wallet C, D, and E)
  const execBar = $('execModeBar');
  if (execBar) {
    if (activeWallet === 'C' || activeWallet === 'D' || activeWallet === 'E') {
      execBar.classList.remove('hidden');
      const mode = execModeByWallet[activeWallet] || 'LIVE';
      $('execModeTitle').textContent = activeWallet === 'E'
        ? 'Wallet E (5x High-Lev Q1) Mode'
        : activeWallet === 'D'
          ? 'Wallet D (v2 Champion) Mode'
          : 'Wallet C (v1 Champion) Mode';
      const manBtn = $('execModeManualBtn');
      if (manBtn) manBtn.classList.toggle('hidden', activeWallet !== 'E');
      const autoWrap = $('autoTradeToggleWrap');
      if (autoWrap) {
        const showAuto = activeWallet === 'E' && mode === 'MANUAL';
        autoWrap.classList.toggle('hidden', !showAuto);
        if (showAuto) {
          const on = Boolean(latestPaperCardEManual?.autoTradeEnabled);
          if ($('autoTradeToggleChk')) $('autoTradeToggleChk').checked = on;
          if ($('autoTradeToggleLbl')) {
            $('autoTradeToggleLbl').textContent = on ? 'Auto-Trade: ON' : 'Auto-Trade: OFF';
            $('autoTradeToggleLbl').className = on ? 'pos' : 'warn';
          }
        }
      }
      $('execModeSwitcher').querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.exec === mode);
      });
      const liveC = activeWallet === 'E' ? latestPaperCardE : activeWallet === 'D' ? latestPaperCardD : latestPaperCardC;
      const m1C = activeWallet === 'E' ? latestPaperCardE1m : activeWallet === 'D' ? latestPaperCardD1m : latestPaperCardC1m;
      const liveEq = liveC?.wallet ? `$${liveC.wallet.equity.toFixed(2)} (${liveC.wallet.returnPct > 0 ? '+' : ''}${liveC.wallet.returnPct}%)` : '—';
      const m1Eq = m1C?.wallet ? `$${m1C.wallet.equity.toFixed(2)} (${m1C.wallet.returnPct > 0 ? '+' : ''}${m1C.wallet.returnPct}%)` : '—';
      const manStr = activeWallet === 'E' && latestPaperCardEManual?.wallet
        ? ` · Manual: <strong>$${latestPaperCardEManual.wallet.equity.toFixed(2)} (${latestPaperCardEManual.autoTradeEnabled ? 'Auto ON' : 'Auto OFF'})</strong>`
        : '';
      $('execModeSub').innerHTML = `Live Tick: <strong>${liveEq}</strong> · Closed 1m: <strong>${m1Eq}</strong>${manStr}`;
    } else {
      execBar.classList.add('hidden');
    }
  }

  const isB = effKey === 'B';
  const isC1m = effKey === 'C1M';
  const isC = effKey === 'C' || isC1m;
  const isD1m = effKey === 'D1M';
  const isD = effKey === 'D' || isD1m;
  const isE1m = effKey === 'E1M';
  const isEManual = effKey === 'EMANUAL';
  const isE = effKey === 'E' || isE1m || isEManual;
  const isComp = isC || isD || isE;
  const isM = effKey === 'M';
  const started = card.startedAt ? new Date(card.startedAt).toLocaleString() : '—';
  const w = card.wallet || {
    startingBalance: 1000,
    equity: 1000,
    availableBalance: 1000,
    marginInUse: 0,
    realizedPnlUsd: 0,
    unrealizedPnlUsd: 0,
    returnPct: 0,
    positionMarginUsd: 100,
    leverage: 3,
    notionalUsd: 300
  };
  const label = isM
    ? `Wallet M (Manual Human Execution · Wallet A Rules): $${w.startingBalance} start · $${w.positionMarginUsd}×${w.leverage}x ($${w.notionalUsd}/trade) · Manual open/close + Auto SL/TP1(BE)/TP2/8h`
    : isEManual
      ? `Wallet E · Manual (Auto-Trade ${card.autoTradeEnabled ? 'ON' : 'OFF'}): 5x Q1 Core-5 · 10% Comp ($${w.positionMarginUsd}×${w.leverage}x · cap $250) · 16.5% SL Cap · 65% TP1 · Manual close any trade anytime`
      : isE1m
        ? `Wallet E-1m (5x High-Lev Q1 · Closed 1m Candle): 1m OHLC Exits · Core-5 Only · 10% Comp ($${w.positionMarginUsd}×${w.leverage}x · cap $250) · 16.5% SL Cap · 65% TP1 Scale-Out · Step-1/2 PL · BTC 1h ${card.lastBtc1hPct > 0 ? '+' : ''}${card.lastBtc1hPct ?? 0}%`
        : isE
          ? `Wallet E (5x High-Lev Q1 · Live Tick): Core-5 Only (Drops WL Short & Strong Long) · 10% Comp ($${w.positionMarginUsd}×${w.leverage}x · cap $250) · 16.5% SL Cap · 65% TP1 Scale-Out · Step-1/2 PL · BTC 1h ${card.lastBtc1hPct > 0 ? '+' : ''}${card.lastBtc1hPct ?? 0}%`
        : isD1m
          ? `Wallet D-1m (v2 Champion · Closed 1m Candle): 1m OHLC Exits · 10% Comp ($${w.positionMarginUsd}×${w.leverage}x · cap $250) · Uncapped + 20% Cap · Pre-TP1 THESIS_DEAD · Step-1 & Step-2 PL · BTC 1h ${card.lastBtc1hPct > 0 ? '+' : ''}${card.lastBtc1hPct ?? 0}% · 60m Loss CD`
          : isD
            ? `Wallet D (v2 Champion · Live Tick): 10% Comp ($${w.positionMarginUsd}×${w.leverage}x · cap $250) · Uncapped + 20% Cap · Pre-TP1 THESIS_DEAD · Step-1 & Step-2 PL · BTC 1h ${card.lastBtc1hPct > 0 ? '+' : ''}${card.lastBtc1hPct ?? 0}% · 60m Loss CD`
            : isC1m
              ? `Wallet C-1m (v1 · Strict Closed 1m Candle): 1m OHLC Exits + 1m Taker-Vol CVD · 10% Comp ($${w.positionMarginUsd}×${w.leverage}x = $${w.notionalUsd} next · cap $250) · Short SL ≤ 8% · Profit Lock (+1×ATR)`
              : isC
                ? `Wallet C (v1 · Live Tick Champion): 10% Equity Comp ($${w.positionMarginUsd}×${w.leverage}x = $${w.notionalUsd} next · cap $250) · Short SL ≤ 8% · Profit Lock (+1×ATR) · Breadth ${card.lastBreadthGreenPct ?? 50}% · 8h Funding Engines`
                : isB
                  ? `Wallet B (Full Stack): Fixed STRONG_LONG (Spot<90 · Z≥1 · OI≥10% · Fund≤0.01%) · 1.8×ATR Long SL · Watchlist Sniper · thesis exits`
                  : `Wallet A (Control): $${w.startingBalance} start · $${w.positionMarginUsd} margin × ${w.leverage}x ($${w.notionalUsd}/trade)`;

  $('paperMeta').innerHTML = `${label} · Since ${started} <span id="liveTickBadge" class="live-pill ${wsConnected ? '' : 'offline'}"><span class="live-dot"></span>${wsConnected ? 'LIVE WS' : 'REST SYNC'} · ${formatMsTime(Date.now())}</span>`;

  const eqCls = w.equity > w.startingBalance ? 'pos' : w.equity < w.startingBalance ? 'neg' : '';
  const rCls = w.realizedPnlUsd > 0 ? 'pos' : w.realizedPnlUsd < 0 ? 'neg' : '';
  const uCls = w.unrealizedPnlUsd > 0 ? 'pos' : w.unrealizedPnlUsd < 0 ? 'neg' : '';
  const wrCls = card.winRatePct >= 55 ? 'pos' : card.closedCount ? 'warn' : '';

  const sixthKpi = isM
    ? `<div class="kpi"><div class="label">Manual Execution</div><div class="value">${card.manualOpensCount || 0} Taken</div><div class="sub-val">${card.manualClosesCount || 0} manual · ${card.autoClosesCount || 0} auto SL/TP exits</div></div>`
    : isEManual
      ? `<div class="kpi"><div class="label">Auto-Trade Control</div><div class="value ${card.autoTradeEnabled ? 'pos' : 'warn'}">${card.autoTradeEnabled ? 'AUTO ON' : 'AUTO OFF'}</div><div class="sub-val">${card.manualOpensCount || 0} manual · ${card.manualClosesCount || 0} man-close · PL1 ${card.profitLocksCount || 0} · Liq ${card.liqCount || 0}</div></div>`
      : isE
        ? `<div class="kpi"><div class="label">5x Q1 Guards & Locks</div><div class="value warn">${card.profitLocksCount || 0} PL1 · ${card.step2LocksCount || 0} PL2</div><div class="sub-val">16.5% Cap ${card.catCapCount || 0} · Liq ${card.liqCount || 0} · BTC Veto ${card.btcVetoSkipsCount || 0} · LossCD ${card.lossCooldownSkipsCount || 0}</div></div>`
      : isD
        ? `<div class="kpi"><div class="label">v2 Guards & Locks</div><div class="value warn">${card.profitLocksCount || 0} PL1 · ${card.step2LocksCount || 0} PL2</div><div class="sub-val">BTC Veto ${card.btcVetoSkipsCount || 0} · LossCD ${card.lossCooldownSkipsCount || 0} · 20% Cap ${card.catCapCount || 0} · WL ${card.watchlistFiresCount || 0}</div></div>`
        : isC
          ? `<div class="kpi"><div class="label">Champion Engines</div><div class="value warn">${card.profitLocksCount || 0} PL · ${card.shortSlCapsCount || 0} Cap</div><div class="sub-val">WL ${card.watchlistFiresCount || 0} · FU ${card.fundUnwindFiresCount || 0} · PF ${card.posPreFiresCount || 0} · Skips ${(card.breadthSkipsCount || 0) + (card.floorGuardSkipsCount || 0)}</div></div>`
          : isB
            ? `<div class="kpi"><div class="label">Watchlist / Thesis</div><div class="value warn">${card.watchlistCount || 0} / ${card.thesisExitsCount || 0}</div><div class="sub-val">${card.watchlistFiresCount || 0} sniper fires · 1.8×ATR Long SL</div></div>`
            : `<div class="kpi"><div class="label">Dodged Squeezes</div><div class="value warn">${card.vetoesLoggedCount || 0}</div><div class="sub-val">Hard Vetoes logged</div></div>`;

  $('paperKpis').innerHTML = `
    <div class="kpi"><div class="label">Wallet Equity</div><div id="kpi-equity" class="value ${eqCls}">$${w.equity.toFixed(2)}</div><div id="kpi-equity-sub" class="sub-val">${w.returnPct > 0 ? '+' : ''}${w.returnPct}% total</div></div>
    <div class="kpi"><div class="label">Available / Margin</div><div class="value">$${w.availableBalance.toFixed(0)}</div><div class="sub-val">$${w.marginInUse.toFixed(0)} in ${card.openCount} open${isComp ? ` · Next $${w.positionMarginUsd}` : ''}</div></div>
    <div class="kpi"><div class="label">Realized PnL</div><div class="value ${rCls}">${fmtUsdSigned(w.realizedPnlUsd)}</div><div class="sub-val">${card.closedCount} closed trades</div></div>
    <div class="kpi"><div class="label">Unrealized PnL</div><div id="kpi-upnl" class="value ${uCls}">${fmtUsdSigned(w.unrealizedPnlUsd)}</div><div class="sub-val">Live mark-to-market</div></div>
    <div class="kpi"><div class="label">Win Rate / PF</div><div class="value ${wrCls}">${card.winRatePct}%</div><div class="sub-val">PF: ${card.profitFactor}</div></div>
    ${sixthKpi}
  `;

  // Mean Reversion Watchlist Sniper Panel (visible on Wallet B, C, and D — Wallet E drops WATCHLIST_SHORT)
  const wlCard = $('watchlistCard');
  if (wlCard) {
    if (isB || isC || isD) {
      wlCard.classList.remove('hidden');
      const wlEntries = card.watchlistEntries || [];
      const fundArmed = isComp ? (card.fundArmedEntries || []) : [];
      $('watchlistCountBadge').textContent = isComp
        ? `${wlEntries.length} WL · ${fundArmed.length} Funding Armed`
        : `${wlEntries.length} Armed`;
      $('watchlistFiresBadge').textContent = isComp
        ? `WL ${card.watchlistFiresCount || 0} · FU ${card.fundUnwindFiresCount || 0} · PF ${card.posPreFiresCount || 0} Fired`
        : `${card.watchlistFiresCount || 0} Fired`;
      if (!wlEntries.length) {
        $('paperWatchlistBody').innerHTML = `<tr><td colspan="6" class="empty-cell">No coins currently armed — watching for SQUEEZE TRAP, NEAR EXHAUSTION, or +20% / Z≥2.0σ pumps.</td></tr>`;
      } else {
        $('paperWatchlistBody').innerHTML = wlEntries.map((wl) => {
          const g = wl.gates || {};
          const trigCls = wl.trigger === 'SQUEEZE_TRAP' ? 'badge-red' : wl.trigger === 'PARABOLIC_Z' ? 'badge-purple' : 'badge-amber';
          const chip = (ok, txt) => `<span class="gate-chip ${ok ? 'met' : ''}">${ok ? '✓' : '○'} ${txt}</span>`;
          return `
            <tr>
              <td>
                <div class="sym">${wl.symbol}</div>
                <span class="badge ${trigCls}">${wl.trigger.replace(/_/g, ' ')}</span>
              </td>
              <td>
                <div>${fmtPrice(wl.peakPrice)} → <strong>${fmtPrice(wl.lastPrice)}</strong></div>
                <div class="sub-val ${wl.pullbackPct >= 1.5 && wl.pullbackPct <= 6.0 ? 'pos' : ''}">-${Number(wl.pullbackPct || 0).toFixed(2)}% from peak · Z ${wl.lastZScore > 0 ? '+' : ''}${wl.lastZScore}σ</div>
              </td>
              <td>
                <strong class="${wl.minsSincePeak >= 15 ? 'pos' : 'warn'}">${Number(wl.minsSincePeak || 0).toFixed(0)}m</strong><span class="sub-val"> / 15m</span>
                <div class="sub-val">Now: ${(wl.lastState || '').replace(/_/g, ' ')}</div>
              </td>
              <td>
                <div class="gate-chips">
                  ${chip(g.vetoClear, 'Veto Clear')}
                  ${chip(g.hold15m, '15m Hold')}
                  ${chip(g.pullback, 'Pullback')}
                  ${chip(g.cvd, `CVD ${wl.lastSpotCvd}`)}
                  ${chip(g.oiFade, `OI ${wl.lastOiChangePct > 0 ? '+' : ''}${wl.lastOiChangePct}%`)}
                </div>
              </td>
              <td>
                <div class="neg">SL ${fmtPrice(wl.estSl)}</div>
                <div class="pos sub-val">TP1 ${fmtPrice(wl.lastVwap)}</div>
              </td>
              <td class="sub-val">${new Date(wl.armedAtMs).toLocaleTimeString()}</td>
            </tr>
          `;
        }).join('');
      }
    } else {
      wlCard.classList.add('hidden');
    }
  }

  // Manual Bot Signals Panel (visible on Wallet M and Wallet E Manual)
  const manualCard = $('manualSignalsCard');
  if (manualCard) {
    if (isM || isEManual) {
      manualCard.classList.remove('hidden');
      renderManualSignalsTable();
    } else {
      manualCard.classList.add('hidden');
    }
  }

  // Open trades
  if (!card.openTrades?.length) {
    const emptyMsg = isM
      ? 'No open Wallet M trades — click Take Trade above or Open in Wallet M from the Live Scanner Inspector.'
      : isEManual
        ? (card.autoTradeEnabled
          ? 'Auto-Trade is ON — waiting for Core-5 5x signals (or take one manually above). You can manually close any auto-opened trade here.'
          : 'Auto-Trade is OFF — auto trades will NOT open until you toggle Auto-Trade ON above, or click Take Trade on a live Core-5 signal.')
        : isE
          ? 'No open Wallet E (5x Q1) trades yet — waiting for Core-5 high-leverage signals.'
          : isD
            ? 'No open Wallet D (v2) trades yet — waiting for v2 Champion signals.'
          : isC
            ? 'No open Wallet C (v1) trades yet — waiting for Champion signals.'
            : isB
              ? 'No open Wallet B trades yet — waiting for high-conviction live signals.'
              : 'No open paper trades yet — waiting for high-conviction live signals.';
    $('paperOpenBody').innerHTML = `<tr><td colspan="6" class="empty-cell">${emptyMsg}</td></tr>`;
  } else {
    $('paperOpenBody').innerHTML = card.openTrades
      .map((tr) => {
        const margin = tr.marginUsd ?? w.positionMarginUsd;
        const lev = tr.leverage ?? w.leverage;
        const curP = tr.lastPrice ?? tr.entryPrice;
        const calc = calcTradeUnrealized(tr, curP, margin, lev);
        const uPct = tr.unrealizedPnlPct ?? calc.pct;
        const uUsd = tr.unrealizedPnlUsd ?? calc.usd;
        const liveStateSub = (isB || isComp) && tr.currentScannerState
          ? `<div class="sub-val">Now: ${tr.currentScannerState.replace(/_/g, ' ')}</div>`
          : '';
        const slTag = tr.lock2Active ? ' (PL2)' : tr.lockActive ? ' (PL)' : tr.tp1Filled ? ' (BE)' : tr.trailed ? ' (TR)' : '';
        const originTag = isEManual ? ` · <strong>${tr.openedManually ? 'MANUAL' : 'AUTO'}</strong>` : '';
        const closeCell = (isM || isEManual)
          ? `<div>${new Date(tr.entryTime).toLocaleTimeString()}</div><button class="btn-manual-close" style="margin-top:4px" data-close-id="${tr.id}" data-close-sym="${tr.symbol}">Close Now</button>`
          : new Date(tr.entryTime).toLocaleTimeString();
        return `
        <tr class="trade-clickable" data-open-idx="${card.openTrades.indexOf(tr)}">
          <td><div class="sym">${tr.symbol}</div><div class="sub-val">${tr.exchange} · $${margin}×${lev}x${originTag}</div></td>
          <td><span class="badge ${tr.direction === 'SHORT' ? 'badge-rose' : 'badge-emerald'}">${tr.state.replace(/_/g, ' ')}</span>${liveStateSub}</td>
          <td>${fmtPrice(tr.entryPrice)} → <strong id="live-price-${tr.symbol}">${fmtPrice(curP)}</strong><div id="live-pnl-${tr.symbol}" class="sub-val ${uUsd >= 0 ? 'pos' : 'neg'}">${fmtUsdSigned(uUsd)} (${uPct > 0 ? '+' : ''}${Number(uPct).toFixed(2)}%)</div></td>
          <td class="${tr.lockActive || tr.lock2Active ? 'pos' : 'neg'}">${fmtPrice(tr.stopLoss)}${slTag}</td>
          <td class="pos">${fmtPrice(tr.tp1)} / ${fmtPrice(tr.tp2)}</td>
          <td class="sub-val">${closeCell}</td>
        </tr>
      `;
      }).join('');

    $('paperOpenBody').querySelectorAll('tr[data-open-idx]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const tr = card.openTrades[Number(row.dataset.openIdx)];
        if (tr) openTradeChartModal(tr, true);
      });
    });

    if (isM || isEManual) {
      $('paperOpenBody').querySelectorAll('button[data-close-id]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const sym = btn.dataset.closeSym;
          if (isEManual) {
            const tr = (latestPaperCardEManual?.openTrades || []).find((x) => x.id === btn.dataset.closeId);
            closeWalletEManualTradeUi({ id: btn.dataset.closeId, symbol: sym, exitPrice: tr?.lastPrice }, btn);
          } else {
            const tr = (latestPaperCardM?.openTrades || []).find((x) => x.id === btn.dataset.closeId);
            closeManualTrade({ id: btn.dataset.closeId, symbol: sym, exitPrice: tr?.lastPrice }, btn);
          }
        });
      });
    }
  }

  // By State
  const states = Object.entries(card.byState || {});
  if (!states.length) {
    $('paperStateBody').innerHTML = `<tr><td colspan="4" class="empty-cell">Waiting for closed trades…</td></tr>`;
  } else {
    $('paperStateBody').innerHTML = states
      .map(([st, s]) => `
        <tr>
          <td><strong>${st.replace(/_/g, ' ')}</strong></td>
          <td>${s.trades} (${s.wins}W)</td>
          <td>${s.winRatePct}%</td>
          <td class="${(s.netPnlUsd ?? s.netPnlPct) >= 0 ? 'pos' : 'neg'}">${s.netPnlPct > 0 ? '+' : ''}${s.netPnlPct}%${s.netPnlUsd != null ? ` (${fmtUsdSigned(s.netPnlUsd)})` : ''}</td>
        </tr>
      `).join('');
  }

  // Recent Closed
  if (!card.recentClosedTrades?.length) {
    $('paperClosedBody').innerHTML = `<tr><td colspan="5" class="empty-cell">No closed paper trades yet.</td></tr>`;
  } else {
    $('paperClosedBody').innerHTML = card.recentClosedTrades
      .map((tr, idx) => `
        <tr class="trade-clickable" data-closed-idx="${idx}">
          <td><div class="sym">${tr.symbol}</div><div class="sub-val">${tr.exchange}${isComp && tr.marginUsd ? ` · $${tr.marginUsd}×${tr.leverage || 3}x` : ''}</div></td>
          <td>${tr.state.replace(/_/g, ' ')} (${tr.direction})</td>
          <td>${fmtPrice(tr.entryPrice)} → ${fmtPrice(tr.exitPrice)}</td>
          <td><span class="badge badge-slate">${tr.exitReason}</span></td>
          <td class="${tr.pnlUsd > 0 ? 'pos' : 'neg'}">${fmtUsdSigned(tr.pnlUsd)}<div class="sub-val">${tr.netPnlPct > 0 ? '+' : ''}${tr.netPnlPct}%</div></td>
        </tr>
      `).join('');

    $('paperClosedBody').querySelectorAll('tr[data-closed-idx]').forEach((row) => {
      row.addEventListener('click', () => {
        const tr = card.recentClosedTrades[Number(row.dataset.closedIdx)];
        if (tr) openTradeChartModal(tr, false);
      });
    });
  }

  // Recent Vetoes (always shown from Wallet A so squeeze vetoes stay visible)
  const vetoes = latestPaperCardA?.recentVetoes || [];
  if (!vetoes.length) {
    $('paperVetoesBody').innerHTML = `<tr><td colspan="5" class="empty-cell">No Squeeze Trap vetoes logged yet.</td></tr>`;
  } else {
    $('paperVetoesBody').innerHTML = vetoes
      .map((v) => `
        <tr>
          <td><div class="sym">${v.symbol}</div><div class="sub-val">${v.exchange}</div></td>
          <td>${fmtPrice(v.price)}</td>
          <td class="warn">${v.fundingRatePct}%</td>
          <td>${v.oiChangePct > 0 ? '+' : ''}${v.oiChangePct}%</td>
          <td class="sub-val">${new Date(v.at).toLocaleTimeString()}</td>
        </tr>
      `).join('');
  }
}

async function fetchPaperScorecard() {
  if (paperInFlight) return;
  paperInFlight = true;
  try {
    const [resA, resB, resC, resC1m, resD, resD1m, resE, resE1m, resEMan, resM] = await Promise.all([
      fetch('/api/paper', { cache: 'no-store' }),
      fetch('/api/paper/b', { cache: 'no-store' }),
      fetch('/api/paper/c', { cache: 'no-store' }),
      fetch('/api/paper/c1m', { cache: 'no-store' }),
      fetch('/api/paper/d', { cache: 'no-store' }),
      fetch('/api/paper/d1m', { cache: 'no-store' }),
      fetch('/api/paper/e', { cache: 'no-store' }),
      fetch('/api/paper/e1m', { cache: 'no-store' }),
      fetch('/api/paper/e-manual', { cache: 'no-store' }),
      fetch('/api/paper/m', { cache: 'no-store' })
    ]);
    latestPaperCardA = await resA.json();
    latestPaperCardB = await resB.json();
    latestPaperCardC = resC.ok ? await resC.json() : null;
    latestPaperCardC1m = resC1m.ok ? await resC1m.json() : null;
    latestPaperCardD = resD.ok ? await resD.json() : null;
    latestPaperCardD1m = resD1m.ok ? await resD1m.json() : null;
    latestPaperCardE = resE.ok ? await resE.json() : null;
    latestPaperCardE1m = resE1m.ok ? await resE1m.json() : null;
    latestPaperCardEManual = resEMan.ok ? await resEMan.json() : null;
    latestPaperCardM = resM.ok ? await resM.json() : null;

    $('paperBadge').textContent = String((latestPaperCardA.openCount || 0) + (latestPaperCardA.closedCount || 0));
    $('walletBBadge').textContent = String((latestPaperCardB.openCount || 0) + (latestPaperCardB.closedCount || 0));
    if (latestPaperCardC && $('walletCBadge')) {
      $('walletCBadge').textContent = String((latestPaperCardC.openCount || 0) + (latestPaperCardC.closedCount || 0));
    }
    if (latestPaperCardD && $('walletDBadge')) {
      $('walletDBadge').textContent = String((latestPaperCardD.openCount || 0) + (latestPaperCardD.closedCount || 0));
    }
    if (latestPaperCardE && $('walletEBadge')) {
      $('walletEBadge').textContent = String((latestPaperCardE.openCount || 0) + (latestPaperCardE.closedCount || 0));
    }
    if (latestPaperCardM && $('walletMBadge')) {
      $('walletMBadge').textContent = String((latestPaperCardM.openCount || 0) + (latestPaperCardM.closedCount || 0));
    }

    renderAbCompareBar();
    renderActiveWalletDetails();
    syncPriceWebSocket();
  } catch (err) {
    $('paperKpis').innerHTML = `<div class="kpi"><div class="label neg">Error loading scorecard</div><div class="value">${err.message}</div></div>`;
  } finally {
    paperInFlight = false;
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
  if (!data?.tokens) return;
  const q = searchQuery.trim().toUpperCase();
  let tokens =
    activeFilter === 'ALL'
      ? data.tokens
      : data.tokens.filter((t) => t.state.code === activeFilter);
  if (q) {
    tokens = tokens.filter((t) => t.symbol.toUpperCase().includes(q));
  }

  if (!tokens.length) {
    const hint = q
      ? `"${q}" is not in the current top-18 scan — press Enter or click Lookup to inspect it live (read-only).`
      : 'No tokens currently in this state.';
    $('scannerBody').innerHTML = `<tr><td colspan="8" class="empty-cell">${hint}</td></tr>`;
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
      pinnedLookupToken = null;
      selectedSymbol = row.dataset.sym;
      renderTable(lastPayload);
      const token = lastPayload.tokens.find((x) => x.symbol === selectedSymbol);
      if (token) renderInspector(token, false);
    });
  });
}

function renderInspector(t, isReadOnlyLookup = false) {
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

  const roBadge = isReadOnlyLookup ? '<span class="ro-pill">READ-ONLY LOOKUP</span>' : '';
  $('inspectorPanel').innerHTML = `
    <div class="ins-header">
      <div>
        <h2 class="ins-title">${t.symbol} <span class="sub-val">${t.exchange}</span> ${roBadge}</h2>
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
      ${(p.direction === 'LONG' || p.direction === 'SHORT') && p.stopLoss && p.tp1 && p.tp2 ? (() => {
        const openInM = (latestPaperCardM?.openTrades || []).find((x) => x.symbol === t.symbol);
        return openInM
          ? `<div class="manual-bar"><span class="sub-val">Open in <strong>Wallet M</strong> (${fmtUsdSigned(openInM.unrealizedPnlUsd)})</span><button id="insManualCloseBtn" class="btn-manual-close">Close in Wallet M</button></div>`
          : `<div class="manual-bar"><span class="sub-val">Wallet M (Manual · Auto SL/TP)</span><button id="insManualOpenBtn" class="btn-manual-open">Open in Wallet M ($100×3x)</button></div>`;
      })() : ''}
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

  const openBtn = $('insManualOpenBtn');
  if (openBtn) {
    openBtn.addEventListener('click', () => openManualTradeFromToken(t, openBtn));
  }
  const closeBtn = $('insManualCloseBtn');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      const openInM = (latestPaperCardM?.openTrades || []).find((x) => x.symbol === t.symbol);
      if (openInM) closeManualTrade({ id: openInM.id, symbol: openInM.symbol, exitPrice: t.price || openInM.lastPrice }, closeBtn);
    });
  }
}

// View switching (Live Scanner <-> Paper Scorecard)
$('viewSwitcher').querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('viewSwitcher').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeView = btn.dataset.view;
    if (activeView === 'paper') {
      $('scannerView').classList.add('hidden');
      $('paperView').classList.remove('hidden');
      fetchPaperScorecard();
    } else {
      $('paperView').classList.add('hidden');
      $('scannerView').classList.remove('hidden');
    }
    setupPaperSyncTimer();
  });
});

// Top-level wallet switcher (A / B / C / D / M)
$('walletSwitcher').querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => setActiveWallet(btn.dataset.wallet));
});

// Inline Live Tick / Closed 1m / Manual switcher inside Wallet C, D & E
$('execModeSwitcher')?.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => setExecMode(btn.dataset.exec));
});
$('autoTradeToggleChk')?.addEventListener('change', (e) => {
  toggleWalletEAutoTrade(e.target.checked);
});

// Source switching
$('sourceSwitcher').querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('sourceSwitcher').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentSource = btn.dataset.source;
    selectedSymbol = null;
    fetchScan(true);
  });
});

async function lookupCoin() {
  const raw = ($('tokenSearch').value || '').trim();
  if (!raw) return;
  const norm = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const exact = lastPayload?.tokens?.find((t) => t.symbol === norm || t.symbol === `${norm}USDT`);
  if (exact) {
    pinnedLookupToken = null;
    selectedSymbol = exact.symbol;
    renderTable(lastPayload);
    renderInspector(exact, false);
    return;
  }
  const btn = $('lookupBtn');
  btn.textContent = 'Looking up…';
  btn.disabled = true;
  try {
    const src = currentSource === 'sim' ? 'binance' : currentSource;
    const res = await fetch(`/api/lookup?symbol=${encodeURIComponent(raw)}&source=${encodeURIComponent(src)}`, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok || !data.token) throw new Error(data.error || 'Coin not found');
    pinnedLookupToken = data.token;
    selectedSymbol = data.token.symbol;
    renderInspector(data.token, true);
  } catch (err) {
    $('inspectorPanel').innerHTML = `<div class="inspector-empty"><h3 class="neg">Lookup failed</h3><p>${err.message}</p></div>`;
  } finally {
    btn.textContent = 'Lookup';
    btn.disabled = false;
  }
}

$('tokenSearch').addEventListener('input', (e) => {
  searchQuery = e.target.value || '';
  $('clearSearchBtn').classList.toggle('hidden', !searchQuery.trim());
  if (lastPayload) renderTable(lastPayload);
});
$('tokenSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') lookupCoin();
});
$('lookupBtn').addEventListener('click', lookupCoin);
$('clearSearchBtn').addEventListener('click', () => {
  $('tokenSearch').value = '';
  searchQuery = '';
  pinnedLookupToken = null;
  $('clearSearchBtn').classList.add('hidden');
  if (lastPayload) {
    renderTable(lastPayload);
    if (lastPayload.tokens.length) {
      selectedSymbol = lastPayload.tokens[0].symbol;
      renderInspector(lastPayload.tokens[0], false);
    }
  }
});

$('refreshBtn').addEventListener('click', () => {
  fetchScan(true);
  fetchPaperScorecard();
});
$('refreshPaperBtn').addEventListener('click', fetchPaperScorecard);

function setupPaperSyncTimer() {
  if (paperSyncTimer) {
    clearInterval(paperSyncTimer);
    paperSyncTimer = null;
  }
  if (activeView === 'paper' && $('autoRefresh').checked) {
    paperSyncTimer = setInterval(fetchPaperScorecard, 3000);
  }
}

function setupAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if ($('autoRefresh').checked) {
    refreshTimer = setInterval(() => {
      fetchScan(false);
      if (activeView !== 'paper') fetchPaperScorecard();
    }, 20000);
    syncPriceWebSocket();
  } else {
    disconnectPriceWs();
  }
  setupPaperSyncTimer();
}
$('autoRefresh').addEventListener('change', setupAutoRefresh);

// ============================================================================
// READ-ONLY TRADE CHART & CANDLESTICK REPLAY MODAL (ZERO IMPACT ON WALLETS)
// ============================================================================
const tcState = {
  open: false,
  trade: null,
  isOpenTrade: false,
  candles: [],
  idx: 0,
  entryCandleIdx: 0,
  playing: false,
  speed: 10,
  rafId: null,
  lastStep: 0
};

function fmtShortTime(ts) {
  const d = new Date(ts);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function stopTcReplay() {
  tcState.playing = false;
  if (tcState.rafId) { cancelAnimationFrame(tcState.rafId); tcState.rafId = null; }
  if ($('tcPlayBtn')) $('tcPlayBtn').textContent = '▶ Replay';
}

function closeTradeChartModal() {
  stopTcReplay();
  tcState.open = false;
  $('tradeChartModal')?.classList.add('hidden');
}

function drawTradeModalCanvas() {
  const canvas = $('tcCanvas');
  if (!canvas || !tcState.trade || !tcState.candles.length) return;
  const tr = tcState.trade;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(300, Math.floor(rect.width * dpr));
  canvas.height = Math.max(220, Math.floor(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const W = rect.width;
  const H = rect.height;
  ctx.clearRect(0, 0, W, H);

  const shown = tcState.candles.slice(0, Math.max(1, tcState.idx + 1));
  const totalSlots = Math.max(shown.length, Math.min(tcState.candles.length, 45));
  const pad = { l: 68, r: 78, t: 20, b: 24 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const initSl = tr.initialStopLoss ?? tr.stopLoss;
  const curSl = tr.stopLoss;
  const levels = [tr.entryPrice, initSl, curSl, tr.tp1, tr.tp2].filter((v) => Number.isFinite(v) && v > 0);
  let minP = Math.min(...levels);
  let maxP = Math.max(...levels);
  for (const c of tcState.candles) {
    if (c[3] < minP) minP = c[3];
    if (c[2] > maxP) maxP = c[2];
  }
  const pPad = (maxP - minP) * 0.08 || maxP * 0.01;
  minP -= pPad;
  maxP += pPad;

  const yOf = (p) => pad.t + plotH - ((p - minP) / Math.max(1e-9, maxP - minP)) * plotH;
  const stepW = plotW / Math.max(1, totalSlots);
  const barW = Math.max(2, Math.min(9, stepW * 0.68));

  // Grid
  ctx.strokeStyle = 'rgba(35,44,63,0.65)';
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillStyle = '#8b9bb4';
  for (let s = 0; s <= 4; s++) {
    const val = minP + ((maxP - minP) * s) / 4;
    const y = yOf(val);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
    ctx.fillText(fmtPrice(val), 4, y + 3);
  }

  const drawLvl = (price, color, label, dashed = true) => {
    if (!Number.isFinite(price) || price < minP || price > maxP) return;
    const y = yOf(price);
    ctx.save();
    if (dashed) ctx.setLineDash([4, 4]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = color;
    ctx.font = 'bold 10px ui-monospace, Menlo, monospace';
    ctx.fillText(label, W - pad.r + 5, y + 3);
  };

  drawLvl(initSl, '#f43f5e', 'HARD SL');
  if (curSl && Math.abs(curSl - initSl) / Math.max(1e-9, initSl) > 0.0005) {
    drawLvl(curSl, '#f59e0b', tr.lockActive ? 'LOCK SL' : tr.tp1Filled ? 'BE SL' : 'TRAIL SL');
  }
  drawLvl(tr.entryPrice, '#38bdf8', 'ENTRY', false);
  drawLvl(tr.tp1, '#10b981', `TP1 ${Math.round((tr.tp1ScaleOutPct ?? 0.5) * 100)}%`);
  drawLvl(tr.tp2, '#34d399', 'TP2');

  const entryMs = new Date(tr.entryTime).getTime();
  const exitMs = tr.exitTime ? new Date(tr.exitTime).getTime() : null;
  let entryMarked = false;
  let exitMarked = false;

  for (let i = 0; i < shown.length; i++) {
    const [cts, o, h, l, c] = shown[i];
    const x = pad.l + (i + 0.5) * stepW;
    const col = c >= o ? '#10b981' : '#f43f5e';
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, yOf(h)); ctx.lineTo(x, yOf(l)); ctx.stroke();
    const top = yOf(Math.max(o, c));
    const bot = yOf(Math.min(o, c));
    ctx.fillRect(x - barW / 2, top, barW, Math.max(1.5, bot - top));

    if (!entryMarked && cts >= entryMs) {
      entryMarked = true;
      ctx.beginPath(); ctx.arc(x, yOf(tr.entryPrice), 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.4; ctx.stroke();
    }
    if (exitMs && !exitMarked && cts >= exitMs) {
      exitMarked = true;
      ctx.beginPath(); ctx.arc(x, yOf(tr.exitPrice ?? c), 5, 0, Math.PI * 2);
      ctx.fillStyle = (tr.pnlUsd ?? tr.netPnlPct ?? 0) >= 0 ? '#34d399' : '#fb7185'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6; ctx.stroke();
    }
  }

  const curBar = shown[shown.length - 1];
  $('tcClock').textContent = `${fmtShortTime(curBar[0])} · ${fmtPrice(curBar[4])}`;
  $('tcScrubber').value = String(tcState.idx);
}

function tcLoop(now) {
  if (!tcState.playing) return;
  const step = Math.floor(((now - tcState.lastStep) / 1000) * tcState.speed);
  if (step >= 1) {
    tcState.lastStep = now;
    tcState.idx = Math.min(tcState.candles.length - 1, tcState.idx + step);
    drawTradeModalCanvas();
    if (tcState.idx >= tcState.candles.length - 1) {
      stopTcReplay();
      return;
    }
  }
  tcState.rafId = requestAnimationFrame(tcLoop);
}

async function openTradeChartModal(tr, isOpenTrade) {
  stopTcReplay();
  tcState.open = true;
  tcState.trade = tr;
  tcState.isOpenTrade = isOpenTrade;
  tcState.candles = [];
  tcState.idx = 0;

  const modal = $('tradeChartModal');
  modal.classList.remove('hidden');
  const statusTag = isOpenTrade
    ? `OPEN · Live ${fmtPrice(tr.lastPrice ?? tr.entryPrice)}`
    : `${tr.exitReason || 'CLOSED'} · ${fmtUsdSigned(tr.pnlUsd)} (${tr.netPnlPct > 0 ? '+' : ''}${tr.netPnlPct}%)`;
  $('tcTitle').textContent = `${tr.symbol} · ${tr.state.replace(/_/g, ' ')} (${tr.direction})`;
  $('tcSub').textContent = `${statusTag} · Entry ${fmtPrice(tr.entryPrice)} · SL ${fmtPrice(tr.stopLoss)} · TP1 ${fmtPrice(tr.tp1)} · TP2 ${fmtPrice(tr.tp2)}`;
  $('tcStatusOverlay').textContent = `Loading live candles for ${tr.symbol}…`;
  $('tcStatusOverlay').classList.remove('hidden');
  $('tcStatsBar').innerHTML = '';

  const entryMs = new Date(tr.entryTime).getTime();
  const endMs = isOpenTrade ? Date.now() : (new Date(tr.exitTime || Date.now()).getTime());
  const durMins = Math.max(1, Math.round((endMs - entryMs) / 60_000));
  const interval = durMins > 300 ? '5m' : '1m';
  const stepMs = interval === '5m' ? 300_000 : 60_000;
  const fetchStart = entryMs - 20 * stepMs;
  const fetchEnd = isOpenTrade ? Date.now() : endMs + 15 * stepMs;

  try {
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(tr.symbol)}&interval=${interval}&startTime=${fetchStart}&endTime=${fetchEnd}&limit=1000`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Binance klines HTTP ${res.status} (${tr.symbol} may not be listed on Binance Futures)`);
    const raw = await res.json();
    if (!Array.isArray(raw) || !raw.length) throw new Error('No candles returned for this trade window.');

    tcState.candles = raw.map((k) => [Number(k[0]), Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4])]);
    tcState.entryCandleIdx = Math.max(0, tcState.candles.findIndex((c) => c[0] >= entryMs));
    tcState.idx = tcState.candles.length - 1;

    $('tcScrubber').max = String(tcState.candles.length - 1);
    $('tcScrubber').value = String(tcState.idx);
    $('tcStartLbl').textContent = fmtShortTime(tcState.candles[0][0]);
    $('tcEndLbl').textContent = fmtShortTime(tcState.candles.at(-1)[0]);
    $('tcStatusOverlay').classList.add('hidden');

    // Compute exact MFE / MAE during trade window
    const isShort = tr.direction === 'SHORT';
    let mfePct = 0, maePct = 0;
    for (const c of tcState.candles) {
      if (c[0] < entryMs) continue;
      if (!isOpenTrade && c[0] > endMs + stepMs) break;
      const fav = isShort ? ((tr.entryPrice - c[3]) / tr.entryPrice) * 100 : ((c[2] - tr.entryPrice) / tr.entryPrice) * 100;
      const adv = isShort ? ((c[2] - tr.entryPrice) / tr.entryPrice) * 100 : ((tr.entryPrice - c[3]) / tr.entryPrice) * 100;
      if (fav > mfePct) mfePct = fav;
      if (adv > maePct) maePct = adv;
    }
    const tp1Dist = Math.abs(tr.tp1 - tr.entryPrice) / tr.entryPrice * 100;
    const tp1Reach = tp1Dist > 0 ? Math.min(999, Math.round((mfePct / tp1Dist) * 100)) : 0;
    const m = tr.snapshotMetrics || {};
    const metricHint = m.zScore != null || m.spotCvdSlope != null
      ? `Z ${m.zScore ?? '—'}σ · Spot CVD ${m.spotCvdSlope ?? '—'} · OI ${m.oiChangePct ?? '—'}%`
      : `Interval: ${interval} (${tcState.candles.length} bars)`;

    $('tcStatsBar').innerHTML = `
      <div class="tc-stat"><div class="k">Peak Profit (MFE)</div><div class="v pos">+${mfePct.toFixed(2)}%</div><div class="sub-val">${tp1Reach}% of TP1 (${tp1Dist.toFixed(2)}%)</div></div>
      <div class="tc-stat"><div class="k">Max Adverse (MAE)</div><div class="v neg">-${maePct.toFixed(2)}%</div><div class="sub-val">Worst drawdown in trade</div></div>
      <div class="tc-stat"><div class="k">Duration</div><div class="v">${durMins >= 60 ? `${Math.floor(durMins/60)}h ${durMins%60}m` : `${durMins}m`}</div><div class="sub-val">${interval} candles</div></div>
      <div class="tc-stat"><div class="k">TP1 Status</div><div class="v ${tr.tp1Filled ? 'pos' : ''}">${tr.tp1Filled ? 'HIT (50% → BE)' : 'Not hit'}</div><div class="sub-val">${tr.lockActive ? 'Profit Lock Active' : (tr.exitReason || 'Active')}</div></div>
      <div class="tc-stat"><div class="k">Entry Snapshot</div><div class="v" style="font-size:11.5px">${metricHint}</div><div class="sub-val">Read-only chart view</div></div>
    `;

    drawTradeModalCanvas();
  } catch (err) {
    $('tcStatusOverlay').innerHTML = `<span class="neg">Could not load chart: ${err.message}</span>`;
  }
}

$('tcCloseBtn')?.addEventListener('click', closeTradeChartModal);
$('tradeChartModal')?.addEventListener('click', (e) => { if (e.target.id === 'tradeChartModal') closeTradeChartModal(); });
$('tcPlayBtn')?.addEventListener('click', () => {
  if (!tcState.candles.length) return;
  if (tcState.playing) { stopTcReplay(); return; }
  if (tcState.idx >= tcState.candles.length - 1) tcState.idx = Math.max(0, tcState.entryCandleIdx - 5);
  tcState.playing = true;
  tcState.lastStep = performance.now();
  $('tcPlayBtn').textContent = '⏸ Pause';
  tcState.rafId = requestAnimationFrame(tcLoop);
});
$('tcRestartBtn')?.addEventListener('click', () => {
  stopTcReplay();
  if (!tcState.candles.length) return;
  tcState.idx = Math.max(0, tcState.entryCandleIdx - 5);
  drawTradeModalCanvas();
});
$('tcScrubber')?.addEventListener('input', (e) => {
  stopTcReplay();
  tcState.idx = Number(e.target.value);
  drawTradeModalCanvas();
});
$('tcSpeedGroup')?.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('tcSpeedGroup').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    tcState.speed = Number(btn.dataset.spd);
  });
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tcState.open) closeTradeChartModal();
});
window.addEventListener('resize', () => { if (tcState.open) drawTradeModalCanvas(); });

fetchScan(true);
fetchPaperScorecard();
setupAutoRefresh();
