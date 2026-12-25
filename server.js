import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, STATES } from './src/config.js';
import { runScan } from './src/engine/scanner.js';
import { evaluateToken } from './src/engine/stateMachine.js';
import { fetchAndBacktest } from './src/backtest/runner.js';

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
  console.log(`[token-scanner] Default source: ${CONFIG.defaultSource.toUpperCase()} (switchable in UI: MEXC / Binance / Sim)\n`);
});
