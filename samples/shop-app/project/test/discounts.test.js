import assert from 'node:assert/strict';
import test from 'node:test';
import { cartTotal } from '../src/cart.js';
import { discountFor } from '../src/discounts.js';

test('orders of exactly $100 pay full price', () => {
  assert.equal(discountFor(10000), 0);
});

test('orders over $100 get 10% off', () => {
  assert.equal(discountFor(12005), 1201);
  assert.equal(cartTotal([{ price: 6000, quantity: 2 }]), 10800);
});
