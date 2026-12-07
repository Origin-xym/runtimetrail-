import assert from 'node:assert/strict';
import test from 'node:test';

import type { UserOpEvent, XunjiEvent } from '../types.js';
import {
  describeOperation,
  isPseudoOnly,
  isPseudoOp,
  pickAnchor,
  traceTitle
} from '../session.js';

let seq = 0;
function op(partial: Partial<UserOpEvent> & { kind: UserOpEvent['kind'] }): UserOpEvent {
  return {
    v: 1,
    probe: { id: 'js-1', lang: 'js', kind: 'browser' },
    traceId: 't1',
    spanId: 's1',
    type: 'user.op',
    ts: 1000,
    mono: 1,
    seq: ++seq,
    page: '/games',
    ...partial
  };
}

test('值未变化的 change 是伪操作', () => {
  const pseudo = op({
    kind: 'change',
    target: { tag: 'input', label: '搜索', value: '', valueChanged: false }
  });
  assert.equal(isPseudoOp(pseudo), true);
  assert.equal(isPseudoOp(op({ kind: 'change', target: { valueChanged: true } })), false);
  assert.equal(isPseudoOp(op({ kind: 'click' })), false);
});

test('挑锚点优先无父 span 的根操作', () => {
  const child = op({ kind: 'change', parentSpanId: 's0', spanId: 's2', seq: 2 });
  const root = op({ kind: 'click', spanId: 's1', seq: 1, target: { label: '搜索按钮' } });
  const anchor = pickAnchor([child, root] as XunjiEvent[]);
  assert.equal(anchor?.spanId, 's1');
  assert.equal(describeOperation(anchor!), '点击「搜索按钮」');
});

test('全部伪锚点判定', () => {
  const events = [
    op({ kind: 'change', target: { valueChanged: false } }),
    op({ kind: 'change', target: { valueChanged: false } })
  ] as XunjiEvent[];
  assert.equal(isPseudoOnly(events), true);
  assert.equal(pickAnchor(events), null);
  assert.equal(traceTitle(null), '服务端请求');
});

test('操作标题生成', () => {
  assert.equal(describeOperation(op({ kind: 'boot', navigation: 'load', page: '/games' })), '加载 /games');
  assert.equal(describeOperation(op({ kind: 'input', target: { label: '搜索', value: '赛博朋克' } })), '输入「赛博朋克」');
  assert.equal(describeOperation(op({ kind: 'click', target: { text: '第 2 页' } })), '点击「第 2 页」');
  const long = describeOperation(op({ kind: 'click', target: { text: 'x'.repeat(50) } }));
  assert.ok(long.length <= 30);
});
