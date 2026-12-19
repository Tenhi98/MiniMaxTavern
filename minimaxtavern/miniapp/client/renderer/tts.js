import { tr, getLocale } from '../i18n.js';
/**
 * renderer/tts.js
 * 角色语音朗读管理器：
 * - 默认使用系统免 Key 浏览器语音合成 (`window.speechSynthesis`，优先当前语言)
 * - 支持切换云端 OpenAI 兼容 TTS API (`/api/media/tts`)，绝不自动调用扣费
 */

let activeAudio = null;
let speakingMsgId = null;

/**
 * 清理思考链、变量块、代码块与 Markdown 符号，提取自然适合朗读的纯正文。
 */
export function cleanTextForSpeech(rawText) {
  let s = String(rawText ?? '');
  s = s
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<UpdateVariable(?:variable)?>[\s\S]*?<\/UpdateVariable(?:variable)?>/gi, '')
    .replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>#~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function matchesLocale(voice) {
  return voice.lang.toLowerCase().split(/[-_]/)[0] === getLocale().split('-')[0];
}

export function listBrowserVoices() {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
  try {
    const voices = window.speechSynthesis.getVoices() || [];
    return [...voices].sort((a, b) => {
      const az = matchesLocale(a) ? 0 : 1;
      const bz = matchesLocale(b) ? 0 : 1;
      return az - bz || a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

export function getSpeakingMsgId() {
  return speakingMsgId;
}

export function stopSpeaking(onStateChange) {
  if (activeAudio) {
    try {
      activeAudio.pause();
      activeAudio.src = '';
    } catch { /* ignore */ }
    activeAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch { /* ignore */ }
  }
  const prev = speakingMsgId;
  speakingMsgId = null;
  if (prev && typeof onStateChange === 'function') {
    onStateChange(null);
  }
}

/**
 * 朗读单条消息正文（若再次点击正在朗读的同条消息，则停止朗读）。
 */
export async function speakText({ text, msgId, settings, onStateChange, fetchCloudTts }) {
  if (speakingMsgId === msgId) {
    stopSpeaking(onStateChange);
    return;
  }
  stopSpeaking(onStateChange);

  const cleaned = cleanTextForSpeech(text);
  if (!cleaned) {
    throw new Error(tr("该条消息暂无可朗读的文字内容"));
  }

  const media = settings?.media || {};
  speakingMsgId = msgId;
  onStateChange?.(msgId);

  if (media.ttsMode === 'cloud' && typeof fetchCloudTts === 'function') {
    try {
      const res = await fetchCloudTts(cleaned);
      if (speakingMsgId !== msgId) return;
      const audio = new Audio(`data:${res.mime || 'audio/mpeg'};base64,${res.base64}`);
      activeAudio = audio;
      const finish = () => {
        if (activeAudio === audio) activeAudio = null;
        if (speakingMsgId === msgId) {
          speakingMsgId = null;
          onStateChange?.(null);
        }
      };
      audio.onended = finish;
      audio.onerror = finish;
      await audio.play();
      return;
    } catch (err) {
      speakingMsgId = null;
      onStateChange?.(null);
      throw err;
    }
  }

  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
    speakingMsgId = null;
    onStateChange?.(null);
    throw new Error(tr("当前内置浏览器不支持系统语音朗读，可在通道设置中改为云端 TTS API"));
  }

  const utter = new SpeechSynthesisUtterance(cleaned.slice(0, 3000));
  const voices = listBrowserVoices();
  const matchedVoice = voices.find(v => v.name === media.ttsVoiceName) || voices.find(matchesLocale);
  if (matchedVoice) utter.voice = matchedVoice;
  utter.lang = matchedVoice?.lang || getLocale();
  utter.rate = Math.max(0.5, Math.min(2, Number(media.ttsRate) || 1));
  utter.pitch = Math.max(0.5, Math.min(2, Number(media.ttsPitch) || 1));

  const done = () => {
    if (speakingMsgId === msgId) {
      speakingMsgId = null;
      onStateChange?.(null);
    }
  };
  utter.onend = done;
  utter.onerror = done;
  window.speechSynthesis.speak(utter);
}
