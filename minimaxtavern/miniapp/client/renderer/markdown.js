/**
 * renderer/markdown.js
 * 安全轻量级角色扮演 Markdown 渲染器（100% XSS 转义，零脚本执行）。
 * 支持：段落、斜体动作描写、粗体、中文/英文引号高亮、引用块、列表、代码块与分隔线。
 */

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function renderInline(rawLine) {
  let s = escapeHtml(rawLine);

  // Inline code `...`
  const codeSlots = [];
  s = s.replace(/`([^`\n]+)`/g, (_, code) => {
    const token = `\x00CODE${codeSlots.length}\x00`;
    codeSlots.push(`<code>${code}</code>`);
    return token;
  });

  // Bold **...** and __...__
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  // Italic *...*
  s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
  // Chinese / literary quotes highlight 「...」 and “...”
  s = s.replace(/(「[^」\n]+」|“[^”\n]+”)/g, '<span class="rp-quote">$1</span>');

  // Restore inline code
  s = s.replace(/\x00CODE(\d+)\x00/g, (_, i) => codeSlots[Number(i)] || '');
  return s;
}

export function renderSafeMarkdown(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return '';

  // Protect fenced code blocks first
  const blocks = [];
  const placeholderText = source.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(`<pre><code class="lang-${escapeHtml(lang)}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\n\n\x00BLOCK${idx}\x00\n\n`;
  });

  const chunks = placeholderText.split(/\n{2,}/);
  const htmlParts = [];

  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;

    if (/^\x00BLOCK(\d+)\x00$/.test(trimmed)) {
      const idx = Number(trimmed.match(/\d+/)[0]);
      htmlParts.push(blocks[idx]);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      htmlParts.push('<hr />');
      continue;
    }

    const lines = trimmed.split('\n');

    // Heading
    if (lines.length === 1 && /^#{1,4}\s+/.test(trimmed)) {
      const m = trimmed.match(/^(#{1,4})\s+(.*)$/);
      const level = Math.min(4, m[1].length);
      htmlParts.push(`<h${level}>${renderInline(m[2])}</h${level}>`);
      continue;
    }

    // Blockquote
    if (lines.every(l => /^\s*>\s?/.test(l))) {
      const inner = lines.map(l => renderInline(l.replace(/^\s*>\s?/, ''))).join('<br />');
      htmlParts.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // Unordered list
    if (lines.every(l => /^\s*[-*•]\s+/.test(l))) {
      const items = lines.map(l => `<li>${renderInline(l.replace(/^\s*[-*•]\s+/, ''))}</li>`).join('');
      htmlParts.push(`<ul>${items}</ul>`);
      continue;
    }

    htmlParts.push(`<p>${lines.map(renderInline).join('<br />')}</p>`);
  }

  return htmlParts.join('');
}
