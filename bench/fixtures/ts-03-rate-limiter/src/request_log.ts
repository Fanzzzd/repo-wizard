/** Wire protocol for the request_log feed. */
export interface RequestLog {
  readonly id: string;
  readonly client: string;
  readonly route: string;
  readonly method: string;
  readonly region: string;
  readonly plan: string;
  readonly resource: string;
  readonly received_ms: number;
  readonly queue_ms: number;
  readonly elapsed_ms: number;
  readonly request_bytes: number;
  readonly response_bytes: number;
  readonly allowed: boolean;
}

export const columns = [
  'id',
  'client',
  'route',
  'method',
  'region',
  'plan',
  'resource',
  'received_ms',
  'queue_ms',
  'elapsed_ms',
  'request_bytes',
  'response_bytes',
  'allowed',
] as const;
export const labels = [
  'client',
  'route',
  'method',
  'region',
  'plan',
  'resource',
] as const;
export const measures = [
  'received_ms',
  'queue_ms',
  'elapsed_ms',
  'request_bytes',
  'response_bytes',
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

export function fromObject(item: Record<string, unknown>): RequestLog {
  for (const key of Object.keys(item))
    if (!isColumn(key)) throw new FeedError(key, 'unknown column');
  return Object.freeze({
    id: readText('id', item.id),
    client: readText('client', item.client),
    route: readText('route', item.route),
    method: readText('method', item.method),
    region: readText('region', item.region),
    plan: readText('plan', item.plan),
    resource: readText('resource', item.resource),
    received_ms: readNumber('received_ms', item.received_ms),
    queue_ms: readNumber('queue_ms', item.queue_ms),
    elapsed_ms: readNumber('elapsed_ms', item.elapsed_ms),
    request_bytes: readNumber('request_bytes', item.request_bytes),
    response_bytes: readNumber('response_bytes', item.response_bytes),
    allowed: readFlag('allowed', item.allowed),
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
): RequestLog {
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
  row: RequestLog,
  order: readonly Column[] = columns
) {
  return order.map(key => String(row[key])).join('\t');
}

export function redact(row: RequestLog): RequestLog {
  return Object.freeze({
    ...row,
    route: '[private]',
    plan: '[private]',
  });
}

export interface Change {
  column: Column;
  before: string | number | boolean;
  after: string | number | boolean;
}

export function compare(left: RequestLog, right: RequestLog): Change[] {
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

export function patch(row: RequestLog, updates: Partial<RequestLog>) {
  if (updates.id !== undefined && updates.id !== row.id)
    throw new FeedError('id', 'id may not change');
  return fromObject({ ...row, ...updates });
}

export function project(row: RequestLog, selected: readonly Column[]) {
  return selected.map(key => String(row[key]));
}

export function toSearchText(row: RequestLog) {
  return labels.map(key => row[key].toLowerCase()).join(' ');
}
