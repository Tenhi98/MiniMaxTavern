/**
 * core/worldbook.mjs
 * 原生可编辑世界书引擎：
 * - 同时支持「角色卡内置世界书」与「独立全局/绑定世界书」
 * - 确定性文本关键词触发（支持中英文逗号、顿号、分号、换行分隔，无正则 ReDoS 风险）
 * - 支持按位置分组注入（before_char / after_char）、优先级排序、单局覆盖（自动/固定/关闭）与预算预览
 */
import { randomUUID } from 'node:crypto';
import { formatVariablesForPrompt, getVariableByPath } from './variables.mjs';

export const WORLD_BUDGET_OPTIONS = [0, 4000, 8000, 16000, 32000];
export const DEFAULT_WORLD_BUDGET = 8000;

const VALID_POSITIONS = new Set(['before_char', 'after_char', 'before_history', 'after_history']);

function toStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseKeywords(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []);
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    // Skip raw /regex/flags entries safely for deterministic matching
    if (/^\/.+\/[a-z]*$/i.test(trimmed)) continue;
    for (const part of trimmed.split(/[,，、;；\n]/)) {
      const k = part.trim();
      if (k && k.length <= 120 && !out.includes(k)) {
        out.push(k);
        if (out.length >= 80) return out;
      }
    }
  }
  return out;
}

function normalizePosition(rawPos, extPos) {
  const p = rawPos ?? extPos;
  if (typeof p === 'string' && VALID_POSITIONS.has(p)) return p;
  if (p === 0 || p === 'before_char') return 'before_char';
  if (p === 1 || p === 'after_char') return 'after_char';
  if (p === 2 || p === 3 || p === 'before_history') return 'before_history';
  if (p === 4 || p === 'after_history') return 'after_history';
  return 'before_char';
}

/**
 * Normalize a single worldbook entry from CCv2/CCv3/ST or UI form.
 */
export function normalizeEntry(raw, fallbackIndex = 0) {
  const e = raw && typeof raw === 'object' ? raw : {};
  const ext = e.extensions && typeof e.extensions === 'object' ? e.extensions : {};
  const keys = parseKeywords(e.keys ?? e.key);
  const secondaryKeys = parseKeywords(e.secondary_keys ?? e.keysecondary ?? e.secondaryKeys);
  const content = toStr(e.content);
  const enabled = e.enabled !== false && e.disable !== true && !(ext.useProbability && ext.probability === 0);

  return {
    id: toStr(e.id) || `entry-${fallbackIndex}-${randomUUID().slice(0, 8)}`,
    comment: (toStr(e.comment) || toStr(e.name) || keys[0] || `词条 ${fallbackIndex + 1}`).slice(0, 80),
    keys,
    secondary_keys: secondaryKeys,
    content: content.slice(0, 100_000),
    enabled,
    constant: e.constant === true,
    selective: e.selective !== false,
    selectiveLogic: Number.isInteger(ext.selectiveLogic ?? e.selectiveLogic)
      ? Math.max(0, Math.min(3, ext.selectiveLogic ?? e.selectiveLogic))
      : 0,
    position: normalizePosition(e.position, ext.position),
    depth: Number.isInteger(ext.scan_depth ?? e.depth)
      ? Math.min(20, Math.max(0, ext.scan_depth ?? e.depth))
      : 4,
    order: Number.isFinite(Number(e.insertion_order ?? e.order))
      ? Number(e.insertion_order ?? e.order)
      : 100,
    case_sensitive: Boolean(e.case_sensitive ?? ext.case_sensitive)
  };
}

/**
 * Normalize an entire character_book or standalone World Book object.
 */
export function normalizeWorldBook(rawBook, fallbackName = '内置世界书') {
  if (!rawBook || typeof rawBook !== 'object') {
    return { name: fallbackName, entries: [], limited: false };
  }
  const rawEntries = Array.isArray(rawBook.entries)
    ? rawBook.entries
    : (rawBook.entries && typeof rawBook.entries === 'object' ? Object.values(rawBook.entries) : []);

  const entries = [];
  let totalBytes = 0;
  let limited = false;

  for (let i = 0; i < rawEntries.length; i++) {
    const item = rawEntries[i];
    if (!item || typeof item !== 'object') continue;
    const normalized = normalizeEntry(item, entries.length);
    if (entries.length >= 1000 || (totalBytes + normalized.content.length) > 3_000_000) {
      limited = true;
      break;
    }
    totalBytes += normalized.content.length;
    entries.push(normalized);
  }

  return {
    name: toStr(rawBook.name) || fallbackName,
    entries,
    limited
  };
}

/**
 * Convert normalized World Book back to standard CCv2 `character_book` format for PNG/JSON export.
 */
export function exportCharacterBook(book) {
  if (!book || !Array.isArray(book.entries) || !book.entries.length) return undefined;
  return {
    name: book.name || 'Character World Book',
    entries: book.entries.map((e, idx) => ({
      id: idx,
      keys: e.keys,
      secondary_keys: e.secondary_keys || [],
      comment: e.comment,
      content: e.content,
      constant: Boolean(e.constant),
      selective: e.selective !== false,
      insertion_order: Number(e.order) || 100,
      enabled: e.enabled !== false,
      position: e.position === 'after_char' ? 'after_char' : 'before_char',
      case_sensitive: Boolean(e.case_sensitive),
      extensions: {
        selectiveLogic: e.selectiveLogic ?? 0,
        scan_depth: e.depth ?? 4,
        position: e.position === 'after_char' ? 1 : 0,
        case_sensitive: Boolean(e.case_sensitive)
      }
    }))
  };
}

function getActiveMessageText(msg) {
  if (Array.isArray(msg.swipes) && msg.swipes.length) {
    const idx = Math.max(0, Math.min(msg.swipeId || 0, msg.swipes.length - 1));
    return msg.swipes[idx]?.text || '';
  }
  return msg.text || '';
}

function matchEntry(entry, messages, inputText) {
  if (!entry.keys.length) return null;
  const norm = s => (entry.case_sensitive ? s : s.toLowerCase());
  const fresh = norm(inputText || '');
  const recent = entry.depth > 0
    ? norm(messages.slice(-entry.depth).map(m => getActiveMessageText(m).slice(-5000)).join('\n'))
    : '';

  const contains = kw => {
    const k = norm(kw);
    return fresh.includes(k) || recent.includes(k);
  };

  const hitKey = entry.keys.find(k => fresh.includes(norm(k))) || entry.keys.find(contains);
  if (!hitKey) return null;

  if (!entry.constant && entry.selective && entry.secondary_keys.length) {
    const any = entry.secondary_keys.some(contains);
    const all = entry.secondary_keys.every(contains);
    const logicPass = [any, !all, !any, all][entry.selectiveLogic] ?? any;
    if (!logicPass) return null;
  }

  return { key: hitKey, fresh: fresh.includes(norm(hitKey)) };
}

function expandMacros(text, charName, userName, variables = null) {
  let out = String(text || '').replace(/\{\{(char|user)\}\}/gi, (_, k) =>
    k.toLowerCase() === 'char' ? charName : userName
  );
  if (out.includes('{{')) {
    out = out.replace(/\{\{(?:format_message_variable|get_message_variable|getvar)::([^}]+)\}\}/gi, (_, pathExpr) => {
      const val = getVariableByPath(variables, pathExpr.trim());
      if (val === undefined || val === null) return '';
      return typeof val === 'object' ? formatVariablesForPrompt(val) : String(val);
    });
  }
  return out;
}

/**
 * Evaluate and select entries across embedded book + linked/global independent worldbooks.
 */
export function selectWorldEntries({
  language,
  embeddedBook,
  linkedBooks = [],
  chat,
  inputText = '',
  charName = '角色',
  userName = '旅人',
  maxBudget = 32000,
  shortMode = false,
  variables = null
}) {
  const cfg = chat?.world || { budget: DEFAULT_WORLD_BUDGET, modes: {} };
  const configuredBudget = Number.isInteger(cfg.budget) ? cfg.budget : DEFAULT_WORLD_BUDGET;
  const budget = Math.max(0, Math.min(maxBudget, configuredBudget, shortMode ? 2400 : 32000));
  const modes = cfg.modes && typeof cfg.modes === 'object' ? cfg.modes : {};

  // Flatten all sources with stable unique UIDs
  const allSources = [];
  if (embeddedBook?.entries?.length) {
    embeddedBook.entries.forEach((e, idx) => {
      allSources.push({
        uid: `emb:${e.id}`,
        legacyIdx: String(idx),
        sourceId: 'embedded',
        sourceName: embeddedBook.name || '角色内置世界书',
        entry: e
      });
    });
  }
  for (const book of linkedBooks) {
    if (!book?.entries?.length) continue;
    for (const e of book.entries) {
      allSources.push({
        uid: `wb:${book.id}:${e.id}`,
        legacyIdx: null,
        sourceId: book.id,
        sourceName: book.name || '独立世界书',
        entry: e
      });
    }
  }

  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  const candidates = [];
  const rows = [];

  for (const item of allSources) {
    const { uid, legacyIdx, sourceId, sourceName, entry } = item;
    // Support both new UID keys and legacy numeric index keys from M1 saves
    const mode = modes[uid] || (legacyIdx !== null ? modes[legacyIdx] : undefined) || 'auto';
    const empty = !entry.content;
    const hit = empty ? null : matchEntry(entry, messages, inputText);
    const pin = mode === 'pin';

    const reason = empty
      ? '内容为空'
      : mode === 'off'
        ? '本局已关闭'
        : (!pin && !entry.enabled)
          ? '词条已禁用'
          : !budget
            ? '本局预算为 0'
            : pin
              ? '已固定'
              : hit
                ? `命中「${hit.key}」`
                : entry.constant
                  ? '常驻'
                  : '未触发';

    const row = {
      uid,
      entryId: entry.id,
      sourceId,
      sourceName,
      label: entry.comment,
      keys: entry.keys,
      position: entry.position,
      constant: entry.constant,
      enabled: entry.enabled,
      mode,
      reason,
      body: entry.content,
      chars: 0,
      partial: false,
      sent: ''
    };
    rows.push(row);

    if (empty || !budget || mode === 'off' || (!pin && (!entry.enabled || (!entry.constant && !hit)))) {
      continue;
    }

    const rank = pin ? 0 : hit?.fresh ? 1 : hit ? 2 : 3;
    candidates.push({ entry, row, rank, hit });
  }

  // Higher priority first: pinned > fresh keyword hit > past keyword hit > constant, then insertion order desc
  candidates.sort((a, b) =>
    a.rank - b.rank ||
    b.entry.order - a.entry.order ||
    a.entry.content.length - b.entry.content.length
  );

  const buckets = {
    before_char: '',
    after_char: '',
    before_history: '',
    after_history: ''
  };
  let totalUsedChars = 0;
  const used = [];

  for (let i = 0; i < candidates.length; i++) {
    const { entry, row, rank, hit } = candidates[i];
    const header = language === 'en' ? `\n[${row.label}]\n` : `\n【${row.label}】\n`;
    const remaining = budget - totalUsedChars - header.length;
    if (remaining < 40) {
      row.reason += ' · 超出预算';
      continue;
    }

    const expanded = expandMacros(entry.content, charName, userName, variables);
    const remainingCount = candidates.length - i;
    const maxPiece = rank < 3
      ? remaining
      : Math.min(remaining, Math.max(240, Math.floor((remaining - 30 * (remainingCount - 1)) / remainingCount)));

    let piece = expanded;
    if (expanded.length > maxPiece) {
      const idx = hit ? expanded.toLowerCase().indexOf(hit.key.toLowerCase()) : 0;
      const start = Math.max(0, Math.min(idx - Math.floor(maxPiece / 4), expanded.length - maxPiece));
      piece = expanded.slice(start, start + maxPiece);
      if (typeof piece.toWellFormed === 'function') {
        piece = piece.toWellFormed();
      }
      row.partial = true;
    }

    const pos = VALID_POSITIONS.has(entry.position) ? entry.position : 'before_char';
    buckets[pos] += header + piece;
    totalUsedChars += header.length + piece.length;
    row.chars = piece.length;
    row.sent = piece;

    used.push({
      uid: row.uid,
      sourceName: row.sourceName,
      label: row.label,
      reason: row.reason,
      position: pos,
      partial: row.partial,
      chars: row.chars
    });
  }

  return {
    budget,
    configured: configuredBudget,
    totalChars: totalUsedChars,
    used,
    rows,
    buckets,
    limited: Boolean(embeddedBook?.limited)
  };
}

export function validateChatWorldPrefs(value) {
  const budget = Number(value?.budget);
  if (!Number.isInteger(budget) || budget < 0 || budget > 64000) {
    throw new Error('无效的世界书字数预算');
  }
  const modes = {};
  if (value?.modes && typeof value.modes === 'object' && !Array.isArray(value.modes)) {
    for (const [k, mode] of Object.entries(value.modes)) {
      if (typeof k === 'string' && k.length <= 120 && ['auto', 'pin', 'off'].includes(mode)) {
        if (mode !== 'auto') modes[k] = mode;
      }
    }
  }
  const extraBookIds = Array.isArray(value?.extraBookIds)
    ? [...new Set(value.extraBookIds.filter(x => typeof x === 'string' && x.length <= 80))]
    : [];
  const disabledBookIds = Array.isArray(value?.disabledBookIds)
    ? [...new Set(value.disabledBookIds.filter(x => typeof x === 'string' && x.length <= 80))]
    : [];
  return { budget, modes, extraBookIds, disabledBookIds };
}
