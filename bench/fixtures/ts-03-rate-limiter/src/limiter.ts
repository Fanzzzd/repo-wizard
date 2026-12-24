import { wallClock, type Clock } from './clock.ts';
import type { PolicyStore } from './policy.ts';
export class Limiter {
  private policies: PolicyStore;
  private clock: Clock;
  private counts = new Map<string, { start: number; count: number }>();
  constructor(policies: PolicyStore, clock: Clock = wallClock) {
    this.policies = policies;
    this.clock = clock;
  }

  allow(key: string): boolean {
    const policy = this.policies.get(key);
    if (!policy) return true;
    const now = this.clock.now();
    let window = this.counts.get(key);
    if (!window || now - window.start >= policy.windowMs) {
      window = { start: now, count: 0 };
      this.counts.set(key, window);
    }
    if (window.count >= policy.limit) return false;
    window.count++;
    return true;
  }

  reset(key: string) {
    this.counts.delete(key);
  }
}
