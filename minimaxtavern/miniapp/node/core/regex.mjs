/**
 * core/regex.mjs
 * 原生正则清洗与文本美化规则引擎：
 * - 兼容角色卡内置 `extensions.regex_scripts` 与社区 `.json` 规则导入导出
 * - 区分「发给模型前清洗 (`promptOnly`)」与「界面显示美化 (`markdownOnly`)」
 * - 支持楼层深度过滤 (`minDepth` / `maxDepth`) 与安全试跑测试
 */
import { randomUUID } from 'node:crypto';

const MAX_RULES = 128;
const MAX_ACTIVE_EXEC = 64;
const MAX_OUTPUT_LEN = 500_000;

function escapeRegExpLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expandBasicMacros(text, charName = '', userName = '', escapeRegex = false) {
  if (!text) return '';
  const cVal = escapeRegex ? escapeRegExpLiteral(charName) : String(charName || '');
  const uVal = escapeRegex ? escapeRegExpLiteral(userName) : String(userName || '');
  return String(text).replace(/\{\{(char|user)\}\}/gi, (_, key) =>
    key.toLowerCase() === 'char' ? cVal : uVal
  );
}

/**
 * 标准化单条正则规则对象（兼容多种社区导出结构）。
 */
export function normalizeRegexScript(raw, fallbackIndex = 0) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = typeof r.id === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(r.id.trim())
    ? r.id.trim()
    : `rx-${fallbackIndex}-${randomUUID().slice(0, 8)}`;

  const scriptName = typeof (r.scriptName ?? r.name) === 'string' && (r.scriptName ?? r.name).trim()
    ? (r.scriptName ?? r.name).trim().slice(0, 100)
    : `规则 ${fallbackIndex + 1}`;

  const findRegex = typeof r.findRegex === 'string' ? r.findRegex.slice(0, 4000) : '';
  const replaceString = typeof r.replaceString === 'string' ? r.replaceString.slice(0, 120_000) : '';

  const trimStrings = Array.isArray(r.trimStrings)
    ? r.trimStrings.filter(x => typeof x === 'string' && x.length > 0).map(x => x.slice(0, 500)).slice(0, 20)
    : (typeof r.trimStrings === 'string' && r.trimStrings.trim()
        ? r.trimStrings.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 20)
        : []);

  const placementRaw = Array.isArray(r.placement) ? r.placement : [2];
  const placement = [...new Set(
    placementRaw
      .map(x => Number.parseInt(x, 10))
      .filter(x => Number.isInteger(x) && (x === 0 || x === 1 || x === 2))
  )];

  const parseDepth = v => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number.parseInt(v, 10);
    return Number.isInteger(n) && n >= 0 ? Math.min(999, n) : null;
  };

  const substituteRegex = [0, 1, 2].includes(Number(r.substituteRegex)) ? Number(r.substituteRegex) : 0;

  return {
    id,
    scriptName,
    findRegex,
    replaceString,
    trimStrings,
    placement,
    disabled: Boolean(r.disabled),
    markdownOnly: Boolean(r.markdownOnly),
    promptOnly: Boolean(r.promptOnly),
    minDepth: parseDepth(r.minDepth),
    maxDepth: parseDepth(r.maxDepth),
    substituteRegex
  };
}

/**
 * 解析并标准化规则列表（支持单条对象、数组、`{ regex_scripts }`、`{ scripts }`）。
 */
export function normalizeRegexList(rawInput) {
  let items = [];
  if (Array.isArray(rawInput)) {
    items = rawInput;
  } else if (rawInput && typeof rawInput === 'object') {
    if (Array.isArray(rawInput.regex_scripts)) items = rawInput.regex_scripts;
    else if (Array.isArray(rawInput.scripts)) items = rawInput.scripts;
    else if (typeof rawInput.findRegex === 'string' || typeof rawInput.scriptName === 'string') {
      items = [rawInput];
    }
  }
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < items.length && out.length < MAX_RULES; i++) {
    if (!items[i] || typeof items[i] !== 'object') continue;
    const norm = normalizeRegexScript(items[i], i);
    if (seenIds.has(norm.id)) {
      norm.id = `${norm.id}-${out.length}`;
    }
    seenIds.add(norm.id);
    out.push(norm);
  }
  return out;
}

/**
 * 编译 `/pattern/flags` 或普通表达式，永不抛异常。
 */
export function compileRegex(findRegex, { charName = '', userName = '', substituteRegex = 0 } = {}) {
  if (typeof findRegex !== 'string' || !findRegex) {
    return { regex: null, error: '查找表达式不能为空' };
  }

  let expr = findRegex;
  if (substituteRegex === 1) {
    expr = expandBasicMacros(expr, charName, userName, false);
  } else if (substituteRegex === 2) {
    expr = expandBasicMacros(expr, charName, userName, true);
  }

  let pattern = expr;
  let flags = 'g';
  const slashMatch = expr.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
  if (slashMatch) {
    pattern = slashMatch[1];
    const allowed = [];
    for (const f of slashMatch[2]) {
      if ('gimsu'.includes(f) && !allowed.includes(f)) allowed.push(f);
    }
    flags = allowed.join('') || 'g';
  }

  try {
    return { regex: new RegExp(pattern, flags), error: '' };
  } catch (err) {
    return { regex: null, error: err?.message || '正则表达式语法无效' };
  }
}

function trimMatchedSegment(value, trimStrings) {
  let s = String(value ?? '');
  if (!Array.isArray(trimStrings) || !trimStrings.length) return s;
  for (const t of trimStrings) {
    if (typeof t === 'string' && t) {
      s = s.split(t).join('');
    }
  }
  return s;
}

function formatReplacement(template, fullMatch, captures, trimStrings, charName, userName) {
  const cleanedMatch = trimMatchedSegment(fullMatch, trimStrings);
  const base = expandBasicMacros(String(template ?? ''), charName, userName, false);
  return base.replace(/\{\{match\}\}|\$\$|\$&|\$(\d{1,2})/gi, (token, groupIdx) => {
    const low = token.toLowerCase();
    if (low === '{{match}}' || token === '$&') return cleanedMatch;
    if (token === '$$') return '$';
    const idx = Number.parseInt(groupIdx, 10);
    if (Number.isInteger(idx) && idx >= 1 && idx <= captures.length) {
      return trimMatchedSegment(captures[idx - 1] ?? '', trimStrings);
    }
    return token;
  });
}

function ruleMatchesScope(rule, { mode, role, depth }) {
  if (!rule || rule.disabled || !rule.findRegex) return false;

  const placement = Array.isArray(rule.placement) ? rule.placement : [];
  if (placement.length > 0 && !placement.includes(0)) {
    const expectedCode = role === 'user' ? 1 : 2;
    if (!placement.includes(expectedCode)) return false;
  }

  if (mode === 'prompt') {
    if (!rule.promptOnly && rule.markdownOnly) return false;
  } else if (mode === 'display') {
    if (!rule.markdownOnly && rule.promptOnly) return false;
  }

  if (Number.isInteger(rule.minDepth) && depth < rule.minDepth) return false;
  if (Number.isInteger(rule.maxDepth) && depth > rule.maxDepth) return false;
  return true;
}

/**
 * 按规则顺序处理文本（支持 prompt 清洗与 display 显示美化）。
 */
export function applyRegexRules(rawText, rules, { mode = 'display', role = 'assistant', depth = 0, charName = '', userName = '' } = {}) {
  let text = String(rawText ?? '');
  if (!text || !Array.isArray(rules) || !rules.length) return text;

  let executed = 0;
  for (const rule of rules) {
    if (executed >= MAX_ACTIVE_EXEC) break;
    if (!ruleMatchesScope(rule, { mode, role, depth })) continue;
    const { regex } = compileRegex(rule.findRegex, {
      charName,
      userName,
      substituteRegex: rule.substituteRegex
    });
    if (!regex) continue;

    executed++;
    try {
      text = text.replace(regex, (fullMatch, ...args) => {
        // Detect optional named groups object at end of args
        const lastArg = args[args.length - 1];
        const hasNamedGroups = lastArg && typeof lastArg === 'object' && !Array.isArray(lastArg);
        const capCount = Math.max(0, args.length - (hasNamedGroups ? 3 : 2));
        const captures = args.slice(0, capCount);
        return formatReplacement(rule.replaceString, fullMatch, captures, rule.trimStrings, charName, userName);
      });
      if (text.length > MAX_OUTPUT_LEN) {
        text = text.slice(0, MAX_OUTPUT_LEN);
      }
    } catch {
      // Ignore faulty runtime regex without breaking chat display
    }
  }
  return text;
}

/**
 * 对单条规则进行试跑验证（供规则编辑器实时测试）。
 */
export function testRegexRule(rawRule, sampleText, { charName = '角色', userName = '旅人' } = {}) {
  const norm = normalizeRegexScript(rawRule || {});
  const { regex, error } = compileRegex(norm.findRegex, {
    charName,
    userName,
    substituteRegex: norm.substituteRegex
  });
  if (!regex) {
    return { ok: false, matched: false, output: String(sampleText || ''), error };
  }
  const src = String(sampleText || '');
  const cloneFlags = regex.flags.replace('g', '');
  const matched = new RegExp(regex.source, cloneFlags).test(src);
  const output = applyRegexRules(src, [{ ...norm, disabled: false, markdownOnly: false, promptOnly: false, placement: [] }], {
    mode: 'display',
    role: 'assistant',
    depth: 0,
    charName,
    userName
  });
  return { ok: true, matched, output, error: '' };
}
