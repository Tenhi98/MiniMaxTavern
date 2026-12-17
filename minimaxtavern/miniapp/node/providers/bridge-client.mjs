/**
 * providers/bridge-client.mjs
 * 在 MiniMax Code 轻应用主进程中管理纯净子进程 `bridge-worker.mjs`：
 * - 使用 process.execPath + ELECTRON_RUN_AS_NODE=1，零外部运行时依赖
 * - 清洗环境变量，确保子进程不受宿主 http.Server.prototype 401 拦截补丁影响
 * - 支持毫秒级 cancel() 与阶段状态推送
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER_PATH = fileURLToPath(new URL('./bridge-worker.mjs', import.meta.url));
const ALLOWED_ENV_KEYS = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'HOME', 'USERPROFILE'];

function buildCleanEnv() {
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  for (const key of ALLOWED_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

export async function createBridgeClient({ key, port = 18654 }) {
  const worker = spawn(process.execPath, [WORKER_PATH], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: buildCleanEnv()
  });

  const queue = new Map();
  let seq = 0;
  let closed = false;
  let stderrTail = '';
  let activeSend = null; // { id, onStage }

  let cachedStatus = {
    online: false,
    model: '',
    sessionModel: '',
    bridgeVersion: 0,
    supportsModelSwitch: false,
    legacyBridgeWarning: false,
    legacyModelSwitchWarning: false,
    failed: false,
    failReason: '',
    busy: false,
    stage: 'idle',
    activeJobModel: '',
    port,
    lastConnectedAt: 0
  };

  worker.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1000);
  });

  function rejectAllPending(reason) {
    activeSend = null;
    for (const [reqId, entry] of [...queue.entries()]) {
      queue.delete(reqId);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  function handleUnexpectedTerminate(detail) {
    if (closed) return;
    const extra = stderrTail.trim() ? `：${stderrTail.trim().split(/\r?\n/).slice(-1)[0].slice(0, 140)}` : '';
    const reason = `${detail}${extra}`;
    cachedStatus = {
      ...cachedStatus,
      online: false,
      failed: true,
      busy: false,
      stage: 'idle',
      failReason: reason
    };
    rejectAllPending(`账号连接桥已断开（${reason}）`);
  }

  worker.once('error', err => handleUnexpectedTerminate(`子进程启动异常（${err.message}）`));
  worker.once('exit', (code, signal) => handleUnexpectedTerminate(`子进程已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`));

  worker.on('message', msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'status' && msg.data) {
      const prevStage = cachedStatus.stage;
      cachedStatus = { ...cachedStatus, ...msg.data };
      if (activeSend && msg.data.stage === 'inferring' && prevStage !== 'inferring') {
        try { activeSend.onStage?.('inferring', cachedStatus.activeJobModel || cachedStatus.model); } catch { /* ignore */ }
      }
      return;
    }
    const entry = queue.get(msg.id);
    if (!entry) return;
    queue.delete(msg.id);
    clearTimeout(entry.timer);
    if (activeSend?.id === msg.id) activeSend = null;
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg.data);
  });

  function invoke(op, payload = {}, timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
      if (closed || !worker.connected) {
        reject(new Error('账号连接桥子进程未连接'));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        if (!queue.has(id)) return;
        queue.delete(id);
        if (activeSend?.id === id) activeSend = null;
        reject(new Error(op === 'send' ? '等待账号连接桥超时' : '账号连接桥响应超时'));
      }, timeoutMs);
      timer.unref?.();

      queue.set(id, { resolve, reject, timer });
      worker.send({ id, op, ...payload }, err => {
        if (err && queue.has(id)) {
          queue.delete(id);
          clearTimeout(timer);
          if (activeSend?.id === id) activeSend = null;
          reject(new Error(`向账号连接桥发送指令失败（${err.message}）`));
        }
      });
    });
  }

  function cancel() {
    if (!closed && worker.connected) {
      try {
        worker.send({ id: ++seq, op: 'cancel' });
      } catch { /* ignore */ }
    }
    if (activeSend) {
      const sendId = activeSend.id;
      const fallback = setTimeout(() => {
        const entry = queue.get(sendId);
        if (!entry) return;
        queue.delete(sendId);
        clearTimeout(entry.timer);
        if (activeSend?.id === sendId) activeSend = null;
        entry.reject(new Error('已手动停止生成'));
      }, 150);
      fallback.unref?.();
    }
  }

  function send(args, { signal, onStage } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new Error('已手动停止生成'));
    }

    return new Promise((resolve, reject) => {
      if (closed || !worker.connected) {
        reject(new Error('账号连接桥子进程未连接'));
        return;
      }

      const id = ++seq;
      const waitMs = Math.max(15000, Math.min(240000, Number(args?.timeoutMs) || 120000)) + 30000;
      const timer = setTimeout(() => {
        cleanup();
        if (!queue.has(id)) return;
        queue.delete(id);
        reject(new Error('等待账号连接桥超时'));
      }, waitMs);
      timer.unref?.();

      const onAbort = () => { void cancel(); };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        if (activeSend?.id === id) activeSend = null;
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      activeSend = { id, onStage };

      queue.set(id, {
        timer,
        resolve: val => { cleanup(); resolve(val); },
        reject: err => { cleanup(); reject(err); }
      });

      worker.send({ id, op: 'send', args }, err => {
        if (err && queue.has(id)) {
          queue.delete(id);
          clearTimeout(timer);
          cleanup();
          reject(new Error(`向账号连接桥发送指令失败（${err.message}）`));
        }
      });
    });
  }

  try {
    const initResult = await invoke('init', { key, port }, 7000);
    if (initResult?.status) {
      cachedStatus = { ...cachedStatus, ...initResult.status };
    }
  } catch (err) {
    await close();
    throw err;
  }

  async function close() {
    if (closed) return;
    closed = true;
    rejectAllPending('酒馆服务已关闭');

    if (worker.exitCode !== null || worker.killed) return;

    const exited = new Promise(resolve => {
      worker.once('exit', resolve);
      worker.once('close', resolve);
    });

    try {
      if (worker.connected) {
        worker.send({ id: ++seq, op: 'close' });
      }
    } catch { /* ignore */ }

    const killTimer = setTimeout(() => {
      try {
        if (worker.connected) worker.disconnect();
      } catch { /* ignore */ }
      try {
        if (worker.exitCode === null && !worker.killed) worker.kill();
      } catch { /* ignore */ }
    }, 150);
    killTimer.unref?.();

    const hardCap = new Promise(resolve => {
      const t = setTimeout(resolve, 450);
      t.unref?.();
    });

    await Promise.race([exited, hardCap]);
    clearTimeout(killTimer);
    try {
      if (worker.exitCode === null && !worker.killed) worker.kill();
    } catch { /* ignore */ }
  }

  return {
    status: () => ({ ...cachedStatus }),
    send,
    cancel,
    close,
    get port() { return cachedStatus.port || port; }
  };
}
