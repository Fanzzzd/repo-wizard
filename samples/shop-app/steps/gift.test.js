import assert from 'node:assert/strict';
import test from 'node:test';
import { cartTotal } from '../src/cart.js';

const card = { price: 15000, quantity: 1, giftCard: true };

test('gift cards pay full price', () => {
  assert.equal(cartTotal([card]), 15000);
});

test('only merchandise in a mixed cart earns a discount', () => {
  assert.equal(cartTotal([card, { price: 11000, quantity: 1 }]), 24900);
});
