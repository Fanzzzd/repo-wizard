import assert from 'node:assert/strict';
import test from 'node:test';
import { cartTotal } from '../src/cart.js';

test('an empty cart costs nothing', () => {
  assert.equal(cartTotal([]), 0);
});

test('the total includes every item', () => {
  assert.equal(cartTotal([{ price: 2500, quantity: 4 }]), 10000);
});
