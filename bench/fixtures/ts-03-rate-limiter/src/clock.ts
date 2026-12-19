export interface Clock {
  now(): number;
}

export const wallClock: Clock = { now: () => Date.now() };
export class ManualClock implements Clock {
  private current = 0;
  now() {
    return this.current;
  }

  set(time: number) {
    this.current = time;
  }

  advance(ms: number) {
    this.current += ms;
  }
}
