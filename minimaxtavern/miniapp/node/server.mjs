/**
 * server.mjs
 * MiniMaxTavern 独立轻应用服务端入口（完全原生、零外部依赖）。
 *
 * 供 MiniMax Code 轻应用（MiniApp）或本地开发脚本调用：
 *   export async function start({ listen, dataDir, signal, logger, bridgePort, pairKey })
 */
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePairKey } from './providers/account-bridge.mjs';
import { createBridgeClient } from './providers/bridge-client.mjs';
import { serviceError } from './locales/errors.mjs';
import { createTavern } from './tavern.mjs';

const CLIENT_DIR = fileURLToPath(new URL('../client/', import.meta.url));
const CLIENT_ROOT = path.resolve(CLIENT_DIR);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8'
};

function resolveClientAsset(urlPath) {
  let rel = urlPath === '/' || urlPath === '/tavern' || urlPath === '/tavern/'
    ? 'index.html'
    : urlPath.replace(/^\/+/, '');
  if (rel.startsWith('mt/')) rel = rel.slice(3);

  // Guard against path traversal with strict separator boundary check
  const normalized = path.normalize(rel);
  if (normalized.startsWith('..') || path.isAbsolute(normalized)) return null;
  const fullPath = path.resolve(CLIENT_ROOT, normalized);
  if (fullPath !== CLIENT_ROOT && !fullPath.startsWith(CLIENT_ROOT + path.sep)) return null;
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (!contentType) return null;
  return { fullPath, contentType };
}

async function readJsonBody(req, maxBytes = 24 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error('请求内容超过 24 MB 限制');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function createDegradedBridge(failReason, port) {
  return {
    status: () => ({
      online: false,
      failed: true,
      failReason: failReason || '账号连接桥初始化失败',
      model: '',
      sessionModel: '',
      bridgeVersion: 0,
      supportsModelSwitch: false,
      legacyBridgeWarning: false,
      legacyModelSwitchWarning: false,
      busy: false,
      stage: 'idle',
      activeJobModel: '',
      port,
      lastConnectedAt: 0
    }),
    cancel: () => ({ ok: false }),
    send: async () => {
      throw new Error(`账号连接桥不可用（${failReason || '初始化失败'}），请检查后重试或切换到自定义 API 通道。`);
    },
    close: async () => {},
    get port() { return port; }
  };
}

export async function start({ listen, dataDir, signal, logger, bridgePort = 18654, pairKey, customBridge, hostConfigPath }) {
  const csrfToken = randomBytes(32).toString('hex');
  const dataRoot = path.join(dataDir, 'data');
  const tavernDataDir = path.join(dataRoot, '_minimaxtavern');

  // Start isolated child-process loopback bridge (unless a test mock bridge is injected).
  // Degraded bridge ensures the Mini App page still loads even if bridge worker fails.
  let bridge = customBridge || null;
  if (!bridge) {
    try {
      const resolved = resolvePairKey({
        explicitKey: pairKey,
        dataDir: tavernDataDir
      });
      bridge = await createBridgeClient({ key: resolved.key, port: bridgePort });
    } catch (err) {
      const msg = err?.message || String(err);
      logger?.warn?.(`MiniMaxTavern bridge degraded: ${msg}`);
      bridge = createDegradedBridge(msg, bridgePort);
    }
  }

  let tavern;
  try {
    tavern = createTavern(dataRoot, bridge, { hostConfigPath });
  } catch (err) {
    if (!customBridge) await bridge?.close?.();
    throw err;
  }

  const avatarEtags = new WeakMap();

  const server = createServer(async (req, res) => {
    const translateError = message => serviceError(tavern.store.getSettingsRaw().language, message);
    const sendJson = (code, data) => {
      if (res.headersSent) return;
      if (code >= 400 && data.error) data.error = translateError(data.error);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self' data: blob:; child-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'"
    );

    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      // ---------- GET routes ----------
      if (req.method === 'GET') {
        if (pathname === '/csrf-token') {
          return sendJson(200, { token: csrfToken });
        }

        if (pathname === '/health') {
          return sendJson(200, { ok: true, name: 'MiniMaxTavern', version: '2.3.0' });
        }

        if (/^\/api\/avatar\/[a-zA-Z0-9_-]{4,80}$/.test(pathname)) {
          const cardId = pathname.slice('/api/avatar/'.length);
          const img = tavern.readAvatar(cardId);
          if (img) {
            let etag = avatarEtags.get(img);
            if (!etag) {
              etag = `"${createHash('sha1').update(img).digest('hex').slice(0, 20)}"`;
              avatarEtags.set(img, etag);
            }
            res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
            res.setHeader('ETag', etag);
            if (req.headers['if-none-match'] === etag) {
              res.writeHead(304);
              return res.end();
            }
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': img.length });
            return res.end(img);
          }
          return sendJson(404, { error: '头像不存在' });
        }

        if (/^\/api\/card\/export\/[a-zA-Z0-9_-]{4,80}$/.test(pathname)) {
          const cardId = pathname.slice('/api/card/export/'.length);
          const format = parsedUrl.searchParams.get('format') || 'json';
          const exported = tavern.exportCard(cardId, format);
          const encodedName = encodeURIComponent(exported.filename);
          res.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`
          });
          return res.end(exported.bytes);
        }

        if (pathname === '/api/card/export-all') {
          const exported = tavern.exportAllCards();
          const encodedName = encodeURIComponent(exported.filename);
          res.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`
          });
          return res.end(exported.bytes);
        }

        if (pathname === '/api/regex/export') {
          const cardId = parsedUrl.searchParams.get('cardId') || '';
          const exported = tavern.exportRegex(cardId);
          const encodedName = encodeURIComponent(exported.filename);
          res.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`
          });
          return res.end(exported.bytes);
        }

        if (/^\/api\/preset\/export\/[a-zA-Z0-9_-]{2,80}$/.test(pathname)) {
          const presetId = pathname.slice('/api/preset/export/'.length);
          const exported = tavern.exportPreset(presetId);
          const encodedName = encodeURIComponent(exported.filename);
          res.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`
          });
          return res.end(exported.bytes);
        }

        if (/^\/api\/chat\/export\/[a-zA-Z0-9_-]{4,80}$/.test(pathname)) {
          const chatId = pathname.slice('/api/chat/export/'.length);
          const format = parsedUrl.searchParams.get('format') || 'md';
          const exported = tavern.exportChat(chatId, format);
          const encodedName = encodeURIComponent(exported.filename);
          res.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`
          });
          return res.end(exported.bytes);
        }

        if (/^\/api\/media\/[a-zA-Z0-9_-]{4,64}\.(?:png|jpg|webp|mp4|webm)$/.test(pathname)) {
          const filename = pathname.slice('/api/media/'.length);
          const media = tavern.readMedia(filename);
          if (media) {
            const total = media.bytes.length;
            const rangeHdr = String(req.headers.range || '').trim();
            const rangeMatch = rangeHdr ? /^bytes=(\d*)-(\d*)$/.exec(rangeHdr) : null;
            if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
              let start = rangeMatch[1] ? Number(rangeMatch[1]) : Math.max(0, total - Number(rangeMatch[2]));
              let end = (rangeMatch[2] && rangeMatch[1]) ? Number(rangeMatch[2]) : (total - 1);
              if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || end < start) {
                res.writeHead(416, { 'Content-Range': `bytes */${total}` });
                return res.end();
              }
              end = Math.min(total - 1, end);
              const slice = media.bytes.subarray(start, end + 1);
              res.writeHead(206, {
                'Content-Type': media.contentType,
                'Content-Length': slice.length,
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'private, max-age=86400, immutable'
              });
              return res.end(slice);
            }
            res.writeHead(200, {
              'Content-Type': media.contentType,
              'Content-Length': total,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'private, max-age=86400, immutable'
            });
            return res.end(media.bytes);
          }
          return sendJson(404, { error: '媒体文件不存在' });
        }

        const asset = resolveClientAsset(pathname);
        if (asset) {
          let bytes = fs.readFileSync(asset.fullPath);
          if (asset.contentType.startsWith('text/html') && tavern.store.getSettingsRaw().language === 'en') {
            bytes = bytes.toString('utf8').replace('lang="zh-CN"', 'lang="en"');
          }
          res.writeHead(200, { 'Content-Type': asset.contentType });
          return res.end(bytes);
        }

        return sendJson(404, { error: '未找到页面或资源' });
      }

      // ---------- POST routes (CSRF + JSON protected) ----------
      if (req.method !== 'POST' || !pathname.startsWith('/api/')) {
        return sendJson(404, { error: '未找到接口' });
      }

      if (
        req.headers['x-csrf-token'] !== csrfToken ||
        !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')
      ) {
        return sendJson(403, { error: '窗口令牌已失效，请按 Ctrl + R 刷新页面' });
      }

      const body = await readJsonBody(req);
      const action = pathname.slice('/api/'.length);

      // SSE Streaming generation endpoint
      if (action === 'chat/generate') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store',
          Connection: 'keep-alive'
        });

        const emit = (event, data) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        req.once('close', () => {
          if (!res.writableEnded) {
            tavern.abortGeneration();
          }
        });

        try {
          await tavern.generateTurn(body, emit);
        } catch (err) {
          emit('error', { error: translateError(err.message || '生成回复失败') });
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const result = await tavern.handleAction(action, body);
      return sendJson(200, result);
    } catch (err) {
      const code = err.statusCode || 400;
      const message = err.code && !err.statusCode ? '本机数据读写失败，请检查权限或磁盘空间' : (err.message || '请求处理失败');
      sendJson(code, { error: message });
    }
  });

  let disposingPromise = null;
  const dispose = () => {
    if (disposingPromise) return disposingPromise;
    disposingPromise = (async () => {
      tavern.abortGeneration();
      const closeBridge = !customBridge ? Promise.resolve(bridge?.close?.()).catch(() => {}) : Promise.resolve();
      const closeHttp = new Promise(resolve => {
        const fallback = setTimeout(resolve, 1200);
        fallback.unref?.();
        try {
          server.close(() => {
            clearTimeout(fallback);
            resolve();
          });
          server.closeAllConnections?.();
        } catch {
          clearTimeout(fallback);
          resolve();
        }
      });
      await Promise.all([closeBridge, closeHttp]);
    })();
    return disposingPromise;
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listen.port, listen.host, resolve);
    });
  } catch (err) {
    if (!customBridge) await bridge?.close?.();
    throw err;
  }

  signal?.addEventListener('abort', () => { void dispose(); }, { once: true });

  return {
    dispose,
    tavern,
    bridge,
    csrfToken,
    get port() { return server.address()?.port; }
  };
}
