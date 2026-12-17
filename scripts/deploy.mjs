/**
 * scripts/deploy.mjs
 * 安全校验并部署 MiniMaxTavern 与 minimaxtavern-bridge 到本机 MiniMax Code 插件目录 (~/.minimax/plugins/)。
 *
 * 用法：
 *   node scripts/deploy.mjs --stage     # 仅在工作区 .tools/staged-deploy/ 演练部署与完整性校验
 *   node scripts/deploy.mjs             # 正式安装到 ~/.minimax/plugins/（自动先备份原 stories.json）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC_TAVERN = path.join(ROOT, 'minimaxtavern');
const SRC_BRIDGE = path.join(ROOT, 'minimaxtavern-bridge');
const HEX64 = /^[a-f0-9]{64}$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const RESERVED_WIN_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const PLUGIN_NAME_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const isStageOnly = process.argv.includes('--stage');

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * Guardrail 1: Verify ZERO SillyTavern or external binary/node_modules dependencies in plugin source.
 */
function verifyZeroLegacyDeps() {
  const forbiddenPatterns = [
    /SillyTavern/i,
    /character-card-parser\.js/i,
    /vendor[\\/]runtime[\\/]node\.exe/i,
    /node_modules/i
  ];
  const checkedDirs = [
    path.join(SRC_TAVERN, 'miniapp'),
    path.join(SRC_TAVERN, '.minimax-plugin'),
    SRC_BRIDGE
  ];
  const violations = [];
  for (const dir of checkedDirs) {
    for (const file of walkFiles(dir)) {
      if (!/\.(mjs|js|ts|tsx|json|html|css)$/i.test(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      for (const re of forbiddenPatterns) {
        if (re.test(content)) {
          // Allow user-facing layout name "经典 SillyTavern" in UI display labels only
          const rel = path.relative(ROOT, file);
          const isUiDisplayOnly =
            re.source === 'SillyTavern' &&
            (rel.endsWith('workbench.js') || rel.endsWith('plugin.json') || rel.endsWith('layouts.css') || rel.endsWith('modals.js'));
          if (!isUiDisplayOnly) {
            violations.push(`${rel} matched ${re}`);
          }
        }
      }
    }
  }
  if (violations.length) {
    throw new Error('发现残留的旧依赖引用：\n' + violations.join('\n'));
  }
}

/**
 * Guardrail 2: Strictly validate MiniMax Code Local Plugin V1 & Mini App package rules.
 */
function validateLocalPluginV1(dir, kind) {
  let totalEntries = 0;
  let regularFiles = 0;
  let totalBytes = 0;
  const seenLower = new Set();

  function scan(currentDir, relSegments) {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const name = entry.name;
      const fullPath = path.join(currentDir, name);
      const lstat = fs.lstatSync(fullPath);

      if (lstat.isSymbolicLink()) {
        throw new Error(`插件目录禁止包含符号链接: ${fullPath}`);
      }
      if (!lstat.isDirectory() && !lstat.isFile()) {
        throw new Error(`插件目录存在非法文件类型: ${fullPath}`);
      }

      if (!SEGMENT_RE.test(name) || name === '.' || name === '..' || name.endsWith('.')) {
        throw new Error(`路径段不符合 ASCII 规范 [A-Za-z0-9._-]: ${path.join(...relSegments, name)}`);
      }
      if (RESERVED_WIN_RE.test(name)) {
        throw new Error(`路径段使用了 Windows 保留名: ${name}`);
      }
      if (Buffer.byteLength(name, 'utf8') > 128) {
        throw new Error(`路径段超过 128 字节: ${name}`);
      }

      const nextSegments = [...relSegments, name];
      const relPosix = nextSegments.join('/');
      if (nextSegments.length > 16 || Buffer.byteLength(relPosix, 'utf8') > 512) {
        throw new Error(`相对路径深度或长度超限: ${relPosix}`);
      }

      const lowerKey = relPosix.toLowerCase();
      if (seenLower.has(lowerKey)) {
        throw new Error(`发现大小写冲突路径: ${relPosix}`);
      }
      seenLower.add(lowerKey);

      totalEntries++;
      if (totalEntries > 2048) {
        throw new Error(`插件文件与目录总数超过 2048 上限: ${dir}`);
      }

      if (lstat.isDirectory()) {
        scan(fullPath, nextSegments);
      } else {
        if (name === '.pair.local' || name.endsWith('.key')) {
          throw new Error(`插件包内不得包含秘密密钥文件: ${relPosix}`);
        }
        regularFiles++;
        if (regularFiles > 1024) {
          throw new Error(`插件常规文件数超过 1024 上限: ${dir}`);
        }
        if (lstat.size > 16 * 1024 * 1024) {
          throw new Error(`单文件超过 16 MiB 上限: ${relPosix}`);
        }
        totalBytes += lstat.size;
        if (totalBytes > 64 * 1024 * 1024) {
          throw new Error(`插件总大小超过 64 MiB 上限: ${dir}`);
        }
      }
    }
  }

  scan(dir, []);

  // Validate .minimax-plugin/plugin.json
  const manifestPath = path.join(dir, '.minimax-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`缺少插件清单: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const field of ['schemaVersion', 'name', 'version', 'description', 'author', 'icon', 'category', 'exampleQueries', 'apps', 'mcpServers', 'skills']) {
    if (manifest[field] === undefined) {
      throw new Error(`${manifestPath} 缺少必填字段: ${field}`);
    }
  }
  if (manifest.schemaVersion !== 1) throw new Error(`${manifestPath} schemaVersion 必须为 1`);
  if (!PLUGIN_NAME_RE.test(manifest.name || '')) throw new Error(`${manifestPath} name 无效: ${manifest.name}`);
  if (!SEMVER_RE.test(manifest.version || '')) throw new Error(`${manifestPath} version 非 SemVer: ${manifest.version}`);
  if (!fs.existsSync(path.join(dir, manifest.icon))) {
    throw new Error(`${manifestPath} 指定的 icon 不存在: ${manifest.icon}`);
  }

  if (kind === 'tavern') {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) throw new Error(`缺少 package.json: ${pkgPath}`);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg?.mcode?.schemaVersion !== 2 || pkg?.mcode?.miniApp !== './miniapp/miniapp.json') {
      throw new Error(`${pkgPath} 缺少有效 mcode.miniApp 声明`);
    }
    const miniappPath = path.join(dir, 'miniapp', 'miniapp.json');
    if (!fs.existsSync(miniappPath)) throw new Error(`缺少 miniapp/miniapp.json: ${miniappPath}`);
    const miniapp = JSON.parse(fs.readFileSync(miniappPath, 'utf8'));
    const entryPath = path.join(dir, miniapp?.runtime?.entry || '');
    if (!miniapp?.runtime?.entry || !fs.existsSync(entryPath)) {
      throw new Error(`miniapp.json runtime.entry 指向的文件不存在: ${miniapp?.runtime?.entry}`);
    }
  } else if (kind === 'bridge') {
    if (!Array.isArray(manifest.hooks) || !manifest.hooks.includes('hooks/hooks.json')) {
      throw new Error(`${manifestPath} 缺少 hooks/hooks.json 声明`);
    }
    const hooksPath = path.join(dir, 'hooks', 'hooks.json');
    if (!fs.existsSync(hooksPath)) throw new Error(`缺少 hooks/hooks.json: ${hooksPath}`);
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    if (!Array.isArray(hooks.modules) || hooks.modules.length !== 1 || hooks.modules[0] !== './register.tsx') {
      throw new Error(`${hooksPath} 格式必须为 {"modules":["./register.tsx"]}`);
    }
  }
}

function resolveOrCreatePairKey(targetDataDir) {
  const dataKeyPath = path.join(targetDataDir, 'bridge-pair.key');
  const legacyPairPath = path.join(ROOT, '.tools', 'm1', 'pair');

  for (const candidate of [dataKeyPath, legacyPairPath]) {
    if (fs.existsSync(candidate)) {
      const val = fs.readFileSync(candidate, 'utf8').trim();
      if (HEX64.test(val)) return { key: val, source: candidate };
    }
  }
  return { key: randomBytes(32).toString('hex'), source: 'generated' };
}

/**
 * Incrementally sync srcDir into destDir without deleting destDir itself,
 * avoiding Windows EPERM when MiniMax Code holds a directory watcher handle.
 * Automatically removes any stale/obsolete files (e.g. non-ASCII sample files or .pair.local).
 */
function syncDirectory(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcMap = new Map(srcEntries.map(e => [e.name, e]));

  for (const destEntry of fs.readdirSync(destDir, { withFileTypes: true })) {
    const destPath = path.join(destDir, destEntry.name);
    const matchingSrc = srcMap.get(destEntry.name);
    if (!matchingSrc || matchingSrc.isDirectory() !== destEntry.isDirectory()) {
      fs.rmSync(destPath, { recursive: true, force: true });
    }
  }

  for (const srcEntry of srcEntries) {
    const srcPath = path.join(srcDir, srcEntry.name);
    const destPath = path.join(destDir, srcEntry.name);
    if (srcEntry.isDirectory()) {
      syncDirectory(srcPath, destPath);
    } else if (srcEntry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 0. Pre-flight verification on workspace sources
verifyZeroLegacyDeps();
validateLocalPluginV1(SRC_TAVERN, 'tavern');
validateLocalPluginV1(SRC_BRIDGE, 'bridge');

const baseTarget = isStageOnly
  ? path.join(ROOT, '.tools', 'staged-deploy')
  : path.join(os.homedir(), '.minimax');

const pluginsDir = path.join(baseTarget, 'plugins');
const tavernDataDir = path.join(baseTarget, 'v2', 'plugin-data', 'liveboards', 'minimaxtavern', 'data', '_minimaxtavern');

const destTavern = path.join(pluginsDir, 'minimaxtavern');
const destBridge = path.join(pluginsDir, 'minimaxtavern-bridge');

// 1. Backup existing stories.json inside user's plugin data backups/ (never creates .tools in clone, never mutates user data!)
const legacyStories = path.join(tavernDataDir, 'stories.json');
if (!isStageOnly && fs.existsSync(legacyStories)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(tavernDataDir, 'backups');
  const backupFile = path.join(backupDir, `pre-deploy-stories-${stamp}.json`);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(legacyStories, backupFile);
  console.log(`[Backup] 已备份原 stories.json -> ${backupFile}`);
}

// 2. Incrementally sync plugin directories and remove any obsolete/non-ASCII files
syncDirectory(SRC_TAVERN, destTavern);
syncDirectory(SRC_BRIDGE, destBridge);

// 3. Resolve & sync 64-hex pairing key (in dataDir + installed bridge only, NEVER in plugin package!)
const { key, source } = resolveOrCreatePairKey(tavernDataDir);
fs.mkdirSync(tavernDataDir, { recursive: true });
fs.writeFileSync(path.join(tavernDataDir, 'bridge-pair.key'), key, { encoding: 'utf8', mode: 0o600 });

const installedRegister = path.join(destBridge, 'hooks', 'register.tsx');
const regSource = fs.readFileSync(installedRegister, 'utf8');
if (!regSource.includes('MT-PAIR-PLACEHOLDER')) {
  throw new Error('bridge register.tsx 缺少配对占位符');
}
fs.writeFileSync(installedRegister, regSource.replace('MT-PAIR-PLACEHOLDER', key), 'utf8');

// 4. Post-deploy validation on installed plugin directories
validateLocalPluginV1(destTavern, 'tavern');
validateLocalPluginV1(destBridge, 'bridge');

// 5. Print clean package size summary
const totalFiles = walkFiles(destTavern);
const totalBytes = totalFiles.reduce((sum, f) => sum + fs.statSync(f).size, 0);

const tavernVer = JSON.parse(fs.readFileSync(path.join(destTavern, '.minimax-plugin', 'plugin.json'), 'utf8')).version;
const bridgeVer = JSON.parse(fs.readFileSync(path.join(destBridge, '.minimax-plugin', 'plugin.json'), 'utf8')).version;

console.log(`✓ 部署模式: ${isStageOnly ? '工作区演练 (--stage)' : '本机 MiniMax Code 正式安装'}`);
console.log(`✓ 主插件目录: ${destTavern} (v${tavernVer}, ${totalFiles.length} 个文件, ${(totalBytes / 1024).toFixed(1)} KB)`);
console.log(`✓ 桥接扩展目录: ${destBridge} (v${bridgeVer})`);
console.log(`✓ 配对密钥位置: ${path.join(tavernDataDir, 'bridge-pair.key')} (${source === 'generated' ? '新生成 256-bit 密钥' : '沿用已有配对密钥'})`);
if (!isStageOnly) {
  console.log('提示：请重启 MiniMax Code（或点插件列表刷新），轻应用列表将重新显示 MiniMaxTavern。');
}
