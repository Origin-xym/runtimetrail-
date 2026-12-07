/**
 * Vite 插件：开发期把循迹探针注入 index.html。
 *
 * 探针脚本不打包进项目，直接从守护进程拉取（GET /v1/probe.js），
 * 这样探针可以独立升级，也符合协议「注入方式与上报协议解耦」。
 *
 * 用法（vite.config.js）：
 *   import { xunjiProbe } from './path/to/xunji/packages/probe-web/vite-plugin.mjs'
 *   export default defineConfig({ plugins: [vue(), xunjiProbe()] })
 *
 * 或者不改项目配置，用 dev-with-probe.mjs 启动。
 */

const DEFAULT_DAEMON = 'http://127.0.0.1:9527';

export function xunjiProbe(options = {}) {
  const daemonUrl = String(
    options.daemonUrl || process.env.XUNJI_DAEMON || DEFAULT_DAEMON
  ).replace(/\/+$/, '');

  return {
    name: 'xunji-probe',
    apply: 'serve',

    transformIndexHtml(html) {
      if (html.includes('/v1/probe.js')) return html;
      const config = JSON.stringify({ daemonUrl });
      return {
        html,
        tags: [
          {
            tag: 'script',
            attrs: { 'data-xunji': 'config' },
            children: `window.__XUNJI_CONFIG__=${config};`,
            injectTo: 'head-prepend'
          },
          {
            tag: 'script',
            attrs: { src: `${daemonUrl}/v1/probe.js`, 'data-xunji': 'probe' },
            injectTo: 'head-prepend'
          }
        ]
      };
    }
  };
}

export default xunjiProbe;
