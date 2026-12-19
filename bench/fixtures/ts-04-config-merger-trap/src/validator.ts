import type { Config } from './schema.ts';
export function validate(value: unknown): asserts value is Config {
  const config = value as Config;
  if (!config?.server) throw new Error('server');
  if (!Number.isFinite(config.server.port))
    throw new Error('server.port');
  if (!Array.isArray(config.tags)) throw new Error('tags');
}
