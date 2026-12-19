import type { Clock, Cache } from './contracts.ts';
export class LruCache<K, V> implements Cache<K, V> {
  private entries = new Map<K, { value: V; until: number }>();
  private limit: number;
  private clock: Clock;
  constructor(limit: number, clock: Clock = { now: Date.now }) {
    if (!Number.isInteger(limit) || limit < 0)
      throw new RangeError('invalid limit');
    this.limit = limit;
    this.clock = clock;
  }

  get size() {
    return this.entries.size;
  }

  set(key: K, value: V, ttlMs = Infinity) {
    if (this.entries.size >= this.limit) {
      const first = this.entries.keys().next();
      if (!first.done) this.entries.delete(first.value);
    }
    this.entries.set(key, { value, until: this.clock.now() + ttlMs });
  }

  get(key: K) {
    const item = this.entries.get(key);
    if (!item || this.clock.now() > item.until) return undefined;
    return item.value;
  }

  peek(key: K) {
    return this.entries.get(key)?.value;
  }

  delete(key: K) {
    return this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }
}
