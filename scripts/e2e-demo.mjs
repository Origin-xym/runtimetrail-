/**
 * 端到端验证（内置演示页，不依赖业务项目）：
 *
 *   守护进程 -> /demo 页面 -> 浏览器探针 -> 用户操作 -> /demo/api
 *   -> 模拟 Java Agent 事件 -> 折叠 / 静态索引 -> 查询校验
 *
 * 用法：
 *   1. 先启动守护进程：npm start -- --port 9527
 *   2. node scripts/e2e-demo.mjs
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const DAEMON = process.env.XUNJI_DAEMON || 'http://127.0.0.1:9527'
const CDP_PORT = Number(process.env.CDP_PORT || 9333)
const EDGE =
  process.env.EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const PROFILE = path.resolve(import.meta.dirname, '..', '.tmp', 'edge-profile')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForJsonList() {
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
      const d = result.exceptionDetails
      throw new Error('页面内执行出错: ' + (d.exception?.description || d.text))
    }
    return result.result.value
  }
}

async function openTrace(id) {
  const res = await fetch(DAEMON + '/v1/traces/' + encodeURIComponent(id))
  if (!res.ok) throw new Error('trace detail ' + res.status)
  return res.json()
}

function printTrace(detail, tag) {
  const s = detail.summary
  console.log(
    `\n[${tag}] ${s.title}  (${s.stepCount} 步 / ${s.rawCallCount} 调用 / ` +
      `${Math.round(detail.stats.reduction * 100)}% 降噪)`
  )
  for (const step of detail.steps) {
    const pad = '  '.repeat(step.depth)
    const via = step.file ? `  @ ${path.basename(step.file)}:${step.line}` : ''
    const count = step.count > 1 ? ` ×${step.count}` : ''
    console.log(`  ${pad}${step.nodeType.padEnd(5)} ${step.title}${count}${via}`)
    if (step.sql) console.log(`  ${pad}      SQL: ${step.sql.slice(0, 110)}`)
  }
}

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
    const page = await waitForJsonList()
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', () => reject(new Error('CDP 连接失败')))
    })
    const session = new Session(ws)
    await session.send('Page.enable')
    await session.send('Runtime.enable')

    await session.send('Page.navigate', { url: DAEMON + '/demo' })
    await sleep(3000)

    const initial = await session.eval(`({
      cards: document.querySelectorAll('#grid .card').length,
      pages: [...document.querySelectorAll('#pager button')].map(b => b.textContent.trim()),
      probe: !!window.__xunji
    })`)
    console.log('页面初始状态:', initial)
    assert.equal(initial.probe, true, '探针未注入')
    assert.ok(initial.cards > 0, '演示列表没有渲染')

    // 1. 翻到第 2 页
    const pager = await session.eval(`(() => {
      const b = [...document.querySelectorAll('#pager button')].find(x => x.textContent.trim() === '2');
      if (!b) return false;
      b.click();
      return true;
    })()`)
    assert.equal(pager, true, '找不到第 2 页按钮')
    await sleep(1600)

    // 2. 搜索框输入
    await session.eval(`document.getElementById('kw').focus()`)
    await session.send('Input.insertText', { text: '赛博' })
    await sleep(2200)

    // 3. 勾选折扣
    await session.eval(`document.getElementById('discount').click()`)
    await sleep(1800)

    const ui = await session.eval(`({
      count: document.getElementById('count').textContent,
      cards: document.querySelectorAll('#grid .card').length,
      pages: document.querySelectorAll('#pager button').length
    })`)
    console.log('操作后状态:', ui)

    const listRes = await fetch(DAEMON + '/v1/traces?limit=50')
    const list = await listRes.json()
    console.log(`\n轨迹数量: ${list.total}`)
    for (const t of list.traces) {
      console.log(`  ${t.title}  (${t.stepCount} 步, ${t.durationMs}ms, ${t.probes.join('+')})`)
    }

    assert.ok(list.total >= 3, '至少应有 翻页 / 输入 / 勾选 三条轨迹')

    const inputTrace = list.traces.find((t) => t.title.includes('输入') && t.title.includes('赛博'))
    assert.ok(inputTrace, '找不到输入「赛博」的轨迹')
    const clickTrace = list.traces.find(
      (t) => t.title.includes('切换') || t.title.includes('点击')
    )
    assert.ok(clickTrace, '找不到点击/切换轨迹')

    const inputDetail = await openTrace(inputTrace.id)
    printTrace(inputDetail, '输入')

    const steps = inputDetail.steps
    const search = steps.find((s) => s.title === 'DemoService#search')
    assert.ok(search, '缺少 DemoService#search')
    assert.ok(search.file && search.file.endsWith('DemoService.java'), '静态索引没有定位到 DemoService.java')
    assert.ok(search.line > 0, 'DemoService#search 没有行号')

    const sql = steps.find((s) => s.nodeType === 'db')
    assert.ok(sql, '缺少 SQL 节点')
    assert.match(sql.sql, /WHERE status = \?/)
    assert.ok(Array.isArray(sql.params) && sql.params.length >= 4, 'SQL 参数缺失')

    const http = steps.find((s) => s.nodeType === 'http')
    assert.ok(http && http.statusCode === 200, 'HTTP 状态不是 200')

    assert.ok(
      inputDetail.stats.stepCount < inputDetail.stats.spanCount,
      '折叠没有生效'
    )
    assert.ok(inputDetail.stats.reduction > 0.2, '降噪比例过低')

    const clickDetail = await openTrace(clickTrace.id)
    printTrace(clickDetail, '点击')

    console.log('\nE2E DEMO PASS')
    console.log('  输入 trace:', inputTrace.id)
    console.log('  点击 trace:', clickTrace.id)
  } finally {
    try {
      if (ws) ws.close()
    } catch {
      // ignore
    }
    try {
      execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // Edge 可能已经退出
    }
    await sleep(300)
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true })
    } catch {
      // 文件被 Edge 占用时留给下次清理
    }
  }
}

main().catch((err) => {
  console.error('\nE2E DEMO FAIL:', err)
  process.exit(1)
})
