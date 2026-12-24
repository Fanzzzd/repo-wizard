import test from 'node:test';
import assert from 'node:assert/strict';
import { LruCache } from '../src/cache.ts';
import { cached } from '../src/documents.ts';
import {
  type FetchLog,
  columns,
  fromObject,
  decode,
  encode,
  compare,
  project,
  redact,
  parseHeader,
  patch,
} from '../src/fetch_log.ts';
import {
  standard,
  readProfile,
  writeProfile,
  Preferences,
  describeChanges,
  fromEnvironment,
  configure,
} from '../src/settings.ts';
import { Distribution, Summary } from '../src/statistics.ts';
import { Bounds, Labels, Selection } from '../src/selection.ts';
import { Table } from '../src/export.ts';
import { ReportConsole, parseCommand } from '../src/console.ts';
import {
  Journal,
  checkpoint,
  restore,
  previewUpdates,
  health,
} from '../src/journal.ts';

test('cache reads and invalidation', async () => {
  let reads = 0;
  const c = new LruCache<string, string>(4);
  const source = cached(
    {
      async read(path) {
        reads++;
        return path;
      },
    },
    c,
    10000
  );
  assert.deepEqual(
    await Promise.all([source.read('/'), source.read('/')]),
    ['/', '/']
  );
  assert.equal(await source.read('/'), '/');
  assert.equal(reads, 1);
  assert.equal(c.delete('/'), true);
  assert.equal(c.size, 0);
});

test('failed loads can be retried', async () => {
  let calls = 0;
  const cache = new LruCache<string, string>(3);
  const documents = cached(
    {
      async read() {
        if (!calls++) throw new Error('offline');
        return 'ok';
      },
    },
    cache,
    100
  );
  await assert.rejects(documents.read('a'), /offline/);
  assert.equal(cache.size, 0);
  assert.equal(await documents.read('a'), 'ok');
  assert.equal(calls, 2);
});

// Operations reports

function sample(id: string, group: string, at: number): FetchLog {
  return fromObject({
    id,
    origin: group,
    resource: 'sample-resource',
    method: 'sample-method',
    region: 'sample-region',
    protocol: 'sample-protocol',
    cache_status: 'sample-cache_status',
    received_ms: at + 0,
    elapsed_ms: at + 1,
    upstream_ms: at + 2,
    bytes: at + 3,
    status_code: at + 4,
    served: at % 2 === 0,
  });
}
function records() {
  const j = new Journal();
  j.insert(sample('p', 'east', 3));
  j.insert(sample('q', 'west', 8));
  j.insert(sample('r', 'east', 6));
  return j;
}
test('wire roundtrip and mapping', () => {
  const row = sample('a', 'x', 3);
  assert.deepEqual(decode(encode(row)), row);
  assert.deepEqual(project(row, ['id', 'origin', 'received_ms']), [
    'a',
    'x',
    '3',
  ]);
  const order = [...columns].reverse();
  assert.deepEqual(parseHeader(order.join('\t')), order);
  assert.deepEqual(decode(encode(row, order), order), row);
  assert.throws(() => decode('bad'));
  assert.throws(() => parseHeader('id\tid'));
  assert.throws(() => fromObject({ ...row, unknown: 0 }));
  assert.notDeepEqual(redact(row), row);
  assert.equal(compare(row, redact(row)).length, 2);
  assert.throws(() => patch(row, { id: 'other' }));
  assert.throws(() => patch(row, { origin: 'a\tx' }));
});
test('profiles survive storage and failed edits', () => {
  const p = new Preferences();
  assert.deepEqual(readProfile(writeProfile(standard)), standard);
  p.apply('# dashboard\npage_size=10\nformat=csv');
  assert.equal(describeChanges(standard, p.current).length, 2);
  assert.throws(() => p.apply('page_size=3\nprecision=100'));
  assert.equal(p.current.page_size, 10);
  assert.equal(p.current.format, 'csv');
  assert.ok(p.undo());
  assert.deepEqual(p.current, standard);
  assert.equal(p.undo(), false);
  const env = fromEnvironment({
    HOME: 'tmp',
    GATEWAY_REPORT_COMPACT: 'yes',
  });
  assert.equal(env.compact, true);
});
test('profile validation', () => {
  for (const [key, value] of [
    ['title', ' '],
    ['owner', ' '],
    ['timezone', ' '],
    ['destination', ' '],
    ['locale', ' '],
    ['group_by', 'invalid'],
    ['order_by', 'invalid'],
    ['format', 'invalid'],
    ['page_size', '501'],
    ['max_rows', '100001'],
    ['retention_days', '3651'],
    ['precision', '7'],
    ['column_width', '129'],
    ['sample_size', '10001'],
    ['descending', 'invalid'],
    ['show_header', 'invalid'],
    ['include_failures', 'invalid'],
    ['deduplicate', 'invalid'],
    ['compact', 'invalid'],
    ['redact', 'invalid'],
  ]) {
    assert.throws(() => configure(standard, key, value), key);
  }
});
test('range and label matching', () => {
  const labels = Labels.parse('e*,!echo');
  assert.ok(labels.allows('East'));
  assert.ok(!labels.allows('echo'));
  assert.ok(!labels.allows('west'));
  assert.throws(() => Labels.parse('foo,!foo'));
  assert.ok(Bounds.parse('..10').allows(10));
  assert.throws(() => Bounds.parse('11..10'));
  assert.ok(Bounds.parse('0').allows(0));
  const selection = Selection.parse(['origin=east', 'received_ms=4..']);
  const journal = records();
  const found = journal.read(selection, 0, 1);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'r');
  assert.equal(Selection.parse(selection.describe()).count(journal), 1);
  assert.ok(selection.remove('received_ms'));
  assert.equal(selection.count(journal), 2);
  selection.set('search', 'east sample');
  assert.equal(selection.count(journal), 2);
});
test('snapshot roundtrip', () => {
  const source = records();
  const copy = new Journal();
  const file = source.save();
  const receipt = copy.import(file);
  assert.equal(receipt.inserted, 3);
  assert.equal(copy.import(file).ignored, 3);
  assert.deepEqual(copy.get('q'), source.get('q'));
  assert.equal(copy.latest('east')?.id, 'r');
  assert.equal(copy.purgeBefore(5), 1);
  assert.equal(copy.since(1)[0].id, 'r');
  assert.equal(copy.get('q')?.received_ms, 8);
  assert.deepEqual(
    Array.from(source.chunks(2), part => part.length),
    [2, 1]
  );
  assert.equal(source.partition(row => row.served).yes.size, 2);
});
test('batch rollback and conflicts', () => {
  const input = records().save() + 'bad\n';
  const j = new Journal();
  assert.throws(() => j.import(input));
  assert.equal(j.size, 0);
  assert.equal(j.generation, 0);
  const receipt = j.import(input, false);
  assert.equal(receipt.rejected[0].line, 5);
  assert.equal(j.combine(records()), 0);
  const version = j.generation;
  const original = j.clone();
  assert.throws(() => j.replace('p', { id: 'x' }, version));
  j.replace('p', { origin: 'north' }, version);
  assert.throws(() => j.replace('p', {}, version));
  const delta = original.compare(j);
  assert.deepEqual(delta.changed.get('p'), [
    { column: 'origin', before: 'east', after: 'north' },
  ]);
  const subset = j.window(3, 8);
  assert.deepEqual(j.compare(subset).missing, ['q']);
  assert.deepEqual(subset.compare(j).added, ['q']);
});
test('statistics and chronological grouping', () => {
  const d = new Distribution();
  assert.equal(d.average, undefined);
  for (const v of [5, 1, 3, 7, 9]) d.observe(v);
  assert.equal(d.total, 25);
  assert.equal(d.average, 5);
  assert.equal(d.percentile(50), 5);
  assert.equal(d.percentile(100), 9);
  assert.deepEqual(d.histogram([2, 5, 7]), [1, 2, 1, 1]);
  assert.throws(() => d.histogram([3, 3]));
  assert.equal(d.trimmedMean(1), 5);
  assert.deepEqual(d.rollingMean(2), [3, 2, 5, 8]);
  const source = records();
  const summary = Summary.collect(source);
  assert.equal(summary.count, 3);
  assert.equal(summary.successes, 2);
  assert.equal(summary.metrics.received_ms.total, 17);
  const groups = Summary.grouped(source, 'origin');
  assert.equal(groups.get('east')?.count, 2);
  assert.deepEqual([...Summary.series(source, 5).keys()], [0, 5]);
  assert.deepEqual(Summary.top(source, 'origin', 1), [
    { key: 'east', count: 2 },
  ]);
});
test('report escaping and transformations', () => {
  const t = new Table('<title>', ['region', 'quote']);
  t.push(['a,b', 'x&y']);
  t.push(['x"y', 'A']);
  assert.ok(t.csv().includes('"a,b"'));
  assert.ok(t.csv().includes('"x""y"'));
  assert.ok(t.html().includes('&lt;title&gt;'));
  assert.ok(t.html().includes('x&amp;y'));
  assert.throws(() => t.push(['short']));
  assert.deepEqual(t.transpose().rows[0], ['region', 'a,b', 'x"y']);
  assert.deepEqual(t.project(['quote']).rows, [['x&y'], ['A']]);
  const [a, b] = t.pages(1);
  a.append(b);
  assert.deepEqual(a, t);
  assert.throws(() => t.append(t.transpose()));
});
test('console paging and commands', () => {
  const c = new ReportConsole(records());
  c.batch('set format csv\nset page_size 1\nset compact yes');
  assert.ok(c.run('list').includes('q,west'));
  assert.ok(c.run('next').includes('r,east'));
  assert.ok(c.run('select origin=east').includes('2 selected'));
  assert.equal(c.currentPage, 0);
  assert.ok(c.run('summary').includes('east,2'));
  assert.throws(() => c.run('page 4'));
  assert.throws(() => c.run('series 0'));
  assert.ok(c.run('history').includes('next'));
  assert.throws(() => parseCommand('latest'));
  assert.equal(c.run('groups'), 'east\nwest');
  assert.ok(c.run('trend 5').includes('elapsed_ms'));
  assert.equal(c.run('reset'), 'settings reset');
  assert.equal(c.selected().length, 3);
});
test('snapshot integrity and update previews', () => {
  const source = records();
  const saved = checkpoint(source);
  const copy = restore(saved);
  assert.equal(copy.save(), source.save());
  assert.throws(() => restore({ ...saved, count: saved.count + 1 }));
  const result = previewUpdates(
    source,
    [
      { kind: 'insert', record: sample('s', 'east', 12) },
      { kind: 'correct', id: 'r', fields: { served: false } },
      { kind: 'expire', before: 4 },
    ],
    source.generation
  );
  assert.equal(result.inserted, 1);
  assert.equal(result.corrected, 1);
  assert.equal(result.expired, 1);
  assert.deepEqual(result.delta.added, ['s']);
  assert.deepEqual(result.delta.missing, ['p']);
  assert.equal(result.delta.changed.size, 1);
  assert.equal(source.save(), saved.text);
  assert.throws(() =>
    previewUpdates(source, [], source.generation + 1)
  );
  assert.deepEqual(health(result.draft)[0], {
    name: 'east',
    first: 6,
    last: 12,
    successes: 1,
    failures: 1,
  });
});
