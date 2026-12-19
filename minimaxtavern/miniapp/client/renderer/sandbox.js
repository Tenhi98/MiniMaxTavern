import { tr, getLocale } from '../i18n.js';
/**
 * renderer/sandbox.js
 * 社区复杂卡 HTML 状态栏、交互终端与样式化卡片块的安全隔离沙箱管理器。
 *
 * 安全设计：
 * - iframe 使用 strict `sandbox="allow-scripts"`（无 `allow-same-origin`），无法触碰宿主机 DOM、Cookie 或接口；
 * - iframe 内置单向零外传 CSP（允许读取外部字体/样式/图片，彻底禁止 fetch / XHR / WebSocket / form 提交）；
 * - 按钮指令经 postMessage 校验 source 后仅填入底部输入框并聚焦，绝不静默发送或扣减模型额度。
 */
import { escapeHtml } from './markdown.js';

const INLINE_SAFE_TAGS = new Set([
  'DIV', 'SPAN', 'P', 'BR', 'HR', 'DETAILS', 'SUMMARY', 'STRONG', 'EM',
  'B', 'I', 'U', 'S', 'SMALL', 'SUB', 'SUP', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BLOCKQUOTE', 'PRE', 'CODE'
]);

const mountedFrames = new Map(); // frameId -> { iframe, onFillInput }
let messageBusBound = false;

function sanitizeInlineCss(styleText) {
  const s = String(styleText || '');
  if (!s) return '';
  if (/expres\x73ion\s*\(|javascript:|url\s*\(|@import|behavior\s*:/i.test(s)) {
    return '';
  }
  return s.slice(0, 4000);
}

/**
 * 净化纯静态 `<details>` 等轻量化 HTML，剥离一切脚本、样式表、外部请求和事件处理器。
 */
export function sanitizeInlineHtml(html) {
  const raw = String(html ?? '');
  if (!raw.trim()) return '';

  if (typeof DOMParser === 'undefined') {
    return raw
      .replace(/<(script|style|iframe|object|embed|svg|form|link|meta)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/<[^>]+>/g, tag => {
        const nameMatch = tag.match(/^<\/?\s*([a-zA-Z0-9-]+)/);
        const tagName = nameMatch ? nameMatch[1].toUpperCase() : '';
        return INLINE_SAFE_TAGS.has(tagName) ? tag : '';
      });
  }

  const doc = new DOMParser().parseFromString(raw, 'text/html');
  const walk = node => {
    if (node.nodeType === 3) {
      return document.createTextNode(node.nodeValue || '');
    }
    if (node.nodeType !== 1) return null;

    const tag = node.tagName.toUpperCase();
    if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'FORM', 'LINK', 'META'].includes(tag)) {
      return null;
    }

    if (!INLINE_SAFE_TAGS.has(tag)) {
      const frag = document.createDocumentFragment();
      for (const child of node.childNodes) {
        const cleanChild = walk(child);
        if (cleanChild) frag.appendChild(cleanChild);
      }
      return frag;
    }

    const cleanEl = document.createElement(tag.toLowerCase());
    if (tag === 'DETAILS' && node.hasAttribute('open')) {
      cleanEl.setAttribute('open', '');
    }
    if (node.hasAttribute('style')) {
      const safeCss = sanitizeInlineCss(node.getAttribute('style'));
      if (safeCss) cleanEl.setAttribute('style', safeCss);
    }
    for (const child of node.childNodes) {
      const cleanChild = walk(child);
      if (cleanChild) cleanEl.appendChild(cleanChild);
    }
    return cleanEl;
  };

  const out = document.createElement('div');
  for (const child of doc.body.childNodes) {
    const cleanChild = walk(child);
    if (cleanChild) out.appendChild(cleanChild);
  }
  return out.innerHTML;
}

function findBalancedTagEnd(src, startIdx, tagName) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'gi');
  const firstOpen = src.slice(startIdx).match(new RegExp(`^<${tagName}\\b[^>]*>`, 'i'));
  if (!firstOpen) return -1;

  let depth = 1;
  let cursor = startIdx + firstOpen[0].length;
  while (cursor < src.length && depth > 0) {
    openRe.lastIndex = cursor;
    closeRe.lastIndex = cursor;
    const nextOpen = openRe.exec(src);
    const nextClose = closeRe.exec(src);
    if (!nextClose) return -1;

    if (nextOpen && nextOpen.index < nextClose.index) {
      depth++;
      cursor = nextOpen.index + nextOpen[0].length;
    } else {
      depth--;
      cursor = nextClose.index + nextClose[0].length;
    }
  }
  return depth === 0 ? cursor : -1;
}

/**
 * 从已完成 Display 正则替换的消息文本中，提取围栏 HTML、完整 HTML 文档、带样式/脚本的块以及安全内联 `<details>`。
 */
export function extractRichBlocks(inputText, { allowSandbox = true } = {}) {
  let text = String(inputText ?? '');
  const blocks = [];

  const pushSandboxOrFallback = (rawHtml, isSimpleDetails = false) => {
    const idx = blocks.length;
    if (allowSandbox) {
      blocks.push({ kind: 'sandbox', html: rawHtml });
      return `\n\n\x00SANDBOX_${idx}\x00\n\n`;
    }
    if (isSimpleDetails || !/<script\b/i.test(rawHtml)) {
      blocks.push({ kind: 'inline', html: sanitizeInlineHtml(rawHtml) });
      return `\n\n\x00INLINEHTML_${idx}\x00\n\n`;
    }
    blocks.push({ kind: 'sandbox-off', html: '' });
    return `\n\n\x00SANDBOX_OFF_${idx}\x00\n\n`;
  };

  // 1) Fenced ```html code blocks containing real HTML markup
  text = text.replace(/```html\s*\r?\n([\s\S]*?)```/gi, (full, inner) => {
    if (!/<(?:!doctype\s+html|html|div|style|script|section|table|form|button|details)\b/i.test(inner)) {
      return full;
    }
    return pushSandboxOrFallback(inner.trim());
  });

  // 2) Standalone full HTML documents (<!doctype html>...</html> or <html>...</html>)
  text = text.replace(/(?:<!doctype\s+html\b[^>]*>\s*)?<html\b[\s\S]*?<\/html>/gi, full => {
    return pushSandboxOrFallback(full.trim());
  });

  // 3) Balanced top-level <div|details|section|table> with optional trailing/leading <style>/<script>
  const containerStartRe = /(?:<style\b[^>]*>[\s\S]*?<\/style>\s*)*<(div|details|section|table)\b/gi;
  let searchFrom = 0;
  let rebuilt = '';

  while (searchFrom < text.length) {
    containerStartRe.lastIndex = searchFrom;
    const match = containerStartRe.exec(text);
    if (!match) {
      rebuilt += text.slice(searchFrom);
      break;
    }

    const blockStart = match.index;
    const fullMatchPrefix = match[0];
    const tagName = match[1].toLowerCase();
    const tagStart = blockStart + fullMatchPrefix.length - (`<${tagName}`).length;
    const balancedEnd = findBalancedTagEnd(text, tagStart, tagName);
    if (balancedEnd < 0) {
      rebuilt += text.slice(searchFrom, blockStart + fullMatchPrefix.length);
      searchFrom = blockStart + fullMatchPrefix.length;
      continue;
    }

    // Consume immediately trailing <style>...</style> or <script>...</script> tags (e.g. night-sky UpdateVariable card)
    let endPos = balancedEnd;
    const tailSlice = text.slice(endPos);
    const tailExtras = tailSlice.match(/^(?:\s*<(?:style|script)\b[^>]*>[\s\S]*?<\/(?:style|script)>)+/i);
    if (tailExtras) {
      endPos += tailExtras[0].length;
    }

    const candidateHtml = text.slice(blockStart, endPos);
    const needsSandbox = /<(?:style|script|form|button|iframe)\b/i.test(candidateHtml) ||
      /\bstyle\s*=|night-sky-/i.test(candidateHtml);

    rebuilt += text.slice(searchFrom, blockStart);
    if (needsSandbox) {
      rebuilt += pushSandboxOrFallback(candidateHtml, tagName === 'details');
    } else if (tagName === 'details') {
      const idx = blocks.length;
      blocks.push({ kind: 'inline', html: sanitizeInlineHtml(candidateHtml) });
      rebuilt += `\n\n\x00INLINEHTML_${idx}\x00\n\n`;
    } else {
      rebuilt += candidateHtml;
    }
    searchFrom = endPos;
  }

  text = rebuilt;

  // Clean any leftover stray <style> blocks
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  return { text, blocks };
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj ?? null)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildCompatibilityShimScript({ frameId, floorIndex, charName, userName, rawMessageText, variables }) {
  const initPayload = escapeJsonForScript({
    frameId,
    floorIndex,
    charName,
    userName,
    rawMessageText: String(rawMessageText || '').slice(0, 120_000),
    variables: variables && typeof variables === 'object' ? variables : { stat_data: {} }
  });

  return `<script>
(function(){
  var __MT = ${initPayload};
  var __VARS = __MT.variables || { stat_data: {} };
  var __LISTENERS = {};

  function cloneDeep(v) {
    if (v === null || typeof v !== 'object') return v;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
  }

  function toPathParts(p) {
    if (Array.isArray(p)) return p.map(String);
    return String(p || '').replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
  }

  function safeGet(obj, path, defVal) {
    var parts = toPathParts(path);
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return defVal;
      var k = parts[i];
      if (!(k in cur)) return defVal;
      cur = cur[k];
    }
    return cur === undefined ? defVal : cur;
  }

  function safeSet(obj, path, val) {
    if (!obj || typeof obj !== 'object') return obj;
    var parts = toPathParts(path);
    var cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      var k = parts[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') return obj;
      if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    var last = parts[parts.length - 1];
    if (last && last !== '__proto__' && last !== 'constructor' && last !== 'prototype') {
      cur[last] = val;
    }
    return obj;
  }

  function safeHas(obj, path) {
    return safeGet(obj, path, '__MT_MISSING__') !== '__MT_MISSING__';
  }

  function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  }

  function isEmpty(v) {
    if (v === null || v === undefined) return true;
    if (typeof v === 'string' || Array.isArray(v)) return v.length === 0;
    if (typeof v === 'object') return Object.keys(v).length === 0;
    return false;
  }

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, Number(n) || 0));
  }

  function mergeDeep(target) {
    var out = target && typeof target === 'object' ? target : {};
    for (var a = 1; a < arguments.length; a++) {
      var src = arguments[a];
      if (!isPlainObject(src)) continue;
      Object.keys(src).forEach(function(k) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
        if (isPlainObject(src[k]) && isPlainObject(out[k])) mergeDeep(out[k], src[k]);
        else out[k] = cloneDeep(src[k]);
      });
    }
    return out;
  }

  if (!window._) {
    window._ = {
      get: safeGet,
      set: safeSet,
      has: safeHas,
      cloneDeep: cloneDeep,
      merge: mergeDeep,
      isPlainObject: isPlainObject,
      isEmpty: isEmpty,
      isEqual: function(a, b) { try { return JSON.stringify(a) === JSON.stringify(b); } catch(e) { return a === b; } },
      clamp: clamp
    };
  }

  // Event bus + MVU compatibility
  window.eventOn = function(evtName, fn) {
    if (typeof fn !== 'function') return;
    if (!__LISTENERS[evtName]) __LISTENERS[evtName] = [];
    __LISTENERS[evtName].push(fn);
  };
  window.eventOnce = function(evtName, fn) {
    if (typeof fn !== 'function') return;
    var wrap = function() {
      window.eventRemoveListener(evtName, wrap);
      fn.apply(null, arguments);
    };
    window.eventOn(evtName, wrap);
  };
  window.eventRemoveListener = function(evtName, fn) {
    var list = __LISTENERS[evtName];
    if (!list) return;
    __LISTENERS[evtName] = list.filter(function(x) { return x !== fn; });
  };
  function emitEvent(evtName, payload) {
    var list = __LISTENERS[evtName] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (e) {}
    }
  }

  window.getVariables = function() { return cloneDeep(__VARS); };
  window.getAllVariables = function() { return cloneDeep(__VARS); };
  window.getCurrentMessageId = function() { return __MT.floorIndex; };
  window.getChatMessages = function() {
    return [{
      message_id: __MT.floorIndex,
      name: __MT.charName,
      role: 'assistant',
      is_user: false,
      message: __MT.rawMessageText
    }];
  };
  window.Mvu = {
    events: { VARIABLE_UPDATE_ENDED: 'mvu:variable_update_ended' },
    getMvuData: function() { return cloneDeep(__VARS); }
  };
  window.waitGlobalInitialized = function() { return Promise.resolve(true); };
  window.YAML = window.YAML || {
    stringify: function(v) { try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); } },
    parse: function(s) { return JSON.parse(s); }
  };
  window.errorCatched = function(fn) {
    return function() {
      try {
        var r = fn.apply(this, arguments);
        if (r && typeof r.catch === 'function') r.catch(function(err) { console.error(err); });
        return r;
      } catch (err) {
        console.error(err);
      }
    };
  };
  window.triggerSlash = function(cmd) {
    var raw = String(cmd || '').trim();
    if (!raw) return;
    var text = raw;
    if (/^\\/(?:send|setinput)\\b/i.test(raw)) {
      text = raw
        .replace(/^\\/(?:send|setinput)\\s+/i, '')
        .replace(/\\|\\s*\\/(?:trigger|sendas)\\b[\\s\\S]*$/i, '')
        .trim();
    }
    if (text) {
      window.parent.postMessage({ type: 'mt-fill-input', frameId: __MT.frameId, text: text }, '*');
    }
  };
  window.fillInput = function(text) {
    window.triggerSlash(text);
  };
  window.MVU_CONTEXT = {
    charName: __MT.charName,
    userName: __MT.userName,
    floorIndex: __MT.floorIndex,
    get variables() { return cloneDeep(__VARS); }
  };
  window.TavernHelper = {
    getVariables: window.getVariables,
    getAllVariables: window.getAllVariables,
    getChatMessages: window.getChatMessages,
    getCurrentMessageId: window.getCurrentMessageId,
    triggerSlash: window.triggerSlash,
    eventOn: window.eventOn,
    eventOnce: window.eventOnce
  };

  // Micro jQuery ($) shim covering DOM queries, classes, CSS, slide animations & delegated events
  var __EV_STORE = new WeakMap();
  var __DATA_STORE = new WeakMap();
  function toCamel(s) {
    return String(s).replace(/-([a-z])/g, function(_, c) { return c.toUpperCase(); });
  }
  function parseHtmlFrag(html) {
    var tpl = document.createElement('template');
    tpl.innerHTML = String(html || '').trim();
    return Array.prototype.slice.call(tpl.content.childNodes).filter(function(n) { return n.nodeType === 1 || n.nodeType === 3; });
  }
  function normalizeNodes(input) {
    if (!input) return [];
    if (input instanceof JQ) return input.nodes.slice();
    if (typeof input === 'string') {
      var trimmed = input.trim();
      if (!trimmed) return [];
      if (trimmed[0] === '<') return parseHtmlFrag(trimmed);
      try { return Array.prototype.slice.call(document.querySelectorAll(trimmed)); } catch (e) { return []; }
    }
    if (input.nodeType || input === window || input === document) return [input];
    if (typeof input.length === 'number') return Array.prototype.slice.call(input);
    return [];
  }
  function showEl(el) {
    if (!el || el.nodeType !== 1) return;
    if (el.style.display === 'none') el.style.display = '';
    if (getComputedStyle(el).display === 'none') {
      var tag = el.tagName;
      var orig = el.getAttribute('data-mt-orig-display');
      el.style.display = orig || (tag === 'TR' ? 'table-row' : tag === 'SPAN' ? 'inline-block' : 'block');
    }
  }
  function hideEl(el) {
    if (!el || el.nodeType !== 1) return;
    var cur = getComputedStyle(el).display;
    if (cur && cur !== 'none') el.setAttribute('data-mt-orig-display', cur);
    el.style.display = 'none';
  }
  function runAnimCb(nodes, durOrCb, maybeCb) {
    var cb = typeof durOrCb === 'function' ? durOrCb : (typeof maybeCb === 'function' ? maybeCb : null);
    if (cb && nodes.length) {
      setTimeout(function() { cb.call(nodes[0]); postHeight(); }, 16);
    } else {
      postHeight();
    }
  }

  function JQ(sel, ctx) {
    if (typeof sel === 'function') {
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', sel);
      else setTimeout(sel, 0);
      this.nodes = [document];
      return this;
    }
    if (ctx && typeof sel === 'string' && sel.trim()[0] !== '<') {
      var roots = normalizeNodes(ctx);
      var collected = [];
      for (var i = 0; i < roots.length; i++) {
        if (roots[i].querySelectorAll) {
          Array.prototype.push.apply(collected, roots[i].querySelectorAll(sel));
        }
      }
      this.nodes = collected;
    } else {
      this.nodes = normalizeNodes(sel);
    }
    this.length = this.nodes.length;
    for (var j = 0; j < this.nodes.length; j++) this[j] = this.nodes[j];
  }

  var proto = JQ.prototype;
  proto.each = function(fn) {
    for (var i = 0; i < this.nodes.length; i++) {
      if (fn.call(this.nodes[i], i, this.nodes[i]) === false) break;
    }
    return this;
  };
  proto.eq = function(i) { return new JQ(this.nodes[i < 0 ? this.nodes.length + i : i] || []); };
  proto.first = function() { return this.eq(0); };
  proto.last = function() { return this.eq(-1); };
  proto.text = function(val) {
    if (val === undefined) return this.nodes[0] ? (this.nodes[0].textContent || '') : '';
    var s = val === null ? '' : String(val);
    return this.each(function() { this.textContent = s; });
  };
  proto.html = function(val) {
    if (val === undefined) return this.nodes[0] ? (this.nodes[0].innerHTML || '') : '';
    var s = val === null ? '' : String(val);
    this.each(function() { this.innerHTML = s; });
    postHeight();
    return this;
  };
  proto.val = function(val) {
    if (val === undefined) return this.nodes[0] ? (this.nodes[0].value ?? '') : '';
    var s = val === null ? '' : String(val);
    return this.each(function() { this.value = s; });
  };
  proto.attr = function(k, v) {
    if (v === undefined) return this.nodes[0] && this.nodes[0].getAttribute ? this.nodes[0].getAttribute(k) : undefined;
    return this.each(function() {
      if (v === null) this.removeAttribute(k);
      else this.setAttribute(k, String(v));
    });
  };
  proto.prop = function(k, v) {
    if (v === undefined) return this.nodes[0] ? this.nodes[0][k] : undefined;
    return this.each(function() { this[k] = v; });
  };
  proto.data = function(k, v) {
    var el = this.nodes[0];
    if (v === undefined) {
      if (!el) return undefined;
      var store = __DATA_STORE.get(el);
      if (store && k in store) return store[k];
      if (el.dataset && toCamel(k) in el.dataset) return el.dataset[toCamel(k)];
      return el.getAttribute ? el.getAttribute('data-' + k) : undefined;
    }
    return this.each(function() {
      var st = __DATA_STORE.get(this) || {};
      st[k] = v;
      __DATA_STORE.set(this, st);
    });
  };
  proto.css = function(prop, val) {
    if (typeof prop === 'string' && val === undefined) {
      var el = this.nodes[0];
      if (!el || el.nodeType !== 1) return '';
      return getComputedStyle(el).getPropertyValue(prop) || el.style[toCamel(prop)] || '';
    }
    return this.each(function() {
      if (!this.style) return;
      if (typeof prop === 'object' && prop !== null) {
        for (var key in prop) {
          if (key.indexOf('--') === 0) this.style.setProperty(key, String(prop[key]));
          else this.style[toCamel(key)] = typeof prop[key] === 'number' && !/^(opacity|zIndex|fontWeight|lineHeight|flexGrow|flexShrink)$/i.test(toCamel(key))
            ? prop[key] + 'px' : String(prop[key]);
        }
      } else if (typeof prop === 'string') {
        if (prop.indexOf('--') === 0) this.style.setProperty(prop, String(val));
        else this.style[toCamel(prop)] = String(val);
      }
    });
  };
  proto.addClass = function(cls) {
    var list = String(cls || '').split(/\\s+/).filter(Boolean);
    return this.each(function() { if (this.classList) list.forEach(function(c) { this.classList.add(c); }, this); });
  };
  proto.removeClass = function(cls) {
    var list = String(cls || '').split(/\\s+/).filter(Boolean);
    return this.each(function() { if (this.classList) list.forEach(function(c) { this.classList.remove(c); }, this); });
  };
  proto.toggleClass = function(cls, force) {
    var list = String(cls || '').split(/\\s+/).filter(Boolean);
    return this.each(function() {
      if (!this.classList) return;
      list.forEach(function(c) { force === undefined ? this.classList.toggle(c) : this.classList.toggle(c, Boolean(force)); }, this);
    });
  };
  proto.hasClass = function(cls) {
    return this.nodes[0] && this.nodes[0].classList ? this.nodes[0].classList.contains(cls) : false;
  };
  proto.find = function(sel) {
    var out = [];
    this.each(function() {
      if (this.querySelectorAll) Array.prototype.push.apply(out, this.querySelectorAll(sel));
    });
    return new JQ(out);
  };
  proto.closest = function(sel) {
    var out = [];
    this.each(function() {
      var m = this.closest ? this.closest(sel) : null;
      if (m && out.indexOf(m) === -1) out.push(m);
    });
    return new JQ(out);
  };
  proto.parent = function() {
    var out = [];
    this.each(function() { if (this.parentElement && out.indexOf(this.parentElement) === -1) out.push(this.parentElement); });
    return new JQ(out);
  };
  proto.children = function(sel) {
    var out = [];
    this.each(function() {
      Array.prototype.forEach.call(this.children || [], function(c) {
        if (!sel || (c.matches && c.matches(sel))) out.push(c);
      });
    });
    return new JQ(out);
  };
  proto.next = function(sel) {
    var out = [];
    this.each(function() {
      var n = this.nextElementSibling;
      if (n && (!sel || (n.matches && n.matches(sel)))) out.push(n);
    });
    return new JQ(out);
  };
  proto.prev = function(sel) {
    var out = [];
    this.each(function() {
      var n = this.previousElementSibling;
      if (n && (!sel || (n.matches && n.matches(sel)))) out.push(n);
    });
    return new JQ(out);
  };
  proto.empty = function() { return this.each(function() { this.innerHTML = ''; }); };
  proto.remove = function() { return this.each(function() { if (this.parentNode) this.parentNode.removeChild(this); }); };
  proto.append = function(content) {
    var items = normalizeNodes(content);
    return this.each(function(idx) {
      for (var i = 0; i < items.length; i++) {
        this.appendChild(idx === 0 ? items[i] : items[i].cloneNode(true));
      }
    });
  };
  proto.prepend = function(content) {
    var items = normalizeNodes(content);
    return this.each(function(idx) {
      for (var i = items.length - 1; i >= 0; i--) {
        this.insertBefore(idx === 0 ? items[i] : items[i].cloneNode(true), this.firstChild);
      }
    });
  };
  proto.show = function() { this.each(function() { showEl(this); }); postHeight(); return this; };
  proto.hide = function() { this.each(function() { hideEl(this); }); postHeight(); return this; };
  proto.toggle = function(force) {
    this.each(function() {
      var visible = getComputedStyle(this).display !== 'none';
      if (force === undefined ? !visible : force) showEl(this);
      else hideEl(this);
    });
    postHeight();
    return this;
  };
  proto.slideDown = function(d, cb) { this.each(function() { showEl(this); }); runAnimCb(this.nodes, d, cb); return this; };
  proto.slideUp = function(d, cb) { this.each(function() { hideEl(this); }); runAnimCb(this.nodes, d, cb); return this; };
  proto.slideToggle = function(d, cb) {
    this.each(function() {
      if (getComputedStyle(this).display === 'none') showEl(this);
      else hideEl(this);
    });
    runAnimCb(this.nodes, d, cb);
    return this;
  };
  proto.fadeIn = proto.slideDown;
  proto.fadeOut = proto.slideUp;
  proto.is = function(sel) {
    var el = this.nodes[0];
    if (!el) return false;
    if (sel === ':visible') return el.nodeType === 1 && getComputedStyle(el).display !== 'none';
    return el.matches ? el.matches(sel) : false;
  };
  proto.focus = function() { if (this.nodes[0] && this.nodes[0].focus) this.nodes[0].focus(); return this; };
  proto.on = function(events, selOrFn, maybeFn) {
    var selector = typeof selOrFn === 'string' ? selOrFn : null;
    var handler = selector ? maybeFn : selOrFn;
    if (typeof handler !== 'function') return this;
    var evNames = String(events || '').split(/\\s+/).filter(Boolean);
    return this.each(function() {
      var el = this;
      var rec = __EV_STORE.get(el) || [];
      evNames.forEach(function(ev) {
        var wrapped = function(e) {
          if (selector) {
            var target = e.target && e.target.closest ? e.target.closest(selector) : null;
            if (!target || !el.contains(target)) return;
            handler.call(target, e);
          } else {
            handler.call(el, e);
          }
        };
        el.addEventListener(ev, wrapped);
        rec.push({ ev: ev, wrapped: wrapped });
      });
      __EV_STORE.set(el, rec);
    });
  };
  proto.off = function(events) {
    var filterSet = events ? String(events).split(/\\s+/).filter(Boolean) : null;
    return this.each(function() {
      var rec = __EV_STORE.get(this);
      if (!rec) return;
      var kept = [];
      for (var i = 0; i < rec.length; i++) {
        if (!filterSet || filterSet.indexOf(rec[i].ev) !== -1) {
          this.removeEventListener(rec[i].ev, rec[i].wrapped);
        } else {
          kept.push(rec[i]);
        }
      }
      __EV_STORE.set(this, kept);
    });
  };
  proto.click = function(fn) {
    if (typeof fn === 'function') return this.on('click', fn);
    return this.each(function() { if (typeof this.click === 'function') this.click(); else this.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  };
  proto.trigger = function(evName) {
    return this.each(function() { this.dispatchEvent(new Event(evName, { bubbles: true })); });
  };

  function dollar(sel, ctx) { return new JQ(sel, ctx); }
  dollar.fn = proto;
  if (!window.$) window.$ = dollar;
  if (!window.jQuery) window.jQuery = dollar;

  // Live variable updates broadcast from host workbench
  window.addEventListener('message', function(e) {
    if (e.data && e.data.type === 'mt-vars-updated' && e.data.variables) {
      __VARS = e.data.variables;
      emitEvent('mvu:variable_update_ended', cloneDeep(__VARS));
      postHeight();
    }
  });

  // Auto-resize notifier
  var lastPostedH = 0;
  function postHeight() {
    try {
      var docEl = document.documentElement;
      var body = document.body;
      if (!body) return;
      var h = Math.max(body.scrollHeight || 0, body.offsetHeight || 0, docEl ? docEl.scrollHeight : 0);
      if (h > 0 && Math.abs(h - lastPostedH) >= 2) {
        lastPostedH = h;
        window.parent.postMessage({ type: 'mt-resize', frameId: __MT.frameId, height: h }, '*');
      }
    } catch (e) {}
  }

  window.addEventListener('load', function() {
    postHeight();
    setTimeout(postHeight, 80);
    setTimeout(postHeight, 350);
  });
  document.addEventListener('DOMContentLoaded', function() {
    postHeight();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(postHeight).observe(document.body);
    }
    if (typeof MutationObserver !== 'undefined' && document.body) {
      new MutationObserver(postHeight).observe(document.body, { childList: true, subtree: true, attributes: true });
    }
  });
})();
<\/script>`;
}

/**
 * 构建完整、零外传的 `iframe[srcdoc]` HTML 文档。
 */
export function buildSandboxSrcdoc(rawHtml, { frameId, floorIndex = 0, charName = tr('角色'), userName = tr('旅人'), rawMessageText = '', variables = null } = {}) {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https:; font-src https: data:; img-src https: data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';" />`;
  const baseStyle = `<style>
    html, body {
      margin: 0;
      padding: 0;
      background: transparent;
      color: #f0ebe3;
      font-family: "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
      font-size: 14px;
      line-height: 1.55;
      overflow-x: hidden;
    }
    * { box-sizing: border-box; }
  </style>`;
  const shim = buildCompatibilityShimScript({ frameId, floorIndex, charName, userName, rawMessageText, variables });

  let src = String(rawHtml || '').trim();
  const isFullDoc = /<(?:!doctype\s+html|html)\b/i.test(src);

  if (isFullDoc) {
    src = src.replace(/<!doctype\s+html[^>]*>/i, '');
    const headMatch = src.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
    const bodyMatch = src.match(/<body\b([^>]*)>([\s\S]*?)<\/body>/i);

    let headInner = headMatch ? headMatch[1] : '';
    // Strip any meta CSP tags in card HTML so our strict CSP meta remains authoritative
    headInner = headInner.replace(/<meta[^>]*Content-Security-Policy[^>]*>/gi, '');

    const bodyAttrs = bodyMatch ? bodyMatch[1] : '';
    let bodyInner = bodyMatch ? bodyMatch[2] : src.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '').replace(/<\/?html\b[^>]*>/gi, '');
    // Preserve trailing scripts placed after </body> if any
    if (bodyMatch) {
      const afterBody = src.slice(bodyMatch.index + bodyMatch[0].length).replace(/<\/html\s*>/gi, '').trim();
      if (afterBody) bodyInner += '\n' + afterBody;
    }

    return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${cspMeta}
${baseStyle}
${shim}
${headInner}
</head>
<body${bodyAttrs}>
${bodyInner}
</body>
</html>`;
  }

  return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${cspMeta}
${baseStyle}
${shim}
</head>
<body>
${src}
</body>
</html>`;
}

function ensureMessageBus() {
  if (messageBusBound || typeof window === 'undefined') return;
  messageBusBound = true;
  window.addEventListener('message', event => {
    const data = event.data;
    if (!data || typeof data !== 'object' || typeof data.frameId !== 'string') return;
    const entry = mountedFrames.get(data.frameId);
    if (!entry || !entry.iframe || event.source !== entry.iframe.contentWindow) return;

    if (data.type === 'mt-resize') {
      const h = Math.max(48, Math.min(2400, Math.round(Number(data.height) || 120) + 4));
      entry.iframe.style.height = `${h}px`;
    } else if (data.type === 'mt-fill-input') {
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (text && typeof entry.onFillInput === 'function') {
        entry.onFillInput(text);
      }
    }
  });
}

/**
 * 将渲染阶段生成的 `.mt-sandbox-host` 占位容器水合为严格隔离的 `iframe[sandbox="allow-scripts"]`。
 */
export function mountSandboxFrames(containerEl, specsMap, { onFillInput } = {}) {
  if (!containerEl || typeof document === 'undefined') return;
  ensureMessageBus();

  // Prune stale detached frames
  for (const [id, entry] of [...mountedFrames.entries()]) {
    if (!entry.iframe?.isConnected) {
      mountedFrames.delete(id);
    }
  }

  if (!specsMap || !specsMap.size) return;

  containerEl.querySelectorAll('.mt-sandbox-host[data-frame-id]').forEach(host => {
    const frameId = host.dataset.frameId;
    const spec = specsMap.get(frameId);
    if (!spec) return;

    const iframe = document.createElement('iframe');
    iframe.className = 'mt-sandbox-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', tr("卡片互动状态栏（安全隔离沙箱）"));
    iframe.style.height = '180px';
    iframe.srcdoc = buildSandboxSrcdoc(spec.html, {
      frameId,
      floorIndex: spec.floorIndex ?? 0,
      charName: spec.charName || tr("角色"),
      userName: spec.userName || tr("旅人"),
      rawMessageText: spec.rawMessageText || '',
      variables: spec.variables || null
    });

    host.innerHTML = '';
    host.appendChild(iframe);
    mountedFrames.set(frameId, { iframe, onFillInput });
  });
}

/**
 * 当用户在工作台手动修改变量时，实时推送给页面上所有存活的沙箱 iframe，免重载同步刷新！
 */
export function broadcastVariablesToSandboxes(variables) {
  for (const [id, entry] of [...mountedFrames.entries()]) {
    if (!entry.iframe?.isConnected || !entry.iframe.contentWindow) {
      mountedFrames.delete(id);
      continue;
    }
    try {
      entry.iframe.contentWindow.postMessage({
        type: 'mt-vars-updated',
        variables: variables || { stat_data: {} }
      }, '*');
    } catch { /* ignore */ }
  }
}

export function renderPlaceholderFallbackHtml(rawHtml) {
  return `<div class="mt-sandbox-off">${tr("📦 已隐藏交互界面：{0}", escapeHtml(rawHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || tr("状态面板")))}</div>`;
}
