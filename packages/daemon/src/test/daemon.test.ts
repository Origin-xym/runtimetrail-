import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { XunjiEvent } from '@xunji/protocol';

import { Daemon } from '../server.js';

const BROWSER = { id: 'js-test', lang: 'js' as const, kind: 'browser' as const };
const SERVER = { id: 'jvm-test', lang: 'java' as const, kind: 'agent' as const };

interface Ctx {
  dir: string;
  daemon: Daemon;
  base: string;
  fileLines: Record<string, number>;
}

async function makeProject(): Promise<{ dir: string; fileLines: Record<string, number> }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'xunji-test-'));
  const javaDir = path.join(dir, 'src', 'main', 'java', 'com', 'demo');
  const vueDir = path.join(dir, 'src', 'views');
  await fsp.mkdir(javaDir, { recursive: true });
  await fsp.mkdir(vueDir, { recursive: true });

  const controller = [
    'package com.demo;',
    '',
    'public class DemoController {',
    '    private DemoService service;',
    '',
    '    public Object list(String keyword) {',
    '        return service.search(keyword);',
    '    }',
    '}'
  ].join('\n');
  const service = [
    'package com.demo;',
    '',
    'public class DemoService {',
    '    public Object search(String keyword) {',
    '        return toItem(keyword);',
    '    }',
    '',
    '    public Object toItem(Object row) {',
    '        return row;',
    '    }',
    '',
    '    public <T> java.util.List<T>',
    '        selectPage(',
    '            String keyword,',
    '            int offset) {',
    '        return null;',
    '    }',
    '}'
  ].join('\n');
  const mapper = [
    'package com.demo;',
    '',
    'import java.util.List;',
    '',
    'public interface GameMapper {',
    '    List<Object> selectPage(String keyword, int offset, int size);',
    '}'
  ].join('\n');
  const inheritedMapper = [
    'package com.demo;',
    '',
    'import com.baomidou.mybatisplus.core.mapper.BaseMapper;',
    '',
    'public interface DemoMapper extends BaseMapper<Object> {',
    '}'
  ].join('\n');
  const vue = [
    '<template>',
    '  <div><input @input="handleSearch" /></div>',
    '</template>',
    '<script setup>',
    "const emit = defineEmits(['search']);",
    'function handleSearch(value) {',
    "  emit('search', value);",
    '}',
    '</script>'
  ].join('\n');

  const files = {
    'DemoController.java': controller,
    'DemoService.java': service,
    'GameMapper.java': mapper,
    'DemoMapper.java': inheritedMapper
  };
  for (const [name, text] of Object.entries(files)) {
    await fsp.writeFile(path.join(javaDir, name), text, 'utf8');
  }
  await fsp.writeFile(path.join(vueDir, 'GameList.vue'), vue, 'utf8');

  const lineOf = (text: string, needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
  return {
    dir,
    fileLines: {
      controller: lineOf(controller, 'public Object list('),
      serviceSearch: lineOf(service, 'public Object search('),
      serviceToItem: lineOf(service, 'public Object toItem('),
      serviceGeneric: lineOf(service, 'selectPage('),
      mapper: lineOf(mapper, 'List<Object> selectPage('),
      inheritedMapper: lineOf(inheritedMapper, 'public interface DemoMapper'),
      vueHandler: lineOf(vue, 'function handleSearch(')
    }
  };
}

function makeEmitter() {
  const seqs: Record<string, number> = {};
  let ts = 1_800_000_000_000;
  return function ev(
    probe: typeof BROWSER | typeof SERVER,
    type: string,
    spanId: string,
    extra: Record<string, unknown> = {},
    parentSpanId?: string,
    traceId = 't1'
  ): XunjiEvent {
    seqs[probe.id] = (seqs[probe.id] || 0) + 1;
    ts += 1;
    return {
      v: 1,
      probe,
      traceId,
      spanId,
      parentSpanId,
      type,
      ts,
      mono: seqs[probe.id] * 1_000_000,
      seq: seqs[probe.id],
      ...extra
    } as XunjiEvent;
  };
}

async function post(base: string, events: unknown[]): Promise<Response> {
  return fetch(base + '/v1/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(events)
  });
}

function buildTraceEvents(projectDir: string): XunjiEvent[] {
  const e = makeEmitter();
  const events: XunjiEvent[] = [];
  const opSpan = 'op-1';
  const httpSpan = 'http-1';
  const entrySpan = 'entry-1';
  const cglibSpan = 'cglib-1';
  const controllerSpan = 'controller-1';
  const serviceSpan = 'service-1';
  const mapperSpan = 'mapper-1';

  events.push(
    e(BROWSER, 'user.op', opSpan, {
      kind: 'click',
      page: '/games',
      target: { tag: 'button', label: '搜索', text: '搜索' },
      component: {
        name: 'GameList',
        file: path.join(projectDir, 'src', 'views', 'GameList.vue'),
        chain: ['GameList', 'App'],
        handler: 'handleSearch',
        handlerKey: 'onClick'
      }
    })
  );
  events.push(
    e(
      BROWSER,
      'http.request',
      httpSpan,
      { method: 'GET', url: '/api/games?page=1&keyword=%E8%B5%9B%E5%8D%9A', stack: ['at handleSearch'] },
      opSpan
    )
  );
  events.push(
    e(BROWSER, 'http.response', httpSpan, { status: 200, durMs: 120 }, opSpan)
  );
  events.push(
    e(
      SERVER,
      'entry',
      entrySpan,
      { method: 'GET', path: '/api/games', query: 'page=1&keyword=赛博', thread: 'http-nio-8081-exec-1' },
      httpSpan
    )
  );

  // CGLIB 代理 -> 目标方法：两个节点同符号，应被守护进程合并
  events.push(
    e(
      SERVER,
      'call.enter',
      cglibSpan,
      {
        symbol: 'com.demo.DemoController$$SpringCGLIB$$0#list',
        args: ['赛博'],
        argsTruncated: false,
        thread: 'http-nio-8081-exec-1'
      },
      entrySpan
    )
  );
  events.push(
    e(
      SERVER,
      'call.enter',
      controllerSpan,
      { symbol: 'com.demo.DemoController#list', args: ['赛博'], thread: 'http-nio-8081-exec-1' },
      cglibSpan
    )
  );
  events.push(
    e(
      SERVER,
      'call.enter',
      serviceSpan,
      { symbol: 'com.demo.DemoService#search', args: ['赛博'], thread: 'http-nio-8081-exec-1' },
      controllerSpan
    )
  );

  for (let i = 0; i < 20; i++) {
    const itemSpan = `item-${i}`;
    events.push(
      e(
        SERVER,
        'call.enter',
        itemSpan,
        { symbol: 'com.demo.DemoService#toItem', args: [`<Game>`, i], thread: 'http-nio-8081-exec-1' },
        serviceSpan
      )
    );
    for (let j = 0; j < 2; j++) {
      const discountSpan = `discount-${i}-${j}`;
      events.push(
        e(
          SERVER,
          'call.enter',
          discountSpan,
          { symbol: 'com.demo.Discount#apply', args: [i, j], thread: 'http-nio-8081-exec-1' },
          itemSpan
        )
      );
      events.push(
        e(SERVER, 'call.exit', discountSpan, { symbol: 'com.demo.Discount#apply', durUs: 3, err: null }, itemSpan)
      );
    }
    events.push(
      e(SERVER, 'call.exit', itemSpan, { symbol: 'com.demo.DemoService#toItem', durUs: 12, err: null }, serviceSpan)
    );
  }

  events.push(
    e(
      SERVER,
      'call.enter',
      mapperSpan,
      { symbol: 'com.demo.GameMapper#selectPage', args: ['赛博', 0, 20], thread: 'http-nio-8081-exec-1' },
      serviceSpan
    )
  );
  events.push(
    e(
      SERVER,
      'db.exec',
      'db-1',
      {
        mapperSymbol: 'com.demo.GameMapper#selectPage',
        dbKind: 'mysql',
        sql: 'SELECT id, name FROM game WHERE status = ? AND name LIKE ? ORDER BY id DESC LIMIT ?, ?',
        params: [1, '%赛博%', 0, 20],
        rowCount: 1,
        durUs: 590694
      },
      mapperSpan
    )
  );
  events.push(
    e(
      SERVER,
      'call.exit',
      mapperSpan,
      { symbol: 'com.demo.GameMapper#selectPage', durUs: 600000, err: null },
      serviceSpan
    )
  );
  events.push(
    e(SERVER, 'call.exit', serviceSpan, { symbol: 'com.demo.DemoService#search', durUs: 800, err: null }, controllerSpan)
  );
  events.push(
    e(SERVER, 'call.exit', controllerSpan, { symbol: 'com.demo.DemoController#list', durUs: 900, err: null }, cglibSpan)
  );
  events.push(
    e(
      SERVER,
      'call.exit',
      cglibSpan,
      { symbol: 'com.demo.DemoController$$SpringCGLIB$$0#list', durUs: 910, err: null },
      entrySpan
    )
  );

  return events;
}

test('守护进程：接收、重建、折叠、去重、源码定位', async () => {
  const project = await makeProject();
  const daemon = new Daemon({ port: 0, workspaceRoots: [project.dir] });
  const addr = await daemon.start();
  const base = `http://${addr.host}:${addr.port}`;
  const ctx: Ctx = { dir: project.dir, daemon, base, fileLines: project.fileLines };

  try {
    const events = buildTraceEvents(project.dir);
    const res = await post(base, events);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('x-xunji-accepted'), String(events.length));

    const listRes = await fetch(base + '/v1/traces');
    const list = (await listRes.json()) as any;
    assert.equal(list.total, 1);
    assert.equal(list.traces[0].title, '点击「搜索」');
    assert.equal(list.traces[0].page, '/games');
    assert.ok(list.traces[0].stepCount > 0);

    const detailRes = await fetch(base + '/v1/traces/t1');
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as any;

    assert.equal(detail.anchor.title, '点击「搜索」');
    assert.ok(detail.steps.length > 0);

    const byTitle = (title: string) => detail.steps.filter((s: any) => s.title === title);
    const toItem = byTitle('DemoService#toItem');
    assert.equal(toItem.length, 1, 'toItem 应折叠为一个节点');
    assert.equal(toItem[0].count, 20, 'toItem 应标记 ×20');
    assert.equal(toItem[0].file, path.join(project.dir, 'src', 'main', 'java', 'com', 'demo', 'DemoService.java'));
    assert.equal(toItem[0].line, project.fileLines.serviceToItem);

    const apply = byTitle('Discount#apply');
    assert.equal(apply.length, 1);
    assert.equal(apply[0].count, 40, 'apply 应折叠为 ×40');

    const controller = byTitle('DemoController#list');
    assert.equal(controller.length, 1, 'CGLIB 与目标方法应合并为一个节点');
    assert.equal(controller[0].file, path.join(project.dir, 'src', 'main', 'java', 'com', 'demo', 'DemoController.java'));
    assert.equal(controller[0].line, project.fileLines.controller);

    const httpStep = detail.steps.find((s: any) => s.nodeType === 'http');
    assert.ok(httpStep);
    assert.equal(httpStep.statusCode, 200);

    const dbStep = detail.steps.find((s: any) => s.nodeType === 'db');
    assert.ok(dbStep);
    assert.match(dbStep.sql, /WHERE status = \?/);
    assert.deepEqual(dbStep.params, [1, '%赛博%', 0, 20]);
    assert.equal(dbStep.count, 1);

    const opStep = detail.steps.find((s: any) => s.nodeType === 'op');
    assert.equal(opStep.file, path.join(project.dir, 'src', 'views', 'GameList.vue'));
    assert.equal(opStep.line, project.fileLines.vueHandler);

    assert.ok(detail.stats.reduction > 0.8, '折叠后节点数应明显少于原始 span 数');

    const eventsRes = await fetch(base + '/v1/traces/t1/events?limit=5');
    const eventsBody = (await eventsRes.json()) as any;
    assert.equal(eventsBody.total, events.length);
    assert.equal(eventsBody.events.length, 5);

    const exportRes = await fetch(base + '/v1/traces/t1/export', { method: 'POST' });
    assert.equal(exportRes.status, 200);
    const exported = await exportRes.text();
    assert.equal(exported.trim().split('\n').length, events.length);

    // 伪操作：只有值未变化的 change，默认隐藏
    const e = makeEmitter();
    await post(base, [
      e(BROWSER, 'user.op', 'pseudo-1', {
        kind: 'change',
        page: '/games',
        target: { tag: 'input', label: '搜索', value: '', valueChanged: false }
      }, undefined, 't-pseudo')
    ]);
    const list2 = (await (await fetch(base + '/v1/traces')).json()) as any;
    assert.equal(list2.total, 1, '伪操作 trace 默认不展示');
    assert.equal(list2.hiddenPseudo, 1);
    const list3 = (await (await fetch(base + '/v1/traces?hidePseudo=0')).json()) as any;
    assert.equal(list3.total, 2);

    // 符号反查
    const resolve = (await (
      await fetch(base + '/v1/resolve?symbol=' + encodeURIComponent('com.demo.DemoService#toItem'))
    ).json()) as any;
    assert.equal(resolve.location.line, project.fileLines.serviceToItem);

    // 状态
    const status = (await (await fetch(base + '/v1/status')).json()) as any;
    assert.equal(status.ok, true);
    assert.ok(status.index.javaSymbols >= 4);
    assert.ok(status.probes.some((p: any) => p.probe.id === 'js-test'));
  } finally {
    await daemon.stop();
    await fsp.rm(ctx.dir, { recursive: true, force: true });
  }
});

test('守护进程：默认只展示功能轨迹', async () => {
  const daemon = new Daemon({ port: 0 });
  const addr = await daemon.start();
  const base = `http://${addr.host}:${addr.port}`;
  try {
    const e = makeEmitter();
    const events: XunjiEvent[] = [
      e(BROWSER, 'user.op', 'op-click', { kind: 'click', page: '/games', target: { tag: 'button', label: '搜索' } }, undefined, 't-click'),
      e(BROWSER, 'http.request', 'http-1', { method: 'GET', url: '/api/games?page=1' }, 'op-click', 't-click'),
      e(BROWSER, 'http.response', 'http-1', { status: 200, durMs: 12 }, 'op-click', 't-click'),

      e(BROWSER, 'user.op', 'op-input', { kind: 'input', page: '/games', target: { tag: 'input', label: '搜索', value: 'abc' } }, undefined, 't-input'),

      e(SERVER, 'call.enter', 'bg-1', { symbol: 'com.demo.CollectorScheduler#run_once', thread: 'scheduling-1' }, undefined, 't-bg'),
      e(SERVER, 'call.exit', 'bg-1', { durUs: 1200, thread: 'scheduling-1' }, undefined, 't-bg'),

      e(BROWSER, 'user.op', 'op-input2', { kind: 'input', page: '/games', target: { tag: 'input', label: '搜索', value: '赛博' } }, undefined, 't-search'),
      e(BROWSER, 'http.request', 'http-2', { method: 'GET', url: '/api/games?keyword=%E8%B5%9B%E5%8D%9A' }, 'op-input2', 't-search'),

      e(BROWSER, 'user.op', 'op-boot', { kind: 'boot', page: '/' }, undefined, 't-boot')
    ];
    const res = await post(base, events);
    assert.equal(res.status, 204);

    const list = (await (await fetch(base + '/v1/traces')).json()) as any;
    assert.equal(list.total, 2, '点击与输入触发的请求保留');
    assert.equal(list.hiddenPseudo, 3, '孤立输入、后台任务、空 boot 隐藏');

    const all = (await (await fetch(base + '/v1/traces?hidePseudo=0')).json()) as any;
    assert.equal(all.total, 5, 'hidePseudo=0 时全部可见');
  } finally {
    await daemon.stop();
  }
});

test('守护进程：限流返回 429', async () => {
  const daemon = new Daemon({ port: 0, rateLimitPerSec: 2, rateLimitBurst: 2 });
  const addr = await daemon.start();
  const base = `http://${addr.host}:${addr.port}`;
  try {
    const e = makeEmitter();
    const events = [
      e(BROWSER, 'user.op', 'op-a', { kind: 'click', page: '/', target: { label: 'A' } }, undefined, 't-rate'),
      e(BROWSER, 'http.request', 'http-a', { method: 'GET', url: '/a' }, 'op-a', 't-rate'),
      e(BROWSER, 'http.response', 'http-a', { status: 200, durMs: 1 }, 'op-a', 't-rate')
    ];
    const res = await post(base, events);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '1');
  } finally {
    await daemon.stop();
  }
});

test('静态索引：Java/Vue 行号与组件名', async () => {
  const project = await makeProject();
  try {
    const { Daemon: D } = await import('../server.js');
    const daemon = new D({ port: 0, workspaceRoots: [project.dir] });
    await daemon.start();
    try {
      const toItem = daemon.index.resolveSymbol('com.demo.DemoService#toItem');
      assert.equal(toItem?.line, project.fileLines.serviceToItem);
      assert.equal(toItem?.endLine, project.fileLines.serviceToItem + 2, '方法体结束行应覆盖到右花括号');
      const mapper = daemon.index.resolveSymbol('com.demo.GameMapper#selectPage');
      assert.equal(mapper?.line, project.fileLines.mapper);
      const generic = daemon.index.resolveSymbol('com.demo.DemoService#selectPage');
      assert.equal(generic?.line, project.fileLines.serviceGeneric, '泛型/多行声明应能定位');
      assert.equal(generic?.kind, 'method');
      const inherited = daemon.index.resolveSymbol('com.demo.DemoMapper#selectList');
      assert.equal(inherited?.line, project.fileLines.inheritedMapper, '继承方法应退到接口声明行');
      assert.equal(inherited?.kind, 'class');
      const component = daemon.index.resolveComponent('GameList');
      assert.ok(component?.file.endsWith('GameList.vue'));
      const handler = await daemon.index.resolveHandler(component?.file || null, 'handleSearch');
      assert.equal(handler?.line, project.fileLines.vueHandler);
      assert.equal(handler?.endLine, project.fileLines.vueHandler + 2, 'Vue handler 结束行应覆盖到右花括号');
    } finally {
      await daemon.stop();
    }
  } finally {
    await fsp.rm(project.dir, { recursive: true, force: true });
  }
});
