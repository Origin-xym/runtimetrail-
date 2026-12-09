import { bridge } from '../bridge.js';
import { state } from '../state.js';
import { setTopbar, setModelStatus } from '../shell.js';
import { esc, toast } from '../utils.js';

function typeMeta(config, type) {
  return (config.agentTypes || []).find((item) => item.type === type) || {};
}

function initials(type) {
  const map = {
    codebuddy: 'CB', doubao: '豆', claude: 'CL', codex: 'CX', gemini: 'GM', qwen: 'QW',
    copilot: 'GH', opencode: 'OC', trae: 'TR', qoder: 'QD', hermes: 'HM',
    cursor: 'CU', amp: 'AP', droid: 'DR', kiro: 'KI'
  };
  return map[type] || 'AI';
}

function statusInfo(runtime) {
  const status = runtime && runtime.status ? runtime.status : 'unknown';
  if (status === 'ready') return { cls: 'accent', text: '可用' };
  if (status === 'error') return { cls: 'err', text: '异常' };
  if (status === 'testing') return { cls: 'warn', text: '测试中' };
  return { cls: '', text: '未测试' };
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString('zh-CN');
}

function usageText(usage) {
  if (!usage) return '还没有调用记录';
  const parts = [];
  if (usage.inputTokens != null) parts.push(`${formatNumber(usage.inputTokens)} in`);
  if (usage.outputTokens != null) parts.push(`${formatNumber(usage.outputTokens)} out`);
  if (usage.credits) parts.push(`${formatNumber(usage.credits)} credits`);
  if (usage.costUsd) parts.push(`$${Number(usage.costUsd).toFixed(4)}`);
  return parts.join(' · ') || '还没有调用记录';
}

function timeText(value) {
  if (!value) return '尚未测试';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '尚未测试';
  return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function getConfig() {
  return state.config || {};
}

function activeSummary(config) {
  const active = config.activeAgent;
  if (active) {
    const meta = typeMeta(config, active.type);
    return {
      title: active.name,
      description: meta.description || '本机 CLI 智能体',
      badges: [
        `<span class="badge accent">当前智能体</span>`,
        `<span class="badge">${esc(active.typeLabel || meta.label || active.type)}</span>`,
        active.model || (active.runtime && active.runtime.model)
          ? `<span class="badge blue">${esc(active.model || active.runtime.model)}</span>`
          : '<span class="badge">CLI 默认模型</span>'
      ].join(''),
      actions: `
        <button class="btn small" data-action="test" data-id="${esc(active.id)}">测试连接</button>
        <button class="btn small ghost" data-action="edit" data-id="${esc(active.id)}">编辑</button>
      `
    };
  }
  const model = config.model || {};
  const apiReady = Boolean(model.baseUrl && model.model && model.hasKey);
  return {
    title: apiReady ? 'OpenAI 兼容模型' : '还没有选择智能体',
    description: apiReady
      ? `当前走 API 模型 ${model.model}；也可以在下面接入本机 CLI Agent。`
      : '添加一个本机已登录的 CLI Agent，或者到设置页配置 OpenAI 兼容 API。',
    badges: apiReady
      ? `<span class="badge blue">API 模型</span><span class="badge">${esc(model.model)}</span>`
      : '<span class="badge warn">未配置</span>',
    actions: `
      <button class="btn small primary" data-action="add">添加 Agent</button>
      <button class="btn small ghost" data-action="settings">配置 API 模型</button>
    `
  };
}

function agentCard(agent, config) {
  const active = config.activeAgentId === agent.id;
  const runtime = agent.runtime || {};
  const status = statusInfo(runtime);
  const meta = typeMeta(config, agent.type);
  const model = agent.model || runtime.model || 'CLI 默认模型';
  const error = runtime.lastError
    ? `<div class="agent-error" title="${esc(runtime.lastError)}">${esc(runtime.lastError.slice(0, 220))}</div>`
    : '';
  return `<article class="agent-card ${active ? 'active' : ''}" data-agent-id="${esc(agent.id)}">
    <div class="agent-card-head">
      <div class="agent-avatar">${esc(initials(agent.type))}</div>
      <div class="agent-card-title">
        <div class="agent-name-line"><b>${esc(agent.name)}</b><span class="badge ${status.cls}">${status.text}</span></div>
        <span class="agent-type">${esc(agent.typeLabel || meta.label || agent.type)}</span>
      </div>
      ${active ? '<span class="badge accent agent-current">当前</span>' : ''}
    </div>
    <p class="agent-desc">${esc(meta.description || agent.description || '本机 CLI 智能体')}</p>
    <dl class="kv agent-kv">
      <dt>命令</dt><dd class="mono" title="${esc(agent.command)}">${esc(agent.command)}</dd>
      <dt>账号</dt><dd>${esc(agent.accountHint || '由 CLI 登录态管理')}</dd>
      <dt>模型</dt><dd>${esc(model)}</dd>
      <dt>本次用量</dt><dd>${esc(usageText(runtime.usage))}</dd>
      <dt>最近测试</dt><dd>${esc(timeText(runtime.checkedAt))}</dd>
    </dl>
    ${error}
    <div class="agent-card-actions">
      ${active
        ? '<button class="btn small" disabled>当前使用</button>'
        : `<button class="btn small" data-action="activate" data-id="${esc(agent.id)}">设为当前</button>`}
      <button class="btn small ghost" data-action="test" data-id="${esc(agent.id)}">测试</button>
      <button class="btn small ghost" data-action="account" data-id="${esc(agent.id)}">账号与额度</button>
      <button class="btn small ghost" data-action="edit" data-id="${esc(agent.id)}">编辑</button>
      <button class="btn small ghost danger" data-action="delete" data-id="${esc(agent.id)}">删除</button>
    </div>
  </article>`;
}

function emptyHtml() {
  return `<section class="panel agent-empty">
    <div class="empty-mark">+</div>
    <h2>接入第一个本机 Agent</h2>
    <p>循迹不保存 CodeBuddy / 豆包的账号密码，只调用你本机已经登录的 CLI。添加后可以测试连接、查看模型和 token 用量，并把它设为 AI 导读的默认智能体。</p>
    <div class="empty-actions">
      <button class="btn primary" data-action="add" data-type="codebuddy">添加 CodeBuddy</button>
      <button class="btn" data-action="add" data-type="doubao">添加豆包 CLI</button>
      <button class="btn ghost" data-action="settings">配置 API 模型</button>
    </div>
    <div class="faint small" style="margin-top:16px;line-height:1.7">还在用 Trae / DeepSeek Harness？见下方“支持范围”。</div>
  </section>`;
}

function supportHtml(config, detect) {
  const runtimes = config.agentRuntimes || config.agentTypes || [];
  const supported = runtimes.filter((item) => item.supported !== false);
  const detectOnly = runtimes.filter((item) => item.supported === false);
  return `<section class="panel agents-support">
    <div class="panel-head"><h2>支持范围</h2><span class="faint small">已适配问答的 CLI；其他 Runtime 只做检测</span></div>
    <div class="panel-body">
      <div class="support-grid">
        ${supported.map((item) => {
          const info = detect && detect[item.type];
          return `<div class="support-item">
            <b>${esc(item.label)}</b>
            <span class="badge ${info && info.installed ? 'accent' : ''}">${info && info.installed ? '已检测到' : '未检测到'}</span>
            <p>${esc(item.description || '')}${item.installPackage ? ` 安装包 <span class="mono">${esc(item.installPackage)}</span>。` : ''}</p>
          </div>`;
        }).join('')}
      </div>
      ${detectOnly.length ? `<div class="faint small" style="margin-top:12px;line-height:1.7">仅检测安装状态、暂不提供问答调用：${detectOnly.map((item) => esc(item.label)).join('、')}。</div>` : ''}
      <div class="faint small" style="margin-top:8px;line-height:1.7">账号与额度不会被循迹“猜”出来：智能体卡片只显示 CLI 返回的模型和本次用量，剩余余额请点各产品的账号页确认。</div>
    </div>
  </section>`;
}

function openAgentModal(agent, config) {
  if (agent) {
    openAgentForm(agent, config, true);
    return;
  }
  openAgentDiscovery(config);
}

function openAgentDiscovery(config) {
  const detect = state.agentDetect || {};
  const types = (config.agentRuntimes || []).length
    ? config.agentRuntimes
    : ((config.agentTypes || []).length
      ? config.agentTypes.map((item) => ({ ...item, supported: true }))
      : [
        { type: 'codebuddy', label: 'CodeBuddy (WorkBuddy)', command: 'codebuddy', description: '腾讯 CodeBuddy CLI', supported: true },
        { type: 'doubao', label: '豆包 CLI', command: 'doubao', description: '字节豆包 CLI', supported: true }
      ]);
  const root = document.getElementById('modalRoot');
  if (!root) return;

  const rowHtml = (item) => {
    const info = detect[item.type] || {};
    const installed = Boolean(info.installed);
    const supported = item.supported !== false;
    const badgeText = installed ? (supported ? '可用' : '已安装 · 仅检测') : '未检测到';
    return `<div class="agent-detect-row" data-agent-row="${esc(item.type)}">
      <span class="agent-type-icon">${esc(initials(item.type))}</span>
      <div class="agent-detect-copy">
        <b>${esc(item.label)}${supported ? '' : ' <span class="agent-detect-tag">仅检测</span>'}</b>
        <span>${esc(item.description || '')}</span>
        ${installed
          ? `<span class="agent-detect-path mono">${esc(info.path || '')}</span>`
          : `<span class="agent-detect-path faint">${esc(item.installNote || '')}${item.installPackage ? ` · ${esc(item.installPackage)}` : ''}</span>`}
        <pre class="agent-install-log" data-agent-log="${esc(item.type)}" hidden></pre>
      </div>
      <div class="agent-detect-actions">
        <span class="badge ${installed ? 'accent' : ''}" data-agent-badge="${esc(item.type)}">${badgeText}</span>
        ${installed && supported
          ? `<button class="btn small primary" data-agent-add="${esc(item.type)}">添加</button>`
          : (supported && item.installPackage
            ? `<button class="btn small primary" data-agent-install="${esc(item.type)}">选择目录并安装</button>`
            : (item.homepage
              ? `<button class="btn small ghost" data-agent-open="${esc(item.homepage)}">查看官网</button>`
              : `<button class="btn small" disabled>暂不可用</button>`))}
      </div>
    </div>`;
  };

  root.innerHTML = `<div class="modal-backdrop" id="agentModalBackdrop">
    <div class="modal agent-modal agent-detect-modal" role="dialog" aria-modal="true" aria-label="添加智能体">
      <div class="modal-head">
        <h3>添加智能体</h3>
        <button class="btn small ghost" id="agentModalClose" aria-label="关闭">×</button>
      </div>
      <div class="modal-body">
        <div class="agent-detect-intro">
          <b>全部 Agent Runtime（${types.length} 个）</b>
          <span>已自动检测安装状态。前 ${types.filter((item) => item.supported !== false).length} 个已适配问答，未安装可选择目录一键安装并执行 --version 验证；带“仅检测”的只展示安装状态与官网入口。</span>
        </div>
        <div class="agent-detect-list">${types.map(rowHtml).join('')}</div>
        <div class="agent-detect-unsupported">
          <span>仅检测项不会出现在“添加 Agent”表单里，也不参与问答调用；需要先在对应 CLI 中完成登录。</span>
        </div>
        <div class="faint small" id="agentModalError" style="color:var(--danger)"></div>
      </div>
      <div class="modal-foot">
        <button class="btn small ghost" id="agentModalRedetect">重新检测</button>
        <button class="btn small ghost" id="agentModalCancel">关闭</button>
      </div>
    </div>
  </div>`;

  const close = () => { root.innerHTML = ''; };
  document.getElementById('agentModalClose').addEventListener('click', close);
  document.getElementById('agentModalCancel').addEventListener('click', close);
  document.getElementById('agentModalBackdrop').addEventListener('click', (event) => {
    if (event.target.id === 'agentModalBackdrop') close();
  });

  document.getElementById('agentModalRedetect').addEventListener('click', async () => {
    const btn = document.getElementById('agentModalRedetect');
    btn.disabled = true;
    btn.textContent = '检测中…';
    try {
      state.agentDetect = await bridge().detectAgents();
      close();
      openAgentDiscovery(config);
    } catch (err) {
      toast(String(err.message || err), 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '重新检测';
    }
  });

  root.querySelectorAll('[data-agent-add]').forEach((button) => {
    button.addEventListener('click', () => {
      const type = button.dataset.agentAdd;
      const item = types.find((entry) => entry.type === type) || {};
      const info = detect[type] || {};
      openAgentForm({
        type,
        name: item.label || type,
        command: info.path || item.command || ''
      }, config, false);
    });
  });

  root.querySelectorAll('[data-agent-install]').forEach((button) => {
    button.addEventListener('click', async () => {
      const type = button.dataset.agentInstall;
      const item = types.find((entry) => entry.type === type) || {};
      const prefix = await bridge().pickAgentInstallDir(type);
      if (!prefix) return;
      const row = root.querySelector(`[data-agent-row="${type}"]`);
      const badge = root.querySelector(`[data-agent-badge="${type}"]`);
      const logEl = root.querySelector(`[data-agent-log="${type}"]`);
      const errorEl = document.getElementById('agentModalError');
      button.disabled = true;
      const label = button.textContent;
      button.textContent = '安装中…';
      if (badge) { badge.textContent = '安装中'; badge.classList.remove('accent'); }
      if (logEl) { logEl.hidden = false; logEl.textContent = `正在安装 ${item.installPackage || type} 到 ${prefix} …`; }
      if (errorEl) errorEl.textContent = '';
      try {
        const result = await bridge().installAgent({ type, prefix });
        const installedPath = result.command || '';
        state.agentDetect = {
          ...(state.agentDetect || {}),
          [type]: { installed: true, path: installedPath, candidates: [installedPath] }
        };
        toast(`${item.label || type} 安装成功${result.version ? `（${result.version}）` : ''}`, 'ok');
        close();
        openAgentForm({
          type,
          name: item.label || type,
          command: installedPath || item.command || ''
        }, config, false);
      } catch (err) {
        const message = String(err.message || err);
        if (badge) { badge.textContent = '未安装'; }
        if (logEl) { logEl.hidden = false; logEl.textContent = message; }
        if (errorEl) errorEl.textContent = '安装失败，展开下方日志查看原因';
        button.disabled = false;
        button.textContent = label;
        if (row) row.classList.add('install-error');
      }
    });
  });

  root.querySelectorAll('[data-agent-open]').forEach((button) => {
    button.addEventListener('click', () => {
      const url = button.dataset.agentOpen;
      if (!url) return;
      Promise.resolve(bridge().openExternal(url)).catch((err) => {
        toast(String(err.message || err), 'err');
      });
    });
  });
}

function openAgentForm(agent, config, editing) {
  const detect = state.agentDetect || {};
  const types = (config.agentTypes || []).length
    ? config.agentTypes
    : [
      { type: 'codebuddy', label: 'CodeBuddy CLI', command: 'codebuddy', description: '腾讯 CodeBuddy CLI' },
      { type: 'doubao', label: '豆包 CLI', command: 'doubao', description: '字节豆包 CLI' }
    ];
  let selectedType = agent && agent.type ? agent.type : 'codebuddy';
  const root = document.getElementById('modalRoot');
  if (!root) return;

  const typeCards = types.map((item) => {
    const installed = detect[item.type] && detect[item.type].installed;
    const selected = selectedType === item.type;
    return `<button type="button" class="agent-type-card ${selected ? 'selected' : ''}" data-type="${esc(item.type)}" ${editing ? 'disabled' : ''}>
      <span class="agent-type-icon">${esc(initials(item.type))}</span>
      <span class="agent-type-copy"><b>${esc(item.label)}</b><span>${esc(item.description || '')}</span></span>
      <span class="badge ${installed ? 'accent' : ''}">${installed ? '已安装' : '未检测到'}</span>
    </button>`;
  }).join('');

  function currentMeta() {
    return types.find((item) => item.type === selectedType) || types[0] || {};
  }

  function commandHint() {
    const meta = currentMeta();
    const info = detect[selectedType];
    if (info && info.installed) return `已检测到：${info.path}`;
    return `未检测到 ${meta.command || '命令'}。可以先安装并在终端登录，也可以填写完整路径。`;
  }

  root.innerHTML = `<div class="modal-backdrop" id="agentModalBackdrop">
    <div class="modal agent-modal" role="dialog" aria-modal="true" aria-label="${editing ? '编辑智能体' : '添加智能体'}">
      <div class="modal-head">
        <h3>${editing ? '编辑智能体' : '添加智能体'}</h3>
        <button class="btn small ghost" id="agentModalClose" aria-label="关闭">×</button>
      </div>
      <div class="modal-body">
        <div class="field">
          <label>选择类型</label>
          <div class="agent-type-grid">${typeCards}</div>
        </div>
        <div class="two-col">
          <div class="field">
            <label for="agentName">显示名称</label>
            <input class="input" id="agentName" maxlength="40" value="${esc(agent ? agent.name : currentMeta().label || '')}" placeholder="例如：CodeBuddy 主力" />
          </div>
          <div class="field">
            <label for="agentModel">模型（可选）</label>
            <input class="input" id="agentModel" maxlength="120" value="${esc(agent ? agent.model || '' : '')}" placeholder="留空使用 CLI 默认模型" />
          </div>
        </div>
        <div class="field">
          <label for="agentCommand">命令或完整路径</label>
          <input class="input" id="agentCommand" maxlength="300" value="${esc(agent ? agent.command : currentMeta().command || '')}" placeholder="codebuddy / doubao / C:\\path\\to\\cli.exe" />
          <span class="hint" id="agentCommandHint">${esc(commandHint())}</span>
        </div>
        <div class="agent-modal-note">
          循迹会以固定参数启动：CodeBuddy 使用 <span class="mono">plan</span> 模式并禁用全部工具；豆包使用非交互 <span class="mono">-p</span>。智能体只做问答，不允许改文件。账号和额度仍由 CLI 自身的登录态管理。
        </div>
        <div class="faint small" id="agentModalError" style="color:var(--danger)"></div>
      </div>
      <div class="modal-foot">
        <button class="btn small ghost" id="agentModalCancel">取消</button>
        <button class="btn small primary" id="agentModalSave">${editing ? '保存修改' : '添加'}</button>
      </div>
    </div>
  </div>`;

  const close = () => { root.innerHTML = ''; };
  document.getElementById('agentModalClose').addEventListener('click', close);
  document.getElementById('agentModalCancel').addEventListener('click', close);
  document.getElementById('agentModalBackdrop').addEventListener('click', (event) => {
    if (event.target.id === 'agentModalBackdrop') close();
  });
  root.querySelectorAll('.agent-type-card').forEach((button) => {
    button.addEventListener('click', () => {
      if (editing) return;
      selectedType = button.dataset.type;
      root.querySelectorAll('.agent-type-card').forEach((item) => item.classList.toggle('selected', item === button));
      const meta = currentMeta();
      const nameEl = document.getElementById('agentName');
      const commandEl = document.getElementById('agentCommand');
      if (!nameEl.value.trim() || nameEl.value === 'CodeBuddy CLI' || nameEl.value === '豆包 CLI') {
        nameEl.value = meta.label || '';
      }
      commandEl.value = meta.command || '';
      document.getElementById('agentCommandHint').textContent = commandHint();
    });
  });

  document.getElementById('agentModalSave').addEventListener('click', async () => {
    const name = document.getElementById('agentName').value.trim();
    const command = document.getElementById('agentCommand').value.trim();
    const model = document.getElementById('agentModel').value.trim();
    const errorEl = document.getElementById('agentModalError');
    if (!name) {
      errorEl.textContent = '请填写显示名称';
      return;
    }
    if (!command) {
      errorEl.textContent = '请填写命令或完整路径';
      return;
    }
    const saveBtn = document.getElementById('agentModalSave');
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    try {
      const cfg = await bridge().saveAgent({
        id: editing && agent ? agent.id : undefined,
        type: selectedType,
        name,
        command,
        model
      });
      state.config = cfg;
      setModelStatus(cfg);
      close();
      toast(editing ? '智能体已更新' : '智能体已添加', 'ok');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    } catch (err) {
      errorEl.textContent = String(err.message || err);
      saveBtn.disabled = false;
      saveBtn.textContent = editing ? '保存修改' : '添加';
    }
  });
}

function bindActions(container, config) {
  container.querySelectorAll('[data-action]').forEach((button) => {
    button.addEventListener('click', async () => {
      const action = button.dataset.action;
      const id = button.dataset.id;
      const agent = (config.agents || []).find((item) => item.id === id);
      if (action === 'add') {
        openAgentModal(null, config);
        return;
      }
      if (action === 'settings') {
        window.location.hash = '#/settings';
        return;
      }
      if (action === 'edit' && agent) {
        openAgentModal(agent, config);
        return;
      }
      if (action === 'account' && agent) {
        const url = agent.quotaUrl || 'https://www.codebuddy.ai/';
        try {
          await bridge().openExternal(url);
          const hint = agent.type === 'codebuddy'
            ? '登录后点右上角头像 → Profile → Usage，查看账号、剩余 credits 和本期用量。'
            : '登录后查看账号页的用量与额度。';
          toast(`已打开 ${agent.typeLabel || agent.name} 账号页；${hint}`, 'ok', 6200);
        } catch (err) {
          toast(`打开失败：${err.message || err}`, 'err');
        }
        return;
      }
      if (action === 'activate' && id) {
        try {
          const cfg = await bridge().activateAgent(id);
          state.config = cfg;
          setModelStatus(cfg);
          toast(`已切换到 ${agent ? agent.name : '智能体'}`, 'ok');
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } catch (err) {
          toast(`切换失败：${err.message || err}`, 'err');
        }
        return;
      }
      if (action === 'delete' && id && agent) {
        if (!window.confirm(`删除智能体「${agent.name}」？不会退出它的 CLI 账号。`)) return;
        try {
          const cfg = await bridge().deleteAgent(id);
          state.config = cfg;
          setModelStatus(cfg);
          toast('智能体已删除', 'ok');
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } catch (err) {
          toast(`删除失败：${err.message || err}`, 'err');
        }
        return;
      }
      if (action === 'test' && id) {
        const old = button.textContent;
        button.disabled = true;
        button.textContent = '测试中…';
        try {
          const result = await bridge().testAgent(id);
          if (result && result.config) {
            state.config = result.config;
            setModelStatus(result.config);
          }
          const detail = result && result.result
            ? `${result.result.model || '默认模型'} · ${usageText(result.result.usage)}`
            : '连接成功';
          toast(`连接成功：${detail}`, 'ok', 5200);
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } catch (err) {
          try {
            const cfg = await bridge().getConfig();
            state.config = cfg;
            setModelStatus(cfg);
          } catch { /* ignore */ }
          toast(`测试失败：${err.message || err}`, 'err', 6000);
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } finally {
          button.disabled = false;
          button.textContent = old;
        }
      }
    });
  });

  // 空状态里的“添加 CodeBuddy / 添加豆包”直接预选类型。
  container.querySelectorAll('[data-action="add"][data-type]').forEach((button) => {
    button.addEventListener('click', () => {
      const type = button.dataset.type;
      openAgentModal(null, config);
      const typeButton = document.querySelector(`.agent-type-card[data-type="${type}"]`);
      if (typeButton) typeButton.click();
    });
  });
}

export async function renderAgentsPage(container) {
  let config;
  try {
    config = await bridge().getConfig();
    state.config = config;
  } catch (err) {
    config = getConfig();
  }
  let detect = state.agentDetect;
  if (!detect) {
    try {
      detect = await bridge().detectAgents();
      state.agentDetect = detect;
    } catch {
      detect = {};
      state.agentDetect = detect;
    }
  }
  setTopbar('智能体', '接入本机已登录的 CLI Agent；账号与额度由各自产品管理', '<button class="btn small primary" data-page-action="add">+ 添加 Agent</button>');
  const active = activeSummary(config);
  const agents = config.agents || [];
  container.innerHTML = `<div class="agents-page">
    <div class="agents-layout">
      <section class="panel agent-hero">
        <div class="agent-hero-main">
          <div class="agent-kicker">CURRENT AGENT</div>
          <h2>${esc(active.title)}</h2>
          <p>${esc(active.description)}</p>
          <div class="agent-hero-badges">${active.badges}</div>
        </div>
        <div class="agent-hero-actions">${active.actions}</div>
      </section>

      <div class="agents-section-head">
        <div><h2>我的智能体</h2><span class="faint small">${agents.length ? `${agents.length} 个已接入` : '还没有接入'}</span></div>
        <span class="faint small">同一时间只有一个默认智能体</span>
      </div>

      ${agents.length ? `<div class="agent-grid">${agents.map((agent) => agentCard(agent, config)).join('')}</div>` : emptyHtml()}

      ${supportHtml(config, detect)}
    </div>
  </div>`;

  const addTop = document.querySelector('#topbarActions [data-page-action="add"]');
  if (addTop) addTop.addEventListener('click', () => openAgentModal(null, config));
  bindActions(container, config);
  return () => {
    const root = document.getElementById('modalRoot');
    if (root) root.innerHTML = '';
  };
}
