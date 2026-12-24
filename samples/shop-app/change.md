MODIFY src/discounts.js
```
<<<<<<< SEARCH
export function discountFor(subtotal) {
=======
const BIG_ORDER = 10000;

export function discountFor(subtotal) {
  if (subtotal > BIG_ORDER) return Math.round(subtotal * 0.1);
>>>>>>> REPLACE
```

MODIFY src/cart.js
```
<<<<<<< SEARCH
export function cartTotal(items) {
=======
import { discountFor } from './discounts.js';

export function cartTotal(items) {
>>>>>>> REPLACE
<<<<<<< SEARCH
  return subtotal;
=======
  return subtotal - discountFor(subtotal);
>>>>>>> REPLACE
```
