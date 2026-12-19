import { tr, getLocale, loreReason } from '../i18n.js';
/**
 * panels/workbench.js
 * 共享工作台面板（样式 A 右栏、样式 B 弹窗、样式 C 顶部抽屉共用同一套组件，零重复）。
 * 所有交互均通过 data-action / data-change / data-input 委派，严格满足 CSP script-src 'self'。
 */
import { escapeHtml } from '../renderer/markdown.js';
import { listBrowserVoices } from '../renderer/tts.js';

const budgetOptions = () => [
  [0, tr("关闭世界书")],
  [4000, tr("4,000 字")],
  [8000, tr("8,000 字（推荐）")],
  [16000, tr("16,000 字（长卡）")],
  [32000, tr("32,000 字（超长卡）")]
];

const layoutOptions = () => [
  ['modern-3pane', tr("样式 A · 现代沉浸三栏（默认）"), tr("左栏故事 + 中间沉浸流 + 右侧可折叠工作台")],
  ['starlight-2pane', tr("样式 B · 星灯极简双栏"), tr("暖金暗夜低干扰阅读，设置与世界书走弹窗")],
  ['classic-st', tr("样式 C · 经典酒馆"), tr("全屏氛围背景 + 居中毛玻璃 + 顶部图标抽屉")]
];

const backdropOptions = () => [
  ['snow-inn', tr("雪夜旅店")],
  ['xianxia', tr("青冥仙境")],
  ['amber-hearth', tr("暖夜炉火")],
  ['minimal-dark', tr("极简暗夜")]
];

export function renderAvatarHtml(card, size = '') {
  if (!card) return `<span class="avatar ${size}">?</span>`;
  if (card.hasAvatar) {
    return `<img class="avatar ${size}" src="/api/avatar/${escapeHtml(card.id)}?v=${card.updatedAt || 0}" alt="" />`;
  }
  const initial = [...(card.name || '?')][0] || '?';
  return `<span class="avatar ${size}">${escapeHtml(initial)}</span>`;
}

export function formatModelLabel(modelId, hostModels) {
  if (!modelId) return '';
  const list = hostModels?.models || [];
  const found = list.find(m => m.id === modelId);
  if (found?.label) return found.label;
  return modelId.includes('/') ? modelId.split('/').slice(1).join('/') : modelId;
}

/**
 * 1) 世界书面板（当前对话实时命中预览 + 单局模式开关 + 独立世界书库入口）
 */
export function renderWorldPanel({ state, chat, worldPreview }) {
  const worldbooks = state.worldbooks || [];
  const rows = worldPreview?.rows || [];
  const usedCount = worldPreview?.used?.length || 0;
  const totalChars = worldPreview?.totalChars || 0;
  const configuredBudget = chat?.world?.budget ?? worldPreview?.configured ?? 8000;
  const disabledSet = new Set(chat?.world?.disabledBookIds || []);
  const extraSet = new Set(chat?.world?.extraBookIds || []);
  const card = chat ? state.cards.find(c => c.id === chat.cardId) : null;
  const linkedSet = new Set(card?.linkedWorldbookIds || []);

  const standaloneList = worldbooks.length
    ? worldbooks.map(wb => {
        const active = chat
          ? (!disabledSet.has(wb.id) && (wb.global || linkedSet.has(wb.id) || extraSet.has(wb.id)))
          : wb.global;
        return `
          <div class="world-row">
            <div class="world-row-top">
              <strong>${escapeHtml(wb.name)} ${wb.global ? `<span class="tag">${tr("全局")}</span>` : ''}</strong>
              <div style="display:flex;gap:4px;align-items:center;">
                ${chat ? `<button class="btn-xs ${active ? 'btn-soft' : 'btn-outline'}" data-action="toggle-chat-book" data-id="${escapeHtml(wb.id)}">${active ? tr("本局已启") : tr("未启用")}</button>` : ''}
                <button class="btn-xs btn-outline" data-action="open-worldbook-editor" data-id="${escapeHtml(wb.id)}">${tr("编辑 ({0})", wb.entries?.length || 0)}</button>
              </div>
            </div>
            ${wb.description ? `<small>${escapeHtml(wb.description)}</small>` : ''}
          </div>
        `;
      }).join('')
    : `<small>${tr("还没有独立世界书，可点击上方「新建独立世界书」创建跨角色通用设定。")}</small>`;

  const entryRows = chat
    ? (rows.length
        ? rows.map(r => {
            const modeOptions = [
              ['auto', r.constant ? tr("常驻") : tr("自动")],
              ['pin', tr("固定注入")],
              ['off', tr("本局关闭")]
            ].map(([val, text]) => `<option value="${val}" ${r.mode === val ? 'selected' : ''}>${text}</option>`).join('');
            return `
              <div class="world-row">
                <div class="world-row-top">
                  <strong title="${escapeHtml(r.sourceName)}">${escapeHtml(r.label)}</strong>
                  <select data-change="world-entry-mode" data-uid="${escapeHtml(r.uid)}" aria-label="${tr("词条模式")}">
                    ${modeOptions}
                  </select>
                </div>
                <div class="world-reason ${r.chars ? 'hit' : ''}">
                  ${escapeHtml(r.sourceName)} · ${escapeHtml(loreReason(r.reason))}${r.chars ? tr(" · {0} 字", r.chars) : ''}${r.partial ? tr(" · 节选") : ''}
                </div>
                <details>
                  <summary style="cursor:pointer;font-size:12px;color:var(--text-muted);">
                    ${tr("关键词：{0}", escapeHtml((r.keys || []).join(tr("、")) || tr("无（常驻）")))}
                  </summary>
                  <div class="world-body-preview" style="margin-top:6px;">${escapeHtml(r.sent || r.body || '')}</div>
                </details>
              </div>
            `;
          }).join('')
        : `<div class="panel-card"><small>${tr("当前角色与已启用的世界书暂无词条。你可以在「角色工坊」里添加内置世界书，或在下方新建独立世界书。")}</small></div>`)
    : `<div class="panel-card"><small>${tr("进入任意故事后，可在此实时预览每条世界书的关键词命中与字数占用。")}</small></div>`;

  return `
    <div class="panel-section">
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("世界书与知识库")}</strong>
          <button class="btn-xs btn-soft" data-action="open-worldbook-editor">${tr("+ 新建独立书")}</button>
        </div>
        ${chat ? `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span style="font-size:12px;color:var(--ok);">${tr("预计注入 {0} 条 · {1} 字", usedCount, totalChars)}</span>
            <select style="width:auto;padding:4px 8px;font-size:12px;" data-change="world-budget">
              ${budgetOptions().map(([v, label]) => `<option value="${v}" ${configuredBudget === v ? 'selected' : ''}>${label}</option>`).join('')}
            </select>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-outline" data-action="refresh-world-preview">${tr("刷新命中预览")}</button>
            <button class="btn-xs btn-outline" data-action="open-card-editor" data-id="${escapeHtml(chat.cardId)}" data-tab="book">${tr("编辑本卡内置词条")}</button>
          </div>
        ` : ''}
      </div>

      ${chat ? `<div class="panel-section">${entryRows}</div>` : ''}

      <div class="panel-section">
        <small style="padding-left:2px;">${tr("独立世界书（可全局或按角色绑定）")}</small>
        ${standaloneList}
      </div>
    </div>
  `;
}

/**
 * 2) 提示词预设与生成参数面板
 */
export function renderPresetPanel({ state }) {
  const presets = state.presets || [];
  const activeId = state.settings?.activePresetId;
  const preset = presets.find(p => p.id === activeId) || presets[0];
  if (!preset) return '';

  const lowTokensWarn = (preset.maxTokens || 4096) <= 1024;

  return `
    <div class="panel-section">
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <strong>${tr("提示词预设")}</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-outline" data-action="import-preset">${tr("导入 JSON")}</button>
            <button class="btn-xs btn-soft" data-action="preset-create">${tr("+ 另存新预设")}</button>
          </div>
        </div>
        <select data-change="select-preset" aria-label="${tr("选择提示词预设")}">
          ${presets.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === preset.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
        </select>
        ${preset.description ? `<small>${escapeHtml(preset.description)}</small>` : ''}
      </div>

      <div class="panel-card">
        <div class="field">
          <label>${tr("预设名称")}</label>
          <input type="text" id="preset-name" value="${escapeHtml(preset.name)}" maxlength="80" />
        </div>

        <div class="field">
          <label>
            <span>${tr("最大输出上限 (maxTokens)")}</span>
            <strong id="preset-max-tokens-label" style="color:var(--accent);">${preset.maxTokens || 4096} tokens</strong>
          </label>
          <input type="range" class="range-input" id="preset-max-tokens" min="512" max="16384" step="512"
            value="${preset.maxTokens || 4096}" data-input="preset-max-tokens" />
          <small id="preset-max-tokens-tip" style="color:${lowTokensWarn ? 'var(--warn)' : 'var(--ok)'};">
            ${lowTokensWarn ? tr("⚠️ 1024 以下容易在长卡思考时耗尽上限导致空回复") : tr("✓ 4096+ 可保障长角色卡思考与正文完整输出")}
          </small>
        </div>

        <div class="field-row">
          <div class="field">
            <label>
              <span>${tr("温度")}</span>
              <span id="preset-temp-label">${preset.temperature ?? 0.85}</span>
            </label>
            <input type="range" class="range-input" id="preset-temp" min="0" max="1.6" step="0.05"
              value="${preset.temperature ?? 0.85}" data-input="preset-temp" />
          </div>
          <div class="field">
            <label>${tr("上下文字符预算")}</label>
            <input type="number" id="preset-context" min="8000" max="120000" step="4000" value="${preset.maxContextChars || 48000}" />
          </div>
        </div>

        <div class="field">
          <label>${tr("System Prompt（全局系统提示词，支持 {{char}} / {{user}}）")}</label>
          <textarea id="preset-system" rows="5">${escapeHtml(preset.systemPrompt || '')}</textarea>
        </div>

        <div class="field">
          <label>${tr("后置写作提示 / 作者注释（Post-History）")}</label>
          <textarea id="preset-post" rows="3">${escapeHtml(preset.postHistoryInstructions || '')}</textarea>
        </div>

        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:4px;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${presets.length > 1 ? `<button class="btn-xs btn-danger" data-action="preset-delete" data-id="${escapeHtml(preset.id)}">${tr("删除预设")}</button>` : ''}
            <a class="btn-xs btn-outline" style="text-decoration:none;" href="/api/preset/export/${escapeHtml(preset.id)}" download>${tr("导出 JSON")}</a>
          </div>
          <button class="btn-primary btn-xs" data-action="preset-save" data-id="${escapeHtml(preset.id)}">${tr("保存当前预设")}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 2.5) 长篇记忆、作者注释、/存档读档、发前提示词预览与故事导出面板
 */
export function renderMemoryPanel({ state, chat }) {
  const saves = state.saves || [];
  if (!chat) {
    return `
      <div class="panel-section">
        <div class="panel-card">
          <strong>${tr("记忆、存档与故事导出")}</strong>
          <small>${tr("打开任意单聊或群聊故事后，即可在这里查看剧情摘要、调整作者注释（Depth Prompt）、预览发前完整提示词，或使用")} <code>${tr("/存档")}</code> ${tr("轻装开新章。")}</small>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-soft" data-action="open-save-slots">${tr("📚 存档仓库 ({0})", saves.length)}</button>
            <button class="btn-xs btn-outline" data-action="import-chat-backup">${tr("📥 从 JSON 恢复故事")}</button>
          </div>
        </div>
      </div>
    `;
  }

  const mem = chat.memorySummary || { text: '', updatedAt: 0, coveredFloors: 0, remindEvery: 16, enabled: true };
  const note = chat.authorNote || { text: '', depth: 4, enabled: true };
  const remindEvery = Number.isInteger(mem.remindEvery) ? mem.remindEvery : 16;
  const scopedSaves = (chat.chatSaves || []).slice(0, 4);

  return `
    <div class="panel-section">
      <!-- 1. Save Checkpoints & Prompt Inspector -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
          <strong>${tr("进度存档（/存档 · /读取存档）")}</strong>
          <span class="badge">${tr("{0} 个存档", (chat.chatSaves || []).length)}</span>
        </div>
        <small>${tr("觉得当前楼层太长或卡顿时，点「保存档案」或直接在输入框发送")} <code>${tr("/存档")}</code>${tr("，再通过")} <code>${tr("/读取存档")}</code> ${tr("轻装开启继承摘要与当前变量的新对话。")}</small>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn-xs btn-primary" data-action="run-save-slot">${tr("💾 保存档案 (/存档)")}</button>
          <button class="btn-xs btn-soft" data-action="open-save-slots">${tr("📚 读取存档 ({0})", saves.length)}</button>
          <button class="btn-xs btn-outline" data-action="open-prompt-preview">${tr("🔍 发前提示词透视")}</button>
        </div>
        ${scopedSaves.length ? `
          <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
            ${scopedSaves.map(s => `
              <div class="lore-item">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <strong style="font-size:12.5px;">${escapeHtml(s.title)}</strong>
                  <div style="display:flex;gap:4px;">
                    <button class="btn-xs btn-soft" data-action="save-load-slot" data-id="${escapeHtml(s.id)}">${tr("读档重开")}</button>
                    <button class="btn-xs btn-danger" data-action="save-delete" data-id="${escapeHtml(s.id)}" title="${tr("删除此存档")}">✕</button>
                  </div>
                </div>
                <small>${tr("原第 {0} 楼 · {1}{2}", s.floorCount || 0, escapeHtml((s.summary || '').replace(/\s+/g, ' ').slice(0, 72)), (s.summary || '').length > 72 ? '…' : '')}</small>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>

      <!-- 2. Long-Story Memory Summary -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
          <strong>${tr("长篇摘要记忆")}</strong>
          <button class="btn-xs btn-soft" data-action="run-summarize" title="${tr("调用当前模型自动梳理近期前情")}">${tr("✨ AI 一键总结前情")}</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;">
          <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
            <input type="checkbox" id="chat-memory-enabled" ${mem.enabled !== false ? 'checked' : ''} style="width:auto;" />
            ${tr("注入到每次对话提示词")}
          </label>
          <label style="display:inline-flex;align-items:center;gap:5px;color:var(--text-muted);">
            <span>${tr("超轮温柔提醒")}</span>
            <select id="chat-memory-remind-every" style="width:auto;padding:3px 6px;font-size:12px;">
              <option value="0" ${remindEvery === 0 ? 'selected' : ''}>${tr("关闭提醒")}</option>
              <option value="12" ${remindEvery === 12 ? 'selected' : ''}>${tr("每 12 楼")}</option>
              <option value="16" ${remindEvery === 16 ? 'selected' : ''}>${tr("每 16 楼（默认）")}</option>
              <option value="24" ${remindEvery === 24 ? 'selected' : ''}>${tr("每 24 楼")}</option>
              <option value="36" ${remindEvery === 36 ? 'selected' : ''}>${tr("每 36 楼")}</option>
            </select>
          </label>
        </div>
        <textarea id="chat-memory-text" rows="5" placeholder="${tr("点击上方自动总结，或手写关键事件、羁绊关系与待解伏笔…")}">${escapeHtml(mem.text || '')}</textarea>
        <small>${tr("上次覆盖至第 {0} 楼{1}", mem.coveredFloors || 0, mem.updatedAt ? ` · ${new Date(mem.updatedAt).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })}` : '')}</small>
        <div style="display:flex;justify-content:flex-end;">
          <button class="btn-xs btn-primary" data-action="memory-save">${tr("保存记忆设置")}</button>
        </div>
      </div>

      <!-- 3. Author's Note (Depth Prompt) -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
          <strong>${tr("作者注释（Depth Prompt）")}</strong>
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;">
            <input type="checkbox" id="chat-author-enabled" ${note.enabled !== false ? 'checked' : ''} style="width:auto;" />
            ${tr("启用")}
          </label>
        </div>
        <div class="field-row">
          <div class="field">
            <label>${tr("插入深度（0 = 贴近最后一条回复，默认 4）")}</label>
            <input type="number" id="chat-author-depth" min="0" max="20" step="1" value="${Number.isFinite(Number(note.depth)) ? Number(note.depth) : 4}" />
          </div>
        </div>
        <textarea id="chat-author-note" rows="3" placeholder="${tr("例如：[当前文风：细腻克制；场景：细雨屋檐下；禁止替 {{user}} 做决定]")}">${escapeHtml(note.text || '')}</textarea>
        <div style="display:flex;justify-content:flex-end;">
          <button class="btn-xs btn-primary" data-action="memory-save">${tr("保存作者注释")}</button>
        </div>
      </div>

      <!-- 4. Story Export & Backup Restore -->
      <div class="panel-card">
        <strong>${tr("故事导出与备份恢复")}</strong>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <a class="btn-xs btn-outline" style="text-decoration:none;" href="/api/chat/export/${escapeHtml(chat.id)}?format=txt" download>${tr("导出 TXT")}</a>
          <a class="btn-xs btn-outline" style="text-decoration:none;" href="/api/chat/export/${escapeHtml(chat.id)}?format=md" download>${tr("导出 Markdown")}</a>
          <a class="btn-xs btn-outline" style="text-decoration:none;" href="/api/chat/export/${escapeHtml(chat.id)}?format=json" download>${tr("备份 JSON")}</a>
          <button class="btn-xs btn-soft" data-action="import-chat-backup">${tr("📥 从 JSON 恢复")}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 3) 角色卡速览 & 玩家人设（Persona）面板
 */
export function renderCardPersonaPanel({ state, chat }) {
  const card = chat ? state.cards.find(c => c.id === chat.cardId) : null;
  const group = chat?.group || null;
  const groupMembers = chat?.groupMembers || [];
  const personas = state.personas || [];
  const activePersonaId = chat?.personaId || state.settings?.activePersonaId;
  const persona = personas.find(p => p.id === activePersonaId) || personas[0];

  return `
    <div class="panel-section">
      ${group ? `
        <div class="panel-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
            <strong>${tr("👥 群聊房间：{0}", escapeHtml(group.name))}</strong>
            <span class="badge">${tr("{0} 位成员 · {1}", groupMembers.length, group.turnMode === 'random' ? tr("随机接话") : tr("顺序轮流"))}</span>
          </div>
          ${group.description ? `<small>${escapeHtml(group.description)}</small>` : ''}
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${groupMembers.map(m => `<span class="badge">${escapeHtml(m.name)}</span>`).join('')}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-soft" data-action="open-group-editor" data-id="${escapeHtml(group.id)}">${tr("编辑房间与成员")}</button>
            <button class="btn-xs btn-outline" data-action="group-new-chat" data-id="${escapeHtml(group.id)}">${tr("开启同群新对话")}</button>
          </div>
        </div>
      ` : ''}

      ${card ? `
        <div class="panel-card">
          <div style="display:flex;align-items:center;gap:10px;">
            ${renderAvatarHtml(card)}
            <div style="min-width:0;flex:1;">
              <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(card.name)}</strong>
              <small>${tr("{0} 个开场 · {1} 条内置世界书", card.openingsCount || 1, card.embeddedEntryCount || 0)}</small>
            </div>
          </div>
          <small style="line-height:1.6;">${escapeHtml(card.summary || tr("暂无简介"))}</small>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-soft" data-action="open-card-editor" data-id="${escapeHtml(card.id)}">${tr("打开角色工坊编辑")}</button>
            <button class="btn-xs btn-soft" data-action="card-export-save" data-id="${escapeHtml(card.id)}" title="${tr("将已保存的角色卡另存为 PNG、JSON 或 ZIP")}">${tr("另存为…")}</button>
          </div>
        </div>
      ` : `
        <div class="panel-card">
          <strong>${tr("角色卡工坊")}</strong>
          <small>${tr("你可以直接从零手写一张角色卡，或导入任意标准 V2/V3 PNG / JSON 角色卡。")}</small>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn-xs btn-primary" data-action="open-card-editor">${tr("+ 手写新建角色卡")}</button>
            <button class="btn-xs btn-outline" data-action="import-card">${tr("导入 PNG / JSON")}</button>
          </div>
        </div>
      `}

      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("玩家人设（Persona）")}</strong>
          <button class="btn-xs btn-soft" data-action="persona-create">${tr("+ 新建人设")}</button>
        </div>
        <select data-change="select-persona" aria-label="${tr("切换玩家人设")}">
          ${personas.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === persona?.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
        </select>
        ${persona ? `
          <div class="field">
            <label>${tr("玩家称呼（替换 {{user}}）")}</label>
            <input type="text" id="persona-name" value="${escapeHtml(persona.name)}" maxlength="40" />
          </div>
          <div class="field">
            <label>${tr("玩家人设简介（会注入给模型，让角色认识你）")}</label>
            <textarea id="persona-desc" rows="4" placeholder="${tr("例如：一位背着旧伞的独行剑客，性格沉稳寡言…")}">${escapeHtml(persona.description || '')}</textarea>
          </div>
          <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            ${personas.length > 1 ? `<button class="btn-xs btn-danger" data-action="persona-delete" data-id="${escapeHtml(persona.id)}">${tr("删除人设")}</button>` : '<span></span>'}
            <button class="btn-primary btn-xs" data-action="persona-save" data-id="${escapeHtml(persona.id)}">${tr("保存人设")}</button>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

/**
 * 4) 双模型通道 & 界面样式（样式 A / B / C）面板
 */
export function renderProviderStylePanel({ state, status }) {
  const settings = state.settings || {};
  const isBridge = settings.activeProvider !== 'custom-api';
  const bridge = status?.bridge || {};
  const hostModels = status?.hostModels || { source: 'builtin-fallback', models: [] };
  const catalogList = hostModels.models || [];
  const bridgeModel = settings.bridgeModel || 'follow-session';
  const sessionModel = bridge.sessionModel || bridge.model || '';
  const sessionLabel = formatModelLabel(sessionModel, hostModels);
  const effectiveModel = bridgeModel !== 'follow-session' ? bridgeModel : sessionModel;
  const effectiveLabel = formatModelLabel(effectiveModel, hostModels);
  const inCatalog = catalogList.some(m => m.id === bridgeModel);
  const isCustomValue = bridgeModel !== 'follow-session' && !inCatalog;
  const needV3Upgrade = Boolean(
    bridge.online &&
    bridge.legacyModelSwitchWarning &&
    bridgeModel !== 'follow-session' &&
    bridgeModel !== sessionModel
  );
  const profiles = settings.apiProfiles || [];
  const activeProfile = profiles.find(p => p.id === settings.activeApiProfileId) || profiles[0];

  return `
    <div class="panel-section">
      <!-- Dual Provider Switch -->
      <div class="panel-card ${isBridge ? 'active' : ''}">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("通道 1 · MiniMax Code 账号额度")}</strong>
          <button class="btn-xs ${isBridge ? 'btn-primary' : 'btn-outline'}" data-action="set-provider" data-value="account-bridge">
            ${isBridge ? tr("● 使用中") : tr("切换至此")}
          </button>
        </div>
        <small>
          ${bridge.online
            ? `${tr("已连接主窗口（当前会话：{0} · 扩展 v{1}）。当前酒馆推理模型：", escapeHtml(sessionLabel || sessionModel), bridge.bridgeVersion || 1)}<strong>${escapeHtml(effectiveLabel || tr("未指定"))}</strong>${tr("。")}`
            : bridge.failed
              ? escapeHtml(bridge.failReason || tr("本机回环端口 18654 被占用，请关闭重复的酒馆进程后重开。"))
              : tr("等待连接：在 MiniMax Code 主窗口点开任意已有会话即可自动连上（无需发消息）。")}
        </small>

        <div class="field" style="margin-top:4px;">
          <label>
            <span>${tr("酒馆推理模型（M4 / DeepSeek / M3.1 等）")}</span>
            <span class="tag">${hostModels.source === 'host-config' ? tr("已从 MiniMax Code 同步") : tr("内置目录")}</span>
          </label>
          <select data-change="set-bridge-model" aria-label="${tr("选择 MiniMax Code 账号通道模型")}">
            <option value="follow-session" ${bridgeModel === 'follow-session' ? 'selected' : ''}>
              ${tr("跟随主窗口会话（{0}）", sessionLabel ? tr("当前：{0}", escapeHtml(sessionLabel)) : tr("未连接"))}
            </option>
            ${catalogList.map(m => {
              const ctxHint = m.contextLimit > 0 ? tr(" · 约 {0}k", Math.round(m.contextLimit / 1000)) : '';
              return `<option value="${escapeHtml(m.id)}" ${bridgeModel === m.id ? 'selected' : ''}>${escapeHtml(m.label)} (${escapeHtml(m.id)})${ctxHint}</option>`;
            }).join('')}
          </select>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;">
            <button class="btn-xs btn-outline" data-action="refresh-host-models">${tr("↻ 刷新模型列表")}</button>
            <small>${tr("直接走 MiniMax Code 账号额度，零工具纯文本推理")}</small>
          </div>
        </div>

        <details ${isCustomValue ? 'open' : ''}>
          <summary style="cursor:pointer;font-size:12px;color:var(--text-muted);">${tr("手动输入其他 provider/model")}</summary>
          <div style="display:flex;gap:6px;align-items:center;margin-top:6px;">
            <input type="text" id="bridge-custom-model" placeholder="${tr("如 minimax/DeepSeek-Flash 或 deepseek/deepseek-chat")}"
              value="${escapeHtml(isCustomValue ? bridgeModel : '')}" />
            <button class="btn-xs btn-soft" style="white-space:nowrap;" data-action="apply-custom-bridge-model">${tr("应用")}</button>
          </div>
        </details>

        ${needV3Upgrade ? `
          <div style="font-size:12px;color:var(--warn);background:var(--warn-bg);padding:6px 8px;border-radius:8px;">
            ${tr("⚠️ 当前运行的是旧版连接桥 v{0}，请重启 MiniMax Code 加载 v3 连接桥后再使用跨模型切换。", bridge.bridgeVersion)}
          </div>
        ` : ''}
        ${bridge.legacyBridgeWarning ? `
          <div style="font-size:12px;color:var(--warn);background:var(--warn-bg);padding:6px 8px;border-radius:8px;">
            ${tr("⚠️ 检测到旧版扩展 v1，请重启 MiniMax Code，以启用新版大输出上限与跨模型切换修复。")}
          </div>
        ` : ''}
        <div class="field" style="margin-top:4px;">
          <label><span>${tr("桥接等待超时（长卡建议 120 秒以上）")}</span><span>${tr("{0} 秒", settings.bridgeTimeoutSec || 120)}</span></label>
          <input type="range" class="range-input" min="45" max="240" step="15" value="${settings.bridgeTimeoutSec || 120}"
            data-change="set-bridge-timeout" />
        </div>
      </div>

      <div class="panel-card ${!isBridge ? 'active' : ''}">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("通道 2 · 自定义 API（流式）")}</strong>
          <button class="btn-xs ${!isBridge ? 'btn-primary' : 'btn-outline'}" data-action="set-provider" data-value="custom-api">
            ${!isBridge ? tr("● 使用中") : tr("切换至此")}
          </button>
        </div>
        <small>${tr("兼容 MiniMax 开放平台 / DeepSeek / OpenAI / 本地 Ollama，支持逐字流式与免会话冷启动。")}</small>

        <div class="model-chip-row">
          <button class="btn-xs btn-outline" data-action="fill-api-preset" data-value="minimax-m4">MiniMax M4</button>
          <button class="btn-xs btn-outline" data-action="fill-api-preset" data-value="minimax-m31">MiniMax M3.1-Flash</button>
          <button class="btn-xs btn-outline" data-action="fill-api-preset" data-value="deepseek-chat">DeepSeek Chat</button>
          <button class="btn-xs btn-outline" data-action="fill-api-preset" data-value="deepseek-reasoner">DeepSeek Reasoner</button>
          <button class="btn-xs btn-outline" data-action="fill-api-preset" data-value="ollama">${tr("本地 Ollama")}</button>
        </div>

        <div style="display:flex;gap:6px;align-items:center;">
          <select data-change="select-api-profile" aria-label="${tr("选择 API 配置")}">
            ${profiles.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === activeProfile?.id ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.model)})</option>`).join('')}
          </select>
          <button class="btn-xs btn-soft" style="white-space:nowrap;" data-action="api-profile-create">${tr("+ 新增")}</button>
        </div>

        ${activeProfile ? `
          <div class="field">
            <label>${tr("配置名称")}</label>
            <input type="text" id="api-name" value="${escapeHtml(activeProfile.name)}" />
          </div>
          <div class="field">
            <label>${tr("API Base URL（例如 https://api.minimaxi.com/v1）")}</label>
            <input type="url" id="api-url" value="${escapeHtml(activeProfile.baseUrl)}" />
          </div>
          <div class="field-row">
            <div class="field">
              <label>API Key ${activeProfile.hasApiKey ? tr("(已保存)") : tr("(未填)")}</label>
              <input type="password" id="api-key" value="${escapeHtml(activeProfile.apiKeyPreview || '')}" placeholder="${tr("留空表示保持已存密钥")}" />
            </div>
            <div class="field">
              <label>${tr("模型名称")}</label>
              <input type="text" id="api-model" value="${escapeHtml(activeProfile.model)}" placeholder="${tr("如 MiniMax-M4")}" />
            </div>
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-muted);cursor:pointer;">
            <input type="checkbox" id="api-stream" ${activeProfile.stream !== false ? 'checked' : ''} style="width:auto;" />
            ${tr("启用逐字流式输出（SSE 打字机效果）")}
          </label>
          <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;">
            <div style="display:flex;gap:6px;">
              <button class="btn-xs btn-outline" data-action="api-profile-test" data-id="${escapeHtml(activeProfile.id)}">${tr("测试连通")}</button>
              ${profiles.length > 1 ? `<button class="btn-xs btn-danger" data-action="api-profile-delete" data-id="${escapeHtml(activeProfile.id)}">${tr("删除")}</button>` : ''}
            </div>
            <button class="btn-xs btn-primary" data-action="api-profile-save" data-id="${escapeHtml(activeProfile.id)}">${tr("保存 API 配置")}</button>
          </div>
        ` : ''}
      </div>

      <!-- Layout & Theme Switcher -->
      <div class="panel-card">
        <strong>${tr("界面布局样式（可随时切换）")}</strong>
        ${layoutOptions().map(([id, title, desc]) => `
          <button class="panel-card ${settings.layout === id ? 'active' : ''}" style="text-align:left;padding:9px 10px;" data-action="set-layout" data-value="${id}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong style="font-size:13px;">${title}</strong>
              ${settings.layout === id ? `<span class="tag" style="color:var(--accent);border-color:var(--accent-border);">${tr("当前")}</span>` : ''}
            </div>
            <small>${desc}</small>
          </button>
        `).join('')}

        <div class="field" style="margin-top:4px;">
          <label>${tr("氛围背景主题")}</label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
            ${backdropOptions().map(([id, label]) => `
              <button class="btn-xs ${settings.backdrop === id ? 'btn-soft' : 'btn-outline'}" data-action="set-backdrop" data-value="${id}">${label}</button>
            `).join('')}
          </div>
        </div>

        <div class="field-row">
          <div class="field">
            <label><span>${tr("正文字号")}</span><span>${settings.fontSize || 15}px</span></label>
            <input type="range" class="range-input" min="13" max="20" step="1" value="${settings.fontSize || 15}" data-change="set-font-size" />
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-muted);cursor:pointer;margin-top:18px;">
            <input type="checkbox" ${settings.showThinking !== false ? 'checked' : ''} data-change="set-show-thinking" style="width:auto;" />
            ${tr("显示思考过程折叠")}
          </label>
        </div>
      </div>

      ${renderMediaSettingsCard(settings.media || {})}
    </div>
  `;
}

function renderMediaSettingsCard(media) {
  const voices = listBrowserVoices();
  const isCloudTts = media.ttsMode === 'cloud';
  const ttsPlaceholder = media.hasTtsApiKey
    ? tr("已保存（{0}），留空保持不变", media.ttsApiKeyPreview || '••••')
    : 'sk-...';
  const mmCnPlaceholder = media.hasMinimaxApiKeyCn
    ? tr("已保存（{0}），留空保持不变", media.minimaxApiKeyCnPreview || '••••')
    : tr("粘贴 MiniMax 国内站 API Key");
  const mmGlobalPlaceholder = media.hasMinimaxApiKeyGlobal
    ? tr("已保存（{0}），留空保持不变", media.minimaxApiKeyGlobalPreview || '••••')
    : tr("粘贴 MiniMax 国际站 API Key");
  const imgPlaceholder = media.hasImageApiKey
    ? tr("已保存（{0}），留空保持不变", media.imageApiKeyPreview || '••••')
    : 'sk-...';
  const imgProvider = media.imageProvider || 'minimax-cn';
  const vidProvider = media.videoProvider || 'minimax-cn';
  const imgRatio = media.imageAspectRatio || '16:9';
  const vidDuration = Number(media.videoDuration) === 10 ? 10 : 6;
  const vidRes = media.videoResolution === '1080P' ? '1080P' : '768P';

  return `
    <div class="panel-card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
        <strong>${tr("🔊 语音、🎨 生图与 🎬 海螺视频")}</strong>
        <button class="btn-xs btn-outline" data-action="media-stop-tts">${tr("⏹ 停止朗读")}</button>
      </div>
      <small>${tr("完全按需手动触发（点击每楼的「🔊 朗读」「🎨 配图」「🎬 视频」），确认才发出请求，绝不会后台自动扣费。文字对话仍走账号连接桥免 Key；生图与海螺视频填 MiniMax API Key（兼容 Token Plan / 开放平台余额），国内/国际双站可同时存。")}</small>

      <!-- MiniMax Native CN & Global Dual-Site Keys -->
      <details open>
        <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--accent);">${tr("✦ MiniMax 原生多模态密钥（生图 & 海螺视频共用）")}</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
          <div class="field">
            <label>${tr("国内站 API Key（platform.minimaxi.com · api.minimaxi.com）")}</label>
            <input type="password" id="media-mm-cn-key" value="" placeholder="${escapeHtml(mmCnPlaceholder)}" autocomplete="off" />
          </div>
          <div class="field">
            <label>${tr("国际站 API Key（platform.minimax.io · api.minimax.io）")}</label>
            <input type="password" id="media-mm-global-key" value="" placeholder="${escapeHtml(mmGlobalPlaceholder)}" autocomplete="off" />
          </div>
        </div>
      </details>

      <!-- Image Generation Settings -->
      <details open>
        <summary style="cursor:pointer;font-size:12.5px;font-weight:600;">${tr("🎨 剧情配图设置（默认 MiniMax 原生）")}</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
          <div class="field-row">
            <div class="field">
              <label>${tr("生图通道")}</label>
              <select id="media-img-provider">
                <option value="minimax-cn" ${imgProvider === 'minimax-cn' ? 'selected' : ''}>${tr("MiniMax 国内站 (minimaxi.com)")}</option>
                <option value="minimax-global" ${imgProvider === 'minimax-global' ? 'selected' : ''}>${tr("MiniMax 国际站 (minimax.io)")}</option>
                <option value="openai" ${imgProvider === 'openai' ? 'selected' : ''}>${tr("自定义 OpenAI 兼容 (/images/generations)")}</option>
              </select>
            </div>
            <div class="field">
              <label>${tr("默认画幅比例")}</label>
              <select id="media-img-ratio">
                ${['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'].map(r => `<option value="${r}" ${imgRatio === r ? 'selected' : ''}>${r}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="field">
            <label>${tr("生图模型（如 image-01 / MiniMax-H3-Image）")}</label>
            <input type="text" list="mm-img-models" id="media-img-model" value="${escapeHtml(media.imageModel || 'image-01')}" />
            <datalist id="mm-img-models">
              <option value="image-01"></option>
              <option value="image-01-live"></option>
              <option value="MiniMax-H3-Image"></option>
              <option value="MiniMax-H3-Image-Highspeed"></option>
              <option value="dall-e-3"></option>
            </datalist>
          </div>
          ${imgProvider === 'openai' || media.hasImageApiKey ? `
            <div class="field">
              <label>${tr("OpenAI 兼容生图 Base URL")}</label>
              <input type="text" id="media-img-url" value="${escapeHtml(media.imageBaseUrl || 'https://api.openai.com/v1')}" placeholder="https://api.openai.com/v1" />
            </div>
            <div class="field-row">
              <div class="field">
                <label>${tr("OpenAI 生图 API Key")}</label>
                <input type="password" id="media-img-key" value="" placeholder="${escapeHtml(imgPlaceholder)}" autocomplete="off" />
              </div>
              <div class="field">
                <label>${tr("OpenAI 尺寸")}</label>
                <select id="media-img-size">
                  ${['1024x1024', '1280x720', '720x1280', '1792x1024', '1024x1792'].map(sz => `<option value="${sz}" ${(media.imageSize || '1024x1024') === sz ? 'selected' : ''}>${sz}</option>`).join('')}
                </select>
              </div>
            </div>
          ` : ''}
        </div>
      </details>

      <!-- Video Generation Settings (MiniMax Hailuo) -->
      <details open>
        <summary style="cursor:pointer;font-size:12.5px;font-weight:600;">${tr("🎬 MiniMax 海螺剧情视频设置（文生 / 图生视频）")}</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
          <div class="field-row">
            <div class="field">
              <label>${tr("视频站点")}</label>
              <select id="media-vid-provider">
                <option value="minimax-cn" ${vidProvider === 'minimax-cn' ? 'selected' : ''}>${tr("MiniMax 国内站 (minimaxi.com)")}</option>
                <option value="minimax-global" ${vidProvider === 'minimax-global' ? 'selected' : ''}>${tr("MiniMax 国际站 (minimax.io)")}</option>
              </select>
            </div>
            <div class="field">
              <label>${tr("视频模型")}</label>
              <input type="text" list="mm-vid-models" id="media-vid-model" value="${escapeHtml(media.videoModel || 'MiniMax-Hailuo-2.3-Fast')}" />
              <datalist id="mm-vid-models">
                <option value="MiniMax-Hailuo-2.3-Fast"></option>
                <option value="MiniMax-Hailuo-2.3"></option>
                <option value="MiniMax-Hailuo-02"></option>
                <option value="MiniMax-H3"></option>
                <option value="T2V-01"></option>
                <option value="I2V-01"></option>
              </datalist>
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label>${tr("默认时长")}</label>
              <select id="media-vid-duration">
                <option value="6" ${vidDuration === 6 ? 'selected' : ''}>${tr("6 秒（推荐）")}</option>
                <option value="10" ${vidDuration === 10 ? 'selected' : ''}>${tr("10 秒（仅 768P）")}</option>
              </select>
            </div>
            <div class="field">
              <label>${tr("清晰度")}</label>
              <select id="media-vid-resolution">
                <option value="768P" ${vidRes === '768P' ? 'selected' : ''}>${tr("768P（快速省额度）")}</option>
                <option value="1080P" ${vidRes === '1080P' ? 'selected' : ''}>${tr("1080P 高清")}</option>
              </select>
            </div>
          </div>
        </div>
      </details>

      <!-- TTS Voice Settings -->
      <details ${isCloudTts ? 'open' : ''}>
        <summary style="cursor:pointer;font-size:12px;color:var(--text-muted);">${tr("🔊 语音朗读设置（默认浏览器免费中文 / 可选云端）")}</summary>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
          <div class="field">
            <label>${tr("朗读引擎")}</label>
            <select id="media-tts-mode">
              <option value="browser" ${!isCloudTts ? 'selected' : ''}>${tr("浏览器自带中文朗读（完全免费 / 零配置）")}</option>
              <option value="cloud" ${isCloudTts ? 'selected' : ''}>${tr("云端 OpenAI 兼容语音（/audio/speech）")}</option>
            </select>
          </div>
          <div class="field-row">
            <div class="field">
              <label>${tr("浏览器音色")}</label>
              <select id="media-tts-voice">
                <option value="">${tr("自动选择中文佳音")}</option>
                ${voices.map(v => `<option value="${escapeHtml(v.name)}" ${v.name === media.ttsVoiceName ? 'selected' : ''}>${escapeHtml(v.name)} (${escapeHtml(v.lang)})</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label><span>${tr("语速")}</span><span id="media-tts-rate-label">${Number(media.ttsRate || 1).toFixed(1)}x</span></label>
              <input type="range" class="range-input" id="media-tts-rate" min="0.6" max="1.6" step="0.1" value="${Number(media.ttsRate || 1)}" data-input="media-tts-rate" />
            </div>
          </div>
          <div class="field">
            <label>${tr("云端 TTS API Base URL")}</label>
            <input type="text" id="media-tts-url" value="${escapeHtml(media.ttsBaseUrl || 'https://api.openai.com/v1')}" placeholder="https://api.openai.com/v1" />
          </div>
          <div class="field">
            <label>${tr("云端 TTS API Key")}</label>
            <input type="password" id="media-tts-key" value="" placeholder="${escapeHtml(ttsPlaceholder)}" autocomplete="off" />
          </div>
          <div class="field-row">
            <div class="field">
              <label>${tr("模型 (model)")}</label>
              <input type="text" id="media-tts-model" value="${escapeHtml(media.ttsModel || 'tts-1')}" />
            </div>
            <div class="field">
              <label>${tr("音色 (voice)")}</label>
              <input type="text" id="media-tts-cloud-voice" value="${escapeHtml(media.ttsCloudVoice || 'alloy')}" />
            </div>
          </div>
        </div>
      </details>

      <div style="display:flex;justify-content:flex-end;">
        <button class="btn-xs btn-primary" data-action="media-settings-save">${tr("保存多模态与双站配置")}</button>
      </div>
    </div>
  `;
}

function collectVarGroups(obj, prefix = [], groups = []) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return groups;
  const leaves = [];
  const children = [];

  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_')) continue;
    const segs = [...prefix, k];
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const subKeys = Object.keys(v);
      if (subKeys.length === 0) {
        leaves.push({ key: k, path: segs, value: v, type: 'json' });
      } else {
        children.push({ key: k, segs, obj: v });
      }
    } else if (Array.isArray(v)) {
      leaves.push({ key: k, path: segs, value: v, type: 'json' });
    } else {
      const type = typeof v === 'number' ? 'number' : (typeof v === 'boolean' ? 'boolean' : 'string');
      leaves.push({ key: k, path: segs, value: v, type });
    }
  }

  if (leaves.length) {
    groups.push({
      title: prefix.length ? prefix.join(' › ') : tr("基础数值"),
      leaves
    });
  }
  for (const ch of children) {
    if (ch.segs.length <= 3) {
      collectVarGroups(ch.obj, ch.segs, groups);
    } else {
      groups.push({
        title: ch.segs.join(' › '),
        leaves: [{ key: ch.key, path: ch.segs, value: ch.obj, type: 'json' }]
      });
    }
  }
  return groups;
}

function renderRegexRuleRows(rules = [], scope = 'global') {
  if (!rules.length) {
    return `<small>${scope === 'card' ? tr("当前角色卡暂无自带正则规则。") : tr("暂无全局通用正则规则，可新建或导入社区 .json 规则文件。")}</small>`;
  }
  return rules.map(r => {
    const scopeText = r.promptOnly && !r.markdownOnly
      ? tr("仅发前清洗")
      : (r.markdownOnly && !r.promptOnly ? tr("仅界面美化") : tr("双向生效"));
    const depthText = Number.isInteger(r.minDepth) ? tr(" · ≥{0}楼前", r.minDepth) : '';
    return `
      <div class="regex-row">
        <div class="regex-row-top">
          <label style="display:flex;align-items:center;gap:6px;min-width:0;cursor:pointer;">
            <input type="checkbox" style="width:auto;" data-change="toggle-regex"
              data-scope="${scope}" data-id="${escapeHtml(r.id)}" ${!r.disabled ? 'checked' : ''} />
            <strong style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(r.scriptName)}">${escapeHtml(r.scriptName)}</strong>
          </label>
          <button class="btn-xs btn-outline" data-action="open-regex-editor" data-scope="${scope}" data-id="${escapeHtml(r.id)}">${tr("编辑")}</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
          <span class="tag">${scopeText}${depthText}</span>
          <small style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:160px;">${escapeHtml(r.findRegex)}</small>
        </div>
      </div>
    `;
  }).join('');
}

/**
 * 5) 复杂卡兼容：互动状态栏开关、当前楼层数值编辑与正则规则管理面板
 */
export function renderCompatPanel({ state, chat }) {
  const settings = state.settings || {};
  const globalSandboxOn = settings.enableSandboxHtml !== false;
  const globalRules = state.regexScripts || [];
  const card = chat ? state.cards.find(c => c.id === chat.cardId) : null;
  const cardSandboxOn = chat ? chat.cardEnableSandboxHtml !== false : true;
  const cardRules = chat?.cardRegexScripts || [];
  const varsRoot = chat ? (chat.currentVariables || chat.cardInitVars || null) : null;
  const statData = varsRoot?.stat_data && typeof varsRoot.stat_data === 'object' ? varsRoot.stat_data : {};
  const varGroups = collectVarGroups(statData);

  return `
    <div class="panel-section">
      <!-- 1. Sandboxed HTML Status Bar Controls -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("互动状态栏（安全隔离沙箱）")}</strong>
          ${chat ? `
            <button class="btn-xs ${cardSandboxOn ? 'btn-soft' : 'btn-outline'}"
              data-action="toggle-card-sandbox" data-card-id="${escapeHtml(chat.cardId)}" data-value="${cardSandboxOn ? '0' : '1'}">
              ${cardSandboxOn ? tr("本卡已开启") : tr("本卡已关闭")}
            </button>
          ` : ''}
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-muted);cursor:pointer;">
          <input type="checkbox" ${globalSandboxOn ? 'checked' : ''} data-change="set-global-sandbox" style="width:auto;" />
          ${tr("全局默认允许渲染卡片 HTML 状态栏与选单面板")}
        </label>
        <small>${tr("所有状态栏和按钮运行在密封玻璃箱中，无法联网传出数据或访问本机；点按钮只会把指令填入输入框由你确认。")}</small>
      </div>

      <!-- 2. Editable Live Variables Panel -->
      ${chat ? `
        <div class="panel-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <strong>${tr("角色数值与状态变量")}</strong>
            <span class="tag">${chat.messages.length ? tr("第 #{0} 楼快照", chat.messages.length) : tr("初始快照")}</span>
          </div>

          ${varGroups.length ? `
            <div style="display:flex;flex-direction:column;gap:8px;" id="vars-form-wrap">
              ${varGroups.map(g => `
                <div class="var-group">
                  <div class="var-group-title">${escapeHtml(g.title)}</div>
                  ${g.leaves.map(item => {
                    const pathJson = escapeHtml(JSON.stringify(item.path));
                    if (item.type === 'boolean') {
                      return `
                        <div class="var-row">
                          <label title="${escapeHtml(item.key)}">${escapeHtml(item.key)}</label>
                          <select class="var-input" data-var-path="${pathJson}" data-var-type="boolean">
                            <option value="true" ${item.value === true ? 'selected' : ''}>${tr("是 (true)")}</option>
                            <option value="false" ${item.value === false ? 'selected' : ''}>${tr("否 (false)")}</option>
                          </select>
                        </div>
                      `;
                    }
                    if (item.type === 'number') {
                      return `
                        <div class="var-row">
                          <label title="${escapeHtml(item.key)}">${escapeHtml(item.key)}</label>
                          <input type="number" step="any" class="var-input" data-var-path="${pathJson}" data-var-type="number"
                            value="${escapeHtml(String(item.value))}" />
                        </div>
                      `;
                    }
                    if (item.type === 'json') {
                      return `
                        <div class="var-row">
                          <label title="${escapeHtml(item.key)}">${escapeHtml(item.key)}</label>
                          <input type="text" class="var-input" data-var-path="${pathJson}" data-var-type="json"
                            value="${escapeHtml(JSON.stringify(item.value))}" />
                        </div>
                      `;
                    }
                    return `
                      <div class="var-row">
                        <label title="${escapeHtml(item.key)}">${escapeHtml(item.key)}</label>
                        <input type="text" class="var-input" data-var-path="${pathJson}" data-var-type="string"
                          value="${escapeHtml(String(item.value ?? ''))}" />
                      </div>
                    `;
                  }).join('')}
                </div>
              `).join('')}
            </div>

            <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-top:4px;">
              <button class="btn-xs btn-outline" data-action="vars-reset">${tr("重置初始值")}</button>
              <button class="btn-xs btn-primary" data-action="vars-save">${tr("保存数值修改")}</button>
            </div>
          ` : `<small>${tr("当前角色卡尚未初始化 MVU / 数值变量。若模型在回复中输出 `&lt;UpdateVariable&gt;` 变动，会自动出现在这里。")}</small>`}

          <details>
            <summary style="cursor:pointer;font-size:12px;color:var(--text-muted);">${tr("高级 JSON 编辑（增改物品、NPC 或任意结构）")}</summary>
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
              <textarea id="vars-json-editor" rows="7" style="font-family:var(--font-mono);font-size:12px;">${escapeHtml(JSON.stringify(varsRoot || { stat_data: {} }, null, 2))}</textarea>
              <div style="display:flex;justify-content:flex-end;">
                <button class="btn-xs btn-soft" data-action="vars-save-json">${tr("按 JSON 保存并同步状态栏")}</button>
              </div>
            </div>
          </details>
        </div>
      ` : ''}

      <!-- 3. Card Embedded Regex Scripts -->
      ${chat && card ? `
        <div class="panel-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
            <strong>${tr("本卡正则规则 ({0})", cardRules.length)}</strong>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">
              <button class="btn-xs btn-soft" data-action="open-regex-editor" data-scope="card">${tr("+ 新增")}</button>
              <button class="btn-xs btn-outline" data-action="import-regex-card">${tr("导入 JSON")}</button>
              <a class="btn-xs btn-outline" style="text-decoration:none;" href="/api/regex/export?cardId=${escapeHtml(card.id)}" download>${tr("导出")}</a>
            </div>
          </div>
          ${renderRegexRuleRows(cardRules, 'card')}
        </div>
      ` : ''}

      <!-- 4. Global Regex Scripts -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
          <strong>${tr("全局通用正则 ({0})", globalRules.length)}</strong>
          <div style="display:flex;gap:4px;flex-wrap:wrap;">
            <button class="btn-xs btn-soft" data-action="open-regex-editor" data-scope="global">${tr("+ 新建")}</button>
            <button class="btn-xs btn-outline" data-action="import-regex-global">${tr("导入 JSON")}</button>
            <a class="btn-xs btn-outline" style="text-decoration:none;" href="/api/regex/export" download>${tr("导出")}</a>
          </div>
        </div>
        ${renderRegexRuleRows(globalRules, 'global')}
      </div>
    </div>
  `;
}
