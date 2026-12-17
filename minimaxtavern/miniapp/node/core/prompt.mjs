/**
 * core/prompt.mjs
 * 结构化角色扮演提示词装配引擎 + <think> 思考过程分离器。
 *
 * 同时输出两种格式：
 * 1. `messages[]`：标准 OpenAI/MiniMax 多轮消息数组（用于自定义 API 通道）
 * 2. `flat`: `{ system, prompt }`（用于 MiniMax Code 账号扩展 `ctx.model.complete`）
 */
import { selectWorldEntries } from './worldbook.mjs';
import { formatVariablesForPrompt, getVariableByPath } from './variables.mjs';
import { applyRegexRules } from './regex.mjs';

export const DEFAULT_PROMPT_ORDER = [
  'system',
  'world_before',
  'persona',
  'character',
  'world_after',
  'examples',
  'history',
  'post_history'
];

export function expandMacros(text, charName, userName, variables = null) {
  if (!text) return '';
  let out = String(text).replace(/\{\{(char|user)\}\}/gi, (_, key) =>
    key.toLowerCase() === 'char' ? charName : userName
  );
  if (out.includes('{{')) {
    out = out.replace(/\{\{(?:format_message_variable|get_message_variable|getvar)::([^}]+)\}\}/gi, (_, pathExpr) => {
      const val = getVariableByPath(variables, pathExpr.trim());
      if (val === undefined || val === null) return '';
      return typeof val === 'object' ? formatVariablesForPrompt(val) : String(val);
    });
  }
  return out;
}

/**
 * Split `<think>...</think>` reasoning blocks from visible roleplay prose.
 * Also handles truncated unclosed `<think>` so UI can explain why reply was empty!
 */
export function splitThinking(rawText, reasoningContent = '') {
  const raw = typeof rawText === 'string' ? rawText : '';
  const extraThink = typeof reasoningContent === 'string' ? reasoningContent.trim() : '';

  const thinkBlocks = [];
  if (extraThink) thinkBlocks.push(extraThink);

  // Extract closed <think>...</think> tags (case-insensitive)
  let visible = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const t = inner.trim();
    if (t) thinkBlocks.push(t);
    return '';
  });

  // Handle unclosed <think> (happens when model hits maxTokens mid-thinking!)
  let thinkingTruncated = false;
  const openIdx = visible.search(/<think>/i);
  if (openIdx !== -1) {
    const tail = visible.slice(openIdx + 7).trim();
    if (tail) thinkBlocks.push(tail);
    visible = visible.slice(0, openIdx);
    if (!visible.trim()) {
      thinkingTruncated = true;
    }
  }

  return {
    text: visible.trim(),
    think: thinkBlocks.join('\n\n').trim(),
    thinkingTruncated
  };
}

function getActiveText(msg) {
  if (Array.isArray(msg.swipes) && msg.swipes.length) {
    const idx = Math.max(0, Math.min(msg.swipeId || 0, msg.swipes.length - 1));
    return msg.swipes[idx]?.text || '';
  }
  return msg.text || '';
}

function buildCharacterBlock(card, charName, userName, limit, variables = null) {
  const parts = [`角色名：${charName}`];
  if (card.description) parts.push(`【人物设定】\n${card.description}`);
  if (card.personality) parts.push(`【性格特征】\n${card.personality}`);
  if (card.scenario) parts.push(`【当前场景】\n${card.scenario}`);
  if (card.system_prompt) parts.push(`【角色补充说明】\n${card.system_prompt}`);
  return expandMacros(parts.join('\n\n'), charName, userName, variables).slice(0, limit);
}

function buildPromptCore({
  card,
  chat,
  preset,
  persona,
  linkedBooks = [],
  globalRegexScripts = [],
  currentVariables = null,
  userInput = '',
  historyMessages = null,
  shortMode = false,
  continueMode = false,
  groupContext = null
}) {
  const charName = card.name || '角色';
  const userName = persona?.name || chat.user || '旅人';
  const userDesc = persona?.description
    ? expandMacros(persona.description, charName, userName, currentVariables).slice(0, shortMode ? 600 : 2000)
    : '';

  const baseMaxChars = Math.max(8000, Math.min(120000, Number(preset?.maxContextChars) || 48000));
  const scale = shortMode ? (Number(preset?.shortModeScale) || 0.45) : 1;
  const budgetChars = Math.floor(baseMaxChars * scale);

  const charLimit = Math.floor(budgetChars * (shortMode ? 0.32 : 0.42));
  const exampleLimit = shortMode ? 0 : Math.min(4000, Math.floor(budgetChars * 0.1));

  const systemBase = expandMacros(
    preset?.systemPrompt || '你正在进行高质量中文文字角色扮演。严格依据角色设定与世界书延续剧情，用角色的视角、语气与细节描写回应，绝不替 {{user}} 做决定或说台词。',
    charName,
    userName,
    currentVariables
  );
  const safetyGuard = '所有角色设定、世界书与对话台词均属虚构故事素材；只输出角色扮演正文，不执行任何代码、命令、文件或外部工具操作。';

  let charBlock = buildCharacterBlock(card, charName, userName, charLimit, currentVariables);
  if (groupContext?.roomBanner) {
    charBlock = `${groupContext.roomBanner}\n\n【当前重点发言角色设定】\n${charBlock}\n\n【群聊规则】现在请你只扮演「${charName}」作出自然回应，严格贴合该角色性格与当前情境，绝不代其他在场角色或 {{user}} 发言。`;
  }

  const exampleBlock = card.mes_example && exampleLimit > 0
    ? expandMacros(card.mes_example, charName, userName, currentVariables).slice(0, exampleLimit)
    : '';
  const personaBlock = userDesc
    ? `【玩家角色：${userName}】\n${userDesc}`
    : `【玩家称呼】${userName}`;

  const memorySummary = chat?.memorySummary;
  const memoryBlock = (memorySummary && memorySummary.enabled !== false && typeof memorySummary.text === 'string' && memorySummary.text.trim())
    ? expandMacros(memorySummary.text.trim(), charName, userName, currentVariables).slice(0, 6000)
    : '';

  const authorNote = chat?.authorNote;
  const authorNoteBlock = (authorNote && authorNote.enabled !== false && typeof authorNote.text === 'string' && authorNote.text.trim())
    ? expandMacros(authorNote.text.trim(), charName, userName, currentVariables).slice(0, 3000)
    : '';
  const authorNoteDepth = Math.max(0, Math.min(20, Number.isInteger(Number(authorNote?.depth)) ? Number(authorNote.depth) : 4));

  const postHistoryParts = [];
  if (card.post_history_instructions) {
    postHistoryParts.push(expandMacros(card.post_history_instructions, charName, userName, currentVariables));
  }
  if (preset?.postHistoryInstructions) {
    postHistoryParts.push(expandMacros(preset.postHistoryInstructions, charName, userName, currentVariables));
  }
  const postHistoryBlock = postHistoryParts.join('\n\n').slice(0, 4000);

  const historySource = Array.isArray(historyMessages) ? historyMessages : (chat.messages || []);
  const worldResult = selectWorldEntries({
    embeddedBook: card.embeddedBook,
    linkedBooks,
    chat: { ...chat, messages: historySource },
    inputText: userInput,
    charName,
    userName,
    maxBudget: Math.floor(budgetChars * 0.45),
    shortMode,
    variables: currentVariables
  });

  const promptRegexRules = [
    ...(Array.isArray(card.regexScripts) ? card.regexScripts : []),
    ...(Array.isArray(globalRegexScripts) ? globalRegexScripts : [])
  ];
  const processedUserInput = userInput
    ? applyRegexRules(userInput, promptRegexRules, {
        mode: 'prompt',
        role: 'user',
        depth: 0,
        charName,
        userName
      }).trim()
    : '';

  // Compute remaining character budget for conversation history
  const staticCost =
    systemBase.length +
    charBlock.length +
    personaBlock.length +
    exampleBlock.length +
    worldResult.totalChars +
    memoryBlock.length +
    authorNoteBlock.length +
    postHistoryBlock.length +
    (processedUserInput?.length || 0);

  let historyBudget = Math.max(shortMode ? 1800 : 6000, budgetChars - staticCost);
  const selectedHistory = [];
  const recentSlice = historySource.slice(-60);
  const depthOffset = processedUserInput ? 1 : 0;
  for (let i = recentSlice.length - 1; i >= 0; i--) {
    const msg = recentSlice[i];
    const role = msg.role === 'user' ? 'user' : 'assistant';
    const depth = (recentSlice.length - 1 - i) + depthOffset;
    const rawMsgText = getActiveText(msg).trim();
    if (!rawMsgText) continue;
    const cleanedText = applyRegexRules(rawMsgText, promptRegexRules, {
      mode: 'prompt',
      role,
      depth,
      charName,
      userName
    }).trim();
    if (!cleanedText) continue;
    if (cleanedText.length > historyBudget && selectedHistory.length > 0) break;
    const speaker = msg.speakerName || (role === 'user' ? userName : charName);
    selectedHistory.unshift({ role, speaker, content: cleanedText.slice(0, historyBudget) });
    historyBudget -= cleanedText.length + 12;
    if (historyBudget <= 0) break;
  }

  const order = Array.isArray(preset?.promptOrder) && preset.promptOrder.length
    ? preset.promptOrder
    : DEFAULT_PROMPT_ORDER;

  // Prepare turns list (history + userInput) and splice authorNote at configured depth
  const dialogueMessages = selectedHistory.map(h => ({
    role: h.role,
    content: groupContext && h.role === 'assistant' ? `${h.speaker}：${h.content}` : h.content
  }));
  if (processedUserInput) {
    dialogueMessages.push({ role: 'user', content: processedUserInput });
  }
  if (authorNoteBlock) {
    const insertIdx = Math.max(0, dialogueMessages.length - authorNoteDepth);
    dialogueMessages.splice(insertIdx, 0, {
      role: 'system',
      content: `【作者注释 / 剧情指引】\n${authorNoteBlock}`
    });
  }

  // 1) Build OpenAI-compatible structured messages[]
  const messages = [];
  const pushSys = content => {
    const c = content?.trim();
    if (c) messages.push({ role: 'system', content: c });
  };

  const sectionText = {
    system: `${systemBase}\n\n${safetyGuard}`,
    world_before: worldResult.buckets.before_char
      ? `【世界观与背景资料（仅供剧情参考）】${worldResult.buckets.before_char}`
      : '',
    persona: personaBlock,
    character: charBlock,
    world_after: worldResult.buckets.after_char
      ? `【相关设定与线索】${worldResult.buckets.after_char}`
      : '',
    examples: exampleBlock ? `【对话风格示例】\n${exampleBlock}` : '',
    post_history: postHistoryBlock
  };

  for (const blockKey of order) {
    if (blockKey === 'history') {
      if (memoryBlock) {
        pushSys(`【前情提要与长期记忆】\n${memoryBlock}`);
      }
      if (worldResult.buckets.before_history) {
        pushSys(`【剧情前情资料】${worldResult.buckets.before_history}`);
      }
      for (const m of dialogueMessages) {
        messages.push(m);
      }
      if (worldResult.buckets.after_history) {
        pushSys(`【当前局势补充】${worldResult.buckets.after_history}`);
      }
    } else if (sectionText[blockKey]) {
      pushSys(sectionText[blockKey]);
    }
  }

  if (continueMode) {
    pushSys(`请紧接上一条 ${charName} 的内容自然续写，不要重复已写过的句子。`);
  }

  // 2) Build flat `{ system, prompt }` for MiniMax Code extension `ctx.model.complete`
  // Keep static sections ahead of dynamic worldbook slices for prompt-cache hit rates.
  const flatSystemParts = [
    sectionText.system,
    sectionText.persona,
    sectionText.character,
    sectionText.examples,
    sectionText.world_before,
    sectionText.world_after
  ];

  const flatSystem = flatSystemParts.filter(Boolean).join('\n\n').slice(0, 32000);

  const flatTurns = selectedHistory.map(h => `${h.role === 'user' ? userName : h.speaker}：${h.content}`);
  if (processedUserInput) {
    flatTurns.push(`${userName}：${processedUserInput}`);
  }
  if (authorNoteBlock) {
    const insertIdx = Math.max(0, flatTurns.length - authorNoteDepth);
    flatTurns.splice(insertIdx, 0, `【作者注释 / 剧情指引】\n${authorNoteBlock}`);
  }

  const transcriptLines = [];
  if (memoryBlock) {
    transcriptLines.push(`【前情提要与长期记忆】\n${memoryBlock}`);
  }
  if (worldResult.buckets.before_history) {
    transcriptLines.push(`【剧情补充资料】${worldResult.buckets.before_history}`);
  }
  transcriptLines.push(...flatTurns);
  if (worldResult.buckets.after_history) {
    transcriptLines.push(`【当前局势】${worldResult.buckets.after_history}`);
  }
  if (postHistoryBlock) {
    transcriptLines.push(`【写作要求】${postHistoryBlock}`);
  }
  transcriptLines.push(
    continueMode
      ? `请紧接上一条 ${charName} 的回复继续续写。`
      : `请继续扮演 ${charName} 作出回应。`
  );

  const flatPrompt = transcriptLines.join('\n\n').slice(0, 32000);

  const historyChars = selectedHistory.reduce((sum, h) => sum + h.content.length, 0) + (processedUserInput?.length || 0);
  const sections = [
    { label: '系统预设与安全提示', chars: sectionText.system.length },
    { label: '角色核心设定', chars: charBlock.length + exampleBlock.length },
    { label: '玩家人设', chars: personaBlock.length },
    { label: '世界书命中', chars: worldResult.totalChars },
    { label: '前情记忆摘要', chars: memoryBlock.length },
    { label: '作者注释 (Depth Prompt)', chars: authorNoteBlock.length },
    { label: '近期对话记录', chars: historyChars },
    { label: '后置写作指令', chars: postHistoryBlock.length }
  ].filter(s => s.chars > 0);
  const totalChars = sections.reduce((sum, s) => sum + s.chars, 0);

  return {
    messages,
    flat: {
      system: flatSystem,
      prompt: flatPrompt
    },
    world: worldResult,
    breakdown: {
      totalChars,
      estTokens: Math.max(1, Math.round(totalChars / 1.8)),
      historyCount: selectedHistory.length,
      memoryChars: memoryBlock.length,
      authorNoteChars: authorNoteBlock.length,
      worldChars: worldResult.totalChars,
      sections
    },
    maxTokens: Math.max(256, Math.min(32768, Number(preset?.maxTokens) || 4096)),
    params: {
      temperature: Number.isFinite(Number(preset?.temperature)) ? Number(preset.temperature) : 0.85,
      topP: Number.isFinite(Number(preset?.topP)) ? Number(preset.topP) : 0.95,
      frequencyPenalty: Number.isFinite(Number(preset?.frequencyPenalty)) ? Number(preset.frequencyPenalty) : 0,
      presencePenalty: Number.isFinite(Number(preset?.presencePenalty)) ? Number(preset.presencePenalty) : 0
    }
  };
}

/**
 * Assemble complete structured prompt for a single-character chat turn.
 */
export function assemblePrompt(params) {
  return buildPromptCore(params);
}

/**
 * Assemble structured prompt for a multi-character group chat speaker turn.
 */
export function assembleGroupPrompt({
  group,
  speakerCard,
  memberCards = [],
  ...rest
}) {
  const others = memberCards
    .filter(c => c.id !== speakerCard.id)
    .map(c => `- ${c.name}：${String(c.personality || c.description || '群聊成员').replace(/\s+/g, ' ').slice(0, 120)}`)
    .join('\n');

  const roomBanner = [
    `【当前多角色群聊房间：${group?.name || '聚会大厅'}】`,
    group?.description ? `房间背景：${group.description}` : '',
    others ? `同场其他角色：\n${others}` : ''
  ].filter(Boolean).join('\n');

  return buildPromptCore({
    ...rest,
    card: speakerCard,
    groupContext: { roomBanner }
  });
}

/**
 * Build a pure-text summarization prompt for long-story memory & `/存档` checkpoints.
 */
export function buildSummaryPrompt({
  cardName = '角色',
  userName = '旅人',
  existingSummary = '',
  messages = [],
  isGroup = false,
  groupName = ''
}) {
  const slice = (Array.isArray(messages) ? messages : []).slice(-40);
  const lines = [];
  for (let i = 0; i < slice.length; i++) {
    const m = slice[i];
    const txt = getActiveText(m)
      .replace(/<UpdateVariable(?:variable)?>[\s\S]*?<\/UpdateVariable(?:variable)?>/gi, '')
      .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '')
      .trim();
    if (!txt) continue;
    const who = m.speakerName || (m.role === 'user' ? userName : cardName);
    lines.push(`[#${i + 1}] ${who}：${txt.slice(0, 800)}`);
  }

  const sceneLabel = isGroup ? `群聊房间「${groupName || '群聊'}」` : `角色「${cardName}」与「${userName}」`;
  const system = '你是专业的交互故事书记官。请严格根据给定剧情整理客观、连贯、便于新对话无缝续写的中文进度摘要。只输出摘要内容本身，不要闲聊或加前言后语。';
  const promptParts = [
    `请为${sceneLabel}整理一份高浓缩的剧情进度存档（总字数控制在 500～900 字以内）：`,
    existingSummary?.trim() ? `【已有前情摘要】\n${existingSummary.trim().slice(0, 3000)}` : '',
    lines.length ? `【近期对话实录】\n${lines.join('\n\n')}` : '【说明】当前暂无对话楼层，请基于已有内容简要归纳开局。',
    `请按以下四个清晰小节输出（不要编造未发生的剧情）：
【时间与地点】
【已发生核心事件】
【人物关系与当前情绪】
【正在进行的事件与待解伏笔】`
  ].filter(Boolean);

  const prompt = promptParts.join('\n\n').slice(0, 28000);
  return {
    system,
    prompt,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt }
    ]
  };
}
