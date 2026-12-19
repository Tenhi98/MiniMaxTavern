import { tr } from '../i18n.js';
/**
 * renderer/regex.js
 * 前端显示阶段正则美化与原始标签兜底清理模块。
 */

const MAX_ACTIVE_DISPLAY = 64;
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

function compileRuleRegex(rule, { charName = '', userName = '' } = {}) {
  if (!rule || typeof rule.findRegex !== 'string' || !rule.findRegex) return null;
  let expr = rule.findRegex;
  if (rule.substituteRegex === 1) {
    expr = expandBasicMacros(expr, charName, userName, false);
  } else if (rule.substituteRegex === 2) {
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
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

function trimSegment(val, trimStrings) {
  let s = String(val ?? '');
  if (!Array.isArray(trimStrings) || !trimStrings.length) return s;
  for (const t of trimStrings) {
    if (typeof t === 'string' && t) s = s.split(t).join('');
  }
  return s;
}

function formatReplacement(template, fullMatch, captures, trimStrings, charName, userName) {
  const cleanedMatch = trimSegment(fullMatch, trimStrings);
  const base = expandBasicMacros(String(template ?? ''), charName, userName, false);
  return base.replace(/\{\{match\}\}|\$\$|\$&|\$(\d{1,2})/gi, (token, groupIdx) => {
    const low = token.toLowerCase();
    if (low === '{{match}}' || token === '$&') return cleanedMatch;
    if (token === '$$') return '$';
    const idx = Number.parseInt(groupIdx, 10);
    if (Number.isInteger(idx) && idx >= 1 && idx <= captures.length) {
      return trimSegment(captures[idx - 1] ?? '', trimStrings);
    }
    return token;
  });
}

function shouldApplyDisplayRule(rule, { role = 'assistant', depth = 0 } = {}) {
  if (!rule || rule.disabled || !rule.findRegex) return false;
  if (!rule.markdownOnly && rule.promptOnly) return false;

  const placement = Array.isArray(rule.placement) ? rule.placement : [];
  if (placement.length > 0 && !placement.includes(0)) {
    const expectedCode = role === 'user' ? 1 : 2;
    if (!placement.includes(expectedCode)) return false;
  }

  if (Number.isInteger(rule.minDepth) && depth < rule.minDepth) return false;
  if (Number.isInteger(rule.maxDepth) && depth > rule.maxDepth) return false;
  return true;
}

/**
 * 按规则顺序执行界面显示阶段的正则替换。
 */
export function applyDisplayRegex(rawText, rules = [], { role = 'assistant', depth = 0, charName = '', userName = '' } = {}) {
  let text = String(rawText ?? '');
  if (!text || !Array.isArray(rules) || !rules.length) return text;

  let ran = 0;
  for (const rule of rules) {
    if (ran >= MAX_ACTIVE_DISPLAY) break;
    if (!shouldApplyDisplayRule(rule, { role, depth })) continue;
    const regex = compileRuleRegex(rule, { charName, userName });
    if (!regex) continue;

    ran++;
    try {
      text = text.replace(regex, (fullMatch, ...args) => {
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
      // ignore faulty regex at runtime
    }
  }
  return text;
}

/**
 * 清理未匹配规则或流式阶段的原始交互标记（避免把生硬 XML 源码直接糊在对话里）。
 */
export function stripRawRichMarkup(text) {
  let s = String(text ?? '');
  if (!s) return s;

  s = s.replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '');
  s = s.replace(/<UpdateVariable(?:variable)?>([\s\S]*?)<\/UpdateVariable(?:variable)?>/gi, (_, inner) => {
    const patchCount = (inner.match(/"op"\s*:/g) || []).length;
    const note = patchCount > 0 ? tr('变量已更新 ({0} 项)', patchCount) : tr('状态变量更新记录');
    return `\n\n<details><summary>✦ ${note}</summary>\n\n\`\`\`json\n${inner.trim().slice(0, 6000)}\n\`\`\`\n</details>\n\n`;
  });
  return s;
}
