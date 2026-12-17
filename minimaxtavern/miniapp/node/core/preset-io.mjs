/**
 * core/preset-io.mjs
 * 社区对话补全预设（JSON）导入与导出适配器：
 * - 同时支持 MiniMaxTavern 原生导出预设与常见社区预设 JSON（prompts[] / prompt_order[] / temperature 等参数）
 */
import { DEFAULT_PROMPT_ORDER } from './prompt.mjs';

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function extractOrderedPrompts(raw) {
  const prompts = Array.isArray(raw.prompts) ? raw.prompts : [];
  if (!prompts.length) return { systemPrompt: '', postHistoryInstructions: '' };

  const byId = new Map();
  for (let i = 0; i < prompts.length; i++) {
    const p = prompts[i];
    if (!p || typeof p !== 'object') continue;
    const key = typeof p.identifier === 'string' && p.identifier ? p.identifier : `idx-${i}`;
    byId.set(key, p);
  }

  let orderedItems = [];
  if (Array.isArray(raw.prompt_order) && raw.prompt_order.length) {
    // Prefer the longest or latest character order table (commonly character_id 100001)
    let chosenOrder = null;
    for (const entry of raw.prompt_order) {
      if (Array.isArray(entry?.order) && entry.order.length >= (chosenOrder?.length || 0)) {
        chosenOrder = entry.order;
      } else if (entry && typeof entry.identifier === 'string') {
        orderedItems.push(entry);
      }
    }
    if (chosenOrder) orderedItems = chosenOrder;
  }

  const systemParts = [];
  const postHistoryParts = [];
  const seen = new Set();

  const pushPromptObj = (p, isEnabled) => {
    if (!p || !isEnabled || p.marker === true) return;
    const content = typeof p.content === 'string' ? p.content.trim() : '';
    if (!content) return;
    const idOrName = `${p.identifier || ''} ${p.name || ''}`;
    const isPostHistory =
      p.identifier === 'jailbreak' ||
      (p.injection_position === 1 && Number(p.injection_depth ?? 4) <= 1) ||
      /jailbreak|post[-_\s]?history|作者注释|后置/i.test(idOrName);
    if (isPostHistory) {
      postHistoryParts.push(content);
    } else {
      systemParts.push(content);
    }
  };

  if (orderedItems.length) {
    for (const slot of orderedItems) {
      const id = slot?.identifier;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const p = byId.get(id);
      const enabled = slot.enabled !== undefined ? Boolean(slot.enabled) : (p?.enabled !== false);
      pushPromptObj(p, enabled);
    }
  } else {
    for (const p of prompts) {
      pushPromptObj(p, p?.enabled !== false);
    }
  }

  return {
    systemPrompt: systemParts.join('\n\n').slice(0, 24000),
    postHistoryInstructions: postHistoryParts.join('\n\n').slice(0, 8000)
  };
}

/**
 * 解析导入的预设 JSON，转换为 MiniMaxTavern 预设对象。
 */
export function parseImportedPresetJson(rawInput, fallbackName = '导入的预设') {
  let obj = rawInput;
  if (typeof rawInput === 'string') {
    const cleaned = rawInput.replace(/^\uFEFF/, '').trim();
    if (!cleaned) throw new Error('预设文件内容为空');
    obj = JSON.parse(cleaned);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('预设文件必须是有效的 JSON 对象');
  }

  let systemPrompt = typeof obj.systemPrompt === 'string'
    ? obj.systemPrompt.slice(0, 24000)
    : (typeof obj.system_prompt === 'string' ? obj.system_prompt.slice(0, 24000) : '');
  let postHistoryInstructions = typeof obj.postHistoryInstructions === 'string'
    ? obj.postHistoryInstructions.slice(0, 8000)
    : (typeof obj.post_history_instructions === 'string' ? obj.post_history_instructions.slice(0, 8000) : '');

  if (Array.isArray(obj.prompts) && obj.prompts.length) {
    const extracted = extractOrderedPrompts(obj);
    if (extracted.systemPrompt) systemPrompt = extracted.systemPrompt;
    if (extracted.postHistoryInstructions) postHistoryInstructions = extracted.postHistoryInstructions;
  }

  if (!systemPrompt && !postHistoryInstructions && !Array.isArray(obj.prompts) && obj.temperature === undefined && obj.openai_max_tokens === undefined) {
    throw new Error('未识别到有效的预设提示词或模型参数字段');
  }

  const nameRaw = obj.name || obj.preset_name || fallbackName || '导入的预设';
  const name = String(nameRaw).trim().replace(/\.json$/i, '').slice(0, 80) || '导入的预设';

  const maxTokens = clampInt(
    obj.maxTokens ?? obj.openai_max_tokens ?? obj.max_tokens ?? obj.genamt,
    256,
    32768,
    4096
  );
  const maxContextChars = clampInt(
    obj.maxContextChars ?? obj.openai_max_context ?? obj.max_context ?? obj.max_length,
    8000,
    120000,
    48000
  );
  const temperature = clampNum(obj.temperature ?? obj.temp, 0, 2, 0.85);
  const topP = clampNum(obj.topP ?? obj.top_p, 0.05, 1, 0.95);
  const frequencyPenalty = clampNum(obj.frequencyPenalty ?? obj.frequency_penalty ?? obj.freq_pen, -2, 2, 0);
  const presencePenalty = clampNum(obj.presencePenalty ?? obj.presence_penalty ?? obj.pres_pen, -2, 2, 0);
  const shortModeScale = clampNum(obj.shortModeScale, 0.2, 0.9, 0.45);

  const order = Array.isArray(obj.promptOrder)
    ? obj.promptOrder.filter(x => DEFAULT_PROMPT_ORDER.includes(x))
    : [...DEFAULT_PROMPT_ORDER];

  return {
    name,
    description: typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 240)
      : '从社区/本地 JSON 导入的提示词预设',
    systemPrompt,
    postHistoryInstructions,
    promptOrder: order.length ? order : [...DEFAULT_PROMPT_ORDER],
    maxContextChars,
    maxTokens,
    temperature,
    topP,
    frequencyPenalty,
    presencePenalty,
    shortModeScale
  };
}

/**
 * 导出标准可移植预设 JSON。
 */
export function exportPresetToJson(preset) {
  return {
    format: 'minimaxtavern-preset-v1',
    name: preset.name,
    description: preset.description || '',
    systemPrompt: preset.systemPrompt || '',
    postHistoryInstructions: preset.postHistoryInstructions || '',
    promptOrder: Array.isArray(preset.promptOrder) ? preset.promptOrder : [...DEFAULT_PROMPT_ORDER],
    maxContextChars: preset.maxContextChars || 48000,
    maxTokens: preset.maxTokens || 4096,
    temperature: preset.temperature ?? 0.85,
    topP: preset.topP ?? 0.95,
    frequencyPenalty: preset.frequencyPenalty ?? 0,
    presencePenalty: preset.presencePenalty ?? 0,
    shortModeScale: preset.shortModeScale ?? 0.45
  };
}
