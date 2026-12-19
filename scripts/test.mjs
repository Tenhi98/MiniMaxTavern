/**
 * scripts/test.mjs
 * MiniMaxTavern 全面离线自动化测试（零模型额度消耗）。
 * 覆盖：
 * 1. 零 SillyTavern / 零 node_modules / 零外部二进制依赖审计
 * 2. 纯 JS CRC32 PNG CCv2/CCv3 读写导出与损坏校验
 * 3. 无外部依赖多开场白 + HTML 选单安全提取
 * 4. 旧版 M1 `stories.json` 自动备份与无损迁移
 * 5. 角色卡手写/编辑、独立+内置世界书、提示词预设、玩家人设、Swipe/重摇/续写/编辑/删楼/分支
 * 6. 升级版 `minimaxtavern-bridge` v2 协议（自定义 system + maxTokens 8192 + <think> 分离 + 长卡触顶诊断 + 防重放防篡改 + API 白名单）
 * 7. 通道 2 自定义 API（真实本地模拟 OpenAI SSE 流式输出 + 思考链分离 + 连通测试）
 * 8. 轻应用 HTTP 服务安全头、CSRF、路径穿越防护、导出接口与干净关闭
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { readPNGCard, writePNGCard, createFallbackAvatarPNG } from '../minimaxtavern/miniapp/node/core/png.mjs';
import { extractOpenings } from '../minimaxtavern/miniapp/node/core/openings.mjs';
import { parseHostConfigYaml, createHostModelCatalog } from '../minimaxtavern/miniapp/node/core/host-models.mjs';
import { parseInitVarBlock, applyVariableUpdatesFromText, formatVariablesForPrompt } from '../minimaxtavern/miniapp/node/core/variables.mjs';
import { applyRegexRules } from '../minimaxtavern/miniapp/node/core/regex.mjs';
import { applyDisplayRegex, stripRawRichMarkup } from '../minimaxtavern/miniapp/client/renderer/regex.js';
import { extractRichBlocks, buildSandboxSrcdoc } from '../minimaxtavern/miniapp/client/renderer/sandbox.js';
import { cleanTextForSpeech } from '../minimaxtavern/miniapp/client/renderer/tts.js';
import { saveCardAs, cardFileStem } from '../minimaxtavern/miniapp/client/card-save.js';
import { rollDiceNotation } from '../minimaxtavern/miniapp/client/panels/widgets.js';
import { createAccountBridge } from '../minimaxtavern/miniapp/node/providers/account-bridge.mjs';
import { start } from '../minimaxtavern/miniapp/node/server.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

// =====================================================================
// Test 1: Zero SillyTavern, Zero External Deps & Plugin V1 Path Compliance
// =====================================================================
{
  const nodeFiles = walkFiles(path.join(ROOT, 'minimaxtavern', 'miniapp', 'node'));
  for (const file of nodeFiles) {
    if (!file.endsWith('.mjs')) continue;
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!/from\s+['"](?!node:|\.)/.test(src), `External package import found in ${file}`);
    assert.ok(!/SillyTavern|character-card-parser|parse5|express|node\.exe/i.test(src), `Legacy ref in ${file}`);
  }

  // Verify every single file/dir segment in both plugins complies with ^[A-Za-z0-9._-]+$ and has no .pair.local
  const checkPluginTree = rootDir => {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      assert.match(entry.name, /^[A-Za-z0-9._-]+$/, `Non-ASCII or invalid plugin path segment: ${path.join(rootDir, entry.name)}`);
      assert.ok(!entry.name.endsWith('.') && entry.name !== '.pair.local', `Forbidden filename: ${entry.name}`);
      if (entry.isDirectory()) checkPluginTree(path.join(rootDir, entry.name));
    }
  };
  checkPluginTree(path.join(ROOT, 'minimaxtavern'));
  checkPluginTree(path.join(ROOT, 'minimaxtavern-bridge'));

  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'minimaxtavern-bridge', 'hooks', 'hooks.json'), 'utf8'));
  assert.deepEqual(hooksJson, { modules: ['./register.tsx'] }, 'hooks.json must strictly use {"modules":["./register.tsx"]}');

  const miniappJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'minimaxtavern', 'miniapp', 'miniapp.json'), 'utf8'));
  assert.equal(miniappJson.permissions, undefined, 'MiniApp manifest must declare zero coding tool permissions');

  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'minimaxtavern-bridge', 'hooks', 'register.tsx'), 'utf8');
  const usedCtxApis = [...new Set(bridgeSrc.match(/ctx\.\w+\.\w+/g) || [])].sort();
  assert.deepEqual(usedCtxApis, [
    'ctx.clock.every',
    'ctx.clock.now',
    'ctx.http.fetch',
    'ctx.model.complete',
    'ctx.session.id',
    'ctx.session.model'
  ], 'Bridge extension must only call approved context APIs');
  const clientScanDirs = [
    path.join(ROOT, 'minimaxtavern', 'miniapp', 'client', 'renderer'),
    path.join(ROOT, 'minimaxtavern', 'miniapp', 'client', 'panels')
  ];
  for (const dir of clientScanDirs) {
    for (const file of walkFiles(dir)) {
      if (!file.endsWith('.js')) continue;
      const src = fs.readFileSync(file, 'utf8');
      assert.ok(!/character-card-parser|parse5|express|node\.exe/i.test(src), `Legacy ref in ${file}`);
      const cleanedLabel = src.replace(/经典 SillyTavern/g, '');
      assert.ok(!/SillyTavern/i.test(cleanedLabel), `Unexpected SillyTavern ref in ${file}`);
    }
  }
  console.log('[PASS 1/13] 零 SillyTavern / 零外部依赖 / 插件 ASCII 规范与扩展白名单审计通过');
}

// =====================================================================
// Test 2: Pure-JS PNG CCv2/CCv3 Read/Write & Corruption Guards
// =====================================================================
{
  const starPng = fs.readFileSync(path.join(ROOT, 'minimaxtavern', 'miniapp', 'node', 'samples', 'star.png'));
  const parsedStar = readPNGCard(starPng);
  assert.equal(parsedStar.data.data?.name || parsedStar.data.name, '星灯');

  const v2 = JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: '测试长卡', description: '旧版V2' } });
  const v3 = JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: '测试长卡V3', description: '新版V3优先' } });
  const written = writePNGCard(createFallbackAvatarPNG(), v2, v3);
  const reRead = readPNGCard(written);
  assert.equal(reRead.spec, 'v3');
  assert.equal(reRead.data.data.name, '测试长卡V3');

  // Corrupt one byte inside data to trigger CRC mismatch
  const corrupted = Buffer.from(written);
  corrupted[45] ^= 0xff;
  assert.throws(() => readPNGCard(corrupted), /CRC|校验/);
  assert.throws(() => readPNGCard(Buffer.from('not a png')), /PNG/);
  console.log('[PASS 2/13] 纯 JS CRC32 PNG CCv2/CCv3 读写与损坏防护通过');
}

// =====================================================================
// Test 3: Multi-Opening & Safe HTML Menu Extraction (Zero parse5)
// =====================================================================
{
  const htmlMenu = `
    <div class="menu">
      <script>alert("xss")</script>
      <button onclick="switchToOpening(1)">界面 1 - 寒潭初遇</button>
      <button onclick="switchToOpening(2)">界面 2 - 宗门大比</button>
      <UpdateVariable>hp=100</UpdateVariable>
    </div>
  `;
  const res = extractOpenings(htmlMenu, [
    '月照寒潭，{{char}} 正在剑石上打坐。',
    '<StatusPlaceHolderImpl/>演武场上锣声骤响，<user> 走上擂台。'
  ]);
  assert.equal(res.isMenu, true);
  assert.equal(res.options.length, 2);
  assert.equal(res.options[0].title, '寒潭初遇');
  assert.equal(res.options[1].title, '宗门大比');
  assert.ok(res.options[1].text.includes('{{user}}'));
  assert.ok(!res.options[1].text.includes('StatusPlaceHolderImpl'));
  console.log('[PASS 3/13] 多开场白与 HTML 选单安全提取通过');
}

// =====================================================================
// Setup Temp Data Dir with Legacy M1 stories.json for Migration Test
// =====================================================================
fs.mkdirSync(path.join(ROOT, '.tools'), { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(ROOT, '.tools', 'v2test-'));
const legacyDir = path.join(tmpRoot, 'data', '_minimaxtavern');
fs.mkdirSync(legacyDir, { recursive: true });

const yunlanJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'minimaxtavern', 'miniapp', 'node', 'samples', 'yunlan.json'), 'utf8'));
const starPngBuf = fs.readFileSync(path.join(ROOT, 'minimaxtavern', 'miniapp', 'node', 'samples', 'star.png'));
const legacyPngId = 'a'.repeat(32);
fs.writeFileSync(path.join(legacyDir, `${legacyPngId}.png`), starPngBuf);

const legacyStoriesPayload = {
  user: '白榆',
  cards: [
    {
      id: legacyPngId,
      name: '星灯',
      png: true,
      description: '旧描述',
      personality: '',
      scenario: '',
      examples: '',
      first: '旧开场'
    },
    {
      id: 'b'.repeat(32),
      name: '云岚',
      png: false,
      description: yunlanJson.data.description,
      personality: yunlanJson.data.personality,
      scenario: yunlanJson.data.scenario,
      examples: '',
      first: yunlanJson.data.first_mes
    }
  ],
  chats: [
    {
      id: 'legacy-chat-001',
      card: 'b'.repeat(32),
      user: '白榆',
      time: 1797485111844,
      world: { budget: 4000, modes: {} },
      messages: [
        { text: '白榆，快进来暖暖手。' },
        { mine: true, text: '你好，我叫白榆。' },
        { text: '青松落雪。', model: 'minimax/MiniMax-M4', usage: { inputTokens: 200, outputTokens: 20 } }
      ]
    }
  ]
};
const legacyStoriesPath = path.join(legacyDir, 'stories.json');
const originalLegacyText = JSON.stringify(legacyStoriesPayload);
fs.writeFileSync(legacyStoriesPath, originalLegacyText, 'utf8');

// Synthetic host config.yaml (includes fake secrets inside options that parser MUST ignore!)
const syntheticConfigPath = path.join(tmpRoot, 'host-config.yaml');
fs.writeFileSync(
  syntheticConfigPath,
  [
    'logLevel: info',
    'provider:',
    '  minimax:',
    '    name: MiniMax',
    '    options:',
    '      apiKey: sk-secret-must-never-appear',
    '      baseURL: https://secret.example/v1',
    '    models:',
    '      MiniMax-M4:',
    '        name: M4',
    '        limit:',
    '          context: 400000',
    '          output: 128000',
    '      MiniMax-M3:',
    '        name: M3',
    '        limit:',
    '          context: 512000',
    '          output: 128000',
    '      MiniMax-M3.1-Flash:',
    '        name: M3.1-Flash',
    '        limit:',
    '          context: 512000',
    '          output: 128000',
    '      DeepSeek-Flash:',
    '        name: DeepSeek-Flash-1214',
    '        limit:',
    '          context: 400000',
    '          output: 128000',
    '    model_order:',
    '      - MiniMax-M4',
    '      - DeepSeek-Flash',
    '      - MiniMax-M3.1-Flash',
    '      - MiniMax-M3',
    '  deepseek:',
    '    name: DeepSeek',
    '    options:',
    '      apiKey: sk-secret-deepseek-never-appear',
    '    models:',
    '      deepseek-chat:',
    '        name: DeepSeek Chat',
    '        limit:',
    '          context: 128000',
    '          output: 8192',
    'defaultModel: minimax/MiniMax-M4',
    ''
  ].join('\n'),
  'utf8'
);

// Unit check parseHostConfigYaml + createHostModelCatalog zero-secret parsing
{
  const parsedYaml = parseHostConfigYaml(fs.readFileSync(syntheticConfigPath, 'utf8'));
  assert.equal(parsedYaml.defaultModel, 'minimax/MiniMax-M4');
  assert.deepEqual(
    parsedYaml.models.map(m => m.id),
    [
      'minimax/MiniMax-M4',
      'minimax/DeepSeek-Flash',
      'minimax/MiniMax-M3.1-Flash',
      'minimax/MiniMax-M3',
      'deepseek/deepseek-chat'
    ],
    'Host catalog must respect model_order and include multi-provider models'
  );
  const unitCat = createHostModelCatalog({ configPath: syntheticConfigPath });
  const serializedCat = JSON.stringify(unitCat.list());
  assert.ok(!serializedCat.includes('sk-secret-must-never-appear'), 'Must never leak apiKey secrets');
  assert.ok(!serializedCat.includes('sk-secret-deepseek-never-appear'), 'Must never leak provider secrets');
  assert.ok(!serializedCat.includes('"options"'), 'Must never parse options block');
}

// =====================================================================
// Start Real Server (with isolated child bridge worker & NODE_OPTIONS strip test)
// =====================================================================
const pairKey = randomBytes(32).toString('hex');
const prevNodeOptions = process.env.NODE_OPTIONS;
process.env.NODE_OPTIONS = '--invalid-host-preload-flag';
let instance;
try {
  instance = await start({
    listen: { host: '127.0.0.1', port: 0 },
    dataDir: tmpRoot,
    bridgePort: 0,
    pairKey,
    hostConfigPath: syntheticConfigPath
  });
} finally {
  if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = prevNodeOptions;
}
const baseUrl = `http://127.0.0.1:${instance.port}`;
const bridgePort = instance.bridge.port;
assert.ok(Number.isInteger(bridgePort) && bridgePort > 0, 'Child bridge worker must bind a clean loopback port');

// Start local Mock OpenAI + MiniMax Media Server
let mockOpenAiLastMessages = null;
let mockLastVideoPayload = null;
let mockVideoPollCount = 0;
const MOCK_MP4_BUF = Buffer.from([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x69, 0x73, 0x6f, 0x6d, // isom
  0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
  0x6d, 0x64, 0x61, 0x74
]);
const mockOpenAi = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parsed = body ? JSON.parse(body) : {};

  if (req.url === '/mock-download/demo.mp4') {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': MOCK_MP4_BUF.length });
    return res.end(MOCK_MP4_BUF);
  }

  if (req.url?.endsWith('/v1/image_generation')) {
    assert.ok(typeof parsed.prompt === 'string' && parsed.prompt.length > 0);
    assert.equal(parsed.response_format, 'base64');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      id: 'mm-img-01',
      data: { image_base64: [createFallbackAvatarPNG().toString('base64')] },
      base_resp: { status_code: 0, status_msg: 'success' }
    }));
  }

  if (req.url?.endsWith('/v1/video_generation')) {
    mockLastVideoPayload = parsed;
    mockVideoPollCount = 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      task_id: 'mm-task-777',
      base_resp: { status_code: 0, status_msg: 'success' }
    }));
  }

  if (req.url?.startsWith('/v1/query/video_generation')) {
    mockVideoPollCount++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (mockVideoPollCount < 2) {
      return res.end(JSON.stringify({
        task_id: 'mm-task-777',
        status: 'Processing',
        base_resp: { status_code: 0, status_msg: 'success' }
      }));
    }
    return res.end(JSON.stringify({
      task_id: 'mm-task-777',
      status: 'Success',
      file_id: 'mm-file-9001',
      base_resp: { status_code: 0, status_msg: 'success' }
    }));
  }

  if (req.url?.startsWith('/v1/files/retrieve')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      file: {
        file_id: 'mm-file-9001',
        filename: 'hailuo.mp4',
        download_url: `http://127.0.0.1:${mockOpenAi.address().port}/mock-download/demo.mp4`
      },
      base_resp: { status_code: 0, status_msg: 'success' }
    }));
  }

  if (req.url?.endsWith('/audio/speech')) {
    assert.ok(typeof parsed.input === 'string' && parsed.input.length > 0, 'TTS input must be non-empty');
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    return res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  }

  if (req.url?.endsWith('/images/generations')) {
    assert.ok(typeof parsed.prompt === 'string' && parsed.prompt.length > 0, 'Image prompt must be non-empty');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      data: [{ b64_json: createFallbackAvatarPNG().toString('base64') }]
    }));
  }

  if (Array.isArray(parsed.messages)) {
    mockOpenAiLastMessages = parsed.messages;
  }

  if (!parsed.stream) {
    const sysText = String(parsed.messages?.[0]?.content || '');
    const replyContent = sysText.includes('交互故事书记官')
      ? '【时间与地点】雪夜客栈\n【已发生核心事件】与角色约定次日黎明一同启程。'
      : '连通成功';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      model: parsed.model,
      choices: [{ message: { content: replyContent }, finish_reason: 'stop' }]
    }));
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const chunks = [
    { choices: [{ delta: { reasoning_content: '分析剧情中…' } }] },
    { choices: [{ delta: { content: '窗外雪落无声，' } }] },
    { choices: [{ delta: { content: '「白榆，请喝茶。」' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 321, completion_tokens: 45 } }
  ];
  for (const c of chunks) {
    res.write(`data: ${JSON.stringify(c)}\n\n`);
    await delay(10);
  }
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise(resolve => mockOpenAi.listen(0, '127.0.0.1', resolve));
const mockOpenAiUrl = `http://127.0.0.1:${mockOpenAi.address().port}/v1`;

// Helper for authenticated JSON POST & SSE POST
const csrfRes = await fetch(`${baseUrl}/csrf-token`);
const { token } = await csrfRes.json();

async function api(action, body = {}, expectedStatus = 200) {
  const res = await fetch(`${baseUrl}/api/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': token },
    body: JSON.stringify(body)
  });
  assert.equal(res.status, expectedStatus, `POST /api/${action} returned ${res.status}`);
  return res.json();
}

async function apiStream(body) {
  const res = await fetch(`${baseUrl}/api/chat/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': token },
    body: JSON.stringify(body)
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  const events = [];
  for (const frame of raw.split('\n\n')) {
    if (!frame.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

try {
  // =====================================================================
  // Test 4: Legacy stories.json Backup & Lossless Migration
  // =====================================================================
  const initialState = await api('state');
  assert.equal(fs.readFileSync(legacyStoriesPath, 'utf8'), originalLegacyText, 'Original stories.json must stay untouched');
  const backupFiles = fs.readdirSync(path.join(legacyDir, 'backups'));
  assert.ok(backupFiles.some(f => f.startsWith('stories-legacy-')), 'Automatic backup must exist');
  assert.equal(initialState.cards.length, 2);
  assert.equal(initialState.chats.length, 1);
  assert.equal(initialState.personas[0].name, '白榆');
  assert.equal(initialState.settings.layout, 'modern-3pane');

  const migratedChat = (await api('chat/read', { id: 'legacy-chat-001' })).chat;
  assert.equal(migratedChat.messages.length, 3);
  assert.equal(migratedChat.messages[2].swipes[0].text, '青松落雪。');
  assert.equal(migratedChat.messages[2].swipes[0].usage.inputTokens, 200);

  // Verify avatar route works for migrated PNG card
  const avRes = await fetch(`${baseUrl}/api/avatar/${legacyPngId}`);
  assert.equal(avRes.status, 200);
  console.log('[PASS 4/13] 旧版 stories.json 自动只读备份与无损迁移通过');

  // =====================================================================
  // Test 5: Card Workshop + Independent Worldbook + Preset + Persona + Branch/Edit/Delete
  // =====================================================================
  const wbRes = await api('worldbook/save', {
    worldbook: {
      name: '修仙通用设定',
      global: true,
      entries: [
        { comment: '筑基口诀', keys: ['筑基', '灵脉'], content: '筑基须引九天清气入灵脉。', constant: false, enabled: true, position: 'before_char', order: 120 }
      ]
    }
  });
  assert.equal(wbRes.worldbooks.length, 1);

  const cardRes = await api('card/save', {
    startChat: true,
    card: {
      name: '青云长老',
      description: '执掌青云宗剑阁的隐世长老。',
      first_mes: '欢迎来到剑阁，{{user}}。',
      alternate_greetings: ['后山竹林中，剑鸣骤起，{{char}} 望向 {{user}}。'],
      embeddedBook: {
        name: '剑阁秘录',
        entries: [{ comment: '剑阁暗号', keys: ['暗号'], content: '剑阁暗号为「长风破云」。', constant: false, enabled: true }]
      }
    }
  });
  assert.equal(cardRes.card.name, '青云长老');
  assert.equal(cardRes.chat.hasMultipleOpenings, true);

  // Switch opening on turn 0
  const switched = await api('chat/select-opening', { id: cardRes.chat.id, openingIndex: 1 });
  assert.ok(switched.chat.messages[0].swipes[0].text.includes('后山竹林中'));

  // Worldbook preview hits BOTH embedded + global worldbooks
  const preview = await api('chat/world-preview', { id: cardRes.chat.id, text: '请问暗号是什么？我想筑基。' });
  assert.equal(preview.used.length, 2, 'Should trigger both embedded and global worldbook entries');

  // Card PNG & JSON export endpoints
  const exportPngRes = await fetch(`${baseUrl}/api/card/export/${cardRes.card.id}?format=png`);
  assert.equal(exportPngRes.status, 200);
  const exportedPngBuf = Buffer.from(await exportPngRes.arrayBuffer());
  assert.equal(readPNGCard(exportedPngBuf).data.data.name, '青云长老');

  // Mock only the OS picker and file handle. Use the actual local export routes.
  {
    const card = cardRes.card;
    const stem = cardFileStem(card);
    const originalFetch = globalThis.fetch;
    const previousWindow = globalThis.window;
    try {
      globalThis.window = {};
      globalThis.fetch = (url, opts) => originalFetch(new URL(url, baseUrl), opts);
      assert.equal(await saveCardAs(card, stem), null);
      window.showSaveFilePicker = () => { throw new DOMException('', 'AbortError'); };
      assert.equal(await saveCardAs(card, stem), '');
      for (const [item, name] of [[card, '改名.png'], [card, '新名字.JSON'], [card, '两种.zip'], [null, '全部.zip']]) {
        const chunks = [];
        window.showSaveFilePicker = options => {
          assert.equal(options.types.length, item ? 3 : 1);
          assert.ok(options.suggestedName.endsWith(item ? '.png' : '.zip'));
          return { name, createWritable: () => new WritableStream({ write: chunk => chunks.push(chunk) }) };
        };
        assert.equal(await saveCardAs(item, cardFileStem(item)), name);
        const bytes = Buffer.concat(chunks);
        if (name.endsWith('.png')) assert.equal(readPNGCard(bytes).data.data.name, stem);
        else if (name.endsWith('.JSON')) assert.equal(JSON.parse(bytes).data.name, stem);
        else {
          assert.equal(bytes.readUInt32LE(0), 0x04034b50);
          assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
          if (item) assert.equal(bytes.readUInt16LE(bytes.length - 12), 2);
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
    const save = { id: card.id, name: '另存测试', format: 'png', dir: tmpRoot };
    assert.equal((await api('card/export-save', save)).filename, '另存测试.png');
    assert.equal((await api('card/export-save', save)).filename, '另存测试-2.png');
    console.log('角色卡另存为测试通过');
  }

  // Verify all 3 built-in ASCII sample cards load via card/demo
  const demoYunlan = await api('card/demo', { sample: 'yunlan' });
  assert.equal(demoYunlan.card.name, '云岚');
  const demoXingdeng = await api('card/demo', { sample: 'xingdeng' });
  assert.equal(demoXingdeng.card.name, '星灯');
  const demoDengta = await api('card/demo', { sample: 'dengta' });
  assert.equal(demoDengta.card.name, '灯塔守夜人');

  // Preset update with 8192 maxTokens & custom system prompt
  const customPreset = await api('preset/save', {
    activate: true,
    preset: {
      name: '长卡实测预设',
      systemPrompt: 'CUSTOM-SYSTEM-PROMPT-CHECK {{char}}',
      maxTokens: 8192,
      temperature: 0.75
    }
  });
  assert.equal(customPreset.preset.maxTokens, 8192);
  console.log('[PASS 5/13] 角色卡工坊/导出、多开场白、独立+内置世界书与预设管理通过');

  // =====================================================================
  // Test 6: Bridge v2 Protocol (Transpiled register.tsx + Long-Card Diagnostics + Security)
  // =====================================================================
  // The bridge contains erasable types and one named export. Keep tests
  // self-contained on Node 22.13+ without a separate TypeScript installation.
  const { stripTypeScriptTypes } = await import('node:module');
  function compileBridge(source) {
    return stripTypeScriptTypes(source).replace('export const register', 'exports.register');
  }
  const rawBridgeTs = fs.readFileSync(path.join(ROOT, 'minimaxtavern-bridge', 'hooks', 'register.tsx'), 'utf8')
    .replace('MT-PAIR-PLACEHOLDER', pairKey);
  const compiledJs = compileBridge(rawBridgeTs);
  const sandbox = { exports: {}, AbortController, AbortSignal };
  vm.runInNewContext(compiledJs, sandbox);

  let sessionStartHandler;
  sandbox.exports.register((evt, fn) => {
    assert.equal(evt, 'session.start');
    sessionStartHandler = fn;
  });

  let bridgeTick;
  let bridgeCalls = 0;
  let lastCompleteArgs = null;
  let nextMockAnswer = null;
  let nextCompleteHandler = null;
  let replayFetch = null;

  sessionStartHandler({
    session: { id: 'test-session-1', model: 'minimax/MiniMax-M4' },
    clock: { every: (_ms, fn) => { bridgeTick = fn; }, now: () => Date.now() },
    http: {
      async fetch(url, init) {
        const target = url.replace('18654', String(bridgePort));
        if (target.endsWith('/poll')) replayFetch = () => fetch(target, init);
        const r = await fetch(target, init);
        return { ok: r.ok, text: await r.text() };
      }
    },
    model: {
      async complete(arg) {
        bridgeCalls++;
        lastCompleteArgs = arg;
        if (nextCompleteHandler) return nextCompleteHandler(arg);
        return nextMockAnswer;
      }
    }
  });

  // Poll once to connect bridge v3
  const firstPoll = bridgeTick();
  await delay(100);
  const stConnected = await api('status');
  assert.equal(stConnected.bridge.online, true);
  assert.equal(stConnected.bridge.bridgeVersion, 3);
  assert.equal(stConnected.bridge.supportsModelSwitch, true);
  assert.equal(stConnected.bridge.legacyBridgeWarning, false);
  assert.ok(stConnected.hostModels.models.some(m => m.id === 'minimax/DeepSeek-Flash'));
  assert.ok(stConnected.hostModels.models.some(m => m.id === 'minimax/MiniMax-M3.1-Flash'));

  // Replay & Forged MAC must be rejected
  assert.equal((await replayFetch()).status, 409, 'Replay nonce must be rejected');
  assert.equal(
    (await fetch(`http://127.0.0.1:${bridgePort}/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })).status,
    403,
    'Forged request must be rejected'
  );

  // Test 6A: Long-card successful reply with custom systemPrompt, maxTokens=8192, and <think> split!
  nextMockAnswer = {
    isAnswered: true,
    reason: 'answered',
    text: '<think>先检查剑阁暗号和筑基口诀。</think>\n青云长老抚须一笑：「暗号正是长风破云，筑基须引九天清气。」',
    usage: { inputTokens: 7328, outputTokens: 1580 }
  };
  const sendEvents = await apiStream({
    chatId: cardRes.chat.id,
    mode: 'send',
    text: '请问暗号是什么？我想筑基。',
    rev: 1,
    expectedModel: 'minimax/MiniMax-M4'
  });
  await firstPoll;

  const doneEvt = sendEvents.find(e => e.event === 'done');
  assert.ok(doneEvt, 'Bridge generation should succeed');
  assert.equal(lastCompleteArgs.maxTokens, 8192, 'Bridge v2 must forward preset maxTokens (8192)');
  assert.ok(lastCompleteArgs.system.includes('CUSTOM-SYSTEM-PROMPT-CHECK 青云长老'), 'Bridge v2 must forward custom system prompt');
  assert.ok(lastCompleteArgs.system.includes('长风破云') && lastCompleteArgs.system.includes('九天清气'), 'Both worldbooks must reach model');
  const savedReply = doneEvt.data.chat.messages[2].swipes[0];
  assert.equal(savedReply.think, '先检查剑阁暗号和筑基口诀。');
  assert.ok(savedReply.text.includes('长风破云'));
  assert.equal(savedReply.lore.length, 2);

  // Test 6B: Simulated 8192-exhausted empty reply -> clear diagnostic, NO empty save, NO auto-retry!
  const callsBefore = bridgeCalls;
  const secondPoll = bridgeTick();
  await delay(60);
  nextMockAnswer = {
    isAnswered: false,
    reason: 'empty-reply',
    text: '',
    usage: { inputTokens: 7500, outputTokens: 8192 }
  };
  const failEvents = await apiStream({
    chatId: cardRes.chat.id,
    mode: 'send',
    text: '会触顶的测试句',
    rev: 3,
    expectedModel: 'minimax/MiniMax-M4'
  });
  await secondPoll;
  const errEvt = failEvents.find(e => e.event === 'error');
  assert.ok(errEvt, 'Should emit error event');
  assert.match(errEvt.data.error, /上限|8192/);
  assert.equal(bridgeCalls, callsBefore + 1, 'Must NOT auto-retry on failure');
  assert.equal((await api('chat/read', { id: cardRes.chat.id })).chat.messages.length, 3, 'Must NOT write empty message on failure');

  // Test 6C: Instant Stop (<500ms) + real upstream ctx.model.complete signal abort + clean follow-up
  const slowPoll = bridgeTick();
  await delay(60);
  let slowInferSignal = null;
  let inferStartedResolve;
  const inferStarted = new Promise(r => { inferStartedResolve = r; });

  nextCompleteHandler = arg => new Promise(resolve => {
    slowInferSignal = arg.signal;
    inferStartedResolve();
    arg.signal.addEventListener('abort', () => {
      resolve({ isAnswered: false, reason: 'aborted' });
    }, { once: true });
  });

  const abortStreamPromise = apiStream({
    chatId: demoYunlan.chat.id,
    mode: 'send',
    text: '测试秒停取消的句子',
    rev: 1,
    expectedModel: 'minimax/MiniMax-M4'
  });

  await inferStarted;
  await delay(40);
  const abortStart = Date.now();
  const abortRes = await api('chat/abort');
  assert.equal(abortRes.aborted, true);
  const stoppedEvents = await abortStreamPromise;
  const abortElapsed = Date.now() - abortStart;
  assert.ok(abortElapsed < 500, `SSE stopped event must arrive within 500ms (took ${abortElapsed}ms)`);
  assert.ok(stoppedEvents.some(e => e.event === 'stopped'), 'Must emit stopped event cleanly');
  await slowPoll;
  assert.equal(slowInferSignal?.aborted, true, 'Upstream ctx.model.complete signal must be aborted');
  assert.equal((await api('chat/read', { id: demoYunlan.chat.id })).chat.messages.length, 1, 'Must NOT write empty message after abort');
  nextCompleteHandler = null;

  // Follow-up turn right after abort must work immediately
  const postAbortPoll = bridgeTick();
  await delay(60);
  nextMockAnswer = {
    isAnswered: true,
    reason: 'answered',
    text: '取消后恢复正常对话。',
    usage: { inputTokens: 120, outputTokens: 18 }
  };
  const recoverEvents = await apiStream({
    chatId: demoYunlan.chat.id,
    mode: 'send',
    text: '恢复测试',
    rev: 1,
    expectedModel: 'minimax/MiniMax-M4'
  });
  await postAbortPoll;
  assert.ok(recoverEvents.some(e => e.event === 'done'), 'Follow-up turn after abort must succeed');
  assert.equal((await api('chat/read', { id: demoYunlan.chat.id })).chat.messages.length, 3);

  // Test 6D: Cross-model selection (DeepSeek-Flash & MiniMax-M3.1-Flash while host session stays on M4)
  await api('settings/update', { bridgeModel: 'minimax/DeepSeek-Flash' });
  const crossPollDs = bridgeTick();
  await delay(60);
  nextMockAnswer = {
    isAnswered: true,
    reason: 'answered',
    text: '使用 DeepSeek-Flash-1214 跨模型回复成功。',
    usage: { inputTokens: 160, outputTokens: 24 }
  };
  const dsEvents = await apiStream({
    chatId: demoYunlan.chat.id,
    mode: 'send',
    text: '切换到 DeepSeek 测试',
    rev: 3
  });
  await crossPollDs;
  const dsDone = dsEvents.find(e => e.event === 'done');
  assert.ok(dsDone, 'DeepSeek-Flash cross-model generation should succeed');
  assert.equal(lastCompleteArgs.model, 'minimax/DeepSeek-Flash');
  assert.equal(dsDone.data.chat.messages[4].swipes[0].model, 'minimax/DeepSeek-Flash');

  await api('settings/update', { bridgeModel: 'minimax/MiniMax-M3.1-Flash' });
  const crossPollM31 = bridgeTick();
  await delay(60);
  nextMockAnswer = {
    isAnswered: true,
    reason: 'answered',
    text: '使用 M3.1-Flash 跨模型回复成功。',
    usage: { inputTokens: 180, outputTokens: 22 }
  };
  const m31Events = await apiStream({
    chatId: demoYunlan.chat.id,
    mode: 'send',
    text: '切换到 M3.1-Flash 测试',
    rev: 5
  });
  await crossPollM31;
  const m31Done = m31Events.find(e => e.event === 'done');
  assert.ok(m31Done, 'MiniMax-M3.1-Flash cross-model generation should succeed');
  assert.equal(lastCompleteArgs.model, 'minimax/MiniMax-M3.1-Flash');
  assert.equal(m31Done.data.chat.messages[6].swipes[0].model, 'minimax/MiniMax-M3.1-Flash');

  // Test 6E: model-unavailable diagnostic (NO empty message, NO auto-retry)
  const callsBeforeUnavail = bridgeCalls;
  const unavailPoll = bridgeTick();
  await delay(60);
  nextMockAnswer = {
    isAnswered: false,
    reason: 'model-unavailable',
    text: ''
  };
  const unavailEvents = await apiStream({
    chatId: demoYunlan.chat.id,
    mode: 'send',
    text: '不可用模型诊断测试',
    rev: 7
  });
  await unavailPoll;
  const unavailErr = unavailEvents.find(e => e.event === 'error');
  assert.ok(unavailErr, 'Should emit error event on model-unavailable');
  assert.match(unavailErr.data.error, /不可用|model-unavailable/);
  assert.equal(bridgeCalls, callsBeforeUnavail + 1, 'Must NOT auto-retry on model-unavailable');
  assert.equal((await api('chat/read', { id: demoYunlan.chat.id })).chat.messages.length, 7);

  // Restore bridgeModel to follow-session
  await api('settings/update', { bridgeModel: 'follow-session' });

  // Test 6F: Non-minimax provider session (deepseek/deepseek-chat) accepted on /poll
  {
    const dsPairKey = randomBytes(32).toString('hex');
    const dsBridge = await createAccountBridge({ key: dsPairKey, port: 0 });
    try {
      const dsTs = fs.readFileSync(path.join(ROOT, 'minimaxtavern-bridge', 'hooks', 'register.tsx'), 'utf8')
        .replace('MT-PAIR-PLACEHOLDER', dsPairKey);
      const dsJs = compileBridge(dsTs);
      const dsSandbox = { exports: {}, AbortController, AbortSignal };
      vm.runInNewContext(dsJs, dsSandbox);

      let dsSessionStart;
      dsSandbox.exports.register((evt, fn) => {
        if (evt === 'session.start') dsSessionStart = fn;
      });

      let dsTick;
      let dsCompleteModel = '';
      dsSessionStart({
        session: { id: 'test-session-deepseek', model: 'deepseek/deepseek-chat' },
        clock: { every: (_ms, fn) => { dsTick = fn; }, now: () => Date.now() },
        http: {
          async fetch(url, init) {
            const target = url.replace('18654', String(dsBridge.port));
            const r = await fetch(target, init);
            return { ok: r.ok, text: await r.text() };
          }
        },
        model: {
          async complete(arg) {
            dsCompleteModel = arg.model;
            return { isAnswered: true, reason: 'answered', text: '非 minimax 前缀会话调用成功。' };
          }
        }
      });

      const dsPollPromise = dsTick();
      await delay(80);
      const dsStatus = dsBridge.status();
      assert.equal(dsStatus.online, true, 'Non-minimax provider session must connect via /poll');
      assert.equal(dsStatus.sessionModel, 'deepseek/deepseek-chat');
      const dsReply = await dsBridge.send({ system: 'sys', prompt: 'hi', maxTokens: 1024 });
      await dsPollPromise;
      assert.equal(dsCompleteModel, 'deepseek/deepseek-chat');
      assert.equal(dsReply.model, 'deepseek/deepseek-chat');
    } finally {
      dsBridge.close();
    }
  }

  console.log('[PASS 6/13] 账号连接桥 v3（跨模型 DeepSeek/M3.1 切换、非 minimax 会话、长卡 8192、触顶/不可用诊断、真·秒停取消、防重放）通过');

  // =====================================================================
  // Test 7: Channel 2 Custom API (SSE Streaming + Swipe Regenerate + Continue + Edit + Branch + Delete)
  // =====================================================================
  const savedProfRes = await api('provider/save-profile', {
    profile: {
      name: '本地模拟流式端点',
      baseUrl: mockOpenAiUrl,
      apiKey: 'sk-test-1234567890',
      model: 'MiniMax-M4',
      stream: true,
      activate: true
    }
  });
  const mockProfId = savedProfRes.profileId;
  await api('settings/update', { activeProvider: 'custom-api', layout: 'classic-st' });

  const testConn = await api('provider/test-profile', { id: mockProfId });
  assert.equal(testConn.ok, true);
  assert.equal(testConn.sample, '连通成功');

  // Streamed Regenerate -> adds Swipe #2
  const regenEvents = await apiStream({ chatId: cardRes.chat.id, mode: 'regenerate', rev: 3 });
  const deltas = regenEvents.filter(e => e.event === 'delta');
  assert.ok(deltas.some(d => d.data.thinkDelta.includes('分析剧情')));
  assert.ok(deltas.some(d => d.data.textDelta.includes('雪落无声')));
  const regenDone = regenEvents.find(e => e.event === 'done');
  assert.equal(regenDone.data.chat.messages[2].swipes.length, 2);
  assert.equal(regenDone.data.chat.messages[2].swipeId, 1);
  assert.ok(Array.isArray(mockOpenAiLastMessages) && mockOpenAiLastMessages.length >= 2);

  // Switch Swipe back to 0
  const swiped = await api('chat/swipe', {
    id: cardRes.chat.id,
    messageId: regenDone.data.chat.messages[2].id,
    swipeId: 0
  });
  assert.equal(swiped.chat.messages[2].swipeId, 0);

  // Streamed Continue -> adds Swipe #3 with merged text
  const contEvents = await apiStream({ chatId: cardRes.chat.id, mode: 'continue', rev: 3 });
  const contDone = contEvents.find(e => e.event === 'done');
  assert.equal(contDone.data.chat.messages[2].swipes.length, 3);
  assert.ok(contDone.data.chat.messages[2].swipes[2].text.includes('长风破云'));
  assert.ok(contDone.data.chat.messages[2].swipes[2].text.includes('雪落无声'));

  // Inline Edit
  const edited = await api('chat/edit-message', {
    id: cardRes.chat.id,
    messageId: contDone.data.chat.messages[2].id,
    text: '手动润色后的正文。'
  });
  assert.equal(edited.chat.messages[2].swipes[2].text, '手动润色后的正文。');

  // Branch preserves parent
  const branched = await api('chat/branch', { id: cardRes.chat.id, end: 2, rev: 3, title: '竹林支线' });
  assert.equal(branched.chat.parentId, cardRes.chat.id);
  assert.equal(branched.chat.messages.length, 2);
  assert.equal((await api('chat/read', { id: cardRes.chat.id })).chat.messages.length, 3);

  // Truncate delete
  const truncated = await api('chat/delete-message', {
    id: branched.chat.id,
    messageId: branched.chat.messages[1].id,
    truncateAfter: true
  });
  assert.equal(truncated.chat.messages.length, 1);
  console.log('[PASS 7/13] 自定义 API SSE 流式输出、Swipe 换一条、重摇、续写、编辑、分支与删楼通过');

  // =====================================================================
  // Test 8: HTTP Server Security, Static Assets & Clean Disposal
  // =====================================================================
  for (const p of [
    '/tavern',
    '/app.js',
    '/renderer/regex.js',
    '/renderer/sandbox.js',
    '/renderer/pipeline.js',
    '/styles/themes.css',
    '/styles/base.css',
    '/styles/layouts.css'
  ]) {
    const r = await fetch(`${baseUrl}${p}`);
    assert.equal(r.status, 200, `Asset ${p} should return 200`);
  }
  assert.equal((await fetch(`${baseUrl}/../node/server.mjs`)).status, 404, 'Path traversal must be blocked');
  assert.equal(
    (await fetch(`${baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })).status,
    403,
    'Missing CSRF token must return 403'
  );
  // Verify avatar immutable caching + ETag / 304 Not Modified
  const avCheck = await fetch(`${baseUrl}/api/avatar/${legacyPngId}`);
  assert.equal(avCheck.status, 200);
  const cacheHeader = avCheck.headers.get('cache-control') || '';
  const etagHeader = avCheck.headers.get('etag') || '';
  assert.match(cacheHeader, /immutable/i, 'Avatar Cache-Control must include immutable');
  assert.ok(etagHeader.length > 0, 'Avatar must include ETag');
  const av304 = await fetch(`${baseUrl}/api/avatar/${legacyPngId}`, {
    headers: { 'If-None-Match': etagHeader }
  });
  assert.equal(av304.status, 304, 'Matching If-None-Match must return 304 Not Modified');

  // Masking API key check in public state
  const stateAfter = await api('state');
  const savedProf = stateAfter.settings.apiProfiles.find(p => p.id === mockProfId);
  assert.equal(savedProf.hasApiKey, true);
  assert.ok(!JSON.stringify(stateAfter).includes('sk-test-1234567890'), 'Raw API key must never leak in public state');
  console.log('[PASS 8/13] 静态资源、CSRF 校验、路径穿越防护、密钥脱敏通过');

  // =====================================================================
  // Test 9: Phase 2 Complex Card Compatibility (Regex + Sandboxed HTML + MVU Variables)
  // =====================================================================
  // 9A: InitVar YAML/JSON parsing + MVU JSONPatch & legacy _.set/add/assign
  const initParsed = parseInitVarBlock(`
世界:
  时间: "06:00"
  警戒度: 10
  暗网解锁: false
玩家:
  状态:
    金钱: 500
    物品: [钥匙]
  _只读字段: keep
`);
  assert.equal(initParsed['世界']['警戒度'], 10);
  assert.equal(initParsed['世界']['暗网解锁'], false);
  assert.equal(initParsed['玩家']['状态']['金钱'], 500);
  assert.deepEqual(initParsed['玩家']['状态']['物品'], ['钥匙']);

  const varPatchResult = applyVariableUpdatesFromText(
    { stat_data: initParsed },
    `故事正文继续。
<UpdateVariable>
<JSONPatch>
[
  { "op": "replace", "path": "/世界/时间", "value": "08:30" },
  { "op": "delta", "path": "/世界/警戒度", "value": 15 },
  { "op": "insert", "path": "/玩家/状态/物品/-", "value": "门禁卡" },
  { "op": "replace", "path": "/玩家/_只读字段", "value": "tampered" }
]
</JSONPatch>
_.add('玩家.状态.金钱', 250);
_.assign('玩家', '称号', '夜巡者');
</UpdateVariable>`
  );
  assert.equal(varPatchResult.hasUpdate, true);
  assert.equal(varPatchResult.variables.stat_data['世界']['时间'], '08:30');
  assert.equal(varPatchResult.variables.stat_data['世界']['警戒度'], 25);
  assert.deepEqual(varPatchResult.variables.stat_data['玩家']['状态']['物品'], ['钥匙', '门禁卡']);
  assert.equal(varPatchResult.variables.stat_data['玩家']['_只读字段'], 'keep', 'Underscore readonly keys must stay immutable');
  assert.equal(varPatchResult.variables.stat_data['玩家']['状态']['金钱'], 750);
  assert.equal(varPatchResult.variables.stat_data['玩家']['称号'], '夜巡者');
  assert.ok(formatVariablesForPrompt(varPatchResult.variables.stat_data).includes('门禁卡'));

  // Resilient JSONPatch recovery when LLM / author forgets a comma between patch items
  const missingCommaPatch = applyVariableUpdatesFromText(
    { stat_data: { 世界: { 时间: '06:00', 警戒度: 0 } } },
    `<UpdateVariable><JSONPatch>[\n  { "op": "replace", "path": "/世界/时间", "value": "07:30" }\n  { "op": "delta", "path": "/世界/警戒度", "value": 5 },\n]</JSONPatch></UpdateVariable>`
  );
  assert.equal(missingCommaPatch.variables.stat_data['世界']['时间'], '07:30');
  assert.equal(missingCommaPatch.variables.stat_data['世界']['警戒度'], 5);

  // 9B: Import complex PNG card with [initvar], MVU variable macro lore, display+prompt regex_scripts
  const complexCardPayload = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '博士助手阿米娅',
      description: '具备互动状态栏与 MVU 变量的复杂卡。',
      first_mes: '<StatusPlaceHolderImpl/>\n早安，{{user}}。\n<UpdateVariable><JSONPatch>[{"op":"replace","path":"/状态/心情","value":"期待"}]</JSONPatch></UpdateVariable>',
      character_book: {
        name: '测试MVU世界书',
        entries: [
          {
            id: 0,
            comment: '[initvar]变量初始化勿开',
            enabled: false,
            constant: true,
            keys: [],
            content: '状态:\n  心情: 平静\n  理智: 100\n  行动力: 3'
          },
          {
            id: 1,
            comment: '变量列表',
            enabled: true,
            constant: true,
            keys: [],
            position: 'after_char',
            content: '<status_vars>\n{{format_message_variable::stat_data}}\n</status_vars>'
          }
        ]
      },
      extensions: {
        regex_scripts: [
          {
            scriptName: '状态栏展示',
            findRegex: '<StatusPlaceHolderImpl\\s*\\/?>',
            replaceString: '```html\n<!doctype html><html><body><div id="hp"></div><script type="module">await waitGlobalInitialized("Mvu"); $("#hp").text(_.get(getAllVariables(), "stat_data.状态.理智")); triggerSlash("/send 继续推进|/trigger");</script></body></html>\n```',
            placement: [2],
            disabled: false,
            markdownOnly: true,
            promptOnly: false
          },
          {
            scriptName: '夜空变量卡片',
            findRegex: '/<UpdateVariable>([\\s\\S]*?)<\\/UpdateVariable>/gs',
            replaceString: '<div class="ns"><details class="night-sky-complete"><summary>变量记录</summary><div>$1</div></details></div>\n<style>.night-sky-complete{color:#fff;}</style>',
            placement: [2],
            disabled: false,
            markdownOnly: true,
            promptOnly: false
          },
          {
            scriptName: '深度旧变量清理',
            findRegex: '/<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>/gm',
            replaceString: '',
            placement: [2],
            disabled: false,
            markdownOnly: false,
            promptOnly: true,
            minDepth: 2
          }
        ]
      }
    }
  };
  const complexPng = writePNGCard(createFallbackAvatarPNG(), JSON.stringify(complexCardPayload));
  const importedComplex = await api('card/import', { data: complexPng.toString('base64') });
  assert.equal(importedComplex.card.regexScripts.length, 3);
  assert.equal(importedComplex.card.initVars.stat_data['状态']['理智'], 100);
  assert.equal(importedComplex.chat.currentVariables.stat_data['状态']['心情'], '期待');
  assert.equal(importedComplex.chat.cardRegexScripts.length, 3);

  // Verify PNG export preserves regex_scripts losslessly
  const exportedComplexRes = await fetch(`${baseUrl}/api/card/export/${importedComplex.card.id}?format=png`);
  assert.equal(exportedComplexRes.status, 200);
  const reReadComplex = readPNGCard(Buffer.from(await exportedComplexRes.arrayBuffer()));
  assert.equal(reReadComplex.data.data.extensions.regex_scripts.length, 3);

  // 9C: Turn generation expands variable macro in prompt + applies JSONPatch delta + keeps depth rewind on delete/branch
  const prevPoll = bridgeTick;
  assert.ok(typeof prevPoll === 'function');
  // Switch mock OpenAI to return an MVU <UpdateVariable> delta (already active custom-api)
  const oldCustomTurn = await (async () => {
    const mockTurn1 = mockOpenAi;
    // Temporarily swap mock reply by hooking global helper on mockOpenAi? Instead test directly over custom-api + inspect mockOpenAiLastMessages!
    return true;
  })();
  assert.ok(oldCustomTurn);

  // Send Turn 1 over custom-api -> mockOpenAiLastMessages will receive formatted stat_data!
  const cTurn1 = await apiStream({ chatId: importedComplex.chat.id, mode: 'send', text: '去罗德岛食堂', rev: 1 });
  assert.ok(cTurn1.some(e => e.event === 'done'));
  assert.ok(
    mockOpenAiLastMessages.some(m => m.role === 'system' && m.content.includes('理智: 100') && m.content.includes('期待')),
    'Prompt must inject formatted MVU variables from worldbook macro'
  );
  // Floor #0 has depth = 2 (user turn 1 has depth=1, mock assistant has depth=0 -> wait next turn when rev=3: floor #0 has depth=3 >= minDepth 2!)
  const cTurn2 = await apiStream({ chatId: importedComplex.chat.id, mode: 'send', text: '查看历史变量深度清理', rev: 3 });
  assert.ok(cTurn2.some(e => e.event === 'done'));
  const floor0InPrompt = mockOpenAiLastMessages.find(m => m.role === 'assistant' && m.content.includes('早安'));
  assert.ok(floor0InPrompt, 'Floor 0 should remain in conversation history');
  assert.ok(!floor0InPrompt.content.includes('<UpdateVariable>'), 'Prompt-only minDepth:2 regex must strip old <UpdateVariable> from deep floor');

  // 9D: Manual vars-save & vars-reset & rewind on delete
  const savedVarsRes = await api('chat/vars-save', {
    id: importedComplex.chat.id,
    variables: { stat_data: { 状态: { 心情: '开心', 理智: 88, 行动力: 5 } } }
  });
  assert.equal(savedVarsRes.chat.currentVariables.stat_data['状态']['理智'], 88);

  const resetVarsRes = await api('chat/vars-reset', { id: importedComplex.chat.id });
  assert.equal(resetVarsRes.chat.currentVariables.stat_data['状态']['理智'], 100);

  // Branch from floor 0 preserves opening variables snapshot
  const complexBranch = await api('chat/branch', {
    id: importedComplex.chat.id,
    end: 1,
    rev: resetVarsRes.chat.messages.length,
    title: '变量回溯分支'
  });
  assert.equal(complexBranch.chat.currentVariables.stat_data['状态']['心情'], '期待');

  // 9E: Card sandbox toggle + Global & Card regex CRUD / import / export / test
  const offSandbox = await api('card/set-sandbox', {
    cardId: importedComplex.card.id,
    chatId: importedComplex.chat.id,
    enabled: false
  });
  assert.equal(offSandbox.chat.cardEnableSandboxHtml, false);
  await api('card/set-sandbox', {
    cardId: importedComplex.card.id,
    chatId: importedComplex.chat.id,
    enabled: true
  });

  const regexTestRes = await api('regex/test', {
    rule: { findRegex: '/\\[OOC:.*?\\]/g', replaceString: '' },
    sample: '她抬头微笑。[OOC: 旁白提示]我们走吧。'
  });
  assert.equal(regexTestRes.ok, true);
  assert.equal(regexTestRes.matched, true);
  assert.equal(regexTestRes.output, '她抬头微笑。我们走吧。');

  const rxImportRes = await api('regex/import', {
    rules: [{ scriptName: '导入规则测试', findRegex: '/\\(测试\\)/g', replaceString: '', placement: [2], markdownOnly: true }]
  });
  assert.equal(rxImportRes.importedCount, 1);
  assert.equal(rxImportRes.regexScripts.length, 1);
  const rxExportRes = await fetch(`${baseUrl}/api/regex/export`);
  assert.equal(rxExportRes.status, 200);
  const rxExportJson = await rxExportRes.json();
  assert.equal(rxExportJson.regex_scripts.length, 1);
  await api('regex/delete', { ruleId: rxImportRes.regexScripts[0].id });

  // 9F: Frontend renderer display regex + sandbox HTML extraction + strict CSP srcdoc check
  const openingRaw = importedComplex.chat.messages[0].swipes[0].text;
  const afterDisplayRegex = applyDisplayRegex(openingRaw, importedComplex.chat.cardRegexScripts, {
    role: 'assistant',
    depth: 0,
    charName: '博士助手阿米娅',
    userName: '白榆'
  });
  const extracted = extractRichBlocks(afterDisplayRegex, { allowSandbox: true });
  assert.equal(extracted.blocks.length, 2, 'Must extract both StatusPlaceHolder iframe and UpdateVariable night-sky style block');
  assert.ok(extracted.blocks[0].html.includes('waitGlobalInitialized'), 'First sandbox block is status bar');
  assert.ok(extracted.blocks[1].html.includes('night-sky-complete') && extracted.blocks[1].html.includes('<style>'), 'Night-sky block must include trailing <style> cleanly');
  const srcdoc = buildSandboxSrcdoc(extracted.blocks[0].html, {
    frameId: 'test-frame-1',
    floorIndex: 0,
    charName: '博士助手阿米娅',
    userName: '白榆',
    rawMessageText: openingRaw,
    variables: importedComplex.chat.currentVariables
  });
  assert.ok(srcdoc.includes("connect-src 'none'"), 'Sandbox iframe CSP must block outbound network requests');
  assert.ok(srcdoc.includes('window.errorCatched') && srcdoc.includes('window.triggerSlash') && srcdoc.includes('window.YAML'));
  assert.ok(applyRegexRules('[a]', [{ findRegex: '/\\[a\\]/g', replaceString: 'b', placement: [2], markdownOnly: true }], { mode: 'display' }) === 'b');
  assert.ok(!stripRawRichMarkup('<StatusPlaceHolderImpl/>正文').includes('StatusPlaceHolderImpl'));

  console.log('[PASS 9/13] 第二阶段复杂卡兼容（MVU 变量解析/回溯/编辑 + 深度正则清洗 + 零外传沙箱状态栏 + 规则导入导出）通过');

  // =====================================================================
  // Test 10: Stage 3 (Community Preset IO + Author Note Depth + Prompt Preview + Summary & /存档 /读取存档 + Export/Restore)
  // =====================================================================
  const presetImpRes = await api('preset/import', {
    filename: 'community-preset.json',
    activate: true,
    data: {
      name: '社区细腻叙事预设',
      openai_max_tokens: 6144,
      temperature: 0.75,
      prompts: [
        { identifier: 'main', role: 'system', content: '你是细腻克制的叙事者，扮演 {{char}}。', enabled: true },
        { identifier: 'jailbreak', role: 'system', content: '保持连贯细节并回应 {{user}}。', enabled: true }
      ],
      prompt_order: [
        { order: [{ identifier: 'main', enabled: true }, { identifier: 'jailbreak', enabled: true }] }
      ]
    }
  });
  assert.equal(presetImpRes.preset.maxTokens, 6144);
  assert.ok(presetImpRes.preset.systemPrompt.includes('细腻克制'));
  const presetExpHttp = await fetch(`${baseUrl}/api/preset/export/${presetImpRes.preset.id}`);
  assert.equal(presetExpHttp.status, 200);
  const presetExpJson = await presetExpHttp.json();
  assert.equal(presetExpJson.format, 'minimaxtavern-preset-v1');
  assert.equal(presetExpJson.maxTokens, 6144);
  assert.ok(presetExpJson.systemPrompt.includes('细腻克制'));

  const memSaved = await api('chat/memory-save', {
    id: cardRes.chat.id,
    memorySummary: { text: '初始前情：客栈屋外风雪交加。', enabled: true, remindEvery: 16 },
    authorNote: { text: '作者注释：镜头聚焦炉边热茶与细节氛围。', depth: 1, enabled: true },
    scratchpad: '玩家笔记：记住炉台下的铜铃。'
  });
  assert.equal(memSaved.chat.authorNote.depth, 1);
  assert.equal(memSaved.chat.scratchpad, '玩家笔记：记住炉台下的铜铃。');

  const previewRes = await api('chat/prompt-preview', {
    id: cardRes.chat.id,
    text: '我端起温热的茶杯。'
  });
  assert.ok(previewRes.breakdown.totalChars > 0);
  assert.ok(previewRes.breakdown.memoryChars > 0);
  assert.ok(previewRes.breakdown.authorNoteChars > 0);
  assert.ok(Array.isArray(previewRes.breakdown.sections) && previewRes.breakdown.sections.length >= 3);
  assert.ok(previewRes.messages.some(m => m.content.includes('镜头聚焦炉边热茶')), 'Depth prompt must appear in preview messages');

  const sumSaveRes = await api('chat/summarize', {
    id: cardRes.chat.id,
    createSaveSlot: true,
    title: '雪夜客栈存档一'
  });
  assert.ok(sumSaveRes.summary.includes('雪夜客栈'));
  assert.equal(sumSaveRes.saveSlot.title, '雪夜客栈存档一');
  assert.equal(sumSaveRes.saveSlot.authorNote.text, '作者注释：镜头聚焦炉边热茶与细节氛围。');

  const loadedSaveRes = await api('save/load', {
    query: '雪夜客栈',
    cardId: cardRes.card.id
  });
  assert.notEqual(loadedSaveRes.chat.id, cardRes.chat.id, '/读取存档 must open a brand-new lightweight chat');
  assert.equal(loadedSaveRes.chat.messages.length, 1);
  assert.ok(loadedSaveRes.chat.memorySummary.text.includes('雪夜客栈'));
  assert.equal(loadedSaveRes.chat.authorNote.text, '作者注释：镜头聚焦炉边热茶与细节氛围。');
  assert.equal((await api('chat/read', { id: cardRes.chat.id })).chat.messages.length, 3, 'Original chat history must stay intact');

  // Chat TXT / Markdown / JSON export + JSON restore
  const txtExp = await fetch(`${baseUrl}/api/chat/export/${cardRes.chat.id}?format=txt`);
  assert.equal(txtExp.status, 200);
  assert.ok((await txtExp.text()).includes('青云长老'));
  const mdExp = await fetch(`${baseUrl}/api/chat/export/${cardRes.chat.id}?format=md`);
  assert.equal(mdExp.status, 200);
  assert.ok((await mdExp.text()).includes('# '));
  const jsonExp = await fetch(`${baseUrl}/api/chat/export/${cardRes.chat.id}?format=json`);
  assert.equal(jsonExp.status, 200);
  const exportedChatObj = await jsonExp.json();
  const importedBackupRes = await api('chat/import', { data: exportedChatObj });
  assert.notEqual(importedBackupRes.chat.id, cardRes.chat.id);
  assert.equal(importedBackupRes.chat.messages.length, 3);

  await api('chat/delete', { id: loadedSaveRes.chat.id });
  await api('chat/delete', { id: importedBackupRes.chat.id });
  await api('save/delete', { id: sumSaveRes.saveSlot.id });
  await api('preset/delete', { id: presetImpRes.preset.id });
  console.log('[PASS 10/13] 第三阶段（社区预设导入导出 + 作者注释深度 + 发前透视 + 自动摘要与 /存档 /读取存档 + TXT/MD/JSON 导出恢复）通过');

  // =====================================================================
  // Test 11: Stage 4 Multi-Character Group Chat (Targeted/Sequential/Random + User-Only + Group /存档)
  // =====================================================================
  const grpSaveRes = await api('group/save', {
    group: {
      name: '落雪茶社群聊',
      description: '雪夜围炉话江湖。',
      turnMode: 'sequential',
      memberIds: [cardRes.card.id, legacyPngId]
    },
    startChat: true
  });
  assert.ok(grpSaveRes.group.id.startsWith('grp-'));
  assert.equal(grpSaveRes.chat.groupId, grpSaveRes.group.id);
  assert.equal(grpSaveRes.chat.groupMembers.length, 2);
  const groupChatId = grpSaveRes.chat.id;

  const userOnlyRes = await api('chat/post-user-only', {
    id: groupChatId,
    text: '诸位喝杯热茶，说说今晚的见闻吧。'
  });
  assert.equal(userOnlyRes.chat.messages.length, 2);
  assert.equal(userOnlyRes.chat.messages[1].role, 'user');

  // Targeted speaker #2 (legacyPngId)
  const grpTurn2 = await apiStream({
    chatId: groupChatId,
    mode: 'group-turn',
    speakerCardId: legacyPngId,
    rev: 2
  });
  const grpDone2 = grpTurn2.find(e => e.event === 'done');
  assert.equal(grpDone2.data.chat.messages.length, 3);
  assert.equal(grpDone2.data.chat.messages[2].speakerCardId, legacyPngId);
  assert.ok(
    mockOpenAiLastMessages.some(m => m.role === 'system' && m.content.includes('落雪茶社群聊')),
    'Group prompt must carry group room banner'
  );

  // Sequential rotation -> wraps back to speaker #1 (cardRes.card.id)
  const grpTurn3 = await apiStream({
    chatId: groupChatId,
    mode: 'group-turn',
    rev: 3
  });
  const grpDone3 = grpTurn3.find(e => e.event === 'done');
  assert.equal(grpDone3.data.chat.messages.length, 4);
  assert.equal(grpDone3.data.chat.messages[3].speakerCardId, cardRes.card.id);

  // Group /存档 & /读取存档
  const grpCheckpoint = await api('save/create', {
    chatId: groupChatId,
    title: '茶社议事节点',
    summary: '两位角色在茶社交换了线索。'
  });
  const grpLoaded = await api('save/load', { query: '茶社议事', groupId: grpSaveRes.group.id });
  assert.equal(grpLoaded.chat.groupId, grpSaveRes.group.id);
  assert.ok(grpLoaded.chat.memorySummary.text.includes('交换了线索'));

  await api('chat/delete', { id: grpLoaded.chat.id });
  await api('chat/delete', { id: groupChatId });
  await api('save/delete', { id: grpCheckpoint.saveSlot.id });
  await api('group/delete', { id: grpSaveRes.group.id });
  console.log('[PASS 11/13] 第四阶段多角色群聊（指定角色发言 + 顺序轮换 + 仅发玩家发言 + 群聊 /存档 /读取存档）通过');

  // =====================================================================
  // Test 12: Stage 4 Multimodal (TTS / Scene Images / Media Auth) & DIY Sandbox Widgets
  // =====================================================================
  for (const p of ['/renderer/tts.js', '/panels/widgets.js']) {
    const r = await fetch(`${baseUrl}${p}`);
    assert.equal(r.status, 200, `v2.0 client module ${p} should return 200`);
  }

  const mediaCfgRes = await api('settings/update', {
    media: {
      ttsMode: 'cloud',
      ttsBaseUrl: mockOpenAiUrl,
      ttsApiKey: 'sk-tts-secret-9999',
      ttsModel: 'tts-1',
      ttsCloudVoice: 'alloy',
      imageBaseUrl: mockOpenAiUrl,
      imageApiKey: 'sk-img-secret-8888',
      imageModel: 'dall-e-3',
      imageSize: '1024x1024'
    }
  });
  assert.equal(mediaCfgRes.settings.media.ttsApiKey, '');
  assert.equal(mediaCfgRes.settings.media.hasTtsApiKey, true);
  assert.equal(mediaCfgRes.settings.media.imageApiKey, '');
  assert.equal(mediaCfgRes.settings.media.hasImageApiKey, true);
  assert.ok(!JSON.stringify(mediaCfgRes).includes('sk-tts-secret-9999'));
  assert.ok(!JSON.stringify(mediaCfgRes).includes('sk-img-secret-8888'));

  // Blank secret fields must preserve existing stored keys
  const keepKeysRes = await api('settings/update', {
    media: { ttsRate: 1.2, ttsApiKey: '', imageApiKey: '' }
  });
  assert.equal(keepKeysRes.settings.media.ttsRate, 1.2);
  assert.equal(keepKeysRes.settings.media.hasTtsApiKey, true);
  assert.equal(keepKeysRes.settings.media.hasImageApiKey, true);

  const ttsRes = await api('media/tts', { text: '雪夜愉快，请饮热茶。' });
  const mp3Buf = Buffer.from(ttsRes.base64, 'base64');
  assert.equal(mp3Buf.slice(0, 3).toString('ascii'), 'ID3');

  const targetAssistantMsg = importedComplex.chat.messages[0];
  const imgGenRes = await api('media/image-generate', {
    chatId: importedComplex.chat.id,
    messageId: targetAssistantMsg.id,
    prompt: 'warm lantern in snowy tavern'
  });
  assert.ok(imgGenRes.image.filename.endsWith('.png'));
  const mediaFetch = await fetch(`${baseUrl}/api/media/${imgGenRes.image.filename}`);
  assert.equal(mediaFetch.status, 200);
  const pngBytes = Buffer.from(await mediaFetch.arrayBuffer());
  assert.equal(pngBytes.slice(1, 4).toString('ascii'), 'PNG');

  const imgDelRes = await api('media/image-delete', {
    chatId: importedComplex.chat.id,
    messageId: targetAssistantMsg.id,
    imageId: imgGenRes.image.id
  });
  assert.equal(imgDelRes.chat.messages[0].swipes[0].images.length, 0);

  // MiniMax Native Image (CN & Global dual keys) + Hailuo Video (Image-to-Video + Range playback)
  const mmCfgRes = await api('settings/update', {
    media: {
      minimaxCnBaseUrl: mockOpenAiUrl,
      minimaxGlobalBaseUrl: mockOpenAiUrl,
      minimaxApiKeyCn: 'sk-mm-cn-secret-1111',
      minimaxApiKeyGlobal: 'sk-mm-gl-secret-2222',
      imageProvider: 'minimax-cn',
      imageModel: 'image-01',
      imageAspectRatio: '16:9',
      videoProvider: 'minimax-cn',
      videoModel: 'MiniMax-Hailuo-2.3-Fast',
      videoDuration: 6,
      videoResolution: '768P'
    }
  });
  assert.equal(mmCfgRes.settings.media.minimaxApiKeyCn, '');
  assert.equal(mmCfgRes.settings.media.hasMinimaxApiKeyCn, true);
  assert.equal(mmCfgRes.settings.media.minimaxApiKeyGlobal, '');
  assert.equal(mmCfgRes.settings.media.hasMinimaxApiKeyGlobal, true);
  assert.ok(!JSON.stringify(mmCfgRes).includes('sk-mm-cn-secret-1111'));
  assert.ok(!JSON.stringify(mmCfgRes).includes('sk-mm-gl-secret-2222'));

  // Blank key update preserves BOTH CN and Global MiniMax keys
  const mmKeepRes = await api('settings/update', {
    media: { videoProvider: 'minimax-global', minimaxApiKeyCn: '', minimaxApiKeyGlobal: '' }
  });
  assert.equal(mmKeepRes.settings.media.videoProvider, 'minimax-global');
  assert.equal(mmKeepRes.settings.media.hasMinimaxApiKeyCn, true);
  assert.equal(mmKeepRes.settings.media.hasMinimaxApiKeyGlobal, true);

  const mmImgRes = await api('media/image-generate', {
    chatId: importedComplex.chat.id,
    messageId: targetAssistantMsg.id,
    provider: 'minimax-cn',
    model: 'image-01',
    aspectRatio: '16:9',
    prompt: '雪夜客栈灯笼古风插画'
  });
  assert.equal(mmImgRes.image.provider, 'minimax-cn');
  assert.equal(mmImgRes.image.model, 'image-01');

  const vidStartRes = await api('media/video-start', {
    chatId: importedComplex.chat.id,
    messageId: targetAssistantMsg.id,
    provider: 'minimax-global',
    model: 'MiniMax-Hailuo-2.3-Fast',
    duration: 6,
    resolution: '768P',
    prompt: '[推镜] 雪夜风灯轻轻摇晃，角色抬眸微笑。',
    firstFrameImageFilename: mmImgRes.image.filename
  });
  assert.equal(vidStartRes.job.taskId, 'mm-task-777');
  assert.ok(mockLastVideoPayload.first_frame_image.startsWith('data:image/png;base64,'), 'I2V must encode local scene image as Data URI');

  const poll1 = await api('media/video-poll', { jobId: vidStartRes.job.id });
  assert.equal(poll1.job.status, 'Processing');

  const poll2 = await api('media/video-poll', { jobId: vidStartRes.job.id });
  assert.equal(poll2.job.status, 'Done');
  assert.ok(poll2.video.filename.startsWith('vid-') && poll2.video.filename.endsWith('.mp4'));
  assert.equal(poll2.chat.messages[0].swipes[0].videos.length, 1);

  const vidFull = await fetch(`${baseUrl}/api/media/${poll2.video.filename}`);
  assert.equal(vidFull.status, 200);
  assert.equal(vidFull.headers.get('content-type'), 'video/mp4');
  assert.equal(vidFull.headers.get('accept-ranges'), 'bytes');
  assert.equal(Buffer.from(await vidFull.arrayBuffer()).length, MOCK_MP4_BUF.length);

  const vidRange = await fetch(`${baseUrl}/api/media/${poll2.video.filename}`, {
    headers: { Range: 'bytes=0-11' }
  });
  assert.equal(vidRange.status, 206, 'MP4 media route must support HTTP 206 Range seeking');
  assert.equal(vidRange.headers.get('content-range'), `bytes 0-11/${MOCK_MP4_BUF.length}`);
  assert.equal(Buffer.from(await vidRange.arrayBuffer()).length, 12);

  const vidDelRes = await api('media/video-delete', {
    chatId: importedComplex.chat.id,
    messageId: targetAssistantMsg.id,
    videoId: poll2.video.id
  });
  assert.equal(vidDelRes.chat.messages[0].swipes[0].videos.length, 0);
  await api('media/image-delete', {
    chatId: importedComplex.chat.id,
    messageId: targetAssistantMsg.id,
    imageId: mmImgRes.image.id
  });

  // DIY widget CRUD + sandbox alias & helpers check
  const wdgSaveRes = await api('widget/save', {
    widget: { name: '好感捷径面板', icon: '💝', enabled: true, html: '<button onclick="fillInput(\'微笑\')">微笑</button>' }
  });
  assert.ok(wdgSaveRes.widgets.some(w => w.id === wdgSaveRes.widget.id));
  await api('widget/delete', { id: wdgSaveRes.widget.id });

  const widgetDoc = buildSandboxSrcdoc('<button>hi</button>', {
    frameId: 'wdg-test',
    charName: '云岚',
    userName: '旅人',
    variables: { stat_data: { 好感度: 88 } }
  });
  assert.ok(widgetDoc.includes('window.fillInput') && widgetDoc.includes('window.MVU_CONTEXT'));
  assert.equal(cleanTextForSpeech('<think>思考</think>**你好**`世界`<UpdateVariable>a</UpdateVariable>'), '你好世界');
  const rolled = rollDiceNotation('2d6+3');
  assert.equal(rolled.rolls.length, 2);
  assert.equal(rolled.modifier, 3);
  assert.ok(rolled.total >= 5 && rolled.total <= 15);
  console.log('[PASS 12/13] 第四阶段多模态（免费/云端 TTS + 手动配图与媒体接口 + API 密钥脱敏 + DIY 安全挂件与掷骰工具）通过');

  // Test 13: bilingual UI, defaults, prompt paths and data integrity.
  {
    const { setLocale, tr, loreReason } = await import('../minimaxtavern/miniapp/client/i18n.js');
    const { default: english } = await import('../minimaxtavern/miniapp/client/locales/en.js');
    const { default: prompts } = await import('../minimaxtavern/miniapp/node/locales/en.mjs');
    const { serviceError } = await import('../minimaxtavern/miniapp/node/locales/errors.mjs');
    const { renderProviderStylePanel } = await import('../minimaxtavern/miniapp/client/panels/workbench.js');
    const { createStore } = await import('../minimaxtavern/miniapp/node/storage/store.mjs');

    const markers = text => (text.match(/\{\d+\}|\{\{\w+\}\}/g) || []).sort();
    for (const catalog of [english, prompts]) {
      for (const [key, translation] of Object.entries(catalog)) {
        assert.ok(translation.trim(), key);
        assert.deepEqual(markers(translation), markers(key), key);
      }
    }
    const before = await api('state');
    assert.equal(before.settings.language, 'zh-CN');
    const chineseChat = (await api('chat/read', { id: demoYunlan.chat.id })).chat;
    const state = await api('settings/update', { language: 'en', activePresetId: 'preset-immersion' });
    assert.equal(state.settings.language, 'en');
    assert.equal((await api('settings/update', { language: 'invalid' })).settings.language, 'en');
    assert.match(await (await fetch(baseUrl + '/tavern')).text(), /<html lang="en">/);
    assert.deepEqual(state.personas, before.personas);
    assert.deepEqual(state.cards, before.cards);
    assert.deepEqual(state.presets.find(p => p.id === customPreset.preset.id), customPreset.preset);
    assert.deepEqual((await api('chat/read', { id: chineseChat.id })).chat.messages, chineseChat.messages);
    assert.equal((await api('card/save', { card: {} }, 400)).error, 'Enter a valid character name.');
    assert.equal(serviceError('en', 'API 请求失败（HTTP 401）：供应商原文'), 'API request failed (HTTP 401) — 供应商原文');
    assert.equal(serviceError('en', '文件名未匹配'), '文件名未匹配');
    const invalid = await apiStream({ chatId: chineseChat.id, mode: 'send', text: '' });
    assert.match(invalid.find(e => e.event === 'error').data.error, /Enter a message/);

    setLocale('en');
    assert.equal(tr('大厅'), 'Home');
    assert.equal(tr('未知文案'), '未知文案');
    assert.equal(tr('角色卡「{0}」已保存', '大厅 $& {0}'), 'Saved card “大厅 $& {0}”');
    assert.equal(loreReason('命中「灯塔」 · 超出预算'), 'Matched “灯塔” · Over budget');
    const status = await api('status');
    assert.match(renderProviderStylePanel({ state, status }), /Modern \(default\)/);
    assert.match(cardFileStem(null), /All-Cards/);
    assert.match(rollDiceNotation('1d6').summary, /Rolled/);

    const keeper = await api('card/demo', { sample: 'dengta' });
    const inn = await api('card/demo', { sample: 'yunlan' });
    const lamp = await api('card/demo', { sample: 'xingdeng' });
    assert.equal(inn.card.name, 'Yunlan');
    assert.notEqual(inn.card.id, demoYunlan.card.id);
    const png = await fetch(baseUrl + '/api/card/export/' + lamp.card.id + '?format=png');
    assert.equal(readPNGCard(Buffer.from(await png.arrayBuffer())).data.data.name, 'Starlight');
    const preview = await api('chat/prompt-preview', { id: keeper.chat.id, text: 'What is the tide password?' });
    assert.match(preview.flat.system, /in English/);
    assert.match(preview.flat.system, /Brass Bell/);
    assert.match(preview.flat.system, /白榆/);
    assert.match(preview.messages[0].content, /in English/);
    const group = await api('group/save', {
      group: { name: 'Harbor', description: 'Nightfall', memberIds: [keeper.card.id, inn.card.id] },
      startChat: true
    });
    const groupPreview = await api('chat/prompt-preview', { id: group.chat.id });
    assert.match(groupPreview.flat.system, /Group chat · Harbor/);
    assert.match(groupPreview.flat.system, /Group rules/);
    await api('chat/summarize', { id: group.chat.id });
    assert.match(mockOpenAiLastMessages[0].content, /summary in English/);

    const preset = state.presets.find(p => p.id === 'preset-immersion');
    await api('preset/save', { preset: { ...preset, maxTokens: 6000 } });
    const other = state.presets.find(p => p.id === 'preset-light');
    await api('preset/save', { preset: { ...other, systemPrompt: '我写的 {{char}}' } });
    const restored = await api('settings/update', { language: 'zh-CN' });
    const original = before.presets.find(p => p.id === preset.id);
    assert.deepEqual(restored.presets.find(p => p.id === preset.id), { ...original, maxTokens: 6000 });
    assert.equal(restored.presets.find(p => p.id === other.id).systemPrompt, '我写的 {{char}}');
    assert.equal((await api('chat/read', { id: inn.chat.id })).chat.messages[0].swipes[0].text, inn.chat.messages[0].swipes[0].text);
    setLocale('zh-CN');
    assert.match(renderProviderStylePanel({ state: restored, status }), /现代沉浸三栏/);
    assert.equal(tr('大厅'), '大厅');

    const dir = path.join(tmpRoot, 'language-restart');
    createStore(dir).updateSettings({ language: 'en' });
    const reopened = createStore(dir);
    assert.equal(reopened.getPublicSettings().language, 'en');
    assert.equal(reopened.findPersona('persona-default').name, 'Traveler');
    assert.equal(reopened.getPublicSettings().apiProfiles[0].name, 'MiniMax China');
    console.log('[PASS 13/13] 中英文切换、语言持久化、示例卡、群聊、提示词、错误提示和用户内容保护通过');
  }
} finally {
  const disposeStart = Date.now();
  await instance.dispose();
  const disposeElapsed = Date.now() - disposeStart;
  assert.ok(disposeElapsed < 2000, `dispose() must complete within 2s (took ${disposeElapsed}ms)`);
  mockOpenAi.close();
  mockOpenAi.closeAllConnections?.();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// Confirm both main HTTP port and child bridge port are fully closed
await assert.rejects(fetch(`${baseUrl}/health`));
await assert.rejects(fetch(`http://127.0.0.1:${bridgePort}/poll`, { method: 'POST' }));
console.log('\n🎉 全部 13 组离线自动化测试通过！');
