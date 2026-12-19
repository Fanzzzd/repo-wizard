import {
  type DispatchLog,
  type Change,
  columns,
  compare,
  decode,
  encode,
  patch,
  parseHeader,
  fromObject,
} from './dispatch_log.ts';
import { Selection } from './selection.ts';
export type Receipt = {
  inserted: number;
  ignored: number;
  rejected: { line: number; reason: string }[];
};
export type Difference = {
  added: string[];
  missing: string[];
  changed: Map<string, Change[]>;
};
export class Journal implements Iterable<DispatchLog> {
  #rows = new Map<string, DispatchLog>();
  #generation = 0;
  get size() {
    return this.#rows.size;
  }

  get generation() {
    return this.#generation;
  }
  [Symbol.iterator]() {
    return this.#rows.values();
  }

  get(id: string) {
    return this.#rows.get(id);
  }

  insert(value: DispatchLog): boolean {
    const row = fromObject({ ...value });
    const previous = this.get(row.id);
    if (previous) {
      if (compare(previous, row).length === 0) return false;
      throw new Error('conflict: ' + row.id);
    }
    this.#rows.set(row.id, row);
    this.#generation++;
    return true;
  }

  replace(id: string, updates: Partial<DispatchLog>, expected: number) {
    if (expected !== this.generation)
      throw new Error('revision conflict');
    const row = this.get(id);
    if (!row) throw new Error('unknown record');
    const next = patch(row, updates);
    if (compare(row, next).length) {
      this.#rows.set(id, next);
      this.#generation++;
    }
    return next;
  }

  import(source: string, atomic = true): Receipt {
    const lines = source.split(/\r?\n/);
    if (!lines.at(-1)) lines.pop();
    const order = parseHeader(lines.shift() ?? '');
    const receipt: Receipt = { inserted: 0, ignored: 0, rejected: [] };
    const target = atomic ? this.clone() : this;
    for (const [i, line] of lines.entries()) {
      try {
        const row = decode(line, order);
        if (target.insert(row)) receipt.inserted++;
        else receipt.ignored++;
      } catch (error) {
        receipt.rejected.push({
          line: i + 2,
          reason:
            error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (atomic) {
      if (receipt.rejected.length)
        throw new Error(
          'batch rejected: ' + receipt.rejected[0].reason
        );
      this.#rows = target.#rows;
      this.#generation = target.#generation;
    }
    return receipt;
  }

  save() {
    const lines = [columns.join('\t')];
    for (const row of this) lines.push(encode(row));
    return lines.join('\n') + '\n';
  }

  clone() {
    const next = new Journal();
    next.#rows = new Map(this.#rows);
    next.#generation = this.generation;
    return next;
  }

  read(query: Selection, offset = 0, limit = Infinity) {
    return query.filter(this, offset, limit);
  }

  since(cutoff: number) {
    return Array.from(this)
      .filter(row => row.published_ms >= cutoff)
      .sort((a, b) => a.published_ms - b.published_ms);
  }

  window(from: number, until: number) {
    const result = new Journal();
    for (const row of this) {
      if (row.published_ms >= from && row.published_ms < until)
        result.insert(row);
    }
    return result;
  }

  groups() {
    return [...new Set(Array.from(this, row => row.topic))].sort();
  }

  latest(group: string) {
    let result: DispatchLog | undefined;
    for (const row of this) {
      if (row.topic !== group) continue;
      if (!result || result.published_ms <= row.published_ms)
        result = row;
    }
    return result;
  }

  failures() {
    return Array.from(this).filter(row => !row.delivered);
  }

  purgeBefore(cutoff: number) {
    let removed = 0;
    for (const row of this) {
      if (row.published_ms >= cutoff) continue;
      this.#rows.delete(row.id);
      removed++;
    }
    if (removed) this.#generation++;
    return removed;
  }

  combine(other: Iterable<DispatchLog>) {
    const next = this.clone();
    const before = this.size;
    for (const row of other) next.insert(row);
    this.#rows = next.#rows;
    this.#generation = next.generation;
    return this.size - before;
  }

  compare(newer: Journal): Difference {
    const result: Difference = {
      added: [],
      missing: [],
      changed: new Map(),
    };
    for (const row of this) {
      const next = newer.get(row.id);
      if (!next) {
        result.missing.push(row.id);
        continue;
      }
      const changes = compare(row, next);
      if (changes.length) result.changed.set(row.id, changes);
    }
    for (const row of newer)
      if (!this.get(row.id)) result.added.push(row.id);
    return result;
  }

  partition(predicate: (row: DispatchLog) => boolean) {
    const yes = new Journal(),
      no = new Journal();
    for (const row of this) {
      if (predicate(row)) yes.insert(row);
      else no.insert(row);
    }
    return { yes, no };
  }

  *chunks(size: number) {
    if (!Number.isInteger(size) || size <= 0)
      throw new Error('invalid chunk size');
    let page: DispatchLog[] = [];
    for (const row of this) {
      page.push(row);
      if (page.length === size) {
        yield page;
        page = [];
      }
    }
    if (page.length) yield page;
  }
}

export interface Checkpoint {
  revision: number;
  text: string;
  count: number;
}

export function checkpoint(journal: Journal): Checkpoint {
  return Object.freeze({
    revision: journal.generation,
    text: journal.save(),
    count: journal.size,
  });
}

export function restore(snapshot: Checkpoint): Journal {
  const result = new Journal();
  const receipt = result.import(snapshot.text);
  if (receipt.ignored || receipt.inserted !== snapshot.count)
    throw new Error('inconsistent snapshot size');
  return result;
}

export type Update =
  | { kind: 'insert'; record: DispatchLog }
  | { kind: 'correct'; id: string; fields: Partial<DispatchLog> }
  | { kind: 'expire'; before: number };

/** Stage a reviewable update without changing the live journal. */
export function previewUpdates(
  source: Journal,
  updates: Iterable<Update>,
  revision: number
) {
  if (source.generation !== revision) throw new Error('stale revision');
  const draft = source.clone();
  let inserted = 0,
    corrected = 0,
    expired = 0,
    ignored = 0;
  for (const item of updates) {
    switch (item.kind) {
      case 'insert':
        if (draft.insert(item.record)) inserted++;
        else ignored++;
        break;
      case 'correct': {
        const before = draft.generation;
        draft.replace(item.id, item.fields, before);
        if (draft.generation === before) ignored++;
        else corrected++;
        break;
      }
      case 'expire':
        if (!Number.isSafeInteger(item.before) || item.before < 0)
          throw new Error('bad cutoff');
        expired += draft.purgeBefore(item.before);
        break;
    }
  }
  return {
    draft,
    delta: source.compare(draft),
    inserted,
    corrected,
    expired,
    ignored,
  };
}

export interface GroupHealth {
  name: string;
  first: number;
  last: number;
  successes: number;
  failures: number;
}

export function health(journal: Journal): GroupHealth[] {
  const results = new Map<string, GroupHealth>();
  for (const row of journal) {
    const name = row.topic;
    let current = results.get(name);
    if (!current) {
      current = {
        name,
        first: row.published_ms,
        last: row.published_ms,
        successes: 0,
        failures: 0,
      };
      results.set(name, current);
    }
    current.first = Math.min(current.first, row.published_ms);
    current.last = Math.max(current.last, row.published_ms);
    if (row.delivered) current.successes++;
    else current.failures++;
  }
  return [...results.values()].sort(
    (a, b) => b.failures - a.failures || a.name.localeCompare(b.name)
  );
}
