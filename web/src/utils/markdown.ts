/**
 * 轻量 Markdown 渲染器（无第三方依赖，输出已转义的 HTML）。
 * 覆盖聊天场景常用语法：标题、粗体/斜体/删除线、行内代码、代码块、
 * 有序/无序列表（支持缩进嵌套）、引用、分割线、链接/自动链接、GFM 表格。
 *
 * 安全约定：所有文本先 HTML 转义，链接仅放行 http/https/mailto；
 * 原始 HTML 不会被当作标签输出（始终以文本显示）。
 */

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const LIST_RE = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/;

/** 剥掉链接末尾的标点与不成对的右括号（与 LinkText 行为一致） */
function trimUrl(raw: string): string {
  let href = raw.replace(/[.,;:!?，。；：！？]+$/, '');
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (href.endsWith(close) && (href.split(open).length - 1) < (href.split(close).length - 1)) {
      href = href.slice(0, -1);
    }
  }
  return href;
}

function linkHtml(href: string, labelHtml: string): string {
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
}

/** 行内渲染：代码 span / 图片 / 链接 / 自动链接先占位，再转义并处理强调语法 */
function inline(src: string): string {
  const stash: string[] = [];
  const put = (html: string) => `\u0000${stash.push(html) - 1}\u0001`;
  let s = src;

  // 反斜杠转义：\* \_ 等按字面输出
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!~>|])/g, (_, c: string) => put(escapeHtml(c)));

  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, (_, code: string) => put(`<code>${escapeHtml(code)}</code>`));

  // 图片：不加载外链图片，按链接展示（alt || url）
  s = s.replace(/!\[([^\]\n]*)\]\(\s*([^\s)\n]+)(?:\s+"[^"\n]*")?\s*\)/g, (_, alt: string, url: string) => {
    const href = trimUrl(url);
    if (!SAFE_URL.test(href)) return put(escapeHtml(alt || url));
    return put(linkHtml(href, inline(alt) || escapeHtml(url)));
  });

  // 链接 [text](url "title")
  s = s.replace(/\[([^\]\n]+)\]\(\s*([^\s)\n]+)(?:\s+"[^"\n]*")?\s*\)/g, (_, label: string, url: string) => {
    const href = trimUrl(url);
    if (!SAFE_URL.test(href)) return put(`${escapeHtml(label)} (${escapeHtml(url)})`);
    return put(linkHtml(href, inline(label)));
  });

  // 剩余文本整体转义
  s = escapeHtml(s);

  // 自动链接（裸 URL）；占位符中的 \u0000 不参与匹配
  s = s.replace(/https?:\/\/[^\s\u0000]+/g, (m: string) => {
    const href = trimUrl(m);
    if (!href) return m;
    const tail = m.slice(href.length);
    return `${put(linkHtml(href, escapeHtml(href)))}${escapeHtml(tail)}`;
  });

  // 强调语法
  s = s
    .replace(/\*\*\*([^\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*(\S(?:[^*\n]*?\S)?)\*(?!\*)/g, '<em>$1</em>')
    .replace(/~~(\S(?:[^~\n]*?\S)?)~~/g, '<del>$1</del>')
    .replace(/(?<![\w])__([^\n]+?)__(?![\w])/g, '<strong>$1</strong>')
    .replace(/(?<![\w])_(\S(?:[^_\n]*?\S)?)_(?![\w])/g, '<em>$1</em>');

  // 还原占位符（链接文本里可能嵌套占位符，多还原几轮）
  for (let round = 0; round < 3 && s.includes('\u0000'); round++) {
    s = s.replace(/\u0000(\d+)\u0001/g, (_, idx: string) => stash[Number(idx)] ?? '');
  }
  return s;
}

interface ListLine { indent: number; ordered: boolean; text: string }

/** 从行数组中构建（可嵌套）列表 HTML */
function renderList(items: ListLine[], start: number, baseIndent: number): { html: string; next: number } {
  const tag = items[start].ordered ? 'ol' : 'ul';
  let html = `<${tag}>`;
  let i = start;
  while (i < items.length) {
    const it = items[i];
    if (it.indent < baseIndent) break;
    let inner = '';
    let next = i + 1;
    if (next < items.length && items[next].indent > baseIndent) {
      const nested = renderList(items, next, items[next].indent);
      inner = nested.html;
      next = nested.next;
    }
    html += `<li>${inline(it.text)}${inner}</li>`;
    i = next;
  }
  html += `</${tag}>`;
  return { html, next: i };
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isTableSep(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-');
}

function cellAlign(sep: string): string {
  const s = sep.trim();
  if (s.startsWith(':') && s.endsWith(':')) return ' class="md-ta-center"';
  if (s.endsWith(':')) return ' class="md-ta-right"';
  return '';
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i];
  if (/^\s{0,3}(#{1,6})\s+/.test(line)) return true;
  if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) return true;
  if (/^\s{0,3}>\s?/.test(line)) return true;
  if (/^\s*(```|~~~)/.test(line)) return true;
  if (LIST_RE.test(line)) return true;
  if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) return true;
  return false;
}

/** 块级渲染：返回安全的 HTML 片段 */
export function renderMarkdown(src: string): string {
  const lines = (src || '').replace(/\r\n?/g, '\n').split('\n');
  let html = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // 代码块
    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) {
      const mark = fence[1];
      const lang = line.trim().slice(3).trim().replace(/[^\w+-]/g, '');
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(mark)) { body.push(lines[i]); i++; }
      if (i < lines.length) i++;
      html += `<pre><code${lang ? ` class="lang-${lang}"` : ''}>${escapeHtml(body.join('\n'))}</code></pre>`;
      continue;
    }

    // 标题
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      const level = h[1].length;
      html += `<h${level}>${inline(h[2])}</h${level}>`;
      i++;
      continue;
    }

    // 分割线
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { html += '<hr/>'; i++; continue; }

    // 引用（递归渲染内部块）
    if (/^\s{0,3}>\s?/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        inner.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      html += `<blockquote>${renderMarkdown(inner.join('\n'))}</blockquote>`;
      continue;
    }

    // 表格（GFM）
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      const seps = splitRow(lines[i + 1]);
      i += 2;
      const body: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isTableSep(lines[i])) {
        body.push(splitRow(lines[i]));
        i++;
      }
      let table = '<table><thead><tr>';
      head.forEach((cell, idx) => { table += `<th${cellAlign(seps[idx] ?? '')}>${inline(cell)}</th>`; });
      table += '</tr></thead>';
      if (body.length) {
        table += '<tbody>';
        for (const row of body) {
          table += '<tr>';
          for (let c = 0; c < head.length; c++) {
            table += `<td${cellAlign(seps[c] ?? '')}>${inline(row[c] ?? '')}</td>`;
          }
          table += '</tr>';
        }
        table += '</tbody>';
      }
      table += '</table>';
      html += table;
      continue;
    }

    // 列表（可嵌套）
    if (LIST_RE.test(line)) {
      const items: ListLine[] = [];
      const baseMatch = line.match(LIST_RE)!;
      const firstOrdered = !!baseMatch[3];
      const baseIndent = baseMatch[1].length;
      while (i < lines.length) {
        const cur = lines[i];
        if (!cur.trim()) {
          // 空行后若仍是同类型、同缩进的列表项则继续同一列表，否则列表结束
          const nxt = lines[i + 1];
          const nm = nxt ? nxt.match(LIST_RE) : null;
          if (nm && !!nm[3] === firstOrdered && nm[1].length === baseIndent) { i++; continue; }
          break;
        }
        const m = cur.match(LIST_RE);
        if (!m) break;
        // 同层出现不同类型标记（有序 <-> 无序）时视为新列表
        if (!!m[3] !== firstOrdered && m[1].length <= baseIndent) break;
        items.push({ indent: m[1].length, ordered: !!m[3], text: m[4] });
        i++;
      }
      const res = renderList(items, 0, items[0].indent);
      html += res.html;
      continue;
    }

    // 段落：连续非空且非块起始行
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      buf.push(lines[i].trim());
      i++;
    }
    if (buf.length) html += `<p>${buf.map((l) => inline(l)).join('<br>')}</p>`;
    else i++;
  }
  return html;
}
