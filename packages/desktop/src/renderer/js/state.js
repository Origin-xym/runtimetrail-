export const state = {
  ready: false,
  route: 'project',
  config: null,
  paths: null,
  project: null,
  tree: null,
  treeTruncated: false,
  treeCount: 0,
  currentFile: null,
  currentLine: 1,
  currentEndLine: 1,
  fileError: '',
  expandedDirs: new Set(),
  fileFilter: '',
  daemon: null,
  integration: null,
  traces: [],
  tracesTotal: 0,
  tracesHidden: 0,
  traceStats: null,
  traceQuery: '',
  tracePaused: false,
  traceShowAll: false,
  selectedTraceId: null,
  traceDetail: null,
  selectedNode: null,
  pendingAiPrompt: '',
  aiMessages: [],
  aiBusy: false,
  aiRequestId: null,
  aiError: '',
  aiAgent: '',
  aiModel: '',
  aiUsage: null,
  cloneBusy: false,
  cloneLog: ''
};

const listeners = new Set();

export function setState(patch) {
  Object.assign(state, patch || {});
  for (const listener of listeners) {
    try { listener(state); } catch { /* ignore listener errors */ }
  }
  return state;
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function projectRoot() {
  return state.project && state.project.root ? state.project.root : '';
}

export function daemonUrl() {
  if (state.daemon && state.daemon.url) return state.daemon.url;
  if (state.config && state.config.daemonUrl) return state.config.daemonUrl;
  return `http://127.0.0.1:${(state.config && state.config.daemonPort) || 9527}`;
}

export function modelConfigured() {
  const activeAgent = state.config && state.config.activeAgent;
  if (activeAgent && activeAgent.id) return true;
  return Boolean(state.config && state.config.model && state.config.model.baseUrl && state.config.model.model && state.config.model.hasKey);
}
