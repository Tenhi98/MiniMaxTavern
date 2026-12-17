/**
 * core/openings.mjs
 * 零依赖多开场白与安全 HTML 选单提取器。
 * - 支持标准 CCv2/CCv3 的 `first_mes` + `alternate_greetings`
 * - 自动识别常见社区互动卡的 HTML 开局选单按钮（如 switchToOpening / switchSwipe），
 *   不执行任何脚本，直接提取为原生可选开局列表。
 */

const MAX_GREETING_LEN = 200_000;
const MAX_TOTAL_LEN = 2_000_000;
const MAX_ALT_COUNT = 256;

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…'
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const num = code[1]?.toLowerCase() === 'x'
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      if (Number.isFinite(num) && num > 0 && num <= 0x10ffff) {
        try { return String.fromCodePoint(num); } catch { return match; }
      }
      return match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function stripTagsToText(html) {
  let s = html
    .replace(/<(script|style|template|iframe|object|embed|noscript|svg|audio|video|canvas|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:div|p|h[1-6]|li|tr|section|article|header|details|summary|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractOpeningButtons(html) {
  const buttons = new Map();
  // Match <button ... onclick="switchToOpening(1)">Title</button> or <a ...>
  const regex = /<(?:button|a)\b([^>]*)>([\s\S]*?)<\/(?:button|a)>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const attrs = match[1] || '';
    const inner = match[2] || '';
    const clickMatch = /onclick\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const handler = clickMatch ? (clickMatch[1] || clickMatch[2] || '') : '';
    const fnMatch = /(?:switchToOpening|switchOpening|switchSwipe)\s*\(\s*(\d{1,4})\b/i.exec(handler);
    if (!fnMatch) continue;
    const idx = Number(fnMatch[1]);
    const label = stripTagsToText(inner)
      .replace(/\s+/g, ' ')
      .replace(/^界面\s*\d+\s*[-—:：]\s*/, '')
      .trim()
      .slice(0, 70);
    if (label) {
      buttons.set(idx, label);
    }
  }
  return buttons;
}

export function prepareRawOpening(source) {
  if (typeof source !== 'string') return '';
  return source
    .replace(/\r\n?/g, '\n')
    .replace(/<user>/gi, '{{user}}')
    .replace(/<char>/gi, '{{char}}')
    .trim();
}

/**
 * Clean a single greeting text safely while preserving readable story text.
 * @param {string} source
 */
export function cleanSceneText(source) {
  if (typeof source !== 'string') return '';
  let s = source
    .replace(/\r\n?/g, '\n')
    .replace(/<UpdateVariable(?:variable)?\b[^>]*>[\s\S]*?(?:<\/UpdateVariable(?:variable)?>|$)/gi, '')
    .replace(/<(?:character_creation_panel|prts_generator)\b[^>]*>[\s\S]*?<\/(?:character_creation_panel|prts_generator)>/gi, '')
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '')
    .replace(/<user>/gi, '{{user}}')
    .replace(/<char>/gi, '{{char}}')
    .replace(/<%[\s\S]*?(?:%>|$)/g, '')
    .trim();

  const looksHtml = /<!doctype\s+html|<\/?(?:html|head|body|div|style|script|button|section|table|main)\b[^>]*>|^\s*```html\b/im.test(s);
  if (looksHtml) {
    s = s.replace(/^\s*```(?:html|javascript|js|css)?\s*$/gmi, '');
    s = stripTagsToText(s);
  }
  return s.trim();
}

/**
 * Build structured openings metadata for a card.
 * @param {string} firstMes
 * @param {string[]} alternateGreetings
 */
export function extractOpenings(firstMes = '', alternateGreetings = []) {
  const alts = Array.isArray(alternateGreetings)
    ? alternateGreetings.slice(0, MAX_ALT_COUNT).map(x => (typeof x === 'string' ? x.trim() : ''))
    : [];

  const allRaw = [typeof firstMes === 'string' ? firstMes.trim() : '', ...alts];
  let totalLen = 0;
  for (const item of allRaw) {
    if (item.length > MAX_GREETING_LEN) {
      throw new Error('单条开场白超过 20 万字符上限');
    }
    totalLen += item.length;
  }
  if (totalLen > MAX_TOTAL_LEN) {
    throw new Error('全部开场白总长度超过 200 万字符上限');
  }

  const firstRaw = allRaw[0] || '';
  const buttons = extractOpeningButtons(firstRaw);
  const looksLikeMenu = allRaw.length > 1 && (
    [...buttons.keys()].some(n => n > 0 && n < allRaw.length) ||
    (/<script\b/i.test(firstRaw) && /<button\b/i.test(firstRaw))
  );

  const hasRichMarkup = looksLikeMenu || allRaw.some(item =>
    /<(?:html|script|style|button|iframe|character_creation_panel|npc_status_panel|prts_generator)\b|<%|<UpdateVariable|<StatusPlaceHolderImpl/i.test(item)
  );

  const options = [];
  for (let i = 0; i < allRaw.length; i++) {
    const raw = allRaw[i];
    if (!raw) continue;
    if (looksLikeMenu && i === 0) continue; // skip pure HTML menu wrapper as playable text
    const cleaned = cleanSceneText(raw);
    const rawText = prepareRawOpening(raw);
    if (!cleaned && !rawText) continue;
    const baseLabelSource = cleaned || rawText.replace(/<[^>]+>/g, '');
    const fallbackTitle = i === 0
      ? '默认开场'
      : `开场 ${i} · ${baseLabelSource.replace(/\s+/g, ' ').slice(0, 24)}`;
    options.push({
      index: i,
      title: buttons.get(i) || fallbackTitle,
      text: cleaned || baseLabelSource,
      rawText,
      preview: baseLabelSource.replace(/\s+/g, ' ').slice(0, 100)
    });
  }

  // If menu stripping removed everything, fall back to index 0 text
  if (!options.length && firstRaw) {
    const cleaned = cleanSceneText(firstRaw);
    const rawText = prepareRawOpening(firstRaw);
    if (cleaned || rawText) {
      const baseLabelSource = cleaned || rawText.replace(/<[^>]+>/g, '');
      options.push({
        index: 0,
        title: '默认开场',
        text: cleaned || baseLabelSource,
        rawText,
        preview: baseLabelSource.replace(/\s+/g, ' ').slice(0, 100)
      });
    }
  }

  return {
    options,
    isMenu: looksLikeMenu,
    hasRichMarkup,
    menuNotes: looksLikeMenu ? cleanSceneText(firstRaw).slice(0, 4000) : ''
  };
}
