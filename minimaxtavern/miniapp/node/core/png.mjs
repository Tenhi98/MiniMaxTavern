/**
 * core/png.mjs
 * 零依赖 PNG 角色卡（CCv2 `chara` / CCv3 `ccv3`）读写工具。
 * 使用纯 JS CRC32，兼容 Node 18 / 20 / 22 / 24，不依赖任何第三方库。
 */
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_PIXELS = 24_000_000;
const MAX_INFLATE_BYTES = 16 * 1024 * 1024;

// Precompute IEEE 802.3 CRC32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function isPNG(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 33 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);
}

/**
 * Validate PNG integrity and read `ccv3` (preferred) or `chara` JSON payload.
 * @param {Buffer} buffer
 * @returns {{ jsonText: string, data: object, spec: 'v3' | 'v2' }}
 */
export function readPNGCard(buffer) {
  if (!isPNG(buffer)) {
    throw new Error('文件不是有效的 PNG 图片');
  }

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height || width * height > MAX_PIXELS) {
    throw new Error('PNG 图片尺寸异常或超过限制');
  }

  let legacyText = null;
  let v3Text = null;
  let sawIEND = false;

  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const kind = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > buffer.length) {
      throw new Error('PNG 数据块已截断');
    }

    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(buffer.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error('PNG 校验和（CRC）损坏');
    }

    offset = dataEnd + 4;

    if (kind === 'IEND') {
      sawIEND = true;
      break;
    }

    if (kind !== 'tEXt' && kind !== 'iTXt' && kind !== 'zTXt') {
      continue;
    }

    const payload = buffer.subarray(dataStart, dataEnd);
    const nullIdx = payload.indexOf(0);
    if (nullIdx < 1 || nullIdx > 79) continue;

    const keyword = payload.toString('latin1', 0, nullIdx).toLowerCase();
    if (keyword !== 'ccv3' && keyword !== 'chara') continue;

    try {
      let cursor = nullIdx + 1;
      let compressed = false;

      if (kind === 'iTXt') {
        compressed = payload[cursor] === 1;
        cursor += 2; // compression flag + compression method
        // skip language tag + translated keyword (2 null-terminated strings)
        for (let skip = 0; skip < 2; skip++) {
          const nextNull = payload.indexOf(0, cursor);
          if (nextNull === -1) throw new Error('iTXt header invalid');
          cursor = nextNull + 1;
        }
      } else if (kind === 'zTXt') {
        compressed = true;
        cursor += 1; // compression method
      }

      const raw = compressed
        ? inflateSync(payload.subarray(cursor), { maxOutputLength: MAX_INFLATE_BYTES })
        : payload.subarray(cursor);

      const trimmedStart = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
      const jsonText = trimmedStart[0] === 123
        ? trimmedStart.toString('utf8')
        : Buffer.from(trimmedStart.toString('ascii').trim(), 'base64').toString('utf8');

      JSON.parse(jsonText); // verify valid JSON
      if (keyword === 'ccv3') {
        v3Text = jsonText;
      } else {
        legacyText = jsonText;
      }
    } catch {
      // ignore malformed chunk and continue scanning other chunks
    }
  }

  if (!sawIEND) {
    throw new Error('PNG 缺少结尾标记（IEND）');
  }
  const chosen = v3Text || legacyText;
  if (!chosen) {
    throw new Error('该 PNG 不包含角色卡数据（缺少 chara 或 ccv3 元数据）');
  }

  return {
    jsonText: chosen,
    data: JSON.parse(chosen),
    spec: v3Text ? 'v3' : 'v2'
  };
}

function makeTextChunk(keyword, value) {
  const typeAndData = Buffer.concat([
    Buffer.from('tEXt', 'ascii'),
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(value, 'latin1')
  ]);
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(typeAndData.length - 4);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([lengthBuf, typeAndData, crcBuf]);
}

/**
 * Write character card JSON into a PNG buffer as clean `chara` + `ccv3` tEXt chunks,
 * stripping any old `chara` / `ccv3` chunks first so re-exports never leave stale metadata.
 * @param {Buffer} pngBuffer
 * @param {string} v2JsonString
 * @param {string} [v3JsonString]
 * @returns {Buffer}
 */
export function writePNGCard(pngBuffer, v2JsonString, v3JsonString) {
  if (!isPNG(pngBuffer)) {
    throw new Error('导出目标底图不是有效的 PNG');
  }

  const keptChunks = [PNG_SIGNATURE];
  let iendChunk = null;

  for (let offset = 8; offset + 12 <= pngBuffer.length;) {
    const length = pngBuffer.readUInt32BE(offset);
    const kind = pngBuffer.toString('ascii', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > pngBuffer.length) throw new Error('PNG 结构不完整');

    const fullChunk = pngBuffer.subarray(offset, end);
    offset = end;

    if (kind === 'IEND') {
      iendChunk = fullChunk;
      break;
    }

    if (kind === 'tEXt' || kind === 'iTXt' || kind === 'zTXt') {
      const data = fullChunk.subarray(8, fullChunk.length - 4);
      const nullIdx = data.indexOf(0);
      if (nullIdx > 0 && nullIdx <= 79) {
        const kw = data.toString('latin1', 0, nullIdx).toLowerCase();
        if (kw === 'chara' || kw === 'ccv3') {
          continue; // strip stale card chunk
        }
      }
    }

    keptChunks.push(fullChunk);
  }

  if (!iendChunk) {
    throw new Error('PNG 底图缺少 IEND 块');
  }

  const b64V2 = Buffer.from(v2JsonString, 'utf8').toString('base64');
  keptChunks.push(makeTextChunk('chara', b64V2));

  if (v3JsonString) {
    const b64V3 = Buffer.from(v3JsonString, 'utf8').toString('base64');
    keptChunks.push(makeTextChunk('ccv3', b64V3));
  }

  keptChunks.push(iendChunk);
  return Buffer.concat(keptChunks);
}

function makeChunk(type, dataBuf) {
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, dataBuf]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body));
  return Buffer.concat([lenBuf, body, crcBuf]);
}

/**
 * Valid minimal 4x4 warm dark PNG buffer (computed with genuine deflate + CRC32),
 * used as fallback canvas when exporting a hand-written card without a custom avatar.
 */
export function createFallbackAvatarPNG() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0); // width = 4
  ihdr.writeUInt32BE(4, 4); // height = 4
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // 4 rows, each: filter byte 0 + 4 RGB pixels (#2A211C)
  const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3));
  for (let y = 0; y < 4; y++) {
    const rowOff = y * 13;
    rawScanlines[rowOff] = 0;
    for (let x = 0; x < 4; x++) {
      rawScanlines[rowOff + 1 + x * 3] = 0x2a;
      rawScanlines[rowOff + 2 + x * 3] = 0x21;
      rawScanlines[rowOff + 3 + x * 3] = 0x1c;
    }
  }
  const idat = deflateSync(rawScanlines);
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}
