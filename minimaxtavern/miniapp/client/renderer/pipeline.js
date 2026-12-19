import { tr } from '../i18n.js';
/**
 * renderer/pipeline.js
 * 消息渲染扩展管道：
 * - 第一阶段内置：安全 Markdown + `<think>` 折叠 + 玩家 DIY 钩子
 * - 第二阶段内置：显示阶段正则美化 + 安全隔离沙箱 HTML 状态栏 + 实时变量广播
 *
 * DIY 用法示例：
 *   import { registerTextTransform } from './renderer/pipeline.js';
 *   registerTextTransform('my-cleaner', text => text.replace(/\[状态\].*$/gm, ''));
 */
import { renderSafeMarkdown, escapeHtml } from './markdown.js';
import { applyDisplayRegex, stripRawRichMarkup } from './regex.js';
import {
  extractRichBlocks,
  mountSandboxFrames,
  broadcastVariablesToSandboxes
} from './sandbox.js';

const textTransforms = [];
const postRenderHooks = [];
const pendingSandboxSpecs = new Map();
let frameSeq = 0;

/**
 * Begin a fresh full-chat render pass (clears pending sandbox spec queue).
 */
export function beginRenderCycle() {
  pendingSandboxSpecs.clear();
}

/**
 * Queue arbitrary sandboxed HTML (e.g., from a custom DIY widget) for mounting after DOM render.
 */
export function queueSandboxHtml(html, context = {}) {
  const frameId = `mt-frame-${++frameSeq}`;
  pendingSandboxSpecs.set(frameId, {
    html: String(html || ''),
    floorIndex: Number.isInteger(context.floorIndex) ? context.floorIndex : 0,
    charName: context.charName || tr("角色"),
    userName: context.userName || tr("旅人"),
    rawMessageText: context.rawMessageText || '',
    variables: context.variables || null
  });
  return frameId;
}

/**
 * Register a deterministic text transform (e.g. DIY text formatters).
 */
export function registerTextTransform(name, fn) {
  if (typeof fn !== 'function') return;
  textTransforms.push({ name, fn });
}

/**
 * Register a post-render DOM mount hook.
 */
export function registerPostRenderHook(name, fn) {
  if (typeof fn !== 'function') return;
  postRenderHooks.push({ name, fn });
}

/**
 * Render message text safely through regex transforms, sandbox extraction, and Markdown renderer.
 */
export function renderMessageHtml(rawText, context = {}) {
  let text = String(rawText ?? '');
  for (const t of textTransforms) {
    try {
      const next = t.fn(text, context);
      if (typeof next === 'string') text = next;
    } catch {
      // Never allow a faulty DIY transform to break message display
    }
  }

  if (context.streaming) {
    return renderSafeMarkdown(stripRawRichMarkup(text));
  }

  const charName = context.card?.name || tr("角色");
  const userName = context.chat?.user || tr("旅人");
  const role = context.msg?.role || 'assistant';
  const depth = Number.isInteger(context.depth) ? context.depth : 0;
  const rules = [
    ...(Array.isArray(context.cardRegexScripts) ? context.cardRegexScripts : []),
    ...(Array.isArray(context.globalRegexScripts) ? context.globalRegexScripts : [])
  ];

  if (rules.length) {
    text = applyDisplayRegex(text, rules, { role, depth, charName, userName });
  }

  const allowSandbox = context.allowSandbox !== false;
  const { text: afterBlocks, blocks } = extractRichBlocks(text, { allowSandbox });
  const cleaned = stripRawRichMarkup(afterBlocks);
  let html = renderSafeMarkdown(cleaned);

  if (blocks.length) {
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (block.kind === 'inline') {
        const tokenRe = new RegExp(`(?:<p>)?\\x00INLINEHTML_${i}\\x00(?:</p>)?`, 'g');
        html = html.replace(tokenRe, `<div class="inline-details-card">${block.html}</div>`);
      } else if (block.kind === 'sandbox-off') {
        const tokenRe = new RegExp(`(?:<p>)?\\x00SANDBOX_OFF_${i}\\x00(?:</p>)?`, 'g');
        html = html.replace(
          tokenRe,
          `<div class="mt-sandbox-off">${tr("📦 已暂停显示卡片互动界面，可在「📊 状态/规则」面板开启。")}</div>`
        );
      } else if (block.kind === 'sandbox') {
        const frameId = `mt-frame-${++frameSeq}`;
        pendingSandboxSpecs.set(frameId, {
          html: block.html,
          floorIndex: Number.isInteger(context.msgIndex) ? context.msgIndex : 0,
          charName,
          userName,
          rawMessageText: rawText,
          variables: context.variables || null
        });
        const tokenRe = new RegExp(`(?:<p>)?\\x00SANDBOX_${i}\\x00(?:</p>)?`, 'g');
        html = html.replace(
          tokenRe,
          `<div class="mt-sandbox-wrap">
            <div class="mt-sandbox-bar">
              <span>${tr("✦ 卡片互动界面（安全隔离沙箱）")}</span>
              <button type="button" class="btn-xs btn-outline" data-action="toggle-sandbox-collapse">${tr("收起 ▲")}</button>
            </div>
            <div class="mt-sandbox-host" data-frame-id="${escapeHtml(frameId)}"></div>
          </div>`
        );
      }
    }
  }

  return html;
}

/**
 * Render collapsible `<think>` reasoning block if present.
 */
export function renderThinkingHtml(thinkText, { open = false, streaming = false } = {}) {
  if (!thinkText || !thinkText.trim()) return '';
  const label = streaming ? tr("正在思考中…") : tr("思考过程（{0} 字）", thinkText.length);
  return `
    <details class="think-box" ${open || streaming ? 'open' : ''}>
      <summary>✦ ${escapeHtml(label)}</summary>
      <div class="think-content">${escapeHtml(thinkText)}</div>
    </details>
  `;
}

export function runPostRenderHooks(containerEl, context = {}) {
  mountSandboxFrames(containerEl, pendingSandboxSpecs, {
    onFillInput: context.onFillInput
  });
  for (const h of postRenderHooks) {
    try { h.fn(containerEl, context); } catch { /* ignore */ }
  }
}

export { broadcastVariablesToSandboxes };
