/**
 * providers/bridge-worker.mjs
 * 账号桥接独立子进程入口：
 * 运行在纯净无宿主鉴权补丁的 Node 环境下，专职监听 127.0.0.1:18654 并通过 IPC 与主服务通信。
 */
import { createAccountBridge } from './account-bridge.mjs';

let bridge = null;
let closing = false;

function shutdown(exitCode = 0) {
  if (closing) return;
  closing = true;
  try {
    bridge?.close();
  } catch { /* ignore */ }
  process.exit(exitCode);
}

process.once('disconnect', () => shutdown(0));
process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));

process.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  const { id, op } = msg;

  try {
    if (op === 'init') {
      if (!bridge) {
        bridge = await createAccountBridge({
          key: msg.key,
          port: msg.port ?? 18654,
          onStatusChange: st => {
            if (process.connected) {
              process.send?.({ type: 'status', data: st });
            }
          }
        });
      }
      process.send?.({ id, data: { port: bridge.port, status: bridge.status() } });
      return;
    }

    if (op === 'close') {
      try {
        bridge?.close();
      } catch { /* ignore */ }
      closing = true;
      if (process.connected) {
        process.send?.({ id, data: { ok: true } }, () => process.exit(0));
        setTimeout(() => process.exit(0), 50).unref();
      } else {
        process.exit(0);
      }
      return;
    }

    if (!bridge) {
      throw new Error('账号连接桥尚未初始化');
    }

    if (op === 'status') {
      process.send?.({ id, data: bridge.status() });
      return;
    }

    if (op === 'cancel') {
      const data = bridge.cancel?.() || { ok: false };
      process.send?.({ id, data });
      return;
    }

    if (op === 'send') {
      const data = await bridge.send(msg.args || {});
      process.send?.({ id, data });
      return;
    }

    throw new Error(`未知桥接指令：${String(op)}`);
  } catch (err) {
    process.send?.({ id, error: err?.message || String(err) });
  }
});
