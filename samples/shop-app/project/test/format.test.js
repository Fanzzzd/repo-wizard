import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPrice } from '../src/format.js';

test('prices show dollars and cents', () => {
  assert.equal(formatPrice(1250), '$12.50');
});
