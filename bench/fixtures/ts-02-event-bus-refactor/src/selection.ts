import {
  type DispatchLog,
  type Column,
  type Label,
  type Measure,
  labels,
  measures,
  isMeasure,
  isLabel,
  toSearchText,
} from './dispatch_log.ts';
export class Bounds {
  minimum?: number;
  maximum?: number;
  constructor(minimum?: number, maximum?: number) {
    if (
      minimum !== undefined &&
      maximum !== undefined &&
      minimum > maximum
    )
      throw new Error('reversed range');
    this.minimum = minimum;
    this.maximum = maximum;
  }

  static parse(raw: string) {
    function bound(text: string) {
      if (text === '') return undefined;
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)))
        throw new Error('invalid bound: ' + text);
      return Number(text);
    }
    const parts = raw.split('..');
    if (parts.length > 2 || !raw) throw new Error('expected range');
    return new Bounds(bound(parts[0]), bound(parts[1] ?? parts[0]));
  }

  allows(value: number) {
    if (this.minimum !== undefined && value < this.minimum)
      return false;
    if (this.maximum !== undefined && value > this.maximum)
      return false;
    return true;
  }

  describe() {
    if (this.minimum === this.maximum && this.minimum !== undefined)
      return String(this.minimum);
    return (this.minimum ?? '') + '..' + (this.maximum ?? '');
  }
}

export class Labels {
  allowed = new Set<string>();
  denied = new Set<string>();
  prefix?: string;
  static parse(raw: string) {
    const result = new Labels();
    for (const entry of raw.split(',')) {
      const value = entry.trim().toLowerCase();
      if (!value || value === '!') throw new Error('empty label');
      if (value.startsWith('!')) result.denied.add(value.slice(1));
      else if (value.endsWith('*')) {
        if (result.prefix !== undefined)
          throw new Error('two prefixes');
        result.prefix = value.slice(0, -1);
      } else result.allowed.add(value);
    }
    for (const value of result.allowed)
      if (result.denied.has(value))
        throw new Error('conflicting labels');
    return result;
  }

  allows(raw: string) {
    const key = raw.toLowerCase();
    if (this.denied.has(key)) return false;
    if (this.prefix !== undefined && !key.startsWith(this.prefix))
      return false;
    return !this.allowed.size || this.allowed.has(key);
  }

  describe() {
    const tokens = [...this.allowed];
    if (this.prefix !== undefined) tokens.push(this.prefix + '*');
    for (const key of this.denied) tokens.push('!' + key);
    return tokens.join(',');
  }
}

export class Selection {
  #text = new Map<Label, Labels>();
  #numbers = new Map<Measure, Bounds>();
  #words: string[] = [];
  #status?: boolean;
  static parse(tokens: readonly string[]) {
    const result = new Selection();
    for (const token of tokens) {
      const at = token.indexOf('=');
      if (at < 1) throw new Error('expected key=value');
      result.set(token.slice(0, at), token.slice(at + 1));
    }
    return result;
  }

  set(key: string, value: string) {
    if (isLabel(key)) {
      this.#text.set(key, Labels.parse(value));
      return;
    }
    if (isMeasure(key)) {
      this.#numbers.set(key, Bounds.parse(value));
      return;
    }
    if (key === 'search') {
      this.#words = value.toLowerCase().split(/\s+/).filter(Boolean);
      return;
    }
    if (
      key === 'delivered' &&
      (value === 'true' || value === 'false')
    ) {
      this.#status = value === 'true';
      return;
    }
    throw new Error('invalid selector: ' + key);
  }

  remove(key: Column) {
    if (isLabel(key)) return this.#text.delete(key);
    if (isMeasure(key)) return this.#numbers.delete(key);
    if (key === 'delivered') {
      const active = this.#status !== undefined;
      this.#status = undefined;
      return active;
    }
    return false;
  }

  allows(row: DispatchLog) {
    if (this.#status !== undefined && row.delivered !== this.#status)
      return false;
    for (const [key, predicate] of this.#text)
      if (!predicate.allows(row[key])) return false;
    for (const [key, predicate] of this.#numbers)
      if (!predicate.allows(row[key])) return false;
    if (this.#words.length) {
      const text = toSearchText(row);
      if (!this.#words.every(word => text.includes(word))) return false;
    }
    return true;
  }

  describe() {
    const tokens: string[] = [];
    for (const key of labels) {
      const value = this.#text.get(key);
      if (value) tokens.push(key + '=' + value.describe());
    }
    for (const key of measures) {
      const value = this.#numbers.get(key);
      if (value) tokens.push(key + '=' + value.describe());
    }
    if (this.#status !== undefined)
      tokens.push('delivered=' + this.#status);
    if (this.#words.length)
      tokens.push('search=' + this.#words.join(' '));
    return tokens;
  }

  filter(rows: Iterable<DispatchLog>, offset = 0, limit = Infinity) {
    const output: DispatchLog[] = [];
    for (const row of rows) {
      if (output.length >= limit) break;
      if (!this.allows(row)) continue;
      if (offset > 0) {
        offset--;
        continue;
      }
      output.push(row);
    }
    return output;
  }

  count(rows: Iterable<DispatchLog>) {
    let total = 0;
    for (const row of rows) if (this.allows(row)) total++;
    return total;
  }
}
