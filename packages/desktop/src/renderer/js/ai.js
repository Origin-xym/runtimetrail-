import { bridge } from './bridge.js';
import { state, modelConfigured } from './state.js';

let active = null;

function api() {
  return bridge();
}

api().onAiEvent((event) => {
  if (!active || !event || event.requestId !== active.requestId) return;
  const current = active;
  if (event.type === 'agent') {
    state.aiAgent = event.agentName || '';
    state.aiModel = event.model || '';
    if (current.onAgent) current.onAgent(event);
  } else if (event.type === 'chunk') {
    if (current.onChunk) current.onChunk(event.delta || '');
  } else if (event.type === 'done') {
    active = null;
    state.aiBusy = false;
    state.aiUsage = event.usage || state.aiUsage;
    state.aiModel = event.model || state.aiModel;
    if (current.onDone) current.onDone(event.text || '');
  } else if (event.type === 'error') {
    active = null;
    state.aiBusy = false;
    if (current.onError) current.onError(event.error || '模型请求失败');
  } else if (event.type === 'aborted') {
    active = null;
    state.aiBusy = false;
    if (current.onAbort) current.onAbort();
  }
});

export function isAiBusy() {
  return Boolean(active);
}

export async function askAi({ messages, context, cwd, onStart, onAgent, onChunk, onDone, onError, onAbort }) {
  if (active) throw new Error('上一个回答还在生成，请先停止或等待完成');
  const requestId = (crypto.randomUUID && crypto.randomUUID()) || `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  active = { requestId, onAgent, onChunk, onDone, onError, onAbort };
  state.aiBusy = true;
  state.aiRequestId = requestId;
  state.aiError = '';
  if (onStart) onStart(requestId);
  try {
    await api().aiChat({ requestId, messages, context, cwd });
  } catch (err) {
    active = null;
    state.aiBusy = false;
    if (onError) onError(err.message || String(err));
    throw err;
  }
  return requestId;
}

export function stopAi() {
  if (!active) return;
  api().aiAbort(active.requestId);
}

export function aiReady() {
  return modelConfigured();
}

export function buildPrompt({ project, file, line, selection, question, trace }) {
  const pieces = [];
  pieces.push('你是我的代码导读导师。请用中文帮我读懂下面这个项目，重点是建立可验证的代码心智模型，而不是泛泛介绍。');
  if (project) {
    pieces.push(`\n项目：${project.name || ''}\n根目录：${project.root || ''}\n技术栈：${(project.stack || []).join(' / ') || '未识别'}`);
    if (project.entryPoints && project.entryPoints.length) {
      pieces.push(`可能的入口：\n${project.entryPoints.map((p) => `- ${p.rel || p.path || p}${p.label ? `（${p.label}）` : ''}`).join('\n')}`);
    }
  }
  if (file) {
    pieces.push(`\n当前文件：${file.rel || file.path}${line ? `:${line}` : ''}`);
    if (selection) pieces.push(`\n我选中的片段：\n\`\`\`\n${selection}\n\`\`\``);
  }
  if (trace) pieces.push(`\n运行轨迹：${trace}`);
  pieces.push(`\n我的问题：${question || '请带我读懂这个项目，从入口开始。'}`);
  pieces.push('\n要求：引用代码位置时使用「相对路径:行号」；区分静态推断和运行轨迹证据；不确定的地方明确说明。');
  return pieces.join('\n');
}
