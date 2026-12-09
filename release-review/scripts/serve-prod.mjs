// 生产构建静态服务器：托管 frontend/dist，并把 /api 反代到 FastAPI(127.0.0.1:8000)。
// 仅用 Node 内置模块，供取证矩阵使用“同一生产构建”。
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REVIEW_ROOT = path.resolve(__dirname, '..');
export const DIST_DIR = process.env.FRONTEND_DIST ?? '/workspace/frontend/dist';
export const API_TARGET = process.env.API_TARGET ?? 'http://127.0.0.1:8000';
export const PORT = Number(process.env.PROD_PORT ?? 4173);
export const HOST = process.env.PROD_HOST ?? '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

function proxyApi(req, res) {
  const target = new URL(req.url, API_TARGET);
  const proxyReq = http.request(
    {
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, message: `api proxy error: ${err.message}` }));
  });
  req.pipe(proxyReq);
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let rel = decodeURIComponent(url.pathname);
  if (rel.startsWith('/api/')) return proxyApi(req, res);
  if (rel === '/') rel = '/index.html';
  let filePath = path.join(DIST_DIR, rel);
  if (!filePath.startsWith(DIST_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const st = await stat(filePath);
    if (st.isDirectory()) filePath = path.join(filePath, 'index.html');
  } catch {
    filePath = path.join(DIST_DIR, 'index.html'); // SPA history fallback
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  createReadStream(filePath).on('error', () => {
    res.writeHead(404); res.end('not found');
  }).pipe(res);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = http.createServer((req, res) => {
    serveStatic(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`server error: ${err.message}`);
    });
  });
  server.listen(PORT, HOST, () => {
    console.log(JSON.stringify({ prodServer: `http://${HOST}:${PORT}`, dist: DIST_DIR, apiProxy: API_TARGET }));
  });
}
