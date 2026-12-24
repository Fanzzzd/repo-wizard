import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/bus.ts';
import { matches } from '../src/router.ts';
import { watch } from '../src/subscribers.ts';
import { attachAudit } from '../src/audit.ts';
test('segments', () => {
  for (const [pattern, topic, ok] of [
    ['**', 'a.b.c', true],
    ['a.**', 'a', true],
    ['a.*', 'a', false],
    ['a.*', 'a.', false],
    ['*.x', 'a.x', true],
    ['a.*', 'a.x.y', false],
    ['a.**.z', 'a.b.z', false],
    ['a+', 'aa', false],
    ['A.*', 'a.b', false],
    ['a.*.**', 'a.z', true],
  ] as const)
    assert.equal(matches(pattern, topic), ok, pattern + ' / ' + topic);
});
const e = { topic: 'org.created', payload: 9 };
test('global order, duplicates and cleanup', () => {
  const b = new EventBus();
  const out: string[] = [];
  const h = () => out.push('h');
  const t = b.subscribe('org.*', h, 2);
  b.subscribe('**', () => out.push('all'), 2);
  const u = b.subscribe('org.*', h, 2);
  b.subscribe('org.created', () => out.push('first'), 9);
  const stop = watch(b, 'org.*', h);
  assert.equal(typeof t, 'symbol');
  assert.notEqual(t, u);
  b.publish(e);
  assert.deepEqual(out, ['first', 'h', 'all', 'h', 'h']);
  out.length = 0;
  stop();
  stop();
  assert.equal(b.unsubscribe(t), true);
  assert.equal(b.unsubscribe(t), false);
  assert.equal(b.unsubscribe(Symbol()), false);
  b.publish(e);
  assert.deepEqual(out, ['first', 'all', 'h']);
});
test('snapshot and audit', () => {
  const b = new EventBus();
  const out: string[] = [];
  const audit = attachAudit(b, out);
  assert.equal(typeof audit, 'symbol');
  b.subscribe('**', () => out.push('last'), -2);
  b.subscribe('org.created', () => {
    out.push('remove');
    b.unsubscribe(audit);
    b.subscribe('org.*', () => out.push('late'));
  });
  b.publish(e);
  assert.deepEqual(out, ['remove', 'org.created', 'last']);
  out.length = 0;
  b.publish(e);
  assert.deepEqual(out, ['remove', 'late', 'last']);
});
