import assert from 'node:assert/strict';
import test from 'node:test';
import { discountFor } from '../src/discounts.js';

test('a $450 order saves $45', () => {
  assert.equal(discountFor(45000), 4500);
});

test('a $900 order saves at most $50', () => {
  assert.equal(discountFor(90000), 5000);
});
