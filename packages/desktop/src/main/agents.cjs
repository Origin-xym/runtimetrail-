'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, exec } = require('child_process');

const AGENT_TYPES = {
  codebuddy: {
    label: 'CodeBuddy CLI',
    command: 'codebuddy',
    accountHint: 'CodeBuddy 本机登录账号',
    quotaUrl: 'https://www.codebuddy.ai/',
    description: '腾讯 CodeBuddy Code CLI，返回模型、token 和 credits；CLI / IDE / 插件 / WorkBuddy 共享同一账号配额。',
    install: {
      package: '@tencent-ai/codebuddy-code',
      bin: 'codebuddy',
      note: '需要 Node.js 18.20+'
    }
  },
  doubao: {
    label: '豆包 CLI',
    command: 'doubao',
    accountHint: '豆包本机登录账号',
    quotaUrl: 'https://www.doubao.com/',
    description: '字节豆包 CLI，使用 doubao login 的登录态；额度属于豆包账号或火山方舟。',
    install: {
      package: '@bytedance/doubao-cli',
      bin: 'doubao',
      note: '需要 Node.js 18+'
    }
  }
};

const SUPPORTED_TYPES = Object.keys(AGENT_TYPES);
const MAX_DOUBAO_PROMPT = 24000;
const DEFAULT_TIMEOUT = 180000;
const TEST_TIMEOUT = 60000;

function typeMeta(type) {
  return AGENT_TYPES[type] || null;
}

function normalizeAgent(input) {
  if (!input || typeof input !== 'object') return null;
  const type = String(input.type || '').trim();
  const meta = typeMeta(type);
  if (!meta) return null;
  const id = String(input.id || '').trim() || `agent-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
  const name = String(input.name || meta.label).trim().slice(0, 40) || meta.label;
  const command = String(input.command || meta.command).trim().slice(0, 300) || meta.command;
  return {
    id,
    name,
    type,
    command,
    model: String(input.model || '').trim().slice(0, 120),
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function whichAll(command) {
  const name = String(command || '').trim();
  if (!name) return [];
  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const args = process.platform === 'win32' ? [name] : ['-a', name];
    const result = spawnSync(finder, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    if (result.error || result.status !== 0) return [];
    return String(result.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function preferCommand(paths) {
  const rank = (file) => {
    const ext = path.extname(file).toLowerCase();
    if (ext === '.exe') return 0;
    if (ext === '.cmd') return 1;
    if (ext === '.bat') return 2;
    if (!ext) return 3;
    if (ext === '.ps1') return 4;
    return 5;
  };
  return [...paths].sort((a, b) => rank(a) - rank(b))[0] || '';
}

function resolveNode() {
  const candidates = whichAll('node');
  const exe = candidates.find((item) => /\.exe$/i.test(item));
  if (exe) return exe;
  if (candidates[0]) return candidates[0];
  // Electron 自带 Node，但没有独立 node.exe 时用它兜底。
  return process.execPath;
}

function nodeLaunch(scriptPath) {
  const node = resolveNode();
  const usingElectron = path.resolve(node) === path.resolve(process.execPath);
  return {
    command: node,
    argsPrefix: [scriptPath],
    env: usingElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
  };
}

function expandNpmShimPath(value, shimPath) {
  const dir = path.dirname(shimPath);
  return path.normalize(
    String(value)
      .replace(/%dp0%/gi, dir + path.sep)
      .replace(/%~dp0/gi, dir + path.sep)
      .replace(/%cd%/gi, process.cwd() + path.sep)
  );
}

function parseNpmShim(shimPath) {
  let text = '';
  try {
    text = fs.readFileSync(shimPath, 'utf8');
  } catch {
    throw new Error(`无法读取启动脚本：${shimPath}`);
  }
  // npm 在 Windows 生成的 .cmd 形如：
  // ... & "%_prog%"  "%dp0%\node_modules\pkg\bin\cli" %*
  const match = text.match(/"?%_prog%"?\s+"([^"]+)"\s+%\*/i)
    || text.match(/"([^"]*node_modules[^"]+)"\s+%\*/i);
  if (!match) {
    throw new Error(`无法解析 npm 启动脚本：${shimPath}。请在智能体设置里填写实际的 .exe 或 .js 入口。`);
  }
  const script = expandNpmShimPath(match[1], shimPath);
  if (!fs.existsSync(script)) throw new Error(`启动脚本指向的文件不存在：${script}`);
  return nodeLaunch(script);
}

function resolveExecutable(command) {
  const raw = String(command || '').trim();
  if (!raw) throw new Error('智能体命令为空');

  let candidate = raw;
  const looksLikePath = path.isAbsolute(raw) || /[\\/]/.test(raw);
  if (looksLikePath) {
    if (!fs.existsSync(raw)) throw new Error(`找不到命令：${raw}`);
    candidate = raw;
  } else {
    const found = whichAll(raw);
    if (!found.length) {
      throw new Error(`未找到命令「${raw}」。请先安装并在终端登录，或填写完整路径。`);
    }
    candidate = preferCommand(found);
  }

  let ext = path.extname(candidate).toLowerCase();
  if (!ext && !fs.existsSync(candidate)) {
    const cmdCandidate = `${candidate}.cmd`;
    if (fs.existsSync(cmdCandidate)) {
      candidate = cmdCandidate;
      ext = '.cmd';
    }
  }

  if (ext === '.cmd' || ext === '.bat') return parseNpmShim(candidate);
  if (ext === '.ps1') {
    const cmdSibling = candidate.replace(/\.ps1$/i, '.cmd');
    if (fs.existsSync(cmdSibling)) return parseNpmShim(cmdSibling);
    return {
      command: process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
      argsPrefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', candidate],
      env: {}
    };
  }
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') return nodeLaunch(candidate);
  return { command: candidate, argsPrefix: [], env: {} };
}

function detectCommand(command) {
  const paths = whichAll(command);
  const chosen = preferCommand(paths);
  return {
    installed: Boolean(chosen),
    path: chosen || '',
    candidates: paths
  };
}

function detectAgents() {
  return {
    codebuddy: detectCommand('codebuddy'),
    doubao: detectCommand('doubao'),
    trae: detectCommand('trae'),
    deepseek: detectCommand('dsh')
  };
}

function quoteArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function findInstalledBin(prefix, bin) {
  const candidates = [
    path.join(prefix, `${bin}.cmd`),
    path.join(prefix, `${bin}.ps1`),
    path.join(prefix, bin),
    path.join(prefix, 'bin', `${bin}.cmd`),
    path.join(prefix, 'bin', bin),
    path.join(prefix, 'node_modules', '.bin', `${bin}.cmd`),
    path.join(prefix, 'node_modules', '.bin', bin)
  ];
  return candidates.find((item) => fs.existsSync(item)) || '';
}

function readCommandVersion(commandPath) {
  try {
    const result = spawnSync(quoteArg(commandPath), ['--version'], {
      shell: true,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true
    });
    if (result.status === 0) {
      const text = String(result.stdout || result.stderr || '').trim();
      return text.split(/\r?\n/)[0].slice(0, 120);
    }
  } catch {
    // 版本读取失败不影响安装结果
  }
  return '';
}

function installAgent(input) {
  return new Promise((resolve, reject) => {
    const type = String(input && input.type || '').trim();
    const meta = typeMeta(type);
    if (!meta || !meta.install) {
      reject(new Error(`不支持一键安装：${type || '未知类型'}`));
      return;
    }
    const prefix = String(input && input.prefix || '').trim();
    if (!prefix) {
      reject(new Error('请选择安装目录'));
      return;
    }
    try {
      fs.mkdirSync(prefix, { recursive: true });
    } catch (err) {
      reject(new Error(`无法创建安装目录：${err.message}`));
      return;
    }
    const npmPaths = whichAll('npm');
    if (!npmPaths.length) {
      reject(new Error('未找到 npm，请先安装 Node.js 18+'));
      return;
    }
    const npmCmd = npmPaths.find((item) => /npm\.cmd$/i.test(item)) || npmPaths[0];
    const npmDir = path.dirname(npmCmd);
    const nodeExe = path.join(npmDir, process.platform === 'win32' ? 'node.exe' : 'node');
    const npmCli = path.join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const useNode = fs.existsSync(nodeExe) && fs.existsSync(npmCli);
    const base = useNode
      ? [quoteArg(nodeExe), quoteArg(npmCli)]
      : [quoteArg(npmCmd)];
    const command = [
      ...base,
      'install',
      '-g',
      quoteArg(meta.install.package),
      '--prefix',
      quoteArg(prefix),
      '--no-fund',
      '--no-audit'
    ].join(' ');

    let finished = false;
    const child = exec(command, {
      cwd: prefix,
      windowsHide: true,
      timeout: 600000,
      maxBuffer: 8 * 1024 * 1024
    }, (error, stdout, stderr) => {
      if (finished) return;
      finished = true;
      const log = `${String(stdout || '')}${String(stderr || '')}`.trim().slice(-8000);
      if (error) {
        reject(new Error(`安装失败：${error.message}${log ? `\n${log.slice(-2000)}` : ''}`));
        return;
      }
      const commandPath = findInstalledBin(prefix, meta.install.bin);
      if (!commandPath) {
        reject(new Error(`安装命令执行完成，但没有找到 ${meta.install.bin} 可执行文件。\n${log.slice(-2000)}`));
        return;
      }
      resolve({
        ok: true,
        type,
        prefix,
        command: commandPath,
        version: readCommandVersion(commandPath),
        log
      });
    });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      reject(new Error(`安装失败：${err.message}`));
    });
  });
}

function cleanOutput(text) {
  return String(text || '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .trim();
}

function normalizeUsage(source, extra = {}) {
  const value = source && typeof source === 'object' ? source : {};
  const input = value.input_tokens != null ? value.input_tokens : value.inputTokens;
  const output = value.output_tokens != null ? value.output_tokens : value.outputTokens;
  const credits = value.credits != null ? value.credits : extra.credits;
  const cost = value.total_cost_usd != null ? value.total_cost_usd : extra.total_cost_usd;
  const hasAny = [input, output, credits, cost].some((v) => v != null && Number.isFinite(Number(v)));
  if (!hasAny) return null;
  return {
    inputTokens: Number(input || 0),
    outputTokens: Number(output || 0),
    totalTokens: Number(input || 0) + Number(output || 0),
    credits: Number(credits || 0),
    costUsd: Number(cost || 0)
  };
}

function createCodeBuddyParser(onChunk) {
  let text = '';
  let resultText = '';
  let usage = null;
  let model = '';
  let sessionId = '';
  let sawJson = false;

  function addText(piece) {
    const value = String(piece || '');
    if (!value) return;
    if (value === text) return;
    if (value.startsWith(text)) {
      const delta = value.slice(text.length);
      text = value;
      if (delta && onChunk) onChunk(delta);
      return;
    }
    text += value;
    if (onChunk) onChunk(value);
  }

  function readUsageFromEvent(event) {
    if (!event || typeof event !== 'object') return;
    const turn = event._meta && event._meta['codebuddy.ai/turnUsage'];
    if (turn && turn.total) {
      usage = normalizeUsage(turn.total.usage, { credits: turn.total.credits }) || usage;
    }
    const session = event._meta && event._meta['codebuddy.ai/sessionCost'];
    if (session && session.total) {
      usage = normalizeUsage(session.total.usage, { credits: session.total.credits }) || usage;
    }
    if (event.usage) {
      usage = normalizeUsage(event.usage, { total_cost_usd: event.total_cost_usd }) || usage;
    }
    if (event.total_cost_usd != null) {
      usage = normalizeUsage(usage || {}, { total_cost_usd: event.total_cost_usd }) || usage;
    }
  }

  function consumeLine(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      sawJson = false;
      return;
    }
    sawJson = true;
    if (!event || typeof event !== 'object') return;
    if (event.type === 'system') {
      if (event.subtype === 'init') {
        model = event.model || model;
        sessionId = event.session_id || sessionId;
      }
      readUsageFromEvent(event);
      return;
    }
    if (event.type === 'assistant') {
      const content = event.message && Array.isArray(event.message.content) ? event.message.content : [];
      for (const item of content) {
        if (item && item.type === 'text') addText(item.text);
      }
      if (event.message && event.message.model) model = event.message.model;
      readUsageFromEvent(event);
      return;
    }
    if (event.type === 'result') {
      resultText = String(event.result || resultText || '');
      if (event.modelUsage && !model) {
        model = Object.keys(event.modelUsage)[0] || '';
      }
      if (event.usage) usage = normalizeUsage(event.usage, { total_cost_usd: event.total_cost_usd }) || usage;
      if (event.total_cost_usd != null) {
        usage = normalizeUsage(usage || {}, { total_cost_usd: event.total_cost_usd }) || usage;
      }
    }
  }

  function finish(plainText = '') {
    if (resultText) addText(resultText);
    if (!text && plainText) addText(cleanOutput(plainText));
    return { text: text.trim(), usage, model, sessionId, sawJson };
  }

  return { consumeLine, finish };
}

function agentArgs(agent, prompt, cwd) {
  const type = agent.type;
  if (type === 'codebuddy') {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--permission-mode', 'plan',
      '--tools', ''
    ];
    if (agent.model) args.push('--model', agent.model);
    return args;
  }
  if (type === 'doubao') {
    let input = String(prompt || '');
    if (input.length > MAX_DOUBAO_PROMPT) {
      input = `${input.slice(0, MAX_DOUBAO_PROMPT)}\n\n[上下文过长，已截断；请基于以上内容回答。]`;
    }
    // ask_always 让豆包在编辑文件、访问互联网等操作前请求授权；
    // 非交互模式没有可用的授权 TTY 时，这类操作会被拒绝而不是静默执行。
    const args = ['-C', cwd, '--permission-mode', 'ask_always'];
    if (agent.model) args.push('--model', agent.model);
    args.push('-p', input);
    return args;
  }
  throw new Error(`不支持的智能体类型：${type}`);
}

function killProcessTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
      const exe = path.join(root, 'System32', 'taskkill.exe');
      spawn(fs.existsSync(exe) ? exe : 'taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
}

function runAgent(agent, options = {}) {
  const prompt = String(options.prompt || '');
  const cwd = options.cwd && fs.existsSync(options.cwd) ? options.cwd : process.cwd();
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT;
  const onChunk = typeof options.onChunk === 'function' ? options.onChunk : null;
  const signal = options.signal || null;
  const launch = resolveExecutable(agent.command);
  const args = [...launch.argsPrefix, ...agentArgs(agent, prompt, cwd)];
  const env = {
    ...process.env,
    ...launch.env,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    TERM: 'dumb'
  };

  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutBuffer = '';
    let timer = null;
    let aborted = false;
    const parser = agent.type === 'codebuddy' ? createCodeBuddyParser(onChunk) : null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && signal.removeEventListener) signal.removeEventListener('abort', abortHandler);
      fn(value);
    };

    const abortHandler = () => {
      aborted = true;
      killProcessTree(child);
    };

    try {
      child = spawn(launch.command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      reject(err);
      return;
    }

    if (options.onProcess) {
      try { options.onProcess(child); } catch { /* ignore */ }
    }
    if (signal) {
      if (signal.aborted) abortHandler();
      else signal.addEventListener('abort', abortHandler, { once: true });
    }
    timer = setTimeout(() => {
      killProcessTree(child);
      finish(reject, new Error(`智能体响应超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    child.on('error', (err) => {
      const message = err && err.code === 'ENOENT'
        ? `找不到智能体命令：${agent.command}`
        : String(err && err.message ? err.message : err);
      finish(reject, new Error(message));
    });

    child.stdout.on('data', (data) => {
      const text = data.toString('utf8');
      stdout += text;
      if (!parser) {
        if (onChunk) onChunk(text);
        return;
      }
      stdoutBuffer += text;
      let index;
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        parser.consumeLine(line);
      }
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString('utf8');
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });

    child.on('close', (code) => {
      if (parser) {
        if (stdoutBuffer.trim()) parser.consumeLine(stdoutBuffer);
        const parsed = parser.finish(stdout);
        if (aborted || (signal && signal.aborted)) {
          finish(reject, Object.assign(new Error('已停止生成'), { aborted: true }));
          return;
        }
        if (code !== 0 && !parsed.text) {
          finish(reject, new Error(cleanOutput(stderr) || `智能体退出码 ${code}`));
          return;
        }
        finish(resolve, {
          text: parsed.text || cleanOutput(stdout),
          model: parsed.model || agent.model || '',
          usage: parsed.usage,
          sessionId: parsed.sessionId || '',
          command: launch.command,
          args: args.slice(0, launch.argsPrefix.length + 4)
        });
        return;
      }

      if (aborted || (signal && signal.aborted)) {
        finish(reject, Object.assign(new Error('已停止生成'), { aborted: true }));
        return;
      }
      const text = cleanOutput(stdout);
      if (code !== 0 && !text) {
        finish(reject, new Error(cleanOutput(stderr) || `智能体退出码 ${code}`));
        return;
      }
      finish(resolve, {
        text,
        model: agent.model || '',
        usage: null,
        sessionId: '',
        command: launch.command,
        args: args.slice(0, launch.argsPrefix.length + 4)
      });
    });

    // CodeBuddy 支持从 stdin 读取完整提示词，避免 Windows 命令行长度限制；
    // 豆包 CLI 的 -p 需要把提示词作为参数传入。
    if (agent.type === 'codebuddy') {
      try {
        child.stdin.write(prompt, 'utf8');
        child.stdin.end();
      } catch {
        /* ignore */
      }
    } else {
      try { child.stdin.end(); } catch { /* ignore */ }
    }
  });
}

async function testAgent(agent, options = {}) {
  const started = Date.now();
  const prompt = options.prompt || '只回复 OK，不要调用任何工具，也不要修改任何文件。';
  const result = await runAgent(agent, {
    prompt,
    cwd: options.cwd,
    timeoutMs: TEST_TIMEOUT
  });
  return {
    ok: true,
    reply: String(result.text || '').trim().slice(0, 240),
    model: result.model || '',
    usage: result.usage || null,
    sessionId: result.sessionId || '',
    durationMs: Date.now() - started
  };
}

function buildPrompt({ system, context, messages }) {
  const parts = [String(system || '')];
  if (context) parts.push(`【当前上下文】\n${context}`);
  const list = Array.isArray(messages) ? messages : [];
  if (list.length) {
    const dialogue = list.map((message) => {
      const role = message && message.role === 'assistant' ? '助手' : '用户';
      return `${role}：\n${String((message && message.content) || '')}`;
    }).join('\n\n');
    parts.push(`【对话】\n${dialogue}`);
  }
  parts.push('请回答最后一条用户消息。只做代码解释和导读；不要调用工具，不要修改项目文件。');
  return parts.filter(Boolean).join('\n\n');
}

module.exports = {
  AGENT_TYPES,
  SUPPORTED_TYPES,
  typeMeta,
  normalizeAgent,
  detectAgents,
  installAgent,
  findInstalledBin,
  resolveExecutable,
  runAgent,
  testAgent,
  buildPrompt,
  cleanOutput
};
