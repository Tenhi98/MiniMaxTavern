/**
 * providers/account-bridge.mjs
 * MiniMax Code 账号额度纯文本推理通道（通过本机回环 127.0.0.1 与 minimaxtavern-bridge 桌面扩展通信）。
 *
 * 运行在独立无宿主补丁的 bridge-worker 子进程中，规避轻应用主进程 http.Server.prototype 鉴权拦截。
 * 支持 18s 长轮询、推理阶段推送、/cancel-wait 毫秒级取消上游 ctx.model.complete。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { splitThinking } from '../core/prompt.mjs';
import { isValidModelId } from '../core/host-models.mjs';

const HEX64 = /^[a-f0-9]{64}$/;
const LONG_POLL_MS = 18000;
const CANCEL_WAIT_MS = 18000;
const BASE_LEASE_MS = 25000;

/**
 * Resolve or auto-create a 64-hex pairing key inside the user's tavern data directory.
 */
export function resolvePairKey({ explicitKey, dataDir }) {
  if (explicitKey && HEX64.test(explicitKey)) {
    return { key: explicitKey, keyPath: null, source: 'explicit' };
  }
  const dataKeyPath = dataDir ? path.join(dataDir, 'bridge-pair.key') : null;
  if (dataKeyPath && fs.existsSync(dataKeyPath)) {
    const val = fs.readFileSync(dataKeyPath, 'utf8').trim();
    if (HEX64.test(val)) return { key: val, keyPath: dataKeyPath, source: 'dataDir' };
  }
  const generated = randomBytes(32).toString('hex');
  if (dataKeyPath) {
    try {
      fs.mkdirSync(path.dirname(dataKeyPath), { recursive: true });
      fs.writeFileSync(dataKeyPath, generated, { encoding: 'utf8', mode: 0o600 });
      return { key: generated, keyPath: dataKeyPath, source: 'generated' };
    } catch { /* ignore */ }
  }
  return { key: generated, keyPath: null, source: 'memory' };
}

export async function createAccountBridge({ key, port = 18654, onStatusChange } = {}) {
  if (!HEX64.test(key || '')) {
    throw new Error('配对密钥格式无效（需 64 位十六进制）');
  }

  const sign = text => createHmac('sha256', key).update(text).digest('hex');

  let owner = '';
  let sessionModel = '';
  let bridgeVersion = 0;
  let lease = 0;
  let waiter = null;
  let cancelWaiter = null;
  let job = null;
  let portOccupied = false;
  let failReason = '';
  let lastConnectedAt = 0;
  const seenNonces = new Set();
  const cancelledJobs = new Set();

  function status() {
    const online = lease > Date.now() && Boolean(sessionModel);
    return {
      online,
      model: online ? sessionModel : '',
      sessionModel: online ? sessionModel : '',
      bridgeVersion: online ? bridgeVersion : 0,
      supportsModelSwitch: online && bridgeVersion >= 3,
      legacyBridgeWarning: online && bridgeVersion < 2,
      legacyModelSwitchWarning: online && bridgeVersion < 3,
      failed: portOccupied,
      failReason: portOccupied ? failReason : '',
      busy: Boolean(job),
      stage: job ? (job.nonce ? 'inferring' : 'dispatching') : 'idle',
      activeJobModel: job ? job.targetModel : '',
      port: server.address()?.port || port,
      lastConnectedAt
    };
  }

  function emitStatus() {
    try {
      onStatusChange?.(status());
    } catch { /* ignore */ }
  }

  function markJobCancelled(jobId) {
    cancelledJobs.add(jobId);
    setTimeout(() => cancelledJobs.delete(jobId), 180_000).unref();
  }

  function settle(errMsg, data) {
    if (!job) return;
    const current = job;
    job = null;
    clearTimeout(current.timer);
    if (!cancelledJobs.has(current.id)) {
      cancelWaiter?.({ cancel: false, done: true });
    }
    emitStatus();
    if (errMsg) current.reject(new Error(errMsg));
    else current.resolve(data);
  }

  /**
   * Immediately cancel the currently active inference job (unlocks caller + wakes /cancel-wait).
   */
  function cancel() {
    if (!job) return { ok: false };
    const jobId = job.id;
    markJobCancelled(jobId);
    cancelWaiter?.({ cancel: true });
    settle('已手动停止生成');
    return { ok: true, id: jobId };
  }

  /**
   * Dispatch a single pure-text inference request to the connected MiniMax Code extension.
   */
  function send({ system, prompt, targetModel, expectedModel, maxTokens = 4096, timeoutMs = 120000 }) {
    return new Promise((resolve, reject) => {
      if (job) {
        reject(new Error('当前已有正在进行的推理请求，请稍候'));
        return;
      }
      const st = status();
      if (!st.online) {
        reject(new Error('尚未连接到 MiniMax Code 会话。请在主窗口点开任意已有会话（无需发消息），或切换到自定义 API 通道。'));
        return;
      }

      const requested = typeof targetModel === 'string' && targetModel.trim() && targetModel.trim() !== 'follow-session'
        ? targetModel.trim()
        : '';
      if (requested) {
        if (!isValidModelId(requested)) {
          reject(new Error('所选模型标识格式无效（需为 provider/model，例如 minimax/DeepSeek-Flash）'));
          return;
        }
        if (bridgeVersion < 3 && requested !== sessionModel) {
          reject(new Error(`当前运行的连接桥扩展为旧版 v${bridgeVersion}，暂不支持跨模型切换（主窗口会话模型：${sessionModel}）。请重启 MiniMax Code 加载 v3 扩展，或在顶部切换为「跟随主窗口」。`));
          return;
        }
      } else if (expectedModel && expectedModel !== sessionModel) {
        reject(new Error(`宿主会话模型已切换为 ${sessionModel}，请确认后再发送`));
        return;
      }

      const resolvedModel = requested || sessionModel;
      const safeMaxTokens = Math.max(256, Math.min(16384, Number(maxTokens) || 4096));
      const safeTimeout = Math.max(15000, Math.min(240000, Number(timeoutMs) || 120000));
      const claimDeadline = Date.now() + 18000;

      job = {
        id: randomUUID(),
        targetModel: resolvedModel,
        explicitTarget: Boolean(requested),
        system: String(system || '').slice(0, 36000),
        prompt: String(prompt || '').slice(0, 36000),
        maxTokens: safeMaxTokens,
        timeoutMs: safeTimeout,
        until: claimDeadline,
        nonce: '',
        resolve,
        reject,
        timer: setTimeout(
          () => settle('等待 MiniMax Code 扩展领取请求超时，请检查主窗口会话是否仍打开。草稿已保留，未自动重发。'),
          18000
        )
      };

      emitStatus();
      waiter?.();
    });
  }

  const server = http.createServer(async (req, res) => {
    const finish = (code, body = '') => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
    };

    try {
      if (
        req.method !== 'POST' ||
        (req.url !== '/poll' && req.url !== '/result' && req.url !== '/cancel-wait') ||
        req.headers.origin ||
        req.headers['content-type'] !== 'application/json'
      ) {
        return finish(403);
      }

      let rawBody = '';
      for await (const chunk of req) {
        rawBody += chunk;
        if (rawBody.length > 600_000) return finish(413);
      }

      const { payload, mac } = JSON.parse(rawBody);
      const route = req.url;
      if (typeof payload !== 'string' || typeof mac !== 'string' || !HEX64.test(mac)) {
        return finish(403);
      }

      const prefix = route === '/poll' ? 'poll|' : route === '/result' ? 'result|' : 'cancel|';
      const expectedMac = sign(prefix + payload);
      if (!timingSafeEqual(Buffer.from(mac, 'ascii'), Buffer.from(expectedMac, 'ascii'))) {
        return finish(403);
      }

      const data = JSON.parse(decodeURIComponent(payload));
      const { nonce } = data;

      // ---------- /cancel-wait ----------
      if (route === '/cancel-wait') {
        if (
          typeof data.id !== 'string' ||
          typeof nonce !== 'string' ||
          !/^[a-f0-9]{24}-\d{13}-\d+$/.test(nonce) ||
          data.model !== sessionModel
        ) {
          return finish(400);
        }

        const [who, tsStr] = nonce.split('-');
        if (who !== owner || Math.abs(Date.now() - Number(tsStr)) > 30000 || seenNonces.has(nonce)) {
          return finish(409);
        }
        seenNonces.add(nonce);
        setTimeout(() => seenNonces.delete(nonce), 62000).unref();

        lease = Math.max(lease, Date.now() + BASE_LEASE_MS);
        lastConnectedAt = Date.now();

        const replyCancel = item => {
          const encoded = encodeURIComponent(JSON.stringify(item));
          finish(200, JSON.stringify({ payload: encoded, mac: sign(`cack|${nonce}|${encoded}`) }));
        };

        if (cancelledJobs.has(data.id)) {
          return replyCancel({ cancel: true });
        }
        if (!job || job.id !== data.id) {
          return replyCancel({ cancel: false, done: true });
        }

        // Replace any previous stale cancel watcher
        cancelWaiter?.({ cancel: false });

        let settledWatch = false;
        const resolveWatch = result => {
          if (settledWatch) return;
          settledWatch = true;
          clearTimeout(watchTimer);
          if (cancelWaiter === resolveWatch) cancelWaiter = null;
          if (!res.destroyed) replyCancel(result);
        };

        cancelWaiter = resolveWatch;
        const watchTimer = setTimeout(() => resolveWatch({ cancel: false }), CANCEL_WAIT_MS);
        res.once('close', () => {
          if (cancelWaiter === resolveWatch) {
            settledWatch = true;
            clearTimeout(watchTimer);
            cancelWaiter = null;
          }
        });
        return;
      }

      // ---------- /result ----------
      if (route === '/result') {
        if (typeof data.id === 'string' && cancelledJobs.has(data.id) && isValidModelId(data.model)) {
          lease = Math.max(lease, Date.now() + BASE_LEASE_MS);
          lastConnectedAt = Date.now();
          emitStatus();
          return finish(200, '{}');
        }
        if (!job || !job.nonce || job.nonce !== nonce || job.id !== data.id || data.model !== job.targetModel) {
          return finish(409);
        }
        lease = Date.now() + BASE_LEASE_MS;
        lastConnectedAt = Date.now();
        const requestedMax = job.maxTokens;
        const chosenModel = job.targetModel;
        const rawText = typeof data.text === 'string' ? data.text : '';
        const split = splitThinking(rawText);

        if (split.text) {
          settle(null, {
            text: split.text,
            think: split.think,
            usage: data.usage || null,
            model: chosenModel,
            provider: 'account-bridge',
            reason: data.reason || 'answered'
          });
        } else if (split.thinkingTruncated || (data.usage?.outputTokens && data.usage.outputTokens >= requestedMax)) {
          settle(
            `模型思考/输出已触达本次上限（${data.usage?.outputTokens || requestedMax}/${requestedMax} tokens），未输出可见正文。请在「预设」调高最大输出上限（如 8192）后手动重试。草稿已保留，未自动重发。`
          );
        } else if (data.reason === 'model-unavailable') {
          settle(`所选模型「${chosenModel}」当前在你的 MiniMax Code 账号下不可用（model-unavailable）。请在顶部或通道设置中切换其他模型（或选择「跟随主窗口」）后重试。草稿已保留，未自动重发。`);
        } else if (data.reason === 'provider-error') {
          settle('MiniMax 服务暂时未完成本次请求（provider-error）。草稿已保留，未自动重发。');
        } else if (data.reason === 'timeout') {
          settle('模型推理时间超过当前上限（timeout）。可在设置里调大超时时间或尝试精简上下文后重试。草稿已保留。');
        } else if (data.reason === 'aborted') {
          settle('已手动停止生成');
        } else {
          const reasonTag = String(data.reason || 'empty-reply').slice(0, 60);
          settle(`宿主未返回正文（${reasonTag}）。草稿已保留，未自动重试。`);
        }
        return finish(200, '{}');
      }

      // ---------- /poll ----------
      if (
        typeof nonce !== 'string' ||
        !/^[a-f0-9]{24}-\d{13}-\d+$/.test(nonce) ||
        !isValidModelId(data.model)
      ) {
        return finish(400);
      }

      const [who, tsStr] = nonce.split('-');
      if (Math.abs(Date.now() - Number(tsStr)) > 30000 || seenNonces.has(nonce)) {
        return finish(409);
      }
      seenNonces.add(nonce);
      setTimeout(() => seenNonces.delete(nonce), 62000).unref();

      const reply = item => {
        const encoded = encodeURIComponent(JSON.stringify(item));
        finish(200, JSON.stringify({ payload: encoded, mac: sign(`job|${nonce}|${encoded}`) }));
      };

      // Only one active extension session owns the lease at a time
      if ((lease > Date.now() && owner !== who) || job?.nonce || waiter) {
        return reply({ standby: true });
      }
      if (job && !job.nonce && !job.explicitTarget && data.model !== sessionModel) {
        settle('宿主会话模型已切换，请确认后再发送');
      }

      owner = who;
      sessionModel = data.model;
      bridgeVersion = Number(data.bridgeVersion) || 1;
      lease = Date.now() + BASE_LEASE_MS;
      lastConnectedAt = Date.now();
      emitStatus();

      const flush = () => {
        if (waiter !== flush) return;
        clearTimeout(pollTimer);
        waiter = null;
        if (res.destroyed) return;
        lease = Date.now() + BASE_LEASE_MS;
        if (!job) return reply({});

        job.nonce = nonce;
        clearTimeout(job.timer);
        const bridgeWaitMs = job.timeoutMs + 15000;
        job.timer = setTimeout(
          () => settle(`等待回复超时（超过 ${Math.round(bridgeWaitMs / 1000)} 秒），可能已消耗额度，已保留草稿且未自动重发`),
          bridgeWaitMs
        );
        lease = Date.now() + bridgeWaitMs + 10000;
        emitStatus();

        reply({
          id: job.id,
          model: job.targetModel,
          sessionModel,
          system: job.system,
          prompt: job.prompt,
          maxTokens: job.maxTokens,
          timeoutMs: job.timeoutMs,
          until: job.until
        });
      };

      waiter = flush;
      const pollTimer = setTimeout(flush, LONG_POLL_MS);
      res.once('close', () => {
        if (waiter === flush) {
          clearTimeout(pollTimer);
          waiter = null;
          lease = 0;
          emitStatus();
        }
      });

      if (job) flush();
    } catch {
      finish(400);
    }
  });

  server.requestTimeout = 30000;
  await new Promise(done => {
    server.once('error', err => {
      portOccupied = true;
      failReason = err?.code === 'EADDRINUSE'
        ? `本机回环端口 ${port} 已被占用，请关闭重复的酒馆实例后重开`
        : `回环监听失败（${err?.code || err?.message || 'error'}）`;
      done();
    });
    server.listen(port, '127.0.0.1', done);
  });

  emitStatus();

  return {
    send,
    cancel,
    status,
    get port() { return server.address()?.port || port; },
    close() {
      cancelWaiter?.({ cancel: true });
      settle('酒馆服务已关闭');
      server.close();
      server.closeAllConnections?.();
    }
  };
}
