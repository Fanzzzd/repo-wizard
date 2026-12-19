import test from 'node:test';
import assert from 'node:assert/strict';
import { Limiter } from '../src/limiter.ts';
import { ManualClock } from '../src/clock.ts';
function replay(limit: number, burst: number, rate: number) {
  const clock = new ManualClock();
  const l = new Limiter(
    {
      get: () => ({
        limit,
        windowMs: 1000,
        burst,
        refillPerSecond: rate,
      }),
    },
    clock
  );
  return {
    l,
    check: (t: number, key = 'a') => {
      clock.set(t);
      return l.allow(key);
    },
  };
}
test('sliding and exact boundary', () => {
  const { check } = replay(2, 10, 20);
  assert.deepEqual(
    [0, 900, 999, 1000, 1000, 1899, 1900].map(t => check(t)),
    [true, true, false, true, false, false, true]
  );
});
test('fractional credit, saturation, reset and isolation', () => {
  const { check, l } = replay(20, 2, 2.5);
  assert.deepEqual(
    [0, 0, 0, 150, 399, 400, 400, 5000, 5000, 5000].map(t => check(t)),
    [true, true, false, false, false, true, false, true, true, false]
  );
  assert.equal(check(0, 'b'), true);
  assert.equal(check(0, 'b'), true);
  l.reset('a');
  assert.equal(check(5000), true);
  assert.equal(check(0, 'b'), false);
});
test('each check is atomic', () => {
  const { check } = replay(2, 2, 1);
  assert.deepEqual(
    [0, 0, 1000, 2000, 2000, 2500, 3000].map(t => check(t)),
    [true, true, true, true, false, false, true]
  );
  const fast = replay(1, 1, 2).check;
  assert.deepEqual(
    [0, 750, 1000].map(t => fast(t)),
    [true, false, true]
  );
  const slow = replay(2, 1, 2).check;
  assert.deepEqual(
    [0, 10, 40, 500].map(t => slow(t)),
    [true, false, false, true]
  );
});
test('time regression does not mint credit', () => {
  const { check } = replay(9, 1, 1);
  assert.deepEqual(
    [1000, 0, 1000, 1999, 2000].map(t => check(t)),
    [true, false, false, false, true]
  );
});
