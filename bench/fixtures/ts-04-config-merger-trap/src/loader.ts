import { defaults, type Config } from './schema.ts';
import { merge } from './merger.ts';
import { validate } from './validator.ts';
export function load(
  layers: unknown[],
  env: Record<string, string> = {}
): Config {
  let value = defaults;
  for (const layer of layers) value = merge(value, layer as object);
  for (const [key, raw] of Object.entries(env)) {
    if (key.startsWith('APP__'))
      value = merge(value, { [key.slice(5).toLowerCase()]: raw });
  }

  validate(value);
  return value;
}
