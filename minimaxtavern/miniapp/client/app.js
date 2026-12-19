import { tr, setLocale, getLocale, loreReason } from './i18n.js';
import { saveCardAs, cardFileStem } from './card-save.js';
/**
 * app.js
 * MiniMaxTavern 前端主控模块：
 * - 状态管理与事件委派（100% CSP 友好，无内联 onclick）
 * - 三套布局壳切换（样式 A 默认沉浸三栏 / 样式 B 星灯极简双栏 / 样式 C 经典 ST 顶部抽屉）
 * - 完整角色扮演核心循环（SSE 流式、Swipe 换一条、重摇、续写、编辑/删除楼层、多开场白、分支、拖拽导入）
 */
import { initApi, post, streamGenerate } from './api.js';
import { escapeHtml } from './renderer/markdown.js';
import {
  beginRenderCycle,
  broadcastVariablesToSandboxes,
  renderMessageHtml,
  renderThinkingHtml,
  runPostRenderHooks
} from './renderer/pipeline.js';
import {
  renderAvatarHtml,
  formatModelLabel,
  renderWorldPanel,
  renderMemoryPanel,
  renderCompatPanel,
  renderPresetPanel,
  renderCardPersonaPanel,
  renderProviderStylePanel
} from './panels/workbench.js';
import { renderWidgetsPanel, rollDiceNotation } from './panels/widgets.js';
import { speakText, stopSpeaking, cleanTextForSpeech } from './renderer/tts.js';
import {
  renderCardEditorModal,
  renderWorldbookEditorModal,
  renderRegexEditorModal,
  renderPanelModal,
  renderBranchModal,
  renderDeleteMessageModal,
  renderSaveSlotsModal,
  renderPromptPreviewModal,
  renderGroupEditorModal,
  renderImagePromptModal,
  renderVideoPromptModal,
  renderWidgetEditorModal,
  renderExportDirModal
} from './panels/modals.js';

const $ = (sel, root = document) => root.querySelector(sel);

const ui = {
  state: null,          // server state: cards, chats, worldbooks, presets, personas, settings
  status: null,         // server status: bridge, activeProvider, activeApiProfile
  chat: null,           // active loaded chat
  view: 'home',         // 'home' | 'cards' | 'chat'
  worldPreview: null,   // live worldbook preview for active chat

  // Layout chrome states
  leftOpen: !window.matchMedia('(max-width: 720px)').matches,
  rightOpen: !window.matchMedia('(max-width: 980px)').matches,      // Style A right workbench drawer
  rightTab: 'world',    // 'world' | 'preset' | 'card' | 'provider'
  classicDrawer: null,  // Style C top drawer: null | 'provider' | 'preset' | 'world' | 'card' | 'stories'

  // Editing / Generation / Modals
  editingMsgId: null,
  generating: false,
  aborting: false,
  genStartedAt: 0,
  genStage: 'dispatching',
  genStageModel: '',
  genAbortController: null,
  genElapsedTimer: null,
  worldPreviewSeq: 0,
  streamUserText: '',
  streamProse: '',
  streamThink: '',
  streamMode: 'send',
  drafts: new Map(),    // chatId -> unsent text
  failures: new Map(),  // chatId -> error string

  modal: null,          // null | 'card-editor' | 'worldbook-editor' | 'regex-editor' | 'panel' | 'branch' | 'delete-msg' | 'save-slots' | 'prompt-preview' | 'group-editor' | 'image-prompt' | 'video-prompt' | 'widget-editor'
  modalData: null,
  regexImportScope: 'global',
  regexImportCardId: '',

  // Stage 3 & Stage 4 interactive states
  storySearch: '',
  cardSearch: '',
  cardTag: '',
  floorSearchOpen: false,
  floorSearch: '',
  floorHitIdx: 0,
  saveSlotFilter: '',
  diceResult: null,
  speakingMsgId: null,
  summaryBusy: false,
  imageBusyMsgId: '',
  videoJobs: new Map(), // messageId -> active Hailuo video job
  videoPollTimer: null,
  groupNextSpeakerId: ''
};

let toastTimer = null;
function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  clearTimeout(toastTimer);
  el.textContent = msg;
  el.hidden = false;
  toastTimer = setTimeout(() => { el.hidden = true; }, 4500);
}

function getCard(cardId) {
  return ui.state?.cards?.find(c => c.id === cardId) || null;
}

function getActiveSwipe(msg) {
  if (!msg?.swipes?.length) return { text: '', think: '', model: '', usage: null, lore: [] };
  const idx = Math.max(0, Math.min(msg.swipeId || 0, msg.swipes.length - 1));
  return msg.swipes[idx];
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    : d.toLocaleDateString(getLocale(), { month: 'numeric', day: 'numeric' });
}

function applyThemeAttrs() {
  const s = ui.state?.settings;
  if (!s) return;
  document.body.dataset.layout = s.layout || 'modern-3pane';
  document.body.dataset.backdrop = s.backdrop || 'snow-inn';
  document.documentElement.style.setProperty('--msg-font-size', `${s.fontSize || 15}px`);
}

function getHostModelLabel(modelId) {
  return formatModelLabel(modelId, ui.status?.hostModels);
}

function getEffectiveBridgeModel() {
  const chosen = ui.state?.settings?.bridgeModel || 'follow-session';
  const sessionModel = ui.status?.bridge?.sessionModel || ui.status?.bridge?.model || '';
  return chosen !== 'follow-session' ? chosen : sessionModel;
}

function openingTitle(opening) {
  if (opening.title === '默认开场') return tr('默认开场');
  const match = /^开场 (\d+) · (.*)$/.exec(opening.title);
  return match ? tr('开场 {0} · {1}', match[1], match[2]) : opening.title;
}

function applyLanguage(language) {
  setLocale(language);
  document.documentElement.lang = getLocale();
  document.title = tr('MiniMaxTavern · 原生酒馆');
  $('#drop-overlay strong').textContent = tr('松开即可导入角色卡');
  $('#drop-overlay .drop-box > span').textContent = tr('支持标准 CCv2 / CCv3 PNG 与 JSON（16 MB 以内）');
}

function renderLanguageButton() {
  const english = getLocale() === 'en';
  return `<button class="btn-xs btn-outline language-btn" data-action="switch-language"
    data-value="${english ? 'zh-CN' : 'en'}" title="${tr('切换语言')}" ${ui.generating || ui.summaryBusy ? 'disabled' : ''}>
    <span lang="${english ? 'zh-CN' : 'en'}">${english ? '简体中文' : 'English'}</span>
  </button>`;
}

async function switchLanguage(button) {
  button.disabled = true;
  try {
    const state = await post('settings/update', { language: button.dataset.value });
    // Keep unsaved workbench fields and message edits, including blanked-out values.
    const edits = [...document.querySelectorAll('#app input[id], #app textarea[id], #app select[id]')]
      .filter(el => el.type !== 'file' && (el.tagName === 'SELECT'
        ? el.selectedIndex !== Math.max(0, [...el.options].findIndex(o => o.defaultSelected))
        : el.type === 'checkbox' ? el.checked !== el.defaultChecked : el.value !== el.defaultValue))
      .map(el => ({ id: el.id, value: el.value, checked: el.checked }));
    const variables = [...document.querySelectorAll('.var-input')].map(el => el.value);
    const scroll = $('#chat-scroll')?.scrollTop;
    ui.state = state;
    $('#toast').hidden = true;
    render();
    for (const { id, value, checked } of edits) {
      const field = document.getElementById(id);
      if (!field) continue;
      if (field.type === 'checkbox') field.checked = checked;
      else field.value = value;
    }
    document.querySelectorAll('.var-input').forEach((el, i) => {
      if (variables[i] != null) el.value = variables[i];
    });
    if (scroll != null && $('#chat-scroll')) $('#chat-scroll').scrollTop = scroll;
    $('[data-action="switch-language"]')?.focus();
  } finally {
    button.disabled = false;
  }
}

function renderQuickModelSelectHtml() {
  const settings = ui.state?.settings || {};
  if (settings.activeProvider === 'custom-api') {
    const profiles = settings.apiProfiles || [];
    if (!profiles.length) return '';
    return `
      <select class="quick-model-select" data-change="select-api-profile" aria-label="${tr("切换 API 配置")}" title="${tr("快速切换自定义 API 模型")}">
        ${profiles.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === settings.activeApiProfileId ? 'selected' : ''}>${escapeHtml(p.model)} · ${escapeHtml(p.name)}</option>`).join('')}
      </select>
    `;
  }

  const hostModels = ui.status?.hostModels?.models || [];
  const bridgeModel = settings.bridgeModel || 'follow-session';
  const sessionModel = ui.status?.bridge?.sessionModel || ui.status?.bridge?.model || '';
  const sessionLabel = getHostModelLabel(sessionModel);
  const followText = sessionLabel ? tr("跟随主窗口 ({0})", sessionLabel) : tr("跟随主窗口 (未连接)");

  return `
    <select class="quick-model-select js-quick-model" data-change="set-bridge-model" aria-label="${tr("快速切换模型")}" title="${tr("快速切换账号通道模型（支持 M4 / DeepSeek / M3.1）")}">
      <option value="follow-session" ${bridgeModel === 'follow-session' ? 'selected' : ''}>${escapeHtml(followText)}</option>
      ${hostModels.map(m => `<option value="${escapeHtml(m.id)}" ${bridgeModel === m.id ? 'selected' : ''}>${escapeHtml(m.label || m.modelId)}</option>`).join('')}
    </select>
  `;
}

function getConnectionSummary() {
  const settings = ui.state?.settings || {};
  const st = ui.status || {};
  if (settings.activeProvider === 'custom-api') {
    const prof = st.activeApiProfile || settings.apiProfiles?.find(p => p.id === settings.activeApiProfileId);
    if (prof?.baseUrl && prof?.model) {
      return {
        ready: true,
        cls: 'api-mode',
        text: tr("{0} · 自定义 API{1}", prof.model, prof.stream !== false ? tr(" (流式)") : ''),
        banner: ''
      };
    }
    return {
      ready: false,
      cls: 'error',
      text: tr("自定义 API 未配置"),
      banner: tr("请在右侧/顶部「通道」面板填写 API 地址、Key 与模型名。")
    };
  }

  const b = st.bridge || {};
  if (b.online) {
    const sessionModel = b.sessionModel || b.model || '';
    const effModel = getEffectiveBridgeModel();
    const label = getHostModelLabel(effModel) || getHostModelLabel(sessionModel);
    const bridgeModelSetting = settings.bridgeModel || 'follow-session';
    let banner = '';
    if (b.legacyBridgeWarning) {
      banner = tr("⚠️ 当前连接的是旧版桥接扩展 v1（最大输出锁在 1024），请运行部署脚本并重启 MiniMax Code。");
    } else if (b.legacyModelSwitchWarning && bridgeModelSetting !== 'follow-session' && bridgeModelSetting !== sessionModel) {
      banner = tr("⚠️ 已选择跨模型切换，请重启 MiniMax Code 加载新版连接桥 v3 后生效（或临时切回「跟随主窗口」）。");
    }
    return {
      ready: true,
      cls: 'online',
      text: tr("{0} · 账号额度", label),
      banner
    };
  }
  if (b.failed) {
    return {
      ready: false,
      cls: 'error',
      text: tr("账号连接桥异常"),
      banner: b.failReason
        ? tr("账号连接桥异常：{0}。也可临时切换到「自定义 API」通道。", b.failReason)
        : tr("127.0.0.1:18654 端口被占用，请关闭重复的酒馆进程后重开，或临时切换到「自定义 API」通道。")
    };
  }
  return {
    ready: false,
    cls: '',
    text: tr("等待 MiniMax Code 会话"),
    banner: tr("请在 MiniMax Code 主窗口点开任意已有会话（无需发消息），几秒内会自动连接；连上后即可直接切换 M4 / DeepSeek / M3.1 等模型，或切换到「自定义 API」通道。")
  };
}

function updateLiveStatusDom() {
  const conn = getConnectionSummary();
  document.querySelectorAll('.js-status-pill').forEach(el => {
    el.title = conn.text;
    el.className = `status-pill js-status-pill ${conn.cls}`;
    el.innerHTML = `<span class="dot"></span><span>${escapeHtml(conn.text)}</span>`;
  });
  document.querySelectorAll('.js-offline-banner').forEach(el => {
    if (conn.banner) {
      el.hidden = false;
      el.textContent = conn.banner;
    } else {
      el.hidden = true;
    }
  });
  const sessionModel = ui.status?.bridge?.sessionModel || ui.status?.bridge?.model || '';
  const sessionLabel = getHostModelLabel(sessionModel);
  document.querySelectorAll('select[data-change="set-bridge-model"] option[value="follow-session"]').forEach(opt => {
    const inQuickTopbar = opt.closest('.js-quick-model');
    const nextText = inQuickTopbar
      ? (sessionLabel ? tr("跟随主窗口 ({0})", sessionLabel) : tr("跟随主窗口 (未连接)"))
      : tr("跟随主窗口会话（{0}）", sessionLabel ? tr("当前：{0}", sessionLabel) : tr("未连接"));
    if (opt.textContent !== nextText) {
      opt.textContent = nextText;
    }
  });
  const sendBtn = $('#send-btn');
  if (sendBtn && !ui.generating) {
    sendBtn.disabled = !conn.ready && !parseSaveCommand($('#composer-input')?.value);
  }
}

async function pollStatus() {
  try {
    ui.status = await post('status');
    updateLiveStatusDom();
  } catch { /* ignore transient poll failure */ }
}

function formatWaitText() {
  if (ui.aborting) return tr("正在停止生成…");
  const sec = ui.genStartedAt ? Math.max(0, Math.floor((Date.now() - ui.genStartedAt) / 1000)) : 0;
  const speakerCard = ui.chat && ui.groupNextSpeakerId
    ? getCard(ui.groupNextSpeakerId)
    : (ui.chat ? getCard(ui.chat.cardId) : null);
  const charName = speakerCard?.name || tr("角色");
  if (ui.state?.settings?.activeProvider === 'custom-api') {
    return tr("{0} 正在思考与回应（已等待 {1}s）…", charName, sec);
  }
  const modelLabel = getHostModelLabel(ui.genStageModel) || 'MiniMax Code';
  if (ui.genStage === 'inferring') {
    return tr("已派发给 {0}，推理中（已等待 {1}s · 非流式完成后整段呈现）", modelLabel, sec);
  }
  return tr("正在派发给 {0}（已等待 {1}s）…", modelLabel, sec);
}

function stopGenTimer() {
  if (ui.genElapsedTimer) {
    clearInterval(ui.genElapsedTimer);
    ui.genElapsedTimer = null;
  }
}

function startGenTimer() {
  stopGenTimer();
  ui.genElapsedTimer = setInterval(() => {
    const el = $('#gen-wait-text');
    if (el && !ui.streamProse) {
      el.textContent = formatWaitText();
    }
  }, 1000);
}

function patchWorldDom() {
  const btn = $('#composer-world-btn');
  if (btn && ui.chat) {
    btn.textContent = tr("📖 世界书{0}", ui.chat.world?.budget === 0 ? tr(" (关)") : (ui.worldPreview ? ` (${ui.worldPreview.used?.length || 0})` : ''));
  }
  const layout = ui.state?.settings?.layout || 'modern-3pane';
  if (layout === 'modern-3pane' && ui.rightOpen && ui.rightTab === 'world') {
    const wb = $('#workbench-scroll');
    if (wb) {
      const top = wb.scrollTop;
      wb.innerHTML = renderWorkbenchContent('world');
      wb.scrollTop = top;
    }
  } else if (layout === 'classic-st' && ui.classicDrawer === 'world') {
    const cd = $('#classic-drawer-body');
    if (cd) {
      const top = cd.scrollTop;
      cd.innerHTML = renderWorkbenchContent('world');
      cd.scrollTop = top;
    }
  } else if (ui.modal === 'panel' && ui.modalData?.tab === 'world') {
    const mb = $('#modal-root .modal-body');
    if (mb) {
      const top = mb.scrollTop;
      mb.innerHTML = renderWorkbenchContent('world');
      mb.scrollTop = top;
    }
  }
}

function scheduleWorldPreview({ toastOnDone = false } = {}) {
  if (!ui.chat) return;
  const chatId = ui.chat.id;
  const seq = ++ui.worldPreviewSeq;
  const draft = ui.drafts.get(chatId) || $('#composer-input')?.value || '';
  post('chat/world-preview', { id: chatId, text: draft })
    .then(res => {
      if (seq !== ui.worldPreviewSeq || ui.chat?.id !== chatId) return;
      ui.worldPreview = res;
      patchWorldDom();
      if (toastOnDone) showToast(tr("已刷新世界书命中预览"));
    })
    .catch(() => {
      if (seq === ui.worldPreviewSeq && ui.chat?.id === chatId) {
        ui.worldPreview = null;
      }
    });
}

// ==================== Shared View Builders ====================

function renderStoryListHtml() {
  const allChats = ui.state.chats || [];
  if (!allChats.length) {
    return `<div style="padding:12px 6px;"><small>${tr("还没有开始故事。")}<br/>${tr("点击上方导入角色卡，或体验内置示例角色。")}</small></div>`;
  }
  const q = String(ui.storySearch || '').trim().toLowerCase();
  const chats = q
    ? allChats.filter(c => {
        const card = getCard(c.cardId);
        const grp = c.groupId ? (ui.state.groups || []).find(g => g.id === c.groupId) : null;
        return `${c.title || ''} ${c.excerpt || ''} ${card?.name || ''} ${grp?.name || ''}`.toLowerCase().includes(q);
      })
    : allChats;

  if (!chats.length) {
    return `<div style="padding:12px 6px;"><small>${tr("没有匹配「{0}」的故事。", escapeHtml(ui.storySearch))}</small></div>`;
  }

  return chats.map(c => {
    const card = getCard(c.cardId);
    const baseTitle = c.title ? `${c.parentId ? '↳ ' : ''}${c.title}` : (card?.name || tr("已删除角色"));
    const title = c.groupId ? `👥 ${baseTitle}` : baseTitle;
    const selected = ui.view === 'chat' && ui.chat?.id === c.id;
    return `
      <button class="story-item ${selected ? 'selected' : ''}" data-action="open-chat" data-id="${escapeHtml(c.id)}">
        ${renderAvatarHtml(card, 'sm')}
        <div class="story-item-text">
          <strong>${escapeHtml(title)}</strong>
          <small>${escapeHtml(c.excerpt || tr("新故事"))}</small>
        </div>
        <time>${formatTime(c.updatedAt)}</time>
      </button>
    `;
  }).join('');
}

function renderLobbyHtml() {
  const chats = ui.state.chats || [];
  const cards = ui.state.cards || [];
  const groups = ui.state.groups || [];
  const saves = ui.state.saves || [];
  const mig = ui.state.migrationReport;

  return `
    <div class="stage-scroll-view">
      <div class="lobby">
        ${mig?.ok ? `
          <div class="banner ok" style="border-radius:12px;">
            <span>${tr("✓ 已自动备份并无损迁移你的历史存档：{0} 张角色卡、{1} 段故事。", mig.migratedCards, mig.migratedChats)}</span>
          </div>
        ` : ''}

        <div class="hero-card">
          <div class="hero-eyebrow">${tr("✦ MINIMAX TAVERN · 原生类 ST 酒馆")}</div>
          <h1>${tr("今夜，想开启哪一段故事？")}</h1>
          <p>${tr("彻底独立运行在 MiniMax Code 内，支持 V2/V3 角色卡创作与导入导出、多角色群聊、长篇摘要与")} <code>${tr("/存档")}</code> ${tr("轻装续写、TTS 语音配图及安全沙盒挂件。")}</p>
          <div class="hero-actions">
            <button class="btn-primary" data-action="import-card">${tr("＋ 导入 PNG / JSON 角色卡")}</button>
            <button class="btn-soft" data-action="open-card-editor">${tr("✎ 手写新建角色卡")}</button>
            <button class="btn-soft" data-action="open-group-editor">${tr("👥 新建多角色群聊")}</button>
            <button class="btn-outline" data-action="open-save-slots">${tr("📚 存档仓库 ({0})", saves.length)}</button>
            <button class="btn-outline" data-action="open-worldbook-editor">${tr("📖 新建独立世界书")}</button>
            <button class="btn-outline" data-action="import-chat-backup">${tr("📥 恢复故事备份")}</button>
          </div>
        </div>

        ${groups.length ? `
          <section>
            <div class="section-head">
              <h2>${tr("多角色群聊房间 ({0})", groups.length)}</h2>
              <button class="btn-xs btn-soft" data-action="open-group-editor">${tr("+ 新建群聊")}</button>
            </div>
            <div class="card-grid">
              ${groups.map(g => {
                const members = (g.memberIds || []).map(id => getCard(id)).filter(Boolean);
                return `
                  <div class="char-tile">
                    <div class="char-tile-head">
                      ${renderAvatarHtml(members[0])}
                      <div class="char-tile-meta">
                        <strong>👥 ${escapeHtml(g.name)}</strong>
                        <small>${tr("{0} 位角色 · {1}", members.length, g.turnMode === 'random' ? tr("随机轮流") : tr("顺序轮流"))}</small>
                      </div>
                    </div>
                    <div class="char-tile-desc">${escapeHtml(members.map(m => m.name).join(tr("、")) || g.description || tr("群聊房间"))}</div>
                    <div class="char-tile-actions">
                      <button class="btn-xs btn-primary" data-action="group-new-chat" data-id="${escapeHtml(g.id)}">${tr("开始群聊")}</button>
                      <button class="btn-xs btn-outline" data-action="open-group-editor" data-id="${escapeHtml(g.id)}">${tr("编辑房间")}</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </section>
        ` : ''}

        ${chats.length ? `
          <section>
            <div class="section-head">
              <h2>${tr("继续最近的故事")}</h2>
              <button class="btn-xs btn-outline" data-action="nav" data-value="cards">${tr("全部角色卡 ({0}) →", cards.length)}</button>
            </div>
            <div class="card-grid">
              ${chats.slice(0, 6).map(c => {
                const card = getCard(c.cardId);
                return `
                  <div class="char-tile">
                    <div class="char-tile-head">
                      ${renderAvatarHtml(card)}
                      <div class="char-tile-meta">
                        <strong>${escapeHtml(c.title || card?.name || tr("故事"))}</strong>
                        <small>${tr("{0} 层 · {1}", c.messageCount || 0, formatTime(c.updatedAt))}</small>
                      </div>
                    </div>
                    <div class="char-tile-desc">${escapeHtml(c.excerpt)}</div>
                    <div class="char-tile-actions">
                      <button class="btn-xs btn-soft" data-action="open-chat" data-id="${escapeHtml(c.id)}">${tr("继续游玩")}</button>
                      <button class="btn-xs btn-outline" data-action="delete-chat" data-id="${escapeHtml(c.id)}">${tr("删除存档")}</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </section>
        ` : ''}

        <section>
          <div class="section-head">
            <h3>${tr("内置试玩角色（一键体验长短剧情与世界书触发）")}</h3>
          </div>
          <div class="card-grid">
            <div class="char-tile">
              <div class="char-tile-head">
                <span class="avatar">${tr("岚")}</span>
                <div class="char-tile-meta"><strong>${tr("雪夜旅店 · 云岚")}</strong><small>${tr("经典古风客栈试玩卡")}</small></div>
              </div>
              <div class="char-tile-desc">${tr("初雪之夜的山间旅店掌柜，用故事换一盏宿灯，适合快速验证对话与记忆。")}</div>
              <div class="char-tile-actions">
                <button class="btn-xs btn-soft" data-action="load-demo" data-value="yunlan">${tr("立即开聊")}</button>
              </div>
            </div>
            <div class="char-tile">
              <div class="char-tile-head">
                <span class="avatar">${tr("灯")}</span>
                <div class="char-tile-meta"><strong>${tr("雾港灯塔 · 守夜人")}</strong><small>${tr("内置世界书触发验证卡")}</small></div>
              </div>
              <div class="char-tile-desc">${tr("附带关键词触发世界书，用来验证世界书命中注入与回执显示。")}</div>
              <div class="char-tile-actions">
                <button class="btn-xs btn-soft" data-action="load-demo" data-value="dengta">${tr("立即开聊")}</button>
              </div>
            </div>
            <div class="char-tile">
              <div class="char-tile-head">
                <span class="avatar">${tr("星")}</span>
                <div class="char-tile-meta"><strong>${tr("星灯 · PNG 示例卡")}</strong><small>${tr("标准 PNG 立绘与元数据卡")}</small></div>
              </div>
              <div class="char-tile-desc">${tr("内置标准 PNG 角色卡样本，支持直接测试立绘读取、编辑与 PNG 导出。")}</div>
              <div class="char-tile-actions">
                <button class="btn-xs btn-soft" data-action="load-demo" data-value="xingdeng">${tr("立即开聊")}</button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderCardsGridHtml() {
  const allCards = ui.state.cards || [];
  if (!allCards.length) {
    return `<div class="panel-card"><small>${tr("卡库还是空的，拖入一张角色卡 PNG/JSON 或点右上角手写新建吧。")}</small></div>`;
  }
  const q = String(ui.cardSearch || '').trim().toLowerCase();
  const tag = String(ui.cardTag || '').trim();
  const cards = allCards.filter(c => {
    if (tag && !(Array.isArray(c.tags) && c.tags.includes(tag))) return false;
    if (q) {
      const hay = `${c.name || ''} ${c.summary || ''} ${(c.tags || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  if (!cards.length) {
    return `<div class="panel-card"><small>${tr("没有符合当前搜索条件或标签的角色卡。")}</small></div>`;
  }
  return `
    <div class="card-grid">
      ${cards.map(c => `
        <div class="char-tile">
          <div class="char-tile-head">
            ${renderAvatarHtml(c, 'lg')}
            <div class="char-tile-meta">
              <strong>${escapeHtml(c.name)}</strong>
              <small>${tr("{0} 个开场 · {1} 条内置书", c.openingsCount || 1, c.embeddedEntryCount || 0)}</small>
            </div>
          </div>
          <div class="char-tile-desc">${escapeHtml(c.summary || tr("暂无简介"))}</div>
          ${Array.isArray(c.tags) && c.tags.length ? `
            <div class="tag-filter-row">
              ${c.tags.slice(0, 4).map(t => `<span class="badge">${escapeHtml(t)}</span>`).join('')}
            </div>
          ` : ''}
          <div class="char-tile-actions">
            <button class="btn-xs btn-primary" data-action="new-chat" data-id="${escapeHtml(c.id)}">${tr("开始新故事")}</button>
            <button class="btn-xs btn-outline" data-action="open-card-editor" data-id="${escapeHtml(c.id)}">${tr("编辑")}</button>
            <button class="btn-xs btn-soft" data-action="card-export-save" data-id="${escapeHtml(c.id)}" title="${tr("将已保存的角色卡另存为 PNG、JSON 或 ZIP")}">${tr("另存为…")}</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderCardsLibraryHtml() {
  const allCards = ui.state.cards || [];
  const allTags = [...new Set(allCards.flatMap(c => Array.isArray(c.tags) ? c.tags : []))].slice(0, 18);

  return `
    <div class="stage-scroll-view">
      <div class="lobby">
        <div class="section-head">
          <div>
            <h2>${tr("角色卡库（{0}）", allCards.length)}</h2>
            <small>${tr("支持拖拽任意 PNG / JSON 角色卡到窗口导入，也可随时手写创作、按标签筛选或组建群聊。")}</small>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn-outline" data-action="import-card">${tr("＋ 导入角色卡")}</button>
            <button class="btn-outline" data-action="card-export-all-save" title="${tr("将全部 PNG 角色卡另存为 ZIP")}">${tr("📦 导出全部角色卡")}</button>
            <button class="btn-outline" data-action="import-chat-backup">${tr("📥 恢复故事备份")}</button>
            <button class="btn-soft" data-action="open-group-editor">${tr("👥 新建群聊")}</button>
            <button class="btn-primary" data-action="open-card-editor">${tr("✎ 手写新建")}</button>
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;">
          <input type="search" id="card-search-input" value="${escapeHtml(ui.cardSearch)}" placeholder="${tr("搜索角色名称、简介或标签…")}" data-input="card-search" />
          ${allTags.length ? `
            <div class="tag-filter-row">
              <button class="btn-xs ${!ui.cardTag ? 'btn-soft' : 'btn-outline'}" data-action="filter-card-tag" data-value="">${tr("全部")}</button>
              ${allTags.map(t => `
                <button class="btn-xs ${ui.cardTag === t ? 'btn-soft' : 'btn-outline'}" data-action="filter-card-tag" data-value="${escapeHtml(t)}">${escapeHtml(t)}</button>
              `).join('')}
            </div>
          ` : ''}
        </div>

        <div id="cards-grid-wrap">${renderCardsGridHtml()}</div>
      </div>
    </div>
  `;
}

function getFloorSearchHits(chat) {
  const q = String(ui.floorSearch || '').trim().toLowerCase();
  if (!q || !chat?.messages?.length) return [];
  const hits = [];
  for (const m of chat.messages) {
    const text = getActiveSwipe(m).text || '';
    if (text.toLowerCase().includes(q)) hits.push(m.id);
  }
  return hits;
}

function renderChatStageHtml({ isClassic = false } = {}) {
  const chat = ui.chat;
  const card = getCard(chat.cardId);
  const group = chat.group || null;
  const groupMembers = chat.groupMembers || [];
  const charName = group ? group.name : (card?.name || tr("角色"));
  const showThinking = ui.state.settings?.showThinking !== false;
  const conn = getConnectionSummary();
  const failure = ui.failures.get(chat.id);
  const draft = ui.drafts.get(chat.id) || '';
  const preset = ui.state.presets.find(p => p.id === ui.state.settings.activePresetId) || ui.state.presets[0];
  const persona = ui.state.personas.find(p => p.id === (chat.personaId || ui.state.settings.activePersonaId)) || ui.state.personas[0];

  const parentExists = chat.parentId && ui.state.chats.some(x => x.id === chat.parentId);
  const canPickOpening = !group && chat.hasMultipleOpenings && chat.messages.length <= 1 && !ui.generating;
  const searchHits = ui.floorSearchOpen ? getFloorSearchHits(chat) : [];
  const searchHitSet = new Set(searchHits);

  const messagesHtml = chat.messages.map((msg, idx) => {
    const isMine = msg.role === 'user';
    const isLast = idx === chat.messages.length - 1;
    const swipe = getActiveSwipe(msg);
    const swipeCount = msg.swipes?.length || 1;
    const swipeIdx = msg.swipeId || 0;
    const isEditing = ui.editingMsgId === msg.id;

    const speakerCard = !isMine && msg.speakerCardId ? (getCard(msg.speakerCardId) || card) : card;
    const authorName = isMine ? (chat.user || persona?.name || tr("旅人")) : (msg.speakerName || speakerCard?.name || card?.name || tr("角色"));
    const avHtml = isMine
      ? `<span class="avatar user-av">${escapeHtml([...authorName][0] || tr("我"))}</span>`
      : renderAvatarHtml(speakerCard || card);

    const classicLeftArrow = isClassic && !isMine && isLast && swipeCount > 1 && !ui.generating
      ? `<button class="classic-swipe-arrow" data-action="swipe" data-id="${escapeHtml(msg.id)}" data-delta="-1" title="${tr("上一条")}">‹</button>`
      : '';
    const classicRightArrow = isClassic && !isMine && isLast && !ui.generating
      ? `<button class="classic-swipe-arrow" data-action="${swipeIdx + 1 < swipeCount ? 'swipe' : 'regenerate'}" data-id="${escapeHtml(msg.id)}" data-delta="1" title="${swipeIdx + 1 < swipeCount ? tr("下一条") : tr("重摇新版本")}">›</button>`
      : '';

    const loreHtml = swipe.lore?.length
      ? `<details class="lore-receipt">
           <summary>${tr("命中世界书 · {0} 条", swipe.lore.length)}</summary>
           <div class="lore-receipt-list">
             ${swipe.lore.map(l => `<small>${tr("{0}（{1} · {2} 字{3}）", escapeHtml(l.label), escapeHtml(loreReason(l.reason)), l.chars, l.partial ? tr(" · 节选") : '')}</small>`).join('')}
           </div>
         </details>`
      : '';

    const usageHtml = swipe.usage
      ? `<span>${tr("{0} · 输入 {1} / 输出 {2} tokens", escapeHtml(swipe.model?.includes('/') ? swipe.model.split('/')[1] : swipe.model), swipe.usage.inputTokens ?? 0, swipe.usage.outputTokens ?? 0)}</span>`
      : (swipe.model ? `<span>${escapeHtml(swipe.model)}</span>` : '');

    const cardRegexScripts = chat.cardRegexScripts || [];
    const globalRegexScripts = ui.state.regexScripts || [];
    const allowSandbox = ui.state.settings?.enableSandboxHtml !== false && chat.cardEnableSandboxHtml !== false;
    const msgVars = swipe.variables || chat.currentVariables || chat.cardInitVars || null;
    const msgDepth = chat.messages.length - 1 - idx;

    const varChangeHtml = !isMine && Array.isArray(swipe.varChanges) && swipe.varChanges.length
      ? `<span class="tag" title="${escapeHtml(swipe.varChanges.join('\n'))}">${tr("✦ 数值变动 {0} 项", swipe.varChanges.length)}</span>`
      : '';

    const imagesHtml = !isEditing && Array.isArray(swipe.images) && swipe.images.length
      ? `<div class="msg-images">
           ${swipe.images.map(img => `
             <div class="msg-illustration-wrap">
               <img class="msg-illustration" src="/api/media/${escapeHtml(img.filename)}" alt="${escapeHtml(img.prompt || tr("剧情插画"))}" loading="lazy" />
               <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                 <small style="flex:1;min-width:90px;">${escapeHtml((img.prompt || tr("剧情插画")).slice(0, 32))}</small>
                 <div style="display:flex;gap:4px;">
                   <button class="btn-xs btn-soft" data-action="open-video-prompt" data-id="${escapeHtml(msg.id)}" data-value="${escapeHtml(img.filename)}" title="${tr("以此插画作为首帧生成动态视频")}">${tr("🎬 图生视频")}</button>
                   <button class="btn-xs btn-danger" data-action="media-image-delete" data-id="${escapeHtml(msg.id)}" data-value="${escapeHtml(img.id)}">${tr("删图")}</button>
                 </div>
               </div>
             </div>
           `).join('')}
         </div>`
      : '';

    const activeVidJob = ui.videoJobs.get(msg.id);
    const vidElapsedSec = activeVidJob ? Math.max(1, Math.floor((Date.now() - activeVidJob.createdAt) / 1000)) : 0;
    const videoJobHtml = !isEditing && activeVidJob
      ? `<div class="video-job-banner" id="video-job-status-${escapeHtml(msg.id)}">
           <span>${tr("🎬 正在生成海螺视频（{0} · {1} · 已等待 {2}s）…", escapeHtml(activeVidJob.model), escapeHtml(activeVidJob.status || 'Processing'), vidElapsedSec)}</span>
         </div>`
      : '';

    const videosHtml = !isEditing && Array.isArray(swipe.videos) && swipe.videos.length
      ? `<div class="msg-videos">
           ${swipe.videos.map(v => `
             <div class="msg-video-wrap">
               <video class="msg-video" controls preload="metadata" playsinline src="/api/media/${escapeHtml(v.filename)}"></video>
               <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                 <small>${escapeHtml(v.model || 'Hailuo')} · ${v.duration || 6}s · ${escapeHtml(v.resolution || '768P')}</small>
                 <button class="btn-xs btn-danger" data-action="media-video-delete" data-id="${escapeHtml(msg.id)}" data-value="${escapeHtml(v.id)}">${tr("删视频")}</button>
               </div>
             </div>
           `).join('')}
         </div>`
      : '';

    const isSpeakingThis = ui.speakingMsgId === msg.id;
    const isBusyImage = ui.imageBusyMsgId === msg.id;
    const hitClass = searchHitSet.has(msg.id) ? 'search-hit' : '';

    return `
      <div class="msg-row ${isMine ? 'mine' : ''} ${hitClass}" data-msg-id="${escapeHtml(msg.id)}">
        ${classicLeftArrow}
        ${avHtml}
        <div class="msg-body-wrap">
          <div class="msg-header">
            <div class="msg-author">
              <strong>${escapeHtml(authorName)}</strong>
              <span class="msg-floor">#${idx + 1}</span>
            </div>
            ${!ui.generating && !isEditing ? `
              <div class="msg-actions">
                ${!isMine && swipeCount > 1 ? `
                  <button data-action="swipe" data-id="${escapeHtml(msg.id)}" data-delta="-1" title="${tr("上一条版本")}">‹</button>
                  <span class="swipe-counter">${swipeIdx + 1}/${swipeCount}</span>
                  <button data-action="swipe" data-id="${escapeHtml(msg.id)}" data-delta="1" title="${tr("下一条版本")}">›</button>
                ` : ''}
                ${!isMine && isLast ? `<button data-action="regenerate" title="${tr("生成新的候选版本")}">${tr("↻ 重摇")}</button>` : ''}
                ${!isMine && isLast ? `<button data-action="continue" title="${tr("紧接当前内容续写")}">${tr("＋ 续写")}</button>` : ''}
                <button data-action="msg-tts" data-id="${escapeHtml(msg.id)}" title="${tr("朗读本楼正文")}">${isSpeakingThis ? tr("⏹ 停读") : tr("🔊 朗读")}</button>
                ${!isMine ? `<button data-action="open-image-prompt" data-id="${escapeHtml(msg.id)}" ${isBusyImage ? 'disabled' : ''} title="${tr("手动生成本楼剧情插画")}">${isBusyImage ? tr("🎨 生图中…") : tr("🎨 配图")}</button>` : ''}
                ${!isMine ? `<button data-action="open-video-prompt" data-id="${escapeHtml(msg.id)}" ${activeVidJob ? 'disabled' : ''} title="${tr("手动生成 MiniMax 海螺剧情视频")}">${activeVidJob ? tr("🎬 生成中…") : tr("🎬 视频")}</button>` : ''}
                <button data-action="start-edit-msg" data-id="${escapeHtml(msg.id)}">${tr("编辑")}</button>
                <button data-action="open-branch-modal" data-index="${idx}">${isMine ? tr("改写为分支") : tr("分支")}</button>
                <button data-action="open-delete-msg" data-id="${escapeHtml(msg.id)}" data-floor="${idx + 1}">${tr("删除")}</button>
              </div>
            ` : ''}
          </div>

          ${!isMine && showThinking && swipe.think ? renderThinkingHtml(swipe.think) : ''}

          ${isEditing
            ? `<div class="inline-edit-box">
                 <textarea id="edit-msg-textarea" rows="6">${escapeHtml(swipe.text)}</textarea>
                 <div class="inline-edit-actions">
                   <button class="btn-xs btn-outline" data-action="cancel-edit-msg">${tr("取消")}</button>
                   <button class="btn-xs btn-primary" data-action="save-edit-msg" data-id="${escapeHtml(msg.id)}">${tr("保存修改")}</button>
                 </div>
               </div>`
            : `<div class="msg-prose">${renderMessageHtml(swipe.text, {
                msg,
                msgIndex: idx,
                depth: msgDepth,
                card: speakerCard || card,
                chat,
                cardRegexScripts,
                globalRegexScripts,
                variables: msgVars,
                allowSandbox
              })}</div>`}

          ${imagesHtml}
          ${videoJobHtml}
          ${videosHtml}

          ${!isMine && (usageHtml || loreHtml || varChangeHtml || swipe.short) ? `
            <div class="msg-footer">
              ${usageHtml}
              ${varChangeHtml}
              ${swipe.short ? `<span class="tag">${tr("精简上下文")}</span>` : ''}
              ${loreHtml}
            </div>
          ` : ''}
        </div>
        ${classicRightArrow}
      </div>
    `;
  }).join('');

  const streamSpeakerCard = group && ui.groupNextSpeakerId
    ? (getCard(ui.groupNextSpeakerId) || card)
    : card;

  // Live streaming tail row
  const streamingTail = ui.generating
    ? `
      ${ui.streamMode === 'send' && ui.streamUserText ? `
        <div class="msg-row mine">
          <span class="avatar user-av">${escapeHtml([...(chat.user || tr("我"))][0])}</span>
          <div class="msg-body-wrap">
            <div class="msg-header"><div class="msg-author"><strong>${escapeHtml(chat.user || tr("旅人"))}</strong></div></div>
            <div class="msg-prose">${renderMessageHtml(ui.streamUserText)}</div>
          </div>
        </div>
      ` : ''}
      <div class="msg-row">
        ${renderAvatarHtml(streamSpeakerCard)}
        <div class="msg-body-wrap">
          <div class="msg-header">
            <div class="msg-author"><strong>${escapeHtml(streamSpeakerCard?.name || charName)}</strong></div>
            <button class="btn-xs btn-danger" data-action="abort-generate" ${ui.aborting ? 'disabled' : ''}>${ui.aborting ? tr("停止中…") : tr("⏹ 停止生成")}</button>
          </div>
          <div id="stream-think">${ui.streamThink && showThinking ? renderThinkingHtml(ui.streamThink, { streaming: true }) : ''}</div>
          <div id="stream-prose" class="msg-prose">
            ${ui.streamProse
              ? renderMessageHtml(ui.streamProse, { streaming: true })
              : `<div class="streaming-indicator"><span class="pulse-dot"></span><span id="gen-wait-text">${escapeHtml(formatWaitText())}</span></div>`}
          </div>
        </div>
      </div>
    `
    : '';

  return `
    ${group ? `
      <div class="group-bar">
        <strong style="font-size:12.5px;">${tr("👥 点角色接话：")}</strong>
        ${groupMembers.map(m => `
          <button class="group-member-chip ${ui.generating && ui.groupNextSpeakerId === m.id ? 'speaking' : ''}"
            data-action="group-speak" data-id="${escapeHtml(m.id)}" ${ui.generating || !conn.ready ? 'disabled' : ''} title="${tr("点选让 {0} 单独接下一句话", escapeHtml(m.name))}">
            ${m.hasAvatar ? `<img src="/api/avatar/${escapeHtml(m.id)}" alt="" />` : `<span class="chip-fallback">${escapeHtml([...m.name][0] || tr("角"))}</span>`}
            <span>${escapeHtml(m.name)}</span>
          </button>
        `).join('')}
        <button class="btn-xs btn-primary" data-action="group-next-turn" ${ui.generating || !conn.ready ? 'disabled' : ''}>${tr("▶ 下一位发言")}</button>
        <button class="btn-xs btn-outline" data-action="group-toggle-mode" title="${tr("切换顺序轮流或随机接话")}">${group.turnMode === 'random' ? tr("🎲 随机轮流") : tr("🔄 顺序轮流")}</button>
        <button class="btn-xs btn-outline" data-action="open-group-editor" data-id="${escapeHtml(group.id)}">${tr("⚙ 房间")}</button>
      </div>
    ` : ''}

    ${ui.floorSearchOpen ? `
      <div class="floor-search-bar">
        <input type="search" id="floor-search-input" value="${escapeHtml(ui.floorSearch)}" placeholder="${tr("输入台词或关键词查找本段故事楼层…")}" data-input="floor-search" style="flex:1;min-width:180px;" />
        <small id="floor-search-status">${ui.floorSearch.trim() ? tr("命中 {0} 楼", searchHits.length) : tr("输入关键词查找")}</small>
        <button class="btn-xs btn-soft" data-action="floor-search-next">${tr("下一命中 ↓")}</button>
        <button class="btn-xs btn-outline" data-action="toggle-floor-search">${tr("✕ 收起")}</button>
      </div>
    ` : ''}

    <div id="chat-scroll" class="chat-scroll">
      <div class="chat-column">
        ${parentExists ? `
          <div style="margin-bottom:8px;">
            <button class="btn-xs btn-outline" data-action="open-chat" data-id="${escapeHtml(chat.parentId)}">${tr("← 返回母存档")}</button>
          </div>
        ` : ''}

        ${chat.needsSummaryReminder && !ui.generating ? `
          <div class="reminder-banner">
            <span>${tr("💡 已积累较长对话（{0} 楼），建议总结前情或发", chat.messages.length)} <code>${tr("/存档")}</code> ${tr("轻装开新章以保持快速响应")}</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn-xs btn-soft" data-action="run-summarize" ${ui.summaryBusy ? 'disabled' : ''}>${tr("✨ 生成摘要")}</button>
              <button class="btn-xs btn-primary" data-action="run-save-slot">${tr("💾 立即 /存档")}</button>
            </div>
          </div>
        ` : ''}

        ${canPickOpening ? `
          <div class="opening-bar">
            <div class="opening-bar-title">${tr("✦ 本角色卡包含 {0} 个可选开局（发出第一句话前可任意切换）", chat.openings.length)}</div>
            <div class="opening-chips">
              ${chat.openings.map(o => `
                <button class="opening-chip ${chat.openingIndex === o.index ? 'active' : ''}"
                  data-action="select-opening" data-index="${o.index}">
                  ${escapeHtml(openingTitle(o))}
                </button>
              `).join('')}
            </div>
          </div>
        ` : ''}

        ${messagesHtml || `<div style="text-align:center;padding:60px 0;color:var(--text-muted);">${tr("和 {0} 说第一句话吧", escapeHtml(charName))}</div>`}
        ${streamingTail}
      </div>
    </div>

    <div class="composer-wrap">
      <div class="composer">
        ${failure && !ui.generating ? `
          <div class="failure-box" role="alert">
            <div>⚠️ ${escapeHtml(failure)}</div>
            <div class="failure-actions">
              <button class="btn-xs btn-soft" data-action="send">${tr("原样手动重试")}</button>
              <button class="btn-xs btn-outline" data-action="send-short">${tr("精简上下文重试")}</button>
              <button class="btn-xs btn-outline" data-action="open-panel" data-value="preset">${tr("调高 maxTokens")}</button>
              <button class="btn-xs btn-outline" data-action="open-panel" data-value="provider">${tr("切换模型")}</button>
            </div>
          </div>
        ` : ''}
        <textarea id="composer-input" rows="2" maxlength="8000"
          placeholder="${tr("以「{0}」的身份对 {1} 说些什么…（支持 /存档、/读取存档；Enter 发送 · Shift+Enter 换行）", escapeHtml(chat.user || persona?.name || tr("旅人")), escapeHtml(charName))}"
          ${ui.generating ? 'disabled' : ''}>${escapeHtml(draft)}</textarea>
        <div class="composer-bar">
          <div class="composer-left">
            <button id="composer-world-btn" class="btn-xs btn-outline" data-action="open-panel" data-value="world">${tr("📖 世界书{0}", chat.world?.budget === 0 ? tr(" (关)") : (ui.worldPreview ? ` (${ui.worldPreview.used?.length || 0})` : ''))}</button>
            <button class="btn-xs btn-outline" data-action="open-panel" data-value="memory">${tr("💾 记忆/存档")}</button>
            <button class="btn-xs btn-outline" data-action="open-panel" data-value="compat">${tr("📊 状态/规则")}</button>
            <button class="btn-xs btn-outline" data-action="open-panel" data-value="widgets">${tr("🧩 挂件")}</button>
            <button class="btn-xs btn-outline" data-action="toggle-floor-search">${tr("🔍 查楼")}</button>
            <button class="btn-xs btn-outline" data-action="open-prompt-preview">${tr("🔍 提示词")}</button>
            <button class="btn-xs btn-outline" data-action="open-panel" data-value="preset" title="${escapeHtml(preset?.name || tr("预设"))}">🎛️ ${getLocale() === "en" ? tr("预设") : escapeHtml(preset?.name?.slice(0, 8) || tr("预设"))} · ${preset?.maxTokens || 4096}</button>
            ${!group ? `<button class="btn-xs btn-outline" data-action="new-chat" data-id="${escapeHtml(chat.cardId)}">${tr("＋ 新故事")}</button>` : ''}
          </div>
          <div class="composer-right">
            ${!ui.generating && group ? `<button class="btn-outline" data-action="post-user-only" title="${tr("仅发出你的台词，由你手选下一位发言角色")}">${tr("仅发发言")}</button>` : ''}
            ${ui.generating
              ? `<button class="btn-danger" data-action="abort-generate" ${ui.aborting ? 'disabled' : ''}>${ui.aborting ? tr("停止中…") : tr("⏹ 停止")}</button>`
              : `<button id="send-btn" class="btn-primary" data-action="send" ${conn.ready || parseSaveCommand(draft) ? '' : 'disabled'}>${tr("发送 ↑")}</button>`}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderWorkbenchContent(tab) {
  const ctx = { state: ui.state, chat: ui.chat, worldPreview: ui.worldPreview, status: ui.status };
  if (tab === 'world') return renderWorldPanel(ctx);
  if (tab === 'memory') return renderMemoryPanel(ctx);
  if (tab === 'compat') return renderCompatPanel(ctx);
  if (tab === 'widgets') return renderWidgetsPanel({ ...ctx, diceResult: ui.diceResult });
  if (tab === 'preset') return renderPresetPanel(ctx);
  if (tab === 'card') return renderCardPersonaPanel(ctx);
  if (tab === 'provider') return renderProviderStylePanel(ctx);
  if (tab === 'stories') {
    return `
      <div class="panel-section">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
          <strong>${tr("全部故事与分支")}</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-outline" data-action="nav" data-value="home">${tr("大厅")}</button>
            <button class="btn-xs btn-outline" data-action="nav" data-value="cards">${tr("角色卡库")}</button>
            <button class="btn-xs btn-soft" data-action="open-save-slots">${tr("📚 存档")}</button>
            <button class="btn-xs btn-soft" data-action="import-card">${tr("+ 导入")}</button>
          </div>
        </div>
        <input type="search" id="story-search-input" value="${escapeHtml(ui.storySearch)}" placeholder="${tr("筛选故事标题、角色或剧情关键词…")}" data-input="story-search" />
        <div id="story-list-items">${renderStoryListHtml()}</div>
      </div>
    `;
  }
  return '';
}

// ==================== Three Full Layout Shells ====================

function renderShellModernOrStarlight(isStarlight) {
  const conn = getConnectionSummary();
  const activeCard = ui.chat ? getCard(ui.chat.cardId) : null;
  const activeGroup = ui.chat?.group || null;
  const headerTitle = ui.view === 'chat' && ui.chat
    ? `${activeGroup ? `👥 ${activeGroup.name}` : (activeCard?.name || tr("故事"))}${ui.chat.title ? ' · ' + ui.chat.title : ''}`
    : ui.view === 'cards' ? tr("角色卡库") : tr("MiniMaxTavern · 酒馆大厅");

  const stageHtml = ui.view === 'chat' && ui.chat
    ? renderChatStageHtml({ isClassic: false })
    : ui.view === 'cards'
      ? renderCardsLibraryHtml()
      : renderLobbyHtml();

  return `
    ${ui.leftOpen ? `
      <aside class="sidebar">
        <div class="sidebar-head">
          <button class="brand-btn" data-action="nav" data-value="home">
            <span class="brand-icon">✦</span>
            <span class="brand-text">
              <strong>MiniMaxTavern</strong>
              <small>${isStarlight ? tr("星 灯 酒 馆") : tr("原生类 ST 酒馆")}</small>
            </span>
          </button>
          <button class="btn-xs btn-outline" data-action="toggle-left" title="${tr("收起左栏")}">«</button>
        </div>

        <div class="sidebar-actions">
          <div style="display:flex;gap:6px;">
            <button class="btn-soft" style="flex:1;font-size:12.5px;" data-action="import-card">${tr("＋ 导入角色卡")}</button>
            <button class="btn-outline" style="font-size:12.5px;" data-action="open-card-editor" title="${tr("手写新建角色卡")}">${tr("✎ 新建")}</button>
          </div>
          <div class="sidebar-nav">
            <button class="${ui.view === 'home' ? 'active' : ''}" data-action="nav" data-value="home">${tr("大厅")}</button>
            <button class="${ui.view === 'cards' ? 'active' : ''}" data-action="nav" data-value="cards">${tr("角色库")}</button>
            <button data-action="open-group-editor">${tr("👥 群聊")}</button>
            <button data-action="open-save-slots">${tr("📚 存档")}</button>
          </div>
        </div>

        <div class="story-list">
          <div class="story-list-label">
            <span>${tr("最近故事 ({0})", ui.state.chats.length)}</span>
            ${isStarlight ? `<button class="btn-xs" data-action="open-panel" data-value="memory">${tr("记忆")}</button>` : `<button class="btn-xs" data-action="open-panel" data-value="world">${tr("世界书")}</button>`}
          </div>
          <input type="search" id="story-search-input" value="${escapeHtml(ui.storySearch)}" placeholder="${tr("搜索故事 / 角色…")}" data-input="story-search" style="margin-bottom:8px;padding:6px 10px;font-size:12.5px;" />
          <div id="story-list-items">${renderStoryListHtml()}</div>
        </div>

        <div class="sidebar-foot">
          <div class="swatch-row" title="${tr("切换氛围背景")}">
            ${['snow-inn', 'xianxia', 'amber-hearth', 'minimal-dark'].map(b => `
              <button class="swatch ${b} ${ui.state.settings.backdrop === b ? 'active' : ''}" data-action="set-backdrop" data-value="${b}" aria-label="${b}"></button>
            `).join('')}
          </div>
          <button class="btn-xs btn-outline" data-action="open-panel" data-value="provider">${tr("⚙ 样式与通道")}</button>
        </div>
      </aside>
    ` : ''}

    <main class="main-stage">
      <header class="topbar">
        <div class="topbar-left">
          ${!ui.leftOpen ? `<button class="btn-xs btn-outline" data-action="toggle-left">${tr("☰ 侧栏")}</button>` : ''}
          <span class="topbar-title">${escapeHtml(headerTitle)}</span>
        </div>
        <div class="topbar-right">
          ${renderLanguageButton()}
          ${renderQuickModelSelectHtml()}
          <button title="${escapeHtml(conn.text)}" class="status-pill js-status-pill ${conn.cls}" data-action="open-panel" data-value="provider">
            <span class="dot"></span><span>${escapeHtml(conn.text)}</span>
          </button>
          ${!isStarlight ? `
            <button class="btn-xs ${ui.rightOpen ? 'btn-soft' : 'btn-outline'}" data-action="toggle-right">
              ${ui.rightOpen ? tr("收起工作台 ◨") : tr("展开工作台 ◧")}
            </button>
          ` : `
            <button class="btn-xs btn-outline" data-action="open-panel" data-value="provider">${tr("切换样式")}</button>
          `}
        </div>
      </header>

      <div class="banner warn js-offline-banner" ${conn.banner ? '' : 'hidden'}>${escapeHtml(conn.banner)}</div>

      <div class="stage-body">
        ${stageHtml}
      </div>
    </main>

    ${!isStarlight && ui.rightOpen ? `
      <aside class="workbench">
        <div class="workbench-tabs">
          ${[
            ['world', tr("世界书")],
            ['memory', tr("记忆/存档")],
            ['compat', tr("状态/规则")],
            ['widgets', tr("挂件")],
            ['preset', tr("预设")],
            ['card', tr("角色/群聊")],
            ['provider', tr("通道/语音")]
          ].map(([k, label]) => `
            <button class="${ui.rightTab === k ? 'active' : ''}" data-action="right-tab" data-value="${k}">${label}</button>
          `).join('')}
          <button class="workbench-close" data-action="toggle-right" aria-label="${tr('关闭')}">✕</button>
        </div>
        <div class="workbench-body" id="workbench-scroll">
          ${renderWorkbenchContent(ui.rightTab)}
        </div>
      </aside>
    ` : ''}
  `;
}

function renderShellClassicST() {
  const conn = getConnectionSummary();
  const activeCard = ui.chat ? getCard(ui.chat.cardId) : null;
  const activeGroup = ui.chat?.group || null;

  const icons = [
    ['stories', '☰', tr("故事/大厅")],
    ['provider', '🔌', tr("通道/语音")],
    ['world', '📖', tr("世界书")],
    ['memory', '💾', tr("记忆/存档")],
    ['compat', '🧩', tr("状态/规则")],
    ['widgets', '🎲', tr("挂件")],
    ['preset', '🎛️', tr("预设参数")],
    ['card', '🎭', tr("角色/群聊")]
  ];

  const stageHtml = ui.view === 'chat' && ui.chat
    ? renderChatStageHtml({ isClassic: true })
    : ui.view === 'cards'
      ? renderCardsLibraryHtml()
      : renderLobbyHtml();

  return `
    <div class="classic-shell">
      <header class="classic-topbar">
        <div class="classic-icon-strip">
          ${icons.map(([key, icon, label]) => `
            <button class="classic-icon-btn ${ui.classicDrawer === key ? 'active' : ''}" data-action="classic-drawer" data-value="${key}">
              <span>${icon}</span><span>${label}</span>
            </button>
          `).join('')}
          <button class="classic-icon-btn" data-action="import-card"><span>＋</span><span>${tr("导入卡")}</span></button>
          <button class="classic-icon-btn" data-action="open-card-editor"><span>✎</span><span>${tr("新建卡")}</span></button>
        </div>

        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${renderLanguageButton()}
          ${renderQuickModelSelectHtml()}
          <button title="${escapeHtml(conn.text)}" class="status-pill js-status-pill ${conn.cls}" data-action="classic-drawer" data-value="provider">
            <span class="dot"></span><span>${escapeHtml(conn.text)}</span>
          </button>
        </div>
      </header>

      <div class="banner warn js-offline-banner" ${conn.banner ? '' : 'hidden'}>${escapeHtml(conn.banner)}</div>

      ${ui.classicDrawer ? `
        <div class="classic-drawer-anchor">
          <div class="classic-drawer">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
              <strong style="color:var(--accent);">${tr("经典抽屉面板")}</strong>
              <button class="btn-xs btn-outline" data-action="classic-drawer" data-value="">${tr("收起 ▲")}</button>
            </div>
            <div id="classic-drawer-body">${renderWorkbenchContent(ui.classicDrawer)}</div>
          </div>
        </div>
      ` : ''}

      <div class="classic-center">
        <div class="classic-glass-card">
          ${ui.view === 'chat' && ui.chat ? `
            <div style="padding:10px 16px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;background:rgba(0,0,0,0.2);">
              <strong style="color:var(--accent);">${escapeHtml(activeGroup ? `👥 ${activeGroup.name}` : (activeCard?.name || tr("故事")))}${ui.chat.title ? ' · ' + escapeHtml(ui.chat.title) : ''}</strong>
              <small>${tr("点击顶部图标展开面板 · 左右箭头 ‹ › 切换 Swipe")}</small>
            </div>
          ` : ''}
          ${stageHtml}
        </div>
      </div>
    </div>
  `;
}

// ==================== Render Cycle ====================

function renderModal() {
  const root = $('#modal-root');
  if (!root) return;
  if (!ui.modal) {
    root.hidden = true;
    root.innerHTML = '';
    return;
  }

  let html = '';
  if (ui.modal === 'card-editor') {
    html = renderCardEditorModal({
      card: ui.modalData.card,
      worldbooks: ui.state.worldbooks,
      tab: ui.modalData.tab || 'profile',
      pendingAvatarDataUrl: ui.modalData.pendingAvatarDataUrl || ''
    });
  } else if (ui.modal === 'worldbook-editor') {
    html = renderWorldbookEditorModal({ worldbook: ui.modalData.worldbook });
  } else if (ui.modal === 'regex-editor') {
    html = renderRegexEditorModal(ui.modalData);
  } else if (ui.modal === 'panel') {
    const titles = {
      world: tr("📖 世界书管理与预览"),
      memory: tr("💾 记忆摘要、作者注释与存档"),
      compat: tr("🧩 互动状态栏、数值与正则规则"),
      widgets: tr("🎲 掷骰器、随手记与 DIY 挂件"),
      preset: tr("🎛️ 提示词预设与参数"),
      card: tr("🎭 角色卡、群聊与玩家人设"),
      provider: tr("⚙ 模型通道、语音朗读与剧情配图")
    };
    html = renderPanelModal({
      title: titles[ui.modalData.tab] || tr("设置"),
      bodyHtml: renderWorkbenchContent(ui.modalData.tab)
    });
  } else if (ui.modal === 'branch') {
    html = renderBranchModal(ui.modalData);
  } else if (ui.modal === 'delete-msg') {
    html = renderDeleteMessageModal(ui.modalData);
  } else if (ui.modal === 'save-slots') {
    html = renderSaveSlotsModal({
      saves: ui.state.saves || [],
      activeChat: ui.chat,
      query: ui.modalData?.query ?? ui.saveSlotFilter
    });
  } else if (ui.modal === 'prompt-preview') {
    html = renderPromptPreviewModal(ui.modalData);
  } else if (ui.modal === 'group-editor') {
    html = renderGroupEditorModal({
      group: ui.modalData?.group || null,
      cards: ui.state.cards || []
    });
  } else if (ui.modal === 'image-prompt') {
    html = renderImagePromptModal({
      ...ui.modalData,
      media: ui.state.settings?.media || {}
    });
  } else if (ui.modal === 'video-prompt') {
    html = renderVideoPromptModal({
      ...ui.modalData,
      media: ui.state.settings?.media || {}
    });
  } else if (ui.modal === 'widget-editor') {
    html = renderWidgetEditorModal({ widget: ui.modalData?.widget || null });
  } else if (ui.modal === 'export-dir') {
    html = renderExportDirModal(ui.modalData || {});
  }

  root.innerHTML = html;
  root.hidden = false;
}

function render({ scrollBottom = false } = {}) {
  if (!ui.state) return;
  if (ui.state.settings?.language !== getLocale()) applyLanguage(ui.state.settings.language);
  beginRenderCycle();
  applyThemeAttrs();

  const layout = ui.state.settings?.layout || 'modern-3pane';
  const appEl = $('#app');

  if (layout === 'classic-st') {
    appEl.innerHTML = renderShellClassicST();
  } else if (layout === 'starlight-2pane') {
    appEl.innerHTML = renderShellModernOrStarlight(true);
  } else {
    appEl.innerHTML = renderShellModernOrStarlight(false);
  }

  renderModal();

  // Bind composer live input & Enter-to-send
  const composer = $('#composer-input');
  if (composer && ui.chat) {
    composer.addEventListener('input', () => {
      ui.drafts.set(ui.chat.id, composer.value);
      const sendBtn = $('#send-btn');
      if (sendBtn) sendBtn.disabled = !getConnectionSummary().ready && !parseSaveCommand(composer.value);
    });
    composer.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        runGenerate('send');
      }
    });
  }

  // Mount sandbox iframes across BOTH chat messages and DIY workbench/drawer/modal widgets
  runPostRenderHooks(document.body, {
    chat: ui.chat,
    card: ui.chat ? getCard(ui.chat.cardId) : null,
    onFillInput(filledText) {
      if (!ui.chat || !filledText) return;
      const input = $('#composer-input');
      ui.drafts.set(ui.chat.id, filledText);
      if (input) {
        input.value = filledText;
        input.focus();
        input.scrollIntoView({ block: 'nearest' });
      }
      showToast(tr("已将动作指令填入输入框，确认无误后点击发送 ↑"));
    }
  });

  const chatScroll = $('#chat-scroll');
  if (chatScroll && scrollBottom) {
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }
}

// ==================== Form Snapshots (Never Lose Edits!) ====================

function collectEntryCards(selector) {
  const items = [];
  document.querySelectorAll(selector).forEach(el => {
    const keysText = el.querySelector('.we-keys')?.value || '';
    items.push({
      id: el.dataset.entryId || undefined,
      comment: el.querySelector('.we-comment')?.value || '',
      keys: keysText.split(/[,，、;；\n]/).map(s => s.trim()).filter(Boolean),
      position: el.querySelector('.we-position')?.value || 'before_char',
      order: Number(el.querySelector('.we-order')?.value) || 100,
      enabled: Boolean(el.querySelector('.we-enabled')?.checked),
      constant: Boolean(el.querySelector('.we-constant')?.checked),
      content: el.querySelector('.we-content')?.value || ''
    });
  });
  return items;
}

function snapshotCardEditorForm() {
  if (ui.modal !== 'card-editor' || !$('#card-editor-form')) return;
  const c = ui.modalData.card;
  c.name = $('#ce-name')?.value ?? c.name;
  c.tags = ($('#ce-tags')?.value || '').split(/[,，、]/).map(s => s.trim()).filter(Boolean);
  c.description = $('#ce-desc')?.value ?? c.description;
  c.personality = $('#ce-personality')?.value ?? c.personality;
  c.scenario = $('#ce-scenario')?.value ?? c.scenario;
  c.first_mes = $('#ce-first')?.value ?? c.first_mes;
  c.mes_example = $('#ce-examples')?.value ?? c.mes_example;
  c.system_prompt = $('#ce-sys')?.value ?? c.system_prompt;
  c.post_history_instructions = $('#ce-post')?.value ?? c.post_history_instructions;
  c.creator = $('#ce-creator')?.value ?? c.creator;
  c.character_version = $('#ce-version')?.value ?? c.character_version;
  c.creator_notes = $('#ce-notes')?.value ?? c.creator_notes;
  c.alternate_greetings = [...document.querySelectorAll('.ce-alt-text')].map(el => el.value);
  c.embeddedBook = {
    name: c.embeddedBook?.name || tr("{0} · 内置世界书", c.name || tr("角色")),
    entries: collectEntryCards('.ce-entry-item')
  };
  c.linkedWorldbookIds = [...document.querySelectorAll('.ce-linked-wb:checked')].map(el => el.value);
}

function snapshotWorldbookEditorForm() {
  if (ui.modal !== 'worldbook-editor' || !$('#wb-editor-form')) return;
  const wb = ui.modalData.worldbook;
  wb.name = $('#wb-name')?.value ?? wb.name;
  wb.description = $('#wb-desc')?.value ?? wb.description;
  wb.global = Boolean($('#wb-global')?.checked);
  wb.entries = collectEntryCards('.wb-entry-item');
}

// ==================== Generation Flow ====================

async function handleSlashSave(rawTitle = '') {
  if (!ui.chat) return;
  const title = String(rawTitle || '').trim();
  const hasSummary = Boolean(ui.chat.memorySummary?.text?.trim());
  let res;
  if (!hasSummary) {
    const conn = getConnectionSummary();
    if (!conn.ready) {
      throw new Error(tr("当前对话尚无文字摘要且模型未连接，请先在右侧「记忆/存档」面板手写摘要后再 /存档"));
    }
    showToast(tr("当前对话尚无摘要，正在为您自动归纳前情并写入存档…"));
    res = await post('chat/summarize', { id: ui.chat.id, createSaveSlot: true, title: title || undefined });
  } else {
    res = await post('save/create', { chatId: ui.chat.id, title: title || undefined });
  }
  ui.state = res;
  if (res.chat) ui.chat = res.chat;
  showToast(tr("💾 已存入进度存档「{0}」", res.saveSlot?.title || title || tr("最新存档")));
  render();
}

async function handleSlashLoad(rawQuery = '') {
  const query = String(rawQuery || '').trim();
  const saves = ui.state?.saves || [];
  if (!query && saves.length > 1) {
    ui.saveSlotFilter = '';
    ui.modal = 'save-slots';
    ui.modalData = { query: '' };
    renderModal();
    showToast(tr("请选择要读取的进度存档（或直接输入 /读取存档 关键词）"));
    return;
  }
  const res = await post('save/load', {
    query,
    cardId: ui.chat?.cardId,
    groupId: ui.chat?.groupId
  });
  ui.state = res;
  ui.chat = res.chat;
  ui.worldPreview = null;
  ui.floorHitIdx = 0;
  ui.view = 'chat';
  ui.modal = null;
  ui.modalData = null;
  showToast(tr("📂 已载入存档「{0}」并开启轻装新对话！", res.loadedSave?.title || ''));
  render({ scrollBottom: true });
  scheduleWorldPreview();
}

function parseSaveCommand(text) {
  const match = text?.trim().match(/^\/(存档|save|读取存档|读档|load)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  return { save: /^(存档|save)$/i.test(match[1]), argument: match[2] || '' };
}

async function runGenerate(mode = 'send', { short = false, speakerCardId = '' } = {}) {
  if (!ui.chat || ui.generating) return;

  let text = '';
  if (mode === 'send') {
    text = ($('#composer-input')?.value ?? ui.drafts.get(ui.chat.id) ?? '').trim();
    if (!text) return;
    const command = parseSaveCommand(text);
    if (command) {
      ui.drafts.delete(ui.chat.id);
      if ($('#composer-input')) $('#composer-input').value = '';
      if ($('#send-btn')) $('#send-btn').disabled = !getConnectionSummary().ready;
      try {
        if (command.save) await handleSlashSave(command.argument);
        else await handleSlashLoad(command.argument);
      } catch (err) {
        showToast(err.message || (command.save ? tr("存档失败") : tr("读取存档失败")));
      }
      return;
    }
    ui.drafts.set(ui.chat.id, text);
  }

  const conn = getConnectionSummary();
  if (!conn.ready) {
    showToast(conn.banner || tr("当前模型通道未就绪"));
    return;
  }

  const chosenBridgeModel = ui.state.settings.bridgeModel || 'follow-session';
  const abortController = new AbortController();
  ui.generating = true;
  ui.aborting = false;
  ui.groupNextSpeakerId = speakerCardId || '';
  ui.genStartedAt = Date.now();
  ui.genStage = 'dispatching';
  ui.genStageModel = ui.state.settings.activeProvider === 'account-bridge'
    ? getEffectiveBridgeModel()
    : (ui.status?.activeApiProfile?.model || '');
  ui.genAbortController = abortController;
  ui.streamMode = mode;
  ui.streamUserText = text;
  ui.streamProse = '';
  ui.streamThink = '';
  ui.failures.delete(ui.chat.id);
  render({ scrollBottom: true });
  startGenTimer();

  const showThinking = ui.state.settings?.showThinking !== false;
  let rafId = 0;
  let wasStopped = false;

  const flushStreamDom = () => {
    rafId = 0;
    const thinkEl = $('#stream-think');
    if (thinkEl && showThinking && ui.streamThink) {
      thinkEl.innerHTML = renderThinkingHtml(ui.streamThink, { streaming: true });
    }
    const proseEl = $('#stream-prose');
    if (proseEl && ui.streamProse) {
      proseEl.innerHTML = renderMessageHtml(ui.streamProse, { streaming: true });
    }
    const scroller = $('#chat-scroll');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  };

  try {
    const result = await streamGenerate(
      {
        chatId: ui.chat.id,
        mode,
        text,
        short,
        speakerCardId: speakerCardId || undefined,
        rev: ui.chat.messages.length,
        targetModel: (ui.state.settings.activeProvider === 'account-bridge' && chosenBridgeModel !== 'follow-session')
          ? chosenBridgeModel
          : undefined,
        expectedModel: (ui.state.settings.activeProvider === 'account-bridge' && chosenBridgeModel === 'follow-session')
          ? (ui.status?.bridge?.sessionModel || ui.status?.bridge?.model)
          : undefined
      },
      {
        signal: abortController.signal,
        onStart({ model }) {
          if (model) ui.genStageModel = model;
        },
        onStage({ stage, model }) {
          ui.genStage = stage || 'inferring';
          if (model) ui.genStageModel = model;
          const waitEl = $('#gen-wait-text');
          if (waitEl && !ui.streamProse) waitEl.textContent = formatWaitText();
        },
        onDelta({ textDelta, thinkDelta }) {
          if (thinkDelta) ui.streamThink += thinkDelta;
          if (textDelta) ui.streamProse += textDelta;
          if (!rafId) rafId = requestAnimationFrame(flushStreamDom);
        }
      }
    );

    if (result?.stopped) {
      wasStopped = true;
      showToast(result.message || tr("已停止本次生成，草稿已保留"));
    } else if (result?.chat) {
      ui.state = result;
      ui.chat = result.chat;
      if (mode === 'send') ui.drafts.delete(ui.chat.id);
      if (result.aborted) showToast(tr("已停止生成，并保存已输出的正文"));
    }
  } catch (err) {
    ui.failures.set(ui.chat.id, err.message || tr("生成回复失败"));
    showToast(err.message || tr("生成失败，草稿已保留"));
  } finally {
    if (rafId) cancelAnimationFrame(rafId);
    stopGenTimer();
    ui.generating = false;
    ui.aborting = false;
    ui.groupNextSpeakerId = '';
    ui.genStartedAt = 0;
    ui.genStage = 'dispatching';
    ui.genStageModel = '';
    ui.genAbortController = null;
    ui.streamUserText = '';
    ui.streamProse = '';
    ui.streamThink = '';
    render({ scrollBottom: true });
    scheduleWorldPreview();
    if (wasStopped) $('#composer-input')?.focus();
  }
}

function ensureVideoPolling() {
  if (ui.videoPollTimer) return;
  ui.videoPollTimer = setInterval(async () => {
    if (!ui.videoJobs.size) {
      clearInterval(ui.videoPollTimer);
      ui.videoPollTimer = null;
      return;
    }
    for (const [msgId, job] of [...ui.videoJobs.entries()]) {
      try {
        const res = await post('media/video-poll', { jobId: job.id });
        const updated = res.job;
        if (!updated) continue;
        if (updated.status === 'Done') {
          ui.videoJobs.delete(msgId);
          if (res.cards) ui.state = res;
          if (res.chat && ui.chat?.id === res.chat.id) ui.chat = res.chat;
          showToast(tr("🎬 MiniMax 海螺剧情视频已生成并永久保存！"));
          render();
        } else if (updated.status === 'Fail') {
          ui.videoJobs.delete(msgId);
          showToast(tr("视频生成未能完成：{0}", updated.error || tr("请检查参数或描述词")));
          render();
        } else {
          ui.videoJobs.set(msgId, updated);
          const banner = $(`#video-job-status-${msgId}`);
          if (banner) {
            const sec = Math.max(1, Math.floor((Date.now() - updated.createdAt) / 1000));
            banner.innerHTML = `<span>${tr("🎬 正在生成海螺视频（{0} · {1} · 已等待 {2}s）…", escapeHtml(updated.model), escapeHtml(updated.status || 'Processing'), sec)}</span>`;
          }
        }
      } catch (err) {
        ui.videoJobs.delete(msgId);
        showToast(err.message || tr("查询视频任务失败"));
        render();
      }
    }
  }, 4000);
}

// ==================== Actions & Event Delegation ====================

function openPanelSmart(tab) {
  const layout = ui.state.settings?.layout || 'modern-3pane';
  if (layout === 'modern-3pane') {
    ui.rightOpen = true;
    ui.rightTab = tab;
    ui.modal = null;
  } else if (layout === 'classic-st') {
    ui.classicDrawer = tab;
    ui.modal = null;
  } else {
    ui.modal = 'panel';
    ui.modalData = { tab };
  }
  render();
}

async function openChatById(chatId) {
  const res = await post('chat/read', { id: chatId });
  ui.chat = res.chat;
  ui.worldPreview = null;
  ui.view = 'chat';
  ui.editingMsgId = null;
  ui.classicDrawer = null;
  render({ scrollBottom: true });
  scheduleWorldPreview();
}

async function handleFileUpload(file) {
  if (!file) return;
  if (file.size > 16 * 1024 * 1024 || !/\.(png|json)$/i.test(file.name)) {
    return showToast(tr("请选择 16 MB 以内的 PNG 或 JSON 角色卡"));
  }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const b64 = String(reader.result || '').split(',')[1] || '';
      const res = await post('card/import', { data: b64 });
      ui.state = res;
      if (res.chat) {
        ui.chat = res.chat;
        ui.worldPreview = null;
        ui.view = 'chat';
      }
      showToast(tr("已导入角色卡「{0}」", res.card.name));
      render({ scrollBottom: true });
      if (res.chat) scheduleWorldPreview();
    } catch (err) {
      showToast(err.message);
    }
  };
  reader.readAsDataURL(file);
}

/** 导出位置窗口：向后端要某个目录下的子文件夹，并刷新弹窗。 */
async function loadExportDir(dir) {
  const source = ui.modalData;
  const data = { ...source };
  try {
    const res = await post('fs/list-dirs', { dir });
    data.dir = res.path || '';
    data.parent = res.parent || '';
    data.dirs = res.dirs || [];
    data.truncated = Boolean(res.truncated);
    data.defaultDir = res.defaultDir || data.defaultDir || '';
    data.error = '';
  } catch (err) {
    data.dir = dir;
    data.error = err.message || tr("无法读取该目录");
  }
  if (ui.modalData !== source || ui.modal !== 'export-dir') return;
  data.cardName = $('#export-name')?.value ?? data.cardName;
  data.format = $('#export-format-select')?.value ?? data.format;
  ui.modalData = data;
  renderModal();
}

async function handleActionClick(btn) {
  const action = btn.dataset.action;
  const id = btn.dataset.id;
  const val = btn.dataset.value;

  try {
    switch (action) {
      case 'switch-language':
        await switchLanguage(btn);
        return;

      case 'nav':
        ui.view = val;
        if (val !== 'chat') ui.chat = null;
        ui.classicDrawer = null;
        render();
        return;

      case 'toggle-left':
        ui.leftOpen = !ui.leftOpen;
        render();
        return;

      case 'toggle-right':
        ui.rightOpen = !ui.rightOpen;
        render();
        if (ui.rightOpen && ui.rightTab === 'world') scheduleWorldPreview();
        return;

      case 'right-tab':
        ui.rightTab = val;
        render();
        if (val === 'world') scheduleWorldPreview();
        return;

      case 'classic-drawer':
        ui.classicDrawer = (!val || ui.classicDrawer === val) ? null : val;
        render();
        if (ui.classicDrawer === 'world') scheduleWorldPreview();
        return;

      case 'open-panel':
        openPanelSmart(val);
        if (val === 'world') scheduleWorldPreview();
        return;

      case 'close-modal':
        ui.modal = null;
        ui.modalData = null;
        renderModal();
        return;

      case 'import-card':
        $('#card-file-input').click();
        return;

      case 'card-export-save':
      case 'card-export-all-save': {
        const all = action === 'card-export-all-save';
        const card = all ? null : ui.state.cards.find(c => c.id === id);
        if (!all && !card) throw new Error(tr("找不到这张角色卡"));
        const stem = cardFileStem(card);
        const result = await saveCardAs(card, stem);
        if (result !== null) {
          if (result) showToast(tr("已保存 ") + result);
          return;
        }
        ui.modal = 'export-dir';
        ui.modalData = { mode: all ? 'all' : 'card', cardId: id, cardName: stem, format: 'png' };
        await loadExportDir('');
        return;
      }

      case 'export-dir-select': {
        const input = $('#export-dir-input');
        input.focus();
        input.select();
        return;
      }

      case 'export-dir-go': {
        const input = $('#export-dir-input');
        await loadExportDir(input ? input.value.trim() : '');
        return;
      }

      case 'export-dir-enter':
        await loadExportDir(val || '');
        return;

      case 'export-dir-up':
        await loadExportDir(ui.modalData?.parent || '');
        return;

      case 'export-dir-default':
        await loadExportDir(ui.modalData?.defaultDir || '');
        return;

      case 'export-dir-confirm': {
        const data = ui.modalData || {};
        const input = $('#export-dir-input');
        const dir = input ? input.value.trim() : '';
        if (!dir) return showToast(tr("请先填写或选择一个保存位置"));

        const name = $('#export-name').value.trim();
        if (!name) return showToast(tr("请输入文件名"));
        const format = $('#export-format-select')?.value || 'zip';
        btn.disabled = true;
        try {
          const saved = await post(data.mode === 'all' ? 'card/export-all-save' : 'card/export-save',
            { id: data.cardId, format, dir, name });
          if (ui.modalData === data) {
            ui.modal = null;
            ui.modalData = null;
            renderModal();
          }
          showToast(tr("已保存 ") + saved.path);
        } finally {
          btn.disabled = false;
        }
        return;
      }

      case 'load-demo': {
        const res = await post('card/demo', { sample: val });
        ui.state = res;
        ui.chat = res.chat;
        ui.worldPreview = null;
        ui.view = 'chat';
        showToast(tr("已载入示例角色「{0}」", res.card.name));
        render({ scrollBottom: true });
        scheduleWorldPreview();
        return;
      }

      case 'open-chat':
        await openChatById(id);
        return;

      case 'new-chat': {
        const res = await post('chat/new', { cardId: id });
        ui.state = res;
        ui.chat = res.chat;
        ui.worldPreview = null;
        ui.view = 'chat';
        ui.classicDrawer = null;
        render({ scrollBottom: true });
        scheduleWorldPreview();
        return;
      }

      case 'delete-chat': {
        if (!confirm(tr("确认删除这段故事存档？对应角色卡会保留。"))) return;
        ui.state = await post('chat/delete', { id });
        if (ui.chat?.id === id) {
          ui.chat = null;
          ui.view = 'home';
        }
        showToast(tr("存档已删除"));
        render();
        return;
      }

      case 'select-opening': {
        const res = await post('chat/select-opening', { id: ui.chat.id, openingIndex: Number(btn.dataset.index) });
        ui.state = res;
        ui.chat = res.chat;
        render({ scrollBottom: true });
        scheduleWorldPreview();
        return;
      }

      case 'send':
        await runGenerate('send');
        return;

      case 'send-short':
        await runGenerate('send', { short: true });
        return;

      case 'regenerate':
        await runGenerate('regenerate');
        return;

      case 'continue':
        await runGenerate('continue');
        return;

      case 'abort-generate': {
        if (!ui.generating || ui.aborting) return;
        ui.aborting = true;
        document.querySelectorAll('[data-action="abort-generate"]').forEach(b => {
          b.disabled = true;
          b.textContent = tr("停止中…");
        });
        const waitEl = $('#gen-wait-text');
        if (waitEl && !ui.streamProse) waitEl.textContent = formatWaitText();
        const ac = ui.genAbortController;
        post('chat/abort').catch(() => {});
        setTimeout(() => {
          if (ui.generating && ui.aborting && ui.genAbortController === ac) {
            ac?.abort();
          }
        }, 500);
        return;
      }

      case 'swipe': {
        const msg = ui.chat.messages.find(m => m.id === id);
        if (!msg) return;
        const delta = Number(btn.dataset.delta) || 0;
        const nextIdx = (msg.swipeId + delta + msg.swipes.length) % msg.swipes.length;
        const res = await post('chat/swipe', { id: ui.chat.id, messageId: id, swipeId: nextIdx });
        ui.state = res;
        ui.chat = res.chat;
        render();
        return;
      }

      case 'start-edit-msg':
        ui.editingMsgId = id;
        render();
        $('#edit-msg-textarea')?.focus();
        return;

      case 'cancel-edit-msg':
        ui.editingMsgId = null;
        render();
        return;

      case 'save-edit-msg': {
        const text = $('#edit-msg-textarea')?.value || '';
        const res = await post('chat/edit-message', { id: ui.chat.id, messageId: id, text });
        ui.state = res;
        ui.chat = res.chat;
        ui.editingMsgId = null;
        showToast(tr("消息已保存"));
        render();
        return;
      }

      case 'open-branch-modal': {
        const idx = Number(btn.dataset.index);
        const msg = ui.chat.messages[idx];
        const card = getCard(ui.chat.cardId);
        const count = 1 + ui.state.chats.filter(x => x.cardId === ui.chat.cardId && x.parentId).length;
        ui.modal = 'branch';
        ui.modalData = {
          floorIndex: idx,
          isUserFloor: msg?.role === 'user',
          defaultTitle: tr("{0} · 分支 {1}", (card?.name || tr("故事")).slice(0, 14), count)
        };
        renderModal();
        $('#branch-title-input')?.select();
        return;
      }

      case 'branch-confirm': {
        const idx = Number(btn.dataset.index);
        const msg = ui.chat.messages[idx];
        const isUser = msg?.role === 'user';
        const title = $('#branch-title-input')?.value || '';
        const res = await post('chat/branch', {
          id: ui.chat.id,
          end: isUser ? idx : idx + 1,
          rev: ui.chat.messages.length,
          title
        });
        ui.state = res;
        ui.chat = res.chat;
        if (isUser) {
          ui.drafts.set(res.chat.id, getActiveSwipe(msg).text);
        }
        ui.modal = null;
        showToast(tr("平行分支已创建，原存档保持不变"));
        render({ scrollBottom: true });
        scheduleWorldPreview();
        return;
      }

      case 'open-delete-msg':
        ui.modal = 'delete-msg';
        ui.modalData = { messageId: id, floorNumber: Number(btn.dataset.floor) };
        renderModal();
        return;

      case 'delete-msg-confirm': {
        const res = await post('chat/delete-message', {
          id: ui.chat.id,
          messageId: id,
          truncateAfter: btn.dataset.truncate === '1'
        });
        ui.state = res;
        ui.chat = res.chat;
        ui.modal = null;
        showToast(btn.dataset.truncate === '1' ? tr("已删除该楼层及后续对话") : tr("已删除该楼层"));
        render();
        scheduleWorldPreview();
        return;
      }

      // ---------- Character Card Workshop ----------
      case 'open-card-editor': {
        let fullCard = null;
        if (id) {
          const res = await post('card/get', { id });
          fullCard = structuredClone(res.card);
        } else {
          fullCard = {
            name: '',
            description: '',
            personality: '',
            scenario: '',
            first_mes: '',
            mes_example: '',
            system_prompt: '',
            post_history_instructions: '',
            creator_notes: '',
            alternate_greetings: [],
            tags: [],
            creator: '',
            character_version: '1.0',
            embeddedBook: { name: tr("内置世界书"), entries: [] },
            linkedWorldbookIds: []
          };
        }
        ui.modal = 'card-editor';
        ui.modalData = {
          card: fullCard,
          tab: btn.dataset.tab || 'profile',
          pendingAvatarBase64: '',
          pendingAvatarDataUrl: ''
        };
        renderModal();
        return;
      }

      case 'card-editor-tab':
        snapshotCardEditorForm();
        ui.modalData.tab = val;
        renderModal();
        return;

      case 'pick-card-avatar':
        $('#avatar-file-input').click();
        return;

      case 'ce-add-alt':
        snapshotCardEditorForm();
        ui.modalData.card.alternate_greetings.push('');
        renderModal();
        return;

      case 'ce-remove-alt':
        snapshotCardEditorForm();
        ui.modalData.card.alternate_greetings.splice(Number(btn.dataset.index), 1);
        renderModal();
        return;

      case 'ce-add-entry':
        snapshotCardEditorForm();
        ui.modalData.card.embeddedBook.entries.push({
          comment: '',
          keys: [],
          position: 'before_char',
          order: 100,
          enabled: true,
          constant: false,
          content: ''
        });
        renderModal();
        return;

      case 'ce-remove-entry':
        snapshotCardEditorForm();
        ui.modalData.card.embeddedBook.entries.splice(Number(btn.dataset.index), 1);
        renderModal();
        return;

      case 'card-save': {
        snapshotCardEditorForm();
        const startChat = btn.dataset.start === '1';
        const res = await post('card/save', {
          card: ui.modalData.card,
          avatarBase64: ui.modalData.pendingAvatarBase64 || '',
          startChat
        });
        ui.state = res;
        ui.modal = null;
        if (res.chat) {
          ui.chat = res.chat;
          ui.worldPreview = null;
          ui.view = 'chat';
        }
        showToast(tr("角色卡「{0}」已保存", res.card.name));
        render({ scrollBottom: Boolean(res.chat) });
        scheduleWorldPreview();
        return;
      }

      case 'card-delete-confirm': {
        if (!confirm(tr("确认从角色库删除这张角色卡？已保存的故事不会被强行删除。"))) return;
        ui.state = await post('card/delete', { id });
        ui.modal = null;
        showToast(tr("角色卡已删除"));
        render();
        return;
      }

      // ---------- Worldbooks ----------
      case 'open-worldbook-editor': {
        const existing = id ? structuredClone(ui.state.worldbooks.find(w => w.id === id)) : null;
        ui.modal = 'worldbook-editor';
        ui.modalData = {
          worldbook: existing || { name: '', description: '', global: false, entries: [] }
        };
        renderModal();
        return;
      }

      case 'wb-add-entry':
        snapshotWorldbookEditorForm();
        ui.modalData.worldbook.entries.push({
          comment: '',
          keys: [],
          position: 'before_char',
          order: 100,
          enabled: true,
          constant: false,
          content: ''
        });
        renderModal();
        return;

      case 'wb-remove-entry':
        snapshotWorldbookEditorForm();
        ui.modalData.worldbook.entries.splice(Number(btn.dataset.index), 1);
        renderModal();
        return;

      case 'wb-save': {
        snapshotWorldbookEditorForm();
        const res = await post('worldbook/save', { worldbook: ui.modalData.worldbook });
        ui.state = res;
        ui.modal = null;
        showToast(tr("世界书「{0}」已保存", res.worldbook.name));
        render();
        scheduleWorldPreview();
        return;
      }

      case 'wb-delete': {
        if (!confirm(tr("确认删除整本独立世界书？"))) return;
        ui.state = await post('worldbook/delete', { id });
        ui.modal = null;
        showToast(tr("世界书已删除"));
        render();
        scheduleWorldPreview();
        return;
      }

      case 'refresh-world-preview':
        scheduleWorldPreview({ toastOnDone: true });
        return;

      case 'toggle-chat-book': {
        if (!ui.chat) return;
        const card = getCard(ui.chat.cardId);
        const wb = ui.state.worldbooks.find(w => w.id === id);
        if (!wb) return;
        const prefs = structuredClone(ui.chat.world || { budget: 8000, modes: {}, extraBookIds: [], disabledBookIds: [] });
        prefs.extraBookIds ||= [];
        prefs.disabledBookIds ||= [];
        const defaultOn = wb.global || (card?.linkedWorldbookIds || []).includes(id);
        const currentlyOn = !prefs.disabledBookIds.includes(id) && (defaultOn || prefs.extraBookIds.includes(id));

        if (currentlyOn) {
          prefs.extraBookIds = prefs.extraBookIds.filter(x => x !== id);
          if (defaultOn && !prefs.disabledBookIds.includes(id)) prefs.disabledBookIds.push(id);
        } else {
          prefs.disabledBookIds = prefs.disabledBookIds.filter(x => x !== id);
          if (!defaultOn && !prefs.extraBookIds.includes(id)) prefs.extraBookIds.push(id);
        }
        const res = await post('chat/world-save', { id: ui.chat.id, prefs });
        ui.state = res;
        ui.chat = res.chat;
        render();
        scheduleWorldPreview();
        return;
      }

      // ---------- Presets ----------
      case 'preset-save': {
        const res = await post('preset/save', {
          activate: true,
          preset: {
            id,
            name: $('#preset-name')?.value || tr("自定义预设"),
            maxTokens: Number($('#preset-max-tokens')?.value) || 4096,
            temperature: Number($('#preset-temp')?.value) ?? 0.85,
            maxContextChars: Number($('#preset-context')?.value) || 48000,
            systemPrompt: $('#preset-system')?.value || '',
            postHistoryInstructions: $('#preset-post')?.value || ''
          }
        });
        ui.state = res;
        showToast(tr("预设「{0}」已保存", res.preset.name));
        render();
        return;
      }

      case 'preset-create': {
        const res = await post('preset/save', {
          activate: true,
          preset: {
            name: tr("我的预设 {0}", ui.state.presets.length + 1),
            maxTokens: Number($('#preset-max-tokens')?.value) || 4096,
            temperature: Number($('#preset-temp')?.value) ?? 0.85,
            maxContextChars: Number($('#preset-context')?.value) || 48000,
            systemPrompt: $('#preset-system')?.value || '',
            postHistoryInstructions: $('#preset-post')?.value || ''
          }
        });
        ui.state = res;
        showToast(tr("已新建预设「{0}」", res.preset.name));
        render();
        return;
      }

      case 'preset-delete': {
        if (!confirm(tr("确认删除这个预设？"))) return;
        ui.state = await post('preset/delete', { id });
        showToast(tr("预设已删除"));
        render();
        return;
      }

      // ---------- Personas ----------
      case 'persona-save': {
        const res = await post('persona/save', {
          activate: true,
          persona: {
            id,
            name: $('#persona-name')?.value || tr("旅人"),
            description: $('#persona-desc')?.value || ''
          }
        });
        ui.state = res;
        if (ui.chat && ui.chat.personaId === res.persona.id) {
          const updated = await post('chat/set-persona', { id: ui.chat.id, personaId: res.persona.id });
          ui.state = updated;
          ui.chat = updated.chat;
        }
        showToast(tr("人设「{0}」已保存", res.persona.name));
        render();
        return;
      }

      case 'persona-create': {
        const res = await post('persona/save', {
          activate: true,
          persona: { name: tr("新身份 {0}", ui.state.personas.length + 1), description: '' }
        });
        ui.state = res;
        showToast(tr("已新建玩家人设"));
        render();
        return;
      }

      case 'persona-delete': {
        if (!confirm(tr("确认删除该人设？"))) return;
        ui.state = await post('persona/delete', { id });
        showToast(tr("人设已删除"));
        render();
        return;
      }

      // ---------- Providers & Layouts ----------
      case 'set-provider':
        ui.state = await post('settings/update', { activeProvider: val });
        ui.status = await post('status');
        showToast(val === 'custom-api' ? tr("已切换至自定义 API（流式）通道") : tr("已切换至 MiniMax Code 账号额度通道"));
        render();
        return;

      case 'refresh-host-models':
        ui.status = await post('provider/refresh-host-models');
        showToast(tr("已刷新 MiniMax Code 模型列表（共 {0} 个）", ui.status.hostModels?.models?.length || 0));
        render();
        return;

      case 'apply-custom-bridge-model': {
        const customModel = ($('#bridge-custom-model')?.value || '').trim();
        if (!customModel) {
          showToast(tr("请输入 provider/model，例如 minimax/DeepSeek-Flash"));
          return;
        }
        ui.state = await post('settings/update', { bridgeModel: customModel });
        ui.status = await post('status');
        showToast(tr("已切换账号通道模型：{0}", getHostModelLabel(customModel)));
        render();
        return;
      }

      case 'fill-api-preset': {
        const presetTemplates = {
          'minimax-m4': { name: tr("MiniMax 开放平台 · M4"), baseUrl: 'https://api.minimaxi.com/v1', model: 'MiniMax-M4' },
          'minimax-m31': { name: tr("MiniMax 开放平台 · M3.1-Flash"), baseUrl: 'https://api.minimaxi.com/v1', model: 'MiniMax-M3.1-Flash' },
          'deepseek-chat': { name: 'DeepSeek Chat', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
          'deepseek-reasoner': { name: 'DeepSeek Reasoner (R1)', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
          'ollama': { name: tr("本地 Ollama"), baseUrl: 'http://127.0.0.1:11434/v1', model: 'deepseek-r1:14b' }
        };
        const tpl = presetTemplates[val];
        if (tpl) {
          if ($('#api-name')) $('#api-name').value = tpl.name;
          if ($('#api-url')) $('#api-url').value = tpl.baseUrl;
          if ($('#api-model')) $('#api-model').value = tpl.model;
          showToast(tr("已填入「{0}」模板，请确认 API Key 后点击「保存 API 配置」", tpl.name));
        }
        return;
      }

      case 'api-profile-save': {
        ui.state = await post('provider/save-profile', {
          profile: {
            id,
            name: $('#api-name')?.value || tr("自定义 API"),
            baseUrl: $('#api-url')?.value || '',
            apiKey: $('#api-key')?.value || '',
            model: $('#api-model')?.value || '',
            stream: Boolean($('#api-stream')?.checked),
            activate: true
          }
        });
        ui.status = await post('status');
        showToast(tr("自定义 API 配置已保存"));
        render();
        return;
      }

      case 'api-profile-create': {
        ui.state = await post('provider/save-profile', {
          profile: {
            name: tr("新 API 通道 {0}", ui.state.settings.apiProfiles.length + 1),
            baseUrl: 'https://api.minimaxi.com/v1',
            apiKey: '',
            model: 'MiniMax-M4',
            stream: true,
            activate: true
          }
        });
        ui.status = await post('status');
        showToast(tr("已新增 API 配置"));
        render();
        return;
      }

      case 'api-profile-delete': {
        if (!confirm(tr("确认删除这个 API 配置？"))) return;
        ui.state = await post('provider/delete-profile', { id });
        ui.status = await post('status');
        showToast(tr("已删除 API 配置"));
        render();
        return;
      }

      case 'api-profile-test': {
        showToast(tr("正在测试 API 连通性…"));
        const res = await post('provider/test-profile', {
          id,
          baseUrl: $('#api-url')?.value || '',
          apiKey: $('#api-key')?.value || '',
          model: $('#api-model')?.value || ''
        });
        showToast(tr("✓ 连通成功（{0}ms · {1}）：{2}", res.latencyMs, res.model, res.sample));
        return;
      }

      case 'set-layout':
        ui.state = await post('settings/update', { layout: val });
        ui.modal = null;
        ui.classicDrawer = null;
        render();
        showToast(tr("已切换界面样式"));
        return;

      case 'set-backdrop':
        ui.state = await post('settings/update', { backdrop: val });
        render();
        return;

      case 'toggle-sandbox-collapse': {
        const wrap = btn.closest('.mt-sandbox-wrap');
        if (wrap) {
          const collapsed = wrap.classList.toggle('collapsed');
          btn.textContent = collapsed ? tr("展开 ▼") : tr("收起 ▲");
        }
        return;
      }

      case 'toggle-card-sandbox': {
        const cardId = btn.dataset.cardId || ui.chat?.cardId;
        if (!cardId) return;
        const res = await post('card/set-sandbox', {
          cardId,
          chatId: ui.chat?.id,
          enabled: val === '1'
        });
        ui.state = res;
        if (res.chat) ui.chat = res.chat;
        showToast(val === '1' ? tr("已开启本卡安全沙箱状态栏") : tr("已关闭本卡状态栏，仅保留纯文本折叠"));
        render();
        return;
      }

      case 'vars-save': {
        if (!ui.chat) return;
        const current = structuredClone(ui.chat.currentVariables || ui.chat.cardInitVars || { stat_data: {} });
        current.stat_data ||= {};
        document.querySelectorAll('#vars-form-wrap [data-var-path]').forEach(el => {
          let segs;
          try { segs = JSON.parse(el.dataset.varPath); } catch { return; }
          if (!Array.isArray(segs) || !segs.length) return;
          let target = current.stat_data;
          for (let i = 0; i < segs.length - 1; i++) {
            const k = segs[i];
            if (!target[k] || typeof target[k] !== 'object') target[k] = {};
            target = target[k];
          }
          const leaf = segs[segs.length - 1];
          const t = el.dataset.varType;
          if (t === 'number') {
            const n = Number(el.value);
            if (Number.isFinite(n)) target[leaf] = n;
          } else if (t === 'boolean') {
            target[leaf] = el.value === 'true';
          } else if (t === 'json') {
            try { target[leaf] = JSON.parse(el.value); } catch { target[leaf] = el.value; }
          } else {
            target[leaf] = el.value;
          }
        });
        const res = await post('chat/vars-save', { id: ui.chat.id, variables: current });
        ui.state = res;
        if (res.chat) {
          ui.chat = res.chat;
          broadcastVariablesToSandboxes(res.chat.currentVariables);
        }
        showToast(tr("数值修改已保存，状态栏已同步刷新"));
        render();
        return;
      }

      case 'vars-save-json': {
        if (!ui.chat) return;
        let parsed;
        try {
          parsed = JSON.parse($('#vars-json-editor')?.value || '{}');
        } catch (err) {
          showToast(tr("JSON 格式有误：{0}", err.message));
          return;
        }
        const res = await post('chat/vars-save', { id: ui.chat.id, variables: parsed });
        ui.state = res;
        if (res.chat) {
          ui.chat = res.chat;
          broadcastVariablesToSandboxes(res.chat.currentVariables);
        }
        showToast(tr("数值 JSON 已保存并同步到状态栏"));
        render();
        return;
      }

      case 'vars-reset': {
        if (!ui.chat || !confirm(tr("确认将当前故事的数值变量重置回角色卡开局初始值？"))) return;
        const res = await post('chat/vars-reset', { id: ui.chat.id });
        ui.state = res;
        if (res.chat) {
          ui.chat = res.chat;
          broadcastVariablesToSandboxes(res.chat.currentVariables);
        }
        showToast(tr("已恢复为角色卡开局初始数值"));
        render();
        return;
      }

      case 'open-regex-editor': {
        const scope = btn.dataset.scope || 'global';
        const cardId = scope === 'card' ? (ui.chat?.cardId || '') : '';
        const list = scope === 'card' ? (ui.chat?.cardRegexScripts || []) : (ui.state.regexScripts || []);
        const existing = id ? structuredClone(list.find(r => r.id === id)) : null;
        ui.modal = 'regex-editor';
        ui.modalData = {
          rule: existing || {
            scriptName: '',
            findRegex: '',
            replaceString: '',
            placement: [2],
            disabled: false,
            markdownOnly: true,
            promptOnly: false,
            minDepth: null,
            maxDepth: null
          },
          scope,
          cardId,
          testSample: '',
          testResult: null
        };
        renderModal();
        return;
      }

      case 'regex-test': {
        const ruleDraft = collectRegexFormDraft(ui.modalData?.rule);
        const sample = $('#rx-test-sample')?.value || '';
        const card = ui.chat ? getCard(ui.chat.cardId) : null;
        const res = await post('regex/test', {
          rule: ruleDraft,
          sample,
          charName: card?.name || tr("角色"),
          userName: ui.chat?.user || tr("旅人")
        });
        ui.modalData.rule = ruleDraft;
        ui.modalData.testSample = sample;
        ui.modalData.testResult = res;
        renderModal();
        return;
      }

      case 'regex-save': {
        const scope = btn.dataset.scope || ui.modalData?.scope || 'global';
        const cardId = btn.dataset.cardId || ui.modalData?.cardId || ui.chat?.cardId || '';
        const rule = collectRegexFormDraft(ui.modalData?.rule);
        if (!rule.findRegex) {
          showToast(tr("请填写查找表达式"));
          return;
        }
        const endpoint = scope === 'card' ? 'card/regex-save' : 'regex/save';
        const res = await post(endpoint, { cardId, chatId: ui.chat?.id, rule });
        ui.state = res;
        if (res.chat) ui.chat = res.chat;
        ui.modal = null;
        showToast(tr("正则规则「{0}」已保存", rule.scriptName));
        render();
        return;
      }

      case 'regex-delete': {
        if (!confirm(tr("确认删除这条正则规则？"))) return;
        const scope = btn.dataset.scope || 'global';
        const cardId = btn.dataset.cardId || ui.chat?.cardId || '';
        const endpoint = scope === 'card' ? 'card/regex-delete' : 'regex/delete';
        const res = await post(endpoint, { cardId, chatId: ui.chat?.id, ruleId: id });
        ui.state = res;
        if (res.chat) ui.chat = res.chat;
        ui.modal = null;
        showToast(tr("规则已删除"));
        render();
        return;
      }

      case 'import-regex-card':
        if (!ui.chat) return;
        ui.regexImportScope = 'card';
        ui.regexImportCardId = ui.chat.cardId;
        $('#regex-file-input').click();
        return;

      case 'import-regex-global':
        ui.regexImportScope = 'global';
        ui.regexImportCardId = '';
        $('#regex-file-input').click();
        return;

      case 'import-preset':
        $('#preset-file-input').click();
        return;

      case 'import-chat-backup':
        $('#chat-backup-input').click();
        return;

      // ---------- Long-Story Memory, Author Note, /存档 & Prompt Inspector ----------
      case 'memory-save': {
        if (!ui.chat) return;
        const payload = { id: ui.chat.id };
        if ($('#chat-memory-text')) {
          payload.memorySummary = {
            text: $('#chat-memory-text').value,
            enabled: Boolean($('#chat-memory-enabled')?.checked),
            remindEvery: Number($('#chat-memory-remind-every')?.value ?? 16)
          };
        }
        if ($('#chat-author-note')) {
          payload.authorNote = {
            text: $('#chat-author-note').value,
            depth: Number($('#chat-author-depth')?.value ?? 4),
            enabled: Boolean($('#chat-author-enabled')?.checked)
          };
        }
        const res = await post('chat/memory-save', payload);
        ui.state = res;
        ui.chat = res.chat;
        showToast(tr("💾 记忆摘要与作者注释已保存"));
        render();
        return;
      }

      case 'scratchpad-save': {
        if (!ui.chat) return;
        const res = await post('chat/memory-save', {
          id: ui.chat.id,
          scratchpad: $('#chat-scratchpad')?.value ?? ''
        });
        ui.state = res;
        ui.chat = res.chat;
        showToast(tr("📝 剧情随手记便签已保存"));
        render();
        return;
      }

      case 'run-summarize': {
        if (!ui.chat || ui.summaryBusy) return;
        const conn = getConnectionSummary();
        if (!conn.ready) {
          showToast(conn.banner || tr("请先连接模型通道后再总结前情"));
          return;
        }
        ui.summaryBusy = true;
        showToast(tr("✨ 正在调用模型为您梳理近期前情摘要…"));
        render();
        try {
          const res = await post('chat/summarize', { id: ui.chat.id });
          ui.state = res;
          ui.chat = res.chat;
          showToast(tr("✨ 剧情摘要已生成并自动写入长篇记忆！"));
        } finally {
          ui.summaryBusy = false;
          render();
        }
        return;
      }

      case 'run-save-slot': {
        if (!ui.chat) return;
        const card = getCard(ui.chat.cardId);
        const defaultName = tr("{0} · 第{1}楼", ui.chat.group?.name || card?.name || tr("故事"), ui.chat.messages.length);
        const entered = prompt(tr("给这个进度存档起个名字（直接确定使用默认名称）："), defaultName);
        if (entered === null) return;
        await handleSlashSave(entered);
        return;
      }

      case 'open-save-slots': {
        ui.modal = 'save-slots';
        ui.modalData = { query: ui.saveSlotFilter };
        renderModal();
        return;
      }

      case 'save-load-slot': {
        const res = await post('save/load', { id });
        ui.state = res;
        ui.chat = res.chat;
        ui.worldPreview = null;
        ui.view = 'chat';
        ui.modal = null;
        ui.modalData = null;
        showToast(tr("📂 已读取存档「{0}」并开启轻装续写对话！", res.loadedSave?.title || ''));
        render({ scrollBottom: true });
        scheduleWorldPreview();
        return;
      }

      case 'save-delete': {
        if (!confirm(tr("确认删除这个进度存档？原对话不会受影响。"))) return;
        const res = await post('save/delete', { id });
        ui.state = res;
        if (ui.chat) {
          const refreshed = await post('chat/read', { id: ui.chat.id });
          ui.chat = refreshed.chat;
        }
        showToast(tr("存档已删除"));
        render();
        return;
      }

      case 'open-prompt-preview': {
        if (!ui.chat) return;
        const draftText = $('#composer-input')?.value ?? ui.drafts.get(ui.chat.id) ?? '';
        const res = await post('chat/prompt-preview', { id: ui.chat.id, text: draftText });
        ui.modal = 'prompt-preview';
        ui.modalData = { preview: res, chat: ui.chat };
        renderModal();
        return;
      }

      // ---------- Search & Tag Filters ----------
      case 'filter-card-tag':
        ui.cardTag = ui.cardTag === val ? '' : (val || '');
        render();
        return;

      case 'toggle-floor-search':
        ui.floorSearchOpen = !ui.floorSearchOpen;
        ui.floorHitIdx = 0;
        render();
        if (ui.floorSearchOpen) {
          setTimeout(() => $('#floor-search-input')?.focus(), 20);
        }
        return;

      case 'floor-search-next': {
        const hits = [...document.querySelectorAll('.msg-row.search-hit')];
        if (!hits.length) {
          showToast(tr("当前关键词未命中楼层"));
          return;
        }
        const target = hits[ui.floorHitIdx % hits.length];
        ui.floorHitIdx = (ui.floorHitIdx + 1) % hits.length;
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }

      // ---------- Group Chats ----------
      case 'open-group-editor': {
        const existing = id ? (ui.state.groups || []).find(g => g.id === id) : null;
        ui.modal = 'group-editor';
        ui.modalData = { group: existing ? structuredClone(existing) : null };
        renderModal();
        return;
      }

      case 'group-save':
      case 'group-save-and-start': {
        const name = ($('#grp-name')?.value || '').trim();
        const turnMode = $('#grp-turn-mode')?.value || 'sequential';
        const description = ($('#grp-desc')?.value || '').trim();
        const memberIds = [...document.querySelectorAll('.grp-member-check:checked')].map(el => el.value);
        const startChat = action === 'group-save-and-start';
        const res = await post('group/save', {
          group: { id: id || undefined, name, turnMode, description, memberIds },
          startChat
        });
        ui.state = res;
        ui.modal = null;
        ui.modalData = null;
        if (res.chat) {
          ui.chat = res.chat;
          ui.worldPreview = null;
          ui.view = 'chat';
          showToast(tr("👥 群聊「{0}」已开启！", res.group.name));
          render({ scrollBottom: true });
          scheduleWorldPreview();
        } else {
          if (ui.chat && ui.chat.groupId === res.group?.id) {
            const refreshed = await post('chat/read', { id: ui.chat.id });
            ui.chat = refreshed.chat;
          }
          showToast(tr("👥 群聊房间「{0}」已保存", res.group.name));
          render();
        }
        return;
      }

      case 'group-delete': {
        if (!confirm(tr("确认删除这个群聊房间定义？（已产生的对话记录会保留）"))) return;
        ui.state = await post('group/delete', { id });
        ui.modal = null;
        ui.modalData = null;
        showToast(tr("群聊房间已删除"));
        render();
        return;
      }

      case 'group-new-chat': {
        const res = await post('group/new-chat', { groupId: id });
        ui.state = res;
        ui.chat = res.chat;
        ui.worldPreview = null;
        ui.view = 'chat';
        ui.modal = null;
        ui.classicDrawer = null;
        render({ scrollBottom: true });
        scheduleWorldPreview();
        return;
      }

      case 'group-speak':
        await runGenerate('group-turn', { speakerCardId: id });
        return;

      case 'group-next-turn':
        await runGenerate('group-turn');
        return;

      case 'group-toggle-mode': {
        if (!ui.chat?.group) return;
        const g = ui.chat.group;
        const nextMode = g.turnMode === 'random' ? 'sequential' : 'random';
        const res = await post('group/save', {
          group: { ...g, turnMode: nextMode }
        });
        ui.state = res;
        const refreshed = await post('chat/read', { id: ui.chat.id });
        ui.chat = refreshed.chat;
        showToast(tr("群聊已切换为「{0}」", nextMode === 'random' ? tr("🎲 随机接话") : tr("🔄 顺序轮流")));
        render();
        return;
      }

      case 'post-user-only': {
        if (!ui.chat) return;
        const text = ($('#composer-input')?.value ?? ui.drafts.get(ui.chat.id) ?? '').trim();
        if (!text) return;
        const res = await post('chat/post-user-only', { id: ui.chat.id, text });
        ui.state = res;
        ui.chat = res.chat;
        ui.drafts.delete(ui.chat.id);
        render({ scrollBottom: true });
        return;
      }

      // ---------- Multimodal TTS & Scene Image Generation ----------
      case 'msg-tts': {
        if (!ui.chat) return;
        const msg = ui.chat.messages.find(m => m.id === id);
        if (!msg) return;
        const swipe = getActiveSwipe(msg);
        await speakText({
          text: swipe.text,
          msgId: id,
          settings: ui.state.settings,
          onStateChange(activeId) {
            ui.speakingMsgId = activeId;
            render();
          },
          fetchCloudTts: cleaned => post('media/tts', { text: cleaned })
        });
        return;
      }

      case 'media-stop-tts':
        stopSpeaking(activeId => {
          ui.speakingMsgId = activeId;
          render();
        });
        return;

      case 'media-settings-save': {
        const media = {
          ttsMode: $('#media-tts-mode')?.value || 'browser',
          ttsVoiceName: $('#media-tts-voice')?.value || '',
          ttsRate: Number($('#media-tts-rate')?.value) || 1,
          ttsBaseUrl: ($('#media-tts-url')?.value || '').trim(),
          ttsApiKey: ($('#media-tts-key')?.value || '').trim(),
          ttsModel: ($('#media-tts-model')?.value || '').trim(),
          ttsCloudVoice: ($('#media-tts-cloud-voice')?.value || '').trim(),
          minimaxApiKeyCn: ($('#media-mm-cn-key')?.value || '').trim(),
          minimaxApiKeyGlobal: ($('#media-mm-global-key')?.value || '').trim(),
          imageProvider: $('#media-img-provider')?.value || 'minimax-cn',
          imageModel: ($('#media-img-model')?.value || '').trim(),
          imageAspectRatio: $('#media-img-ratio')?.value || '16:9',
          videoProvider: $('#media-vid-provider')?.value || 'minimax-cn',
          videoModel: ($('#media-vid-model')?.value || '').trim(),
          videoDuration: Number($('#media-vid-duration')?.value) || 6,
          videoResolution: $('#media-vid-resolution')?.value || '768P'
        };
        if ($('#media-img-url')) media.imageBaseUrl = $('#media-img-url').value.trim();
        if ($('#media-img-key')) media.imageApiKey = $('#media-img-key').value.trim();
        if ($('#media-img-size')) media.imageSize = $('#media-img-size').value;
        ui.state = await post('settings/update', { media });
        showToast(tr("🔊 语音、🎨 生图与 🎬 海螺视频配置已保存"));
        render();
        return;
      }

      case 'open-image-prompt': {
        if (!ui.chat) return;
        const msg = ui.chat.messages.find(m => m.id === id);
        if (!msg) return;
        const swipe = getActiveSwipe(msg);
        const card = getCard(msg.speakerCardId || ui.chat.cardId);
        const excerpt = cleanTextForSpeech(swipe.text).slice(0, 220);
        const defaultPrompt = `visual novel CG illustration of ${card?.name || 'character'}: ${excerpt}`;
        ui.modal = 'image-prompt';
        ui.modalData = { messageId: id, prompt: defaultPrompt };
        renderModal();
        return;
      }

      case 'media-image-confirm': {
        if (!ui.chat) return;
        const promptText = ($('#img-gen-prompt')?.value || '').trim();
        if (!promptText) {
          showToast(tr("请填写生图描述词"));
          return;
        }
        const provider = $('#img-modal-provider')?.value;
        const model = ($('#img-modal-model')?.value || '').trim();
        const aspectRatio = $('#img-modal-ratio')?.value;
        ui.modal = null;
        ui.modalData = null;
        ui.imageBusyMsgId = id;
        showToast(tr("🎨 正在调用生图模型绘制插画…"));
        render();
        try {
          const res = await post('media/image-generate', {
            chatId: ui.chat.id,
            messageId: id,
            prompt: promptText,
            provider,
            model,
            aspectRatio
          });
          ui.state = res;
          if (res.chat) ui.chat = res.chat;
          showToast(tr("🎨 剧情插画已生成并保存！"));
        } finally {
          ui.imageBusyMsgId = '';
          render();
        }
        return;
      }

      case 'media-image-delete': {
        if (!ui.chat || !confirm(tr("确认移除这张剧情插画？"))) return;
        const res = await post('media/image-delete', {
          chatId: ui.chat.id,
          messageId: id,
          imageId: val
        });
        ui.state = res;
        if (res.chat) ui.chat = res.chat;
        showToast(tr("已删除配图"));
        render();
        return;
      }

      case 'open-video-prompt': {
        if (!ui.chat) return;
        const msg = ui.chat.messages.find(m => m.id === id);
        if (!msg) return;
        const swipe = getActiveSwipe(msg);
        const card = getCard(msg.speakerCardId || ui.chat.cardId);
        const excerpt = cleanTextForSpeech(swipe.text).slice(0, 220);
        const defaultPrompt = `${card?.name || 'character'} in scene: ${excerpt}`;
        ui.modal = 'video-prompt';
        ui.modalData = {
          messageId: id,
          prompt: defaultPrompt,
          existingImages: Array.isArray(swipe.images) ? swipe.images : [],
          selectedFirstFrame: val || ''
        };
        renderModal();
        return;
      }

      case 'media-video-confirm': {
        if (!ui.chat) return;
        const promptText = ($('#vid-gen-prompt')?.value || '').trim();
        if (!promptText) {
          showToast(tr("请填写视频分镜与动作描述"));
          return;
        }
        const provider = $('#vid-modal-provider')?.value;
        const model = ($('#vid-modal-model')?.value || '').trim();
        const duration = Number($('#vid-modal-duration')?.value) || 6;
        const resolution = $('#vid-modal-resolution')?.value || '768P';
        const firstFrameImageFilename = ($('#vid-modal-first-frame')?.value || '').trim();

        ui.modal = null;
        ui.modalData = null;
        const res = await post('media/video-start', {
          chatId: ui.chat.id,
          messageId: id,
          prompt: promptText,
          provider,
          model,
          duration,
          resolution,
          firstFrameImageFilename
        });
        if (res.job) {
          ui.videoJobs.set(id, res.job);
          ensureVideoPolling();
          showToast(tr("🎬 海螺视频任务已提交，生成期间你可以继续自由聊天，完成后会自动保存到当前楼层！"));
        }
        render();
        return;
      }

      case 'media-video-delete': {
        if (!ui.chat || !confirm(tr("确认移除这段生成的剧情视频？"))) return;
        const res = await post('media/video-delete', {
          chatId: ui.chat.id,
          messageId: id,
          videoId: val
        });
        ui.state = res;
        if (res.chat) ui.chat = res.chat;
        showToast(tr("已删除视频"));
        render();
        return;
      }

      // ---------- DIY Visual Widgets & Dice Roller ----------
      case 'dice-roll': {
        const raw = val || $('#dice-notation-input')?.value || '1d20';
        ui.diceResult = rollDiceNotation(raw);
        render();
        return;
      }

      case 'dice-fill-input': {
        if (!ui.chat || !ui.diceResult) return;
        const input = $('#composer-input');
        const cur = (input?.value ?? ui.drafts.get(ui.chat.id) ?? '').trim();
        const next = cur ? `${cur}\n${ui.diceResult.summary}` : ui.diceResult.summary;
        ui.drafts.set(ui.chat.id, next);
        if (input) {
          input.value = next;
          input.focus();
        }
        showToast(tr("🎲 已将掷骰结果填入输入框"));
        return;
      }

      case 'open-widget-editor': {
        const existing = id ? (ui.state.widgets || []).find(w => w.id === id) : null;
        ui.modal = 'widget-editor';
        ui.modalData = { widget: existing ? structuredClone(existing) : null };
        renderModal();
        return;
      }

      case 'widget-save': {
        const widget = {
          id: id || undefined,
          name: ($('#wdg-name')?.value || '').trim(),
          icon: ($('#wdg-icon')?.value || '🧩').trim(),
          enabled: Boolean($('#wdg-enabled')?.checked),
          html: $('#wdg-html')?.value || ''
        };
        const res = await post('widget/save', { widget });
        ui.state = res;
        ui.modal = null;
        ui.modalData = null;
        showToast(tr("🧩 小挂件「{0}」已保存", res.widget.name));
        render();
        return;
      }

      case 'widget-delete': {
        if (!confirm(tr("确认删除这个 DIY 小挂件？"))) return;
        ui.state = await post('widget/delete', { id });
        ui.modal = null;
        ui.modalData = null;
        showToast(tr("挂件已删除"));
        render();
        return;
      }
    }
  } catch (err) {
    showToast(err.message || tr("操作失败"));
  }
}

async function handleFieldChange(el) {
  const kind = el.dataset.change;
  try {
    if (kind === 'select-preset') {
      ui.state = await post('settings/update', { activePresetId: el.value });
      render();
    } else if (kind === 'select-persona') {
      ui.state = await post('settings/update', { activePersonaId: el.value });
      if (ui.chat) {
        const res = await post('chat/set-persona', { id: ui.chat.id, personaId: el.value });
        ui.state = res;
        ui.chat = res.chat;
      }
      render();
    } else if (kind === 'set-bridge-model') {
      ui.state = await post('settings/update', { bridgeModel: el.value });
      ui.status = await post('status');
      const lbl = el.value === 'follow-session' ? tr("跟随主窗口会话模型") : getHostModelLabel(el.value);
      showToast(tr("已切换模型：{0}", lbl));
      render();
    } else if (kind === 'select-api-profile') {
      ui.state = await post('settings/update', { activeApiProfileId: el.value });
      ui.status = await post('status');
      render();
    } else if (kind === 'set-bridge-timeout') {
      ui.state = await post('settings/update', { bridgeTimeoutSec: Number(el.value) });
      render();
    } else if (kind === 'set-font-size') {
      ui.state = await post('settings/update', { fontSize: Number(el.value) });
      render();
    } else if (kind === 'set-show-thinking') {
      ui.state = await post('settings/update', { showThinking: Boolean(el.checked) });
      render();
    } else if (kind === 'set-global-sandbox') {
      ui.state = await post('settings/update', { enableSandboxHtml: Boolean(el.checked) });
      showToast(el.checked ? tr("已全局允许沙箱状态栏渲染") : tr("已全局关闭沙箱状态栏渲染"));
      render();
    } else if (kind === 'toggle-regex') {
      const scope = el.dataset.scope || 'global';
      const ruleId = el.dataset.id;
      const endpoint = scope === 'card' ? 'card/regex-save' : 'regex/save';
      const res = await post(endpoint, {
        cardId: ui.chat?.cardId,
        chatId: ui.chat?.id,
        rule: { id: ruleId, disabled: !el.checked }
      });
      ui.state = res;
      if (res.chat) ui.chat = res.chat;
      showToast(el.checked ? tr("已启用正则规则") : tr("已停用正则规则"));
      render();
    } else if (kind === 'world-budget' && ui.chat) {
      const prefs = structuredClone(ui.chat.world || { budget: 8000, modes: {}, extraBookIds: [], disabledBookIds: [] });
      prefs.budget = Number(el.value);
      const res = await post('chat/world-save', { id: ui.chat.id, prefs });
      ui.state = res;
      ui.chat = res.chat;
      render();
      scheduleWorldPreview();
    } else if (kind === 'world-entry-mode' && ui.chat) {
      const prefs = structuredClone(ui.chat.world || { budget: 8000, modes: {}, extraBookIds: [], disabledBookIds: [] });
      prefs.modes ||= {};
      if (el.value === 'auto') delete prefs.modes[el.dataset.uid];
      else prefs.modes[el.dataset.uid] = el.value;
      const res = await post('chat/world-save', { id: ui.chat.id, prefs });
      ui.state = res;
      ui.chat = res.chat;
      render();
      scheduleWorldPreview();
    } else if (kind === 'toggle-widget') {
      ui.state = await post('widget/save', {
        widget: { id: el.dataset.id, enabled: Boolean(el.checked) }
      });
      render();
    }
  } catch (err) {
    showToast(err.message || tr("设置更新失败"));
  }
}

function handleFieldInput(el) {
  const kind = el.dataset.input;
  if (kind === 'preset-max-tokens') {
    const val = Number(el.value);
    const lbl = $('#preset-max-tokens-label');
    if (lbl) lbl.textContent = `${val} tokens`;
    const tip = $('#preset-max-tokens-tip');
    if (tip) {
      tip.textContent = val <= 1024
        ? tr("⚠️ 1024 以下容易在长卡思考时耗尽上限导致空回复")
        : tr("✓ 4096+ 可保障长角色卡思考与正文完整输出");
      tip.style.color = val <= 1024 ? 'var(--warn)' : 'var(--ok)';
    }
  } else if (kind === 'preset-temp') {
    const lbl = $('#preset-temp-label');
    if (lbl) lbl.textContent = el.value;
  } else if (kind === 'media-tts-rate') {
    const lbl = $('#media-tts-rate-label');
    if (lbl) lbl.textContent = `${Number(el.value).toFixed(1)}x`;
  } else if (kind === 'story-search') {
    ui.storySearch = el.value;
    const wrap = $('#story-list-items');
    if (wrap) wrap.innerHTML = renderStoryListHtml();
  } else if (kind === 'card-search') {
    ui.cardSearch = el.value;
    const wrap = $('#cards-grid-wrap');
    if (wrap) wrap.innerHTML = renderCardsGridHtml();
  } else if (kind === 'floor-search' && ui.chat) {
    ui.floorSearch = el.value;
    ui.floorHitIdx = 0;
    const hits = new Set(getFloorSearchHits(ui.chat));
    document.querySelectorAll('.msg-row[data-msg-id]').forEach(row => {
      row.classList.toggle('search-hit', hits.has(row.dataset.msgId));
    });
    const statusEl = $('#floor-search-status');
    if (statusEl) {
      statusEl.textContent = ui.floorSearch.trim() ? tr("命中 {0} 楼", hits.size) : tr("输入关键词查找");
    }
  } else if (kind === 'save-slot-filter') {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    ui.saveSlotFilter = el.value;
    if (ui.modal === 'save-slots') {
      ui.modalData = { ...(ui.modalData || {}), query: ui.saveSlotFilter };
      renderModal();
      const fresh = $('#save-slot-filter');
      if (fresh) {
        fresh.focus();
        if (typeof start === 'number') fresh.setSelectionRange(start, end);
      }
    }
  }
}

// ==================== Global Listeners & Bootstrap ====================

// 拖选输入框文字后在遮罩松开，也会产生以遮罩为目标的 click。
let pressedBackdrop = false;
document.addEventListener('pointerdown', e => {
  pressedBackdrop = e.target === $('#modal-root');
}, true);
document.addEventListener('pointercancel', () => { pressedBackdrop = false; }, true);

document.addEventListener('click', e => {
  const startedOutside = pressedBackdrop;
  pressedBackdrop = false;
  if (e.target === $('#modal-root')) {
    if (ui.modal === 'export-dir' || !startedOutside) return;
    ui.modal = null;
    ui.modalData = null;
    renderModal();
    return;
  }
  const btn = e.target.closest('[data-action]');
  if (btn && ui.state) {
    handleActionClick(btn);
  }
});

document.addEventListener('change', e => {
  const el = e.target.closest('[data-change]');
  if (el && ui.state) handleFieldChange(el);
});

document.addEventListener('input', e => {
  if (e.target.id === 'export-dir-input') {
    $('#export-dir-preview').textContent = tr("保存至：") + (e.target.value.trim() || tr("（未选择）"));
    return;
  }
  if (e.isComposing) return;
  const el = e.target.closest('[data-input]');
  if (el && ui.state) handleFieldInput(el);
});

document.addEventListener('compositionend', e => {
  const el = e.target.closest('[data-input]');
  if (el && ui.state) handleFieldInput(el);
});

$('#card-file-input').addEventListener('change', e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  handleFileUpload(file);
});

$('#avatar-file-input').addEventListener('change', e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file || ui.modal !== 'card-editor') return;
  if (!/\.png$/i.test(file.name) && file.type !== 'image/png') {
    return showToast(tr("角色立绘封面请使用 PNG 格式图片"));
  }
  const reader = new FileReader();
  reader.onload = () => {
    snapshotCardEditorForm();
    const dataUrl = String(reader.result || '');
    ui.modalData.pendingAvatarDataUrl = dataUrl;
    ui.modalData.pendingAvatarBase64 = dataUrl.split(',')[1] || '';
    renderModal();
  };
  reader.readAsDataURL(file);
});

function collectRegexFormDraft(baseRule) {
  const mode = $('#rx-mode')?.value || 'display';
  const role = $('#rx-role')?.value || 'assistant';
  const minRaw = $('#rx-min-depth')?.value ?? '';
  const maxRaw = $('#rx-max-depth')?.value ?? '';
  return {
    ...(baseRule || {}),
    scriptName: ($('#rx-name')?.value || '').trim() || tr("未命名规则"),
    disabled: !$('#rx-enabled')?.checked,
    markdownOnly: mode === 'display',
    promptOnly: mode === 'prompt',
    placement: role === 'all' ? [0] : (role === 'user' ? [1] : [2]),
    minDepth: minRaw === '' ? null : Number(minRaw),
    maxDepth: maxRaw === '' ? null : Number(maxRaw),
    findRegex: $('#rx-find')?.value || '',
    replaceString: $('#rx-replace')?.value || ''
  };
}

$('#regex-file-input').addEventListener('change', e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) {
    return showToast(tr("正则规则文件不能超过 4 MB"));
  }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      const scope = ui.regexImportScope || 'global';
      const endpoint = scope === 'card' ? 'card/regex-import' : 'regex/import';
      const res = await post(endpoint, {
        cardId: ui.regexImportCardId || ui.chat?.cardId,
        chatId: ui.chat?.id,
        rules: parsed
      });
      ui.state = res;
      if (res.chat) ui.chat = res.chat;
      showToast(tr("成功导入 {0} 条正则规则", res.importedCount || 0));
      render();
    } catch (err) {
      showToast(err.message || tr("无法识别该正则 JSON 文件"));
    }
  };
  reader.readAsText(file, 'utf8');
});

$('#preset-file-input').addEventListener('change', e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) {
    return showToast(tr("预设 JSON 文件不能超过 4 MB"));
  }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      const res = await post('preset/import', {
        data: parsed,
        filename: file.name,
        activate: true
      });
      ui.state = res;
      showToast(tr("🎛️ 已成功导入并启用预设「{0}」", res.preset?.name || file.name));
      render();
    } catch (err) {
      showToast(err.message || tr("无法识别该预设 JSON 文件"));
    }
  };
  reader.readAsText(file, 'utf8');
});

$('#chat-backup-input').addEventListener('change', e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) {
    return showToast(tr("故事备份 JSON 文件不能超过 16 MB"));
  }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      const res = await post('chat/import', { data: parsed });
      ui.state = res;
      ui.chat = res.chat;
      ui.worldPreview = null;
      ui.view = 'chat';
      ui.modal = null;
      showToast(tr("📥 已恢复故事备份「{0}」", res.chat?.title || tr("故事")));
      render({ scrollBottom: true });
      scheduleWorldPreview();
    } catch (err) {
      showToast(err.message || tr("无法恢复该故事备份 JSON 文件"));
    }
  };
  reader.readAsText(file, 'utf8');
});

window.addEventListener('dragover', e => {
  e.preventDefault();
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', e => {
  if (!e.relatedTarget) document.body.classList.remove('dragging');
});
window.addEventListener('drop', e => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  if (!ui.modal) handleFileUpload(e.dataTransfer?.files?.[0]);
});

async function boot() {
  applyLanguage(document.documentElement.lang);
  try {
    await initApi();
    const [state, status] = await Promise.all([post('state'), post('status')]);
    ui.state = state;
    ui.status = status;
    render();
    setInterval(pollStatus, 3000);
  } catch (err) {
    $('#app').innerHTML = `
      <div class="boot-screen">
        <div class="boot-mark">⚠️</div>
        <h2>${tr("暂时无法连接 MiniMaxTavern 本机服务")}</h2>
        <p>${escapeHtml(err.message || tr("请关闭轻应用后重新打开，或按 Ctrl + R 刷新"))}</p>
      </div>
    `;
  }
}

boot();
