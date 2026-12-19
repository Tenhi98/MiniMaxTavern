import { tr } from './i18n.js';

export function cardFileStem(card) {
  if (!card) return tr("MiniMaxTavern-全部角色卡-") + new Date().toISOString().slice(0, 10);
  const name = Array.from(card.name || '').slice(0, 80).join('')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '');
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name) ? '_' + name : name || tr("角色卡");
}

// 在用户点击时立即调用。null 表示宿主不支持，空字符串表示用户已取消。
export async function saveCardAs(card, stem) {
  if (typeof window.showSaveFilePicker !== 'function') return null;
  const png = { description: tr("PNG 角色卡"), accept: { 'image/png': ['.png'] } };
  const json = { description: tr("JSON 角色卡"), accept: { 'application/json': ['.json'] } };
  const zip = { description: tr("ZIP 压缩包（PNG + JSON）"), accept: { 'application/zip': ['.zip'] } };
  let handle;
  try {
    handle = await window.showSaveFilePicker({
      id: 'minimaxtavern-cards',
      startIn: 'downloads',
      suggestedName: stem + (card ? '.png' : '.zip'),
      excludeAcceptAllOption: true,
      types: card ? [png, json, zip] : [{ ...zip, description: tr("ZIP 压缩包（全部 PNG 角色卡）") }]
    });
  } catch (err) {
    if (err.name === 'AbortError') return '';
    if (['SecurityError', 'NotSupportedError', 'NotAllowedError'].includes(err.name)) return null;
    throw err;
  }
  const format = handle.name.match(/\.(png|json|zip)$/i)?.[1].toLowerCase();
  if (!format || (!card && format !== 'zip')) {
    throw new Error(card ? tr("请使用 .png、.json 或 .zip 扩展名") : tr("全部角色卡请保存为 .zip"));
  }
  const url = card ? '/api/card/export/' + encodeURIComponent(card.id) + '?format=' + format
    : '/api/card/export-all';
  const res = await fetch(url, { cache: 'no-store' });
  const mime = { png: 'image/png', json: 'application/json', zip: 'application/zip' }[format];
  if (!res.ok || res.headers.get('content-type')?.split(';')[0] !== mime || !res.body) {
    throw new Error(tr("角色卡导出失败，未写入文件"));
  }
  await res.body.pipeTo(await handle.createWritable());
  return handle.name;
}
