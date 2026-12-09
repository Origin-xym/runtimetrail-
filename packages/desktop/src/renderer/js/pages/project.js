import { bridge } from '../bridge.js';
import { state, setState, modelConfigured } from '../state.js';
import { navigate } from '../router.js';
import {
  openProjectFlow, openRecent, cloneProject, refreshTree, openFile,
  saveConfig
} from '../actions.js';
import { askAi, stopAi, buildPrompt } from '../ai.js';
import { setTopbar, setNavCount } from '../shell.js';
import {
  esc, markdown, bindFileRefs, toast, copyText, shortPath, basename,
  extOf, selectedTextOf, debounce
} from '../utils.js';
import { highlightLines } from '../highlight.js';

let chat = [];
let codeMenu = null;

function iconFor(node) {
  if (node.type === 'dir') return '▸';
  const ext = (node.ext || '').toLowerCase();
  if (['.java', '.kt'].includes(ext)) return '☕';
  if (['.ts', '.tsx'].includes(ext)) return 'TS';
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return 'JS';
  if (ext === '.vue') return 'V';
  if (['.css', '.scss', '.less'].includes(ext)) return '#';
  if (['.json', '.yml', '.yaml', '.toml'].includes(ext)) return '{}';
  if (['.md', '.txt'].includes(ext)) return '≡';
  if (['.xml', '.html'].includes(ext)) return '<>';
  if (['.sql'].includes(ext)) return 'DB';
  if (['.py'].includes(ext)) return 'Py';
  if (['.go'].includes(ext)) return 'Go';
  if (['.rs'].includes(ext)) return 'Rs';
  return '·';
}

function flatten(node, out = [], limit = 600) {
  if (!node || out.length >= limit) return out;
  if (node.type === 'file') out.push(node.rel);
  else for (const child of node.children || []) flatten(child, out, limit);
  return out;
}

function treeMatches(node, query) {
  if (!query) return true;
  if (String(node.rel).toLowerCase().includes(query)) return true;
  return node.type === 'dir' && (node.children || []).some((child) => treeMatches(child, query));
}

function renderTreeHtml(nodes, query, depth = 0) {
  if (!nodes || !nodes.length) return '';
  return nodes.filter((node) => treeMatches(node, query)).map((node) => {
    if (node.type === 'dir') {
      const open = Boolean(query) || state.expandedDirs.has(node.rel);
      const children = renderTreeHtml(node.children || [], query, depth + 1);
      return `<div class="tree-node" data-dir-node="${esc(node.rel)}">
        <div class="tree-row" data-dir="${esc(node.rel)}" title="${esc(node.rel)}">
          <span class="tree-chevron ${open ? 'open' : ''}">▶</span>
          <span class="tree-icon dir">${open ? '▾' : '▸'}</span>
          <span class="tree-label">${esc(node.name)}</span>
        </div>
        ${open ? `<div class="tree-children">${children}</div>` : ''}
      </div>`;
    }
    const active = state.currentFile && state.currentFile.rel === node.rel;
    return `<div class="tree-row ${active ? 'active' : ''}" data-file="${esc(node.rel)}" title="${esc(node.rel)}">
      <span class="tree-chevron"></span>
      <span class="tree-icon file">${iconFor(node)}</span>
      <span class="tree-label">${esc(node.name)}</span>
    </div>`;
  }).join('');
}

function numberedExcerpt(content, targetLine, maxLines = 320) {
  const lines = String(content || '').split(/\r?\n/);
  let start = 0;
  if (lines.length > maxLines) {
    start = Math.max(0, Math.min(lines.length - maxLines, (Number(targetLine) || 1) - Math.floor(maxLines / 2)));
  }
  const slice = lines.slice(start, start + maxLines);
  const body = slice.map((line, index) => `${start + index + 1}: ${line}`).join('\n');
  return { text: body, from: start + 1, to: start + slice.length, total: lines.length };
}

function buildContext(selection = '', selectionMeta = null, question = '') {
  const p = state.project;
  if (!p) return '';
  const pieces = [];
  pieces.push(`项目名：${p.name}`);
  pieces.push(`根目录：${p.root}`);
  pieces.push(`技术栈：${(p.stack || []).join(' / ') || '未识别'}`);
  if (p.fileCount) pieces.push(`文件总数（索引时）：${p.fileCount}`);
  if (p.entryPoints && p.entryPoints.length) {
    pieces.push(`入口候选：\n${p.entryPoints.map((e) => `- ${e.rel}（${e.label}）`).join('\n')}`);
  }

  const files = [];
  for (const node of state.tree || []) flatten(node, files, 500);
  const wantsTree = /(文件树|目录结构|项目结构|整体结构|架构|分层|模块|入口|从哪.*读|从入口|阅读路线|主流程|调用链)/.test(question);
  if (wantsTree && files.length) {
    pieces.push(`文件树（最多 300 个）：\n${files.slice(0, 300).join('\n')}`);
  } else {
    const top = (state.tree || []).map((node) => `${node.rel}${node.type === 'dir' ? '/' : ''}`).slice(0, 30);
    if (top.length) pieces.push(`顶层目录/文件：\n${top.join('\n')}`);
    const keyFiles = files.filter((rel) => /(^|[\\/])(package\.json|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|Cargo\.toml|go\.mod|pyproject\.toml|requirements\.txt|README\.md|vite\.config\.(?:js|ts)|tsconfig\.json|docker-compose\.yml)$/i.test(rel)).slice(0, 40);
    if (keyFiles.length) pieces.push(`关键工程文件：\n${keyFiles.join('\n')}`);
  }

  if (state.currentFile) {
    const f = state.currentFile;
    const wantsFile = Boolean(selection) || /(这个文件|当前文件|这段|这行|这里|该文件|此文件|代码|函数|方法|类|实现|逻辑|bug|报错|异常|接口|调用)/.test(question);
    if (wantsFile) {
      const excerpt = numberedExcerpt(f.content, state.currentLine, 300);
      pieces.push(`当前打开文件：${f.rel}（共 ${excerpt.total} 行，以下为第 ${excerpt.from}-${excerpt.to} 行）`);
      pieces.push('```\n' + excerpt.text + '\n```');
      if (state.currentLine) pieces.push(`当前光标/选中行：${f.rel}:${state.currentLine}`);
    } else {
      pieces.push(`当前打开文件（未附带全文，只有路径）：${f.rel}${state.currentLine ? `:${state.currentLine}` : ''}`);
    }
    if (selection) {
      const where = selectionMeta && selectionMeta.rel
        ? `（${selectionMeta.rel}:${selectionMeta.from}-${selectionMeta.to}）`
        : '';
      pieces.push(`用户在当前文件中选中的代码${where}：\n\`\`\`\n${selection.slice(0, 6000)}\n\`\`\``);
    }
  }
  if (state.traceDetail) {
    const d = state.traceDetail;
    pieces.push(`当前查看的运行轨迹：${d.summary.title}（${d.summary.id}），耗时 ${d.summary.durationMs}ms，步骤 ${d.summary.stepCount}，错误 ${d.summary.errorCount}`);
    const selected = state.selectedNode;
    if (selected) {
      pieces.push(`选中的轨迹节点：${selected.type} ${selected.title}${selected.symbol ? `（${selected.symbol}）` : ''}${selected.file ? `，源码 ${selected.file}:${selected.line || 1}` : ''}${selected.sql ? `，SQL：${selected.sql}` : ''}`);
    }
  }
  pieces.push('注意：以上是静态文件内容；如果提到运行行为，请标明是否有轨迹证据。');
  return pieces.join('\n\n');
}

function recentChatMessages(messages, maxMessages = 8, maxChars = 8000) {
  const kept = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    const content = String(item && item.content || '');
    if (kept.length && (kept.length >= maxMessages || chars + content.length > maxChars)) break;
    kept.unshift({ role: item.role, content });
    chars += content.length;
  }
  return kept;
}

function setBusyUi() {
  const send = document.getElementById('aiSend');
  const input = document.getElementById('aiInput');
  if (!send) return;
  if (state.aiBusy) {
    send.textContent = '■';
    send.title = '停止生成';
    send.classList.add('stop');
    if (input) input.disabled = false;
  } else {
    send.textContent = '➤';
    send.title = '发送（Ctrl+Enter）';
    send.classList.remove('stop');
  }
}

function messagesHtml() {
  if (!chat.length) {
    const p = state.project;
    const entry = (p && p.entryPoints && p.entryPoints[0]) ? p.entryPoints[0] : null;
    return `<div class="ai-empty">
      <b>先建立一张代码地图</b>
      我会基于你打开的文件和项目结构回答，引用会标成可点击的 <span class="mono">路径:行号</span>。<br>
      没有运行轨迹时，我会明确说这是静态推断。
      <div class="quick-grid">
        <button class="quick-btn" data-prompt="带我读这个项目：从入口开始，按调用顺序讲清楚主要流程。">从入口开始读</button>
        <button class="quick-btn" data-prompt="为这个项目生成一条 30 分钟的阅读路线，按文件给出顺序和理由。">生成阅读路线</button>
        <button class="quick-btn" data-prompt="这个项目的前端和后端是怎么连起来的？请从请求链路讲。">前后端怎么连</button>
        <button class="quick-btn" data-prompt="列出 5 个我需要先验证的代码假设，并给出验证方法。">列出待验证假设</button>
      </div>
      ${entry ? `<div class="entry-suggestion">入口建议：<button class="entry-chip" data-file="${esc(entry.rel)}" data-line="${entry.line || 1}" title="${esc(entry.rel)}:${entry.line || 1}"><span class="entry-label">${esc(entry.label || '入口')}</span><span class="entry-path mono">${esc(entry.rel)}:${entry.line || 1}</span></button></div>` : ''}
    </div>`;
  }
  return chat.map((m, index) => {
    if (m.role === 'user') {
      return `<div class="ai-msg user"><div class="avatar">你</div><div class="ai-bubble">${esc(m.content).replace(/\n/g, '<br>')}</div></div>`;
    }
    const streaming = m.streaming ? 'streaming' : '';
    const content = m.error
      ? `${m.content || ''}${m.content ? '<br><br>' : ''}<span style="color:var(--danger)">${esc(m.error)}</span>`
      : markdown(m.content || (m.streaming ? '' : '（没有返回内容）'));
    return `<div class="ai-msg assistant ${streaming}" data-msg-index="${index}"><div class="avatar">AI</div><div class="ai-bubble">${content}</div></div>`;
  }).join('');
}

function updateStreamingBubble(message) {
  const nodes = document.querySelectorAll('.ai-msg.assistant');
  const node = nodes[nodes.length - 1];
  if (!node) return;
  const bubble = node.querySelector('.ai-bubble');
  if (bubble) bubble.innerHTML = markdown(message.content || '');
  const scroll = document.getElementById('aiMessages');
  if (scroll) scroll.scrollTop = scroll.scrollHeight;
}

function updateWaitingBubble(seconds) {
  const nodes = document.querySelectorAll('.ai-msg.assistant');
  const node = nodes[nodes.length - 1];
  if (!node) return;
  const bubble = node.querySelector('.ai-bubble');
  if (!bubble) return;
  bubble.innerHTML = `<span class="ai-waiting">正在生成回答 · 已等待 ${seconds}s</span>`;
  const scroll = document.getElementById('aiMessages');
  if (scroll) scroll.scrollTop = scroll.scrollHeight;
}

function renderMessages() {
  const box = document.getElementById('aiMessages');
  if (!box) return;
  box.innerHTML = messagesHtml();
  bindFileRefs(box, (file, line) => openFile(file, line));
  box.querySelectorAll('[data-prompt]').forEach((button) => {
    button.addEventListener('click', () => sendMessage(button.dataset.prompt));
  });
  box.scrollTop = box.scrollHeight;
}

function updateContextChips() {
  const box = document.getElementById('aiContext');
  if (!box) return;
  const chips = [];
  if (state.currentFile) {
    const line = state.currentLine ? `:${state.currentLine}` : '';
    chips.push(`<span class="context-chip" title="${esc(state.currentFile.rel)}">${esc(shortPath(state.currentFile.rel, 44))}${line}</span>`);
  }
  if (state.traceDetail) chips.push(`<span class="context-chip">轨迹：${esc(state.traceDetail.summary.title)}</span>`);
  const selection = selectedTextOf(document.getElementById('aiInput'));
  if (selection) chips.push(`<span class="context-chip">选中 ${selection.split(/\r?\n/).length} 行</span>`);
  box.innerHTML = chips.join('');
  const copyBtn = document.getElementById('aiCopyPrompt');
  if (copyBtn) copyBtn.disabled = !state.project;
}

async function sendMessage(text, options = {}) {
  const question = String(text || '').trim();
  if (!question) return;
  if (!state.project) {
    toast('请先打开一个项目', 'warn');
    return;
  }
  if (state.aiBusy) {
    toast('上一个回答还在生成，可以先点停止', 'warn');
    return;
  }
  if (!modelConfigured()) {
    toast('尚未配置模型或智能体。可以先“复制提示词”，或到设置页配置。', 'warn', 5200);
    return;
  }
  const input = document.getElementById('aiInput');
  const explicitSelection = String(options.selection || '').trim();
  const selection = explicitSelection || selectedTextOf(input);
  const selectionMeta = options.selectionMeta || null;
  chat.push({ role: 'user', content: question });
  chat.push({ role: 'assistant', content: '', streaming: true });
  state.aiMessages = chat;
  if (input) input.value = '';
  renderMessages();
  setBusyUi();
  const waitingStarted = Date.now();
  let waitingTimer = setInterval(() => {
    const last = chat[chat.length - 1];
    if (last && last.streaming && !last.content) {
      updateWaitingBubble(Math.floor((Date.now() - waitingStarted) / 1000));
    }
  }, 1000);
  const stopWaiting = () => {
    if (waitingTimer) {
      clearInterval(waitingTimer);
      waitingTimer = null;
    }
  };
  updateWaitingBubble(0);
  try {
    const apiMessages = recentChatMessages(
      chat.filter((m) => !m.streaming).map((m) => ({ role: m.role, content: m.content }))
    );
    await askAi({
      messages: apiMessages,
      context: buildContext(selection, selectionMeta, question),
      cwd: state.project.root,
      onStart: () => { setBusyUi(); },
      onChunk: (delta) => {
        const last = chat[chat.length - 1];
        if (!last.content) stopWaiting();
        last.content += delta;
        updateStreamingBubble(last);
      },
      onDone: (full) => {
        stopWaiting();
        const last = chat[chat.length - 1];
        last.streaming = false;
        if (full && !last.content) last.content = full;
        if (!last.content) last.content = '（模型没有返回内容）';
        state.aiMessages = chat;
        renderMessages();
        setBusyUi();
      },
      onError: (error) => {
        stopWaiting();
        const last = chat[chat.length - 1];
        last.streaming = false;
        last.error = error;
        state.aiMessages = chat;
        state.aiError = error;
        renderMessages();
        setBusyUi();
        toast(`模型请求失败：${error}`, 'err', 6000);
      },
      onAbort: () => {
        stopWaiting();
        const last = chat[chat.length - 1];
        last.streaming = false;
        last.content += '\n\n（已停止生成）';
        state.aiMessages = chat;
        renderMessages();
        setBusyUi();
      }
    });
  } catch (err) {
    stopWaiting();
    const last = chat[chat.length - 1];
    if (last && last.streaming) {
      last.streaming = false;
      last.error = err.message || String(err);
      state.aiMessages = chat;
      renderMessages();
    }
    setBusyUi();
  }
}

function lineRangeInfo(from, to, file = state.currentFile) {
  if (!file) return null;
  const lines = String(file.content || '').split(/\r?\n/);
  const start = Math.max(1, Math.min(lines.length, Number(from) || 1));
  const end = Math.max(start, Math.min(lines.length, Number(to) || start));
  return {
    from: start,
    to: end,
    text: lines.slice(start - 1, end).join('\n'),
    file
  };
}

function codeSelectionInfo() {
  const pane = document.getElementById('sourcePaneBody');
  const selection = window.getSelection();
  if (!pane || !selection || !selection.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!pane.contains(range.commonAncestorContainer)) return null;
  const elementOf = (node) => (node && node.nodeType === 1 ? node : node && node.parentElement);
  const startRow = elementOf(range.startContainer)?.closest?.('.code-line');
  const endRow = elementOf(range.endContainer)?.closest?.('.code-line');
  if (!startRow || !endRow) return null;
  const start = Number(startRow.dataset.line);
  const end = Number(endRow.dataset.line);
  if (!start || !end) return null;
  return lineRangeInfo(Math.min(start, end), Math.max(start, end));
}

function hideCodeContextMenu() {
  if (!codeMenu) return;
  codeMenu.remove();
  codeMenu = null;
}

function showCodeContextMenu(event, info) {
  if (!info || !info.file) return;
  hideCodeContextMenu();
  const oneLine = info.from === info.to;
  const menu = document.createElement('div');
  menu.className = 'code-context-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `
    <div class="code-context-head">
      <span class="mono" title="${esc(info.file.rel)}">${esc(shortPath(info.file.rel, 46))}</span>
      <span>第 ${info.from}${oneLine ? '' : `–${info.to}`} 行 · ${oneLine ? '当前行' : `${info.to - info.from + 1} 行`}</span>
    </div>
    <button type="button" role="menuitem" data-code-action="explain">
      <span class="code-context-glyph">✦</span>
      <span class="code-context-copy">
        <b>用 AI 解释${oneLine ? '这一行' : '选中代码'}</b>
        <small>带着文件和行号提问</small>
      </span>
    </button>
    <button type="button" role="menuitem" data-code-action="copy">
      <span class="code-context-glyph">⧉</span>
      <span class="code-context-copy"><b>复制${oneLine ? '这一行' : '选中代码'}</b></span>
    </button>`;
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const x = Math.max(8, Math.min(Number(event.clientX) || 12, window.innerWidth - rect.width - 8));
  const y = Math.max(8, Math.min(Number(event.clientY) || 12, window.innerHeight - rect.height - 8));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.classList.add('visible');
  menu.querySelector('[data-code-action="explain"]').addEventListener('click', () => {
    hideCodeContextMenu();
    explainCodeInfo(info);
  });
  menu.querySelector('[data-code-action="copy"]').addEventListener('click', () => {
    hideCodeContextMenu();
    copyText(info.text, '已复制选中代码');
  });
  codeMenu = menu;
}

function markCodeSelection(info) {
  const pane = document.getElementById('sourcePaneBody');
  if (!pane || !info || !info.file || !state.currentFile || info.file.rel !== state.currentFile.rel) return;
  pane.querySelectorAll('.code-line.code-selected').forEach((el) => el.classList.remove('code-selected'));
  pane.querySelectorAll('.code-line.target').forEach((el) => el.classList.remove('target'));
  for (let line = info.from; line <= info.to; line += 1) {
    pane.querySelector(`.code-line[data-line="${line}"]`)?.classList.add('code-selected');
  }
  const first = pane.querySelector(`.code-line[data-line="${info.from}"]`);
  if (first) first.classList.add('target');
  state.currentLine = info.from;
  updateContextChips();
}

async function explainCodeInfo(info) {
  if (!info) return;
  markCodeSelection(info);
  const oneLine = info.from === info.to;
  const question = oneLine
    ? `请解释这一行代码（第 ${info.from} 行）：它在做什么，关键变量和调用关系是什么，有哪些边界情况或潜在问题？`
    : `请解释我选中的这段代码（第 ${info.from}–${info.to} 行）：它整体在做什么，按关键步骤说明，并指出边界情况或潜在问题。`;
  await sendMessage(question, {
    selection: info.text,
    selectionMeta: { rel: info.file.rel, from: info.from, to: info.to }
  });
}

document.addEventListener('mousedown', (event) => {
  if (codeMenu && !codeMenu.contains(event.target)) hideCodeContextMenu();
}, true);
document.addEventListener('scroll', hideCodeContextMenu, true);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideCodeContextMenu();
});
window.addEventListener('resize', hideCodeContextMenu);

function renderSourcePane() {
  const pane = document.getElementById('sourcePaneBody');
  const head = document.getElementById('sourceHeadMeta');
  if (!pane) return;
  hideCodeContextMenu();
  pane.oncontextmenu = null;
  if (state.fileError && !state.currentFile) {
    pane.innerHTML = `<div class="code-placeholder"><div class="big">!</div><div>${esc(state.fileError)}</div></div>`;
    return;
  }
  const file = state.currentFile;
  if (!file) {
    const entries = (state.project && state.project.entryPoints) || [];
    pane.innerHTML = `<div class="code-placeholder">
      <div class="big">⌁</div>
      <div>从左侧选择一个文件开始阅读。<br>也可以从入口建议开始：</div>
      ${entries.length ? `<div class="empty-actions" style="margin-top:16px">${entries.slice(0, 6).map((e) => `<button class="btn small" data-entry="${esc(e.rel)}" data-entry-line="${e.line || 1}">${esc(e.label)} <span class="mono faint">${esc(e.rel)}</span></button>`).join('')}</div>` : ''}
    </div>`;
    pane.querySelectorAll('[data-entry]').forEach((button) => {
      button.addEventListener('click', () => openFile(button.dataset.entry, Number(button.dataset.entryLine) || 1));
    });
    if (head) head.innerHTML = '<span class="source-sub">尚未选择文件</span>';
    return;
  }
  const lines = String(file.content || '').split(/\r?\n/);
  const max = 5000;
  const truncated = lines.length > max;
  const target = Number(state.currentLine) || 1;
  const rangeEnd = Math.max(target, Number(state.currentEndLine) || target);
  const highlighted = highlightLines(lines.slice(0, max).join('\n'), file.ext);
  const html = lines.slice(0, max).map((line, index) => {
    const no = index + 1;
    const inRange = no > target && no <= rangeEnd;
    return `<div class="code-line ${no === target ? 'target' : ''} ${inRange ? 'range' : ''}" data-line="${no}"><span class="line-no">${no}</span><span class="line-code">${highlighted[index] || (esc(line) || ' ')}</span></div>`;
  }).join('');
  pane.innerHTML = `${html}${truncated ? `<div class="code-placeholder">文件较大，仅显示前 ${max} 行（共 ${lines.length} 行）。</div>` : ''}`;
  if (head) {
    head.innerHTML = `<div class="source-meta">
      <span class="source-path" title="${esc(file.path)}">${esc(file.rel)}</span>
      <span class="source-sub">${(file.size / 1024).toFixed(1)} KB · ${lines.length} 行 · ${esc(file.ext || '')}</span>
      <span class="source-hint">选中代码右键，可让 AI 解释</span>
    </div>`;
  }
  const targetEl = pane.querySelector('.code-line.target');
  if (targetEl) targetEl.scrollIntoView({ block: 'center' });
  pane.onclick = (event) => {
    const row = event.target.closest('.code-line');
    if (!row) return;
    const line = Number(row.dataset.line);
    if (!line) return;
    pane.querySelectorAll('.code-line.target').forEach((el) => el.classList.remove('target'));
    pane.querySelectorAll('.code-line.range').forEach((el) => el.classList.remove('range'));
    pane.querySelectorAll('.code-line.code-selected').forEach((el) => el.classList.remove('code-selected'));
    row.classList.add('target');
    state.currentLine = line;
    state.currentEndLine = line;
    updateContextChips();
  };
  pane.oncontextmenu = (event) => {
    const row = event.target.closest('.code-line');
    if (!row) return;
    const line = Number(row.dataset.line);
    if (!line) return;
    event.preventDefault();
    const selected = codeSelectionInfo();
    const info = selected && line >= selected.from && line <= selected.to
      ? selected
      : lineRangeInfo(line, line);
    showCodeContextMenu(event, info);
  };
}

function renderTree() {
  const box = document.getElementById('fileTree');
  if (!box) return;
  if (!state.tree) {
    box.innerHTML = '<div class="empty-state" style="padding:30px 12px"><span class="spinner"></span><p style="margin-top:10px">读取文件树…</p></div>';
    return;
  }
  const query = String(document.getElementById('fileFilter')?.value || '').trim().toLowerCase();
  const html = renderTreeHtml(state.tree, query);
  box.innerHTML = html || `<div class="empty-state" style="padding:24px 10px"><p>没有匹配的文件</p></div>`;
}

function renderAiHeader() {
  const badge = modelConfigured()
    ? `<span class="badge accent">${esc(state.config.model.model)}</span>`
    : '<span class="badge warn">模型未配置</span>';
  return badge;
}

function renderWorkspace(container) {
  hideCodeContextMenu();
  const p = state.project;
  container.innerHTML = `<div class="project-page">
    <div class="project-toolbar">
      <span class="project-name">${esc(p.name)}</span>
      ${(p.stack || []).slice(0, 6).map((tag) => `<span class="badge">${esc(tag)}</span>`).join('')}
      <span class="faint small">${state.treeCount || p.fileCount || 0} 个文件</span>
      <span class="spacer"></span>
      <button class="btn small ghost" id="projRefreshTree">刷新文件树</button>
      <button class="btn small ghost" id="projSyncWorkspace">同步轨迹工作区</button>
    </div>
    <div class="project-body">
      <section class="file-pane">
        <div class="pane-head"><span class="title">文件</span><span class="faint small">${state.treeCount || 0}</span><span class="spacer"></span><span class="faint small">${state.treeTruncated ? '已截断' : ''}</span></div>
        <div class="file-search"><input class="input" id="fileFilter" placeholder="筛选路径…" value="${esc(state.fileFilter || '')}" /></div>
        <div class="pane-body" id="fileTree"></div>
      </section>
      <section class="source-pane">
        <div class="pane-head source-head">
          <div id="sourceHeadMeta" style="min-width:0;flex:1"></div>
          <button class="btn small ghost" id="sourceCopyPath">复制路径</button>
          <button class="btn small ghost" id="sourceOpenEditor">在编辑器打开</button>
        </div>
        <div class="pane-body code-scroll" id="sourcePaneBody"></div>
      </section>
      <section class="ai-pane">
        <div class="pane-head">
          <span class="title">AI 导读</span>
          <span class="spacer"></span>
          <span id="aiModelBadge">${renderAiHeader()}</span>
          <button class="btn small ghost" id="aiNewChat" title="清空当前对话">新对话</button>
        </div>
        <div class="ai-messages" id="aiMessages"></div>
        <div class="ai-composer">
          <div class="ai-context" id="aiContext"></div>
          <div class="ai-input-row">
            <textarea class="textarea" id="aiInput" placeholder="问它：这个文件在做什么？Ctrl+Enter 发送"></textarea>
            <button class="ai-send" id="aiSend" title="发送（Ctrl+Enter）">➤</button>
          </div>
          <div class="row" style="margin-top:5px">
            <span class="ai-hint">回答会引用“路径:行号”，点击可跳转</span>
            <span class="spacer" style="flex:1"></span>
            <button class="btn small ghost" id="aiCopyPrompt">复制提示词</button>
            <button class="btn small ghost" id="aiRoute" title="让 AI 生成阅读路线">阅读路线</button>
          </div>
        </div>
      </section>
    </div>
  </div>`;

  renderTree();
  renderSourcePane();
  renderMessages();
  updateContextChips();
  setBusyUi();

  const filter = document.getElementById('fileFilter');
  if (filter) {
    filter.addEventListener('input', debounce(() => {
      state.fileFilter = filter.value;
      renderTree();
    }, 120));
  }
  document.getElementById('projRefreshTree').addEventListener('click', async () => {
    toast('正在刷新文件树…');
    await refreshTree();
  });
  document.getElementById('projSyncWorkspace').addEventListener('click', async () => {
    const { syncWorkspace } = await import('../actions.js');
    try {
      const result = await syncWorkspace();
      if (result) toast('已把当前项目设为轨迹工作区', 'ok');
      else toast('守护进程未连接，请先到接入向导启动', 'warn');
    } catch (err) {
      toast(`同步失败：${err.message || err}`, 'err');
    }
  });

  const tree = document.getElementById('fileTree');
  tree.addEventListener('click', (event) => {
    const dir = event.target.closest('[data-dir]');
    if (dir) {
      const rel = dir.dataset.dir;
      if (state.expandedDirs.has(rel)) state.expandedDirs.delete(rel);
      else state.expandedDirs.add(rel);
      renderTree();
      return;
    }
    const file = event.target.closest('[data-file]');
    if (file) openFile(file.dataset.file, 1);
  });

  const source = document.getElementById('sourcePaneBody');
  source.addEventListener('mouseup', () => {
    const selection = window.getSelection();
    if (selection && String(selection).trim() && selection.anchorNode && source.contains(selection.anchorNode)) {
      updateContextChips();
    }
  });

  document.getElementById('sourceCopyPath').addEventListener('click', () => {
    if (!state.currentFile) return toast('尚未选择文件', 'warn');
    copyText(state.currentFile.path, '已复制文件路径');
  });
  document.getElementById('sourceOpenEditor').addEventListener('click', async () => {
    if (!state.currentFile) return toast('尚未选择文件', 'warn');
    const uri = `vscode://file/${encodeURI(state.currentFile.path.replace(/\\/g, '/'))}:${state.currentLine || 1}`;
    const { openExternal } = await import('../actions.js');
    await openExternal(uri);
  });

  const input = document.getElementById('aiInput');
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      sendMessage(input.value);
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(150, Math.max(56, input.scrollHeight))}px`;
    updateContextChips();
  });
  input.addEventListener('select', updateContextChips);
  input.addEventListener('mouseup', updateContextChips);

  document.getElementById('aiSend').addEventListener('click', () => {
    if (state.aiBusy) stopAi();
    else sendMessage(input.value);
  });
  document.getElementById('aiNewChat').addEventListener('click', () => {
    if (state.aiBusy) return toast('请先停止当前回答', 'warn');
    chat = [];
    state.aiMessages = [];
    renderMessages();
    updateContextChips();
  });
  const modelBadge = document.getElementById('aiModelBadge');
  if (modelBadge) {
    modelBadge.title = '打开模型设置';
    modelBadge.style.cursor = 'pointer';
    modelBadge.addEventListener('click', () => navigate('settings'));
  }
  document.getElementById('aiCopyPrompt').addEventListener('click', () => {
    const selection = selectedTextOf(input);
    const question = input.value.trim() || '请带我读懂这个项目，从入口开始。';
    const prompt = buildPrompt({
      project: state.project,
      file: state.currentFile,
      line: state.currentLine,
      selection,
      question,
      trace: state.traceDetail ? `${state.traceDetail.summary.title}（${state.traceDetail.summary.id}）` : ''
    });
    copyText(`${prompt}\n\n【项目上下文（本机读取）】\n${buildContext(selection)}`, '提示词和项目上下文已复制');
  });
  document.getElementById('aiRoute').addEventListener('click', () => {
    sendMessage('请为这个项目生成一条分阶段的阅读路线：按文件给出顺序、每步读什么、为什么读、读完后应该能回答什么问题。控制在 30-60 分钟能走完的第一条主线。');
  });
}

function recentHtml(recent) {
  if (!recent || !recent.length) {
    return '<div class="faint small" style="padding:6px 2px">还没有最近项目。打开一个目录后会出现在这里。</div>';
  }
  return recent.slice(0, 6).map((item, index) => `<button class="recent-item" data-recent="${index}">
    <b>${esc(item.name || basename(item.root))}</b>
    <span>${esc((item.stack || []).join(' · ') || '通用项目')}</span>
    <span class="recent-path" title="${esc(item.root)}">${esc(item.root)}</span>
  </button>`).join('');
}

async function renderWelcome(container) {
  let recent = [];
  try { recent = await bridge().recentProjects(); } catch { /* ignore */ }
  const entries = (state.project && state.project.entryPoints) || [];
  container.innerHTML = `<div class="welcome">
    <div>
      <div class="welcome-hero">
        <div class="welcome-kicker">READ · TRACE · UNDERSTAND</div>
        <h2>先读懂代码，<br><span>再相信它真的会跑。</span></h2>
        <p>循迹是一个给个人开发者用的「AI 代码导读台」。打开你自己用 AI 写的项目，或者刚拉下来的开源项目，让 AI 带你从入口读到调用链；需要证据时，再接上运行轨迹，看看代码实际走了哪条路。</p>
        <div class="welcome-actions">
          <button class="btn primary" id="welcomeOpen">打开本地文件夹</button>
          <button class="btn" id="welcomeSetup">先看接入向导</button>
        </div>
        <div class="welcome-grid">
          <div class="welcome-card"><b>静态就能读</b><span>不需要预先接探针。文件树、入口识别、AI 导读和可点击引用。</span></div>
          <div class="welcome-card"><b>轨迹是证据</b><span>需要验证时，再启动守护进程，看真实请求怎么穿过前后端。</span></div>
          <div class="welcome-card"><b>不替你改代码</b><span>首版只读、只讲解、只给接入命令，不改你的启动脚本。</span></div>
        </div>
        <div class="clone-box">
          <div class="row">
            <input class="input" id="cloneUrl" placeholder="或粘贴 GitHub / Gitee 仓库地址，浅克隆到本地" />
            <button class="btn" id="cloneBtn">克隆并打开</button>
          </div>
          <div class="hint">只支持 http(s) 或 git@ 地址；需要本机已安装 Git。克隆目标目录会弹窗选择。</div>
          <div class="log-box hidden" id="cloneLog" style="margin-top:9px"></div>
        </div>
      </div>
    </div>
    <aside class="panel recent-panel">
      <div class="panel-head"><h2>最近项目</h2><span class="faint small">本机</span></div>
      <div class="panel-body"><div class="recent-list" id="recentList">${recentHtml(recent)}</div></div>
    </aside>
  </div>`;

  document.getElementById('welcomeOpen').addEventListener('click', openProjectFlow);
  document.getElementById('welcomeSetup').addEventListener('click', () => navigate('setup'));
  const cloneBtn = document.getElementById('cloneBtn');
  const cloneInput = document.getElementById('cloneUrl');
  const doClone = async () => {
    if (state.cloneBusy) return;
    cloneBtn.disabled = true;
    cloneBtn.innerHTML = '<span class="spinner"></span> 克隆中…';
    try {
      await cloneProject(cloneInput.value);
    } finally {
      cloneBtn.disabled = false;
      cloneBtn.textContent = '克隆并打开';
    }
  };
  cloneBtn.addEventListener('click', doClone);
  cloneInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') doClone();
  });
  document.getElementById('recentList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-recent]');
    if (!button) return;
    const item = recent[Number(button.dataset.recent)];
    if (item) openRecent(item);
  });

  const logEl = document.getElementById('cloneLog');
  const onProgress = (event) => {
    logEl.classList.remove('hidden');
    logEl.textContent = event.detail || '';
    logEl.scrollTop = logEl.scrollHeight;
  };
  const onState = () => {
    if (state.cloneLog) {
      logEl.classList.remove('hidden');
      logEl.textContent = state.cloneLog;
    }
  };
  window.addEventListener('xunji:clone-progress', onProgress);
  window.addEventListener('xunji:clone-state', onState);
  return () => {
    window.removeEventListener('xunji:clone-progress', onProgress);
    window.removeEventListener('xunji:clone-state', onState);
  };
}

export async function renderProjectPage(container) {
  chat = Array.isArray(state.aiMessages) ? state.aiMessages.slice() : [];
  state.aiMessages = chat;

  if (!state.project) {
    setTopbar('项目阅读', '打开本地项目，或从 Git 地址克隆一个仓库', '<button class="btn small" id="topOpenProject">打开项目</button>');
    document.getElementById('topOpenProject')?.addEventListener('click', openProjectFlow);
    return renderWelcome(container);
  }

  setTopbar(
    state.project.name,
    '静态导读 + 可选的运行轨迹证据',
    `<button class="btn small" id="topOpenOther">打开其他项目</button>
     <button class="btn small primary" id="topAsk">让 AI 带读</button>`
  );
  document.getElementById('topOpenOther')?.addEventListener('click', openProjectFlow);
  document.getElementById('topAsk')?.addEventListener('click', () => {
    const input = document.getElementById('aiInput');
    if (input) {
      input.focus();
      input.scrollIntoView({ block: 'nearest' });
    }
  });

  renderWorkspace(container);

  const onFileOpen = () => {
    renderTree();
    renderSourcePane();
    updateContextChips();
  };
  const onFileError = () => {
    renderSourcePane();
    updateContextChips();
  };
  const onTreeLoaded = () => {
    renderTree();
  };
  const onAskAi = (event) => {
    const prompt = event && event.detail ? String(event.detail) : '';
    if (prompt) sendMessage(prompt);
  };
  window.addEventListener('xunji:file-open', onFileOpen);
  window.addEventListener('xunji:file-error', onFileError);
  window.addEventListener('xunji:tree-loaded', onTreeLoaded);
  window.addEventListener('xunji:ask-ai', onAskAi);
  return () => {
    window.removeEventListener('xunji:file-open', onFileOpen);
    window.removeEventListener('xunji:file-error', onFileError);
    window.removeEventListener('xunji:tree-loaded', onTreeLoaded);
    window.removeEventListener('xunji:ask-ai', onAskAi);
  };
}
