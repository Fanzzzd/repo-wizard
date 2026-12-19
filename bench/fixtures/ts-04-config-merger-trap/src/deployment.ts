/** Wire protocol for the deployment feed. */
export interface Deployment {
  readonly id: string;
  readonly service: string;
  readonly environment: string;
  readonly revision: string;
  readonly region: string;
  readonly author: string;
  readonly source: string;
  readonly applied_ms: number;
  readonly elapsed_ms: number;
  readonly file_count: number;
  readonly key_count: number;
  readonly warning_count: number;
  readonly active: boolean;
}

export const columns = [
  'id',
  'service',
  'environment',
  'revision',
  'region',
  'author',
  'source',
  'applied_ms',
  'elapsed_ms',
  'file_count',
  'key_count',
  'warning_count',
  'active',
] as const;
export const labels = [
  'service',
  'environment',
  'revision',
  'region',
  'author',
  'source',
] as const;
export const measures = [
  'applied_ms',
  'elapsed_ms',
  'file_count',
  'key_count',
  'warning_count',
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

export function fromObject(item: Record<string, unknown>): Deployment {
  for (const key of Object.keys(item))
    if (!isColumn(key)) throw new FeedError(key, 'unknown column');
  return Object.freeze({
    id: readText('id', item.id),
    service: readText('service', item.service),
    environment: readText('environment', item.environment),
    revision: readText('revision', item.revision),
    region: readText('region', item.region),
    author: readText('author', item.author),
    source: readText('source', item.source),
    applied_ms: readNumber('applied_ms', item.applied_ms),
    elapsed_ms: readNumber('elapsed_ms', item.elapsed_ms),
    file_count: readNumber('file_count', item.file_count),
    key_count: readNumber('key_count', item.key_count),
    warning_count: readNumber('warning_count', item.warning_count),
    active: readFlag('active', item.active),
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
): Deployment {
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
  row: Deployment,
  order: readonly Column[] = columns
) {
  return order.map(key => String(row[key])).join('\t');
}

export function redact(row: Deployment): Deployment {
  return Object.freeze({
    ...row,
    environment: '[private]',
    author: '[private]',
  });
}

export interface Change {
  column: Column;
  before: string | number | boolean;
  after: string | number | boolean;
}

export function compare(left: Deployment, right: Deployment): Change[] {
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

export function patch(row: Deployment, updates: Partial<Deployment>) {
  if (updates.id !== undefined && updates.id !== row.id)
    throw new FeedError('id', 'id may not change');
  return fromObject({ ...row, ...updates });
}

export function project(row: Deployment, selected: readonly Column[]) {
  return selected.map(key => String(row[key]));
}

export function toSearchText(row: Deployment) {
  return labels.map(key => row[key].toLowerCase()).join(' ');
}
