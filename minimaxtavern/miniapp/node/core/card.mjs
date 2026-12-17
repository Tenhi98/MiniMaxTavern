/**
 * core/card.mjs
 * 角色卡标准化、CCv2 / CCv3 导入解析、酒馆内手写/编辑与 PNG/JSON 导出。
 */
import { createHash, randomUUID } from 'node:crypto';
import { readPNGCard, writePNGCard, isPNG, createFallbackAvatarPNG } from './png.mjs';
import { extractOpenings } from './openings.mjs';
import { normalizeWorldBook, exportCharacterBook } from './worldbook.mjs';
import { extractCardInitVars } from './variables.mjs';
import { normalizeRegexList } from './regex.mjs';

const MAX_FIELD_LEN = 250_000;

function cleanStr(val, max = MAX_FIELD_LEN) {
  return typeof val === 'string' ? val.trim().slice(0, max) : '';
}

function cleanStringArray(arr, maxItems = 256, maxItemLen = 200_000) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter(x => typeof x === 'string')
    .map(x => x.trim().slice(0, maxItemLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

/**
 * Normalize raw CCv1/CCv2/CCv3 or UI-authored card fields into internal Card object.
 */
export function buildCardModel(rawInput, { id, hasAvatar = false, existing = null } = {}) {
  const d = rawInput?.data && typeof rawInput.data === 'object' ? rawInput.data : (rawInput || {});
  const name = cleanStr(d.name || d.char_name, 100);
  if (!name) {
    throw new Error('角色卡缺少有效的角色名称');
  }

  const description = cleanStr(d.description || d.char_persona);
  const personality = cleanStr(d.personality);
  const scenario = cleanStr(d.scenario || d.world_scenario);
  const first_mes = cleanStr(d.first_mes || d.char_greeting || d.first);
  const mes_example = cleanStr(d.mes_example || d.example_dialogue || d.examples);
  const system_prompt = cleanStr(d.system_prompt, 50_000);
  const post_history_instructions = cleanStr(d.post_history_instructions, 50_000);
  const creator_notes = cleanStr(d.creator_notes, 50_000);
  const alternate_greetings = cleanStringArray(d.alternate_greetings);
  const tags = cleanStringArray(d.tags, 60, 40);
  const creator = cleanStr(d.creator, 80);
  const character_version = cleanStr(d.character_version, 40) || '1.0';

  if (!first_mes && !alternate_greetings.length && !description && !personality && !scenario) {
    throw new Error('角色卡至少需要填写人物设定或开场白');
  }

  const rawBook = d.embeddedBook ?? d.character_book ?? d.characterBook ?? existing?.embeddedBook ?? null;
  const embeddedBook = rawBook ? normalizeWorldBook(rawBook, `${name} · 内置世界书`) : { name: `${name} · 内置世界书`, entries: [], limited: false };
  const linkedWorldbookIds = Array.isArray(d.linkedWorldbookIds)
    ? [...new Set(d.linkedWorldbookIds.filter(x => typeof x === 'string'))]
    : (existing?.linkedWorldbookIds || []);

  const rawExt = d.extensions && typeof d.extensions === 'object' ? d.extensions : {};
  const regexScripts = Array.isArray(d.regexScripts)
    ? normalizeRegexList(d.regexScripts)
    : (rawExt.regex_scripts ? normalizeRegexList(rawExt.regex_scripts) : (existing?.regexScripts || []));
  const initVars = d.initVars !== undefined
    ? d.initVars
    : (extractCardInitVars(d, embeddedBook) ?? existing?.initVars ?? null);
  const enableSandboxHtml = typeof d.enableSandboxHtml === 'boolean'
    ? d.enableSandboxHtml
    : (typeof existing?.enableSandboxHtml === 'boolean' ? existing.enableSandboxHtml : true);
  const rawDepth = d.depthPrompt ?? rawExt.depth_prompt ?? existing?.depthPrompt ?? null;
  const depthPromptText = cleanStr(rawDepth?.prompt, 8000);
  const depthPrompt = depthPromptText
    ? {
        prompt: depthPromptText,
        depth: Number.isInteger(Number(rawDepth?.depth))
          ? Math.max(0, Math.min(20, Number(rawDepth.depth)))
          : 4,
        role: ['system', 'user', 'assistant'].includes(rawDepth?.role) ? rawDepth.role : 'system'
      }
    : null;

  const openingsMeta = extractOpenings(first_mes, alternate_greetings);
  const now = Date.now();

  return {
    id: id || existing?.id || randomUUID().replace(/-/g, ''),
    name,
    description,
    personality,
    scenario,
    first_mes,
    mes_example,
    system_prompt,
    post_history_instructions,
    creator_notes,
    alternate_greetings,
    tags,
    creator,
    character_version,
    hasAvatar: Boolean(hasAvatar || existing?.hasAvatar),
    embeddedBook,
    linkedWorldbookIds,
    regexScripts,
    initVars,
    depthPrompt,
    enableSandboxHtml,
    extensionsBackfilled: true,
    openingsMeta,
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
}

/**
 * Parse an uploaded PNG or JSON file buffer into a normalized Card + optional PNG avatar buffer.
 * @param {Buffer} buffer
 * @returns {{ card: object, avatarBuffer: Buffer | null }}
 */
export function parseImportedCardBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new Error('上传的角色卡文件为空');
  }
  if (buffer.length > 16 * 1024 * 1024) {
    throw new Error('角色卡文件需在 16 MB 以内');
  }

  const png = isPNG(buffer);
  let rawJson;
  try {
    if (png) {
      rawJson = readPNGCard(buffer).data;
    } else {
      rawJson = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
    }
  } catch (err) {
    throw new Error(err.message || '无法识别角色卡，请选择带 chara/ccv3 数据的 PNG 或标准角色 JSON');
  }

  const hashId = createHash('sha256').update(buffer).digest('hex').slice(0, 32);
  const card = buildCardModel(rawJson, { id: hashId, hasAvatar: png });
  return {
    card,
    avatarBuffer: png ? buffer : null
  };
}

/**
 * Export an internal Card into standard CCv2 JSON object (compatible with all tavern tools).
 */
export function exportCardToCCv2(card) {
  const data = {
    name: card.name,
    description: card.description || '',
    personality: card.personality || '',
    scenario: card.scenario || '',
    first_mes: card.first_mes || '',
    mes_example: card.mes_example || '',
    creator_notes: card.creator_notes || '',
    system_prompt: card.system_prompt || '',
    post_history_instructions: card.post_history_instructions || '',
    alternate_greetings: card.alternate_greetings || [],
    tags: card.tags || [],
    creator: card.creator || 'MiniMaxTavern',
    character_version: card.character_version || '1.0',
    extensions: {}
  };
  if (Array.isArray(card.regexScripts) && card.regexScripts.length) {
    data.extensions.regex_scripts = card.regexScripts;
  }
  if (card.depthPrompt?.prompt) {
    data.extensions.depth_prompt = card.depthPrompt;
  }
  const charBook = exportCharacterBook(card.embeddedBook);
  if (charBook) {
    data.character_book = charBook;
  }
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data
  };
}

export function exportCardToCCv3(card) {
  const v2 = exportCardToCCv2(card);
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      ...v2.data,
      group_only_greetings: []
    }
  };
}

/**
 * Export an internal Card as a valid CCv2+CCv3 PNG buffer.
 */
export function exportCardToPNG(card, avatarBuffer = null) {
  const basePng = (avatarBuffer && isPNG(avatarBuffer)) ? avatarBuffer : createFallbackAvatarPNG();
  const v2Str = JSON.stringify(exportCardToCCv2(card));
  const v3Str = JSON.stringify(exportCardToCCv3(card));
  return writePNGCard(basePng, v2Str, v3Str);
}

export function summarizeCard(card) {
  const rawSummary = card.creator_notes || card.scenario || card.description || card.first_mes || '';
  return {
    id: card.id,
    name: card.name,
    hasAvatar: Boolean(card.hasAvatar),
    tags: card.tags || [],
    creator: card.creator || '',
    character_version: card.character_version || '1.0',
    summary: rawSummary.replace(/\s+/g, ' ').slice(0, 180),
    embeddedEntryCount: card.embeddedBook?.entries?.length || 0,
    linkedWorldbookIds: card.linkedWorldbookIds || [],
    regexCount: card.regexScripts?.length || 0,
    hasInitVars: Boolean(card.initVars),
    hasDepthPrompt: Boolean(card.depthPrompt?.prompt),
    enableSandboxHtml: card.enableSandboxHtml !== false,
    openingsCount: card.openingsMeta?.options?.length || (card.first_mes ? 1 : 0),
    updatedAt: card.updatedAt || card.createdAt || 0
  };
}
