/**
 * 真实项目端到端验证：
 *   5174 Vite（注入探针） -> 8082 Spring Boot（挂 Java Agent） -> 9527 守护进程
 *
 * 前置：
 *   - 守护进程 9527
 *   - 8082 后端已挂 agent
 *   - 5174 Vite 已用 dev-with-probe.mjs 启动
 *
 * 用法：
 *   node scripts/e2e-game.mjs
 *   XUNJI_PAGE=http://localhost:5174/games CDP_PORT=9445 node scripts/e2e-game.mjs
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const DAEMON = process.env.XUNJI_DAEMON || 'http://127.0.0.1:9527'
const PAGE_URL = process.env.XUNJI_PAGE || 'http://localhost:5174/games'
const CDP_PORT = Number(process.env.CDP_PORT || 9445)
const EDGE =
  process.env.EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const PROFILE = path.resolve(import.meta.dirname, '..', '.tmp', 'edge-game')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForPage() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
      if (res.ok) {
        const list = await res.json()
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) return page
      }
    } catch {
      // Edge 还没起来
    }
    await sleep(250)
  }
  throw new Error('等待 Edge CDP 超时')
}

class Session {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
  }

  send(method, params = {}) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (result.exceptionDetails) {
      throw new Error(
        '页面内执行出错: ' +
          (result.exceptionDetails.exception?.description || result.exceptionDetails.text)
      )
    }
    return result.result.value
  }
}

const probeId = await (async () => {
  const status = await (await fetch(DAEMON + '/v1/status')).json()
  const java = status.probes.find(
    (p) => p.probe.kind === 'agent' && String(p.probe.id).startsWith('jvm-')
  )
  return java?.probe.id || null
})()

async function main() {
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(PROFILE, { recursive: true })

  const edge = spawn(
    EDGE,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--window-size=1600,1000',
      'about:blank'
    ],
    { stdio: 'ignore', windowsHide: true }
  )

  let ws
  try {
    const page = await waitForPage()
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', () => reject(new Error('CDP 连接失败')))
    })
    const s = new Session(ws)
    await s.send('Page.enable')
    await s.send('Runtime.enable')

    console.log('页面:', PAGE_URL)
    console.log('Agent 探针:', probeId || '(未发现，仍会按轨迹内容校验)')
    assert.ok(probeId, '守护进程里没有 jvm-* Agent 探针，请先启动挂 Agent 的 8082')

    const testStart = Date.now()
    await s.send('Page.navigate', { url: PAGE_URL })
    await sleep(9000)

    const initial = await s.eval(`({
      cards: document.querySelectorAll('.grid > *').length,
      count: (document.querySelector('.count') || {}).innerText || '',
      probe: !!window.__xunji,
      pager: [...document.querySelectorAll('.el-pager li')].map(li => (li.innerText || '').trim())
    })`)
    console.log('加载后:', initial)
    assert.equal(initial.probe, true, '浏览器探针未注入')
    assert.ok(initial.cards > 0, '游戏列表没有渲染')
    assert.ok(initial.pager.includes('2'), '没有第二页')

    // 1. 翻页
    const pager = await s.eval(`(() => {
      const b = [...document.querySelectorAll('.el-pager li')].find(li => (li.innerText || '').trim() === '2');
      if (!b) return false;
      b.click();
      return true;
    })()`)
    assert.equal(pager, true, '找不到第二页按钮')
    await sleep(3200)

    // 2. 关键词搜索
    await s.eval(`(() => {
      const el = document.querySelector('.search-box input');
      if (el) el.focus();
      return !!el;
    })()`)
    await s.send('Input.insertText', { text: '赛博' })
    await sleep(3600)

    // 3. 勾选折扣
    const checkbox = await s.eval(`(() => {
      const el = document.querySelector('.filter-bar .el-checkbox__original');
      if (!el) return false;
      el.click();
      return true;
    })()`)
    assert.equal(checkbox, true, '找不到折扣复选框')
    await sleep(3200)

    // 4. 最低价
    await s.eval(`(() => {
      const el = document.querySelector('.filter-bar .el-input-number input');
      if (el) el.focus();
      return !!el;
    })()`)
    await s.send('Input.insertText', { text: '50' })
    await s.eval('document.activeElement && document.activeElement.blur()')
    await sleep(3200)

    const after = await s.eval(`({
      cards: document.querySelectorAll('.grid > *').length,
      count: (document.querySelector('.count') || {}).innerText || ''
    })`)
    console.log('操作后:', after)
    assert.ok(after.cards > 0, '筛选后卡片为空')

    const list = await (await fetch(DAEMON + '/v1/traces?limit=100')).json()
    const traces = list.traces.filter(
      (t) => t.probes.includes(probeId) && t.startedAt >= testStart - 1000
    )
    console.log(`\\n本次 Java 探针轨迹 ${traces.length} 条：`)
    for (const t of traces) {
      console.log(`  ${t.title}  (${t.stepCount} 步 / ${t.rawCallCount} 调用, ${t.durationMs}ms)`)
    }
    assert.ok(traces.length >= 4, '轨迹少于 4 条，交互链路可能没打通')

    const inputTrace = traces.find((t) => t.title.includes('输入') && t.title.includes('赛博'))
    assert.ok(inputTrace, '找不到输入「赛博」的轨迹')
    const pagerTrace = traces.find((t) => t.title.includes('2'))
    assert.ok(pagerTrace, '找不到翻页轨迹')
    const filterTrace = traces.find(
      (t) => t.title.includes('折扣') || t.title.includes('切换')
    )
    assert.ok(filterTrace, '找不到折扣筛选轨迹')

    const detail = await (await fetch(DAEMON + '/v1/traces/' + inputTrace.id)).json()
    console.log(
      `\\n[输入] ${detail.summary.title}  ` +
        `(${detail.stats.stepCount} 步 / ${detail.stats.spanCount} span，` +
        `${Math.round(detail.stats.reduction * 100)}% 降噪)`
    )
    console.log('探针:', detail.summary.probes.join(' + '))
    for (const step of detail.steps) {
      const pad = '  '.repeat(step.depth)
      const via = step.file ? `  @ ${path.basename(step.file)}:${step.line}` : ''
      const count = step.count > 1 ? ` ×${step.count}` : ''
      console.log(`  ${pad}${step.nodeType.padEnd(5)} ${step.title}${count}${via}`)
      if (step.sql) console.log(`  ${pad}      SQL: ${step.sql.replace(/\\s+/g, ' ').slice(0, 120)}`)
    }

    assert.ok(detail.summary.probes.some((p) => p.startsWith('js-')), '轨迹里没有浏览器探针')
    assert.ok(detail.summary.probes.includes(probeId), '轨迹里没有 Java 探针')

    const byTitle = (name) => detail.steps.find((x) => x.title === name)
    const controller = byTitle('GameController#list')
    const service = byTitle('GameServiceImpl#listGames')
    const mapper = byTitle('GameMapper#selectAppPage')
    assert.ok(controller && controller.file && controller.line > 0, 'Controller 未定位源码')
    assert.ok(service && service.file && service.line > 0, 'Service 未定位源码')
    assert.ok(mapper && mapper.file && mapper.line > 0, 'Mapper 未定位源码')

    const db = detail.steps.find((x) => x.nodeType === 'db' && x.title === 'GameMapper#selectAppPage')
    assert.ok(db, '缺少 GameMapper 的 SQL 节点')
    assert.match(db.sql, /FROM game/)
    assert.ok(detail.stats.stepCount < detail.stats.spanCount, '折叠没有生效')

    const toItem = detail.steps.find((x) => x.title === 'GameServiceImpl#toItem')
    assert.ok(toItem, '缺少 GameServiceImpl#toItem')
    const applyDiscount = detail.steps.find((x) => x.title === 'GameServiceImpl#applyDiscount')
    assert.ok(applyDiscount, '缺少 GameServiceImpl#applyDiscount')

    console.log('\\nE2E GAME PASS')
    console.log('  输入 trace:', inputTrace.id)
    console.log('  翻页 trace:', pagerTrace.id)
    console.log('  筛选 trace:', filterTrace.id)
  } finally {
    try {
      if (ws) ws.close()
    } catch {
      // ignore
    }
    try {
      execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // Edge 可能已退出
    }
    await sleep(300)
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true })
    } catch {
      // 下次清理
    }
  }
}

main().catch((err) => {
  console.error('\\nE2E GAME FAIL:', err)
  process.exit(1)
})
