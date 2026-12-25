/**
 * Opt-in Telegram State-Transition Alerter.
 * Fires ONLY on high-signal transitions (FLIP_SHORT, STRONG_SHORT, STRONG_LONG,
 * CAPITULATION_FLIP, SQUEEZE_TRAP, FORCE_EXIT) with a per-symbol cooldown.
 */

const ACTIONABLE_ALERT_STATES = new Set([
  'FLIP_SHORT',
  'STRONG_SHORT',
  'STRONG_LONG',
  'CAPITULATION_FLIP',
  'SQUEEZE_TRAP',
  'FORCE_EXIT'
]);

const lastAlertByKey = new Map();

export function shouldAlertTransition({ symbol, from, to, cooldownMins = 30, nowMs = Date.now() }) {
  if (!to || from === to) return false;
  if (!ACTIONABLE_ALERT_STATES.has(to)) return false;

  const key = `${symbol}:${to}`;
  const last = lastAlertByKey.get(key) || 0;
  if (nowMs - last < cooldownMins * 60 * 1000) return false;

  lastAlertByKey.set(key, nowMs);
  return true;
}

export function formatTelegramAlert(token, fromState) {
  const p = token.tradePlan || {};
  const m = token.metrics || {};
  const vetoLine = token.vetoes?.length
    ? `\n⚠️ HARD VETO: ${token.vetoes[0].reason}`
    : '';

  const planLines =
    p.direction && p.direction !== 'WAIT'
      ? `\n🎯 Plan (${p.direction}): Entry ${p.entryZone} | Hard SL ${p.stopLoss} | TP1 ${p.tp1} | TP2 ${p.tp2} (R:R ${p.rrRatio}x)`
      : '';

  return [
    `🚨 ${token.symbol} (${token.exchange})`,
    `State: ${fromState || 'INIT'} → ${token.state.label} (${token.convictionScore}/100)`,
    `Price: $${token.price} (${token.change24hPct > 0 ? '+' : ''}${token.change24hPct}%) | Funding: ${m.fundingRatePct}% | Z: ${m.zScore}σ`,
    `CVD: Spot ${m.spotCvdSlope} / Perp ${m.perpCvdSlope} | OI Δ: ${m.oiChangePct}%`,
    `Action: ${token.state.action}${vetoLine}${planLines}`
  ].join('\n');
}

export async function dispatchTransitionAlerts(transitions = [], tokens = []) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const cooldownMins = Number(process.env.ALERT_COOLDOWN_MINS || 30);

  if (!botToken || !chatId || !transitions.length) return { sent: 0 };

  const tokenMap = new Map(tokens.map((t) => [t.symbol, t]));
  let sent = 0;

  for (const tr of transitions) {
    if (!shouldAlertTransition({ symbol: tr.symbol, from: tr.from, to: tr.to, cooldownMins })) {
      continue;
    }
    const token = tokenMap.get(tr.symbol);
    if (!token) continue;

    const text = formatTelegramAlert(token, tr.from);
    try {
      const apiHost = process.env.TELEGRAM_API_HOST || 'api.telegram.org';
      await fetch(`https://${apiHost}/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text })
      });
      sent++;
    } catch {
      // Non-blocking: never break scanner loop on alert network errors
    }
  }

  return { sent };
}

export function clearAlertCooldowns() {
  lastAlertByKey.clear();
}
