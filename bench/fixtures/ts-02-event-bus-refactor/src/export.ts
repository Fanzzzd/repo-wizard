import {
  type DispatchLog,
  type Column,
  columns,
  redact,
  project,
} from './dispatch_log.ts';
import { type Profile, standard } from './settings.ts';
import { Summary } from './statistics.ts';

function csvCell(text: string) {
  if (/[",\r\n]/.test(text))
    return '"' + text.replaceAll('"', '""') + '"';
  return text;
}

function htmlCell(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function truncate(text: string, width: number) {
  if (width === 0) return '';
  const chars = Array.from(text);
  return chars.length <= width
    ? text
    : chars.slice(0, width - 1).join('') + '…';
}

export class Table {
  title: string;
  header: string[];
  rows: string[][] = [];
  constructor(title: string, columns: readonly string[]) {
    this.title = title;
    this.header = [...columns];
  }

  push(cells: readonly string[]) {
    if (cells.length !== this.header.length)
      throw new Error(
        'expected ' + this.header.length + ' cells, got ' + cells.length
      );
    this.rows.push([...cells]);
  }

  static records(
    items: Iterable<DispatchLog>,
    profile: Profile = standard
  ) {
    const fields: readonly Column[] = profile.compact
      ? ['id', 'topic', 'delay_ms']
      : columns;
    const table = new Table(profile.title, fields);
    for (const row of items) {
      if (table.rows.length >= profile.max_rows) break;
      table.push(project(profile.redact ? redact(row) : row, fields));
    }
    return table;
  }

  static breakdown(
    items: Iterable<DispatchLog>,
    profile: Profile = standard
  ) {
    const table = new Table(profile.title, [
      profile.group_by,
      'count',
      'success %',
      'mean',
      'median',
      'p95',
      'max',
    ]);
    const groups = Summary.grouped(items, profile.group_by);
    for (const [key, summary] of Array.from(groups).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      const measure = summary.metrics[profile.order_by];
      const rate = 100 * (summary.successRate ?? 0);
      table.push([
        key,
        String(summary.count),
        rate.toFixed(profile.precision),
        (measure.average ?? 0).toFixed(profile.precision),
        String(measure.percentile(50)),
        String(measure.percentile(95)),
        String(measure.maximum),
      ]);
    }
    return table;
  }

  static trend(
    current: Summary,
    previous: Summary,
    profile: Profile = standard
  ) {
    const table = new Table(profile.title, [
      'measure',
      'before',
      'after',
      'change %',
    ]);
    for (const item of current.compare(previous)) {
      table.push([
        item.measure,
        item.baseline.toFixed(profile.precision),
        item.current.toFixed(profile.precision),
        item.percentage === undefined
          ? 'n/a'
          : item.percentage.toFixed(profile.precision),
      ]);
    }
    return table;
  }

  page(index: number, size: number) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      !Number.isInteger(size) ||
      size < 1
    )
      throw new Error('invalid pagination');
    const table = new Table(this.title, this.header);
    for (const row of this.rows.slice(index * size, (index + 1) * size))
      table.push(row);
    return table;
  }

  *pages(size: number) {
    if (!Number.isInteger(size) || size < 1)
      throw new Error('invalid page size');
    for (let index = 0; index * size < this.rows.length; index++)
      yield this.page(index, size);
  }

  transpose() {
    const columns = [
      'field',
      ...this.rows.map((_, i) => String(i + 1)),
    ];
    const table = new Table(this.title, columns);
    this.header.forEach((column, i) =>
      table.push([column, ...this.rows.map(row => row[i])])
    );
    return table;
  }

  project(names: string[]) {
    const indices = names.map(key => {
      const index = this.header.indexOf(key);
      if (index < 0) throw new Error('unknown field ' + key);
      return index;
    });
    const result = new Table(this.title, names);
    for (const row of this.rows)
      result.push(indices.map(index => row[index]));
    return result;
  }

  append(table: Table) {
    if (
      this.header.length !== table.header.length ||
      this.header.some((key, i) => table.header[i] !== key)
    )
      throw new Error('incompatible tables');
    for (const row of table.rows.slice()) this.push(row);
  }

  *lines(showHeader = true) {
    if (showHeader) yield this.header;
    yield* this.rows;
  }

  widths(profile: Profile) {
    const widths = this.header.map(() => 0);
    for (const row of this.lines(profile.show_header)) {
      row.forEach((value, i) => {
        const count = Math.min(
          Array.from(value).length,
          profile.column_width
        );
        widths[i] = Math.max(widths[i], count);
      });
    }
    return widths;
  }

  csv(profile: Profile = standard) {
    let output = '';
    for (const row of this.lines(profile.show_header)) {
      output += row.map(csvCell).join(',') + '\r\n';
    }
    return output;
  }

  html(profile: Profile = standard) {
    const lines = [
      '<table>',
      '<caption>' + htmlCell(this.title) + '</caption>',
    ];
    if (profile.show_header) {
      lines.push('<thead><tr>');
      for (const column of this.header)
        lines.push('<th scope="col">' + htmlCell(column) + '</th>');
      lines.push('</tr></thead>');
    }
    lines.push('<tbody>');
    for (const row of this.rows) {
      lines.push('<tr>');
      for (const value of row)
        lines.push('<td>' + htmlCell(value) + '</td>');
      lines.push('</tr>');
    }
    lines.push('</tbody>', '</table>');
    return lines.join('\n') + '\n';
  }

  plain(profile: Profile = standard) {
    const widths = this.widths(profile);
    const separator = profile.compact ? ' ' : ' | ';
    let output = '';
    let first = true;
    for (const row of this.lines(profile.show_header)) {
      const cells = row.map((value, i) => {
        const short = truncate(value, widths[i]);
        return short + ' '.repeat(widths[i] - Array.from(short).length);
      });
      output += cells.join(separator).trimEnd() + '\n';
      if (first && profile.show_header && !profile.compact) {
        output +=
          widths.map(width => '-'.repeat(width)).join('-+-') + '\n';
      }
      first = false;
    }
    return output;
  }

  render(profile: Profile = standard) {
    switch (profile.format) {
      case 'table':
        return this.plain(profile);
      case 'csv':
        return this.csv(profile);
      case 'html':
        return this.html(profile);
    }
  }
}
