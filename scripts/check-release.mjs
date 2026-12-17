/**
 * scripts/check-release.mjs
 * GitHub 上传前隐私、账号额度隔离与密钥零泄露自检脚本（纯只读）。
 *
 * 用法：node scripts/check-release.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const IGNORED_DIRS = new Set([
  '.git',
  '.tools',
  '_archive',
  'evidence',
  'backups',
  'node_modules',
  '.installed'
]);

const FORBIDDEN_DATA_FILENAMES = new Set([
  'stories.json',
  'cards.json',
  'settings.json',
  'saves.json',
  'groups.json',
  'widgets.json',
  'personas.json',
  'presets.json',
  'worldbooks.json',
  'regex-scripts.json',
  'bridge-pair.key',
  '.pair.local',
  'location.json'
]);

const TEXT_EXT_RE = /\.(mjs|js|ts|tsx|json|html|css|md|txt|yml|yaml|gitignore)$/i;

function shouldSkipEntry(relPosix, name, isDir) {
  if (isDir) {
    if (IGNORED_DIRS.has(name)) return true;
    if (name.startsWith('pre-deploy-backup-')) return true;
    return false;
  }
  if (/\.(zip|tar\.gz|tgz|bak|log|key|local)$/i.test(name)) return true;
  if (name === '.env' || name.startsWith('.env.')) return true;
  if (name === '.DS_Store' || name === 'Thumbs.db') return true;
  if (relPosix === 'minimaxtavern/miniapp/node/location.json') return true;
  return false;
}

function collectPublishableFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relPosix = path.relative(ROOT, full).split(path.sep).join('/');
    if (shouldSkipEntry(relPosix, entry.name, entry.isDirectory())) continue;
    if (entry.isDirectory()) {
      collectPublishableFiles(full, out);
    } else if (entry.isFile()) {
      out.push({ full, relPosix, name: entry.name });
    }
  }
  return out;
}

const errors = [];
const addErr = msg => errors.push(msg);

// 1. Verify required root docs & .gitignore protections
for (const reqFile of ['.gitignore', 'README.md', 'INSTALL-FOR-AI.md', 'scripts/deploy.mjs']) {
  if (!fs.existsSync(path.join(ROOT, reqFile))) {
    addErr(`缺少必需的发布文件: ${reqFile}`);
  }
}

if (fs.existsSync(path.join(ROOT, '.gitignore'))) {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const rule of [
    '.tools/',
    '_archive/',
    'backups/',
    '*.key',
    '*.local',
    '.env',
    '*.zip',
    'minimaxtavern/miniapp/node/.pair.local',
    'minimaxtavern/miniapp/node/location.json',
    'minimaxtavern-bridge/.installed/'
  ]) {
    if (!gi.includes(rule)) {
      addErr(`.gitignore 缺少保护规则: ${rule}`);
    }
  }
}

// 2. Verify bridge placeholder & zero telemetry + miniapp zero permissions
const registerPath = path.join(ROOT, 'minimaxtavern-bridge', 'hooks', 'register.tsx');
if (fs.existsSync(registerPath)) {
  const reg = fs.readFileSync(registerPath, 'utf8');
  if (!reg.includes('MT-PAIR-PLACEHOLDER')) {
    addErr('minimaxtavern-bridge/hooks/register.tsx 未包含占位符 MT-PAIR-PLACEHOLDER（可能被写入了真实密钥）');
  }
  if (!reg.includes('127.0.0.1')) {
    addErr('minimaxtavern-bridge/hooks/register.tsx 必须仅访问本机回环 127.0.0.1');
  }
}

const miniappPath = path.join(ROOT, 'minimaxtavern', 'miniapp', 'miniapp.json');
if (fs.existsSync(miniappPath)) {
  const miniJson = JSON.parse(fs.readFileSync(miniappPath, 'utf8'));
  assert.equal(miniJson.permissions, undefined, 'miniapp.json 不允许声明编程工具 permissions');
}

// 3. Scan every publishable file for leaks, personal info, or user data
const osUser = os.userInfo().username || '';
const checkUsername = osUser.length >= 3 && !['user', 'admin', 'root', 'test', 'node', 'code'].includes(osUser.toLowerCase());
const userRe = checkUsername ? new RegExp(`(?<![A-Za-z0-9])${osUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i') : null;

const MOCK_TEST_KEY_RE = /^sk-(?:test|secret|tts-secret|img-secret|mm-cn-secret|mm-gl-secret)-[A-Za-z0-9_-]+$/i;

const publishable = collectPublishableFiles(ROOT);
let totalBytes = 0;

for (const item of publishable) {
  totalBytes += fs.statSync(item.full).size;

  if (FORBIDDEN_DATA_FILENAMES.has(item.name)) {
    addErr(`发现禁止上传的用户数据/密钥文件: ${item.relPosix}`);
  }
  if (
    (item.relPosix.startsWith('minimaxtavern/') || item.relPosix.startsWith('minimaxtavern-bridge/')) &&
    /[^\x00-\x7f]/.test(item.name)
  ) {
    addErr(`插件目录禁止非 ASCII 文件名: ${item.relPosix}`);
  }

  if (!TEXT_EXT_RE.test(item.name) && item.name !== '.gitignore') continue;
  const content = fs.readFileSync(item.full, 'utf8');

  if (userRe && userRe.test(content)) {
    addErr(`检测到当前系统用户名泄露风险: ${item.relPosix}`);
  }

  const winUserMatch = content.match(/[A-Za-z]:\\+Users\\+([^\\<%\s"'`]+)/i);
  if (winUserMatch && winUserMatch[1] !== '<') {
    addErr(`检测到 Windows 本机用户目录路径 (${winUserMatch[0]}): ${item.relPosix}`);
  }

  const macUserMatch = content.match(/\/Users\/([^/<%\s"'`]+)/);
  if (macUserMatch && macUserMatch[1] !== '<') {
    addErr(`检测到 macOS 本机用户目录路径 (${macUserMatch[0]}): ${item.relPosix}`);
  }

  if (/-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/.test(content)) {
    addErr(`检测到私钥内容: ${item.relPosix}`);
  }
  if (/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(content)) {
    addErr(`检测到 GitHub Token: ${item.relPosix}`);
  }
  if (/\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/.test(content)) {
    addErr(`检测到 JWT Token: ${item.relPosix}`);
  }

  const skMatches = content.match(/\bsk-[A-Za-z0-9_-]{16,}\b/g) || [];
  for (const m of skMatches) {
    const isAllowedMock = item.relPosix === 'scripts/test.mjs' && MOCK_TEST_KEY_RE.test(m);
    if (!isAllowedMock) {
      addErr(`检测到真实 API Key 风险 (${m.slice(0, 10)}...): ${item.relPosix}`);
    }
  }

  if (item.relPosix !== 'scripts/test.mjs' && item.relPosix !== 'scripts/check-release.mjs') {
    if (/\b[a-f0-9]{64}\b/.test(content)) {
      addErr(`检测到疑似 64 位十六进制密钥: ${item.relPosix}`);
    }
  }
}

if (errors.length) {
  console.error('✗ 发布前安全自检发现以下问题：');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

const byTop = new Map();
for (const item of publishable) {
  const top = item.relPosix.includes('/') ? item.relPosix.split('/')[0] : '(根目录)';
  byTop.set(top, (byTop.get(top) || 0) + 1);
}

console.log('✓ 发布前隐私与账号安全全检通过！可安全上传至 GitHub。');
console.log(`✓ 待发布文件总数: ${publishable.length} 个（总大小 ${(totalBytes / 1024).toFixed(1)} KB）`);
console.log('✓ 目录分布:', [...byTop.entries()].map(([k, v]) => `${k}: ${v}`).join(' · '));
console.log('✓ 配对占位符检查: minimaxtavern-bridge/hooks/register.tsx -> MT-PAIR-PLACEHOLDER（零真实密钥）');
console.log('✓ 已通过 .gitignore 排除: .tools/、_archive/、*.key、.env*、*.zip、backups/');
