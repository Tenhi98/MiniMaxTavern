/**
 * providers/openai-compatible.mjs
 * 自定义 API 通道（兼容 MiniMax 开放平台 / OpenAI / DeepSeek / OpenRouter / 本地 Ollama 等）。
 * 支持：
 * - SSE 逐字流式输出（同时分离 reasoning_content 与 <think> 思考过程）
 * - 非流式完整返回
 * - AbortSignal 中止生成
 * - 一键连通性测试
 */
import { splitThinking } from '../core/prompt.mjs';

function buildCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+/.test(clean)) {
    throw new Error('自定义 API 地址无效，请以 http:// 或 https:// 开头');
  }
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}/chat/completions`;
}

function buildHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

function extractApiError(status, rawText) {
  try {
    const parsed = JSON.parse(rawText);
    const msg = parsed?.error?.message || parsed?.base_resp?.status_msg || parsed?.message;
    if (msg) return `API 请求失败（HTTP ${status}）：${String(msg).slice(0, 220)}`;
  } catch { /* ignore */ }
  return `API 请求失败（HTTP ${status}）${rawText ? '：' + rawText.slice(0, 160) : ''}`;
}

/**
 * Streaming parser for inline `<think>...</think>` inside `delta.content`.
 */
function createThinkStreamRouter(onDelta) {
  let inThink = false;
  let buffer = '';

  function flushSafe(isFinal = false) {
    while (buffer.length > 0) {
      if (!inThink) {
        const startIdx = buffer.search(/<think>/i);
        if (startIdx !== -1) {
          const before = buffer.slice(0, startIdx);
          if (before) onDelta({ textDelta: before, thinkDelta: '' });
          buffer = buffer.slice(startIdx + 7);
          inThink = true;
          continue;
        }
        // Keep up to 6 trailing chars in case "<think>" is split across chunks
        const safeLen = isFinal ? buffer.length : Math.max(0, buffer.length - 6);
        if (safeLen > 0) {
          onDelta({ textDelta: buffer.slice(0, safeLen), thinkDelta: '' });
          buffer = buffer.slice(safeLen);
        }
        break;
      } else {
        const endIdx = buffer.search(/<\/think>/i);
        if (endIdx !== -1) {
          const inside = buffer.slice(0, endIdx);
          if (inside) onDelta({ textDelta: '', thinkDelta: inside });
          buffer = buffer.slice(endIdx + 8);
          inThink = false;
          continue;
        }
        const safeLen = isFinal ? buffer.length : Math.max(0, buffer.length - 7);
        if (safeLen > 0) {
          onDelta({ textDelta: '', thinkDelta: buffer.slice(0, safeLen) });
          buffer = buffer.slice(safeLen);
        }
        break;
      }
    }
  }

  return {
    pushContent(chunk) {
      if (!chunk) return;
      buffer += chunk;
      flushSafe(false);
    },
    pushReasoning(chunk) {
      if (!chunk) return;
      onDelta({ textDelta: '', thinkDelta: chunk });
    },
    end() {
      flushSafe(true);
    }
  };
}

/**
 * Call an OpenAI-compatible Chat Completions endpoint.
 */
export async function completeWithCustomApi({
  profile,
  messages,
  maxTokens = 4096,
  params = {},
  signal,
  onDelta
}) {
  if (!profile) {
    throw new Error('未选择自定义 API 配置');
  }
  const url = buildCompletionsUrl(profile.baseUrl);
  const useStream = profile.stream !== false && typeof onDelta === 'function';

  const body = {
    model: profile.model,
    messages,
    max_tokens: Math.max(256, Math.min(32768, Number(maxTokens) || 4096)),
    temperature: Number.isFinite(Number(params.temperature)) ? Number(params.temperature) : 0.85,
    top_p: Number.isFinite(Number(params.topP)) ? Number(params.topP) : 0.95,
    stream: useStream
  };
  if (Number(params.frequencyPenalty)) body.frequency_penalty = Number(params.frequencyPenalty);
  if (Number(params.presencePenalty)) body.presence_penalty = Number(params.presencePenalty);
  if (useStream) {
    body.stream_options = { include_usage: true };
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timeoutTimer = setTimeout(() => controller.abort(), 180000);

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: buildHeaders(profile.apiKey),
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', onExternalAbort);
    if (signal?.aborted) throw new Error('已手动停止生成');
    if (err.name === 'AbortError') throw new Error('自定义 API 响应超时，草稿已保留');
    throw new Error(`无法连接 API（${err.message || '网络异常'}），请检查地址与网络`);
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', onExternalAbort);
    throw new Error(extractApiError(response.status, errText));
  }

  // ---------- Non-streaming response ----------
  if (!useStream || !response.body) {
    try {
      const json = await response.json();
      const choice = json?.choices?.[0];
      const msg = choice?.message || {};
      const split = splitThinking(msg.content || '', msg.reasoning_content || msg.reasoning || '');
      const usage = json?.usage
        ? {
            inputTokens: json.usage.prompt_tokens ?? json.usage.input_tokens ?? 0,
            outputTokens: json.usage.completion_tokens ?? json.usage.output_tokens ?? 0
          }
        : null;

      if (!split.text) {
        if (split.thinkingTruncated) {
          throw new Error(`模型思考耗尽了输出上限（${body.max_tokens} tokens），请调高最大输出上限后重试。`);
        }
        throw new Error(`API 返回空正文（finish_reason: ${choice?.finish_reason || 'empty'}）`);
      }

      return {
        text: split.text,
        think: split.think,
        model: json?.model || profile.model,
        provider: 'custom-api',
        usage
      };
    } finally {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // ---------- SSE Streaming response ----------
  let rawContent = '';
  let rawReasoning = '';
  let resolvedModel = profile.model;
  let usage = null;
  let finishReason = '';
  const router = createThinkStreamRouter(onDelta);

  const decoder = new TextDecoder('utf-8');
  let sseBuffer = '';

  try {
    for await (const chunk of response.body) {
      sseBuffer += decoder.decode(chunk, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;

        let parsed;
        try { parsed = JSON.parse(payload); } catch { continue; }

        if (parsed.model) resolvedModel = parsed.model;
        if (parsed.usage) {
          usage = {
            inputTokens: parsed.usage.prompt_tokens ?? parsed.usage.input_tokens ?? 0,
            outputTokens: parsed.usage.completion_tokens ?? parsed.usage.output_tokens ?? 0
          };
        }

        const choice = parsed.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta || {};
        const reasoningPiece = delta.reasoning_content || delta.reasoning || '';
        const contentPiece = typeof delta.content === 'string' ? delta.content : '';

        if (reasoningPiece) {
          rawReasoning += reasoningPiece;
          router.pushReasoning(reasoningPiece);
        }
        if (contentPiece) {
          rawContent += contentPiece;
          router.pushContent(contentPiece);
        }
      }
    }
    router.end();
  } catch (err) {
    if (signal?.aborted) {
      // Allow partial stream text on manual abort if any visible prose arrived
      router.end();
      const partial = splitThinking(rawContent, rawReasoning);
      if (partial.text) {
        return {
          text: partial.text,
          think: partial.think,
          model: resolvedModel,
          provider: 'custom-api',
          usage,
          aborted: true
        };
      }
      throw new Error('已手动停止生成');
    }
    throw new Error(`流式接收中断：${err.message || '网络断开'}`);
  } finally {
    clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  const finalSplit = splitThinking(rawContent, rawReasoning);
  if (!finalSplit.text) {
    if (finalSplit.thinkingTruncated || finishReason === 'length') {
      throw new Error(`模型思考耗尽了输出上限（${body.max_tokens} tokens），请调高最大输出上限后重试。`);
    }
    throw new Error(`API 流式回复为空正文（finish_reason: ${finishReason || 'empty'}）`);
  }

  return {
    text: finalSplit.text,
    think: finalSplit.think,
    model: resolvedModel,
    provider: 'custom-api',
    usage
  };
}

/**
 * Lightweight connection test for a Custom API profile.
 */
export async function testCustomApiProfile(profile, language) {
  const url = buildCompletionsUrl(profile.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const start = Date.now();
    const res = await fetch(url, {
      method: 'POST',
      headers: buildHeaders(profile.apiKey),
      body: JSON.stringify({
        model: profile.model,
        messages: [{ role: 'user', content: language === 'en' ? 'Reply only with “Connected”.' : '请只回复“连通成功”四个字。' }],
        max_tokens: 64,
        stream: false
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(extractApiError(res.status, text));
    }
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content || '';
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: json?.model || profile.model,
      sample: String(text).trim().slice(0, 60)
    };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('测试连接超时（15 秒）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
