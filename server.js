import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { RoomManager } from './server/room.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_DIR = path.join(__dirname, 'shared');
const PORT = Number(process.env.PORT || 14400);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const manager = new RoomManager({ onChange: broadcastRoom });
const sseClients = new Map(); // token -> Set<ServerResponse>
const heartbeat = setInterval(() => {
  for (const clients of sseClients.values()) {
    for (const res of clients) {
      try {
        res.write(': ping\n\n');
      } catch {
        // 连接已经断开，close 回调会清理。
      }
    }
  }
}, 20_000);
heartbeat.unref();

setInterval(() => manager.tick(), 500).unref();

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('请求内容太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求格式不正确'));
      }
    });
    req.on('error', reject);
  });
}

function sseWrite(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // 由 close 处理器清理。
  }
}

function broadcastRoom(room) {
  if (!room) return;
  for (const player of room.seats.filter(Boolean)) {
    if (player.isBot) continue;
    const clients = sseClients.get(player.token);
    if (!clients || clients.size === 0) continue;
    const snapshot = manager.snapshotFor(room, player);
    for (const res of clients) sseWrite(res, 'state', snapshot);
  }
}

function attachSse(req, res, token) {
  const session = manager.getSession(token);
  if (!session) {
    sendError(res, 401, '登录状态已失效，请重新进入房间');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.write('retry: 1500\n\n');

  let clients = sseClients.get(token);
  if (!clients) {
    clients = new Set();
    sseClients.set(token, clients);
  }
  const firstConnection = clients.size === 0;
  clients.add(res);
  sseWrite(res, 'state', manager.snapshotFor(session.room, session.player));
  if (firstConnection) manager.setConnected(token, true);

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    const set = sseClients.get(token);
    if (set) {
      set.delete(res);
      if (set.size === 0) {
        sseClients.delete(token);
        manager.setConnected(token, false);
      }
    }
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('close', cleanup);
}

function isPathInside(baseDir, candidate) {
  const relative = path.relative(baseDir, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function serveStatic(req, res, pathname) {
  let baseDir = PUBLIC_DIR;
  let relativePath;
  if (pathname === '/') {
    relativePath = 'index.html';
  } else if (pathname.startsWith('/shared/')) {
    baseDir = SHARED_DIR;
    relativePath = pathname.slice('/shared/'.length);
  } else {
    relativePath = pathname.slice(1);
  }
  let decoded;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    sendError(res, 400, '路径不正确');
    return;
  }
  const filePath = path.resolve(baseDir, decoded);
  if (!isPathInside(baseDir, filePath)) {
    sendError(res, 403, '禁止访问');
    return;
  }
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('not a file');
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    sendError(res, 404, '页面不存在');
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'",
  );

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    sendError(res, 400, '请求地址不正确');
    return;
  }
  const pathname = url.pathname;

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      const lanUrls = localAddresses().map((address) => `http://${address}:${PORT}`);
      let publicUrl = null;
      if (process.env.ONLINE === '1') {
        try {
          const value = fs.readFileSync(path.join(__dirname, 'online-url.txt'), 'utf8').trim();
          if (/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(value)) publicUrl = value;
        } catch {
          // 公网隧道尚未建立。
        }
      }
      sendJson(res, 200, {
        ok: true,
        rooms: manager.rooms.size,
        sessions: manager.sessions.size,
        lanUrls,
        lanUrl: lanUrls[0] || null,
        publicUrl,
        now: Date.now(),
      });
      return;
    }

    if (pathname === '/api/create' && req.method === 'POST') {
      const body = await readJson(req);
      const { room, player } = manager.createRoom(body.name, body.oldToken);
      sendJson(res, 200, {
        token: player.token,
        roomId: room.id,
        snapshot: manager.snapshotFor(room, player),
      });
      return;
    }

    if (pathname === '/api/join' && req.method === 'POST') {
      const body = await readJson(req);
      const { room, player } = manager.joinRoom(body.roomId, body.name, body.oldToken);
      sendJson(res, 200, {
        token: player.token,
        roomId: room.id,
        snapshot: manager.snapshotFor(room, player),
      });
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      const token = url.searchParams.get('token') || '';
      const session = manager.getSession(token);
      if (!session) {
        sendError(res, 401, '登录状态已失效，请重新进入房间');
        return;
      }
      sendJson(res, 200, { snapshot: manager.snapshotFor(session.room, session.player) });
      return;
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      attachSse(req, res, url.searchParams.get('token') || '');
      return;
    }

    if (pathname === '/api/action' && req.method === 'POST') {
      const body = await readJson(req);
      const result = manager.action(body.token, body);
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/leave' && req.method === 'POST') {
      const body = await readJson(req);
      manager.leave(body.token);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendError(res, 404, '接口不存在');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, 405, '不支持的请求方式');
      return;
    }
    await serveStatic(req, res, pathname);
  } catch (error) {
    if (!res.headersSent) {
      const status = /登录状态|房间不存在|房间已满|已经有人|已经开始/.test(error.message) ? 400 : 400;
      sendError(res, status, error.message || '服务器开小差了');
    } else {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }
});

function localAddresses() {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address);
    }
  }
  // 优先使用家用/办公局域网常见的私网地址，避免把虚拟网卡地址排在最前。
  const rank = (address) => {
    if (address.startsWith('192.168.')) return 0;
    if (address.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
    return 3;
  };
  return [...new Set(addresses)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请设置 PORT 环境变量后重试。`);
  } else {
    console.error(error);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ♠ ♥  144  ·  2–4 人联机扑克  ♣ ♦');
  console.log('  ---------------------------------');
  console.log(`  本机打开：http://localhost:${PORT}`);
  if (process.env.ONLINE === '1') {
    console.log('  公网模式：正在等待 Cloudflare 临时地址...');
  } else {
    for (const address of localAddresses()) {
      console.log(`  局域网（可选）：http://${address}:${PORT}`);
    }
    console.log('');
    console.log('  想让不同地方的朋友加入：双击 start-online.bat。');
  }
  console.log('  按 Ctrl+C 关闭服务。');
  console.log('');
});

function shutdown() {
  clearInterval(heartbeat);
  for (const clients of sseClients.values()) {
    for (const res of clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
