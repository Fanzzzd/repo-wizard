import {
  type DispatchLog,
  type Measure,
  type Label,
  measures,
} from './dispatch_log.ts';
export class Distribution {
  #values: number[] = [];
  #total = 0;
  #mean = 0;
  #m2 = 0;
  #sorted?: number[];
  observe(value: number) {
    if (!Number.isFinite(value))
      throw new Error('nonfinite measurement');
    this.#values.push(value);
    this.#total += value;
    this.#sorted = undefined;
    const delta = value - this.#mean;
    this.#mean += delta / this.count;
    this.#m2 += delta * (value - this.#mean);
  }

  get count() {
    return this.#values.length;
  }

  get total() {
    return this.#total;
  }

  get average() {
    return this.count ? this.#mean : undefined;
  }

  get deviation() {
    return this.count > 1
      ? Math.sqrt(this.#m2 / (this.count - 1))
      : undefined;
  }

  get minimum() {
    return this.percentile(0);
  }

  get maximum() {
    return this.percentile(100);
  }

  #ordered() {
    return (this.#sorted ??= this.#values
      .slice()
      .sort((a, b) => a - b));
  }

  percentile(p: number): number | undefined {
    if (!Number.isFinite(p) || p < 0 || p > 100)
      throw new Error('invalid percentile');
    return this.#ordered()[Math.floor(((this.count - 1) * p) / 100)];
  }

  histogram(bounds: number[]) {
    for (const [i, b] of bounds.entries())
      if (!Number.isFinite(b) || (i && b <= bounds[i - 1]))
        throw new Error('non-increasing bounds');
    const bins = Array<number>(bounds.length + 1).fill(0);
    let index = 0;
    for (const value of this.#ordered()) {
      while (index < bounds.length && value > bounds[index]) index++;
      bins[index]++;
    }
    return bins;
  }

  outliers(sigma = 3) {
    const deviation = this.deviation;
    if (deviation === undefined) return [];
    return this.#values.filter(
      value => Math.abs(value - this.#mean) > sigma * deviation
    );
  }

  extend(other: Distribution) {
    for (const value of other.#values.slice()) this.observe(value);
  }

  trimmedMean(remove: number) {
    if (!Number.isInteger(remove) || remove < 0)
      throw new Error('invalid trim');
    if (remove * 2 >= this.count) return undefined;
    const kept = this.#ordered().slice(remove, this.count - remove);
    return kept.reduce((sum, x) => sum + x, 0) / kept.length;
  }

  rollingMean(width: number) {
    if (!Number.isInteger(width) || width <= 0)
      throw new Error('invalid window');
    const output: number[] = [];
    let sum = 0;
    for (const [index, value] of this.#values.entries()) {
      sum += value;
      if (index >= width) sum -= this.#values[index - width];
      if (index + 1 >= width) output.push(sum / width);
    }
    return output;
  }

  snapshot() {
    return {
      count: this.count,
      total: this.total,
      mean: this.average,
      minimum: this.minimum,
      median: this.percentile(50),
      p95: this.percentile(95),
      maximum: this.maximum,
      deviation: this.deviation,
    };
  }
}

export interface Comparison {
  measure: Measure;
  baseline: number;
  current: number;
  percentage?: number;
}

export class Summary {
  count = 0;
  successes = 0;
  readonly metrics: Record<Measure, Distribution> = {
    published_ms: new Distribution(),
    delay_ms: new Distribution(),
    elapsed_ms: new Distribution(),
    retries: new Distribution(),
    payload_bytes: new Distribution(),
  };
  push(row: DispatchLog) {
    this.count++;
    if (row.delivered) this.successes++;
    for (const key of measures) this.metrics[key].observe(row[key]);
  }

  get successRate() {
    return this.count ? this.successes / this.count : undefined;
  }

  combine(other: Summary) {
    this.count += other.count;
    this.successes += other.successes;
    for (const key of measures)
      this.metrics[key].extend(other.metrics[key]);
  }

  compare(previous: Summary) {
    const results: Comparison[] = [];
    for (const measure of measures) {
      const current = this.metrics[measure].average;
      const baseline = previous.metrics[measure].average;
      if (current === undefined || baseline === undefined) continue;
      results.push({
        measure,
        current,
        baseline,
        percentage:
          baseline === 0
            ? undefined
            : (100 * (current - baseline)) / baseline,
      });
    }
    return results;
  }

  static collect(rows: Iterable<DispatchLog>) {
    const result = new Summary();
    for (const row of rows) result.push(row);
    return result;
  }

  static group<K>(
    rows: Iterable<DispatchLog>,
    key: (row: DispatchLog) => K
  ) {
    const groups = new Map<K, Summary>();
    for (const row of rows) {
      const label = key(row);
      let summary = groups.get(label);
      if (!summary) {
        summary = new Summary();
        groups.set(label, summary);
      }
      summary.push(row);
    }
    return groups;
  }

  static grouped(rows: Iterable<DispatchLog>, label: Label) {
    return Summary.group(rows, row => row[label]);
  }

  static series(rows: Iterable<DispatchLog>, period: number) {
    if (!Number.isSafeInteger(period) || period <= 0)
      throw new Error('invalid period');
    const buckets = Summary.group(
      rows,
      row => Math.floor(row.published_ms / period) * period
    );
    return new Map([...buckets].sort(([a], [b]) => a - b));
  }

  static top(rows: Iterable<DispatchLog>, label: Label, n: number) {
    const counts = Array.from(
      Summary.grouped(rows, label),
      ([key, value]) => ({ key, count: value.count })
    );
    return counts
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, n);
  }
}
