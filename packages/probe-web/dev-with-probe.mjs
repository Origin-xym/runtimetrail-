/**
 * 以「项目原配置 + 循迹探针插件」启动 Vite dev server，零侵入。
 *
 * 用法：
 *   node packages/probe-web/dev-with-probe.mjs "D:\path\to\your-project\frontend"
 *   XUNJI_PORT=5174 XUNJI_PROXY_TARGET=http://localhost:8082 node ...
 *
 * 环境变量：
 *   XUNJI_PROJECT       目标前端目录（也可作为第 1 个参数）
 *   XUNJI_DAEMON        守护进程地址，默认 http://127.0.0.1:9527
 *   XUNJI_PORT          覆盖 Vite 端口
 *   XUNJI_PROXY_TARGET  覆盖 /api 代理目标（用于起第二套后端做验证）
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { xunjiProbe } from './vite-plugin.mjs'

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'target', 'dist', 'build', 'backup', 'doc', 'docs'
])

function readPkg(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function hasVite(dir) {
  const pkg = readPkg(dir)
  if (!pkg) return false
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
  if (deps.vite || /\bvite\b/.test(String((pkg.scripts || {}).dev || ''))) return true
  return fs.existsSync(path.join(dir, 'node_modules', 'vite', 'package.json'))
}

function findFrontend(root) {
  if (hasVite(root)) return root
  const preferred = [
    'frontend', 'web', 'client', 'ui',
    'apps/web', 'apps/frontend', 'packages/web', 'packages/frontend'
  ]
  for (const rel of preferred) {
    const dir = path.join(root, rel)
    if (hasVite(dir)) return dir
  }
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
    const dir = path.join(root, entry.name)
    if (hasVite(dir)) return dir
  }
  return null
}

let PROJECT = path.resolve(
  process.env.XUNJI_PROJECT || process.argv[2] || process.cwd()
)
const DAEMON = process.env.XUNJI_DAEMON || 'http://127.0.0.1:9527'
const PORT = process.env.XUNJI_PORT ? Number(process.env.XUNJI_PORT) : undefined
const HOST = process.env.XUNJI_HOST || '127.0.0.1'
const PROXY_TARGET = process.env.XUNJI_PROXY_TARGET

const resolvedFrontend = findFrontend(PROJECT)
if (resolvedFrontend && path.resolve(resolvedFrontend) !== PROJECT) {
  console.log('[xunji] 传入的是项目根目录，自动使用前端目录：' + resolvedFrontend)
  PROJECT = resolvedFrontend
}
if (!fs.existsSync(path.join(PROJECT, 'package.json'))) {
  console.error('[xunji] 找不到前端项目：' + PROJECT)
  console.error('[xunji] 请把命令最后一个参数改成 Vite 前端目录，例如：')
  console.error('[xunji]   "' + path.join(PROJECT, 'frontend') + '"')
  process.exit(1)
}

const require = createRequire(path.join(PROJECT, 'package.json'))
let viteEntry
try {
  viteEntry = path.join(
    path.dirname(require.resolve('vite/package.json')),
    'dist', 'node', 'index.js'
  )
} catch {
  console.error('[xunji] 在目标目录找不到 vite：' + PROJECT)
  console.error('[xunji] 请先在该前端目录执行 npm install，或把参数改成已安装依赖的 Vite 前端目录。')
  process.exit(1)
}
const { createServer, loadConfigFromFile, mergeConfig } = await import(
  pathToFileURL(viteEntry).href
)

const loaded = await loadConfigFromFile(
  { command: 'serve', mode: 'development' },
  undefined,
  PROJECT
)
const base = (loaded && loaded.config) || {}

const overrides = {
  root: PROJECT,
  configFile: false,
  plugins: [xunjiProbe({ daemonUrl: DAEMON })],
  server: {
    // Vite 默认的 localhost 在 Windows 上可能只绑定 ::1，
    // 显式用 127.0.0.1，保证 e2e 和浏览器都能直连。
    host: (base.server && base.server.host) || HOST
  }
}

if (PORT) {
  overrides.server.port = PORT
  overrides.server.strictPort = true
}

if (PROXY_TARGET) {
  const baseProxy = (base.server && base.server.proxy) || {
    '/api': { target: 'http://localhost:8081', changeOrigin: true }
  }
  const proxy = {}
  for (const [prefix, value] of Object.entries(baseProxy)) {
    proxy[prefix] = {
      ...(value && typeof value === 'object' ? value : {}),
      target: PROXY_TARGET
    }
  }
  overrides.server.proxy = proxy
}

const server = await createServer(
  mergeConfig(base, overrides)
)

await server.listen()
const address = server.httpServer && server.httpServer.address()
const actualPort = address && typeof address === 'object' ? address.port : PORT
console.log('')
console.log('[xunji] 探针已注入（来自 ' + DAEMON + '/v1/probe.js）')
console.log('[xunji] 目标项目：' + PROJECT)
console.log('[xunji] ready url=http://' + HOST + ':' + (actualPort || '') + '/')
server.printUrls()
console.log('')
