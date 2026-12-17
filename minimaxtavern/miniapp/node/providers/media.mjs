/**
 * providers/media.mjs
 * 多模态扩展适配器（纯手动触发，支持 MiniMax 原生国内/国际双站 & OpenAI 兼容协议）：
 * 1. 云端语音合成 (`/audio/speech`)
 * 2. 剧情配图生成：
 *    - MiniMax 国内站 (`api.minimaxi.com`) / 国际站 (`api.minimax.io`)：支持 `image-01` (`/image_generation`) 与 `MiniMax-H3-Image` (`/images/generations`)
 *    - 通用 OpenAI 兼容协议 (`/images/generations`)
 * 3. MiniMax 海螺剧情视频生成（异步提交 -> 轮询状态 -> files/retrieve 下载并校验 MP4/WebM 魔数，持久落盘）
 */

export const MINIMAX_CN_BASE = 'https://api.minimaxi.com/v1';
export const MINIMAX_GLOBAL_BASE = 'https://api.minimax.io/v1';

const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 64 * 1024 * 1024;

function buildHeaders(apiKey, extra = {}) {
  const headers = { ...extra };
  if (typeof apiKey === 'string' && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function detectVideoMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { ext: 'mp4', mime: 'video/mp4' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { ext: 'webm', mime: 'video/webm' };
  }
  return null;
}

function formatMiniMaxApiError(baseResp, fallbackMsg = 'MiniMax 请求失败') {
  const code = Number(baseResp?.status_code);
  const msg = String(baseResp?.status_msg || '').trim();
  if (code === 1004 || code === 2049) {
    return 'API Key 无效或国内/国际站点选错（国内站 minimaxi.com 与国际站 minimax.io 密钥不互通）';
  }
  if (code === 1008) {
    return 'MiniMax 账号余额或 Token Plan 套餐多模态额度不足，请检查开放平台控制台余额';
  }
  if (code === 1026 || code === 1027) {
    return '画面描述触发平台内容安全审核，请微调描述词后再试';
  }
  return `${fallbackMsg}${Number.isFinite(code) ? `（错误码 ${code}${msg ? `：${msg}` : ''}）` : ''}`;
}

function resolveMiniMaxEndpoint(config, provider) {
  const isGlobal = provider === 'minimax-global';
  const defaultBase = isGlobal ? MINIMAX_GLOBAL_BASE : MINIMAX_CN_BASE;
  const rawBase = isGlobal ? config?.minimaxGlobalBaseUrl : config?.minimaxCnBaseUrl;
  const baseUrl = String(rawBase || defaultBase).trim().replace(/\/+$/, '');
  const apiKey = String(isGlobal ? (config?.minimaxApiKeyGlobal || '') : (config?.minimaxApiKeyCn || '')).trim();
  if (!/^https?:\/\/.+/.test(baseUrl)) {
    throw new Error('MiniMax API 地址格式无效');
  }
  if (!apiKey) {
    throw new Error(
      isGlobal
        ? '请先在「⚙ 通道/语音」填入 MiniMax 国际站 (minimax.io) API Key'
        : '请先在「⚙ 通道/语音」填入 MiniMax 国内站 (minimaxi.com) API Key'
    );
  }
  return { baseUrl, apiKey, siteLabel: isGlobal ? '国际站' : '国内站' };
}

async function fetchBinaryUrl(url, maxBytes, signal) {
  const imgRes = await fetch(url, { signal });
  if (!imgRes.ok) {
    throw new Error(`下载生成的媒体文件失败（HTTP ${imgRes.status}）`);
  }
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (!buf.length || buf.length > maxBytes) {
    throw new Error('媒体文件为空或超过安全大小限制');
  }
  return buf;
}

/**
 * 调用 OpenAI 兼容语音合成接口 (`/audio/speech`)。
 */
export async function synthesizeCloudSpeech({ config, text, signal }) {
  const baseUrl = String(config?.ttsBaseUrl || '').trim().replace(/\/+$/, '');
  const model = String(config?.ttsModel || '').trim();
  const cleanText = String(text || '').trim().slice(0, 4000);

  if (!/^https?:\/\/.+/.test(baseUrl)) {
    throw new Error('请先在「通道/语音」填写有效的云端 TTS API 地址');
  }
  if (!model) {
    throw new Error('请填写云端语音模型名称（例如 tts-1）');
  }
  if (!cleanText) {
    throw new Error('当前消息没有可朗读的文字');
  }

  const speed = Math.max(0.5, Math.min(2, Number(config?.ttsRate) || 1));
  const res = await fetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: buildHeaders(config?.ttsApiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model,
      voice: String(config?.ttsCloudVoice || 'alloy').trim() || 'alloy',
      input: cleanText,
      response_format: 'mp3',
      speed
    }),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`云端语音合成失败（HTTP ${res.status}）：${errText.slice(0, 200)}`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_AUDIO_BYTES) {
    throw new Error('返回的音频数据为空或超过 12 MB 上限');
  }

  const mime = (res.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim() || 'audio/mpeg';
  return {
    mime,
    base64: buf.toString('base64')
  };
}

/**
 * 生成剧情配图（支持 MiniMax 国内站/国际站 `image-01` & `MiniMax-H3-Image`，以及通用 OpenAI `/images/generations`）。
 */
export async function generateSceneImage({
  config,
  prompt,
  aspectRatio,
  providerOverride,
  modelOverride,
  signal
}) {
  const cleanPrompt = String(prompt || '').trim().slice(0, 2000);
  if (!cleanPrompt) {
    throw new Error('请输入想要生成的画面描述');
  }

  const provider = ['minimax-cn', 'minimax-global', 'openai'].includes(providerOverride)
    ? providerOverride
    : (config?.imageProvider || 'minimax-cn');

  let imgBuf = null;
  let revisedPrompt = '';
  let usedModel = '';

  if (provider === 'minimax-cn' || provider === 'minimax-global') {
    const { baseUrl, apiKey, siteLabel } = resolveMiniMaxEndpoint(config, provider);
    usedModel = String(modelOverride || config?.imageModel || 'image-01').trim() || 'image-01';
    const ratio = String(aspectRatio || config?.imageAspectRatio || '16:9').trim() || '16:9';
    const isImage01 = /^image-01/i.test(usedModel);
    const endpoint = isImage01 ? `${baseUrl}/image_generation` : `${baseUrl}/images/generations`;
    const bodyPayload = isImage01
      ? {
          model: usedModel,
          prompt: cleanPrompt,
          aspect_ratio: ratio,
          response_format: 'base64',
          n: 1,
          prompt_optimizer: true
        }
      : {
          model: usedModel,
          prompt: cleanPrompt,
          aspect_ratio: ratio,
          n: 1,
          response_format: 'b64_json'
        };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: buildHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(bodyPayload),
      signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`MiniMax(${siteLabel}) 生图请求失败（HTTP ${res.status}）：${errText.slice(0, 240)}`);
    }

    const json = await res.json();
    if (json?.base_resp && Number(json.base_resp.status_code) !== 0) {
      throw new Error(formatMiniMaxApiError(json.base_resp, `MiniMax(${siteLabel}) 生图失败`));
    }

    const b64Candidate = json?.data?.image_base64?.[0] || json?.data?.[0]?.b64_json || '';
    const urlCandidate = json?.data?.image_urls?.[0] || json?.data?.[0]?.url || '';
    if (typeof b64Candidate === 'string' && b64Candidate.trim()) {
      imgBuf = Buffer.from(b64Candidate.trim(), 'base64');
    } else if (typeof urlCandidate === 'string' && /^https?:\/\/.+/.test(urlCandidate)) {
      imgBuf = await fetchBinaryUrl(urlCandidate, MAX_IMAGE_BYTES, signal);
    }
    revisedPrompt = typeof json?.data?.[0]?.revised_prompt === 'string' ? json.data[0].revised_prompt : '';
  } else {
    const baseUrl = String(config?.imageBaseUrl || '').trim().replace(/\/+$/, '');
    usedModel = String(modelOverride || config?.imageModel || '').trim();
    if (!/^https?:\/\/.+/.test(baseUrl)) {
      throw new Error('请先在「通道/语音 → 剧情配图」配置有效的 OpenAI 兼容生图 API 地址');
    }
    if (!usedModel) {
      throw new Error('请先配置生图模型名称（例如 dall-e-3 或 flux）');
    }

    const res = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: buildHeaders(config?.imageApiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: usedModel,
        prompt: cleanPrompt,
        size: String(config?.imageSize || '1024x1024').trim() || '1024x1024',
        n: 1,
        response_format: 'b64_json'
      }),
      signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`生图请求失败（HTTP ${res.status}）：${errText.slice(0, 240)}`);
    }

    const json = await res.json();
    const item = Array.isArray(json?.data) ? json.data[0] : null;
    if (!item) {
      throw new Error('生图接口未返回有效图片数据');
    }
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      imgBuf = Buffer.from(item.b64_json.trim(), 'base64');
    } else if (typeof item.url === 'string' && /^https?:\/\/.+/.test(item.url)) {
      imgBuf = await fetchBinaryUrl(item.url, MAX_IMAGE_BYTES, signal);
    }
    revisedPrompt = typeof item.revised_prompt === 'string' ? item.revised_prompt : '';
  }

  if (!imgBuf || !imgBuf.length || imgBuf.length > MAX_IMAGE_BYTES) {
    throw new Error('图片为空或超过 10 MB 安全限制');
  }

  const magic = detectImageMagic(imgBuf);
  if (!magic) {
    throw new Error('返回的内容不是有效的 PNG / JPEG / WebP 图片');
  }

  return {
    bytes: imgBuf,
    ext: magic.ext,
    mime: magic.mime,
    revisedPrompt,
    model: usedModel,
    provider
  };
}

/**
 * 提交 MiniMax 海螺视频生成异步任务（支持纯文生视频与首帧图生视频）。
 */
export async function submitMiniMaxVideoTask({
  config,
  prompt,
  providerOverride,
  modelOverride,
  duration,
  resolution,
  firstFrameDataUrl,
  signal
}) {
  const provider = ['minimax-cn', 'minimax-global'].includes(providerOverride)
    ? providerOverride
    : (config?.videoProvider || 'minimax-cn');
  const { baseUrl, apiKey, siteLabel } = resolveMiniMaxEndpoint(config, provider);

  const cleanPrompt = String(prompt || '').trim().slice(0, 2000);
  if (!cleanPrompt) {
    throw new Error('请输入视频动作或分镜描述');
  }

  const model = String(modelOverride || config?.videoModel || 'MiniMax-Hailuo-2.3-Fast').trim() || 'MiniMax-Hailuo-2.3-Fast';
  const safeRes = ['768P', '1080P'].includes(resolution || config?.videoResolution)
    ? (resolution || config?.videoResolution)
    : '768P';
  let safeDuration = Number(duration ?? config?.videoDuration) === 10 ? 10 : 6;
  const isH3 = /^MiniMax-H3/i.test(model);
  if (safeRes === '1080P' && !isH3) {
    safeDuration = 6;
  }

  const payload = isH3
    ? {
        model,
        content: [
          { type: 'text', text: cleanPrompt },
          ...(firstFrameDataUrl
            ? [{ type: 'image', role: 'first_frame', image_url: firstFrameDataUrl }]
            : [])
        ],
        duration: safeDuration,
        resolution: safeRes
      }
    : {
        model,
        prompt: cleanPrompt,
        ...(firstFrameDataUrl ? { first_frame_image: firstFrameDataUrl } : {}),
        duration: safeDuration,
        resolution: safeRes,
        prompt_optimizer: true
      };

  const res = await fetch(`${baseUrl}/video_generation`, {
    method: 'POST',
    headers: buildHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MiniMax(${siteLabel}) 提交视频任务失败（HTTP ${res.status}）：${errText.slice(0, 240)}`);
  }

  const json = await res.json();
  if (json?.base_resp && Number(json.base_resp.status_code) !== 0) {
    throw new Error(formatMiniMaxApiError(json.base_resp, `MiniMax(${siteLabel}) 提交视频任务失败`));
  }

  const taskId = String(json?.task_id || '').trim();
  if (!taskId) {
    throw new Error('MiniMax 未返回有效的视频 task_id');
  }

  return {
    taskId,
    provider,
    model,
    duration: safeDuration,
    resolution: safeRes
  };
}

/**
 * 查询 MiniMax 海螺视频任务进度。
 */
export async function queryMiniMaxVideoTask({ config, provider, taskId, signal }) {
  const safeProvider = provider === 'minimax-global' ? 'minimax-global' : 'minimax-cn';
  const { baseUrl, apiKey, siteLabel } = resolveMiniMaxEndpoint(config, safeProvider);
  const res = await fetch(`${baseUrl}/query/video_generation?task_id=${encodeURIComponent(taskId)}`, {
    method: 'GET',
    headers: buildHeaders(apiKey),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`查询视频进度失败（HTTP ${res.status}）：${errText.slice(0, 200)}`);
  }

  const json = await res.json();
  if (json?.base_resp && Number(json.base_resp.status_code) !== 0) {
    throw new Error(formatMiniMaxApiError(json.base_resp, `MiniMax(${siteLabel}) 查询视频状态失败`));
  }

  return {
    status: String(json?.status || 'Processing'),
    fileId: json?.file_id ? String(json.file_id) : '',
    error: json?.base_resp?.status_msg ? String(json.base_resp.status_msg) : ''
  };
}

/**
 * 通过 `files/retrieve` 获取下载直链并立刻拉取校验 MP4/WebM 二进制，避免 9 小时直链过期失效。
 */
export async function downloadMiniMaxVideoFile({ config, provider, fileId, signal }) {
  const safeProvider = provider === 'minimax-global' ? 'minimax-global' : 'minimax-cn';
  const { baseUrl, apiKey, siteLabel } = resolveMiniMaxEndpoint(config, safeProvider);
  const metaRes = await fetch(`${baseUrl}/files/retrieve?file_id=${encodeURIComponent(fileId)}`, {
    method: 'GET',
    headers: buildHeaders(apiKey),
    signal
  });

  if (!metaRes.ok) {
    const errText = await metaRes.text().catch(() => '');
    throw new Error(`获取视频文件下载地址失败（HTTP ${metaRes.status}）：${errText.slice(0, 200)}`);
  }

  const metaJson = await metaRes.json();
  if (metaJson?.base_resp && Number(metaJson.base_resp.status_code) !== 0) {
    throw new Error(formatMiniMaxApiError(metaJson.base_resp, `MiniMax(${siteLabel}) 获取视频地址失败`));
  }

  const downloadUrl = metaJson?.file?.download_url || '';
  if (!/^https?:\/\/.+/.test(downloadUrl)) {
    throw new Error('MiniMax 未返回有效的视频下载链接');
  }

  const buf = await fetchBinaryUrl(downloadUrl, MAX_VIDEO_BYTES, signal);
  const magic = detectVideoMagic(buf);
  if (!magic) {
    throw new Error('下载的视频不是有效的 MP4 或 WebM 格式');
  }

  return {
    bytes: buf,
    ext: magic.ext,
    mime: magic.mime
  };
}
