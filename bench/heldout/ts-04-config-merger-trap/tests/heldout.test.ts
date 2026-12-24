import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../src/loader.ts';
import { merge } from '../src/merger.ts';
import { validate } from '../src/validator.ts';
test('nested precedence, replacements and aliases', () => {
  const first = {
    server: { host: 'edge', tls: { enabled: true } },
    tags: ['x', 'y'],
  };
  const patch = { tags: ['z'], server: { tls: { cert: 'a' } } };
  const c = load([first, patch]);
  assert.deepEqual(c, {
    server: {
      host: 'edge',
      port: 8080,
      tls: { enabled: true, cert: 'a' },
    },
    tags: ['z'],
    retries: 2,
  });
  c.tags.push('n');
  c.server.tls.cert = 'changed';
  assert.deepEqual(patch.tags, ['z']);
  assert.equal(patch.server.tls.cert, 'a');
  const d = load([]);
  d.server.tls.enabled = true;
  d.tags.length = 0;
  assert.deepEqual(load([]).tags, ['local']);
  assert.equal(load([]).server.tls.enabled, false);
  assert.deepEqual(merge({ a: { b: 1, c: [2] } }, { a: { c: [] } }), {
    a: { b: 1, c: [] },
  });
});
test('env types', () => {
  const c = load([{ server: { tls: { enabled: true } } }], {
    APP__SERVER__TLS__ENABLED: 'false',
    APP__SERVER__PORT: '0012',
    APP__RETRIES: '0',
    APP__TAGS: ' a , b ',
    APP__SERVER__HOST: '123',
    OTHER: 'anything',
  });
  assert.deepEqual(c, {
    server: {
      host: '123',
      port: 12,
      tls: { enabled: false, cert: '' },
    },
    retries: 0,
    tags: ['a', 'b'],
  });
  assert.deepEqual(load([], { APP__TAGS: '' }).tags, []);
});
test('invalid layers, even when shadowed', () => {
  for (const [x, path] of [
    [null, 'root'],
    [[], 'root'],
    [new Date(), 'root'],
    [{ server: null }, 'server'],
    [{ server: { tls: { enabled: 1 } } }, 'server.tls.enabled'],
    [{ server: { port: 65536 } }, 'server.port'],
    [{ server: { host: '' } }, 'server.host'],
    [{ tags: ['x', 4] }, 'tags'],
    [{ tags: [''] }, 'tags'],
    [{ retries: 1.5 }, 'retries'],
    [{ retries: '1' }, 'retries'],
    [{ extra: 1 }, 'extra'],
    [
      JSON.parse('{"server":{"__proto__":{"dirty":true}}}'),
      'server.__proto__',
    ],
    [{ constructor: {} }, 'constructor'],
    [{ server: { prototype: {} } }, 'server.prototype'],
  ] as const) {
    assert.throws(
      () => load([x, { retries: 1 }]),
      (e: Error) => e.message.toLowerCase().includes(path),
      path
    );
  }
  assert.throws(() => validate({ server: { port: 123 }, tags: [] }));
  assert.equal(({} as any).dirty, undefined);
});
test('invalid environment', () => {
  for (const [key, v] of [
    ['SERVER__PORT', '42x'],
    ['SERVER__PORT', '0'],
    ['SERVER__PORT', ' 4'],
    ['SERVER__TLS__ENABLED', 'True'],
    ['RETRIES', '11'],
    ['RETRIES', '-1'],
    ['TAGS', 'a, ,b'],
    ['SERVER__MISSING', '1'],
  ]) {
    assert.throws(
      () => load([], { ['APP__' + key]: v }),
      (e: Error) =>
        e.message
          .toLowerCase()
          .includes(key.toLowerCase().replaceAll('__', '.'))
    );
  }
});

test('complete schema and inclusive limits', () => {
  for (const [port, retries] of [
    [1, 0],
    [65535, 10],
  ]) {
    const value = load([{ server: { port }, retries }]);
    validate(value);
    assert.equal(value.server.port, port);
    assert.equal(value.retries, retries);
  }
  const value = load([]);
  assert.throws(() => validate({ ...value, unexpected: true }));
  assert.throws(() =>
    validate({ ...value, server: { ...value.server, tls: {} } })
  );
  assert.throws(() => validate({ ...value, tags: [false] }));
  assert.throws(
    () => load([{ server: { tls: { cert: 42 } } }]),
    /server\.tls\.cert/i
  );
});
