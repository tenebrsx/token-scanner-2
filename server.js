import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, STATES } from './src/config.js';
import { runScan } from './src/engine/scanner.js';
import { evaluateToken } from './src/engine/stateMachine.js';
import { fetchAndBacktest } from './src/backtest/runner.js';
import { getPaperScorecard } from './src/backtest/paperLogger.js';
import { getWalletBScorecard } from './src/backtest/shadowWalletB.js';
import { getWalletCScorecard } from './src/backtest/shadowWalletC.js';
import { getWalletC1mScorecard } from './src/backtest/shadowWalletC1m.js';
import { getWalletDScorecard } from './src/backtest/shadowWalletD.js';
import { getWalletD1mScorecard } from './src/backtest/shadowWalletD1m.js';
import { getWalletEScorecard } from './src/backtest/shadowWalletE.js';
import { getWalletE1mScorecard } from './src/backtest/shadowWalletE1m.js';
import { getWalletEManualScorecard, setWalletEManualAutoTrade, openWalletEManualTrade, closeWalletEManualTrade } from './src/backtest/shadowWalletEManual.js';
import { getManualWalletScorecard, openManualWalletTrade, closeManualWalletTrade } from './src/backtest/manualWalletM.js';
import { lookupSingleToken } from './src/exchanges/singleLookup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // --- API Routes ---
    if (pathname === '/api/health') {
      return sendJson(res, 200, {
        status: 'ok',
        port: CONFIG.port,
        defaultSource: CONFIG.defaultSource,
        timestamp: new Date().toISOString()
      });
    }

    if (pathname === '/api/rules') {
      return sendJson(res, 200, {
        weights: CONFIG.weights,
        thresholds: CONFIG.thresholds,
        states: STATES
      });
    }

    if (pathname === '/api/scan') {
      const source = url.searchParams.get('source') || CONFIG.defaultSource;
      const limit = Number(url.searchParams.get('limit') || CONFIG.scanLimit);
      const force = url.searchParams.get('force') === '1';
      const data = await runScan({ source, limit, force });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/paper') {
      const scorecard = await getPaperScorecard();
      return sendJson(res, 200, scorecard);
    }

    if (pathname === '/api/paper/b') {
      const scorecardB = await getWalletBScorecard();
      return sendJson(res, 200, scorecardB);
    }

    if (pathname === '/api/paper/c') {
      const scorecardC = await getWalletCScorecard();
      return sendJson(res, 200, scorecardC);
    }

    if (pathname === '/api/paper/c1m') {
      const scorecardC1m = await getWalletC1mScorecard();
      return sendJson(res, 200, scorecardC1m);
    }

    if (pathname === '/api/paper/d') {
      const scorecardD = await getWalletDScorecard();
      return sendJson(res, 200, scorecardD);
    }

    if (pathname === '/api/paper/d1m') {
      const scorecardD1m = await getWalletD1mScorecard();
      return sendJson(res, 200, scorecardD1m);
    }

    if (pathname === '/api/paper/e') {
      const scorecardE = await getWalletEScorecard();
      return sendJson(res, 200, scorecardE);
    }

    if (pathname === '/api/paper/e1m') {
      const scorecardE1m = await getWalletE1mScorecard();
      return sendJson(res, 200, scorecardE1m);
    }

    if (pathname === '/api/paper/e-manual' && req.method === 'GET') {
      const scorecardEM = await getWalletEManualScorecard();
      return sendJson(res, 200, scorecardEM);
    }

    if (pathname === '/api/paper/e-manual/toggle' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const scorecard = await setWalletEManualAutoTrade(Boolean(body.enabled));
        return sendJson(res, 200, { scorecard });
      } catch (err) {
        return sendJson(res, 400, { error: err.message || 'Failed to toggle auto-trade' });
      }
    }

    if (pathname === '/api/paper/e-manual/open' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await openWalletEManualTrade(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { error: err.message || 'Failed to open Wallet E manual trade' });
      }
    }

    if (pathname === '/api/paper/e-manual/close' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await closeWalletEManualTrade(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { error: err.message || 'Failed to close Wallet E manual trade' });
      }
    }

    if (pathname === '/api/paper/m' && req.method === 'GET') {
      const scorecardM = await getManualWalletScorecard();
      return sendJson(res, 200, scorecardM);
    }

    if (pathname === '/api/paper/m/open' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await openManualWalletTrade(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { error: err.message || 'Failed to open manual trade' });
      }
    }

    if (pathname === '/api/paper/m/close' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await closeManualWalletTrade(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { error: err.message || 'Failed to close manual trade' });
      }
    }

    if (pathname === '/api/lookup') {
      const symbol = url.searchParams.get('symbol') || '';
      const source = url.searchParams.get('source') || CONFIG.defaultSource;
      const result = await lookupSingleToken({ symbol, source });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/backtest') {
      const symbol = url.searchParams.get('symbol') || 'SIMUSDT';
      const source = url.searchParams.get('source') || 'sim';
      const limit = Number(url.searchParams.get('limit') || 300);
      const report = await fetchAndBacktest({ symbol, source, limit });
      return sendJson(res, 200, report);
    }

    // Custom single-snapshot evaluation endpoint (for backtesting or piping external bot data)
    if (pathname === '/api/evaluate' && req.method === 'POST') {
      const snapshot = await readJsonBody(req);
      const result = evaluateToken(snapshot);
      return sendJson(res, 200, result);
    }

    // --- Static Frontend Assets ---
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, safePath);

    if (!fullPath.startsWith(PUBLIC_DIR)) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }

    try {
      const content = await fs.readFile(fullPath);
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(content);
    } catch {
      return sendJson(res, 404, { error: 'Not found' });
    }
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

server.listen(CONFIG.port, '127.0.0.1', () => {
  console.log(`\n[token-scanner] Active-Read Indication System running at http://localhost:${CONFIG.port}`);
  console.log(`[token-scanner] Default source: ${CONFIG.defaultSource.toUpperCase()} (switchable in UI: MEXC / Binance / Sim)`);

  // Background forward-test loop: keeps scanning & grading paper trades even when no browser tab is open
  const bgMs = Number(process.env.BACKGROUND_SCAN_MS || 60_000);
  if (bgMs > 0 && CONFIG.defaultSource !== 'sim') {
    console.log(`[token-scanner] Background paper-logger active (every ${Math.round(bgMs / 1000)}s -> data/paper_trades.json)\n`);
    const tick = () => runScan({ source: CONFIG.defaultSource, force: true }).catch(() => {});
    tick();
    setInterval(tick, bgMs);
  } else {
    console.log('');
  }
});
