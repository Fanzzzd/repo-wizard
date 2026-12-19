import {
  type Label,
  type Measure,
  isLabel,
  isMeasure,
} from './dispatch_log.ts';
export type Format = 'table' | 'csv' | 'html';
export interface Profile {
  title: string;
  owner: string;
  timezone: string;
  destination: string;
  locale: string;
  group_by: Label;
  order_by: Measure;
  format: Format;
  page_size: number;
  max_rows: number;
  retention_days: number;
  precision: number;
  column_width: number;
  sample_size: number;
  descending: boolean;
  show_header: boolean;
  include_failures: boolean;
  deduplicate: boolean;
  compact: boolean;
  redact: boolean;
}

export const standard: Readonly<Profile> = Object.freeze({
  title: 'Messaging activity',
  owner: 'messaging-ops',
  timezone: 'UTC',
  destination: 'messaging-reports',
  locale: 'en-US',
  group_by: 'topic',
  order_by: 'published_ms',
  format: 'table',
  page_size: 50,
  max_rows: 10000,
  retention_days: 30,
  precision: 2,
  column_width: 32,
  sample_size: 1000,
  descending: true,
  show_header: true,
  include_failures: true,
  deduplicate: false,
  compact: false,
  redact: false,
});
function bool(key: string, raw: string) {
  switch (raw.toLowerCase()) {
    case 'yes':
    case 'on':
    case 'true':
    case '1':
      return true;
    case 'no':
    case 'off':
    case 'false':
    case '0':
      return false;
    default:
      throw new Error('expected a boolean for ' + key);
  }
}

function bounded(key: string, raw: string, min: number, max: number) {
  const n = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(n) ||
    n < min ||
    n > max
  )
    throw new Error(key + ' must be in ' + min + '..' + max);
  return n;
}

export function configure(
  profile: Profile,
  key: string,
  input: string
): Profile {
  const value = input.trim();
  if (!value || /[\r\n\t]/.test(value))
    throw new Error('invalid setting ' + key);
  const result = { ...profile };
  switch (key) {
    case 'title':
      result.title = value;
      break;
    case 'owner':
      result.owner = value;
      break;
    case 'timezone':
      result.timezone = value;
      break;
    case 'destination':
      result.destination = value;
      break;
    case 'locale':
      result.locale = value;
      break;
    case 'group_by':
      if (!isLabel(value)) throw new Error('invalid group_by');
      result.group_by = value;
      break;
    case 'order_by':
      if (!isMeasure(value)) throw new Error('invalid order_by');
      result.order_by = value;
      break;
    case 'format':
      if (!(value === 'table' || value === 'csv' || value === 'html'))
        throw new Error('invalid format');
      result.format = value;
      break;
    case 'page_size':
      result.page_size = bounded(key, value, 1, 500);
      break;
    case 'max_rows':
      result.max_rows = bounded(key, value, 1, 100000);
      break;
    case 'retention_days':
      result.retention_days = bounded(key, value, 1, 3650);
      break;
    case 'precision':
      result.precision = bounded(key, value, 0, 6);
      break;
    case 'column_width':
      result.column_width = bounded(key, value, 8, 128);
      break;
    case 'sample_size':
      result.sample_size = bounded(key, value, 1, 10000);
      break;
    case 'descending':
      result.descending = bool(key, value);
      break;
    case 'show_header':
      result.show_header = bool(key, value);
      break;
    case 'include_failures':
      result.include_failures = bool(key, value);
      break;
    case 'deduplicate':
      result.deduplicate = bool(key, value);
      break;
    case 'compact':
      result.compact = bool(key, value);
      break;
    case 'redact':
      result.redact = bool(key, value);
      break;
    default:
      throw new Error('unknown report preference: ' + key);
  }
  return result;
}

export function readProfile(
  source: string,
  initial: Profile = standard
): Profile {
  let result = { ...initial };
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1)
      throw new Error('missing assignment on line ' + (index + 1));
    result = configure(
      result,
      line.slice(0, at).trim(),
      line.slice(at + 1)
    );
  }
  return result;
}

export function writeProfile(profile: Profile): string {
  return Object.entries(profile)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + '=' + value + '\n')
    .join('');
}

export function fromEnvironment(
  env: Record<string, string | undefined>,
  initial: Profile = standard
) {
  const prefix = 'MESSAGING_REPORT_';
  let result = { ...initial };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !key.startsWith(prefix)) continue;
    result = configure(
      result,
      key.slice(prefix.length).toLowerCase(),
      value
    );
  }
  return result;
}

export function describeChanges(
  before: Profile,
  after: Profile
): string[] {
  const changes: string[] = [];
  for (const key of Object.keys(standard) as (keyof Profile)[]) {
    if (before[key] !== after[key])
      changes.push(key + ': ' + before[key] + ' → ' + after[key]);
  }
  return changes;
}

export class Preferences {
  #current: Profile;
  #prior: Profile[] = [];
  constructor(initial: Profile = standard) {
    this.#current = { ...initial };
  }

  get current(): Profile {
    return { ...this.#current };
  }

  apply(source: string) {
    const next = readProfile(source, this.#current);
    this.#prior.push(this.#current);
    this.#current = next;
    return this.current;
  }

  undo() {
    const previous = this.#prior.pop();
    if (!previous) return false;
    this.#current = previous;
    return true;
  }

  reset() {
    this.#prior = [];
    this.#current = { ...standard };
  }
}
