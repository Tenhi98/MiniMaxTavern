/**
 * core/host-models.mjs
 * 只读扫描宿主 `~/.minimax/config.yaml` 中的非敏感模型目录（仅提取 provider/model 名称、显示名与上下文上限），
 * 严禁读取或暴露任何 options、apiKey、headers、baseURL 或凭证字段。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_ID_RE = /^[a-zA-Z0-9._-]{1,64}\/[a-zA-Z0-9._:-]{1,128}$/;

export function isValidModelId(id) {
  return typeof id === 'string' && !id.includes('..') && MODEL_ID_RE.test(id);
}

export const DEFAULT_HOST_MODELS = [
  {
    id: 'minimax/MiniMax-M4',
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'MiniMax-M4',
    label: 'M4',
    contextLimit: 400000,
    outputLimit: 128000
  },
  {
    id: 'minimax/DeepSeek-Flash',
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'DeepSeek-Flash',
    label: 'DeepSeek-Flash-1214',
    contextLimit: 400000,
    outputLimit: 128000
  },
  {
    id: 'minimax/MiniMax-M3.1-Flash',
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'MiniMax-M3.1-Flash',
    label: 'M3.1-Flash',
    contextLimit: 512000,
    outputLimit: 128000
  },
  {
    id: 'minimax/MiniMax-M3',
    providerId: 'minimax',
    providerName: 'MiniMax',
    modelId: 'MiniMax-M3',
    label: 'M3',
    contextLimit: 512000,
    outputLimit: 128000
  }
];

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (ch === '"' && i > 0 && line[i - 1] === '\\') {
        // Count consecutive backslashes before quote
        let bs = 0;
        for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs++;
        if (bs % 2 === 1) continue;
      }
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function unquoteScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\');
  }
  return s;
}

function splitKeyValue(trimmed) {
  // Handle YAML key: value while allowing colons inside model IDs like qwen2.5:7b:
  if (trimmed.endsWith(':')) {
    return [unquoteScalar(trimmed.slice(0, -1).trim()), ''];
  }
  // Look for ': ' or ':\t'
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && trimmed[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let k = i - 1; k >= 0 && trimmed[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) inDouble = !inDouble;
    } else if (ch === ':' && !inSingle && !inDouble) {
      const next = trimmed[i + 1];
      if (next === ' ' || next === '\t') {
        return [
          unquoteScalar(trimmed.slice(0, i).trim()),
          trimmed.slice(i + 1).trim()
        ];
      }
    }
  }
  return null;
}

/**
 * 解析宿主 config.yaml 中的安全模型目录元数据（零密钥读取）。
 */
export function parseHostConfigYaml(yamlText) {
  const clean = String(yamlText || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);

  let defaultModel = '';
  const providers = [];

  let inProvider = false;
  let providerIndent = null;
  let currentProvider = null;
  let propIndent = null;
  let section = null; // 'models' | 'model_order' | null
  let modelIndent = null;
  let currentModel = null;
  let modelPropIndent = null;
  let inLimit = false;
  let limitIndent = null;

  for (const rawLine of lines) {
    const noComment = stripYamlComment(rawLine);
    if (!noComment.trim()) continue;

    const indentMatch = noComment.match(/^ */);
    const indent = indentMatch ? indentMatch[0].length : 0;
    const trimmed = noComment.slice(indent).trimEnd();
    if (!trimmed) continue;

    if (indent === 0) {
      inProvider = false;
      providerIndent = null;
      currentProvider = null;
      propIndent = null;
      section = null;
      modelIndent = null;
      currentModel = null;
      modelPropIndent = null;
      inLimit = false;
      limitIndent = null;

      const kv = splitKeyValue(trimmed);
      if (!kv) continue;
      const [key, val] = kv;
      if (key === 'defaultModel') {
        const candidate = unquoteScalar(val);
        if (isValidModelId(candidate)) defaultModel = candidate;
      } else if (key === 'provider' && !val) {
        inProvider = true;
      }
      continue;
    }

    if (!inProvider) continue;

    if (providerIndent === null) {
      if (trimmed.startsWith('-')) continue;
      providerIndent = indent;
    }

    if (indent < providerIndent) {
      inProvider = false;
      currentProvider = null;
      continue;
    }

    if (indent === providerIndent) {
      const kv = splitKeyValue(trimmed);
      currentProvider = null;
      propIndent = null;
      section = null;
      modelIndent = null;
      currentModel = null;
      modelPropIndent = null;
      inLimit = false;
      limitIndent = null;

      if (kv && kv[0] && !kv[1]) {
        currentProvider = {
          id: kv[0],
          name: kv[0],
          models: [],
          modelOrder: []
        };
        providers.push(currentProvider);
      }
      continue;
    }

    if (!currentProvider) continue;

    if (propIndent === null) {
      if (trimmed.startsWith('-')) continue;
      propIndent = indent;
    }

    if (indent === propIndent) {
      section = null;
      modelIndent = null;
      currentModel = null;
      modelPropIndent = null;
      inLimit = false;
      limitIndent = null;

      const kv = splitKeyValue(trimmed);
      if (!kv) continue;
      const [key, val] = kv;
      // Strictly whitelist non-secret keys only: name, models, model_order
      if (key === 'name' && val) {
        currentProvider.name = unquoteScalar(val) || currentProvider.id;
      } else if (key === 'models' && !val) {
        section = 'models';
      } else if (key === 'model_order' && !val) {
        section = 'model_order';
      }
      continue;
    }

    if (indent > propIndent) {
      if (section === 'model_order') {
        if (trimmed.startsWith('-')) {
          const item = unquoteScalar(trimmed.slice(1).trim());
          if (item) currentProvider.modelOrder.push(item);
        }
        continue;
      }

      if (section === 'models') {
        if (modelIndent === null) {
          if (trimmed.startsWith('-')) continue;
          modelIndent = indent;
        }

        if (indent === modelIndent) {
          currentModel = null;
          modelPropIndent = null;
          inLimit = false;
          limitIndent = null;

          const kv = splitKeyValue(trimmed);
          if (kv && kv[0]) {
            currentModel = {
              modelId: kv[0],
              label: kv[0],
              contextLimit: 0,
              outputLimit: 0
            };
            currentProvider.models.push(currentModel);
          }
          continue;
        }

        if (!currentModel || indent < modelIndent) continue;

        if (modelPropIndent === null) {
          if (trimmed.startsWith('-')) continue;
          modelPropIndent = indent;
        }

        if (indent === modelPropIndent) {
          inLimit = false;
          limitIndent = null;
          const kv = splitKeyValue(trimmed);
          if (!kv) continue;
          const [key, val] = kv;
          // Strictly whitelist non-secret per-model fields: name, limit
          if (key === 'name' && val) {
            currentModel.label = unquoteScalar(val) || currentModel.modelId;
          } else if (key === 'limit' && !val) {
            inLimit = true;
          }
          continue;
        }

        if (inLimit && indent > modelPropIndent) {
          if (limitIndent === null) {
            if (trimmed.startsWith('-')) continue;
            limitIndent = indent;
          }
          if (indent === limitIndent) {
            const kv = splitKeyValue(trimmed);
            if (!kv) continue;
            const [lk, lv] = kv;
            if (lk === 'context') {
              const n = Number.parseInt(unquoteScalar(lv), 10);
              if (Number.isFinite(n) && n > 0) currentModel.contextLimit = n;
            } else if (lk === 'output') {
              const n = Number.parseInt(unquoteScalar(lv), 10);
              if (Number.isFinite(n) && n > 0) currentModel.outputLimit = n;
            }
          }
        }
      }
    }
  }

  const models = [];
  const seenIds = new Set();

  for (const prov of providers) {
    const orderMap = new Map();
    prov.modelOrder.forEach((mId, idx) => {
      if (!orderMap.has(mId)) orderMap.set(mId, idx);
    });

    const indexed = prov.models.map((m, idx) => ({ m, idx }));
    indexed.sort((a, b) => {
      const oa = orderMap.has(a.m.modelId) ? orderMap.get(a.m.modelId) : Number.MAX_SAFE_INTEGER;
      const ob = orderMap.has(b.m.modelId) ? orderMap.get(b.m.modelId) : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.idx - b.idx;
    });

    for (const { m } of indexed) {
      const fullId = `${prov.id}/${m.modelId}`;
      if (!isValidModelId(fullId) || seenIds.has(fullId)) continue;
      seenIds.add(fullId);
      models.push({
        id: fullId,
        providerId: prov.id,
        providerName: prov.name || prov.id,
        modelId: m.modelId,
        label: m.label || m.modelId,
        contextLimit: m.contextLimit || 0,
        outputLimit: m.outputLimit || 0
      });
    }
  }

  return { defaultModel, models };
}

function makeAdHocModelEntry(fullId, flags = {}) {
  const slash = fullId.indexOf('/');
  const providerId = fullId.slice(0, slash);
  const modelId = fullId.slice(slash + 1);
  return {
    id: fullId,
    providerId,
    providerName: providerId,
    modelId,
    label: modelId,
    contextLimit: 0,
    outputLimit: 0,
    ...flags
  };
}

export function createHostModelCatalog({ configPath } = {}) {
  const targetPath = configPath || path.join(os.homedir(), '.minimax', 'config.yaml');
  let cached = null; // { mtimeMs, parsed }

  function readLatest() {
    try {
      const stat = fs.statSync(targetPath);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached.parsed;
      }
      const raw = fs.readFileSync(targetPath, 'utf8');
      const parsed = parseHostConfigYaml(raw);
      cached = { mtimeMs: stat.mtimeMs, parsed };
      return parsed;
    } catch {
      cached = null;
      return { defaultModel: '', models: [] };
    }
  }

  function refresh() {
    cached = null;
    return readLatest();
  }

  function list({ sessionModel = '', savedModel = '' } = {}) {
    const parsed = readLatest();
    const hasParsed = Array.isArray(parsed.models) && parsed.models.length > 0;
    const source = hasParsed ? 'host-config' : 'builtin-fallback';
    const baseList = hasParsed ? parsed.models : DEFAULT_HOST_MODELS;

    const models = [];
    const seen = new Set();
    for (const item of baseList) {
      if (!item || !isValidModelId(item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      models.push({ ...item });
    }

    if (isValidModelId(sessionModel) && !seen.has(sessionModel)) {
      seen.add(sessionModel);
      models.unshift(makeAdHocModelEntry(sessionModel, { fromSession: true }));
    }

    if (isValidModelId(savedModel) && savedModel !== 'follow-session' && !seen.has(savedModel)) {
      seen.add(savedModel);
      models.push(makeAdHocModelEntry(savedModel, { custom: true }));
    }

    return {
      source,
      defaultModel: parsed.defaultModel || 'minimax/MiniMax-M4',
      models
    };
  }

  return {
    list,
    refresh
  };
}
