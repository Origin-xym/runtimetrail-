import { bridge } from '../bridge.js';
import { state, setState, daemonUrl } from '../state.js';
import { setTopbar, applyTheme, setModelStatus } from '../shell.js';
import { saveConfig } from '../actions.js';
import { esc, copyText, toast } from '../utils.js';

export async function renderSettingsPage(container) {
  const config = state.config || await bridge().getConfig();
  state.config = config;
  let paths = state.paths;
  if (!paths) {
    try { paths = await bridge().getPaths(); state.paths = paths; } catch { paths = {}; }
  }
  const model = config.model || {};
  const activeAgent = config.activeAgent || null;
  const aiReady = Boolean(activeAgent || (model.baseUrl && model.model && model.hasKey));

  setTopbar('设置', '只保存在本机；API Key 会加密存储', '<button class="btn small primary" id="settingsSaveTop">保存设置</button>');
  container.innerHTML = `<div class="settings-page">
    <div class="settings-layout">
      <section class="panel settings-card">
        <div class="panel-head"><h2>外观</h2><span class="faint small">立刻生效</span></div>
        <div class="panel-body">
          <div class="field">
            <label for="setTheme">主题</label>
            <select class="select" id="setTheme">
              <option value="dark" ${config.theme !== 'light' ? 'selected' : ''}>深色（默认）</option>
              <option value="light" ${config.theme === 'light' ? 'selected' : ''}>浅色</option>
            </select>
          </div>
          <div class="faint small">只影响界面，不影响代码和轨迹。</div>
        </div>
      </section>

      <section class="panel settings-card">
        <div class="panel-head"><h2>守护进程</h2><span class="badge">${esc(config.daemonUrl || daemonUrl())}</span></div>
        <div class="panel-body">
          <div class="two-col">
            <div class="field">
              <label for="setPort">端口</label>
              <input class="input" id="setPort" type="number" min="1" max="65535" value="${esc(config.daemonPort || 9527)}" />
              <span class="hint">客户端启动守护进程时使用；默认 9527。</span>
            </div>
            <div class="field">
              <label for="setDaemonUrl">连接地址</label>
              <input class="input" id="setDaemonUrl" value="${esc(config.daemonUrl || daemonUrl())}" />
              <span class="hint">默认 http://127.0.0.1:9527；支持连接本机另一个端口。</span>
            </div>
          </div>
          <div class="faint small">首版只支持本机守护进程，不连接远程地址。修改端口后，已经启动的进程需要重启才能生效。</div>
          <label class="check" style="margin-top:12px"><input type="checkbox" id="setAutoIntegrate" ${config.autoIntegrate !== false ? 'checked' : ''} /> 打开项目后自动接入：扫描语言成分，启动守护进程、带探针的 Vite 与 Node / Python / Go / Rust / C 探针，并自动启动 Java 后端后附加 Agent</label>
        </div>
      </section>

      <section class="panel settings-card">
        <div class="panel-head"><h2>AI 模型</h2><span class="badge ${aiReady ? 'accent' : 'warn'}">${activeAgent ? `智能体：${esc(activeAgent.name)}` : (model.hasKey ? '已保存 Key' : '未配置 Key')}</span></div>
        <div class="panel-body">
          <div class="field">
            <label for="setBaseUrl">Base URL</label>
            <input class="input" id="setBaseUrl" placeholder="https://api.openai.com/v1 或兼容网关地址" value="${esc(model.baseUrl || '')}" />
            <span class="hint">使用 OpenAI 兼容的 /chat/completions 接口；可填到 /v1，也可直接填完整接口。</span>
          </div>
          <div class="two-col">
            <div class="field">
              <label for="setModel">模型名</label>
              <input class="input" id="setModel" placeholder="例如 gpt-4.1-mini、deepseek-chat" value="${esc(model.model || '')}" />
            </div>
            <div class="field">
              <label for="setApiKey">API Key</label>
              <input class="input" id="setApiKey" type="password" placeholder="${model.hasKey ? '已保存；留空不修改' : 'sk-…'}" autocomplete="off" />
              <span class="hint">由 Electron safeStorage 加密后写入本机配置，不进入页面脚本。</span>
            </div>
          </div>
          <label class="check" style="margin-bottom:12px"><input type="checkbox" id="setClearKey" /> 清除已保存的 API Key</label>
          <div class="row" style="flex-wrap:wrap">
            <button class="btn small" id="settingsTest">测试连接</button>
            <button class="btn small ghost" id="settingsCopyPrompt">复制提示词模板</button>
            <span class="faint small" id="settingsTestResult"></span>
          </div>
          <div class="settings-meta">
            <span class="badge ${aiReady ? 'accent' : ''}">${aiReady ? 'AI 导读可用' : 'AI 导读未就绪'}</span>
            ${activeAgent
              ? `<span class="badge blue">当前智能体：${esc(activeAgent.name)}</span><button class="btn small ghost" id="settingsGoAgents">管理智能体</button>`
              : '<button class="btn small ghost" id="settingsGoAgents">添加本机 Agent</button>'}
            <span class="faint small">未配置模型或智能体时，仍可用「复制提示词」把项目上下文交给任意 AI。</span>
          </div>
        </div>
      </section>

      <section class="panel settings-card">
        <div class="panel-head"><h2>本机与隐私</h2><span class="faint small">无账号 · 无云同步 · 无遥测</span></div>
        <div class="panel-body">
          <dl class="kv">
            <dt>版本</dt><dd>${esc(config.appVersion || '—')}</dd>
            <dt>平台</dt><dd>${esc(config.platform || 'win32')}</dd>
            <dt>配置目录</dt><dd class="mono">${esc(config.userData || '')}</dd>
            <dt>工程根</dt><dd class="mono">${esc((paths && paths.appRoot) || '')}</dd>
            <dt>守护进程脚本</dt><dd class="mono">${esc((paths && paths.daemonCli) || '')}</dd>
            <dt>Agent jar</dt><dd class="mono">${esc((paths && paths.agentJar) || '')}</dd>
          </dl>
          <div class="settings-actions" style="justify-content:flex-start;flex-wrap:wrap">
            <button class="btn small ghost" id="settingsOpenData">打开配置目录</button>
            <button class="btn small ghost" id="settingsCopyDiag">复制诊断信息</button>
          </div>
          <div class="faint small" style="margin-top:10px;line-height:1.7">项目源码只在你本机读取；只有在点击发送时，选中的上下文才会发给你配置的模型服务。客户端不收集遥测。API Key 不写入日志，也不发送给渲染层。</div>
        </div>
      </section>

      <div class="settings-actions">
        <button class="btn primary" id="settingsSave">保存设置</button>
      </div>
    </div>
  </div>`;

  const theme = document.getElementById('setTheme');
  theme.addEventListener('change', () => {
    applyTheme(theme.value);
  });

  const save = async () => {
    const port = Number(document.getElementById('setPort').value);
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) return toast('端口需在 1-65535 之间', 'err');
    const baseUrl = document.getElementById('setBaseUrl').value.trim();
    const modelName = document.getElementById('setModel').value.trim();
    const apiKey = document.getElementById('setApiKey').value.trim();
    const clearApiKey = document.getElementById('setClearKey').checked;
    try {
      const cfg = await saveConfig({
        theme: theme.value,
        daemonPort: port,
        daemonUrl: document.getElementById('setDaemonUrl').value.trim(),
        autoIntegrate: document.getElementById('setAutoIntegrate').checked,
        model: { baseUrl, model: modelName, apiKey, clearApiKey }
      });
      applyTheme(cfg.theme);
      setModelStatus(cfg);
      document.getElementById('setApiKey').value = '';
      toast('设置已保存', 'ok');
      setTimeout(() => window.dispatchEvent(new HashChangeEvent('hashchange')), 80);
      return cfg;
    } catch (err) {
      toast(`保存失败：${err.message || err}`, 'err');
      return null;
    }
  };

  document.getElementById('settingsSave').addEventListener('click', save);
  document.getElementById('settingsSaveTop').addEventListener('click', save);
  document.getElementById('settingsGoAgents').addEventListener('click', () => {
    window.location.hash = '#/agents';
  });

  document.getElementById('settingsTest').addEventListener('click', async () => {
    const resultEl = document.getElementById('settingsTestResult');
    const baseUrl = document.getElementById('setBaseUrl').value.trim();
    const modelName = document.getElementById('setModel').value.trim();
    const apiKey = document.getElementById('setApiKey').value.trim();
    if (!baseUrl || !modelName) return toast('先填 Base URL 和模型名', 'warn');
    resultEl.innerHTML = '<span class="spinner"></span> 测试中…';
    try {
      const result = await bridge().aiTest({ baseUrl, model: modelName, apiKey: apiKey || undefined });
      resultEl.innerHTML = `<span style="color:var(--ok)">连接成功：${esc(result.reply || 'OK')}</span>`;
    } catch (err) {
      resultEl.innerHTML = `<span style="color:var(--danger)">失败：${esc(err.message || err)}</span>`;
    }
  });

  document.getElementById('settingsCopyPrompt').addEventListener('click', () => {
    const prompt = `你是我的代码导读导师。请用中文帮我读懂一个项目：先解释入口和启动链路，再按调用顺序讲清主要模块；引用代码时使用「相对路径:行号」；明确区分静态代码推断和运行轨迹证据。\n\n当前项目：${state.project ? state.project.name : '（未打开）'}\n技术栈：${state.project ? (state.project.stack || []).join(' / ') : '（未知）'}`;
    copyText(prompt, '提示词模板已复制');
  });

  document.getElementById('settingsOpenData').addEventListener('click', async () => {
    try {
      await bridge().openPath(config.userData);
    } catch (err) {
      toast(`打开失败：${err.message || err}`, 'err');
    }
  });

  document.getElementById('settingsCopyDiag').addEventListener('click', () => {
    const diag = {
      product: 'xunji-desktop',
      version: config.appVersion,
      platform: config.platform,
      daemonUrl: config.daemonUrl,
      daemonPort: config.daemonPort,
      model: { baseUrl: config.model && config.model.baseUrl, model: config.model && config.model.model, hasKey: Boolean(config.model && config.model.hasKey) },
      project: state.project ? { name: state.project.name, root: state.project.root, stack: state.project.stack } : null,
      paths
    };
    copyText(JSON.stringify(diag, null, 2), '诊断信息已复制（不含 Key）');
  });

  return () => {};
}
