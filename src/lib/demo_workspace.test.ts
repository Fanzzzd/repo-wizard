import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  createDemoWorkspacePatch,
  DEMO_FILES,
  demoGraph,
  demoDeps,
  parseDemoUrlParams,
  readDemoFile,
} from './demo_workspace';

const [a, b] = createDemoWorkspacePatch().submittedComparison!.slots;
const versions = [a, b].map(slot =>
  Object.fromEntries(
    slot.analysis!.operations.flatMap(op =>
      op.type === 'modify' ? [[op.filePath, op.content]] : []
    )
  )
);
const [A, B] = versions;
const dataUrl = (js: string) =>
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

// Use Node's ESM loader and test runner on the actual fixture bodies.
// Only the import specifiers change. No temp repository or network transport.
function execute(deliver: string, tests: string) {
  const retry = dataUrl(A['src/retry.js']);
  const sender = dataUrl(deliver.replace('./retry.js', retry));
  const input = `
    import { deliver } from '${sender}';
    async function probe(deliver) {
      const keys = [];
      const post = async ({headers}) => {
        keys.push(headers['Idempotency-Key']);
        return new Response(null, {status:204});
      };
      const event = { id:'evt_41',type:'order.sent' };
      await deliver(event,post);
      await deliver({...event},post);
      return keys.length===2 && keys.every(k=>k===event.id);
    }
    console.log('replay='+await probe(deliver));
    await import('${dataUrl(DEMO_FILES['test/retry.test.js'].replace('../src/retry.js', retry))}');
    await import('${dataUrl(tests.replace('../src/deliver.js', sender))}');
  `;
  return spawnSync(process.execPath, ['--input-type=module'], {
    input,
    encoding: 'utf8',
  });
}

describe('outbox', () => {
  it.each([
    ['baseline', DEMO_FILES, A, false, false],
    ['baseline', DEMO_FILES, B, true, false],
    ['A', A, A, false, true],
    ['A', A, B, false, true],
    ['B', B, B, false, false],
  ] as const)(
    'runs %s with the shared retry policy and checks replay (case %#)',
    (_, source, tests, fails, replay) => {
      const { status, stdout, stderr } = execute(
        source['src/deliver.js'],
        tests['test/deliver.test.js']
      );
      expect(status, stdout + stderr).toBe(fails ? 1 : 0);
      expect(stdout).toContain('replay=' + replay);
      expect(stdout).toContain('retries 503 only once');
      expect(stdout).toContain('rejects a bad request');
      if (fails)
        expect(stdout + stderr).toContain('reuses the key after a 504');
    }
  );
  it('keeps the sample and its context consistent', () => {
    expect(Object.keys(DEMO_FILES)).toHaveLength(8);
    expect(A['src/retry.js']).toBe(B['src/retry.js']);
    for (const [i, slot] of [a, b].entries()) {
      const contents = versions[i];
      expect(contents['src/deliver.js'].split('\n')[5]).toBe(
        i ? '  const key = crypto.randomUUID();' : '  const key = event.id;'
      );
      expect(
        Math.max(
          ...contents['test/deliver.test.js']
            .split('\n')
            .map((s: string) => s.length)
        )
      ).toBeLessThanOrEqual(48);
      for (const [path, text] of Object.entries<string>(contents)) {
        expect(slot.rawMarkdown).toContain(path);
        expect(slot.rawMarkdown).toContain(text);
      }
    }
    expect(readDemoFile('constructor')).toBeNull();
    expect(demoGraph().totalEdges).toBe(3);
    expect(demoDeps(['src/deliver.js']).map(f => f.relativePath)).toEqual([
      'src/retry.js',
    ]);
  });
  it.each([
    ['src-tauri/src/harness.rs', 'src/deliver.js'],
    ['src/app/state/turns.ts', 'test/deliver.test.js'],
    ['package.json', 'src/deliver.js'],
    ['constructor', 'src/deliver.js'],
  ])('resolves %s to a real comparison', (input, path) => {
    const patch = createDemoWorkspacePatch(
      parseDemoUrlParams('?demo=1&compare=' + input + '&file=__proto__')
    );
    expect(patch.arenaComparePath).toBe(path);
    expect(patch.activeFilePath).toBeUndefined();
    expect(patch.review).toBeNull();
  });
});
