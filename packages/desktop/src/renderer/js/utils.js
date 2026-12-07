const FILE_REF_RE = /([A-Za-z0-9_@.\-/\\]+\.(?:java|kt|kts|xml|yml|yaml|properties|sql|js|mjs|cjs|jsx|ts|tsx|vue|svelte|css|scss|html|json|md|py|go|rs|toml|ini|sh|ps1|bat))[:：](\d+)/g;

export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatMs(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '0ms';
  if (n < 1) return `${Math.round(n * 1000)}μs`;
  if (n < 1000) return `${n < 10 ? n.toFixed(1) : Math.round(n)}ms`;
  return `${(n / 1000).toFixed(n < 10000 ? 2 : 1)}s`;
}

export function formatUs(us) {
  return formatMs((Number(us) || 0) / 1000);
}

export function timeAgo(timestamp) {
  const ts = Number(timestamp);
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 1000) return '刚刚';
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function shortPath(rel, max = 64) {
  const value = String(rel || '');
  if (value.length <= max) return value;
  const parts = value.split('/');
  const tail = parts.slice(-2).join('/');
  return `…/${tail.length > max - 2 ? tail.slice(-(max - 2)) : tail}`;
}

export function toast(message, type = '', timeout = 3200) {
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = String(message || '');
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(5px)';
    el.style.transition = 'opacity .18s, transform .18s';
    setTimeout(() => el.remove(), 220);
  }, timeout);
}

export async function copyText(text, label = '已复制') {
  const value = String(text == null ? '' : text);
  try {
    if (window.xunji && window.xunji.copyText) {
      await window.xunji.copyText(value);
    } else {
      await navigator.clipboard.writeText(value);
    }
    toast(label, 'ok');
  } catch (err) {
    toast(`复制失败：${err.message || err}`, 'err');
  }
}

export function markdown(text) {
  const blocks = [];
  let src = String(text || '').replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const index = blocks.length;
    blocks.push(`<pre><code data-lang="${esc(lang.trim())}">${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000CODE${index}\u0000`;
  });

  src = esc(src);
  src = src.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  src = src.replace(/^### (.+)$/gm, '<h4>$1</h4>');
  src = src.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  src = src.replace(/^# (.+)$/gm, '<h3>$1</h3>');
  src = src.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  src = src.replace(/(^|\n)[-*] (.+)(?=\n|$)/g, '$1• $2');
  src = src.replace(/(^|\n)(\d+)\. (.+)(?=\n|$)/g, '$1$2. $3');
  src = src.replace(/\n{2,}/g, '</p><p>');
  src = src.replace(/\n/g, '<br>');
  src = `<p>${src}</p>`;
  src = src.replace(/<p><\/p>/g, '');
  src = src.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => blocks[Number(i)] || '');
  src = src.replace(FILE_REF_RE, (_m, file, line) => (
    `<button class="file-ref" data-file="${esc(file)}" data-line="${esc(line)}">${esc(file)}:${esc(line)}</button>`
  ));
  return src;
}

export function bindFileRefs(container, onOpen) {
  if (!container || container.dataset.fileRefsBound === '1') return;
  container.dataset.fileRefsBound = '1';
  container.addEventListener('click', (event) => {
    const target = event.target.closest('.file-ref');
    if (!target) return;
    event.preventDefault();
    const file = target.getAttribute('data-file');
    const line = Number(target.getAttribute('data-line')) || 1;
    onOpen(file, line);
  });
}

export function debounce(fn, wait = 180) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function selectedTextOf(textarea) {
  if (!textarea) return '';
  try {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    if (start != null && end != null && end > start) return textarea.value.slice(start, end);
  } catch {
    // ignore
  }
  return '';
}

export function basename(file) {
  return String(file || '').replace(/\\/g, '/').split('/').pop() || '';
}

export function extOf(file) {
  const base = basename(file);
  const index = base.lastIndexOf('.');
  return index > 0 ? base.slice(index + 1).toLowerCase() : '';
}

export function escapeAttr(value) {
  return esc(value).replace(/\n/g, ' ');
}
