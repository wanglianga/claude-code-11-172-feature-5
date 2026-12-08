// 零依赖静态服务 + 可控通知延迟，行为对齐附件 lab.py
// - 静态资源 no-store，保证冷开每次都走完整渲染路径
// - /data/old.json 延迟 330ms、/data/current.json 延迟 40ms，
//   因此并行重连时第 41 版（released）先到、第 40 版（active）后到，
//   用于复验“逆序通知不得回退已确认状态”。
// - 渠道核对页（172-5）：/data/channel/*.json 提供三家组织状态，
//   ?fault=1 注入一次可复现的失败响应（已送达的失败也计入网络观测）；
//   POST /api/start-check 是“启动核验”的服务端权威判定，
//   待确认组织（乙/丙）一律拒绝，必须等本组织确认。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, 'public');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// 与附件 dist/lab.json 相同的延迟语义（毫秒）
const DELAY_MS = {
  '/data/old.json': 330,
  '/data/current.json': 40,
};

// 渠道组织状态的权威副本：启动核验只认真实台账，不接受页面传来的状态
const CHANNEL_ORDER = JSON.parse(
  await readFile(join(ROOT, 'data/channel/order.json'), 'utf-8'),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

// 读取并聚合请求体（设上限，避免无界缓冲）
function readBody(req, limit = 4 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 渠道核对页：启动核验的服务端权威判定
  if (pathname === '/api/start-check' && req.method === 'POST') {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch {
      sendJson(res, 400, { ok: false, reason: 'bad-json' });
      return;
    }
    const org = String(payload.org || '');
    const row = CHANNEL_ORDER[org];
    if (!row) {
      sendJson(res, 404, { ok: false, org, reason: 'unknown-org' });
      return;
    }
    // 只有本组织两席均已实际使用、无待确认席位时才允许启动
    const allowed = row.state === '已交付' && row.remaining === 0;
    sendJson(res, allowed ? 200 : 409, {
      ok: allowed,
      org,
      state: row.state,
      remaining: row.remaining,
      receipt: row.receipt,
      reason: allowed ? 'confirmed' : 'awaiting-org-confirmation',
    });
    return;
  }
  if (pathname === '/api/start-check') {
    res.writeHead(405, { allow: 'POST' });
    res.end('method not allowed');
    return;
  }

  const delay = DELAY_MS[pathname];
  if (delay) await sleep(delay);

  let relative = pathname === '/' ? '/index.html' : pathname;
  const safe = normalize(relative).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(ROOT, safe);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }

  // 故障注入：渠道组织状态 URL 携带 ?fault=1 时返回 500。
  // 用于复验“已送达的失败响应也计入 Chromium 实际收到的响应数”，
  // 且页面必须把失败留给本组织面板，不得拿别家数据顶替。
  if (url.searchParams.get('fault') === '1' && /^\/data\/channel\/[^/]+\.json$/.test(pathname)) {
    res.writeHead(500, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ ok: false, reason: 'injected-failure' }));
    return;
  }

  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`席位管理服务已启动: http://${HOST}:${PORT}`);
});
