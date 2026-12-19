import type { Limiter } from './limiter.ts';
export function dispatch<T>(
  limiter: Limiter,
  key: string,
  execute: () => T
) {
  if (!limiter.allow(key)) return { status: 429 } as const;
  return { status: 200, data: execute() } as const;
}
