import { tr, getLocale } from '../i18n.js';
/**
 * panels/modals.js
 * 弹窗模板：角色卡工坊（手写/编辑/内置世界书/备选开场白）、独立世界书编辑器、分支与删除确认。
 */
import { escapeHtml } from '../renderer/markdown.js';
import { renderAvatarHtml } from './workbench.js';

/**
 * 角色卡工坊弹窗（新建或编辑完整 CCv2/CCv3 角色卡 + 内置世界书词条）
 */
export function renderCardEditorModal({ card, worldbooks = [], tab = 'profile', pendingAvatarDataUrl = '' }) {
  const isNew = !card?.id;
  const c = card || {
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

  const entries = c.embeddedBook?.entries || [];
  const altGreetings = c.alternate_greetings || [];
  const linkedSet = new Set(c.linkedWorldbookIds || []);

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${isNew ? tr("✦ 手写新建角色卡") : tr("✦ 角色卡工坊 · {0}", escapeHtml(c.name))}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>

      <div style="display:flex;gap:6px;padding:10px 18px 0;border-bottom:1px solid var(--border);background:rgba(0,0,0,0.16);">
        <button class="btn-xs ${tab === 'profile' ? 'btn-soft' : ''}" data-action="card-editor-tab" data-value="profile">${tr("基础人设")}</button>
        <button class="btn-xs ${tab === 'openings' ? 'btn-soft' : ''}" data-action="card-editor-tab" data-value="openings">${tr("开场白 ({0})", 1 + altGreetings.length)}</button>
        <button class="btn-xs ${tab === 'book' ? 'btn-soft' : ''}" data-action="card-editor-tab" data-value="book">${tr("内置世界书 ({0})", entries.length)}</button>
        <button class="btn-xs ${tab === 'advanced' ? 'btn-soft' : ''}" data-action="card-editor-tab" data-value="advanced">${tr("进阶与关联")}</button>
      </div>

      <div class="modal-body" id="card-editor-form">
        <!-- Tab 1: Basic Profile -->
        <div style="display:${tab === 'profile' ? 'flex' : 'none'};flex-direction:column;gap:12px;">
          <div style="display:flex;align-items:center;gap:14px;">
            ${pendingAvatarDataUrl
              ? `<img class="avatar lg" src="${pendingAvatarDataUrl}" alt="" />`
              : renderAvatarHtml(c, 'lg')}
            <div style="display:flex;flex-direction:column;gap:6px;">
              <button class="btn-xs btn-outline" data-action="pick-card-avatar">${tr("上传 PNG 角色立绘 / 头像")}</button>
              <small>${tr("导出为 PNG 角色卡时会以此图作为卡片封面")}</small>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label>${tr("角色名称 *")}</label>
              <input type="text" id="ce-name" value="${escapeHtml(c.name)}" placeholder="${tr("例如：云岚")}" maxlength="100" />
            </div>
            <div class="field">
              <label>${tr("标签（逗号分隔）")}</label>
              <input type="text" id="ce-tags" value="${escapeHtml((c.tags || []).join(', '))}" placeholder="${tr("古风, 奇幻, 治愈")}" />
            </div>
          </div>

          <div class="field">
            <label>${tr("人物核心设定（Description，支持 {{char}} / {{user}}）")}</label>
            <textarea id="ce-desc" rows="5" placeholder="${tr("描述角色的外貌、身份、经历与核心特质…")}">${escapeHtml(c.description || '')}</textarea>
          </div>

          <div class="field-row">
            <div class="field">
              <label>${tr("性格特征（Personality）")}</label>
              <textarea id="ce-personality" rows="3" placeholder="${tr("例如：温和敏锐、外冷内热")}">${escapeHtml(c.personality || '')}</textarea>
            </div>
            <div class="field">
              <label>${tr("当前场景背景（Scenario）")}</label>
              <textarea id="ce-scenario" rows="3" placeholder="${tr("例如：初雪之夜的山间旅店…")}">${escapeHtml(c.scenario || '')}</textarea>
            </div>
          </div>
        </div>

        <!-- Tab 2: Openings -->
        <div style="display:${tab === 'openings' ? 'flex' : 'none'};flex-direction:column;gap:12px;">
          <div class="field">
            <label>${tr("默认开场白（First Message）")}</label>
            <textarea id="ce-first" rows="6" placeholder="${tr("写下角色见到 {{user}} 时的第一段情景与台词…")}">${escapeHtml(c.first_mes || '')}</textarea>
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;">
            <strong>${tr("备选开场白（Alternate Greetings）")}</strong>
            <button class="btn-xs btn-soft" data-action="ce-add-alt">${tr("+ 添加一条备选开场")}</button>
          </div>

          <div id="ce-alt-list" style="display:flex;flex-direction:column;gap:10px;">
            ${altGreetings.length
              ? altGreetings.map((txt, idx) => `
                  <div class="panel-card ce-alt-item" data-index="${idx}">
                    <div style="display:flex;justify-content:space-between;align-items:center;">
                      <small>${tr("备选开场 #{0}", idx + 1)}</small>
                      <button class="btn-xs btn-danger" data-action="ce-remove-alt" data-index="${idx}">${tr("移除")}</button>
                    </div>
                    <textarea class="ce-alt-text" rows="4">${escapeHtml(txt)}</textarea>
                  </div>
                `).join('')
              : `<small>${tr("暂无备选开场白。添加后，每次开新故事都可以自由挑选不同开局！")}</small>`}
          </div>
        </div>

        <!-- Tab 3: Embedded Worldbook -->
        <div style="display:${tab === 'book' ? 'flex' : 'none'};flex-direction:column;gap:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <strong>${tr("随卡内置世界书")}</strong>
              <div><small>${tr("随角色卡一起保存与导出，关键词命中时自动注入剧情。")}</small></div>
            </div>
            <button class="btn-xs btn-soft" data-action="ce-add-entry">${tr("+ 新增词条")}</button>
          </div>

          <div id="ce-book-list" style="display:flex;flex-direction:column;gap:10px;">
            ${entries.length
              ? entries.map((e, idx) => renderEditableEntryCard(e, idx, 'ce')).join('')
              : `<small>${tr("本角色卡目前没有内置世界书词条，点击右上角即可添加。")}</small>`}
          </div>
        </div>

        <!-- Tab 4: Advanced & Linked Books -->
        <div style="display:${tab === 'advanced' ? 'flex' : 'none'};flex-direction:column;gap:12px;">
          <div class="field">
            <label>${tr("对话示例（Example Dialogue）")}</label>
            <textarea id="ce-examples" rows="4" placeholder="<START>\n{{user}}: ...\n{{char}}: ...">${escapeHtml(c.mes_example || '')}</textarea>
          </div>
          <div class="field">
            <label>${tr("角色专属补充系统提示（System Prompt Override）")}</label>
            <textarea id="ce-sys" rows="3">${escapeHtml(c.system_prompt || '')}</textarea>
          </div>
          <div class="field">
            <label>${tr("角色专属后置提示（Post-History Instructions）")}</label>
            <textarea id="ce-post" rows="2">${escapeHtml(c.post_history_instructions || '')}</textarea>
          </div>
          <div class="field-row">
            <div class="field">
              <label>${tr("作者署名")}</label>
              <input type="text" id="ce-creator" value="${escapeHtml(c.creator || '')}" />
            </div>
            <div class="field">
              <label>${tr("版本号")}</label>
              <input type="text" id="ce-version" value="${escapeHtml(c.character_version || '1.0')}" />
            </div>
          </div>
          <div class="field">
            <label>${tr("作者备注（仅展示在卡片简介，不发给模型）")}</label>
            <textarea id="ce-notes" rows="2">${escapeHtml(c.creator_notes || '')}</textarea>
          </div>
          <div class="field">
            <label>${tr("绑定独立世界书（游玩该角色时自动激活）")}</label>
            ${worldbooks.length
              ? `<div style="display:flex;flex-wrap:wrap;gap:8px;">
                  ${worldbooks.map(wb => `
                    <label style="display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:8px;background:var(--bg-surface);border:1px solid var(--border);cursor:pointer;">
                      <input type="checkbox" class="ce-linked-wb" value="${escapeHtml(wb.id)}" ${linkedSet.has(wb.id) ? 'checked' : ''} style="width:auto;" />
                      <span>${escapeHtml(wb.name)}</span>
                    </label>
                  `).join('')}
                </div>`
              : `<small>${tr("暂无独立世界书")}</small>`}
          </div>
        </div>
      </div>

      <div class="modal-foot" style="justify-content:space-between;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${!isNew ? `
            <button class="btn-xs btn-danger" data-action="card-delete-confirm" data-id="${escapeHtml(c.id)}">${tr("删除角色卡")}</button>
            <button class="btn-xs btn-soft" data-action="card-export-save" data-id="${escapeHtml(c.id)}" title="${tr("将已保存的角色卡另存为 PNG、JSON 或 ZIP")}">${tr("另存为…")}</button>
          ` : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
          <button class="btn-soft" data-action="card-save" data-start="0">${tr("保存角色卡")}</button>
          <button class="btn-primary" data-action="card-save" data-start="1">${isNew ? tr("保存并开始新故事") : tr("保存并另开新故事")}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 独立世界书编辑器弹窗
 */
export function renderWorldbookEditorModal({ worldbook }) {
  const isNew = !worldbook?.id;
  const wb = worldbook || {
    name: '',
    description: '',
    global: false,
    entries: []
  };
  const entries = wb.entries || [];

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>📖 ${isNew ? tr("新建独立世界书") : tr("编辑世界书 · {0}", escapeHtml(wb.name))}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>

      <div class="modal-body" id="wb-editor-form">
        <div class="field-row">
          <div class="field">
            <label>${tr("世界书名称 *")}</label>
            <input type="text" id="wb-name" value="${escapeHtml(wb.name)}" placeholder="${tr("例如：修仙境界体系 / 赛博城市百科")}" maxlength="80" />
          </div>
          <label style="display:flex;align-items:center;gap:8px;margin-top:22px;cursor:pointer;">
            <input type="checkbox" id="wb-global" ${wb.global ? 'checked' : ''} style="width:auto;" />
            <span>${tr("设为全局世界书（对所有角色生效）")}</span>
          </label>
        </div>

        <div class="field">
          <label>${tr("简介备注")}</label>
          <input type="text" id="wb-desc" value="${escapeHtml(wb.description || '')}" placeholder="${tr("说明这本世界书的用途…")}" />
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>${tr("词条列表（{0} 条）", entries.length)}</strong>
          <button class="btn-xs btn-soft" data-action="wb-add-entry">${tr("+ 新增词条")}</button>
        </div>

        <div id="wb-entry-list" style="display:flex;flex-direction:column;gap:10px;">
          ${entries.length
            ? entries.map((e, idx) => renderEditableEntryCard(e, idx, 'wb')).join('')
            : `<small>${tr("还没有词条，点击右上角「+ 新增词条」开始编写。")}</small>`}
        </div>
      </div>

      <div class="modal-foot" style="justify-content:space-between;">
        <div>
          ${!isNew ? `<button class="btn-xs btn-danger" data-action="wb-delete" data-id="${escapeHtml(wb.id)}">${tr("删除整本世界书")}</button>` : ''}
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
          <button class="btn-primary" data-action="wb-save" data-id="${escapeHtml(wb.id || '')}">${tr("保存世界书")}</button>
        </div>
      </div>
    </div>
  `;
}

function renderEditableEntryCard(entry, idx, prefix) {
  return `
    <div class="panel-card ${prefix}-entry-item" data-index="${idx}" data-entry-id="${escapeHtml(entry.id || '')}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <strong style="font-size:13px;">${tr("词条 #{0}", idx + 1)}</strong>
        <div style="display:flex;gap:10px;align-items:center;font-size:12px;">
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="checkbox" class="we-enabled" ${entry.enabled !== false ? 'checked' : ''} style="width:auto;" /> ${tr("启用")}
          </label>
          <label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="checkbox" class="we-constant" ${entry.constant ? 'checked' : ''} style="width:auto;" /> ${tr("常驻")}
          </label>
          <button class="btn-xs btn-danger" data-action="${prefix}-remove-entry" data-index="${idx}">${tr("删除")}</button>
        </div>
      </div>

      <div class="field-row">
        <div class="field">
          <label>${tr("词条名称")}</label>
          <input type="text" class="we-comment" value="${escapeHtml(entry.comment || '')}" placeholder="${tr("例如：灵根设定")}" />
        </div>
        <div class="field">
          <label>${tr("触发关键词（逗号分隔，常驻可留空）")}</label>
          <input type="text" class="we-keys" value="${escapeHtml((entry.keys || []).join(', '))}" placeholder="${tr("灵根, 筑基, 金丹")}" />
        </div>
      </div>

      <div class="field-row">
        <div class="field">
          <label>${tr("注入位置")}</label>
          <select class="we-position">
            <option value="before_char" ${entry.position === 'before_char' ? 'selected' : ''}>${tr("角色设定之前（推荐）")}</option>
            <option value="after_char" ${entry.position === 'after_char' ? 'selected' : ''}>${tr("角色设定之后")}</option>
            <option value="before_history" ${entry.position === 'before_history' ? 'selected' : ''}>${tr("历史对话之前")}</option>
            <option value="after_history" ${entry.position === 'after_history' ? 'selected' : ''}>${tr("近期对话之后（强提醒）")}</option>
          </select>
        </div>
        <div class="field">
          <label>${tr("优先级（越大越先注入）")}</label>
          <input type="number" class="we-order" value="${Number.isFinite(Number(entry.order)) ? entry.order : 100}" />
        </div>
      </div>

      <div class="field">
        <label>${tr("词条设定内容")}</label>
        <textarea class="we-content" rows="3" placeholder="${tr("写下该词条被触发时注入给模型的世界观资料…")}">${escapeHtml(entry.content || '')}</textarea>
      </div>
    </div>
  `;
}

/**
 * 样式 B 弹窗包装（把共享工作台面板以居中弹窗展示）
 */
export function renderPanelModal({ title, bodyHtml }) {
  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${escapeHtml(title)}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;
}

/**
 * 创建平行分支弹窗
 */
/**
 * 导出位置选择弹窗：可选格式、可直接输入路径、可点选子文件夹逐级进入。
 */
export function renderExportDirModal({
  mode = 'card',
  cardId = '',
  cardName = '',
  format = 'png',
  dir = '',
  parent = '',
  dirs = [],
  truncated = false,
  defaultDir = '',
  error = ''
}) {
  const isAll = mode === 'all';
  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${isAll ? tr("全部角色卡另存为") : tr("角色卡另存为")}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>

      <div class="modal-body" style="display:flex;flex-direction:column;gap:10px;">
        <small>${tr("当前窗口未开放系统另存为，可在此指定保存位置。同名文件会自动编号。")}</small>
        <div class="field">
          <label for="export-name">${tr("文件名（自动添加扩展名）")}</label>
          <input id="export-name" value="${escapeHtml(cardName)}" maxlength="180" />
        </div>
        ${isAll ? `<small>${tr("ZIP 压缩包（全部 PNG 角色卡）")}</small>` : `
          <div class="field">
            <label for="export-format-select">${tr("保存类型")}</label>
            <select id="export-format-select">
              <option value="png">${tr("PNG 角色卡")}</option>
              <option value="json" ${format === 'json' ? 'selected' : ''}>${tr("JSON 角色卡")}</option>
              <option value="zip" ${format === 'zip' ? 'selected' : ''}>ZIP（PNG + JSON）</option>
            </select>
          </div>`}

        <div class="field">
          <label for="export-dir-input">${tr("保存位置")}</label>
          <div style="display:flex;align-items:center;gap:8px;">
            <input type="text" id="export-dir-input" style="flex:1;min-width:0;" value="${escapeHtml(dir)}" placeholder="${tr("例如：D:\\导出\\角色卡")}" />
            <button class="btn-xs btn-outline" data-action="export-dir-select">${tr("全选路径")}</button>
          </div>
        </div>

        ${error ? `<small role="alert" style="color:#e06c75;">${escapeHtml(error)}</small>` : ''}

        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn-xs btn-outline" data-action="export-dir-go">${tr("转到该目录")}</button>
          <button class="btn-xs btn-outline" data-action="export-dir-up" ${parent ? '' : 'disabled'}>${tr("⬆ 上一级")}</button>
          <button class="btn-xs btn-outline" data-action="export-dir-default">${tr("回到默认目录")}</button>
        </div>

        <div class="panel-card" style="max-height:240px;overflow:auto;">
          ${dirs.length
            ? dirs.map(d => `
                <button class="btn-xs btn-outline" style="display:block;width:100%;text-align:left;margin-bottom:4px;"
                  data-action="export-dir-enter" data-value="${escapeHtml(d.path)}">📁 ${escapeHtml(d.name)}</button>
              `).join('')
            : `<small>${tr("这个文件夹里没有子文件夹，可以直接导出到当前位置。")}</small>`}
          ${truncated ? `<small>${tr("子文件夹太多，只显示前 500 个；可以直接在上方输入完整路径。")}</small>` : ''}
        </div>
      </div>

      <div class="modal-foot" style="justify-content:space-between;">
        <small id="export-dir-preview" style="min-width:0;overflow-wrap:anywhere;flex:1;user-select:text;">${tr("保存至：{0}", escapeHtml(dir || tr("（未选择）")))}</small>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
          <button class="btn-primary" data-action="export-dir-confirm" data-id="${escapeHtml(cardId)}" data-value="${isAll ? 'all' : 'card'}">${tr("保存")}</button>
        </div>
      </div>
    </div>
  `;
}

export function renderBranchModal({ floorIndex, defaultTitle, isUserFloor }) {
  return `
    <div class="modal-dialog narrow" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>🌿 ${isUserFloor ? tr("编辑此轮为新分支") : tr("从这里创建平行分支")}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">✕</button>
      </div>
      <div class="modal-body">
        <small>
          ${isUserFloor
            ? tr("将复制该发言之前的全部剧情到新分支，并把这条发言放进新分支输入框，原存档完全保留。")
            : tr("将复制截至本条回复的全部剧情到新分支，你可以放心尝试不同剧情走向，原存档不受任何影响。")}
        </small>
        <div class="field">
          <label>${tr("新分支名称")}</label>
          <input type="text" id="branch-title-input" value="${escapeHtml(defaultTitle)}" maxlength="48" />
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
        <button class="btn-primary" data-action="branch-confirm" data-index="${floorIndex}">${tr("创建分支")}</button>
      </div>
    </div>
  `;
}

/**
 * 删除楼层弹窗（支持删除单条 或 删除此楼及之后）
 */
export function renderDeleteMessageModal({ messageId, floorNumber }) {
  return `
    <div class="modal-dialog narrow" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${tr("删除第 #{0} 楼？", floorNumber)}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">✕</button>
      </div>
      <div class="modal-body">
        <small>${tr("你可以只移除这一条消息，或者像经典酒馆 一样「回退并删除此楼及之后的所有楼层」。删除不可撤销，建议重要剧情先创建分支。")}</small>
      </div>
      <div class="modal-foot" style="justify-content:space-between;">
        <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
        <div style="display:flex;gap:8px;">
          <button class="btn-outline" data-action="delete-msg-confirm" data-id="${escapeHtml(messageId)}" data-truncate="0">${tr("仅删本条")}</button>
          <button class="btn-danger" data-action="delete-msg-confirm" data-id="${escapeHtml(messageId)}" data-truncate="1">${tr("删本条及之后")}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 正则清洗与美化规则编辑器弹窗（带实时试跑预览）
 */
export function renderRegexEditorModal({ rule, scope = 'global', cardId = '', testSample = '', testResult = null }) {
  const r = rule || {
    scriptName: '',
    findRegex: '',
    replaceString: '',
    placement: [2],
    disabled: false,
    markdownOnly: true,
    promptOnly: false,
    minDepth: null,
    maxDepth: null,
    substituteRegex: 0
  };
  const isNew = !r.id;
  const runMode = r.promptOnly && !r.markdownOnly
    ? 'prompt'
    : (r.markdownOnly && !r.promptOnly ? 'display' : 'both');
  const pArr = Array.isArray(r.placement) ? r.placement : [2];
  const targetRole = pArr.includes(0) || (pArr.includes(1) && pArr.includes(2))
    ? 'all'
    : (pArr.includes(1) ? 'user' : 'assistant');

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${tr("✨ {0}{1}正则规则", isNew ? tr("新建") : tr("编辑"), scope === 'card' ? tr("角色卡") : tr("全局"))}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>

      <div class="modal-body" id="regex-editor-form">
        <div class="field-row">
          <div class="field">
            <label>${tr("规则名称 *")}</label>
            <input type="text" id="rx-name" value="${escapeHtml(r.scriptName || '')}" placeholder="${tr("例如：隐藏旧楼层状态代码")}" maxlength="100" />
          </div>
          <label style="display:flex;align-items:center;gap:8px;margin-top:22px;cursor:pointer;">
            <input type="checkbox" id="rx-enabled" ${!r.disabled ? 'checked' : ''} style="width:auto;" />
            <span>${tr("启用这条规则")}</span>
          </label>
        </div>

        <div class="field-row">
          <div class="field">
            <label>${tr("生效范围")}</label>
            <select id="rx-mode">
              <option value="display" ${runMode === 'display' ? 'selected' : ''}>${tr("仅界面美化（不影响发给模型）")}</option>
              <option value="prompt" ${runMode === 'prompt' ? 'selected' : ''}>${tr("仅发前清洗（清理旧数据省字数）")}</option>
              <option value="both" ${runMode === 'both' ? 'selected' : ''}>${tr("双向生效（显示与发前都替换）")}</option>
            </select>
          </div>
          <div class="field">
            <label>${tr("作用消息对象")}</label>
            <select id="rx-role">
              <option value="assistant" ${targetRole === 'assistant' ? 'selected' : ''}>${tr("仅 AI / 角色回复")}</option>
              <option value="user" ${targetRole === 'user' ? 'selected' : ''}>${tr("仅玩家发言")}</option>
              <option value="all" ${targetRole === 'all' ? 'selected' : ''}>${tr("全部消息")}</option>
            </select>
          </div>
        </div>

        <div class="field-row">
          <div class="field">
            <label>${tr("最小楼层深度（留空不限；例如填 6 表示只处理 6 楼前旧消息）")}</label>
            <input type="number" id="rx-min-depth" min="0" max="999" value="${r.minDepth ?? ''}" placeholder="${tr("留空表示包括最新楼层")}" />
          </div>
          <div class="field">
            <label>${tr("最大楼层深度（可选，留空不限）")}</label>
            <input type="number" id="rx-max-depth" min="0" max="999" value="${r.maxDepth ?? ''}" placeholder="${tr("留空表示无上限")}" />
          </div>
        </div>

        <div class="field">
          <label>${tr("查找表达式（支持 /pattern/flags 或直接填正则表达式）")}</label>
          <input type="text" id="rx-find" value="${escapeHtml(r.findRegex || '')}" style="font-family:var(--font-mono);" placeholder="/<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>/gm" />
        </div>

        <div class="field">
          <label>${tr("替换为（支持 {{match}} / $1 / $2；留空表示直接删除匹配内容）")}</label>
          <textarea id="rx-replace" rows="5" style="font-family:var(--font-mono);font-size:12px;">${escapeHtml(r.replaceString || '')}</textarea>
        </div>

        <div class="panel-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:13px;">${tr("试跑测试（不改动存档）")}</strong>
            <button class="btn-xs btn-soft" data-action="regex-test">${tr("▶ 测试效果")}</button>
          </div>
          <textarea id="rx-test-sample" rows="3" placeholder="${tr("在这里粘贴一小段文字来预览替换效果…")}">${escapeHtml(testSample)}</textarea>
          ${testResult ? `
            <div style="font-size:12px;color:${testResult.ok ? (testResult.matched ? 'var(--ok)' : 'var(--warn)') : 'var(--danger)'};">
              ${testResult.ok
                ? (testResult.matched ? tr("✓ 已命中，替换结果预览：") : tr("⚠️ 未命中任何内容（请检查表达式或大小写）"))
                : tr("✗ 语法错误：{0}", escapeHtml(testResult.error))}
            </div>
            <pre style="margin:0;padding:8px;border-radius:8px;background:rgba(0,0,0,0.3);font-size:12px;max-height:140px;overflow:auto;white-space:pre-wrap;">${escapeHtml(testResult.output || '')}</pre>
          ` : ''}
        </div>
      </div>

      <div class="modal-foot" style="justify-content:space-between;">
        <div>
          ${!isNew ? `<button class="btn-xs btn-danger" data-action="regex-delete" data-scope="${scope}" data-id="${escapeHtml(r.id)}" data-card-id="${escapeHtml(cardId)}">${tr("删除规则")}</button>` : ''}
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
          <button class="btn-primary" data-action="regex-save" data-scope="${scope}" data-id="${escapeHtml(r.id || '')}" data-card-id="${escapeHtml(cardId)}">${tr("保存规则")}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 进度存档仓库弹窗（/存档 & /读取存档）
 */
export function renderSaveSlotsModal({ saves = [], activeChat = null, query = '' }) {
  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? saves.filter(s => `${s.title} ${s.cardName} ${s.groupName} ${s.summary}`.toLowerCase().includes(q))
    : saves;

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${tr("📚 进度存档仓库（/存档 · /读取存档）")}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>
      <div class="modal-body">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:space-between;">
          <input type="search" id="save-slot-filter" value="${escapeHtml(query)}" placeholder="${tr("搜索存档标题、角色名或剧情关键词…")}" style="flex:1;min-width:200px;" data-input="save-slot-filter" />
          ${activeChat ? `<button class="btn-sm btn-primary" data-action="run-save-slot">${tr("💾 为当前对话存档")}</button>` : ''}
        </div>
        <small>${tr("每个存档会完整记录剧情前情摘要、角色变量（MVU）状态、世界书设置与作者注释；点击「读档重开」会开启一段全新轻量对话，响应极快且不污染原线。")}</small>

        ${filtered.length ? `
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${filtered.map(s => {
              const varCount = Object.keys(s.variables?.stat_data || s.variables || {}).length;
              const dateLabel = s.updatedAt ? new Date(s.updatedAt).toLocaleString(getLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
              return `
                <div class="panel-card">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
                    <div>
                      <strong>${escapeHtml(s.title)}</strong>
                      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
                        <span class="badge">${escapeHtml(s.groupName ? `👥 ${s.groupName}` : (s.cardName || tr("角色")))}</span>
                        <span class="badge">${tr("原第 {0} 楼", s.floorCount || 0)}</span>
                        ${varCount ? `<span class="badge">${tr("📊 {0} 项状态", varCount)}</span>` : ''}
                        ${dateLabel ? `<span class="badge">${escapeHtml(dateLabel)}</span>` : ''}
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;">
                      <button class="btn-xs btn-danger" data-action="save-delete" data-id="${escapeHtml(s.id)}">${tr("删除")}</button>
                      <button class="btn-xs btn-primary" data-action="save-load-slot" data-id="${escapeHtml(s.id)}">${tr("📂 读档重开")}</button>
                    </div>
                  </div>
                  <div style="font-size:12.5px;line-height:1.6;white-space:pre-wrap;color:var(--text-muted);">${escapeHtml(s.summary || tr("（无文字摘要）"))}</div>
                </div>
              `;
            }).join('')}
          </div>
        ` : `<div class="panel-card"><small>${q ? tr("没有匹配该关键词的存档。") : tr("还没有保存任何存档。可以在聊天框直接发送 `/存档 标题` 或点击右上角按钮创建。")}</small></div>`}
      </div>
      <div class="modal-foot">
        <button class="btn-outline" data-action="close-modal">${tr("关闭")}</button>
      </div>
    </div>
  `;
}

/**
 * 发前完整提示词透视弹窗（chat/prompt-preview）
 */
export function renderPromptPreviewModal({ preview, chat }) {
  const bd = preview?.breakdown || { totalChars: 0, estTokens: 0, historyCount: 0, sections: [] };
  const totalChars = Math.max(1, bd.totalChars || 1);
  const msgs = preview?.messages || [];

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${tr("🔍 发前提示词装配透视（{0}）", escapeHtml(chat?.title || tr("当前对话")))}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>
      <div class="modal-body">
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <span class="badge">${tr("总字符 {0}", bd.totalChars || 0)}</span>
          <span class="badge ok">${tr("估算上下文 ~{0} tokens", bd.estTokens || 0)}</span>
          <span class="badge">${tr("最大生成 {0} tokens", preview?.maxTokens || 4096)}</span>
          <span class="badge">${tr("纳入近期楼层 {0} 条", bd.historyCount || 0)}</span>
        </div>

        <div class="panel-card">
          <strong>${tr("各模块占比构成")}</strong>
          ${(bd.sections || []).map(sec => {
            const pct = Math.max(2, Math.round((sec.chars / totalChars) * 100));
            return `
              <div style="display:flex;flex-direction:column;gap:4px;">
                <div style="display:flex;justify-content:space-between;font-size:12px;">
                  <span>${escapeHtml(sec.label)}</span>
                  <span style="color:var(--text-muted);">${tr("{0} 字 ({1}%)", sec.chars, pct)}</span>
                </div>
                <div class="prompt-bar-track"><div class="prompt-bar-fill" style="width:${pct}%"></div></div>
              </div>
            `;
          }).join('')}
        </div>

        <details open class="panel-card">
          <summary style="cursor:pointer;font-weight:600;font-size:13px;">${tr("多轮结构化消息列表 ({0} 段)", msgs.length)}</summary>
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
            ${msgs.map((m, idx) => `
              <div class="lore-item">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="badge">${idx + 1}. ${escapeHtml(m.role)}</span>
                  <small>${tr("{0} 字", (m.content || '').length)}</small>
                </div>
                <pre style="margin:6px 0 0;white-space:pre-wrap;font-size:12px;line-height:1.55;max-height:200px;overflow:auto;">${escapeHtml(m.content || '')}</pre>
              </div>
            `).join('')}
          </div>
        </details>

        <details class="panel-card">
          <summary style="cursor:pointer;font-weight:600;font-size:13px;">${tr("平坦合并视图（供单文本桥接模式参考）")}</summary>
          <pre style="margin:8px 0 0;white-space:pre-wrap;font-size:12px;max-height:220px;overflow:auto;">[SYSTEM]\n${escapeHtml(preview?.flat?.system || '')}\n\n[PROMPT]\n${escapeHtml(preview?.flat?.prompt || '')}</pre>
        </details>
      </div>
      <div class="modal-foot">
        <button class="btn-outline" data-action="close-modal">${tr("关闭")}</button>
      </div>
    </div>
  `;
}

/**
 * 多角色群聊房间新建与编辑弹窗
 */
export function renderGroupEditorModal({ group, cards = [] }) {
  const isNew = !group?.id;
  const g = group || { name: '', description: '', memberIds: [], turnMode: 'sequential' };
  const selectedIds = new Set(g.memberIds || []);

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${isNew ? tr("👥 新建多角色群聊房间") : tr("👥 编辑群聊：{0}", escapeHtml(g.name))}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>
      <div class="modal-body">
        <div class="field-row">
          <div class="field">
            <label>${tr("群聊房间名称 *")}</label>
            <input type="text" id="grp-name" value="${escapeHtml(g.name || '')}" placeholder="${tr("例如：落雪客栈夜谈 / 剑宗议事堂")}" maxlength="60" />
          </div>
          <div class="field">
            <label>${tr("默认发言节奏")}</label>
            <select id="grp-turn-mode">
              <option value="sequential" ${g.turnMode !== 'random' ? 'selected' : ''}>${tr("顺序轮流接话（稳妥有序）")}</option>
              <option value="random" ${g.turnMode === 'random' ? 'selected' : ''}>${tr("随机抽位接话（自然有惊喜）")}</option>
            </select>
          </div>
        </div>

        <div class="field">
          <label>${tr("群聊场景背景与规则说明（选填）")}</label>
          <textarea id="grp-desc" rows="3" placeholder="${tr("说明大家此刻为什么聚在一起，或各自正在做什么…")}">${escapeHtml(g.description || '')}</textarea>
        </div>

        <div class="field">
          <label>${tr("选择加入房间的角色卡（至少勾选 2 位）")}</label>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;max-height:280px;overflow:auto;">
            ${cards.map(c => `
              <label class="panel-card" style="flex-direction:row;align-items:center;gap:8px;cursor:pointer;padding:8px 10px;">
                <input type="checkbox" class="grp-member-check" value="${escapeHtml(c.id)}" ${selectedIds.has(c.id) ? 'checked' : ''} style="width:auto;" />
                ${renderAvatarHtml(c)}
                <div style="min-width:0;flex:1;">
                  <strong style="display:block;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(c.name)}</strong>
                  <small>${escapeHtml((c.tags || []).slice(0, 2).join(' · ') || tr("角色卡"))}</small>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      </div>
      <div class="modal-foot" style="justify-content:space-between;">
        <div>
          ${!isNew ? `<button class="btn-xs btn-danger" data-action="group-delete" data-id="${escapeHtml(g.id)}">${tr("删除群聊房间")}</button>` : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
          <button class="btn-soft" data-action="group-save" data-id="${escapeHtml(g.id || '')}">${tr("保存房间")}</button>
          <button class="btn-primary" data-action="group-save-and-start" data-id="${escapeHtml(g.id || '')}">${tr("保存并开始群聊")}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * 剧情配图提示词编辑确认弹窗（支持临时切换 MiniMax 国内/国际站、模型与比例）
 */
export function renderImagePromptModal({ messageId, prompt = '', media = {} }) {
  const provider = media.imageProvider || 'minimax-cn';
  const model = media.imageModel || 'image-01';
  const ratio = media.imageAspectRatio || '16:9';

  return `
    <div class="modal-dialog narrow" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${tr("🎨 为本楼剧情生成插画")}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">✕</button>
      </div>
      <div class="modal-body">
        <small>${tr("点击「开始生成配图」才会向已配置的平台发送 1 次请求。支持 MiniMax 原生国内站 / 国际站或 OpenAI 兼容端点。")}</small>
        <div class="field-row">
          <div class="field">
            <label>${tr("生图通道")}</label>
            <select id="img-modal-provider">
              <option value="minimax-cn" ${provider === 'minimax-cn' ? 'selected' : ''}>${tr("MiniMax 国内站 (minimaxi.com)")}</option>
              <option value="minimax-global" ${provider === 'minimax-global' ? 'selected' : ''}>${tr("MiniMax 国际站 (minimax.io)")}</option>
              <option value="openai" ${provider === 'openai' ? 'selected' : ''}>${tr("自定义 OpenAI 兼容")}</option>
            </select>
          </div>
          <div class="field">
            <label>${tr("画幅比例")}</label>
            <select id="img-modal-ratio">
              ${['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'].map(r => `<option value="${r}" ${ratio === r ? 'selected' : ''}>${r}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field">
          <label>${tr("生图模型")}</label>
          <input type="text" list="mm-img-modal-models" id="img-modal-model" value="${escapeHtml(model)}" />
          <datalist id="mm-img-modal-models">
            <option value="image-01"></option>
            <option value="image-01-live"></option>
            <option value="MiniMax-H3-Image"></option>
            <option value="MiniMax-H3-Image-Highspeed"></option>
            <option value="dall-e-3"></option>
          </datalist>
        </div>
        <div class="field">
          <label>${tr("画面描述词（Prompt）")}</label>
          <textarea id="img-gen-prompt" rows="4" placeholder="${tr("例如：anime style, warm lantern light inside a snowy wooden inn, detailed atmosphere")}">${escapeHtml(prompt)}</textarea>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
        <button class="btn-primary" data-action="media-image-confirm" data-id="${escapeHtml(messageId)}">${tr("开始生成配图")}</button>
      </div>
    </div>
  `;
}

/**
 * MiniMax 海螺视频生成确认弹窗（支持文生视频 & 选择本楼配图作为首帧图生视频）
 */
export function renderVideoPromptModal({
  messageId,
  prompt = '',
  media = {},
  existingImages = [],
  selectedFirstFrame = ''
}) {
  const provider = media.videoProvider || 'minimax-cn';
  const model = media.videoModel || 'MiniMax-Hailuo-2.3-Fast';
  const duration = Number(media.videoDuration) === 10 ? 10 : 6;
  const resolution = media.videoResolution === '1080P' ? '1080P' : '768P';

  return `
    <div class="modal-dialog narrow" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${tr("🎬 生成 MiniMax 海螺剧情视频")}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">✕</button>
      </div>
      <div class="modal-body">
        <small>${tr("视频任务会在后台异步生成（通常需要 30～120 秒）并自动下载成永久 MP4 保存在本地，不会受 9 小时官方链接过期影响。")}</small>
        <div class="field-row">
          <div class="field">
            <label>${tr("MiniMax 站点")}</label>
            <select id="vid-modal-provider">
              <option value="minimax-cn" ${provider === 'minimax-cn' ? 'selected' : ''}>${tr("MiniMax 国内站 (minimaxi.com)")}</option>
              <option value="minimax-global" ${provider === 'minimax-global' ? 'selected' : ''}>${tr("MiniMax 国际站 (minimax.io)")}</option>
            </select>
          </div>
          <div class="field">
            <label>${tr("海螺视频模型")}</label>
            <input type="text" list="mm-vid-modal-models" id="vid-modal-model" value="${escapeHtml(model)}" />
            <datalist id="mm-vid-modal-models">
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
            <label>${tr("时长")}</label>
            <select id="vid-modal-duration">
              <option value="6" ${duration === 6 ? 'selected' : ''}>${tr("6 秒")}</option>
              <option value="10" ${duration === 10 ? 'selected' : ''}>${tr("10 秒（768P）")}</option>
            </select>
          </div>
          <div class="field">
            <label>${tr("清晰度")}</label>
            <select id="vid-modal-resolution">
              <option value="768P" ${resolution === '768P' ? 'selected' : ''}>768P</option>
              <option value="1080P" ${resolution === '1080P' ? 'selected' : ''}>${tr("1080P（6 秒）")}</option>
            </select>
          </div>
        </div>
        ${existingImages.length ? `
          <div class="field">
            <label>${tr("首帧图生视频（可选，使用本楼已生成的插画开拍）")}</label>
            <select id="vid-modal-first-frame">
              <option value="">${tr("纯文字生成视频（不使用首帧图片）")}</option>
              ${existingImages.map((img, i) => `
                <option value="${escapeHtml(img.filename)}" ${selectedFirstFrame === img.filename ? 'selected' : ''}>
                  ${tr("使用配图 #{0}：{1}", i + 1, escapeHtml((img.prompt || img.filename).slice(0, 36)))}
                </option>
              `).join('')}
            </select>
          </div>
        ` : '<input type="hidden" id="vid-modal-first-frame" value="" />'}
        <div class="field">
          <label>${tr("镜头与动作描述词（Prompt）")}</label>
          <textarea id="vid-gen-prompt" rows="4" placeholder="${tr("描述角色的动作神态、运镜与光影变化（支持 [推镜]/[环绕] 等海螺运镜指令）")}">${escapeHtml(prompt)}</textarea>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
        <button class="btn-primary" data-action="media-video-confirm" data-id="${escapeHtml(messageId)}">${tr("🎬 提交生成视频")}</button>
      </div>
    </div>
  `;
}

/**
 * DIY 自定义安全沙盒小挂件编辑器弹窗
 */
export function renderWidgetEditorModal({ widget }) {
  const isNew = !widget?.id;
  const w = widget || { name: '', icon: '🧩', enabled: true, html: '' };
  const sampleSnippet = `<style>
  body { color: #e2e8f0; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  button { background: rgba(108,140,255,.22); border: 1px solid rgba(108,140,255,.45); color: #eef2ff; padding: 6px 10px; border-radius: 8px; cursor: pointer; }
</style>
<button onclick="fillInput('${tr("【动作】悄悄观察四周环境。")}')">${tr("👀 观察四周")}</button>
<button onclick="fillInput('${tr("【动作】检查随身行囊里的物品。")}')">${tr("🎒 检查行囊")}</button>
<div id="info" style="font-size:12px;opacity:.85;"></div>
<script>
  const who = (window.MVU_CONTEXT && window.MVU_CONTEXT.charName) || '${tr("角色")}';
  document.getElementById('info').textContent = '${tr("当前角色：")}' + who;
</script>`;

  return `
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <div class="modal-head">
        <h2>${isNew ? tr("🧩 新建 DIY 安全小挂件") : tr("🧩 编辑挂件：{0}", escapeHtml(w.name))}</h2>
        <button class="btn-xs btn-outline" data-action="close-modal">${tr("✕ 关闭")}</button>
      </div>
      <div class="modal-body">
        <small>${tr("所有挂件都在零外联沙盒内运行：支持自定义 HTML/CSS/JS，可读取")} <code>window.MVU_CONTEXT.variables</code>${tr("（只读），并通过")} <code>${tr("fillInput('文字')")}</code> ${tr("把动作填入你的输入框，绝无法访问网络或后台。")}</small>
        <div class="field-row">
          <div class="field">
            <label>${tr("挂件名称 *")}</label>
            <input type="text" id="wdg-name" value="${escapeHtml(w.name || '')}" placeholder="${tr("例如：快捷行动条 / 好感仪表盘")}" maxlength="60" />
          </div>
          <div class="field">
            <label>${tr("图标与启用状态")}</label>
            <div style="display:flex;gap:8px;align-items:center;">
              <input type="text" id="wdg-icon" value="${escapeHtml(w.icon || '🧩')}" maxlength="8" style="width:68px;text-align:center;" />
              <label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;">
                <input type="checkbox" id="wdg-enabled" ${w.enabled !== false ? 'checked' : ''} style="width:auto;" />
                ${tr("在挂件栏显示")}
              </label>
            </div>
          </div>
        </div>

        <div class="field">
          <label>${tr("HTML / CSS / JS 代码")}</label>
          <textarea id="wdg-html" rows="11" style="font-family:var(--font-mono);font-size:12px;" placeholder="${escapeHtml(sampleSnippet)}">${escapeHtml(w.html || sampleSnippet)}</textarea>
        </div>
      </div>
      <div class="modal-foot" style="justify-content:space-between;">
        <div>
          ${!isNew ? `<button class="btn-xs btn-danger" data-action="widget-delete" data-id="${escapeHtml(w.id)}">${tr("删除挂件")}</button>` : ''}
        </div>
        <div style="display:flex;gap:8px;">
          <button class="btn-outline" data-action="close-modal">${tr("取消")}</button>
          <button class="btn-primary" data-action="widget-save" data-id="${escapeHtml(w.id || '')}">${tr("保存挂件")}</button>
        </div>
      </div>
    </div>
  `;
}
