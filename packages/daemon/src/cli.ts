#!/usr/bin/env node
/**
 * 循迹守护进程入口。
 *
 *   node packages/daemon/dist/cli.js --workspace "D:\path\to\your-project"
 *   node packages/daemon/dist/cli.js --port 9527 -w D:\project-a -w D:\project-b
 */

import path from 'node:path';

import { Daemon } from './server.js';
import { XUNJI_VERSION } from '@xunji/protocol';

interface CliOptions {
  host: string;
  port: number;
  roots: string[];
  probe?: string;
  maxEventsPerTrace?: number;
  maxEventsGlobal?: number;
  rateLimitPerSec?: number;
}

function printHelp(): void {
  console.log(`循迹（Xunji）守护进程 v${XUNJI_VERSION}

用法：
  xunji-daemon [选项]

选项：
  -p, --port <端口>        监听端口，默认 9527
      --host <地址>        默认 127.0.0.1（只允许本机）
  -w, --workspace <目录>   源码根目录，可重复；默认当前目录
      --probe <文件>       前端探针路径，默认 packages/probe-web/probe.js
      --max-events <数量>  单 trace 事件上限，默认 20000
      --max-global <数量>  全局事件上限，默认 2000000
      --rate <每秒事件数>  限流阈值，默认 20000
  -h, --help               显示帮助

启动后：
  面板   http://127.0.0.1:9527/
  演示   http://127.0.0.1:9527/demo
  上报   POST http://127.0.0.1:9527/v1/events
`);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    host: '127.0.0.1',
    port: 9527,
    roots: []
  };

  const addRoots = (value: string): void => {
    for (const part of value.split(/[;,]/)) {
      const trimmed = part.trim();
      if (trimmed) opts.roots.push(path.resolve(trimmed));
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v == null) throw new Error(`参数 ${arg} 缺少值`);
      return v;
    };

    switch (arg) {
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
        break;
      case '-p':
      case '--port':
        opts.port = Number(next());
        break;
      case '--host':
        opts.host = next();
        break;
      case '-w':
      case '--workspace':
        addRoots(next());
        break;
      case '--probe':
        opts.probe = path.resolve(next());
        break;
      case '--max-events':
        opts.maxEventsPerTrace = Number(next());
        break;
      case '--max-global':
        opts.maxEventsGlobal = Number(next());
        break;
      case '--rate':
        opts.rateLimitPerSec = Number(next());
        break;
      default:
        if (arg.startsWith('-')) {
          console.error(`未知参数：${arg}`);
          printHelp();
          process.exit(2);
        }
        addRoots(arg);
        break;
    }
  }

  if (!Number.isFinite(opts.port) || opts.port <= 0 || opts.port > 65535) {
    throw new Error(`端口不合法：${opts.port}`);
  }
  if (opts.roots.length === 0) opts.roots.push(process.cwd());
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  console.log('');
  console.log(`  循迹 Xunji 守护进程 v${XUNJI_VERSION}`);
  console.log('  ─────────────────────────────────────');
  console.log(`  源码根目录：${opts.roots.join('  |  ')}`);

  const daemon = new Daemon({
    host: opts.host,
    port: opts.port,
    workspaceRoots: opts.roots,
    probePath: opts.probe,
    maxEventsPerTrace: opts.maxEventsPerTrace,
    maxEventsGlobal: opts.maxEventsGlobal,
    rateLimitPerSec: opts.rateLimitPerSec
  });

  try {
    const addr = await daemon.start();
    console.log('');
    console.log(`  面板：    http://${addr.host}:${addr.port}/`);
    console.log(`  演示：    http://${addr.host}:${addr.port}/demo`);
    console.log(`  上报：    POST http://${addr.host}:${addr.port}/v1/events`);
    console.log(`  探针：    GET  http://${addr.host}:${addr.port}/v1/probe.js`);
    console.log('');
    console.log('  按 Ctrl+C 停止（轨迹只在内存中，重启即丢）');
    console.log('');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      console.error(`端口 ${opts.port} 已被占用。用 --port 换一个端口，或先停止占用进程。`);
    } else {
      console.error(`启动失败：${String(err)}`);
    }
    process.exit(1);
  }

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    console.log('\n[xunji] 正在停止…');
    daemon
      .stop()
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  console.error(String(err));
  process.exit(1);
});
