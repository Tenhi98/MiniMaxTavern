import { tr } from './i18n.js';
/**
 * api.js
 * 前端与本地 MiniMaxTavern 后端通信层（自动附带 CSRF 令牌 + 原生 SSE 流式接收 + AbortSignal 支持）。
 */

let csrfToken = '';

export async function initApi() {
  const res = await fetch('/csrf-token', { cache: 'no-store' });
  if (!res.ok) throw new Error(tr("无法初始化窗口安全令牌"));
  const data = await res.json();
  csrfToken = data.token;
  return csrfToken;
}

export async function post(action, payload = {}) {
  const res = await fetch('/api/' + action, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-csrf-token': csrfToken
    },
    body: JSON.stringify(payload)
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) {
    throw new Error(json?.error || tr("请求失败（HTTP {0}），请重试或刷新", res.status));
  }
  return json;
}

/**
 * Stream a chat generation turn over SSE (`/api/chat/generate`).
 * Works seamlessly for BOTH streaming Custom API and non-streaming MiniMax Code Account Bridge.
 */
export async function streamGenerate(payload, { signal, onStart, onStage, onDelta, onDone, onStopped, onError } = {}) {
  let res;
  try {
    res = await fetch('/api/chat/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-csrf-token': csrfToken
      },
      body: JSON.stringify(payload),
      signal
    });
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      const stoppedPayload = { message: tr("已停止本次生成，草稿已保留") };
      onStopped?.(stoppedPayload);
      return { stopped: true, ...stoppedPayload };
    }
    throw err;
  }

  if (!res.ok) {
    const errJson = await res.json().catch(() => null);
    throw new Error(errJson?.error || tr("生成请求失败（HTTP {0}）", res.status));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let finalData = null;
  let stoppedData = null;
  let errorMsg = '';

  const dispatchEvent = (eventName, rawData) => {
    let parsed = {};
    try { parsed = JSON.parse(rawData); } catch { /* ignore */ }
    if (eventName === 'start') onStart?.(parsed);
    else if (eventName === 'stage') onStage?.(parsed);
    else if (eventName === 'delta') onDelta?.(parsed);
    else if (eventName === 'done') {
      finalData = parsed;
      onDone?.(parsed);
    } else if (eventName === 'stopped') {
      stoppedData = { stopped: true, ...parsed };
      onStopped?.(parsed);
    } else if (eventName === 'error') {
      errorMsg = parsed.error || tr("生成回复失败");
      onError?.(errorMsg);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let eventName = 'message';
        const dataLines = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length) {
          dispatchEvent(eventName, dataLines.join('\n'));
        }
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      const stoppedPayload = { message: tr("已停止本次生成，草稿已保留") };
      onStopped?.(stoppedPayload);
      return { stopped: true, ...stoppedPayload };
    }
    throw err;
  }

  if (stoppedData) return stoppedData;
  if (errorMsg) throw new Error(errorMsg);
  return finalData;
}
