/**
 * core/variables.mjs
 * 角色卡初始变量解析（[initvar] / tavern_helper.variables）、MVU <UpdateVariable> 增量更新（<JSONPatch> 与 _.set/add/assign）
 * 以及楼层快照回溯与提示词变量宏格式化。
 */

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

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
      let bs = 0;
      for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function splitFlowItems(inner) {
  const items = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let k = i - 1; k >= 0 && inner[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) inDouble = !inDouble;
      cur += ch;
    } else if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        if (cur.trim()) items.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function parseScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s === '{}') return {};
  if (s === '[]') return [];
  if (s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;

  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    try {
      return JSON.parse(s);
    } catch {
      const inner = s.slice(1, -1).trim();
      return inner ? splitFlowItems(inner).map(item => parseScalar(item)) : [];
    }
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      return JSON.parse(s);
    } catch {
      const inner = s.slice(1, -1).trim();
      if (!inner) return {};
      const out = {};
      for (const item of splitFlowItems(inner)) {
        const kv = splitYamlKeyValue(item.trim());
        if (kv && !UNSAFE_KEYS.has(kv[0])) {
          out[kv[0]] = kv[2] ? {} : parseScalar(kv[1]);
        }
      }
      return out;
    }
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) return num;
  }
  return s;
}

function splitYamlKeyValue(trimmed) {
  if (trimmed.endsWith(':') && !trimmed.startsWith('-')) {
    const key = parseScalar(trimmed.slice(0, -1).trim());
    return [String(key), '', true];
  }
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
      if (next === ' ' || next === '\t' || next === undefined) {
        const keyRaw = trimmed.slice(0, i).trim();
        const valRaw = trimmed.slice(i + 1).trim();
        const key = String(parseScalar(keyRaw));
        return [key, valRaw, valRaw.length === 0];
      }
    }
  }
  return null;
}

function parseYamlToValue(text) {
  const rawLines = text.split(/\r?\n/);
  const tokens = [];
  for (const rawLine of rawLines) {
    const cleaned = stripYamlComment(rawLine).replace(/\t/g, '  ');
    if (!cleaned.trim()) continue;
    const indent = cleaned.match(/^ */)?.[0].length || 0;
    const trimmed = cleaned.slice(indent).trimEnd();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    tokens.push({ indent, trimmed });
  }
  if (!tokens.length) return null;

  let pos = 0;

  function parseNode(expectedMinIndent) {
    if (pos >= tokens.length) return {};
    const first = tokens[pos];
    if (first.indent < expectedMinIndent) return {};
    if (first.trimmed.startsWith('- ') || first.trimmed === '-') {
      return parseSeq(first.indent);
    }
    return parseMap(first.indent);
  }

  function parseSeq(baseIndent) {
    const arr = [];
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.indent < baseIndent || tok.indent > baseIndent) break;
      if (!(tok.trimmed === '-' || tok.trimmed.startsWith('- '))) break;

      const rest = tok.trimmed === '-' ? '' : tok.trimmed.slice(2).trim();
      pos++;

      if (!rest) {
        if (pos < tokens.length && tokens[pos].indent > baseIndent) {
          arr.push(parseNode(baseIndent + 1));
        } else {
          arr.push(null);
        }
        continue;
      }

      const inlineKv = splitYamlKeyValue(rest);
      if (inlineKv) {
        const [k, vRaw, isEmptyVal] = inlineKv;
        const itemObj = {};
        if (!UNSAFE_KEYS.has(k)) {
          if (isEmptyVal) {
            if (pos < tokens.length && tokens[pos].indent > baseIndent) {
              itemObj[k] = parseNode(baseIndent + 1);
            } else {
              itemObj[k] = {};
            }
          } else {
            itemObj[k] = parseScalar(vRaw);
          }
        }
        // Check sibling keys indented past `- `
        const subIndent = baseIndent + 2;
        if (pos < tokens.length && tokens[pos].indent >= subIndent && !tokens[pos].trimmed.startsWith('-')) {
          const extra = parseMap(tokens[pos].indent);
          Object.assign(itemObj, extra);
        }
        arr.push(itemObj);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function parseMap(baseIndent) {
    const obj = {};
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.indent < baseIndent) break;
      if (tok.indent > baseIndent) {
        pos++;
        continue;
      }
      if (tok.trimmed === '-' || tok.trimmed.startsWith('- ')) break;

      const kv = splitYamlKeyValue(tok.trimmed);
      pos++;
      if (!kv) continue;
      const [key, valRaw, isEmptyVal] = kv;
      if (UNSAFE_KEYS.has(key)) continue;

      if (!isEmptyVal) {
        // Support multi-line block scalar (`|` or `|-` or `>`)
        if (valRaw === '|' || valRaw === '|-' || valRaw === '>' || valRaw === '>-') {
          const scalarLines = [];
          const blockBase = pos < tokens.length ? tokens[pos].indent : baseIndent + 2;
          while (pos < tokens.length && tokens[pos].indent >= Math.max(baseIndent + 1, blockBase)) {
            scalarLines.push(tokens[pos].trimmed);
            pos++;
          }
          obj[key] = scalarLines.join('\n');
        } else {
          obj[key] = parseScalar(valRaw);
        }
      } else if (pos < tokens.length && tokens[pos].indent > baseIndent) {
        obj[key] = parseNode(baseIndent + 1);
      } else {
        obj[key] = {};
      }
    }
    return obj;
  }

  return parseNode(tokens[0].indent);
}

/**
 * 解析世界书中的 `[initvar]` 内容（兼容 JSON 与缩进 YAML）。
 */
export function parseInitVarBlock(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  let cleaned = rawText.replace(/^\uFEFF/, '').trim();
  const fenceMatch = cleaned.match(/^```(?:json|yaml|yml|json5)?\s*\r?\n([\s\S]*?)```\s*$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  if (!cleaned) return null;

  if (cleaned.startsWith('{')) {
    try {
      const tolerant = cleaned.replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(tolerant);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through to YAML parser
    }
  }

  try {
    const yamlObj = parseYamlToValue(cleaned);
    return isPlainObject(yamlObj) ? yamlObj : null;
  } catch {
    return null;
  }
}

/**
 * 从角色卡内置世界书 `[initvar]`（哪怕该词条默认禁用）及 `extensions.tavern_helper.variables` 提取初始变量。
 */
export function extractCardInitVars(rawCardData, embeddedBook) {
  const entries = embeddedBook?.entries || [];
  let statData = null;

  for (const entry of entries) {
    const comment = String(entry?.comment || '');
    if (!/\[initvar\]|initvar/i.test(comment)) continue;
    const parsed = parseInitVarBlock(String(entry?.content || ''));
    if (isPlainObject(parsed)) {
      statData = isPlainObject(parsed.stat_data) ? structuredClone(parsed.stat_data) : structuredClone(parsed);
      break;
    }
  }

  const helperVars = rawCardData?.extensions?.tavern_helper?.variables;
  const extraVars = {};
  if (isPlainObject(helperVars)) {
    for (const [k, v] of Object.entries(helperVars)) {
      if (UNSAFE_KEYS.has(k)) continue;
      if (k === 'stat_data' && isPlainObject(v)) {
        statData = statData ? { ...structuredClone(v), ...statData } : structuredClone(v);
      } else {
        extraVars[k] = structuredClone(v);
      }
    }
  }

  const hasExtra = Object.keys(extraVars).length > 0;
  if (!statData && !hasExtra) return null;

  return {
    ...(statData ? { stat_data: statData } : { stat_data: {} }),
    ...extraVars
  };
}

function splitPointer(pointerStr) {
  if (typeof pointerStr !== 'string') return [];
  const stripped = pointerStr.startsWith('/') ? pointerStr.slice(1) : pointerStr;
  if (!stripped) return [];
  return stripped
    .split('/')
    .map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function isSafePathSegments(segments) {
  if (!segments.length) return false;
  return segments.every(seg => seg.length > 0 && !UNSAFE_KEYS.has(seg) && !seg.startsWith('_'));
}

function formatShortVal(val) {
  if (val === undefined) return '未设置';
  if (typeof val === 'string') return val.length > 28 ? `${val.slice(0, 28)}…` : val;
  if (typeof val === 'number' || typeof val === 'boolean' || val === null) return String(val);
  try {
    const s = JSON.stringify(val);
    return s.length > 32 ? `${s.slice(0, 32)}…` : s;
  } catch {
    return '[对象]';
  }
}

function resolveContainer(root, segments, { createMissing = false } = {}) {
  let cur = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i];
    if (UNSAFE_KEYS.has(key)) return null;
    if (Array.isArray(cur)) {
      const idx = Number.parseInt(key, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return null;
      cur = cur[idx];
    } else if (isPlainObject(cur)) {
      if (!(key in cur) || (!isPlainObject(cur[key]) && !Array.isArray(cur[key]))) {
        if (!createMissing) return null;
        cur[key] = {};
      }
      cur = cur[key];
    } else {
      return null;
    }
  }
  return cur;
}

/**
 * 在 `stat_data` 上安全执行 MVU 扩展 RFC 6902 JSONPatch 操作（含 replace / add / insert / delta / remove / move）。
 */
export function applyJsonPatchOps(statData, ops) {
  const next = isPlainObject(statData) ? structuredClone(statData) : {};
  const changes = [];
  if (!Array.isArray(ops)) return { statData: next, changes };

  for (const opObj of ops) {
    if (!isPlainObject(opObj)) continue;
    const op = String(opObj.op || '').toLowerCase();
    const segments = splitPointer(opObj.path);
    if (!isSafePathSegments(segments)) continue;

    const lastKey = segments[segments.length - 1];
    const pathLabel = segments.join('/');

    if (op === 'remove') {
      const container = resolveContainer(next, segments, { createMissing: false });
      if (Array.isArray(container)) {
        const idx = Number.parseInt(lastKey, 10);
        if (Number.isInteger(idx) && idx >= 0 && idx < container.length) {
          const prev = container[idx];
          container.splice(idx, 1);
          changes.push(`${pathLabel}: 移除 (${formatShortVal(prev)})`);
        }
      } else if (isPlainObject(container) && Object.prototype.hasOwnProperty.call(container, lastKey)) {
        const prev = container[lastKey];
        delete container[lastKey];
        changes.push(`${pathLabel}: 移除 (${formatShortVal(prev)})`);
      }
      continue;
    }

    if (op === 'move') {
      const fromSegs = splitPointer(opObj.from);
      if (!isSafePathSegments(fromSegs)) continue;
      const fromContainer = resolveContainer(next, fromSegs, { createMissing: false });
      const fromKey = fromSegs[fromSegs.length - 1];
      let movedVal;
      let hasMoved = false;
      if (Array.isArray(fromContainer)) {
        const idx = Number.parseInt(fromKey, 10);
        if (Number.isInteger(idx) && idx >= 0 && idx < fromContainer.length) {
          movedVal = fromContainer.splice(idx, 1)[0];
          hasMoved = true;
        }
      } else if (isPlainObject(fromContainer) && Object.prototype.hasOwnProperty.call(fromContainer, fromKey)) {
        movedVal = fromContainer[fromKey];
        delete fromContainer[fromKey];
        hasMoved = true;
      }
      if (!hasMoved) continue;

      const targetContainer = resolveContainer(next, segments, { createMissing: true });
      if (Array.isArray(targetContainer)) {
        if (lastKey === '-') targetContainer.push(structuredClone(movedVal));
        else {
          const idx = Math.max(0, Math.min(targetContainer.length, Number.parseInt(lastKey, 10) || 0));
          targetContainer.splice(idx, 0, structuredClone(movedVal));
        }
      } else if (isPlainObject(targetContainer)) {
        targetContainer[lastKey] = structuredClone(movedVal);
      }
      changes.push(`${fromSegs.join('/')} → ${pathLabel}`);
      continue;
    }

    const container = resolveContainer(next, segments, { createMissing: true });
    if (!container) continue;

    if (op === 'delta') {
      const deltaRaw = opObj.value;
      const curVal = Array.isArray(container)
        ? container[Number.parseInt(lastKey, 10)]
        : container[lastKey];
      const deltaNum = typeof deltaRaw === 'number'
        ? deltaRaw
        : (typeof deltaRaw === 'string' && /^-?\d+(?:\.\d+)?$/.test(deltaRaw.trim()) ? Number(deltaRaw) : NaN);

      if (Number.isFinite(deltaNum) && (curVal === undefined || typeof curVal === 'number' || (typeof curVal === 'string' && /^-?\d+(?:\.\d+)?$/.test(curVal.trim())))) {
        const nextNum = Number(curVal || 0) + deltaNum;
        if (Array.isArray(container)) {
          const idx = Number.parseInt(lastKey, 10);
          if (Number.isInteger(idx) && idx >= 0 && idx < container.length) {
            container[idx] = nextNum;
            changes.push(`${pathLabel}: ${curVal ?? 0} → ${nextNum}`);
          }
        } else {
          container[lastKey] = nextNum;
          changes.push(`${pathLabel}: ${curVal ?? 0} → ${nextNum}`);
        }
      } else if (typeof curVal === 'string' && typeof deltaRaw === 'string') {
        container[lastKey] = curVal + deltaRaw;
        changes.push(`${pathLabel}: +${formatShortVal(deltaRaw)}`);
      }
      continue;
    }

    if (op === 'replace' || op === 'add' || op === 'insert') {
      const nextVal = opObj.value === undefined ? null : structuredClone(opObj.value);
      if (Array.isArray(container)) {
        if (lastKey === '-') {
          container.push(nextVal);
          changes.push(`${pathLabel}: 新增 ${formatShortVal(nextVal)}`);
        } else {
          const idx = Number.parseInt(lastKey, 10);
          if (Number.isInteger(idx) && idx >= 0) {
            const prev = container[idx];
            if (op === 'replace' && idx < container.length) {
              container[idx] = nextVal;
            } else {
              const clamped = Math.min(idx, container.length);
              container.splice(clamped, op === 'add' ? 0 : 0, nextVal);
            }
            changes.push(`${pathLabel}: ${formatShortVal(prev)} → ${formatShortVal(nextVal)}`);
          }
        }
      } else if (isPlainObject(container)) {
        const prev = container[lastKey];
        container[lastKey] = nextVal;
        changes.push(`${pathLabel}: ${formatShortVal(prev)} → ${formatShortVal(nextVal)}`);
      }
    }
  }

  return { statData: next, changes };
}

function parseSafeJsLiteral(raw) {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1).replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      return JSON.parse(s.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * 兼容旧版 MVU `_.set('a.b', val)` / `_.add('a.b', delta)` / `_.assign('a.b', 'k', val)` 指令（纯正则+安全字面量解析，绝不使用 eval）。
 */
export function applyLegacyVarCalls(statData, blockText) {
  const next = isPlainObject(statData) ? structuredClone(statData) : {};
  const changes = [];
  if (typeof blockText !== 'string' || !blockText.trim()) return { statData: next, changes };

  const setOrAddRe = /_\.(set|add|unset)\(\s*(['"])([^'"\\]+)\2\s*(?:,\s*([\s\S]*?))?\)\s*;?/g;
  let m;
  while ((m = setOrAddRe.exec(blockText)) !== null) {
    const fn = m[1];
    const dotPath = m[3];
    const rawArg = m[4];
    const cleanPath = dotPath.replace(/^stat_data\./, '');
    const segments = cleanPath.split('.').filter(Boolean);
    if (!isSafePathSegments(segments)) continue;
    const lastKey = segments[segments.length - 1];
    const pathLabel = segments.join('/');

    if (fn === 'unset') {
      const container = resolveContainer(next, segments, { createMissing: false });
      if (isPlainObject(container) && Object.prototype.hasOwnProperty.call(container, lastKey)) {
        delete container[lastKey];
        changes.push(`${pathLabel}: 移除`);
      }
      continue;
    }

    const val = parseSafeJsLiteral(rawArg);
    if (val === undefined) continue;
    const container = resolveContainer(next, segments, { createMissing: true });
    if (!isPlainObject(container)) continue;

    if (fn === 'set') {
      const prev = container[lastKey];
      container[lastKey] = val;
      changes.push(`${pathLabel}: ${formatShortVal(prev)} → ${formatShortVal(val)}`);
    } else if (fn === 'add' && typeof val === 'number') {
      const prev = Number(container[lastKey] || 0);
      container[lastKey] = prev + val;
      changes.push(`${pathLabel}: ${prev} → ${container[lastKey]}`);
    }
  }

  const assignRe = /_\.assign\(\s*(['"])([^'"\\]+)\1\s*,\s*(['"])([^'"\\]+)\3\s*,\s*([\s\S]*?)\)\s*;?/g;
  while ((m = assignRe.exec(blockText)) !== null) {
    const parentPath = m[2].replace(/^stat_data\./, '');
    const assignKey = m[4];
    const val = parseSafeJsLiteral(m[5]);
    if (val === undefined || UNSAFE_KEYS.has(assignKey) || assignKey.startsWith('_')) continue;
    const segments = [...parentPath.split('.').filter(Boolean), assignKey];
    if (!isSafePathSegments(segments)) continue;
    const container = resolveContainer(next, segments, { createMissing: true });
    if (isPlainObject(container)) {
      container[assignKey] = val;
      changes.push(`${segments.join('/')}: → ${formatShortVal(val)}`);
    }
  }

  return { statData: next, changes };
}

function parseJsonPatchArray(candidate) {
  let jsonStr = String(candidate || '').trim();
  const fence = jsonStr.match(/^```(?:json|json5)?\s*\r?\n([\s\S]*?)```\s*$/i);
  if (fence) jsonStr = fence[1].trim();
  const noTrailing = jsonStr.replace(/,\s*([}\]])/g, '$1');

  try {
    const parsed = JSON.parse(noTrailing);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to resilient object-by-object recovery (handles missing commas between lines or malformed trailing items)
  }

  const ops = [];
  let inString = false;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < noTrailing.length; i++) {
    const ch = noTrailing[i];
    if (ch === '"') {
      let bs = 0;
      for (let k = i - 1; k >= 0 && noTrailing[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start !== -1) {
        const objText = noTrailing.slice(start, i + 1).replace(/,\s*([}\]])/g, '$1');
        try {
          const obj = JSON.parse(objText);
          if (isPlainObject(obj) && typeof obj.op === 'string') {
            ops.push(obj);
          }
        } catch { /* skip single malformed object */ }
        start = -1;
      } else if (depth < 0) {
        depth = 0;
        start = -1;
      }
    }
  }
  return ops;
}

/**
 * 解析文本中所有 `<UpdateVariable>...</UpdateVariable>` 块并返回更新后的变量快照。
 */
export function applyVariableUpdatesFromText(baseVars, rawText) {
  const source = typeof rawText === 'string' ? rawText : '';
  const hasBase = isPlainObject(baseVars);
  const blockRe = /<UpdateVariable(?:variable)?>([\s\S]*?)<\/UpdateVariable(?:variable)?>/gi;
  const blocks = [];
  let match;
  while ((match = blockRe.exec(source)) !== null) {
    blocks.push(match[1]);
  }

  if (!blocks.length) {
    return {
      variables: hasBase ? structuredClone(baseVars) : null,
      changes: [],
      hasUpdate: false
    };
  }

  const next = hasBase ? structuredClone(baseVars) : { stat_data: {} };
  if (!isPlainObject(next.stat_data)) next.stat_data = {};
  const allChanges = [];

  for (const inner of blocks) {
    const patchMatches = [...inner.matchAll(/<JSONPatch>([\s\S]*?)<\/JSONPatch>/gi)];
    const patchCandidates = patchMatches.length
      ? patchMatches.map(m => m[1])
      : [];

    if (!patchCandidates.length) {
      const bareArr = inner.match(/\[[\s\S]*?"op"[\s\S]*?\]/);
      if (bareArr) patchCandidates.push(bareArr[0]);
    }

    for (const candidate of patchCandidates) {
      const ops = parseJsonPatchArray(candidate);
      if (ops.length) {
        const res = applyJsonPatchOps(next.stat_data, ops);
        next.stat_data = res.statData;
        allChanges.push(...res.changes);
      }
    }

    const legacyRes = applyLegacyVarCalls(next.stat_data, inner);
    next.stat_data = legacyRes.statData;
    allChanges.push(...legacyRes.changes);
  }

  return {
    variables: next,
    changes: allChanges,
    hasUpdate: allChanges.length > 0 || blocks.length > 0
  };
}

/**
 * 按点路径查询变量值（兼容 `stat_data.玩家.状态.龙门币` 或 `玩家.状态.龙门币`）。
 */
export function getVariableByPath(vars, rawPath) {
  if (!isPlainObject(vars)) return undefined;
  const p = String(rawPath || '').trim();
  if (!p) return undefined;
  if (p === 'stat_data') return vars.stat_data;

  const tryWalk = (rootObj, parts) => {
    let cur = rootObj;
    for (const seg of parts) {
      if (UNSAFE_KEYS.has(seg)) return undefined;
      if (Array.isArray(cur)) {
        const idx = Number.parseInt(seg, 10);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
        cur = cur[idx];
      } else if (isPlainObject(cur) && Object.prototype.hasOwnProperty.call(cur, seg)) {
        cur = cur[seg];
      } else {
        return undefined;
      }
    }
    return cur;
  };

  const segments = p.split('.').filter(Boolean);
  const direct = tryWalk(vars, segments);
  if (direct !== undefined) return direct;

  if (segments[0] === 'stat_data' && isPlainObject(vars.stat_data)) {
    return tryWalk(vars.stat_data, segments.slice(1));
  }
  if (isPlainObject(vars.stat_data)) {
    return tryWalk(vars.stat_data, segments);
  }
  return undefined;
}

function formatNodeYaml(value, indent = 0) {
  const pad = '  '.repeat(indent);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.includes('\n') ? JSON.stringify(value) : value;
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return value.map(item => {
      if (isPlainObject(item) || Array.isArray(item)) {
        return `${pad}- ${formatNodeYaml(item, indent + 1).trimStart()}`;
      }
      return `${pad}- ${formatNodeYaml(item, 0)}`;
    }).join('\n');
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (!entries.length) return '{}';
    return entries.map(([k, v]) => {
      if (isPlainObject(v) && Object.keys(v).length > 0) {
        return `${pad}${k}:\n${formatNodeYaml(v, indent + 1)}`;
      }
      if (Array.isArray(v) && v.length > 0) {
        return `${pad}${k}:\n${formatNodeYaml(v, indent + 1)}`;
      }
      return `${pad}${k}: ${formatNodeYaml(v, 0)}`;
    }).join('\n');
  }
  return String(value);
}

/**
 * 格式化变量对象为紧致易读文本（供 `{{format_message_variable::stat_data}}` 注入提示词）。
 */
export function formatVariablesForPrompt(val, maxChars = 12000) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'object') return String(val).slice(0, maxChars);
  const text = formatNodeYaml(val, 0);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...（变量已截断）`;
}

/**
 * 计算当前对话的最新有效变量快照（按楼层倒序查找激活的 Swipe 快照，支持换一条/删楼/分支自动回溯）。
 */
export function getEffectiveChatVariables(chat, card) {
  const msgs = Array.isArray(chat?.messages) ? chat.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i];
    if (!msg) continue;
    if (Array.isArray(msg.swipes) && msg.swipes.length) {
      const idx = Math.max(0, Math.min(msg.swipeId || 0, msg.swipes.length - 1));
      const swipeVars = msg.swipes[idx]?.variables;
      if (isPlainObject(swipeVars)) return swipeVars;
    } else if (isPlainObject(msg.variables)) {
      return msg.variables;
    }
  }
  if (isPlainObject(chat?.baseVariables)) return chat.baseVariables;
  if (isPlainObject(card?.initVars)) return card.initVars;
  return null;
}
