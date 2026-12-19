import { columns, type Deployment } from './deployment.ts';
import { Journal } from './journal.ts';
import { Summary } from './statistics.ts';
import { Selection } from './selection.ts';
import {
  Preferences,
  writeProfile,
  type Profile,
  standard,
} from './settings.ts';
import { Table } from './export.ts';

const signatures = {
  help: 'show available commands',
  status: 'show active and total records',
  fields: 'display all field names',
  show: 'ID — show record details',
  latest: 'service — inspect most recent entry',
  groups: 'list service values',
  set: 'KEY VALUE — update a report preference',
  undo: 'restore the previous preference',
  reset: 'clear selection and preferences',
  profile: 'print current preferences',
  history: 'list recent commands',
  page: 'INDEX — open a report page',
  next: 'move to the next page',
  prev: 'move to the previous page',
  select: '[FIELD=VALUE ...] — replace filters',
  list: 'show the first page',
  summary: 'summarize selected rows',
  series: 'MILLISECONDS — bucket selected rows by time',
  trend: 'TIMESTAMP — compare activity across a cutoff',
} as const;
type Verb = keyof typeof signatures;
interface Command {
  verb: Verb;
  args: string[];
}

export function parseCommand(source: string): Command {
  const [name, ...args] = source.trim().split(/\s+/);
  if (!Object.hasOwn(signatures, name))
    throw new Error('unknown command: ' + name);
  const verb = name as Verb;
  switch (verb) {
    case 'show':
    case 'latest':
      if (args.length !== 1) throw new Error('expected a single key');
      break;
    case 'series':
    case 'page':
    case 'trend':
      if (
        args.length !== 1 ||
        !/^\d+$/.test(args[0]) ||
        !Number.isSafeInteger(Number(args[0]))
      )
        throw new Error('expected a nonnegative integer');
      break;
    case 'set':
      if (args.length < 2)
        throw new Error('expected a key and a value');
      break;
    case 'select':
      break;
    default:
      if (args.length) throw new Error('unexpected command arguments');
  }
  return { verb, args };
}

export class ReportConsole {
  readonly journal: Journal;
  #preferences: Preferences;
  #selection = new Selection();
  #history: string[] = [];
  #page = 0;
  constructor(
    journal: Journal = new Journal(),
    profile: Profile = standard
  ) {
    this.journal = journal;
    this.#preferences = new Preferences(profile);
  }

  get currentPage() {
    return this.#page;
  }

  get profile() {
    return this.#preferences.current;
  }

  get filters() {
    return this.#selection.describe();
  }

  reset() {
    this.#page = 0;
    this.#selection = new Selection();
    this.#preferences.reset();
  }

  selected() {
    const profile = this.profile;
    let rows = this.#selection.filter(this.journal);
    if (!profile.include_failures)
      rows = rows.filter(row => row.active);
    rows.sort((a, b) => {
      const delta = a[profile.order_by] - b[profile.order_by];
      return profile.descending ? -delta : delta;
    });
    if (profile.deduplicate) {
      const seen = new Set<string>();
      rows = rows.filter(row => {
        if (seen.has(row.service)) return false;
        seen.add(row.service);
        return true;
      });
    }
    return rows.slice(0, profile.max_rows);
  }

  run(line: string): string {
    const command = parseCommand(line);
    const result = this.execute(command);
    this.#history.push(line.trim());
    if (this.#history.length > 50) this.#history.shift();
    return result;
  }

  batch(script: string) {
    let out = '';
    for (const [i, raw] of script.split(/\r?\n/).entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      try {
        const text = this.run(line);
        out += text.endsWith('\n') ? text : text + '\n';
      } catch (error) {
        throw new Error('command ' + (i + 1) + ': ' + String(error));
      }
    }
    return out;
  }

  status() {
    return [
      this.journal.size + ' records',
      this.selected().length + ' selected',
      this.journal.failures().length + ' failures',
      'revision ' + this.journal.generation,
    ].join(', ');
  }

  page(index: number) {
    const selected = this.selected();
    const profile = this.profile;
    if (index > 0 && index * profile.page_size >= selected.length)
      throw new Error('page beyond last record');
    const table = Table.records(selected, profile).page(
      index,
      profile.page_size
    );
    const output = table.render(profile);
    this.#page = index;
    return output;
  }

  detail(row: Deployment | undefined) {
    if (!row) throw new Error('record not found');
    return Table.records([row], this.profile)
      .transpose()
      .render(this.profile);
  }

  series(period: number) {
    const table = new Table(this.profile.title, [
      'applied_ms',
      'records',
      'successes',
      'elapsed_ms p95',
    ]);
    for (const [time, summary] of Summary.series(
      this.selected(),
      period
    )) {
      table.push([
        String(time),
        String(summary.count),
        String(summary.successes),
        String(summary.metrics.elapsed_ms.percentile(95)),
      ]);
    }
    return table.render(this.profile);
  }

  trend(cutoff: number) {
    const before = new Summary(),
      after = new Summary();
    for (const row of this.selected()) {
      if (row.applied_ms < cutoff) before.push(row);
      else after.push(row);
    }
    return Table.trend(after, before, this.profile).render(
      this.profile
    );
  }

  execute({ verb, args }: Command): string {
    switch (verb) {
      case 'help':
        return Object.entries(signatures)
          .map(([key, value]) => key + ' ' + value)
          .join('\n');
      case 'status':
        return this.status();
      case 'fields':
        return columns.join('\n');
      case 'show':
        return this.detail(this.journal.get(args[0]));
      case 'latest':
        return this.detail(this.journal.latest(args[0]));
      case 'set':
        this.#preferences.apply(
          args[0] + '=' + args.slice(1).join(' ')
        );
        this.#page = 0;
        return 'updated ' + args[0];
      case 'undo':
        if (!this.#preferences.undo())
          throw new Error('nothing to undo');
        this.#page = 0;
        return 'restored';
      case 'reset':
        this.reset();
        return 'settings reset';
      case 'profile':
        return writeProfile(this.profile);
      case 'history':
        return this.#history.join('\n');
      case 'next':
        return this.page(this.#page + 1);
      case 'prev':
        return this.page(Math.max(0, this.#page - 1));
      case 'page':
        return this.page(Number(args[0]));
      case 'list':
        return this.page(0);
      case 'summary':
        return Table.breakdown(this.selected(), this.profile).render(
          this.profile
        );
      case 'series':
        return this.series(Number(args[0]));
      case 'trend':
        return this.trend(Number(args[0]));
      case 'groups':
        return this.journal.groups().join('\n');
      case 'select':
        this.#selection = Selection.parse(args);
        this.#page = 0;
        return this.status();
    }
  }
}
