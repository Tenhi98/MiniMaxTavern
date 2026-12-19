/**
 * tavern.mjs
 * MiniMaxTavern 核心业务控制器：
 * 统筹角色卡工坊、多开场白、可编辑世界书、提示词预设、玩家人设、Swipe / 编辑 / 分支与双通道推理。
 */
import { serviceError } from './locales/errors.mjs';
import { forLanguage } from './locales/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createStore, createMessageRecord, getActiveSwipe } from './storage/store.mjs';
import {
  buildCardModel,
  parseImportedCardBuffer,
  exportCardToCCv2,
  exportCardToPNG,
  summarizeCard
} from './core/card.mjs';
import { selectWorldEntries, validateChatWorldPrefs, DEFAULT_WORLD_BUDGET } from './core/worldbook.mjs';
import { assemblePrompt, assembleGroupPrompt, buildSummaryPrompt, expandMacros } from './core/prompt.mjs';
import { createHostModelCatalog } from './core/host-models.mjs';
import { parseImportedPresetJson, exportPresetToJson } from './core/preset-io.mjs';
import { createZip } from './core/zip.mjs';
import { applyVariableUpdatesFromText, getEffectiveChatVariables } from './core/variables.mjs';
import { normalizeRegexList, normalizeRegexScript, testRegexRule } from './core/regex.mjs';
import { completeWithCustomApi, testCustomApiProfile } from './providers/openai-compatible.mjs';
import {
  synthesizeCloudSpeech,
  generateSceneImage,
  submitMiniMaxVideoTask,
  queryMiniMaxVideoTask,
  downloadMiniMaxVideoFile
} from './providers/media.mjs';

const NODE_DIR = fileURLToPath(new URL('.', import.meta.url));
const MAX_LISTED_DIRS = 500;
const SAMPLES_DIR = path.join(NODE_DIR, 'samples');

export function createTavern(dataRoot, bridge, options = {}) {
  const store = createStore(dataRoot);
  const tr = (source, ...args) => forLanguage(store.getSettingsRaw().language)(source, ...args);

  // A language change must not rename the player partway through a story.
  function chatPersona(chat, settings) {
    const persona = store.findPersona(chat.personaId || settings.activePersonaId);
    if (persona?.id === 'persona-default' && ['Traveler', '旅人'].includes(persona.name) &&
        ['Traveler', '旅人'].includes(chat.user)) {
      return { ...persona, name: chat.user };
    }
    return persona;
  }

  const hostCatalog = createHostModelCatalog({ configPath: options.hostConfigPath });

  let activeGeneration = null; // { controller, chatId, startedAt }
  const videoJobs = new Map(); // jobId -> { id, taskId, ... }

  function getLinkedBooksForChat(card, chat) {
    const allBooks = store.getWorldbooks();
    const disabled = new Set(chat?.world?.disabledBookIds || []);
    const extra = new Set(chat?.world?.extraBookIds || []);
    const linked = new Set(card?.linkedWorldbookIds || []);

    return allBooks.filter(wb => {
      if (disabled.has(wb.id)) return false;
      return wb.global || linked.has(wb.id) || extra.has(wb.id);
    });
  }

  function buildFullState() {
    return {
      cards: store.getCards().map(summarizeCard),
      chats: store.getChatIndex().map(c => c.messageCount ? c : { ...c, excerpt: tr('新故事') }),
      worldbooks: store.getWorldbooks(),
      presets: store.getPresets(),
      personas: store.getPersonas(),
      regexScripts: store.getRegexScripts(),
      saves: store.getSaves(),
      groups: store.getGroups(),
      widgets: store.getWidgets(),
      settings: store.getPublicSettings(),
      migrationReport: store.migrationReport
    };
  }

  function getStatus() {
    const settings = store.getSettingsRaw();
    const activeProfile = store.getActiveApiProfile();
    const bridgeStatus = bridge
      ? bridge.status()
      : {
          online: false,
          model: '',
          sessionModel: '',
          bridgeVersion: 0,
          supportsModelSwitch: false,
          legacyBridgeWarning: false,
          legacyModelSwitchWarning: false,
          failed: false,
          busy: false,
          stage: 'idle',
          activeJobModel: ''
        };
    const bridgeModel = settings.bridgeModel || 'follow-session';
    const hostModels = hostCatalog.list({
      sessionModel: bridgeStatus.sessionModel || bridgeStatus.model,
      savedModel: bridgeModel !== 'follow-session' ? bridgeModel : ''
    });
    const effectiveBridgeModel = bridgeModel !== 'follow-session'
      ? bridgeModel
      : (bridgeStatus.sessionModel || bridgeStatus.model || '');

    return {
      bridge: bridgeStatus.failReason
        ? { ...bridgeStatus, failReason: serviceError(settings.language, bridgeStatus.failReason) }
        : bridgeStatus,
      hostModels,
      bridgeModel,
      effectiveBridgeModel,
      activeProvider: settings.activeProvider,
      activeApiProfile: activeProfile
        ? {
            id: activeProfile.id,
            name: activeProfile.name,
            model: activeProfile.model,
            baseUrl: activeProfile.baseUrl,
            hasApiKey: Boolean(activeProfile.apiKey),
            stream: activeProfile.stream !== false
          }
        : null,
      generating: Boolean(activeGeneration)
    };
  }

  function createOpeningMessagePayload(card, chosenOpening, userName) {
    const baseVars = card.initVars ? structuredClone(card.initVars) : null;
    const preferRaw = Boolean(card.regexScripts?.length || card.initVars || card.openingsMeta?.hasRichMarkup);
    const rawOpening = preferRaw
      ? (chosenOpening?.rawText || chosenOpening?.text || '')
      : (chosenOpening?.text || '');
    const expanded = rawOpening ? expandMacros(rawOpening, card.name, userName, baseVars) : '';
    const applied = expanded ? applyVariableUpdatesFromText(baseVars, expanded) : { variables: baseVars, changes: [] };
    return {
      baseVariables: baseVars,
      text: expanded,
      variables: applied.variables,
      varChanges: applied.changes
    };
  }

  function createNewChatForCard(card, { openingIndex, personaId, title = '' } = {}) {
    const settings = store.getSettingsRaw();
    const persona = store.findPersona(personaId || settings.activePersonaId);
    const userName = persona?.name || tr('旅人');
    const options = card.openingsMeta?.options || [];

    let chosenOpening = null;
    if (options.length > 0) {
      if (Number.isInteger(openingIndex)) {
        chosenOpening = options.find(o => o.index === openingIndex) || options[0];
      } else {
        chosenOpening = options[0];
      }
    }

    const now = Date.now();
    const opening = createOpeningMessagePayload(card, chosenOpening, userName);
    const messages = [];
    if (opening.text) {
      messages.push(
        createMessageRecord('assistant', opening.text, {
          variables: opening.variables,
          varChanges: opening.varChanges,
          createdAt: now
        })
      );
    }

    const defaultAuthorNote = card.depthPrompt?.prompt
      ? { text: card.depthPrompt.prompt, depth: card.depthPrompt.depth ?? 4, enabled: true }
      : { text: '', depth: 4, enabled: true };

    const chat = {
      id: randomUUID(),
      cardId: card.id,
      groupId: null,
      title: typeof title === 'string' ? title.trim().slice(0, 48) : '',
      parentId: null,
      personaId: persona.id,
      user: userName,
      openingIndex: chosenOpening?.index ?? 0,
      baseVariables: opening.baseVariables,
      authorNote: defaultAuthorNote,
      memorySummary: { text: '', updatedAt: 0, coveredFloors: 0, remindEvery: 16, enabled: true },
      scratchpad: '',
      world: {
        budget: DEFAULT_WORLD_BUDGET,
        modes: {},
        extraBookIds: [],
        disabledBookIds: []
      },
      messages,
      createdAt: now,
      updatedAt: now
    };
    store.saveChat(chat);
    return chat;
  }

  function createNewGroupChat(group, { personaId, title = '' } = {}) {
    const settings = store.getSettingsRaw();
    const persona = store.findPersona(personaId || settings.activePersonaId);
    const userName = persona?.name || tr('旅人');
    const memberCards = group.memberIds.map(id => store.getCards().find(c => c.id === id)).filter(Boolean);
    if (!memberCards.length) {
      throw new Error('群聊成员对应的角色卡不存在');
    }

    const firstSpeaker = memberCards[0];
    const now = Date.now();
    const firstIntro = group.description
      ? tr("【群聊场景 · {0}】\n{1}", group.name, group.description)
      : (firstSpeaker.first_mes ? expandMacros(firstSpeaker.first_mes, firstSpeaker.name, userName) : tr("「欢迎来到 {0}。」", group.name));

    const chat = {
      id: randomUUID(),
      cardId: firstSpeaker.id,
      groupId: group.id,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 48) : group.name,
      parentId: null,
      personaId: persona.id,
      user: userName,
      openingIndex: 0,
      baseVariables: null,
      authorNote: { text: '', depth: 4, enabled: true },
      memorySummary: { text: '', updatedAt: 0, coveredFloors: 0, remindEvery: 16, enabled: true },
      scratchpad: '',
      world: {
        budget: DEFAULT_WORLD_BUDGET,
        modes: {},
        extraBookIds: [],
        disabledBookIds: []
      },
      messages: [
        createMessageRecord('assistant', firstIntro, {
          speakerCardId: firstSpeaker.id,
          speakerName: firstSpeaker.name,
          createdAt: now
        })
      ],
      createdAt: now,
      updatedAt: now
    };
    store.saveChat(chat);
    return chat;
  }

  function decorateChat(chat) {
    const card = store.getCards().find(c => c.id === chat.cardId) || null;
    const group = chat.groupId ? (store.getGroups().find(g => g.id === chat.groupId) || null) : null;
    const groupMembers = group
      ? group.memberIds.map(id => store.getCards().find(c => c.id === id)).filter(Boolean).map(summarizeCard)
      : [];
    const mem = chat.memorySummary || { text: '', updatedAt: 0, coveredFloors: 0, remindEvery: 16, enabled: true };
    const remindEvery = Number.isInteger(mem.remindEvery) ? mem.remindEvery : 16;
    const coveredFloors = Number.isInteger(mem.coveredFloors) ? mem.coveredFloors : 0;
    const msgCount = chat.messages?.length || 0;
    const needsSummaryReminder = remindEvery > 0 && msgCount >= remindEvery && (msgCount - coveredFloors) >= remindEvery;
    const chatSaves = store.getSaves().filter(s =>
      group ? s.groupId === group.id : s.cardId === chat.cardId
    );

    return {
      ...chat,
      openings: card?.openingsMeta?.options || [],
      hasMultipleOpenings: (card?.openingsMeta?.options?.length || 0) > 1,
      menuNotes: card?.openingsMeta?.menuNotes || '',
      cardRegexScripts: card?.regexScripts || [],
      cardInitVars: card?.initVars || null,
      cardEnableSandboxHtml: card?.enableSandboxHtml !== false,
      currentVariables: getEffectiveChatVariables(chat, card),
      group,
      groupMembers,
      needsSummaryReminder,
      chatSaves
    };
  }

  function abortGeneration() {
    if (!activeGeneration) return { aborted: false };
    activeGeneration.aborted = true;
    activeGeneration.controller.abort();
    if (activeGeneration.provider !== 'custom-api') {
      void bridge?.cancel?.();
    }
    return { aborted: true };
  }

  async function runOneShotTextInference({ system, prompt, messages, maxTokens = 1600, signal }) {
    const settings = store.getSettingsRaw();
    if (settings.activeProvider === 'custom-api') {
      const profile = store.getActiveApiProfile();
      if (!profile) throw new Error('尚未配置自定义 API，请先在「通道/样式」中添加');
      const res = await completeWithCustomApi({
        profile: { ...profile, stream: false },
        messages,
        maxTokens,
        params: { temperature: 0.4, topP: 0.9 },
        signal
      });
      return res.text;
    }
    if (!bridge) throw new Error('账号连接桥未初始化');
    const chosen = settings.bridgeModel || 'follow-session';
    const followSession = !chosen || chosen === 'follow-session';
    const res = await bridge.send(
      {
        system,
        prompt,
        targetModel: followSession ? '' : chosen,
        maxTokens,
        timeoutMs: (settings.bridgeTimeoutSec || 120) * 1000
      },
      { signal }
    );
    return res.text;
  }

  /**
   * Unified generation runner supporting send / regenerate / continue / group-turn across BOTH providers.
   * Calls `onEvent(type, data)` for SSE streaming.
   */
  async function generateTurn(body, onEvent = () => {}) {
    if (activeGeneration) {
      throw new Error('正在生成上一条回复，请等待完成或点击停止');
    }

    const mode = ['send', 'regenerate', 'continue', 'group-turn'].includes(body?.mode) ? body.mode : 'send';
    const chat = store.loadChat(body?.chatId || body?.id);
    const group = chat.groupId ? (store.getGroups().find(g => g.id === chat.groupId) || null) : null;
    const memberCards = group
      ? group.memberIds.map(id => store.getCards().find(c => c.id === id)).filter(Boolean)
      : [];
    const baseCard = store.findCard(chat.cardId);

    const settings = store.getSettingsRaw();
    const preset = store.findPreset(body?.presetId || settings.activePresetId);
    const persona = chatPersona(chat, settings);
    const provider = ['account-bridge', 'custom-api'].includes(body?.provider)
      ? body.provider
      : settings.activeProvider;
    const shortMode = body?.short === true;

    if (Number.isInteger(body?.rev) && body.rev !== chat.messages.length) {
      throw new Error('对话内容已被其他操作更新，请刷新当前故事后再试');
    }

    let userInput = '';
    let historyForPrompt = chat.messages;
    let targetRegenMsg = null;

    if (mode === 'send') {
      if (typeof body?.text !== 'string' || !body.text.trim() || body.text.length > 8000) {
        throw new Error('请输入 1 至 8000 字的对话内容');
      }
      userInput = body.text.trim();
    } else if (mode === 'regenerate') {
      const last = chat.messages[chat.messages.length - 1];
      if (!last) throw new Error('当前对话尚无内容可供重新生成');
      if (last.role === 'assistant') {
        targetRegenMsg = last;
        historyForPrompt = chat.messages.slice(0, -1);
      } else {
        historyForPrompt = chat.messages;
      }
    } else if (mode === 'continue') {
      const last = chat.messages[chat.messages.length - 1];
      if (!last || last.role !== 'assistant') {
        throw new Error('只有角色回复之后才能点击续写');
      }
      historyForPrompt = chat.messages;
    } else if (mode === 'group-turn') {
      if (!group) throw new Error('仅多角色群聊支持点选角色下一位发言');
      historyForPrompt = chat.messages;
    }

    // Resolve speaker card (for group chats, pick target member or rotate sequential/random)
    let speakerCard = baseCard;
    let nextSpeakerIdx = group?.lastSpeakerIdx ?? -1;
    if (group) {
      if (!memberCards.length) throw new Error('群聊成员对应的角色卡已被移除，请编辑群成员');
      const requestedSpeaker = body?.speakerCardId
        ? memberCards.find(c => c.id === body.speakerCardId)
        : null;
      if (requestedSpeaker) {
        speakerCard = requestedSpeaker;
        nextSpeakerIdx = memberCards.findIndex(c => c.id === speakerCard.id);
      } else if (mode === 'regenerate' || mode === 'continue') {
        const refMsg = targetRegenMsg || chat.messages[chat.messages.length - 1];
        const prevSpeaker = refMsg?.speakerCardId
          ? memberCards.find(c => c.id === refMsg.speakerCardId)
          : null;
        speakerCard = prevSpeaker || memberCards[0];
        nextSpeakerIdx = memberCards.findIndex(c => c.id === speakerCard.id);
      } else if (group.turnMode === 'random') {
        const lastAssistant = [...historyForPrompt].reverse().find(m => m.role === 'assistant');
        const pool = memberCards.length > 1 && lastAssistant?.speakerCardId
          ? memberCards.filter(c => c.id !== lastAssistant.speakerCardId)
          : memberCards;
        speakerCard = pool[Math.floor(Math.random() * pool.length)];
        nextSpeakerIdx = memberCards.findIndex(c => c.id === speakerCard.id);
      } else {
        const prevIdx = Number.isInteger(group.lastSpeakerIdx) ? group.lastSpeakerIdx : -1;
        nextSpeakerIdx = (prevIdx + 1) % memberCards.length;
        speakerCard = memberCards[nextSpeakerIdx] || memberCards[0];
      }
    }

    const linkedBooks = getLinkedBooksForChat(speakerCard, chat);
    const prevVars = getEffectiveChatVariables({ ...chat, messages: historyForPrompt }, speakerCard);
    const assembled = group
      ? assembleGroupPrompt({
          language: settings.language,
          group,
          speakerCard,
          memberCards,
          chat,
          preset,
          persona,
          linkedBooks,
          globalRegexScripts: store.getRegexScripts(),
          currentVariables: prevVars,
          userInput,
          historyMessages: historyForPrompt,
          shortMode,
          continueMode: mode === 'continue'
        })
      : assemblePrompt({
          language: settings.language,
          card: speakerCard,
          chat,
          preset,
          persona,
          linkedBooks,
          globalRegexScripts: store.getRegexScripts(),
          currentVariables: prevVars,
          userInput,
          historyMessages: historyForPrompt,
          shortMode,
          continueMode: mode === 'continue'
        });

    const activeProfile = provider === 'custom-api' ? store.getActiveApiProfile() : null;
    if (provider === 'custom-api' && !activeProfile) {
      throw new Error('尚未配置自定义 API，请在「通道设置」中添加');
    }
    const requestedBridgeModel = (typeof body?.targetModel === 'string' && body.targetModel.trim())
      ? body.targetModel.trim()
      : (settings.bridgeModel || 'follow-session');
    const followSession = !requestedBridgeModel || requestedBridgeModel === 'follow-session';
    const resolvedModel = provider === 'custom-api'
      ? (activeProfile?.model || '')
      : (followSession ? (bridge?.status()?.model || '') : requestedBridgeModel);

    const controller = new AbortController();
    const genCtx = { controller, chatId: chat.id, provider, aborted: false, startedAt: Date.now() };
    activeGeneration = genCtx;
    onEvent('start', {
      chatId: chat.id,
      mode,
      provider,
      model: resolvedModel,
      maxTokens: assembled.maxTokens,
      worldCount: assembled.world.used.length
    });

    try {
      let result;
      try {
        if (provider === 'custom-api') {
          result = await completeWithCustomApi({
            profile: activeProfile,
            messages: assembled.messages,
            maxTokens: assembled.maxTokens,
            params: assembled.params,
            signal: controller.signal,
            onDelta: delta => onEvent('delta', delta)
          });
        } else {
          if (!bridge) throw new Error('账号桥接服务未初始化');
          result = await bridge.send(
            {
              system: assembled.flat.system,
              prompt: assembled.flat.prompt,
              targetModel: followSession ? '' : requestedBridgeModel,
              expectedModel: followSession ? (body?.expectedModel || undefined) : undefined,
              maxTokens: assembled.maxTokens,
              timeoutMs: (settings.bridgeTimeoutSec || 120) * 1000
            },
            {
              signal: controller.signal,
              onStage: (stage, model) => onEvent('stage', { stage, model })
            }
          );
        }
      } catch (err) {
        if (genCtx.aborted || controller.signal.aborted || err?.message === '已手动停止生成') {
          onEvent('stopped', { message: serviceError(settings.language, '已停止本次生成，草稿已保留') });
          return { stopped: true };
        }
        throw err;
      }

      // Reload latest chat just in case, verify revision untouched
      const freshChat = store.loadChat(chat.id);
      const now = Date.now();
      const varApplied = applyVariableUpdatesFromText(prevVars, result.text);
      const swipeEntry = {
        text: result.text,
        think: result.think || '',
        model: result.model || '',
        provider: result.provider || provider,
        usage: result.usage || null,
        lore: assembled.world.used,
        variables: varApplied.variables,
        varChanges: varApplied.changes,
        images: [],
        short: shortMode,
        createdAt: now
      };
      const speakerMeta = group
        ? { ...swipeEntry, speakerCardId: speakerCard.id, speakerName: speakerCard.name }
        : swipeEntry;

      if (mode === 'send') {
        freshChat.messages.push(
          createMessageRecord('user', userInput, { createdAt: now - 1 }),
          createMessageRecord('assistant', swipeEntry.text, speakerMeta)
        );
      } else if (mode === 'group-turn') {
        freshChat.messages.push(createMessageRecord('assistant', swipeEntry.text, speakerMeta));
      } else if (mode === 'regenerate') {
        if (targetRegenMsg) {
          const msg = freshChat.messages.find(m => m.id === targetRegenMsg.id);
          if (msg) {
            if (group) {
              msg.speakerCardId = speakerCard.id;
              msg.speakerName = speakerCard.name;
            }
            msg.swipes.push(swipeEntry);
            msg.swipeId = msg.swipes.length - 1;
            msg.updatedAt = now;
          }
        } else {
          freshChat.messages.push(createMessageRecord('assistant', swipeEntry.text, speakerMeta));
        }
      } else if (mode === 'continue') {
        const last = freshChat.messages[freshChat.messages.length - 1];
        if (last && last.role === 'assistant') {
          const cur = getActiveSwipe(last);
          const mergedText = cur.text + (cur.text.endsWith('\n') ? '' : '\n\n') + swipeEntry.text;
          const mergedThink = [cur.think, swipeEntry.think].filter(Boolean).join('\n\n---\n\n');
          last.swipes.push({
            ...swipeEntry,
            text: mergedText,
            think: mergedThink
          });
          last.swipeId = last.swipes.length - 1;
          last.updatedAt = now;
        }
      }

      if (group && Number.isInteger(nextSpeakerIdx) && nextSpeakerIdx >= 0) {
        group.lastSpeakerIdx = nextSpeakerIdx;
        store.upsertGroup(group);
      }

      freshChat.updatedAt = now;
      store.saveChat(freshChat);

      const finalPayload = {
        ...buildFullState(),
        chat: decorateChat(freshChat),
        aborted: Boolean(result.aborted)
      };
      onEvent('done', finalPayload);
      return finalPayload;
    } finally {
      activeGeneration = null;
    }
  }

  /**
   * Handle standard JSON POST actions (`/api/<action>`).
   */
  async function handleAction(action, b = {}) {
    switch (action) {
      case 'status':
        return getStatus();

      case 'state':
        return buildFullState();

      case 'chat/abort':
        return abortGeneration();

      // ---------- Character Cards ----------
      case 'card/get':
        return { card: store.findCard(b.id) };

      case 'card/import': {
        const buf = Buffer.from(String(b.data || ''), 'base64');
        const { card, avatarBuffer } = parseImportedCardBuffer(buf);
        const existing = store.getCards().find(c => c.id === card.id);
        const savedCard = existing
          ? store.upsertCard({
              ...card,
              linkedWorldbookIds: existing.linkedWorldbookIds,
              enableSandboxHtml: existing.enableSandboxHtml !== false
            }, avatarBuffer)
          : store.upsertCard(card, avatarBuffer);
        const chat = b.createChat === false ? null : createNewChatForCard(savedCard);
        return { ...buildFullState(), card: savedCard, chat: chat ? decorateChat(chat) : null };
      }

      case 'card/demo': {
        const nameMap = {
          yunlan: 'yunlan.json',
          xingdeng: 'star.png',
          dengta: 'dengta.json'
        };
        const sample = Object.hasOwn(nameMap, b.sample) ? b.sample : 'yunlan';
        const english = store.getSettingsRaw().language === 'en';
        const fileName = english ? sample + '.en.json' : nameMap[sample];
        const samplePath = path.join(SAMPLES_DIR, fileName);
        if (!fs.existsSync(samplePath)) throw new Error('内置示例角色卡未找到');
        let buf = fs.readFileSync(samplePath);
        if (english && sample === 'xingdeng') {
          const portrait = fs.readFileSync(path.join(SAMPLES_DIR, 'star.png'));
          buf = exportCardToPNG(parseImportedCardBuffer(buf).card, portrait);
        }
        const { card, avatarBuffer } = parseImportedCardBuffer(buf);
        const savedCard = store.upsertCard(card, avatarBuffer);
        const chat = createNewChatForCard(savedCard);
        return { ...buildFullState(), card: savedCard, chat: decorateChat(chat) };
      }

      case 'card/save': {
        const rawCard = b.card;
        if (!rawCard || typeof rawCard !== 'object') throw new Error('角色卡数据无效');
        const existing = rawCard.id ? store.getCards().find(c => c.id === rawCard.id) : null;
        let avatarBuf = null;
        if (typeof b.avatarBase64 === 'string' && b.avatarBase64.trim()) {
          avatarBuf = Buffer.from(b.avatarBase64.trim(), 'base64');
          if (avatarBuf.length > 10 * 1024 * 1024) throw new Error('角色头像不能超过 10 MB');
        }
        const normalized = buildCardModel(rawCard, {
          id: existing?.id,
          hasAvatar: Boolean(avatarBuf || existing?.hasAvatar),
          existing
        });
        const saved = store.upsertCard(normalized, avatarBuf);
        const chat = b.startChat ? createNewChatForCard(saved) : null;
        return { ...buildFullState(), card: saved, chat: chat ? decorateChat(chat) : null };
      }

      case 'card/delete':
        store.deleteCard(b.id);
        return buildFullState();

      case 'card/export-save': {
        const exported = exportCard(b.id, b.format);
        return { ok: true, ...saveExportFile(exported.filename, exported.bytes, b.dir, b.name) };
      }

      case 'card/export-all-save': {
        const exported = exportAllCards();
        return { ok: true, count: exported.count, ...saveExportFile(exported.filename, exported.bytes, b.dir, b.name) };
      }

      case 'fs/list-dirs':
        return listDirectories(b.dir);

      // ---------- Chats ----------
      case 'chat/new': {
        const card = store.findCard(b.cardId || b.id);
        const chat = createNewChatForCard(card, {
          openingIndex: b.openingIndex,
          personaId: b.personaId,
          title: b.title
        });
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/read': {
        const chat = store.loadChat(b.id);
        return { chat: decorateChat(chat) };
      }

      case 'chat/select-opening': {
        const chat = store.loadChat(b.id);
        if (chat.messages.length > 1) {
          throw new Error('对话已开始多轮，请新建故事或从第一条创建分支来更换开场白');
        }
        const card = store.findCard(chat.cardId);
        const options = card.openingsMeta?.options || [];
        const chosen = options.find(o => o.index === Number(b.openingIndex));
        if (!chosen) throw new Error('所选开场白不存在');
        const now = Date.now();
        const opening = createOpeningMessagePayload(card, chosen, chat.user);
        chat.openingIndex = chosen.index;
        chat.baseVariables = opening.baseVariables;
        chat.messages = [
          createMessageRecord('assistant', opening.text, {
            variables: opening.variables,
            varChanges: opening.varChanges,
            createdAt: now
          })
        ];
        chat.updatedAt = now;
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/rename': {
        const chat = store.loadChat(b.id);
        chat.title = typeof b.title === 'string' ? b.title.trim().slice(0, 48) : '';
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/delete':
        store.deleteChat(b.id);
        return buildFullState();

      case 'chat/branch': {
        const original = store.loadChat(b.id);
        if (Number.isInteger(b.rev) && original.messages.length !== b.rev) {
          throw new Error('原对话已更新，请重新打开后再创建分支');
        }
        const end = Number(b.end);
        if (!Number.isInteger(end) || end < 0 || end > original.messages.length) {
          throw new Error('分支截断位置无效');
        }
        const title = typeof b.title === 'string' ? b.title.trim() : '';
        if (!title || title.length > 48) throw new Error('请输入 1 至 48 字的分支名称');

        const now = Date.now();
        const forked = {
          id: randomUUID(),
          cardId: original.cardId,
          title,
          parentId: original.id,
          personaId: original.personaId,
          user: original.user,
          openingIndex: original.openingIndex || 0,
          baseVariables: original.baseVariables ? structuredClone(original.baseVariables) : null,
          world: structuredClone(original.world || { budget: DEFAULT_WORLD_BUDGET, modes: {} }),
          messages: structuredClone(original.messages.slice(0, end)),
          createdAt: now,
          updatedAt: now
        };
        store.saveChat(forked);
        return { ...buildFullState(), chat: decorateChat(forked) };
      }

      case 'chat/swipe': {
        const chat = store.loadChat(b.id);
        const msg = chat.messages.find(m => m.id === b.messageId);
        if (!msg) throw new Error('消息不存在');
        const nextIdx = Number(b.swipeId);
        if (!Number.isInteger(nextIdx) || nextIdx < 0 || nextIdx >= msg.swipes.length) {
          throw new Error('Swipe 索引无效');
        }
        msg.swipeId = nextIdx;
        msg.updatedAt = Date.now();
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/edit-message': {
        const chat = store.loadChat(b.id);
        const msgIdx = chat.messages.findIndex(m => m.id === b.messageId);
        if (msgIdx < 0) throw new Error('消息不存在');
        const msg = chat.messages[msgIdx];
        if (typeof b.text !== 'string' || !b.text.trim()) throw new Error('消息正文不能为空');
        const idx = Number.isInteger(b.swipeId) ? b.swipeId : (msg.swipeId || 0);
        if (!msg.swipes[idx]) throw new Error('要编辑的版本不存在');
        const editedText = b.text.trim().slice(0, 60000);
        msg.swipes[idx].text = editedText;
        const card = store.getCards().find(c => c.id === chat.cardId) || null;
        const prevVars = getEffectiveChatVariables({ ...chat, messages: chat.messages.slice(0, msgIdx) }, card);
        const applied = applyVariableUpdatesFromText(prevVars, editedText);
        msg.swipes[idx].variables = applied.variables;
        msg.swipes[idx].varChanges = applied.changes;
        msg.updatedAt = Date.now();
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/delete-message': {
        const chat = store.loadChat(b.id);
        const idx = chat.messages.findIndex(m => m.id === b.messageId);
        if (idx < 0) throw new Error('消息不存在');
        if (b.truncateAfter) {
          chat.messages = chat.messages.slice(0, idx);
        } else {
          chat.messages.splice(idx, 1);
        }
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/set-persona': {
        const chat = store.loadChat(b.id);
        const persona = store.findPersona(b.personaId);
        chat.personaId = persona.id;
        chat.user = persona.name;
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/world-preview': {
        const chat = store.loadChat(b.id);
        const card = store.findCard(chat.cardId);
        const settings = store.getSettingsRaw();
        const persona = chatPersona(chat, settings);
        const tempChat = b.prefs ? { ...chat, world: validateChatWorldPrefs(b.prefs) } : chat;
        const linkedBooks = getLinkedBooksForChat(card, tempChat);
        const world = selectWorldEntries({
          language: settings.language,
          embeddedBook: card.embeddedBook,
          linkedBooks,
          chat: tempChat,
          inputText: String(b.text || '').trim().slice(0, 8000),
          charName: card.name || tr('角色'),
          userName: persona?.name || tempChat.user || tr('旅人'),
          variables: getEffectiveChatVariables(tempChat, card)
        });
        return {
          ...world,
          revision: chat.messages.length,
          activeBookIds: linkedBooks.map(x => x.id)
        };
      }

      case 'chat/world-save': {
        const chat = store.loadChat(b.id);
        chat.world = validateChatWorldPrefs(b.prefs);
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      // ---------- Variables & Sandbox Compatibility ----------
      case 'chat/vars-save': {
        const chat = store.loadChat(b.id);
        const card = store.getCards().find(c => c.id === chat.cardId) || null;
        const rawVars = b.variables;
        if (!rawVars || typeof rawVars !== 'object' || Array.isArray(rawVars)) {
          throw new Error('变量数据必须是有效的 JSON 对象');
        }
        const rawStr = JSON.stringify(rawVars);
        if (/"(?:__proto__|constructor|prototype)"\s*:/.test(rawStr)) {
          throw new Error('变量包含不允许的保留键名');
        }
        const current = getEffectiveChatVariables(chat, card) || { stat_data: {} };
        const normalized = ('stat_data' in rawVars && rawVars.stat_data && typeof rawVars.stat_data === 'object' && !Array.isArray(rawVars.stat_data))
          ? { ...current, ...structuredClone(rawVars) }
          : { ...current, stat_data: structuredClone(rawVars) };

        const now = Date.now();
        if (chat.messages.length > 0) {
          const lastMsg = chat.messages[chat.messages.length - 1];
          const swipeIdx = Math.max(0, Math.min(lastMsg.swipeId || 0, (lastMsg.swipes?.length || 1) - 1));
          if (lastMsg.swipes?.[swipeIdx]) {
            lastMsg.swipes[swipeIdx].variables = normalized;
            lastMsg.updatedAt = now;
          }
        } else {
          chat.baseVariables = normalized;
        }
        chat.updatedAt = now;
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/vars-reset': {
        const chat = store.loadChat(b.id);
        const card = store.findCard(chat.cardId);
        const baseVars = card.initVars ? structuredClone(card.initVars) : null;
        chat.baseVariables = baseVars;
        const now = Date.now();
        if (chat.messages.length > 0) {
          const lastMsg = chat.messages[chat.messages.length - 1];
          const swipeIdx = Math.max(0, Math.min(lastMsg.swipeId || 0, (lastMsg.swipes?.length || 1) - 1));
          if (lastMsg.swipes?.[swipeIdx]) {
            if (chat.messages.length === 1) {
              const applied = applyVariableUpdatesFromText(baseVars, lastMsg.swipes[swipeIdx].text);
              lastMsg.swipes[swipeIdx].variables = applied.variables;
              lastMsg.swipes[swipeIdx].varChanges = applied.changes;
            } else {
              lastMsg.swipes[swipeIdx].variables = baseVars;
              lastMsg.swipes[swipeIdx].varChanges = [];
            }
            lastMsg.updatedAt = now;
          }
        }
        chat.updatedAt = now;
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'card/set-sandbox': {
        const card = store.findCard(b.cardId || b.id);
        card.enableSandboxHtml = Boolean(b.enabled);
        card.updatedAt = Date.now();
        store.upsertCard(card);
        return {
          ...buildFullState(),
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'card/regex-save': {
        const card = store.findCard(b.cardId || b.id);
        card.regexScripts ||= [];
        const raw = b.rule || b;
        const existing = raw?.id ? card.regexScripts.find(r => r.id === raw.id) : null;
        const merged = existing && raw?.findRegex === undefined ? { ...existing, ...raw } : raw;
        const rule = normalizeRegexScript(merged, card.regexScripts.length);
        if (existing) {
          card.regexScripts[card.regexScripts.findIndex(r => r.id === rule.id)] = rule;
        } else {
          card.regexScripts.push(rule);
        }
        card.updatedAt = Date.now();
        store.upsertCard(card);
        return {
          ...buildFullState(),
          rule,
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'card/regex-delete': {
        const card = store.findCard(b.cardId || b.id);
        const before = (card.regexScripts || []).length;
        card.regexScripts = (card.regexScripts || []).filter(r => r.id !== b.ruleId);
        if (card.regexScripts.length === before) throw new Error('卡片规则不存在');
        card.updatedAt = Date.now();
        store.upsertCard(card);
        return {
          ...buildFullState(),
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'card/regex-import': {
        const card = store.findCard(b.cardId || b.id);
        card.regexScripts ||= [];
        const incoming = normalizeRegexList(b.rules);
        const seen = new Set(card.regexScripts.map(r => `${r.scriptName}\0${r.findRegex}`));
        let importedCount = 0;
        for (const item of incoming) {
          if (card.regexScripts.length >= 128) break;
          const k = `${item.scriptName}\0${item.findRegex}`;
          if (seen.has(k)) continue;
          if (card.regexScripts.some(r => r.id === item.id)) {
            item.id = `rx-${card.regexScripts.length}-${randomUUID().slice(0, 8)}`;
          }
          seen.add(k);
          card.regexScripts.push(item);
          importedCount++;
        }
        if (importedCount > 0) {
          card.updatedAt = Date.now();
          store.upsertCard(card);
        }
        return {
          ...buildFullState(),
          importedCount,
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'regex/save': {
        const rule = store.upsertRegexScript(b.rule || b);
        return {
          ...buildFullState(),
          rule,
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'regex/delete': {
        store.deleteRegexScript(b.ruleId || b.id);
        return {
          ...buildFullState(),
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'regex/import': {
        const { added } = store.importRegexScripts(b.rules);
        return {
          ...buildFullState(),
          importedCount: added,
          chat: b.chatId ? decorateChat(store.loadChat(b.chatId)) : null
        };
      }

      case 'regex/test': {
        const result = testRegexRule(b.rule, b.sample, {
          charName: b.charName || tr('角色'),
          userName: b.userName || tr('旅人')
        });
        if (result.error) result.error = serviceError(store.getSettingsRaw().language, result.error);
        return result;
      }

      // ---------- Worldbooks ----------
      case 'worldbook/save': {
        const book = store.upsertWorldbook(b.worldbook || b);
        return { ...buildFullState(), worldbook: book };
      }

      case 'worldbook/delete':
        store.deleteWorldbook(b.id);
        return buildFullState();

      // ---------- Presets ----------
      case 'preset/save': {
        const preset = store.upsertPreset(b.preset || b);
        if (b.activate) {
          store.updateSettings({ activePresetId: preset.id });
        }
        return { ...buildFullState(), preset };
      }

      case 'preset/delete':
        store.deletePreset(b.id);
        return buildFullState();

      case 'preset/import': {
        const parsed = parseImportedPresetJson(b.preset || b.data, b.filename || tr("导入的预设"));
        const preset = store.upsertPreset(parsed);
        if (b.activate !== false) {
          store.updateSettings({ activePresetId: preset.id });
        }
        return { ...buildFullState(), preset };
      }

      // ---------- Long-Story Memory, Author Note, Prompt Preview & Save Slots ----------
      case 'chat/memory-save': {
        const chat = store.loadChat(b.id);
        if (b.memorySummary && typeof b.memorySummary === 'object') {
          const prev = chat.memorySummary || { text: '', updatedAt: 0, coveredFloors: 0, remindEvery: 16, enabled: true };
          chat.memorySummary = {
            text: typeof b.memorySummary.text === 'string' ? b.memorySummary.text.slice(0, 8000) : prev.text,
            updatedAt: Date.now(),
            coveredFloors: Number.isInteger(b.memorySummary.coveredFloors) ? b.memorySummary.coveredFloors : prev.coveredFloors,
            remindEvery: Number.isInteger(Number(b.memorySummary.remindEvery))
              ? Math.max(0, Math.min(200, Number(b.memorySummary.remindEvery)))
              : prev.remindEvery,
            enabled: b.memorySummary.enabled !== undefined ? Boolean(b.memorySummary.enabled) : (prev.enabled !== false)
          };
        }
        if (b.authorNote && typeof b.authorNote === 'object') {
          const prev = chat.authorNote || { text: '', depth: 4, enabled: true };
          chat.authorNote = {
            text: typeof b.authorNote.text === 'string' ? b.authorNote.text.slice(0, 4000) : prev.text,
            depth: Number.isInteger(Number(b.authorNote.depth))
              ? Math.max(0, Math.min(20, Number(b.authorNote.depth)))
              : prev.depth,
            enabled: b.authorNote.enabled !== undefined ? Boolean(b.authorNote.enabled) : (prev.enabled !== false)
          };
        }
        if (typeof b.scratchpad === 'string') {
          chat.scratchpad = b.scratchpad.slice(0, 12000);
        }
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/prompt-preview': {
        const chat = store.loadChat(b.id);
        const settings = store.getSettingsRaw();
        const preset = store.findPreset(b.presetId || settings.activePresetId);
        const persona = chatPersona(chat, settings);
        const group = chat.groupId ? (store.getGroups().find(g => g.id === chat.groupId) || null) : null;
        const memberCards = group
          ? group.memberIds.map(id => store.getCards().find(c => c.id === id)).filter(Boolean)
          : [];
        const speakerCard = (group && b.speakerCardId)
          ? (memberCards.find(c => c.id === b.speakerCardId) || store.findCard(chat.cardId))
          : store.findCard(chat.cardId);
        const currentVars = getEffectiveChatVariables(chat, speakerCard);
        const assembled = group
          ? assembleGroupPrompt({
              language: settings.language,
              group,
              speakerCard,
              memberCards,
              chat,
              preset,
              persona,
              linkedBooks: getLinkedBooksForChat(speakerCard, chat),
              globalRegexScripts: store.getRegexScripts(),
              currentVariables: currentVars,
              userInput: String(b.text || '').trim().slice(0, 8000),
              shortMode: b.short === true
            })
          : assemblePrompt({
              language: settings.language,
              card: speakerCard,
              chat,
              preset,
              persona,
              linkedBooks: getLinkedBooksForChat(speakerCard, chat),
              globalRegexScripts: store.getRegexScripts(),
              currentVariables: currentVars,
              userInput: String(b.text || '').trim().slice(0, 8000),
              shortMode: b.short === true
            });
        return {
          breakdown: assembled.breakdown,
          maxTokens: assembled.maxTokens,
          flat: assembled.flat,
          messages: assembled.messages
        };
      }

      case 'chat/summarize': {
        const chat = store.loadChat(b.id);
        const card = store.findCard(chat.cardId);
        const group = chat.groupId ? (store.getGroups().find(g => g.id === chat.groupId) || null) : null;
        const settings = store.getSettingsRaw();
        const persona = chatPersona(chat, settings);
        const sumPrompt = buildSummaryPrompt({
          language: settings.language,
          cardName: card.name,
          userName: persona?.name || chat.user || tr('旅人'),
          existingSummary: chat.memorySummary?.text || '',
          messages: chat.messages,
          isGroup: Boolean(group),
          groupName: group?.name || ''
        });
        const summaryText = (await runOneShotTextInference({
          system: sumPrompt.system,
          prompt: sumPrompt.prompt,
          messages: sumPrompt.messages,
          maxTokens: 1600
        })).trim().slice(0, 8000);

        if (!summaryText) {
          throw new Error('模型未返回有效的剧情摘要，请重试');
        }

        const freshChat = store.loadChat(chat.id);
        const now = Date.now();
        const prevMem = freshChat.memorySummary || { remindEvery: 16, enabled: true };
        freshChat.memorySummary = {
          text: summaryText,
          updatedAt: now,
          coveredFloors: freshChat.messages.length,
          remindEvery: Number.isInteger(prevMem.remindEvery) ? prevMem.remindEvery : 16,
          enabled: prevMem.enabled !== false
        };
        freshChat.updatedAt = now;
        store.saveChat(freshChat);

        let saveSlot = null;
        if (b.createSaveSlot) {
          const curVars = getEffectiveChatVariables(freshChat, card);
          const lastMsg = freshChat.messages[freshChat.messages.length - 1];
          const lastText = lastMsg ? getActiveSwipe(lastMsg).text : '';
          const defaultTitle = group
            ? tr("{0} · 第{1}楼", group.name, freshChat.messages.length)
            : tr("{0} · 第{1}楼", card.name, freshChat.messages.length);
          saveSlot = store.upsertSave({
            title: typeof b.title === 'string' && b.title.trim() ? b.title.trim() : defaultTitle,
            cardId: card.id,
            cardName: card.name,
            groupId: group?.id || null,
            groupName: group?.name || '',
            sourceChatId: freshChat.id,
            personaId: freshChat.personaId,
            user: freshChat.user,
            floorCount: freshChat.messages.length,
            summary: summaryText,
            lastExcerpt: lastText.replace(/\s+/g, ' ').slice(0, 120),
            variables: curVars,
            world: freshChat.world,
            authorNote: freshChat.authorNote
          });
        }

        return {
          ...buildFullState(),
          chat: decorateChat(freshChat),
          summary: summaryText,
          saveSlot
        };
      }

      case 'save/create': {
        const chat = store.loadChat(b.chatId || b.id);
        const card = store.findCard(chat.cardId);
        const group = chat.groupId ? (store.getGroups().find(g => g.id === chat.groupId) || null) : null;
        const summary = typeof b.summary === 'string' && b.summary.trim()
          ? b.summary.trim()
          : (chat.memorySummary?.text || '');
        if (!summary) {
          throw new Error('当前对话尚无剧情摘要，请先点击「✨ 生成摘要」或填写摘要后再存档');
        }
        const curVars = getEffectiveChatVariables(chat, card);
        const lastMsg = chat.messages[chat.messages.length - 1];
        const lastText = lastMsg ? getActiveSwipe(lastMsg).text : '';
        const saveSlot = store.upsertSave({
          id: b.id && b.overwrite ? b.id : undefined,
          title: b.title || tr("{0} · 第{1}楼", group?.name || card.name, chat.messages.length),
          cardId: card.id,
          cardName: card.name,
          groupId: group?.id || null,
          groupName: group?.name || '',
          sourceChatId: chat.id,
          personaId: chat.personaId,
          user: chat.user,
          floorCount: chat.messages.length,
          summary,
          lastExcerpt: lastText.replace(/\s+/g, ' ').slice(0, 120),
          variables: curVars,
          world: chat.world,
          authorNote: chat.authorNote
        });
        return { ...buildFullState(), saveSlot };
      }

      case 'save/delete':
        store.deleteSave(b.id);
        return buildFullState();

      case 'save/load': {
        const allSaves = store.getSaves();
        let slot = null;
        if (b.id) {
          slot = store.findSave(b.id);
        } else {
          const query = String(b.query || '').trim();
          const scoped = allSaves.filter(s =>
            b.groupId ? s.groupId === b.groupId : (b.cardId ? s.cardId === b.cardId : true)
          );
          const pool = scoped.length ? scoped : allSaves;
          if (!query) {
            slot = pool[0] || null;
          } else if (/^\d+$/.test(query)) {
            slot = pool[Number(query) - 1] || allSaves[Number(query) - 1] || null;
          } else {
            const qLow = query.toLowerCase();
            slot = pool.find(s => s.title.toLowerCase() === qLow)
              || allSaves.find(s => s.title.toLowerCase() === qLow)
              || pool.find(s => s.title.toLowerCase().includes(qLow))
              || allSaves.find(s => s.title.toLowerCase().includes(qLow))
              || null;
          }
        }
        if (!slot) {
          throw new Error('未找到匹配的进度存档。请先输入 `/存档` 保存当前进度，或点击右上角查看存档列表。');
        }

        const card = store.findCard(slot.cardId);
        const group = slot.groupId ? (store.getGroups().find(g => g.id === slot.groupId) || null) : null;
        const settings = store.getSettingsRaw();
        const persona = store.findPersona(slot.personaId || settings.activePersonaId);
        const now = Date.now();
        const recap = [
          tr("【📂 已载入进度存档：{0}（继承自原第 {1} 楼）】", slot.title, slot.floorCount),
          '',
          slot.summary || tr("（无文字摘要）"),
          '',
          '---',
          tr("已为你开启一段轻量干净的新对话，完整继承当时的前情摘要与数值状态。可以直接继续输入你的下一步行动。")
        ].join('\n');

        const restoredVars = slot.variables ? structuredClone(slot.variables) : (card.initVars ? structuredClone(card.initVars) : null);
        const newChat = {
          id: randomUUID(),
          cardId: card.id,
          groupId: group?.id || null,
          title: tr("{0} · 续", slot.title),
          parentId: slot.sourceChatId || null,
          personaId: persona.id,
          user: slot.user || persona.name || tr('旅人'),
          openingIndex: 0,
          baseVariables: restoredVars,
          authorNote: slot.authorNote ? structuredClone(slot.authorNote) : { text: '', depth: 4, enabled: true },
          memorySummary: {
            text: slot.summary || '',
            updatedAt: now,
            coveredFloors: 0,
            remindEvery: 16,
            enabled: true
          },
          scratchpad: '',
          world: slot.world ? structuredClone(slot.world) : { budget: DEFAULT_WORLD_BUDGET, modes: {}, extraBookIds: [], disabledBookIds: [] },
          messages: [
            createMessageRecord('assistant', recap, {
              speakerCardId: group ? card.id : '',
              speakerName: group ? card.name : '',
              variables: restoredVars,
              createdAt: now
            })
          ],
          createdAt: now,
          updatedAt: now
        };
        store.saveChat(newChat);
        return { ...buildFullState(), chat: decorateChat(newChat), loadedSave: slot };
      }

      case 'chat/import': {
        const raw = b.data;
        const imported = raw?.chat && typeof raw.chat === 'object' ? raw.chat : raw;
        if (!imported || !Array.isArray(imported.messages)) {
          throw new Error('故事备份文件格式无效');
        }
        const fallbackCard = b.cardId ? store.findCard(b.cardId) : (
          store.getCards().find(c => c.id === imported.cardId) ||
          store.getCards().find(c => c.name === raw?.cardName) ||
          null
        );
        if (!fallbackCard) {
          throw new Error('未找到该故事对应的角色卡，请先导入角色卡后再还原备份');
        }
        const now = Date.now();
        const restoredChat = {
          id: randomUUID(),
          cardId: fallbackCard.id,
          groupId: imported.groupId && store.getGroups().some(g => g.id === imported.groupId) ? imported.groupId : null,
          title: (imported.title || tr("{0} · 备份还原", fallbackCard.name)).slice(0, 48),
          parentId: null,
          personaId: imported.personaId && store.getPersonas().some(p => p.id === imported.personaId)
            ? imported.personaId
            : store.getSettingsRaw().activePersonaId,
          user: typeof imported.user === 'string' && imported.user.trim() ? imported.user.trim() : '旅人',
          openingIndex: Number(imported.openingIndex) || 0,
          baseVariables: imported.baseVariables ? structuredClone(imported.baseVariables) : null,
          authorNote: imported.authorNote ? structuredClone(imported.authorNote) : { text: '', depth: 4, enabled: true },
          memorySummary: imported.memorySummary ? structuredClone(imported.memorySummary) : { text: '', updatedAt: 0, coveredFloors: 0, remindEvery: 16, enabled: true },
          scratchpad: typeof imported.scratchpad === 'string' ? imported.scratchpad : '',
          world: validateChatWorldPrefs(imported.world || { budget: DEFAULT_WORLD_BUDGET, modes: {} }),
          messages: imported.messages.map(m => ({
            id: randomUUID(),
            role: m.role === 'user' ? 'user' : 'assistant',
            speakerCardId: m.speakerCardId || '',
            speakerName: m.speakerName || '',
            swipes: Array.isArray(m.swipes) && m.swipes.length
              ? m.swipes
              : [{ text: String(m.text || ''), think: '', model: '', provider: '', usage: null, lore: [], images: [], videos: [] }],
            swipeId: Number.isInteger(m.swipeId) ? m.swipeId : 0,
            createdAt: Number(m.createdAt) || now,
            updatedAt: Number(m.updatedAt) || now
          })),
          createdAt: Number(imported.createdAt) || now,
          updatedAt: now
        };
        store.saveChat(restoredChat);
        return { ...buildFullState(), chat: decorateChat(restoredChat) };
      }

      // ---------- Group Chats ----------
      case 'group/save': {
        const group = store.upsertGroup(b.group || b);
        const chat = b.startChat ? createNewGroupChat(group, { personaId: b.personaId }) : null;
        return { ...buildFullState(), group, chat: chat ? decorateChat(chat) : null };
      }

      case 'group/delete':
        store.deleteGroup(b.id);
        return buildFullState();

      case 'group/new-chat': {
        const group = store.findGroup(b.groupId || b.id);
        const chat = createNewGroupChat(group, { personaId: b.personaId, title: b.title });
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'chat/post-user-only': {
        const chat = store.loadChat(b.id);
        if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 8000) {
          throw new Error('请输入 1 至 8000 字的对话内容');
        }
        const now = Date.now();
        chat.messages.push(createMessageRecord('user', b.text.trim(), { createdAt: now }));
        chat.updatedAt = now;
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      // ---------- Multimodal (Cloud TTS & Image Gen) & DIY Widgets ----------
      case 'media/tts': {
        const mediaCfg = store.getSettingsRaw().media || {};
        return await synthesizeCloudSpeech({ config: mediaCfg, text: b.text });
      }

      case 'media/image-generate': {
        const chat = store.loadChat(b.chatId || b.id);
        const msg = chat.messages.find(m => m.id === b.messageId);
        if (!msg) throw new Error('消息不存在');
        const swipeIdx = Math.max(0, Math.min(msg.swipeId || 0, (msg.swipes?.length || 1) - 1));
        const mediaCfg = store.getSettingsRaw().media || {};
        const generated = await generateSceneImage({
          config: mediaCfg,
          prompt: b.prompt,
          aspectRatio: b.aspectRatio,
          providerOverride: b.provider,
          modelOverride: b.model
        });
        const savedFile = store.saveMediaFile(generated.bytes, generated.ext);
        const imgRecord = {
          id: savedFile.id,
          filename: savedFile.filename,
          prompt: String(b.prompt || '').trim().slice(0, 500),
          model: generated.model || '',
          provider: generated.provider || '',
          createdAt: Date.now()
        };
        msg.swipes[swipeIdx].images ||= [];
        msg.swipes[swipeIdx].images.push(imgRecord);
        msg.updatedAt = Date.now();
        chat.updatedAt = Date.now();
        store.saveChat(chat);
        return { ...buildFullState(), chat: decorateChat(chat), image: imgRecord };
      }

      case 'media/image-delete': {
        const chat = store.loadChat(b.chatId || b.id);
        const msg = chat.messages.find(m => m.id === b.messageId);
        if (!msg) throw new Error('消息不存在');
        const swipeIdx = Math.max(0, Math.min(msg.swipeId || 0, (msg.swipes?.length || 1) - 1));
        if (Array.isArray(msg.swipes[swipeIdx]?.images)) {
          msg.swipes[swipeIdx].images = msg.swipes[swipeIdx].images.filter(x => x.id !== b.imageId);
          msg.updatedAt = Date.now();
          chat.updatedAt = Date.now();
          store.saveChat(chat);
        }
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'media/video-start': {
        const chat = store.loadChat(b.chatId || b.id);
        const msg = chat.messages.find(m => m.id === b.messageId);
        if (!msg) throw new Error('消息不存在');
        const swipeIdx = Math.max(0, Math.min(msg.swipeId || 0, (msg.swipes?.length || 1) - 1));
        const mediaCfg = store.getSettingsRaw().media || {};

        let firstFrameDataUrl = '';
        let firstFrameImageFilename = '';
        if (typeof b.firstFrameImageFilename === 'string' && b.firstFrameImageFilename.trim()) {
          const safeFile = b.firstFrameImageFilename.trim();
          const imgFile = store.readMediaFile(safeFile);
          if (!imgFile || !/^image\//.test(imgFile.contentType)) {
            throw new Error('首帧参考图片不存在或格式不支持');
          }
          firstFrameDataUrl = `data:${imgFile.contentType};base64,${imgFile.bytes.toString('base64')}`;
          firstFrameImageFilename = safeFile;
        }

        const submitted = await submitMiniMaxVideoTask({
          config: mediaCfg,
          prompt: b.prompt,
          providerOverride: b.provider,
          modelOverride: b.model,
          duration: b.duration,
          resolution: b.resolution,
          firstFrameDataUrl
        });

        const now = Date.now();
        const job = {
          id: `vidjob-${randomUUID().slice(0, 12)}`,
          taskId: submitted.taskId,
          chatId: chat.id,
          messageId: msg.id,
          swipeIdx,
          provider: submitted.provider,
          model: submitted.model,
          duration: submitted.duration,
          resolution: submitted.resolution,
          prompt: String(b.prompt || '').trim().slice(0, 2000),
          firstFrameImageFilename,
          status: 'Queueing',
          error: '',
          video: null,
          _downloading: false,
          createdAt: now,
          updatedAt: now
        };
        videoJobs.set(job.id, job);
        return { job: { ...job, _downloading: undefined } };
      }

      case 'media/video-poll': {
        const job = videoJobs.get(b.jobId);
        if (!job) throw new Error('视频生成任务不存在或已清理');
        if (job.status === 'Done' || job.status === 'Fail' || job._downloading) {
          return { job: { ...job, _downloading: undefined }, video: job.video };
        }

        const mediaCfg = store.getSettingsRaw().media || {};
        const polled = await queryMiniMaxVideoTask({
          config: mediaCfg,
          provider: job.provider,
          taskId: job.taskId
        });
        job.status = polled.status;
        job.updatedAt = Date.now();

        if (polled.status === 'Fail') {
          job.error = serviceError(store.getSettingsRaw().language, polled.error || 'MiniMax 视频生成未能完成');
          return { job: { ...job, _downloading: undefined } };
        }

        if (polled.status === 'Success' && polled.fileId) {
          job._downloading = true;
          try {
            const downloaded = await downloadMiniMaxVideoFile({
              config: mediaCfg,
              provider: job.provider,
              fileId: polled.fileId
            });
            const savedFile = store.saveMediaFile(downloaded.bytes, downloaded.ext);
            const vidRecord = {
              id: savedFile.id,
              filename: savedFile.filename,
              prompt: job.prompt.slice(0, 500),
              model: job.model,
              provider: job.provider,
              duration: job.duration,
              resolution: job.resolution,
              firstFrameImageFilename: job.firstFrameImageFilename || '',
              createdAt: Date.now()
            };
            const freshChat = store.loadChat(job.chatId);
            const freshMsg = freshChat.messages.find(m => m.id === job.messageId);
            if (freshMsg) {
              const idx = Math.max(0, Math.min(job.swipeIdx, (freshMsg.swipes?.length || 1) - 1));
              freshMsg.swipes[idx].videos ||= [];
              freshMsg.swipes[idx].videos.push(vidRecord);
              freshMsg.updatedAt = Date.now();
              freshChat.updatedAt = Date.now();
              store.saveChat(freshChat);
            }
            job.status = 'Done';
            job.video = vidRecord;
            job.updatedAt = Date.now();
            return {
              job: { ...job, _downloading: undefined },
              ...buildFullState(),
              chat: decorateChat(freshChat),
              video: vidRecord
            };
          } catch (err) {
            job.status = 'Fail';
            job.error = serviceError(store.getSettingsRaw().language, err.message || '下载生成的视频失败');
            throw err;
          } finally {
            job._downloading = false;
          }
        }

        return { job: { ...job, _downloading: undefined } };
      }

      case 'media/video-delete': {
        const chat = store.loadChat(b.chatId || b.id);
        const msg = chat.messages.find(m => m.id === b.messageId);
        if (!msg) throw new Error('消息不存在');
        const swipeIdx = Math.max(0, Math.min(msg.swipeId || 0, (msg.swipes?.length || 1) - 1));
        if (Array.isArray(msg.swipes[swipeIdx]?.videos)) {
          msg.swipes[swipeIdx].videos = msg.swipes[swipeIdx].videos.filter(x => x.id !== b.videoId);
          msg.updatedAt = Date.now();
          chat.updatedAt = Date.now();
          store.saveChat(chat);
        }
        return { ...buildFullState(), chat: decorateChat(chat) };
      }

      case 'media/video-jobs': {
        const active = [...videoJobs.values()]
          .filter(j => j.status !== 'Done' && j.status !== 'Fail')
          .map(j => ({ ...j, _downloading: undefined }));
        return { jobs: active };
      }

      case 'widget/save': {
        const widget = store.upsertWidget(b.widget || b);
        return { ...buildFullState(), widget };
      }

      case 'widget/delete':
        store.deleteWidget(b.id);
        return buildFullState();

      // ---------- Personas ----------
      case 'persona/save': {
        const persona = store.upsertPersona(b.persona || b);
        if (b.activate) {
          store.updateSettings({ activePersonaId: persona.id });
        }
        return { ...buildFullState(), persona };
      }

      case 'persona/delete':
        store.deletePersona(b.id);
        return buildFullState();

      // ---------- Settings & Providers ----------
      case 'settings/update': {
        store.updateSettings(b);
        return buildFullState();
      }

      case 'provider/refresh-host-models': {
        hostCatalog.refresh();
        return getStatus();
      }

      case 'provider/save-profile': {
        const profile = store.upsertApiProfile(b.profile || b);
        return { ...buildFullState(), profileId: profile.id };
      }

      case 'provider/delete-profile':
        store.deleteApiProfile(b.id);
        return buildFullState();

      case 'provider/test-profile': {
        const settings = store.getSettingsRaw();
        const saved = b.id ? settings.apiProfiles.find(p => p.id === b.id) : null;
        const testProfile = {
          baseUrl: b.baseUrl || saved?.baseUrl || '',
          model: b.model || saved?.model || '',
          apiKey: (typeof b.apiKey === 'string' && b.apiKey.trim() && !b.apiKey.includes('••••'))
            ? b.apiKey.trim()
            : (saved?.apiKey || '')
        };
        return await testCustomApiProfile(testProfile, settings.language);
      }

      default:
        throw new Error(`未知操作：${action}`);
    }
  }

  function exportCard(cardId, format = 'json') {
    const card = store.findCard(cardId);
    const safeName = card.name.replace(/[\\/:*?"<>|]/g, '_') || 'character';
    if (format === 'zip') {
      const entries = ['png', 'json'].map(type => {
        const file = exportCard(cardId, type);
        return { name: file.filename, data: file.bytes };
      });
      return { filename: safeName + '.zip', contentType: 'application/zip', bytes: createZip(entries) };
    }
    if (format === 'png') {
      const avatarBuf = store.readAvatar(card.id);
      const pngBytes = exportCardToPNG(card, avatarBuf);
      return {
        filename: `${safeName}.png`,
        contentType: 'image/png',
        bytes: pngBytes
      };
    }
    const jsonBytes = Buffer.from(JSON.stringify(exportCardToCCv2(card), null, 2), 'utf8');
    return {
      filename: `${safeName}.json`,
      contentType: 'application/json; charset=utf-8',
      bytes: jsonBytes
    };
  }

  /** 把卡库全部角色卡打成一个 ZIP（store 模式，零依赖）。 */
  function exportAllCards() {
    const cards = store.getCards();
    if (!cards.length) throw new Error('卡库为空，没有可导出的角色卡');

    const used = new Set();
    const entries = cards.map(card => {
      const base = card.name.replace(/[\\/:*?"<>|]/g, '_') || 'character';
      let name = `${base}.png`;
      let n = 2;
      while (used.has(name.toLowerCase())) {
        name = `${base}-${n}.png`;
        n += 1;
      }
      used.add(name.toLowerCase());
      return { name, data: exportCardToPNG(card, store.readAvatar(card.id)) };
    });

    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return {
      filename: `minimaxtavern-cards-${stamp}.zip`,
      contentType: 'application/zip',
      bytes: createZip(entries),
      count: entries.length
    };
  }

  /** 导出目录：留空则用数据目录下的 exports/，否则用用户给的绝对路径。 */
  function resolveExportDir(dir) {
    const target = String(dir || '').trim();
    if (!target) return path.join(dataRoot, '_minimaxtavern', 'exports');
    if (!path.isAbsolute(target)) {
      throw new Error('保存位置必须是绝对路径，例如 D:\\导出\\角色卡');
    }
    const resolved = path.resolve(target);
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      throw new Error('保存位置不是文件夹：' + resolved);
    }
    return resolved;
  }

  function readSubDirectories(dir) {
    const out = [];
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { dirs: out, truncated: false }; // 无权限或已被移除：当作没有子文件夹
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          out.push({ name: entry.name, path: full });
        } else if (entry.isSymbolicLink() && fs.statSync(full).isDirectory()) {
          out.push({ name: entry.name, path: full });
        }
      } catch {
        // 跳过无法访问的条目
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    if (out.length > MAX_LISTED_DIRS) {
      return { dirs: out.slice(0, MAX_LISTED_DIRS), truncated: true };
    }
    return { dirs: out, truncated: false };
  }

  /** 导出位置选择窗口用：列出某个目录下的子文件夹。 */
  function listDirectories(dir) {
    const defaultDir = path.join(dataRoot, '_minimaxtavern', 'exports');
    const target = String(dir || '').trim();

    if (!target) {
      fs.mkdirSync(defaultDir, { recursive: true });
      const up = path.dirname(defaultDir);
      const listed = readSubDirectories(defaultDir);
      return { path: defaultDir, parent: up === defaultDir ? '' : up, dirs: listed.dirs, truncated: listed.truncated, defaultDir };
    }

    const resolved = path.resolve(target);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error('目录不存在：' + resolved);
    }
    if (!stat.isDirectory()) throw new Error('这不是一个文件夹：' + resolved);

    const up = path.dirname(resolved);
    const listed = readSubDirectories(resolved);
    return { path: resolved, parent: up === resolved ? '' : up, dirs: listed.dirs, truncated: listed.truncated, defaultDir };
  }

  /** 把导出结果写进目标目录，同名自动加序号，返回落盘路径。 */
  function saveExportFile(filename, bytes, targetDir, name) {
    const dir = resolveExportDir(targetDir);
    const ext = path.extname(filename);
    const stem = String(name ?? path.basename(filename, ext)).trim().replace(/\.(png|json|zip)$/i, '');
    if (!stem || stem.length > 180 || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(stem) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(stem)) {
      throw new Error('文件名无效，请换一个名称，文件夹请填在保存位置');
    }
    fs.mkdirSync(dir, { recursive: true });
    for (let n = 1; ; n++) {
      const target = path.join(dir, stem + (n === 1 ? '' : '-' + n) + ext);
      try {
        fs.writeFileSync(target, bytes, { flag: 'wx' });
        return { path: target, dir, filename: path.basename(target), bytes: bytes.length };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }

  function exportRegex(cardId = '') {
    if (cardId) {
      const card = store.findCard(cardId);
      const safeName = card.name.replace(/[\\/:*?"<>|]/g, '_') || 'character';
      const bytes = Buffer.from(JSON.stringify({
        name: card.name,
        regex_scripts: card.regexScripts || []
      }, null, 2), 'utf8');
      return {
        filename: `${safeName}-regex.json`,
        contentType: 'application/json; charset=utf-8',
        bytes
      };
    }
    const bytes = Buffer.from(JSON.stringify({
      name: 'MiniMaxTavern Global Regex Rules',
      regex_scripts: store.getRegexScripts()
    }, null, 2), 'utf8');
    return {
      filename: 'minimaxtavern-regex.json',
      contentType: 'application/json; charset=utf-8',
      bytes
    };
  }

  function exportPreset(presetId) {
    const preset = store.findPreset(presetId);
    const safeName = preset.name.replace(/[\\/:*?"<>|]/g, '_') || 'preset';
    const bytes = Buffer.from(JSON.stringify(exportPresetToJson(preset), null, 2), 'utf8');
    return {
      filename: `${safeName}.json`,
      contentType: 'application/json; charset=utf-8',
      bytes
    };
  }

  function exportChat(chatId, format = 'md') {
    const chat = store.loadChat(chatId);
    const card = store.getCards().find(c => c.id === chat.cardId);
    const group = chat.groupId ? store.getGroups().find(g => g.id === chat.groupId) : null;
    const baseName = (chat.title || group?.name || card?.name || 'story').replace(/[\\/:*?"<>|]/g, '_');

    if (format === 'json') {
      const bytes = Buffer.from(JSON.stringify({
        format: 'minimaxtavern-chat-v1',
        exportedAt: new Date().toISOString(),
        cardName: card?.name || '',
        groupName: group?.name || '',
        chat
      }, null, 2), 'utf8');
      return {
        filename: `${baseName}.json`,
        contentType: 'application/json; charset=utf-8',
        bytes
      };
    }

    const headerTitle = chat.title || group?.name || card?.name || tr("故事记录");
    const lines = [format === 'md' ? `# ${headerTitle}` : headerTitle, ''];
    if (chat.memorySummary?.text?.trim()) {
      lines.push(format === 'md' ? tr("> **前情记忆**：{0}", chat.memorySummary.text.trim()) : tr("【前情记忆】\n{0}", chat.memorySummary.text.trim()), '');
    }
    chat.messages.forEach((m, idx) => {
      const sw = getActiveSwipe(m);
      const who = m.role === 'user' ? (chat.user || tr('旅人')) : (m.speakerName || card?.name || tr('角色'));
      const body = String(sw.text || '')
        .replace(/<UpdateVariable(?:variable)?>[\s\S]*?<\/UpdateVariable(?:variable)?>/gi, '')
        .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '')
        .trim();
      if (!body) return;
      if (format === 'md') {
        lines.push(`### #${idx + 1} ${who}`, '', body, '');
      } else {
        lines.push(tr("[#{0}] {1}：\n{2}\n", idx + 1, who, body));
      }
    });

    const ext = format === 'txt' ? 'txt' : 'md';
    return {
      filename: `${baseName}.${ext}`,
      contentType: ext === 'txt' ? 'text/plain; charset=utf-8' : 'text/markdown; charset=utf-8',
      bytes: Buffer.from(lines.join('\n'), 'utf8')
    };
  }

  return {
    store,
    getStatus,
    handleAction,
    generateTurn,
    abortGeneration,
    exportCard,
    exportAllCards,
    exportRegex,
    exportPreset,
    exportChat,
    readAvatar: id => store.readAvatar(id),
    readMedia: filename => store.readMediaFile(filename)
  };
}
