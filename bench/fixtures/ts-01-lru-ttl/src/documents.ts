import type { Cache, DocumentSource } from './contracts.ts';
export function cached(
  source: DocumentSource,
  cache: Cache<string, string>,
  ttlMs: number
): DocumentSource {
  const pending = new Map<string, Promise<string>>();
  return {
    async read(path) {
      const hit = cache.get(path);
      if (hit !== undefined) return hit;
      const running = pending.get(path);
      if (running) return running;
      const request = source
        .read(path)
        .then(value => {
          cache.set(path, value, ttlMs);
          return value;
        })
        .finally(() => pending.delete(path));
      pending.set(path, request);
      return request;
    },
  };
}
