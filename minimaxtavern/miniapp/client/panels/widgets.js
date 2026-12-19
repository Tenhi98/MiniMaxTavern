import { tr } from '../i18n.js';
/**
 * panels/widgets.js
 * 可视化 DIY 小挂件面板：
 * 1. 内置 TRPG 掷骰器（支持 1d20 / 1d100 / 2d6+3，一键填入输入框）
 * 2. 内置剧情随手记便签（按当前故事持久化）
 * 3. 自定义 HTML/CSS/JS DIY 小挂件槽位（运行在零外传隔离沙箱 iframe 内）
 */
import { escapeHtml } from '../renderer/markdown.js';
import { queueSandboxHtml } from '../renderer/pipeline.js';

/**
 * 解析并投掷常见骰子记号（如 `1d20`, `2d6+3`, `1d100-5`）。
 */
export function rollDiceNotation(rawInput = '1d20') {
  const s = String(rawInput || '1d20').trim().toLowerCase().replace(/\s+/g, '');
  const m = s.match(/^(\d{1,2})?d(\d{1,4})([+-]\d{1,4})?$/);
  if (!m) {
    throw new Error(tr("骰子格式支持如 1d20、1d100、2d6+3"));
  }
  const count = Math.max(1, Math.min(20, Number(m[1] || 1)));
  const sides = Math.max(2, Math.min(1000, Number(m[2])));
  const modifier = m[3] ? Number(m[3]) : 0;

  const rolls = [];
  for (let i = 0; i < count; i++) {
    rolls.push(Math.floor(Math.random() * sides) + 1);
  }
  const sum = rolls.reduce((a, b) => a + b, 0);
  const total = sum + modifier;
  const modStr = modifier > 0 ? `+${modifier}` : (modifier < 0 ? `${modifier}` : '');
  const normNotation = `${count}d${sides}${modStr}`;
  const detail = count > 1 || modifier !== 0 ? tr("（明细：{0}{1}）", rolls.join(' + '), modStr ? ` ${modStr}` : '') : '';

  return {
    notation: normNotation,
    rolls,
    modifier,
    total,
    summary: tr("🎲 掷骰 {0} → {1}{2}", normNotation, total, detail)
  };
}

/**
 * 渲染工作台「挂件」面板（含掷骰器、随手记、自定义 DIY 沙箱挂件）。
 */
export function renderWidgetsPanel({ state, chat, diceResult = null }) {
  const widgets = state.widgets || [];
  const card = chat ? state.cards.find(c => c.id === chat.cardId) : null;

  return `
    <div class="panel-section">
      <!-- Built-in Widget 1: TRPG Dice Roller -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("🎲 TRPG 掷骰器")}</strong>
          <small>${tr("点数可一键填入输入框")}</small>
        </div>
        <div class="dice-grid">
          <button class="btn-xs btn-soft" data-action="dice-roll" data-value="1d6">1d6</button>
          <button class="btn-xs btn-soft" data-action="dice-roll" data-value="1d20">1d20</button>
          <button class="btn-xs btn-soft" data-action="dice-roll" data-value="1d100">1d100</button>
          <button class="btn-xs btn-soft" data-action="dice-roll" data-value="2d6+2">2d6+2</button>
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          <input type="text" id="dice-notation-input" value="${escapeHtml(diceResult?.notation || '1d20')}" placeholder="${tr("例如 3d6+2")}" />
          <button class="btn-xs btn-primary" style="white-space:nowrap;" data-action="dice-roll">${tr("投掷")}</button>
        </div>
        ${diceResult ? `
          <div style="padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.05);border:1px solid var(--accent-border);display:flex;flex-direction:column;gap:6px;">
            <strong style="color:var(--accent);font-size:13px;">${escapeHtml(diceResult.summary)}</strong>
            ${chat ? `<button class="btn-xs btn-outline" data-action="dice-fill-input">${tr("填入底部输入框")}</button>` : ''}
          </div>
        ` : ''}
      </div>

      <!-- Built-in Widget 2: Story Scratchpad Notes -->
      ${chat ? `
        <div class="panel-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <strong>${tr("📝 剧情随手记便签")}</strong>
            <small>${tr("仅玩家自己可见")}</small>
          </div>
          <textarea id="chat-scratchpad" rows="4" placeholder="${tr("随手记下线索、密码、人物关系或想走的后继路线…")}">${escapeHtml(chat.scratchpad || '')}</textarea>
          <div style="display:flex;justify-content:flex-end;">
            <button class="btn-xs btn-primary" data-action="scratchpad-save">${tr("保存便签")}</button>
          </div>
        </div>
      ` : ''}

      <!-- Custom Sandbox DIY Widgets -->
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>${tr("🧩 自定义 DIY 小挂件 ({0})", widgets.length)}</strong>
          <button class="btn-xs btn-soft" data-action="open-widget-editor">${tr("+ 新增挂件")}</button>
        </div>
        <small>${tr("可以让 MiniMax Code 或其他大模型帮你写一段 HTML 小工具粘贴进来（跑在安全隔离玻璃箱里，支持 triggerSlash 填输入框与读写变量）。")}</small>
      </div>

      ${widgets.length ? widgets.map(w => {
        const enabled = w.enabled !== false;
        const frameId = enabled
          ? queueSandboxHtml(w.html, {
              floorIndex: Math.max(0, (chat?.messages?.length || 1) - 1),
              charName: card?.name || tr("角色"),
              userName: chat?.user || tr("旅人"),
              variables: chat?.currentVariables || chat?.cardInitVars || null
            })
          : '';
        return `
          <div class="panel-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;min-width:0;">
                <input type="checkbox" style="width:auto;" data-change="toggle-widget" data-id="${escapeHtml(w.id)}" ${enabled ? 'checked' : ''} />
                <strong style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(w.icon || '🧩')} ${escapeHtml(w.name)}</strong>
              </label>
              <button class="btn-xs btn-outline" data-action="open-widget-editor" data-id="${escapeHtml(w.id)}">${tr("编辑")}</button>
            </div>
            ${enabled ? `<div class="mt-sandbox-host" data-frame-id="${escapeHtml(frameId)}"></div>` : `<small>${tr("已暂停显示")}</small>`}
          </div>
        `;
      }).join('') : ''}
    </div>
  `;
}
