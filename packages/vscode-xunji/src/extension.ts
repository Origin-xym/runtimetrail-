import * as vscode from 'vscode';
import type {
  DaemonStatus,
  TraceDetail,
  TraceNodeView,
  TraceSummary
} from '@xunji/protocol';

// ---------------------------------------------------------------- 配置与 API

interface XunjiConfig {
  daemonUrl: string;
  autoRefresh: boolean;
  refreshInterval: number;
  workspaceRoots: string[];
}

function readConfig(): XunjiConfig {
  const cfg = vscode.workspace.getConfiguration('xunji');
  return {
    daemonUrl: String(cfg.get('daemonUrl', 'http://127.0.0.1:9527')).replace(/\/+$/, ''),
    autoRefresh: Boolean(cfg.get('autoRefresh', true)),
    refreshInterval: Math.max(1000, Number(cfg.get('refreshInterval', 2000)) || 2000),
    workspaceRoots: cfg.get<string[]>('workspaceRoots', []) || []
  };
}

class DaemonClient {
  constructor(private readonly base: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(this.base + path, { ...init, signal: controller.signal });
      if (!res.ok) {
        let detail = '';
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          // ignore
        }
        throw new Error(`HTTP ${res.status} ${detail}`);
      }
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  traces(): Promise<{ traces: TraceSummary[] }> {
    return this.request('/v1/traces?limit=50');
  }

  trace(id: string): Promise<TraceDetail> {
    return this.request('/v1/traces/' + encodeURIComponent(id));
  }

  status(): Promise<DaemonStatus> {
    return this.request('/v1/status');
  }

  clear(): Promise<{ cleared: number }> {
    return this.request('/v1/traces', { method: 'DELETE' });
  }

  refreshIndex(): Promise<{ ok: boolean; index: unknown }> {
    return this.request('/v1/index/refresh', { method: 'POST' });
  }

  workspace(roots: string[]): Promise<unknown> {
    return this.request('/v1/workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roots })
    });
  }
}

// ---------------------------------------------------------------- 树节点

type TreeNode = TraceItem | StepItem | MessageItem;

class MessageItem extends vscode.TreeItem {
  constructor(message: string, icon = 'info') {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'xunji.message';
  }
}

function safeText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

class TraceItem extends vscode.TreeItem {
  readonly kind = 'trace';

  constructor(readonly summary: TraceSummary) {
    super(summary.title, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = 'trace:' + summary.id;
    this.description = `${summary.stepCount} 步 · ${summary.durationMs}ms`;

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${summary.title.replace(/[*_`]/g, '')}**\n\n`);
    md.appendText(`页面：${summary.page || '-'}\n`);
    md.appendText(`探针：${summary.probes.join(' + ') || '-'}\n`);
    md.appendText(`事件：${summary.eventCount} 条，折叠后 ${summary.stepCount} 步\n`);
    md.appendText(`状态：${summary.status}\n`);
    md.appendText(`ID：${summary.id}`);
    this.tooltip = md;

    this.iconPath = new vscode.ThemeIcon(
      summary.status === 'error' ? 'error' : summary.kind === 'boot' ? 'loading~spin' : 'pulse'
    );
    this.contextValue = 'xunji.trace';
  }
}

const TYPE_LABEL: Record<string, string> = {
  op: '操作',
  http: '请求',
  entry: '入口',
  call: '调用',
  db: 'SQL'
};

function iconFor(type: string): vscode.ThemeIcon {
  switch (type) {
    case 'op':
      return new vscode.ThemeIcon('person');
    case 'http':
      return new vscode.ThemeIcon('globe');
    case 'entry':
      return new vscode.ThemeIcon('sign-in');
    case 'db':
      return new vscode.ThemeIcon('database');
    default:
      return new vscode.ThemeIcon('symbol-method');
  }
}

class StepItem extends vscode.TreeItem {
  readonly kind = 'step';

  constructor(
    readonly traceId: string,
    readonly node: TraceNodeView
  ) {
    super(
      node.count > 1 ? `${node.title} ×${node.count}` : node.title,
      node.children.length
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );
    this.id = `step:${traceId}:${node.id}`;

    const parts = [TYPE_LABEL[node.type] || node.type];
    if (node.durUs) parts.push(`${node.durUs}µs`);
    if (node.statusCode) parts.push(`HTTP ${node.statusCode}`);
    if (node.count > 1) parts.push(`×${node.count}`);
    this.description = parts.join(' · ');

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${node.title.replace(/[*_`]/g, '')}**\n\n`);
    md.appendText(`类型：${TYPE_LABEL[node.type] || node.type}\n`);
    if (node.symbol) md.appendText(`符号：${node.symbol}\n`);
    if (node.file) md.appendText(`位置：${node.file}:${node.line || 1}${node.endLine && node.endLine > (node.line || 1) ? `–${node.endLine}` : ''}\n`);
    const sourceNote = (node.meta as Record<string, unknown> | undefined)?.sourceNote;
    if (typeof sourceNote === 'string' && sourceNote) md.appendText(`说明：${sourceNote}\n`);
    if (node.durUs) md.appendText(`耗时：${node.durUs}µs\n`);
    if (node.sql) {
      md.appendText('\n');
      md.appendCodeblock(node.sql, 'sql');
    }
    if (node.params && node.params.length) {
      md.appendText(`\n参数：${JSON.stringify(node.params)}`);
    }
    this.tooltip = md;

    this.iconPath = iconFor(node.type);
    this.contextValue = 'xunji.step';

    if (node.file && node.line) {
      this.command = {
        command: 'xunji.openStep',
        title: '打开源码位置',
        arguments: [this]
      };
    }
  }
}

// ---------------------------------------------------------------- 数据源

class TraceProvider implements vscode.TreeDataProvider<TreeNode> {
  private traces: TraceSummary[] = [];
  private details = new Map<string, TraceDetail>();
  private error: string | null = null;
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly client: () => DaemonClient) {}

  async refresh(): Promise<void> {
    try {
      const data = await this.client().traces();
      this.traces = data.traces || [];
      this.details.clear();
      this.error = null;
    } catch (err) {
      this.traces = [];
      this.details.clear();
      this.error = err instanceof Error ? err.message : String(err);
    }
    this.emitter.fire(undefined);
  }

  async getDetail(traceId: string): Promise<TraceDetail> {
    const cached = this.details.get(traceId);
    if (cached) return cached;
    const detail = await this.client().trace(traceId);
    this.details.set(traceId, detail);
    return detail;
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      if (this.error) {
        return [
          new MessageItem('守护进程未连接：' + this.error, 'debug-disconnect'),
          new MessageItem('点击标题栏刷新，或检查 xunji.daemonUrl', 'gear')
        ];
      }
      if (!this.traces.length) {
        return [new MessageItem('还没有轨迹。去操作一下被测软件。', 'info')];
      }
      return this.traces.map((t) => new TraceItem(t));
    }

    if (element instanceof TraceItem) {
      try {
        const detail = await this.getDetail(element.summary.id);
        return detail.roots.map((node) => new StepItem(element.summary.id, node));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return [new MessageItem('加载轨迹失败：' + msg, 'error')];
      }
    }

    if (element instanceof StepItem) {
      return element.node.children.map((node) => new StepItem(element.traceId, node));
    }

    return [];
  }
}

// ---------------------------------------------------------------- 讲解提示词

function buildPrompt(detail: TraceDetail): string {
  const s = detail.summary;
  const lines: string[] = [];
  lines.push('你是代码讲解助手。下面是一次真实用户操作的执行轨迹，');
  lines.push('由探针在运行时采集，已按 (symbol, parentSymbol) 折叠，×N 表示重复调用。');
  lines.push('请严格基于轨迹讲解，不要猜测没有出现的函数。');
  lines.push('');
  lines.push(`操作：${s.title}`);
  lines.push(`页面：${s.page || '-'}`);
  lines.push(`耗时：${s.durationMs}ms；事件 ${s.eventCount} 条；折叠后 ${s.stepCount} 步`);
  lines.push(`探针：${s.probes.join(' + ')}`);
  lines.push('');
  lines.push('执行路径（缩进表示调用层级）：');
  for (const step of detail.steps) {
    const pad = '  '.repeat(step.depth);
    const count = step.count > 1 ? ` ×${step.count}` : '';
    const loc = step.file ? ` (${step.file}:${step.line || 1}${step.endLine && step.endLine > (step.line || 1) ? `–${step.endLine}` : ''})` : '';
    lines.push(`${pad}- [${step.nodeType}] ${step.title}${count}${loc}`);
    if (step.sql) {
      lines.push(`${pad}    SQL: ${step.sql.replace(/\s+/g, ' ').slice(0, 500)}`);
    }
    if (step.params && step.params.length) {
      lines.push(`${pad}    参数: ${JSON.stringify(step.params).slice(0, 500)}`);
    }
    const meta = step.meta as Record<string, unknown> | undefined;
    if (meta && typeof meta.sourceNote === 'string' && meta.sourceNote) {
      lines.push(`${pad}    说明: ${meta.sourceNote}`);
    }
    if (meta && Array.isArray(meta.args) && meta.args.length) {
      lines.push(`${pad}    args: ${JSON.stringify(meta.args).slice(0, 500)}`);
    }
  }
  lines.push('');
  lines.push('请按三层输出：');
  lines.push('1. 功能概述：这次操作做了什么（一句话）。');
  lines.push('2. 步骤级：按路径顺序解释每一步的作用，指出循环/批量点（×N）。');
  lines.push('3. 函数级：挑 2-3 个关键函数，说明输入、输出、它和上下游的关系。');
  lines.push('最后指出这条路径里可能的性能风险或异常点；没有就说不明显。');
  return lines.join('\n');
}

// ---------------------------------------------------------------- 激活

let statusItem: vscode.StatusBarItem | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const client = () => new DaemonClient(readConfig().daemonUrl);
  const provider = new TraceProvider(client);

  const tree = vscode.window.createTreeView('xunji.traces', {
    treeDataProvider: provider,
    showCollapseAll: true
  });

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = 'xunji.openDashboard';
  statusItem.text = '$(pulse) 循迹';
  statusItem.tooltip = '循迹：点击打开调试面板';
  statusItem.show();

  let refreshing = false;

  async function updateStatus(): Promise<void> {
    if (!statusItem) return;
    try {
      const status = await client().status();
      statusItem.text = `$(pulse) 循迹 ${status.traceCount}`;
      const probes = status.probes.length;
      statusItem.tooltip =
        `轨迹 ${status.traceCount} 条 · 事件 ${status.eventCount} 条 · 探针 ${probes} 个\n` +
        `索引 ${status.index.files} 文件 / ${status.index.javaSymbols} 方法\n` +
        '点击打开调试面板';
      statusItem.backgroundColor = undefined;
    } catch {
      statusItem.text = '$(debug-disconnect) 循迹';
      statusItem.tooltip = '守护进程未连接：' + readConfig().daemonUrl;
      statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
  }

  async function refreshAll(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      await provider.refresh();
      await updateStatus();
    } finally {
      refreshing = false;
    }
  }

  function applySchedule(): void {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    const cfg = readConfig();
    if (cfg.autoRefresh) {
      timer = setInterval(() => {
        void refreshAll();
      }, cfg.refreshInterval);
    }
  }

  async function resolveDetail(arg: unknown): Promise<TraceDetail | null> {
    if (arg instanceof StepItem) {
      return provider.getDetail(arg.traceId);
    }
    if (arg instanceof TraceItem) {
      return provider.getDetail(arg.summary.id);
    }
    return null;
  }

  async function copyPromptText(text: string, message: string): Promise<void> {
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(message);
  }

  context.subscriptions.push(
    tree,
    statusItem,
    vscode.commands.registerCommand('xunji.refresh', async () => {
      await refreshAll();
    }),
    vscode.commands.registerCommand('xunji.openDashboard', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(readConfig().daemonUrl));
    }),
    vscode.commands.registerCommand('xunji.clearTraces', async () => {
      const answer = await vscode.window.showWarningMessage(
        '清空守护进程内存里的所有轨迹？轨迹本来就不落盘，重启也会丢。',
        { modal: true },
        '清空'
      );
      if (answer !== '清空') return;
      try {
        const result = await client().clear();
        void vscode.window.showInformationMessage(`已清空 ${result.cleared} 条轨迹`);
        await refreshAll();
      } catch (err) {
        void vscode.window.showErrorMessage('清空失败：' + String(err));
      }
    }),
    vscode.commands.registerCommand('xunji.refreshIndex', async () => {
      try {
        const result = await client().refreshIndex();
        const index = result.index as Record<string, unknown>;
        void vscode.window.showInformationMessage(
          `索引已重建：${index.files ?? '?'} 文件 / ${index.javaSymbols ?? '?'} 方法`
        );
      } catch (err) {
        void vscode.window.showErrorMessage('重建索引失败：' + String(err));
      }
    }),
    vscode.commands.registerCommand('xunji.openStep', async (arg: unknown) => {
      const node = arg instanceof StepItem ? arg.node : (arg as TraceNodeView | undefined);
      if (!node || !node.file || !node.line) {
        void vscode.window.showInformationMessage('该步骤没有定位到源码（可能是继承方法或框架代码）');
        return;
      }
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(node.file));
        const startLine = Math.max(0, node.line - 1);
        const lastLine = Math.min(doc.lineCount - 1, Math.max(startLine, (node.endLine || node.line) - 1));
        const range = new vscode.Range(
          startLine,
          0,
          lastLine,
          doc.lineAt(lastLine).range.end.character
        );
        const editor = await vscode.window.showTextDocument(doc, {
          preview: true,
          selection: range
        });
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      } catch (err) {
        void vscode.window.showErrorMessage('打开源码失败：' + String(err));
      }
    }),
    vscode.commands.registerCommand('xunji.openTrace', async (arg: unknown) => {
      const id = arg instanceof TraceItem ? arg.summary.id : arg instanceof StepItem ? arg.traceId : null;
      if (!id) {
        void vscode.window.showInformationMessage('请选择一条轨迹');
        return;
      }
      const base = readConfig().daemonUrl.replace(/\/+$/, '');
      await vscode.env.openExternal(vscode.Uri.parse(`${base}/#trace=${encodeURIComponent(id)}`));
    }),
    vscode.commands.registerCommand('xunji.copyPrompt', async (arg: unknown) => {
      try {
        const detail = await resolveDetail(arg);
        if (!detail) {
          void vscode.window.showInformationMessage('请选择一条轨迹或一个步骤');
          return;
        }
        await copyPromptText(buildPrompt(detail), '讲解提示词已复制到剪贴板');
      } catch (err) {
        void vscode.window.showErrorMessage('生成提示词失败：' + String(err));
      }
    }),
    vscode.commands.registerCommand('xunji.explain', async (arg: unknown) => {
      let detail: TraceDetail | null = null;
      try {
        detail = await resolveDetail(arg);
      } catch (err) {
        void vscode.window.showErrorMessage('读取轨迹失败：' + String(err));
        return;
      }
      if (!detail) {
        void vscode.window.showInformationMessage('请选择一条轨迹');
        return;
      }
      const prompt = buildPrompt(detail);

      // vscode.lm 在部分版本/发行版里不可用（例如只装了 CodeGeeX），
      // 拿不到就退化成「复制提示词」，用户可粘贴到任意模型。
      const lm = (vscode as unknown as { lm?: any }).lm;
      if (!lm || typeof lm.selectChatModels !== 'function') {
        await copyPromptText(prompt, '当前 VS Code 没有可用的语言模型接口，已复制提示词');
        return;
      }

      const cts = new vscode.CancellationTokenSource();
      try {
        const models = await lm.selectChatModels({});
        if (!models || !models.length) {
          await copyPromptText(prompt, '没有可用的语言模型，已复制提示词');
          return;
        }
        const model = models[0];
        const messages = [lm.LanguageModelChatMessage.User(prompt)];
        const response = await model.sendRequest(messages, {}, cts.token);
        let text = '';
        for await (const chunk of response.text) {
          text += chunk;
        }
        const doc = await vscode.workspace.openTextDocument({
          content: text || '模型没有返回内容。',
          language: 'markdown'
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch (err) {
        await copyPromptText(prompt, '模型调用失败，已复制提示词：' + String(err));
      } finally {
        cts.dispose();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('xunji')) {
        applySchedule();
        void refreshAll();
      }
    }),
    {
      dispose: () => {
        if (timer) clearInterval(timer);
      }
    }
  );

  // 把配置里的源码根目录同步给守护进程（可选）
  const roots = readConfig().workspaceRoots;
  if (roots.length) {
    void client()
      .workspace(roots)
      .catch((err) => console.warn('[xunji] set workspace roots failed:', err));
  }

  applySchedule();
  void refreshAll();
}

export function deactivate(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}
