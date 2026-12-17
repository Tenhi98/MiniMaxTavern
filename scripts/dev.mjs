/**
 * scripts/dev.mjs
 * 本机独立预览与调试启动脚本（使用隔离目录 .tools/dev-data，绝不触碰你的正式存档）。
 * 用法：node scripts/dev.mjs [--port 18770] [--bridge-port 18654]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '../minimaxtavern/miniapp/node/server.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const port = Number(getArg('--port', process.env.PORT || 18770));
const bridgePort = Number(getArg('--bridge-port', process.env.BRIDGE_PORT || 18654));
const dataDir = path.resolve(getArg('--data-dir', path.join(ROOT, '.tools', 'dev-data')));

const instance = await start({
  listen: { host: '127.0.0.1', port },
  dataDir,
  bridgePort
});

console.log(`MiniMaxTavern 本地预览已启动: http://127.0.0.1:${instance.port}/tavern`);
console.log(`隔离数据目录: ${dataDir}`);
console.log(`账号额度桥接监听端口: 127.0.0.1:${instance.bridge?.port}`);

const shutdown = async () => {
  await instance.dispose();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
