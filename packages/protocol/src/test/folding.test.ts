import assert from 'node:assert/strict';
import test from 'node:test';

import { foldForest, foldStats, type FoldableNode } from '../folding.js';

function call(id: string, symbol: string, order: number, children: FoldableNode[] = [], durUs = 10): FoldableNode {
  return {
    id,
    type: 'call',
    foldKey: `call:${symbol}`,
    order,
    durUs,
    meta: { symbol },
    children
  };
}

test('按 (symbol, parentSymbol) 折叠循环调用', () => {
  const toItemCalls: FoldableNode[] = [];
  let seq = 10;
  for (let i = 0; i < 20; i++) {
    const discounts: FoldableNode[] = [];
    for (let j = 0; j < 2; j++) {
      discounts.push(call(`disc-${i}-${j}`, 'com.gameprice.service.DiscountService#applyDiscount', ++seq, [], 3));
    }
    toItemCalls.push(
      call(`item-${i}`, 'com.gameprice.game.service.impl.GameServiceImpl#toItem', ++seq, discounts, 12)
    );
  }

  const root: FoldableNode = call(
    'controller',
    'com.gameprice.game.controller.GameController#list',
    1,
    [call('service', 'com.gameprice.game.service.impl.GameServiceImpl#search', 2, toItemCalls, 500)],
    900
  );

  const folded = foldForest([root]);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].count, 1);

  const service = folded[0].children[0];
  assert.equal(service.count, 1);

  const item = service.children[0];
  assert.equal(item.count, 20, 'toItem 应折叠为 ×20');
  assert.equal(item.children[0].count, 40, 'applyDiscount 应折叠为 ×40');
  assert.equal(item.durUsTotal, 240);

  const stats = foldStats(folded);
  assert.equal(stats.rawNodes, 62);
  assert.equal(stats.foldedNodes, 4);
  assert.ok(stats.reduction > 0.9);
});

test('不同父节点下的同名调用不互相折叠', () => {
  const parentA = call('p1', 'com.foo.ControllerA#handle', 1, [
    call('a', 'com.foo.Service#run', 2)
  ]);
  const parentB = call('p2', 'com.foo.ControllerB#handle', 3, [
    call('b', 'com.foo.Service#run', 4)
  ]);
  const folded = foldForest([parentA, parentB]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].children[0].count, 1);
  assert.equal(folded[1].children[0].count, 1);
});

test('不同父符号下的同名子调用分别分组', () => {
  const childA = call('a1', 'com.foo.Repo#find', 2);
  const childB = call('b1', 'com.foo.Repo#find', 4);
  const roots = foldForest([
    call('a', 'com.foo.ServiceA#run', 1, [childA]),
    call('b', 'com.foo.ServiceB#run', 3, [childB])
  ]);
  assert.equal(roots[0].children[0].count, 1);
  assert.equal(roots[1].children[0].count, 1);
});

test('不可折叠节点保持独立（http 请求）', () => {
  const http1: FoldableNode = {
    id: 'h1',
    type: 'http',
    foldable: false,
    order: 1,
    children: []
  };
  const http2: FoldableNode = {
    id: 'h2',
    type: 'http',
    foldable: false,
    order: 2,
    children: []
  };
  const folded = foldForest([http1, http2]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].count, 1);
  assert.equal(folded[1].count, 1);
});
