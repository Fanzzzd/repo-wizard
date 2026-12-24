/** Wire protocol for the fetch_log feed. */
export interface FetchLog {
  readonly id: string;
  readonly origin: string;
  readonly resource: string;
  readonly method: string;
  readonly region: string;
  readonly protocol: string;
  readonly cache_status: string;
  readonly received_ms: number;
  readonly elapsed_ms: number;
  readonly upstream_ms: number;
  readonly bytes: number;
  readonly status_code: number;
  readonly served: boolean;
}

export const columns = [
  'id',
  'origin',
  'resource',
  'method',
  'region',
  'protocol',
  'cache_status',
  'received_ms',
  'elapsed_ms',
  'upstream_ms',
  'bytes',
  'status_code',
  'served',
] as const;
export const labels = [
  'origin',
  'resource',
  'method',
  'region',
  'protocol',
  'cache_status',
] as const;
export const measures = [
  'received_ms',
  'elapsed_ms',
  'upstream_ms',
  'bytes',
  'status_code',
] as const;
export type Column = (typeof columns)[number];
export type Label = (typeof labels)[number];
export type Measure = (typeof measures)[number];
export class FeedError extends Error {
  field: string;
  constructor(field: string, reason: string) {
    super(field + ': ' + reason);
    this.field = field;
  }
}

function readText(field: string, value: unknown) {
  if (typeof value !== 'string' || !value.trim())
    throw new FeedError(field, 'expected text');
  if (value.length > 256) throw new FeedError(field, 'too long');
  if (/[\u0000-\u001f\u007f]/u.test(value))
    throw new FeedError(field, 'control character');
  return value.trim();
}

function readNumber(field: string, value: unknown) {
  const n =
    typeof value === 'string' && /^\d+$/.test(value)
      ? Number(value)
      : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    throw new FeedError(field, 'expected unsigned integer');
  return n;
}

function readFlag(field: string, value: unknown) {
  switch (value) {
    case 'true':
    case 'yes':
    case '1':
    case true:
      return true;
    case 'false':
    case 'no':
    case '0':
    case false:
      return false;
    default:
      throw new FeedError(field, 'expected a flag');
  }
}

export function fromObject(item: Record<string, unknown>): FetchLog {
  for (const key of Object.keys(item))
    if (!isColumn(key)) throw new FeedError(key, 'unknown column');
  return Object.freeze({
    id: readText('id', item.id),
    origin: readText('origin', item.origin),
    resource: readText('resource', item.resource),
    method: readText('method', item.method),
    region: readText('region', item.region),
    protocol: readText('protocol', item.protocol),
    cache_status: readText('cache_status', item.cache_status),
    received_ms: readNumber('received_ms', item.received_ms),
    elapsed_ms: readNumber('elapsed_ms', item.elapsed_ms),
    upstream_ms: readNumber('upstream_ms', item.upstream_ms),
    bytes: readNumber('bytes', item.bytes),
    status_code: readNumber('status_code', item.status_code),
    served: readFlag('served', item.served),
  });
}

export function isColumn(name: string): name is Column {
  return columns.some(key => key === name);
}

export function isMeasure(name: string): name is Measure {
  return measures.some(key => key === name);
}

export function isLabel(name: string): name is Label {
  return labels.some(key => key === name);
}

export function decode(
  line: string,
  order: readonly Column[] = columns
): FetchLog {
  const parts = line.replace(/\r?\n$/, '').split('\t');
  if (parts.length !== order.length)
    throw new FeedError('row', 'unexpected column count');
  return fromObject(
    Object.fromEntries(order.map((key, i) => [key, parts[i]]))
  );
}

export function parseHeader(line: string): Column[] {
  const parts = line.trim().split('\t');
  if (
    parts.length !== columns.length ||
    new Set(parts).size !== columns.length
  )
    throw new FeedError('header', 'incomplete or duplicate columns');
  return parts.map(field => {
    if (!isColumn(field)) throw new FeedError(field, 'bad header');
    return field;
  });
}

export function encode(
  row: FetchLog,
  order: readonly Column[] = columns
) {
  return order.map(key => String(row[key])).join('\t');
}

export function redact(row: FetchLog): FetchLog {
  return Object.freeze({
    ...row,
    resource: '[private]',
    protocol: '[private]',
  });
}

export interface Change {
  column: Column;
  before: string | number | boolean;
  after: string | number | boolean;
}

export function compare(left: FetchLog, right: FetchLog): Change[] {
  const changes: Change[] = [];
  for (const column of columns) {
    if (left[column] !== right[column])
      changes.push({
        column,
        before: left[column],
        after: right[column],
      });
  }
  return changes;
}

export function patch(row: FetchLog, updates: Partial<FetchLog>) {
  if (updates.id !== undefined && updates.id !== row.id)
    throw new FeedError('id', 'id may not change');
  return fromObject({ ...row, ...updates });
}

export function project(row: FetchLog, selected: readonly Column[]) {
  return selected.map(key => String(row[key]));
}

export function toSearchText(row: FetchLog) {
  return labels.map(key => row[key].toLowerCase()).join(' ');
}
