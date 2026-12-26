let currentSource = 'mexc';
let activeView = 'scanner';
let activeWallet = 'A'; // 'A' = Control | 'B' = Shadow | 'C' = Champion Compounding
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

  const rawPct = tr.tp1Filled
    ? legPct(tr.tp1) * 0.5 + legPct(curPrice) * 0.5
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
  const base = latestPaperCardA?.wsStreamBase || latestPaperCardB?.wsStreamBase || latestPaperCardC?.wsStreamBase;
  const allOpen = [
    ...(latestPaperCardA?.openTrades || []),
    ...(latestPaperCardB?.openTrades || []),
    ...(latestPaperCardC?.openTrades || [])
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

      if (activeWallet === walletKey) {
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

  // Update A/B comparison strip live for both wallets
  const abEq = $(`ab-eq-${walletKey}`);
  if (abEq) {
    abEq.textContent = `$${equity.toFixed(2)}`;
    abEq.className = `ab-eq ${equity > w.startingBalance ? 'pos' : equity < w.startingBalance ? 'neg' : ''}`;
  }
  const abRet = $(`ab-ret-${walletKey}`);
  if (abRet) {
    abRet.textContent = `${returnPct > 0 ? '+' : ''}${returnPct}%`;
  }

  if (activeWallet === walletKey) {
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
  updateLiveBadge(eventMs);

  if ((hitA || hitB || hitC) && Date.now() - lastTriggerSyncMs > 1500) {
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
  if (!a || !b) return;
  const wa = a.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0 };
  const wb = b.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0 };
  const wc = c?.wallet || { startingBalance: 1000, equity: 1000, returnPct: 0, positionMarginUsd: 100, leverage: 3 };
  const clsA = wa.equity > wa.startingBalance ? 'pos' : wa.equity < wa.startingBalance ? 'neg' : '';
  const clsB = wb.equity > wb.startingBalance ? 'pos' : wb.equity < wb.startingBalance ? 'neg' : '';
  const clsC = wc.equity > wc.startingBalance ? 'pos' : wc.equity < wc.startingBalance ? 'neg' : '';

  const cardCHtml = c ? `
    <div class="ab-card ${activeWallet === 'C' ? 'active' : ''}" data-pick="C">
      <div class="ab-top">
        <span class="ab-title">Wallet C · Champion (10% Comp)</span>
        <span id="ab-eq-C" class="ab-eq ${clsC}">$${wc.equity.toFixed(2)}</span>
      </div>
      <div class="sub-val">
        Return <strong id="ab-ret-C">${wc.returnPct > 0 ? '+' : ''}${wc.returnPct}%</strong> ·
        ${c.openCount} open / ${c.closedCount} closed · WR ${c.winRatePct}% (PF ${c.profitFactor}) ·
        Next: <strong>$${wc.positionMarginUsd}×${wc.leverage}x</strong> · SL≤8% · ${c.profitLocksCount || 0} locks
      </div>
    </div>` : '';

  $('abCompareBar').innerHTML = `
    <div class="ab-card ${activeWallet === 'A' ? 'active' : ''}" data-pick="A">
      <div class="ab-top">
        <span class="ab-title">Wallet A · Control (Untouched)</span>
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
        <span class="ab-title">Wallet B · Full Stack (Shadow A/B)</span>
        <span id="ab-eq-B" class="ab-eq ${clsB}">$${wb.equity.toFixed(2)}</span>
      </div>
      <div class="sub-val">
        Return <strong id="ab-ret-B">${wb.returnPct > 0 ? '+' : ''}${wb.returnPct}%</strong> ·
        ${b.openCount} open / ${b.closedCount} closed · WR ${b.winRatePct}% (PF ${b.profitFactor}) ·
        Watchlist: <strong>${b.watchlistCount || 0} armed</strong> (${b.watchlistFiresCount || 0} fired) · ${b.thesisExitsCount || 0} thesis exits
      </div>
    </div>
    ${cardCHtml}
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

function renderActiveWalletDetails() {
  const card = activeWallet === 'C' ? latestPaperCardC : activeWallet === 'B' ? latestPaperCardB : latestPaperCardA;
  if (!card) return;

  const isB = activeWallet === 'B';
  const isC = activeWallet === 'C';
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
  const label = isC
    ? `Wallet C (Champion): 10% Equity Comp ($${w.positionMarginUsd}×${w.leverage}x = $${w.notionalUsd} next · cap $250) · Short SL ≤ 8% · Profit Lock (+1×ATR) · Breadth ${card.lastBreadthGreenPct ?? 50}% · 8h Funding Engines`
    : isB
      ? `Wallet B (Full Stack): Fixed STRONG_LONG (Spot<90 · Z≥1 · OI≥10% · Fund≤0.01%) · 1.8×ATR Long SL · Watchlist Sniper · thesis exits`
      : `Wallet A (Control): $${w.startingBalance} start · $${w.positionMarginUsd} margin × ${w.leverage}x ($${w.notionalUsd}/trade)`;

  $('paperMeta').innerHTML = `${label} · Since ${started} <span id="liveTickBadge" class="live-pill ${wsConnected ? '' : 'offline'}"><span class="live-dot"></span>${wsConnected ? 'LIVE WS' : 'REST SYNC'} · ${formatMsTime(Date.now())}</span>`;

  const eqCls = w.equity > w.startingBalance ? 'pos' : w.equity < w.startingBalance ? 'neg' : '';
  const rCls = w.realizedPnlUsd > 0 ? 'pos' : w.realizedPnlUsd < 0 ? 'neg' : '';
  const uCls = w.unrealizedPnlUsd > 0 ? 'pos' : w.unrealizedPnlUsd < 0 ? 'neg' : '';
  const wrCls = card.winRatePct >= 55 ? 'pos' : card.closedCount ? 'warn' : '';

  const sixthKpi = isC
    ? `<div class="kpi"><div class="label">Champion Engines</div><div class="value warn">${card.profitLocksCount || 0} PL · ${card.shortSlCapsCount || 0} Cap</div><div class="sub-val">WL ${card.watchlistFiresCount || 0} · FU ${card.fundUnwindFiresCount || 0} · PF ${card.posPreFiresCount || 0} · Skips ${(card.breadthSkipsCount || 0) + (card.floorGuardSkipsCount || 0)}</div></div>`
    : isB
      ? `<div class="kpi"><div class="label">Watchlist / Thesis</div><div class="value warn">${card.watchlistCount || 0} / ${card.thesisExitsCount || 0}</div><div class="sub-val">${card.watchlistFiresCount || 0} sniper fires · 1.8×ATR Long SL</div></div>`
      : `<div class="kpi"><div class="label">Dodged Squeezes</div><div class="value warn">${card.vetoesLoggedCount || 0}</div><div class="sub-val">Hard Vetoes logged</div></div>`;

  $('paperKpis').innerHTML = `
    <div class="kpi"><div class="label">Wallet Equity</div><div id="kpi-equity" class="value ${eqCls}">$${w.equity.toFixed(2)}</div><div id="kpi-equity-sub" class="sub-val">${w.returnPct > 0 ? '+' : ''}${w.returnPct}% total</div></div>
    <div class="kpi"><div class="label">Available / Margin</div><div class="value">$${w.availableBalance.toFixed(0)}</div><div class="sub-val">$${w.marginInUse.toFixed(0)} in ${card.openCount} open${isC ? ` · Next $${w.positionMarginUsd}` : ''}</div></div>
    <div class="kpi"><div class="label">Realized PnL</div><div class="value ${rCls}">${fmtUsdSigned(w.realizedPnlUsd)}</div><div class="sub-val">${card.closedCount} closed trades</div></div>
    <div class="kpi"><div class="label">Unrealized PnL</div><div id="kpi-upnl" class="value ${uCls}">${fmtUsdSigned(w.unrealizedPnlUsd)}</div><div class="sub-val">Live mark-to-market</div></div>
    <div class="kpi"><div class="label">Win Rate / PF</div><div class="value ${wrCls}">${card.winRatePct}%</div><div class="sub-val">PF: ${card.profitFactor}</div></div>
    ${sixthKpi}
  `;

  // Mean Reversion Watchlist Sniper Panel (visible on Wallet B and Wallet C)
  const wlCard = $('watchlistCard');
  if (wlCard) {
    if (isB || isC) {
      wlCard.classList.remove('hidden');
      const wlEntries = card.watchlistEntries || [];
      const fundArmed = isC ? (card.fundArmedEntries || []) : [];
      $('watchlistCountBadge').textContent = isC
        ? `${wlEntries.length} WL · ${fundArmed.length} Funding Armed`
        : `${wlEntries.length} Armed`;
      $('watchlistFiresBadge').textContent = isC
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

  // Open trades
  if (!card.openTrades?.length) {
    const emptyMsg = isC
      ? 'No open Wallet C trades yet — waiting for Champion signals.'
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
        const liveStateSub = (isB || isC) && tr.currentScannerState
          ? `<div class="sub-val">Now: ${tr.currentScannerState.replace(/_/g, ' ')}</div>`
          : '';
        const slTag = tr.lockActive ? ' (PL)' : tr.tp1Filled ? ' (BE)' : tr.trailed ? ' (TR)' : '';
        return `
        <tr>
          <td><div class="sym">${tr.symbol}</div><div class="sub-val">${tr.exchange} · $${margin}×${lev}x</div></td>
          <td><span class="badge ${tr.direction === 'SHORT' ? 'badge-rose' : 'badge-emerald'}">${tr.state.replace(/_/g, ' ')}</span>${liveStateSub}</td>
          <td>${fmtPrice(tr.entryPrice)} → <strong id="live-price-${tr.symbol}">${fmtPrice(curP)}</strong><div id="live-pnl-${tr.symbol}" class="sub-val ${uUsd >= 0 ? 'pos' : 'neg'}">${fmtUsdSigned(uUsd)} (${uPct > 0 ? '+' : ''}${Number(uPct).toFixed(2)}%)</div></td>
          <td class="${tr.lockActive ? 'pos' : 'neg'}">${fmtPrice(tr.stopLoss)}${slTag}</td>
          <td class="pos">${fmtPrice(tr.tp1)} / ${fmtPrice(tr.tp2)}</td>
          <td class="sub-val">${new Date(tr.entryTime).toLocaleTimeString()}</td>
        </tr>
      `;
      }).join('');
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
      .map((tr) => `
        <tr>
          <td><div class="sym">${tr.symbol}</div><div class="sub-val">${tr.exchange}${isC && tr.marginUsd ? ` · $${tr.marginUsd}×${tr.leverage || 3}x` : ''}</div></td>
          <td>${tr.state.replace(/_/g, ' ')} (${tr.direction})</td>
          <td>${fmtPrice(tr.entryPrice)} → ${fmtPrice(tr.exitPrice)}</td>
          <td><span class="badge badge-slate">${tr.exitReason}</span></td>
          <td class="${tr.pnlUsd > 0 ? 'pos' : 'neg'}">${fmtUsdSigned(tr.pnlUsd)}<div class="sub-val">${tr.netPnlPct > 0 ? '+' : ''}${tr.netPnlPct}%</div></td>
        </tr>
      `).join('');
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
    const [resA, resB, resC] = await Promise.all([
      fetch('/api/paper', { cache: 'no-store' }),
      fetch('/api/paper/b', { cache: 'no-store' }),
      fetch('/api/paper/c', { cache: 'no-store' })
    ]);
    latestPaperCardA = await resA.json();
    latestPaperCardB = await resB.json();
    latestPaperCardC = resC.ok ? await resC.json() : null;

    $('paperBadge').textContent = String((latestPaperCardA.openCount || 0) + (latestPaperCardA.closedCount || 0));
    $('walletBBadge').textContent = String((latestPaperCardB.openCount || 0) + (latestPaperCardB.closedCount || 0));
    if (latestPaperCardC && $('walletCBadge')) {
      $('walletCBadge').textContent = String((latestPaperCardC.openCount || 0) + (latestPaperCardC.closedCount || 0));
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

// Wallet A <-> Wallet B switcher
$('walletSwitcher').querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => setActiveWallet(btn.dataset.wallet));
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

fetchScan(true);
fetchPaperScorecard();
setupAutoRefresh();
