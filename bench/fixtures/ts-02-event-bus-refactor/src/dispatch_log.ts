/** Wire protocol for the dispatch_log feed. */
export interface DispatchLog {
  readonly id: string;
  readonly topic: string;
  readonly consumer: string;
  readonly partition: string;
  readonly region: string;
  readonly delivery_mode: string;
  readonly channel: string;
  readonly published_ms: number;
  readonly delay_ms: number;
  readonly elapsed_ms: number;
  readonly retries: number;
  readonly payload_bytes: number;
  readonly delivered: boolean;
}

export const columns = [
  'id',
  'topic',
  'consumer',
  'partition',
  'region',
  'delivery_mode',
  'channel',
  'published_ms',
  'delay_ms',
  'elapsed_ms',
  'retries',
  'payload_bytes',
  'delivered',
] as const;
export const labels = [
  'topic',
  'consumer',
  'partition',
  'region',
  'delivery_mode',
  'channel',
] as const;
export const measures = [
  'published_ms',
  'delay_ms',
  'elapsed_ms',
  'retries',
  'payload_bytes',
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

export function fromObject(item: Record<string, unknown>): DispatchLog {
  for (const key of Object.keys(item))
    if (!isColumn(key)) throw new FeedError(key, 'unknown column');
  return Object.freeze({
    id: readText('id', item.id),
    topic: readText('topic', item.topic),
    consumer: readText('consumer', item.consumer),
    partition: readText('partition', item.partition),
    region: readText('region', item.region),
    delivery_mode: readText('delivery_mode', item.delivery_mode),
    channel: readText('channel', item.channel),
    published_ms: readNumber('published_ms', item.published_ms),
    delay_ms: readNumber('delay_ms', item.delay_ms),
    elapsed_ms: readNumber('elapsed_ms', item.elapsed_ms),
    retries: readNumber('retries', item.retries),
    payload_bytes: readNumber('payload_bytes', item.payload_bytes),
    delivered: readFlag('delivered', item.delivered),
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
): DispatchLog {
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
  row: DispatchLog,
  order: readonly Column[] = columns
) {
  return order.map(key => String(row[key])).join('\t');
}

export function redact(row: DispatchLog): DispatchLog {
  return Object.freeze({
    ...row,
    consumer: '[private]',
    delivery_mode: '[private]',
  });
}

export interface Change {
  column: Column;
  before: string | number | boolean;
  after: string | number | boolean;
}

export function compare(
  left: DispatchLog,
  right: DispatchLog
): Change[] {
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

export function patch(row: DispatchLog, updates: Partial<DispatchLog>) {
  if (updates.id !== undefined && updates.id !== row.id)
    throw new FeedError('id', 'id may not change');
  return fromObject({ ...row, ...updates });
}

export function project(row: DispatchLog, selected: readonly Column[]) {
  return selected.map(key => String(row[key]));
}

export function toSearchText(row: DispatchLog) {
  return labels.map(key => row[key].toLowerCase()).join(' ');
}
