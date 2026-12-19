// Small, safe Markdown renderer for the summaries (headings, nested lists, bold/italic, code, links).
// All text is HTML-escaped first, so nothing from a page or the model can inject markup.

const esc = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function tsToSeconds(ts) {
  return ts.split(':').map(Number).reduce((acc, n) => acc * 60 + n, 0);
}

function inline(text, opts) {
  // Split out `code` spans so their contents aren't formatted.
  return text
    .split(/(`[^`]+`)/g)
    .map((chunk) => {
      if (/^`[^`]+`$/.test(chunk)) return `<code>${esc(chunk.slice(1, -1))}</code>`;
      let s = esc(chunk);
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      if (opts.timestamps) {
        s = s.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\](?!\()/g, (_, ts) =>
          `<a href="#" class="ts" data-t="${tsToSeconds(ts)}" title="Jump to ${ts} in the video">${ts}</a>`);
      }
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>');
      s = s.replace(/(^|[^\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<em>$2</em>');
      return s;
    })
    .join('');
}

export function renderMarkdown(md, opts = {}) {
  const lines = (md || '').replace(/\r/g, '').replace(/\t/g, '    ').split('\n');
  let html = '';
  let para = [];
  const lists = []; // stack of { indent, tag }

  const flushPara = () => {
    if (para.length) html += `<p>${inline(para.join(' '), opts)}</p>`;
    para = [];
  };
  const closeListsDeeperThan = (indent) => {
    while (lists.length && lists[lists.length - 1].indent > indent) {
      html += `</li></${lists.pop().tag}>`;
    }
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const indent = line.match(/^ */)[0].length;
    const item = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    const heading = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*$/);

    if (!line.trim()) { flushPara(); continue; }

    if (item && !/^\s*[-*_]{3,}\s*$/.test(line)) {
      flushPara();
      const tag = /\d/.test(item[1]) ? 'ol' : 'ul';
      closeListsDeeperThan(indent);
      if (lists.length && lists[lists.length - 1].indent === indent && lists[lists.length - 1].tag !== tag) {
        html += `</li></${lists.pop().tag}>`; // switching between bullets and numbers
      }
      const top = lists[lists.length - 1];
      if (!top || indent > top.indent) {
        html += `<${tag}><li>`;
        lists.push({ indent, tag });
      } else {
        html += '</li><li>';
      }
      html += inline(item[2], opts);
      continue;
    }

    if (heading) {
      flushPara();
      closeListsDeeperThan(-1);
      const level = Math.min(4, Math.max(2, heading[1].length));
      html += `<h${level}>${inline(heading[2], opts)}</h${level}>`;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      closeListsDeeperThan(-1);
      html += '<hr>';
      continue;
    }

    // Continuation of a list item, or a normal paragraph line.
    if (lists.length && indent > 0) {
      html += ' ' + inline(line.trim(), opts);
      continue;
    }
    closeListsDeeperThan(-1);
    para.push(line.trim());
  }
  flushPara();
  closeListsDeeperThan(-1);
  return html;
}

/**
 * Copies a summary so it pastes with its formatting (headings, bold, lists) into documents and email, and as
 * Markdown into plain-text fields.
 */
export async function copySummary({ title, url, markdown }) {
  const text = (title ? `# ${title}\n` : '') + (url ? `${url}\n` : '') + '\n' + markdown;
  const html = (title ? `<h1>${esc(title)}</h1>` : '') +
    (url ? `<p><a href="${esc(url)}">${esc(url)}</a></p>` : '') + renderMarkdown(markdown);
  try {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text.trim()], { type: 'text/plain' }),
    })]);
    return;
  } catch { /* not allowed here: try the older way */ }
  if (copyBySelection(html, text.trim())) return;
  await navigator.clipboard.writeText(text.trim());
}

// The pre-Clipboard-API way: select a hidden copy of the summary and run the browser's Copy command.
function copyBySelection(html, text) {
  const box = document.createElement('div');
  box.innerHTML = html;
  box.style.cssText = 'position:fixed;left:-9999px;top:0;white-space:pre-wrap';
  document.body.append(box);
  const onCopy = (ev) => {
    ev.clipboardData.setData('text/html', html);
    ev.clipboardData.setData('text/plain', text);
    ev.preventDefault();
  };
  document.addEventListener('copy', onCopy);
  const range = document.createRange();
  range.selectNodeContents(box);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  sel.removeAllRanges();
  document.removeEventListener('copy', onCopy);
  box.remove();
  return ok;
}
