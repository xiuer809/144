#!/usr/bin/env node
/**
 * 144 公网联机启动器
 *
 * 在电脑上启动本地服务，再用 Cloudflare Quick Tunnel 生成一个临时的
 * https://xxxx.trycloudflare.com 地址。朋友在任意网络打开这个地址即可。
 *
 * 不依赖 npm 包；首次运行会从 Cloudflare 官方 GitHub Release 下载
 * cloudflared 到 tools/ 目录。
 */
import { spawn } from 'node:child_process';
import { createWriteStream, chmodSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = String(process.env.PORT || '14400');
const IS_WINDOWS = process.platform === 'win32';
const TOOLS_DIR = join(ROOT, 'tools');
const DEFAULT_CLOUDFLARED = join(TOOLS_DIR, IS_WINDOWS ? 'cloudflared.exe' : 'cloudflared');
const DOWNLOAD_URL = IS_WINDOWS
  ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  : process.platform === 'darwin'
    ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-amd64.tgz'
    : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64';

let serverProc = null;
let tunnelProc = null;
let shuttingDown = false;
let publicUrl = '';

const URL_FILE = join(ROOT, 'online-url.txt');

function line(text = '') {
  console.log(text);
}

function fail(message) {
  console.error(`\n[错误] ${message}\n`);
  shutdown(1);
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (tunnelProc && !tunnelProc.killed) tunnelProc.kill();
  } catch {
    // ignore
  }
  try {
    if (serverProc && !serverProc.killed) serverProc.kill();
  } catch {
    // ignore
  }
  try {
    if (existsSync(URL_FILE)) unlinkSync(URL_FILE);
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(code), 400);
}

function resolveCloudflared() {
  if (process.env.CLOUDFLARED_PATH) {
    if (!existsSync(process.env.CLOUDFLARED_PATH)) {
      throw new Error(`CLOUDFLARED_PATH 指向的文件不存在：${process.env.CLOUDFLARED_PATH}`);
    }
    return process.env.CLOUDFLARED_PATH;
  }
  return DEFAULT_CLOUDFLARED;
}

async function downloadCloudflared(target) {
  mkdirSync(TOOLS_DIR, { recursive: true });
  line('  首次公网联机需要下载 Cloudflare Tunnel 客户端（约 50 MB）。');
  line(`  下载地址：${DOWNLOAD_URL}`);
  line('');
  let response;
  try {
    response = await fetch(DOWNLOAD_URL, { redirect: 'follow' });
  } catch (error) {
    throw new Error(`下载失败（${error.message}）。请检查网络，或手动下载 cloudflared 后放到 ${target}`);
  }
  if (!response.ok || !response.body) {
    throw new Error(`下载失败（HTTP ${response.status}）。请检查网络，或手动下载 cloudflared 后放到 ${target}`);
  }

  const temp = `${target}.download`;
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));
    const size = statSync(temp).size;
    if (size < 5_000_000) throw new Error('下载文件不完整');
    if (existsSync(target)) unlinkSync(target);
    renameSync(temp, target);
    if (!IS_WINDOWS) chmodSync(target, 0o755);
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // ignore
    }
    throw error;
  }

  line(`  客户端已保存到：${target}`);
  line('');
}

async function ensureCloudflared() {
  const target = resolveCloudflared();
  if (!existsSync(target)) {
    await downloadCloudflared(target);
  }
  return target;
}

async function waitForServer() {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(`本地服务启动失败（退出码 ${serverProc.exitCode}），端口 ${PORT} 可能已被占用。`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        signal: AbortSignal.timeout(800),
      });
      if (response.ok) return;
    } catch {
      // 服务还没起来，继续等
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  throw new Error('本地服务启动超时，请单独运行 start.bat 查看报错。');
}

function startServer() {
  line('  正在启动 144 本地服务...');
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT, ONLINE: '1' },
    stdio: 'inherit',
    windowsHide: true,
  });
  serverProc.on('error', (error) => fail(`无法启动本地服务：${error.message}`));
  serverProc.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`\n[提示] 本地服务已退出（退出码 ${code}）。`);
      shutdown(code || 1);
    }
  });
}

function startTunnel(cloudflared) {
  line('  正在创建公网访问地址...');
  line('  （Cloudflare 免费临时隧道，关闭本窗口后地址失效）');
  line('');

  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    fail('公网地址创建超时。请检查网络/防火墙，或重新运行 start-online.bat。');
  }, 60_000);

  const tunnelArgs = ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate', '--protocol', 'http2'];
  tunnelProc = spawn(
    cloudflared,
    tunnelArgs,
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );

  let logBuffer = '';
  const handleChunk = (chunk) => {
    const text = chunk.toString();
    logBuffer = `${logBuffer}${text}`.slice(-8_000);
    const match = logBuffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match && !settled) {
      settled = true;
      clearTimeout(timer);
      publicUrl = match[0];
      try {
        writeFileSync(URL_FILE, `${publicUrl}\n`, 'utf8');
      } catch {
        // ignore
      }
      line('');
      line('  ==========================================');
      line('   144 公网房间已开启');
      line('');
      line('   把这个网址发给朋友：');
      line(`   ${publicUrl}`);
      line('');
      line('   请自己也用这个网址打开并创建房间；');
      line('   再把 4 位房间码告诉朋友即可。');
      line('');
      line('   关闭本窗口后，这个地址立即失效。');
      line('  ==========================================');
      line('');
    } else if (!settled) {
      const useful = text
        .split(/\r?\n/)
        .filter((value) => value.trim() && !value.includes('Starting tunnel') && !value.includes('INF'))
        .join('\n');
      if (useful) line(`  [tunnel] ${useful}`);
    }
  };

  tunnelProc.stdout.on('data', handleChunk);
  tunnelProc.stderr.on('data', handleChunk);
  tunnelProc.on('error', (error) => fail(`无法启动 cloudflared：${error.message}`));
  tunnelProc.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`\n[提示] 公网隧道已关闭（退出码 ${code}）。`);
      shutdown(code || 1);
    }
  });
}

async function ensurePortFree() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      signal: AbortSignal.timeout(800),
    });
    if (response.ok) {
      throw new Error(`端口 ${PORT} 上已经有一个 144 服务在运行；请先关闭它，再启动公网联机。`);
    }
  } catch (error) {
    if (error.message.includes('已经有一个 144 服务')) throw error;
    // 端口空闲或不是 144 服务，继续启动，让 server.js 自己报端口冲突。
  }
}

async function main() {
  line('');
  line('  ♠ ♥  144  ·  公网联机启动器  ♣ ♦');
  line('  ---------------------------------');
  line('');
  if (!existsSync(join(ROOT, 'server.js'))) {
    throw new Error('找不到 server.js，请在 144 项目目录中运行。');
  }

  await ensurePortFree();
  try {
    if (existsSync(URL_FILE)) unlinkSync(URL_FILE);
  } catch {
    // ignore
  }

  const cloudflared = await ensureCloudflared();
  startServer();
  await waitForServer();
  startTunnel(cloudflared);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (error) => fail(error.message));
process.on('unhandledRejection', (error) => fail(error?.message || String(error)));

main().catch((error) => fail(error.message));
