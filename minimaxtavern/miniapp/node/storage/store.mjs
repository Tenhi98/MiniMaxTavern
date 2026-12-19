/**
 * storage/store.mjs
 * 模块化分文件存档引擎 + 旧版 M1 `stories.json` 自动备份与无损迁移。
 *
 * 目录结构（位于 <dataDir>/data/_minimaxtavern/）：
 * - backups/              旧 stories.json 自动只读快照备份
 * - avatars/<id>.png      角色头像 / 原卡 PNG（同时兼容旧根目录下 <id>.png）
 * - cards.json            角色卡库
 * - worldbooks.json       独立全局 / 可绑定世界书
 * - presets.json          提示词预设与生成参数
 * - personas.json         玩家人设库
 * - settings.json         布局样式（A/B/C）、氛围背景、双通道模型配置
 * - chats/index.json      对话索引列表
 * - chats/<chatId>.json   单局对话详情（含 Swipe、分支与世界书偏好）
 */
import { forLanguage } from '../locales/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildCardModel, parseImportedCardBuffer } from '../core/card.mjs';
import { readPNGCard } from '../core/png.mjs';
import { extractOpenings } from '../core/openings.mjs';
import { normalizeWorldBook, DEFAULT_WORLD_BUDGET } from '../core/worldbook.mjs';
import { DEFAULT_PROMPT_ORDER, splitThinking } from '../core/prompt.mjs';
import { isValidModelId } from '../core/host-models.mjs';
import { normalizeRegexList, normalizeRegexScript } from '../core/regex.mjs';
import { extractCardInitVars } from '../core/variables.mjs';

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function createDefaultPresets() {
  return [
    {
      id: 'preset-immersion',
      name: '沉浸文学预设（推荐）',
      description: '兼顾文笔细节与长卡稳定性，默认 4096 输出上限。',
      systemPrompt: '你正在进行高质量中文文字角色扮演。严格依据角色设定、场景氛围与已激活的世界书资料延续剧情，用自然生动的动作描写与对话推进故事，绝不替 {{user}} 做决定或代说台词。',
      postHistoryInstructions: '请紧接上文以 {{char}} 的视角自然续写，保持人设一致，避免机械复读。单次回复篇幅建议控制在 300 至 600 字之间，剧情推进紧凑，给 {{user}} 留出互动空间。',
      promptOrder: [...DEFAULT_PROMPT_ORDER],
      maxContextChars: 48000,
      maxTokens: 4096,
      temperature: 0.85,
      topP: 0.95,
      frequencyPenalty: 0,
      presencePenalty: 0,
      shortModeScale: 0.45,
      builtin: true
    },
    {
      id: 'preset-long-card',
      name: '长卡剧情增强（大输出防截断）',
      description: '专为多世界书长卡（如修仙/宏大世界观）优化，8192 输出上限与更大上下文窗口。',
      systemPrompt: '你正在演绎一部长篇交互小说。请充分吸收角色设定、世界书规则与近期事件，细腻刻画人物神态、环境光影与剧情推进。严禁替 {{user}} 做选择或总结说教，直接给出沉浸式正文。',
      postHistoryInstructions: '保持长线设定连贯，优先响应 {{user}} 刚才的具体行动与关键词触发的世界书设定。',
      promptOrder: [...DEFAULT_PROMPT_ORDER],
      maxContextChars: 72000,
      maxTokens: 8192,
      temperature: 0.8,
      topP: 0.95,
      frequencyPenalty: 0,
      presencePenalty: 0,
      shortModeScale: 0.4,
      builtin: true
    },
    {
      id: 'preset-light',
      name: '轻快日常对话',
      description: '节奏明快、回复凝练，适合轻松闲聊与短互动。',
      systemPrompt: '你正在扮演 {{char}} 与 {{user}} 轻松对话。语言自然贴近日常，避免冗长抒情，保持鲜明性格与互动感，不替 {{user}} 发言。',
      postHistoryInstructions: '',
      promptOrder: [...DEFAULT_PROMPT_ORDER],
      maxContextChars: 24000,
      maxTokens: 2048,
      temperature: 0.9,
      topP: 0.95,
      frequencyPenalty: 0,
      presencePenalty: 0,
      shortModeScale: 0.5,
      builtin: true
    }
  ];
}

export function createDefaultSettings(defaultPersonaId = 'persona-default') {
  return {
    language: 'zh-CN',
    layout: 'modern-3pane',     // 'modern-3pane' (样式A) | 'starlight-2pane' (样式B) | 'classic-st' (样式C)
    backdrop: 'snow-inn',       // 'snow-inn' | 'xianxia' | 'amber-hearth' | 'minimal-dark'
    activeProvider: 'account-bridge', // 'account-bridge' | 'custom-api'
    bridgeModel: 'follow-session',    // 'follow-session' | '<provider>/<model>'
    activeApiProfileId: 'api-minimax-cn',
    apiProfiles: [
      {
        id: 'api-minimax-cn',
        name: 'MiniMax 开放平台（国内）',
        baseUrl: 'https://api.minimaxi.com/v1',
        apiKey: '',
        model: 'MiniMax-M4',
        stream: true
      },
      {
        id: 'api-deepseek',
        name: 'DeepSeek 官方 API',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: '',
        model: 'deepseek-chat',
        stream: true
      },
      {
        id: 'api-openai-custom',
        name: '自定义 OpenAI 兼容端点',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
        stream: true
      }
    ],
    activePresetId: 'preset-immersion',
    activePersonaId: defaultPersonaId,
    bridgeTimeoutSec: 120,
    showThinking: true,
    enableSandboxHtml: true,
    fontSize: 15,
    media: {
      ttsMode: 'browser',
      ttsVoiceName: '',
      ttsRate: 1.0,
      ttsPitch: 1.0,
      ttsBaseUrl: 'https://api.openai.com/v1',
      ttsApiKey: '',
      ttsModel: 'tts-1',
      ttsCloudVoice: 'alloy',
      minimaxCnBaseUrl: 'https://api.minimaxi.com/v1',
      minimaxGlobalBaseUrl: 'https://api.minimax.io/v1',
      minimaxApiKeyCn: '',
      minimaxApiKeyGlobal: '',
      imageProvider: 'minimax-cn',
      imageBaseUrl: 'https://api.openai.com/v1',
      imageApiKey: '',
      imageModel: 'image-01',
      imageAspectRatio: '16:9',
      imageSize: '1024x1024',
      videoProvider: 'minimax-cn',
      videoModel: 'MiniMax-Hailuo-2.3-Fast',
      videoDuration: 6,
      videoResolution: '768P'
    }
  };
}

export function createMessageRecord(role, text, meta = {}) {
  const now = meta.createdAt || Date.now();
  return {
    id: meta.id || randomUUID(),
    role,
    speakerCardId: meta.speakerCardId || '',
    speakerName: meta.speakerName || '',
    swipes: [
      {
        text: String(text || ''),
        think: meta.think || '',
        model: meta.model || '',
        provider: meta.provider || '',
        usage: meta.usage || null,
        lore: Array.isArray(meta.lore) ? meta.lore : [],
        variables: meta.variables ?? null,
        varChanges: Array.isArray(meta.varChanges) ? meta.varChanges : [],
        images: Array.isArray(meta.images) ? meta.images : [],
        videos: Array.isArray(meta.videos) ? meta.videos : [],
        short: Boolean(meta.short),
        createdAt: now
      }
    ],
    swipeId: 0,
    createdAt: now,
    updatedAt: now
  };
}

export function getActiveSwipe(msg) {
  if (!msg || !Array.isArray(msg.swipes) || !msg.swipes.length) {
    return { text: '', think: '', model: '', provider: '', usage: null, lore: [] };
  }
  const idx = Math.max(0, Math.min(msg.swipeId || 0, msg.swipes.length - 1));
  return msg.swipes[idx];
}

function maskKey(key) {
  if (!key || typeof key !== 'string') return '';
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function createStore(dataRoot) {
  const dir = path.join(dataRoot, '_minimaxtavern');
  const backupsDir = path.join(dir, 'backups');
  const avatarsDir = path.join(dir, 'avatars');
  const mediaDir = path.join(dir, 'media');
  const chatsDir = path.join(dir, 'chats');

  ensureDir(dir);
  ensureDir(backupsDir);
  ensureDir(avatarsDir);
  ensureDir(mediaDir);
  ensureDir(chatsDir);

  const files = {
    legacyStories: path.join(dir, 'stories.json'),
    migrationMark: path.join(dir, 'migrated-v2.json'),
    cards: path.join(dir, 'cards.json'),
    worldbooks: path.join(dir, 'worldbooks.json'),
    presets: path.join(dir, 'presets.json'),
    personas: path.join(dir, 'personas.json'),
    regex: path.join(dir, 'regex.json'),
    saves: path.join(dir, 'saves.json'),
    groups: path.join(dir, 'groups.json'),
    widgets: path.join(dir, 'widgets.json'),
    settings: path.join(dir, 'settings.json'),
    chatIndex: path.join(chatsDir, 'index.json')
  };

  let cards = [];
  let worldbooks = [];
  let presets = [];
  let personas = [];
  let regexScripts = [];
  let saves = [];
  let groups = [];
  let widgets = [];
  let settings = createDefaultSettings();
  let chatIndex = [];
  let migrationReport = null;

  function chatFilePath(chatId) {
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(chatId)) {
      throw new Error('存档标识无效');
    }
    return path.join(chatsDir, `${chatId}.json`);
  }

  function avatarFilePath(cardId) {
    if (!/^[a-f0-9a-zA-Z_-]{4,80}$/.test(cardId)) return null;
    const modern = path.join(avatarsDir, `${cardId}.png`);
    if (fs.existsSync(modern)) return modern;
    const legacy = path.join(dir, `${cardId}.png`);
    if (fs.existsSync(legacy)) return legacy;
    return null;
  }

  function buildChatSummary(chat) {
    const lastMsg = chat.messages?.[chat.messages.length - 1];
    const lastText = lastMsg ? getActiveSwipe(lastMsg).text : '';
    return {
      id: chat.id,
      cardId: chat.cardId,
      groupId: chat.groupId || null,
      title: chat.title || '',
      parentId: chat.parentId || null,
      personaId: chat.personaId || null,
      user: chat.user || '旅人',
      messageCount: chat.messages?.length || 0,
      excerpt: (lastText || '新故事').replace(/\s+/g, ' ').slice(0, 72),
      createdAt: chat.createdAt || chat.updatedAt || Date.now(),
      updatedAt: chat.updatedAt || Date.now()
    };
  }

  function saveCards() { writeJsonAtomic(files.cards, cards); }
  function saveWorldbooks() { writeJsonAtomic(files.worldbooks, worldbooks); }
  function savePresets() { writeJsonAtomic(files.presets, presets); }
  function savePersonas() { writeJsonAtomic(files.personas, personas); }
  function saveRegexScripts() { writeJsonAtomic(files.regex, regexScripts); }
  function saveSaves() { writeJsonAtomic(files.saves, saves); }
  function saveGroups() { writeJsonAtomic(files.groups, groups); }
  function saveWidgets() { writeJsonAtomic(files.widgets, widgets); }
  function saveSettings() { writeJsonAtomic(files.settings, settings); }
  function saveChatIndex() { writeJsonAtomic(files.chatIndex, chatIndex); }

  function saveChat(chat) {
    chat.updatedAt = chat.updatedAt || Date.now();
    writeJsonAtomic(chatFilePath(chat.id), chat);
    const summary = buildChatSummary(chat);
    const existingIdx = chatIndex.findIndex(x => x.id === chat.id);
    if (existingIdx >= 0) {
      chatIndex[existingIdx] = summary;
    } else {
      chatIndex.unshift(summary);
    }
    chatIndex.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    saveChatIndex();
    return summary;
  }

  function loadChat(chatId) {
    const filePath = chatFilePath(chatId);
    if (!fs.existsSync(filePath)) {
      throw new Error('存档不存在或已被移除');
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  function deleteChat(chatId) {
    const filePath = chatFilePath(chatId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    chatIndex = chatIndex.filter(x => x.id !== chatId);
    saveChatIndex();
  }

  const avatarCache = new Map();
  const MAX_AVATAR_CACHE = 16;

  function putAvatarCache(cardId, buf) {
    if (avatarCache.has(cardId)) avatarCache.delete(cardId);
    avatarCache.set(cardId, buf);
    if (avatarCache.size > MAX_AVATAR_CACHE) {
      const oldest = avatarCache.keys().next().value;
      avatarCache.delete(oldest);
    }
  }

  function saveAvatar(cardId, pngBuffer) {
    if (!/^[a-f0-9a-zA-Z_-]{4,80}$/.test(cardId)) {
      throw new Error('角色标识无效');
    }
    const target = path.join(avatarsDir, `${cardId}.png`);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, pngBuffer, { mode: 0o600 });
    fs.renameSync(tmp, target);
    putAvatarCache(cardId, pngBuffer);
  }

  function readAvatar(cardId) {
    if (avatarCache.has(cardId)) {
      const hit = avatarCache.get(cardId);
      avatarCache.delete(cardId);
      avatarCache.set(cardId, hit);
      return hit;
    }
    const p = avatarFilePath(cardId);
    if (!p) return null;
    try {
      const buf = fs.readFileSync(p);
      putAvatarCache(cardId, buf);
      return buf;
    } catch {
      return null;
    }
  }

  /**
   * Automatic lossless migration from legacy M1 `stories.json` (with read-only backup first!).
   */
  function migrateLegacyStoriesIfNeeded() {
    if (!fs.existsSync(files.legacyStories) || fs.existsSync(files.migrationMark)) {
      return;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(backupsDir, `stories-legacy-${stamp}.json`);
    fs.copyFileSync(files.legacyStories, backupPath);

    let legacy;
    try {
      legacy = JSON.parse(fs.readFileSync(files.legacyStories, 'utf8'));
    } catch (err) {
      migrationReport = { ok: false, backupPath, error: err.message };
      return;
    }

    const legacyUser = typeof legacy.user === 'string' && legacy.user.trim() ? legacy.user.trim() : '旅人';
    if (personas.length === 0) {
      personas.push({
        id: 'persona-default',
        name: legacyUser,
        description: '',
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
    } else {
      personas[0].name = legacyUser;
    }

    let migratedCards = 0;
    let migratedChats = 0;

    for (const oldCard of (Array.isArray(legacy.cards) ? legacy.cards : [])) {
      if (!oldCard?.id || cards.some(c => c.id === oldCard.id)) continue;

      let parsedFromPng = null;
      const legacyPng = path.join(dir, `${oldCard.id}.png`);
      if (oldCard.png && fs.existsSync(legacyPng)) {
        try {
          const buf = fs.readFileSync(legacyPng);
          // Copy PNG safely into avatars/ (keep original untouched!)
          saveAvatar(oldCard.id, buf);
          parsedFromPng = parseImportedCardBuffer(buf).card;
        } catch {
          // fallback to JSON fields from stories.json
        }
      }

      if (parsedFromPng) {
        parsedFromPng.id = oldCard.id;
        parsedFromPng.hasAvatar = true;
        cards.push(parsedFromPng);
      } else {
        try {
          const normalized = buildCardModel({
            name: oldCard.name,
            description: oldCard.description || '',
            personality: oldCard.personality || '',
            scenario: oldCard.scenario || '',
            first_mes: oldCard.first || '',
            mes_example: oldCard.examples || '',
            character_book: oldCard.book || null
          }, { id: oldCard.id, hasAvatar: Boolean(oldCard.png) });
          cards.push(normalized);
        } catch {
          // skip corrupt legacy entry without aborting migration
        }
      }
      migratedCards++;
    }

    for (const oldChat of (Array.isArray(legacy.chats) ? legacy.chats : [])) {
      if (!oldChat?.id || !oldChat?.card) continue;
      if (chatIndex.some(x => x.id === oldChat.id)) continue;

      const baseTime = Number(oldChat.time) || Date.now();
      const convertedMessages = (Array.isArray(oldChat.messages) ? oldChat.messages : []).map((m, idx) => {
        const role = m.mine ? 'user' : 'assistant';
        const split = role === 'assistant' ? splitThinking(m.text || '') : { text: m.text || '', think: '' };
        return createMessageRecord(role, split.text || m.text || '', {
          think: split.think,
          model: m.model || '',
          provider: m.model ? 'account-bridge' : '',
          usage: m.usage || null,
          lore: Array.isArray(m.lore) ? m.lore : [],
          short: Boolean(m.short),
          createdAt: baseTime - (oldChat.messages.length - idx) * 1000
        });
      });

      const chatRecord = {
        id: oldChat.id,
        cardId: oldChat.card,
        title: oldChat.title || '',
        parentId: oldChat.parent || null,
        personaId: 'persona-default',
        user: oldChat.user || legacyUser,
        openingIndex: 0,
        world: oldChat.world
          ? {
              budget: Number.isInteger(oldChat.world.budget) ? oldChat.world.budget : DEFAULT_WORLD_BUDGET,
              modes: oldChat.world.modes || {},
              extraBookIds: [],
              disabledBookIds: []
            }
          : { budget: DEFAULT_WORLD_BUDGET, modes: {}, extraBookIds: [], disabledBookIds: [] },
        messages: convertedMessages,
        createdAt: baseTime,
        updatedAt: baseTime
      };
      saveChat(chatRecord);
      migratedChats++;
    }

    saveCards();
    savePersonas();
    migrationReport = {
      ok: true,
      migratedAt: new Date().toISOString(),
      backupPath,
      migratedCards,
      migratedChats
    };
    writeJsonAtomic(files.migrationMark, migrationReport);
  }

  // Initial load / bootstrap
  cards = readJsonSafe(files.cards, []);
  worldbooks = readJsonSafe(files.worldbooks, []);
  presets = readJsonSafe(files.presets, []);
  personas = readJsonSafe(files.personas, []);
  regexScripts = normalizeRegexList(readJsonSafe(files.regex, []));
  saves = readJsonSafe(files.saves, []);
  groups = readJsonSafe(files.groups, []);
  widgets = readJsonSafe(files.widgets, []);
  chatIndex = readJsonSafe(files.chatIndex, []);

  if (!presets.length) {
    presets = createDefaultPresets();
    savePresets();
  }
  if (!personas.length) {
    personas = [{
      id: 'persona-default',
      name: '旅人',
      description: '',
      createdAt: Date.now(),
      updatedAt: Date.now()
    }];
    savePersonas();
  }

  const defaultSettings = createDefaultSettings(personas[0].id);
  const loadedSettings = readJsonSafe(files.settings, null);
  const mergedMedia = { ...defaultSettings.media, ...(loadedSettings?.media || {}) };
  if (loadedSettings?.media && !loadedSettings.media.imageProvider) {
    if (loadedSettings.media.imageApiKey) {
      mergedMedia.imageProvider = 'openai';
    } else if (mergedMedia.imageModel === 'dall-e-3') {
      mergedMedia.imageModel = 'image-01';
    }
  }
  settings = loadedSettings
    ? {
        ...defaultSettings,
        ...loadedSettings,
        media: mergedMedia
      }
    : defaultSettings;
  if (settings.language !== 'en') settings.language = 'zh-CN';
  if (!loadedSettings) {
    saveSettings();
  }

  // Run lossless migration if legacy stories.json is present
  migrateLegacyStoriesIfNeeded();

  // Losslessly backfill extensions.regex_scripts, [initvar], depth_prompt, and raw opening greetings from stored PNGs
  (function backfillCardRichExtensions() {
    let dirty = false;
    for (const c of cards) {
      if (!c || (c.extensionsBackfilled && c.depthPrompt !== undefined)) continue;
      let rawCardData = {};
      if (c.hasAvatar) {
        const buf = readAvatar(c.id);
        if (buf) {
          try {
            const parsed = readPNGCard(buf);
            rawCardData = parsed?.data?.data && typeof parsed.data.data === 'object'
              ? parsed.data.data
              : (parsed?.data || {});
          } catch {
            rawCardData = {};
          }
        }
      }

      if (!c.extensionsBackfilled) {
        if (!Array.isArray(c.regexScripts)) {
          c.regexScripts = rawCardData?.extensions?.regex_scripts
            ? normalizeRegexList(rawCardData.extensions.regex_scripts)
            : [];
        } else if (!c.regexScripts.length && rawCardData?.extensions?.regex_scripts) {
          c.regexScripts = normalizeRegexList(rawCardData.extensions.regex_scripts);
        }

        if (c.initVars === undefined) {
          c.initVars = extractCardInitVars(rawCardData, c.embeddedBook);
        }

        if ((!Array.isArray(c.alternate_greetings) || !c.alternate_greetings.length) && Array.isArray(rawCardData?.alternate_greetings)) {
          c.alternate_greetings = rawCardData.alternate_greetings.filter(x => typeof x === 'string');
        }

        const firstMes = rawCardData?.first_mes || c.first_mes || '';
        const altGreetings = Array.isArray(rawCardData?.alternate_greetings) && rawCardData.alternate_greetings.length
          ? rawCardData.alternate_greetings
          : (c.alternate_greetings || []);
        c.openingsMeta = extractOpenings(firstMes, altGreetings);
        if (typeof c.enableSandboxHtml !== 'boolean') {
          c.enableSandboxHtml = true;
        }
        c.extensionsBackfilled = true;
      }

      if (c.depthPrompt === undefined) {
        const rawDp = rawCardData?.extensions?.depth_prompt;
        const dpText = typeof rawDp?.prompt === 'string' ? rawDp.prompt.trim().slice(0, 8000) : '';
        c.depthPrompt = dpText
          ? {
              prompt: dpText,
              depth: Number.isInteger(Number(rawDp?.depth)) ? Math.max(0, Math.min(20, Number(rawDp.depth))) : 4,
              role: ['system', 'user', 'assistant'].includes(rawDp?.role) ? rawDp.role : 'system'
            }
          : null;
      }
      dirty = true;
    }
    if (dirty) {
      saveCards();
    }
  })();

  // Ensure settings reference valid preset/persona
  if (!presets.some(p => p.id === settings.activePresetId)) {
    settings.activePresetId = presets[0].id;
    saveSettings();
  }
  if (!personas.some(p => p.id === settings.activePersonaId)) {
    settings.activePersonaId = personas[0].id;
    saveSettings();
  }

  // Translate only pristine fields of known built-ins. Stored text stays in its
  // original language even when a user changes only a numerical setting.
  const defaults = [...createDefaultPresets(), ...createDefaultSettings().apiProfiles, { id: 'persona-default', name: '旅人' }];
  const fields = ['name', 'description', 'systemPrompt', 'postHistoryInstructions'];

  function localize(item) {
    if (!item || settings.language !== 'en') return item;
    const original = defaults.find(d => d.id === item.id);
    if (!original) return item;
    const tr = forLanguage(settings.language);
    const view = { ...item };
    for (const key of fields) {
      if (original[key] && item[key] === original[key]) view[key] = tr(original[key]);
    }
    return view;
  }

  function preserveDefaults(raw, existing) {
    const view = localize(existing);
    if (view === existing) return raw;
    const next = { ...raw };
    for (const key of fields) {
      if (raw[key] === view[key] && view[key] !== existing[key]) next[key] = existing[key];
    }
    return next;
  }

  function getPublicSettings() {
    const m = settings.media || createDefaultSettings().media;
    return {
      ...settings,
      media: {
        ...m,
        ttsApiKey: '',
        hasTtsApiKey: Boolean(m.ttsApiKey),
        ttsApiKeyPreview: maskKey(m.ttsApiKey),
        minimaxApiKeyCn: '',
        hasMinimaxApiKeyCn: Boolean(m.minimaxApiKeyCn),
        minimaxApiKeyCnPreview: maskKey(m.minimaxApiKeyCn),
        minimaxApiKeyGlobal: '',
        hasMinimaxApiKeyGlobal: Boolean(m.minimaxApiKeyGlobal),
        minimaxApiKeyGlobalPreview: maskKey(m.minimaxApiKeyGlobal),
        imageApiKey: '',
        hasImageApiKey: Boolean(m.imageApiKey),
        imageApiKeyPreview: maskKey(m.imageApiKey)
      },
      apiProfiles: (settings.apiProfiles || []).map(p => ({
        id: p.id,
        name: localize(p).name,
        baseUrl: p.baseUrl,
        model: p.model,
        stream: p.stream !== false,
        hasApiKey: Boolean(p.apiKey),
        apiKeyPreview: maskKey(p.apiKey)
      }))
    };
  }

  return {
    dir,
    migrationReport,
    // Collections
    getCards: () => cards,
    findCard: id => {
      const c = cards.find(x => x.id === id);
      if (!c) throw new Error('角色卡不存在');
      return c;
    },
    upsertCard(card, avatarBuffer = null) {
      if (avatarBuffer) {
        saveAvatar(card.id, avatarBuffer);
        card.hasAvatar = true;
      }
      const idx = cards.findIndex(x => x.id === card.id);
      if (idx >= 0) {
        cards[idx] = card;
      } else {
        cards.unshift(card);
      }
      saveCards();
      return card;
    },
    deleteCard(cardId) {
      const idx = cards.findIndex(x => x.id === cardId);
      if (idx < 0) throw new Error('角色卡不存在');
      cards.splice(idx, 1);
      avatarCache.delete(cardId);
      saveCards();
    },

    getWorldbooks: () => worldbooks,
    findWorldbook: id => {
      const wb = worldbooks.find(x => x.id === id);
      if (!wb) throw new Error('世界书不存在');
      return wb;
    },
    upsertWorldbook(raw) {
      const existing = raw.id ? worldbooks.find(w => w.id === raw.id) : null;
      const normalized = normalizeWorldBook(raw, raw.name || '新建世界书');
      const now = Date.now();
      const book = {
        id: existing?.id || `wb-${randomUUID().slice(0, 12)}`,
        name: normalized.name,
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 400) : (existing?.description || ''),
        global: Boolean(raw.global),
        entries: normalized.entries,
        createdAt: existing?.createdAt || now,
        updatedAt: now
      };
      if (existing) {
        const idx = worldbooks.findIndex(w => w.id === book.id);
        worldbooks[idx] = book;
      } else {
        worldbooks.unshift(book);
      }
      saveWorldbooks();
      return book;
    },
    deleteWorldbook(id) {
      const idx = worldbooks.findIndex(w => w.id === id);
      if (idx < 0) throw new Error('世界书不存在');
      worldbooks.splice(idx, 1);
      for (const c of cards) {
        if (Array.isArray(c.linkedWorldbookIds)) {
          c.linkedWorldbookIds = c.linkedWorldbookIds.filter(x => x !== id);
        }
      }
      saveWorldbooks();
      saveCards();
    },

    getPresets: () => presets.map(localize),
    findPreset: id => localize(presets.find(p => p.id === id) || presets[0]),
    upsertPreset(raw) {
      const existing = raw.id ? presets.find(p => p.id === raw.id) : null;
      raw = preserveDefaults(raw, existing);
      const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
      if (!name) throw new Error('请输入预设名称');
      const order = Array.isArray(raw.promptOrder) && raw.promptOrder.length
        ? raw.promptOrder.filter(x => DEFAULT_PROMPT_ORDER.includes(x))
        : (existing?.promptOrder || [...DEFAULT_PROMPT_ORDER]);
      const preset = {
        id: existing?.id || `preset-${randomUUID().slice(0, 10)}`,
        name,
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 240) : (existing?.description || ''),
        systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt.slice(0, 24000) : '',
        postHistoryInstructions: typeof raw.postHistoryInstructions === 'string' ? raw.postHistoryInstructions.slice(0, 8000) : '',
        promptOrder: order.length ? order : [...DEFAULT_PROMPT_ORDER],
        maxContextChars: Math.max(8000, Math.min(120000, Number(raw.maxContextChars) || 48000)),
        maxTokens: Math.max(256, Math.min(32768, Number(raw.maxTokens) || 4096)),
        temperature: Math.max(0, Math.min(2, Number.isFinite(Number(raw.temperature)) ? Number(raw.temperature) : 0.85)),
        topP: Math.max(0.05, Math.min(1, Number.isFinite(Number(raw.topP)) ? Number(raw.topP) : 0.95)),
        frequencyPenalty: Math.max(-2, Math.min(2, Number(raw.frequencyPenalty) || 0)),
        presencePenalty: Math.max(-2, Math.min(2, Number(raw.presencePenalty) || 0)),
        shortModeScale: Math.max(0.2, Math.min(0.9, Number(raw.shortModeScale) || 0.45)),
        builtin: Boolean(existing?.builtin)
      };
      if (existing) {
        presets[presets.findIndex(p => p.id === preset.id)] = preset;
      } else {
        presets.push(preset);
      }
      savePresets();
      return localize(preset);
    },
    deletePreset(id) {
      if (presets.length <= 1) throw new Error('至少需要保留一个提示词预设');
      const idx = presets.findIndex(p => p.id === id);
      if (idx < 0) throw new Error('预设不存在');
      presets.splice(idx, 1);
      if (settings.activePresetId === id) {
        settings.activePresetId = presets[0].id;
        saveSettings();
      }
      savePresets();
    },

    getPersonas: () => personas.map(localize),
    findPersona: id => localize(personas.find(p => p.id === id) || personas[0]),
    upsertPersona(raw) {
      const existing = raw.id ? personas.find(p => p.id === raw.id) : null;
      raw = preserveDefaults(raw, existing);
      const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
      if (!name) throw new Error('请输入玩家人设称呼（1-40字）');
      const now = Date.now();
      const persona = {
        id: existing?.id || `persona-${randomUUID().slice(0, 10)}`,
        name,
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 4000) : '',
        createdAt: existing?.createdAt || now,
        updatedAt: now
      };
      if (existing) {
        personas[personas.findIndex(p => p.id === persona.id)] = persona;
      } else {
        personas.push(persona);
      }
      savePersonas();
      return localize(persona);
    },
    deletePersona(id) {
      if (personas.length <= 1) throw new Error('至少保留一个玩家人设');
      const idx = personas.findIndex(p => p.id === id);
      if (idx < 0) throw new Error('人设不存在');
      personas.splice(idx, 1);
      if (settings.activePersonaId === id) {
        settings.activePersonaId = personas[0].id;
        saveSettings();
      }
      savePersonas();
    },

    getSettingsRaw: () => settings,
    getPublicSettings,
    updateSettings(patch) {
      if (!patch || typeof patch !== 'object') return getPublicSettings();
      if (patch.language === 'en' || patch.language === 'zh-CN') {
        settings.language = patch.language;
      }
      if (['modern-3pane', 'starlight-2pane', 'classic-st'].includes(patch.layout)) {
        settings.layout = patch.layout;
      }
      if (['snow-inn', 'xianxia', 'amber-hearth', 'minimal-dark'].includes(patch.backdrop)) {
        settings.backdrop = patch.backdrop;
      }
      if (['account-bridge', 'custom-api'].includes(patch.activeProvider)) {
        settings.activeProvider = patch.activeProvider;
      }
      if (typeof patch.bridgeModel === 'string') {
        const trimmed = patch.bridgeModel.trim();
        if (!trimmed || trimmed === 'follow-session') {
          settings.bridgeModel = 'follow-session';
        } else if (isValidModelId(trimmed)) {
          settings.bridgeModel = trimmed;
        } else {
          throw new Error('模型标识格式无效，需为 provider/model 格式（如 minimax/DeepSeek-Flash）');
        }
      }
      if (typeof patch.activePresetId === 'string' && presets.some(p => p.id === patch.activePresetId)) {
        settings.activePresetId = patch.activePresetId;
      }
      if (typeof patch.activePersonaId === 'string' && personas.some(p => p.id === patch.activePersonaId)) {
        settings.activePersonaId = patch.activePersonaId;
      }
      if (typeof patch.activeApiProfileId === 'string') {
        settings.activeApiProfileId = patch.activeApiProfileId;
      }
      if (Number.isFinite(Number(patch.bridgeTimeoutSec))) {
        settings.bridgeTimeoutSec = Math.max(30, Math.min(300, Math.round(Number(patch.bridgeTimeoutSec))));
      }
      if (typeof patch.showThinking === 'boolean') {
        settings.showThinking = patch.showThinking;
      }
      if (typeof patch.enableSandboxHtml === 'boolean') {
        settings.enableSandboxHtml = patch.enableSandboxHtml;
      }
      if (Number.isFinite(Number(patch.fontSize))) {
        settings.fontSize = Math.max(12, Math.min(22, Math.round(Number(patch.fontSize))));
      }
      if (patch.media && typeof patch.media === 'object') {
        const defaults = createDefaultSettings().media;
        const prev = settings.media || defaults;
        const m = patch.media;
        const nextTtsKey = typeof m.ttsApiKey === 'string' && m.ttsApiKey.trim() && !m.ttsApiKey.includes('••••')
          ? m.ttsApiKey.trim()
          : (m.clearTtsApiKey === true ? '' : prev.ttsApiKey);
        const nextMmCnKey = typeof m.minimaxApiKeyCn === 'string' && m.minimaxApiKeyCn.trim() && !m.minimaxApiKeyCn.includes('••••')
          ? m.minimaxApiKeyCn.trim()
          : (m.clearMinimaxApiKeyCn === true ? '' : (prev.minimaxApiKeyCn || ''));
        const nextMmGlobalKey = typeof m.minimaxApiKeyGlobal === 'string' && m.minimaxApiKeyGlobal.trim() && !m.minimaxApiKeyGlobal.includes('••••')
          ? m.minimaxApiKeyGlobal.trim()
          : (m.clearMinimaxApiKeyGlobal === true ? '' : (prev.minimaxApiKeyGlobal || ''));
        const nextImgKey = typeof m.imageApiKey === 'string' && m.imageApiKey.trim() && !m.imageApiKey.includes('••••')
          ? m.imageApiKey.trim()
          : (m.clearImageApiKey === true ? '' : prev.imageApiKey);

        let nextImgProvider = ['minimax-cn', 'minimax-global', 'openai'].includes(m.imageProvider)
          ? m.imageProvider
          : (prev.imageProvider || 'minimax-cn');
        if (!m.imageProvider && typeof m.imageBaseUrl === 'string' && m.imageBaseUrl.trim() && !/minimax/i.test(m.imageBaseUrl)) {
          nextImgProvider = 'openai';
        }

        const nextDuration = Number(m.videoDuration) === 10 ? 10 : (Number(m.videoDuration) === 6 ? 6 : (prev.videoDuration || 6));
        const nextResolution = ['768P', '1080P'].includes(m.videoResolution) ? m.videoResolution : (prev.videoResolution || '768P');

        settings.media = {
          ttsMode: ['browser', 'cloud'].includes(m.ttsMode) ? m.ttsMode : prev.ttsMode,
          ttsVoiceName: typeof m.ttsVoiceName === 'string' ? m.ttsVoiceName.slice(0, 160) : prev.ttsVoiceName,
          ttsRate: Number.isFinite(Number(m.ttsRate)) ? Math.max(0.5, Math.min(2, Number(m.ttsRate))) : prev.ttsRate,
          ttsPitch: Number.isFinite(Number(m.ttsPitch)) ? Math.max(0.5, Math.min(2, Number(m.ttsPitch))) : prev.ttsPitch,
          ttsBaseUrl: typeof m.ttsBaseUrl === 'string' ? m.ttsBaseUrl.trim().replace(/\/+$/, '').slice(0, 240) : prev.ttsBaseUrl,
          ttsApiKey: nextTtsKey,
          ttsModel: typeof m.ttsModel === 'string' ? m.ttsModel.trim().slice(0, 120) : prev.ttsModel,
          ttsCloudVoice: typeof m.ttsCloudVoice === 'string' ? m.ttsCloudVoice.trim().slice(0, 80) : prev.ttsCloudVoice,
          minimaxCnBaseUrl: typeof m.minimaxCnBaseUrl === 'string' && /^https?:\/\/.+/.test(m.minimaxCnBaseUrl.trim())
            ? m.minimaxCnBaseUrl.trim().replace(/\/+$/, '').slice(0, 240)
            : (prev.minimaxCnBaseUrl || defaults.minimaxCnBaseUrl),
          minimaxGlobalBaseUrl: typeof m.minimaxGlobalBaseUrl === 'string' && /^https?:\/\/.+/.test(m.minimaxGlobalBaseUrl.trim())
            ? m.minimaxGlobalBaseUrl.trim().replace(/\/+$/, '').slice(0, 240)
            : (prev.minimaxGlobalBaseUrl || defaults.minimaxGlobalBaseUrl),
          minimaxApiKeyCn: nextMmCnKey,
          minimaxApiKeyGlobal: nextMmGlobalKey,
          imageProvider: nextImgProvider,
          imageBaseUrl: typeof m.imageBaseUrl === 'string' ? m.imageBaseUrl.trim().replace(/\/+$/, '').slice(0, 240) : prev.imageBaseUrl,
          imageApiKey: nextImgKey,
          imageModel: typeof m.imageModel === 'string' && m.imageModel.trim() ? m.imageModel.trim().slice(0, 120) : prev.imageModel,
          imageAspectRatio: typeof m.imageAspectRatio === 'string' && /^\d{1,2}:\d{1,2}$/.test(m.imageAspectRatio.trim())
            ? m.imageAspectRatio.trim()
            : (prev.imageAspectRatio || '16:9'),
          imageSize: typeof m.imageSize === 'string' ? m.imageSize.trim().slice(0, 32) : prev.imageSize,
          videoProvider: ['minimax-cn', 'minimax-global'].includes(m.videoProvider)
            ? m.videoProvider
            : (prev.videoProvider || 'minimax-cn'),
          videoModel: typeof m.videoModel === 'string' && m.videoModel.trim() ? m.videoModel.trim().slice(0, 120) : (prev.videoModel || 'MiniMax-Hailuo-2.3-Fast'),
          videoDuration: nextDuration,
          videoResolution: nextResolution
        };
      }
      saveSettings();
      return getPublicSettings();
    },

    upsertApiProfile(raw) {
      const existing = raw.id ? settings.apiProfiles.find(p => p.id === raw.id) : null;
      raw = preserveDefaults(raw, existing);
      const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
      const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim().replace(/\/+$/, '') : '';
      const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : '';
      if (!name) throw new Error('请输入通道名称');
      if (!/^https?:\/\/.+/.test(baseUrl)) throw new Error('请输入有效的 http:// 或 https:// API 地址');
      if (!model) throw new Error('请输入模型名称');

      // Preserve existing secret key if client sends blank or masked placeholder
      let nextKey = existing?.apiKey || '';
      if (typeof raw.apiKey === 'string' && raw.apiKey.trim() && !raw.apiKey.includes('••••')) {
        nextKey = raw.apiKey.trim();
      } else if (raw.clearApiKey === true) {
        nextKey = '';
      }

      const profile = {
        id: existing?.id || `api-${randomUUID().slice(0, 8)}`,
        name,
        baseUrl,
        apiKey: nextKey,
        model,
        stream: raw.stream !== false
      };

      if (existing) {
        settings.apiProfiles[settings.apiProfiles.findIndex(p => p.id === profile.id)] = profile;
      } else {
        settings.apiProfiles.push(profile);
      }
      if (raw.activate) {
        settings.activeApiProfileId = profile.id;
      }
      saveSettings();
      return profile;
    },

    deleteApiProfile(id) {
      if (settings.apiProfiles.length <= 1) throw new Error('至少保留一个 API 配置');
      settings.apiProfiles = settings.apiProfiles.filter(p => p.id !== id);
      if (settings.activeApiProfileId === id) {
        settings.activeApiProfileId = settings.apiProfiles[0].id;
      }
      saveSettings();
      return getPublicSettings();
    },

    getActiveApiProfile() {
      return settings.apiProfiles.find(p => p.id === settings.activeApiProfileId) || settings.apiProfiles[0] || null;
    },

    getRegexScripts: () => regexScripts,
    upsertRegexScript(raw) {
      const existing = raw?.id ? regexScripts.find(r => r.id === raw.id) : null;
      const merged = existing && raw?.findRegex === undefined ? { ...existing, ...raw } : raw;
      const rule = normalizeRegexScript(merged, regexScripts.length);
      if (existing) {
        regexScripts[regexScripts.findIndex(r => r.id === rule.id)] = rule;
      } else {
        regexScripts.push(rule);
      }
      saveRegexScripts();
      return rule;
    },
    importRegexScripts(rawInput) {
      const incoming = normalizeRegexList(rawInput);
      const seenKeys = new Set(regexScripts.map(r => `${r.scriptName}\0${r.findRegex}`));
      let added = 0;
      for (const item of incoming) {
        if (regexScripts.length >= 128) break;
        const key = `${item.scriptName}\0${item.findRegex}`;
        if (seenKeys.has(key)) continue;
        if (regexScripts.some(r => r.id === item.id)) {
          item.id = `rx-${regexScripts.length}-${randomUUID().slice(0, 8)}`;
        }
        seenKeys.add(key);
        regexScripts.push(item);
        added++;
      }
      if (added > 0) saveRegexScripts();
      return { added, rules: regexScripts };
    },
    deleteRegexScript(id) {
      const before = regexScripts.length;
      regexScripts = regexScripts.filter(r => r.id !== id);
      if (regexScripts.length === before) throw new Error('规则不存在');
      saveRegexScripts();
      return regexScripts;
    },

    // Progress Save Slots (/存档 & /读取存档)
    getSaves: () => saves,
    findSave: id => {
      const s = saves.find(x => x.id === id);
      if (!s) throw new Error('进度存档不存在');
      return s;
    },
    upsertSave(raw) {
      const existing = raw?.id ? saves.find(s => s.id === raw.id) : null;
      const title = typeof raw?.title === 'string' && raw.title.trim()
        ? raw.title.trim().slice(0, 60)
        : (existing?.title || `存档 ${saves.length + 1}`);
      const now = Date.now();
      const slot = {
        id: existing?.id || `save-${randomUUID().slice(0, 10)}`,
        title,
        cardId: raw?.cardId ?? existing?.cardId ?? '',
        cardName: raw?.cardName ?? existing?.cardName ?? '',
        groupId: raw?.groupId ?? existing?.groupId ?? null,
        groupName: raw?.groupName ?? existing?.groupName ?? '',
        sourceChatId: raw?.sourceChatId ?? existing?.sourceChatId ?? '',
        personaId: raw?.personaId ?? existing?.personaId ?? '',
        user: raw?.user ?? existing?.user ?? '旅人',
        floorCount: Number.isInteger(raw?.floorCount) ? raw.floorCount : (existing?.floorCount || 0),
        summary: typeof raw?.summary === 'string' ? raw.summary.slice(0, 8000) : (existing?.summary || ''),
        lastExcerpt: typeof raw?.lastExcerpt === 'string' ? raw.lastExcerpt.slice(0, 300) : (existing?.lastExcerpt || ''),
        variables: raw?.variables !== undefined ? structuredClone(raw.variables) : (existing?.variables ?? null),
        world: raw?.world ? structuredClone(raw.world) : (existing?.world || { budget: DEFAULT_WORLD_BUDGET, modes: {} }),
        authorNote: raw?.authorNote ? structuredClone(raw.authorNote) : (existing?.authorNote || { text: '', depth: 4, enabled: true }),
        createdAt: existing?.createdAt || now,
        updatedAt: now
      };
      if (existing) {
        saves[saves.findIndex(s => s.id === slot.id)] = slot;
      } else {
        saves.unshift(slot);
      }
      saveSaves();
      return slot;
    },
    deleteSave(id) {
      const before = saves.length;
      saves = saves.filter(s => s.id !== id);
      if (saves.length === before) throw new Error('进度存档不存在');
      saveSaves();
      return saves;
    },

    // Multi-character Group Rooms
    getGroups: () => groups,
    findGroup: id => {
      const g = groups.find(x => x.id === id);
      if (!g) throw new Error('群聊房间不存在');
      return g;
    },
    upsertGroup(raw) {
      const existing = raw?.id ? groups.find(g => g.id === raw.id) : null;
      const name = typeof raw?.name === 'string' ? raw.name.trim().slice(0, 60) : '';
      if (!name) throw new Error('请输入群聊房间名称');
      const memberIds = Array.isArray(raw?.memberIds)
        ? [...new Set(raw.memberIds.filter(x => typeof x === 'string' && cards.some(c => c.id === x)))]
        : (existing?.memberIds || []);
      if (memberIds.length < 2) {
        throw new Error('请至少选择 2 位角色加入群聊房间');
      }
      const now = Date.now();
      const group = {
        id: existing?.id || `grp-${randomUUID().slice(0, 10)}`,
        name,
        description: typeof raw?.description === 'string' ? raw.description.trim().slice(0, 2000) : (existing?.description || ''),
        memberIds,
        turnMode: ['sequential', 'random'].includes(raw?.turnMode) ? raw.turnMode : (existing?.turnMode || 'sequential'),
        lastSpeakerIdx: Number.isInteger(raw?.lastSpeakerIdx) ? raw.lastSpeakerIdx : (existing?.lastSpeakerIdx ?? -1),
        createdAt: existing?.createdAt || now,
        updatedAt: now
      };
      if (existing) {
        groups[groups.findIndex(g => g.id === group.id)] = group;
      } else {
        groups.unshift(group);
      }
      saveGroups();
      return group;
    },
    deleteGroup(id) {
      const before = groups.length;
      groups = groups.filter(g => g.id !== id);
      if (groups.length === before) throw new Error('群聊房间不存在');
      saveGroups();
      return groups;
    },

    // DIY Custom Sandbox Widgets
    getWidgets: () => widgets,
    upsertWidget(raw) {
      const existing = raw?.id ? widgets.find(w => w.id === raw.id) : null;
      const name = typeof raw?.name === 'string' ? raw.name.trim().slice(0, 60) : '';
      if (!name) throw new Error('请输入小挂件名称');
      const now = Date.now();
      const widget = {
        id: existing?.id || `wdg-${randomUUID().slice(0, 10)}`,
        name,
        icon: typeof raw?.icon === 'string' && raw.icon.trim() ? raw.icon.trim().slice(0, 8) : (existing?.icon || '🧩'),
        enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : (existing ? existing.enabled !== false : true),
        html: typeof raw?.html === 'string' ? raw.html.slice(0, 120_000) : (existing?.html || ''),
        createdAt: existing?.createdAt || now,
        updatedAt: now
      };
      if (existing) {
        widgets[widgets.findIndex(w => w.id === widget.id)] = widget;
      } else {
        widgets.unshift(widget);
      }
      saveWidgets();
      return widget;
    },
    deleteWidget(id) {
      const before = widgets.length;
      widgets = widgets.filter(w => w.id !== id);
      if (widgets.length === before) throw new Error('挂件不存在');
      saveWidgets();
      return widgets;
    },

    // Media attachments (images & Hailuo videos)
    saveMediaFile(buffer, ext = 'png') {
      const safeExt = ['png', 'jpg', 'webp', 'mp4', 'webm'].includes(ext) ? ext : 'png';
      const prefix = (safeExt === 'mp4' || safeExt === 'webm') ? 'vid' : 'img';
      const id = `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const filename = `${id}.${safeExt}`;
      fs.writeFileSync(path.join(mediaDir, filename), buffer, { mode: 0o600 });
      return { id, filename };
    },
    readMediaFile(filename) {
      if (!/^[a-zA-Z0-9_-]{4,64}\.(png|jpg|webp|mp4|webm)$/.test(filename || '')) return null;
      const p = path.join(mediaDir, filename);
      if (!fs.existsSync(p)) return null;
      const ext = filename.split('.').pop();
      const mimeMap = {
        png: 'image/png',
        jpg: 'image/jpeg',
        webp: 'image/webp',
        mp4: 'video/mp4',
        webm: 'video/webm'
      };
      return {
        bytes: fs.readFileSync(p),
        contentType: mimeMap[ext] || 'application/octet-stream'
      };
    },

    // Chats
    getChatIndex: () => chatIndex,
    loadChat,
    saveChat,
    deleteChat,
    readAvatar,
    saveAvatar
  };
}
