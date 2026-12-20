import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Option, Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { leaveDiff } from '../App';
import { sampleModel } from '../testing';
import {
  clampTerminalHeight,
  TERMINAL_DEFAULT,
  TERMINAL_MIN,
} from '../terminal/TerminalPanel';
import {
  safeLink,
  shellId,
  shellIdFor,
  terminalKeys,
} from '../terminal/sessions';
import { isDemoPath } from '#lib/demo_sentinel';
import { M, Project, type AppModel } from '../types';
import { projectData, transition } from './AppStore';
import { harnessIdle } from './acp';
import { getOperationTargetPath, statusToken } from './domain';
import { migrateProject } from './migrate';
import {
  pipeline,
  planLine,
  sheetFacts,
  sheetState,
  sheetTitle,
  sheetTone,
  uncheckedReason,
  type SheetState,
  type Tone,
} from './sheet';

const ready = sampleModel({ state: 'ready' }),
  review = ready.review!,
  verdict = review.harnessVerification!;
const draft = sampleModel();
/** The same model outside the sample: a real folder on the desktop. */
const desktop = (m: AppModel): AppModel => ({
  ...m,
  rootPath: '/repo',
  projectRoot: '/repo',
  worktrees: m.worktrees.map(w =>
    w.path === m.rootPath ? { ...w, path: '/repo' } : w
  ),
  threads: m.threads.map(s => ({
    ...s,
    projectRoot: '/repo',
    worktreePath: s.id === m.activeThreadId ? '/repo' : '/repo-' + s.id,
  })),
});
const judged = (
  patch: Partial<typeof verdict> | null,
  base = ready
): AppModel => ({
  ...base,
  review: {
    ...review,
    harnessVerification: patch ? { ...verdict, ...patch } : null,
  },
});
const written = (...statuses: ('applied' | 'error' | 'pending')[]) => ({
  ...ready,
  review: {
    ...review,
    changes: review.changes.map((c, i) => ({ ...c, status: statuses[i] })),
  },
});
const stopped = (stage: 'failed' | 'empty', diagnostic = '') => ({
  ...draft,
  harness: { ...harnessIdle(2), stage, diagnostic },
});

describe('Task sheet state', () => {
  // The sample writes nothing, so only a real folder can be held.
  const held = transition(desktop(ready), M.NewThread()).model;
  const cases: [SheetState, AppModel, string, Tone, Tone][] = [
    ['Draft', draft, '', 'neutral', 'neutral'],
    ['Held', held, '', 'neutral', 'neutral'],
    ['Running', { ...draft, preparing: 'harness' }, '', 'neutral', 'neutral'],
    // A finished run whose change is still being staged.
    [
      'Running',
      desktop({ ...draft, reviewBusy: true }),
      '',
      'neutral',
      'neutral',
    ],
    [
      'Ready',
      ready,
      'Recorded run: the change passed the check.',
      'neutral',
      'success',
    ],
    [
      'Unchecked',
      judged({ checked: false }),
      'Ready, not checked.',
      'warning',
      'warning',
    ],
    ['Unchecked', judged(null), 'Ready, not checked.', 'warning', 'warning'],
    [
      'Stale',
      judged({ stale: true }),
      'Files changed since the check.',
      'warning',
      'warning',
    ],
    [
      'CheckFailed',
      judged({ verified: false, turns: 2 }),
      'The check still fails after 2 tries.',
      'danger',
      'danger',
    ],
    [
      'CheckFailed',
      judged({ verified: false, turns: 1 }),
      'The check fails.',
      'danger',
      'danger',
    ],
    [
      'Applied',
      written('applied', 'applied'),
      'Simulated: 2 files written to main.',
      'neutral',
      'neutral',
    ],
    [
      'Partial',
      written('applied', 'error'),
      'Some files could not be written.',
      'danger',
      'danger',
    ],
    ['NoChange', stopped('empty'), 'No change was made.', 'neutral', 'neutral'],
    [
      'Failed',
      stopped('failed', 'agent offline\nstack'),
      'The run stopped: agent offline',
      'danger',
      'danger',
    ],
    [
      'Failed',
      { ...draft, reviewError: 'Backup failed' },
      'The run stopped: Backup failed',
      'danger',
      'danger',
    ],
    [
      'Answer',
      {
        ...draft,
        taskMode: 'ask',
        composerMode: 'qa',
        single: { ...draft.single, rawMarkdown: 'It sums the line totals.' },
      },
      '',
      'neutral',
      'neutral',
    ],
  ];

  it('covers all twelve states', () => {
    expect(new Set(cases.map(([state]) => state)).size).toBe(12);
  });

  it('shows no run in progress while the sample loads its recording', () => {
    expect(sheetState({ ...draft, reviewBusy: true })).toBe('Draft');
    expect(sheetState(sampleModel({ state: 'running' }))).toBe('Running');
  });

  it.each(cases)(
    'reads %s from run facts alone',
    (state, model, title, sampleTone, desktopTone) => {
      expect(sheetState(model)).toBe(state);
      const facts = sheetFacts(model),
        sample = isDemoPath(model.rootPath);
      expect(facts.sample).toBe(sample);
      expect(sheetTitle(state, facts)).toBe(title);
      expect(sheetTone(state, facts)).toBe(sampleTone);
      const real = sample ? desktop(model) : model;
      expect(sheetState(real)).toBe(state);
      expect(sheetTone(state, sheetFacts(real))).toBe(desktopTone);
      expect(pipeline(model).map(s => s.name)).toEqual([
        'Read',
        'Edit',
        'Check',
        'Result',
      ]);
    }
  );

  it('keeps emerald for a check that ran here, passed and is current', () => {
    const real = desktop(ready);
    const tone = (m: AppModel) => sheetTone(sheetState(m), sheetFacts(m));
    expect(tone(real)).toBe('success');
    expect(sheetTitle('Ready', sheetFacts(real))).toBe(
      'The change passed your check.'
    );
    for (const patch of [
      { checked: false },
      { verified: false },
      { stale: true },
    ])
      expect(tone(desktop(judged(patch)))).not.toBe('success');
    // A written change is never emerald: the card reports the write.
    expect(tone(desktop(written('applied', 'applied')))).toBe('neutral');
    expect(
      sheetTitle('Applied', sheetFacts(desktop(written('applied', 'applied'))))
    ).toBe('2 files written to main.');
  });

  it('moves Ready to Stale when a file changes outside the run', () => {
    expect(sheetState(ready)).toBe('Ready');
    const edited = transition(
      ready,
      M.FileChanged({ rootPath: ready.rootPath })
    ).model;
    expect(sheetState(edited)).toBe('Stale');
    expect(edited.review?.harnessVerification).toMatchObject({
      checked: true,
      verified: true,
      stale: true,
    });
    expect(pipeline(edited)[2]).toMatchObject({
      state: 'skipped',
      fact: 'out of date',
    });
    // Files being put back name only the change's own paths. That is not
    // an outside edit unless a file holds something else, which is read
    // from disk. No time window decides it.
    const own = review.changes.map(c => getOperationTargetPath(c.operation));
    const echo = transition(
      ready,
      M.FileChanged({ rootPath: ready.rootPath, paths: own })
    );
    expect(sheetState(echo.model)).toBe('Ready');
    expect(echo.jobs.map(job => job.name)).toContain('VerifyFolder');
    const verified = (drift: string[]) =>
      transition(
        echo.model,
        M.FolderVerified({
          backupId: review.backupId,
          token: statusToken(review),
          drift,
        })
      ).model;
    expect(sheetState(verified([]))).toBe('Ready');
    expect(sheetState(verified([own[0]]))).toBe('Stale');
    // One path outside the change is enough, with no read needed.
    const mixed = transition(
      ready,
      M.FileChanged({ rootPath: ready.rootPath, paths: [...own, 'README.md'] })
    );
    expect(sheetState(mixed.model)).toBe('Stale');
    expect(mixed.jobs.map(job => job.name)).not.toContain('VerifyFolder');
    // A folder the change created reports as its own.
    const folder = own[0].split('/')[0];
    expect(
      sheetState(
        transition(
          ready,
          M.FileChanged({ rootPath: ready.rootPath, paths: [folder, own[0]] })
        ).model
      )
    ).toBe('Ready');
    // Another folder changing says nothing about this change.
    expect(
      sheetState(transition(ready, M.FileChanged({ rootPath: '/else' })).model)
    ).toBe('Ready');
  });

  it('prints only counts the run produced', () => {
    const facts = sheetFacts(ready);
    expect(facts).toMatchObject({
      changed: review.changes.length,
      command: verdict.verifyCmd,
      checked: true,
      verified: true,
      tries: verdict.turns,
    });
    expect(facts.read).toBe(verdict.packed?.length);
    expect(pipeline(ready).map(s => [s.state, s.fact])).toEqual([
      ['done', facts.read + ' files'],
      ['done', '2 files'],
      ['done', 'passed'],
      ['pending', 'Ready'],
    ]);
    expect(pipeline(judged({ checked: false }))[2]).toMatchObject({
      state: 'skipped',
      fact: 'not run',
    });
    expect(pipeline(draft).every(s => s.state === 'pending')).toBe(true);
  });

  it('says before the run whether a check will run', () => {
    const real = { ...desktop(draft), verifyCmd: 'pnpm test' };
    expect(planLine(real)).toBe(
      'Your agent reads the repo, makes the change, then runs pnpm test.'
    );
    expect(planLine({ ...real, autoVerify: false })).toMatch(
      /The check is off, so the result will be unchecked\.$/
    );
    expect(planLine({ ...real, verifyCmd: '  ' })).toMatch(
      /No check was found, so the result will be unchecked\.$/
    );
    expect(planLine({ ...real, taskMode: 'ask', composerMode: 'qa' })).toMatch(
      /No file is changed\.$/
    );
    expect(uncheckedReason(judged(null))).toBe(
      'This change came from a pasted reply. No check ran.'
    );
    expect(uncheckedReason(judged({ checked: false }))).toBe(
      'No check command was found for this project.'
    );
    expect(
      uncheckedReason({ ...judged({ checked: false }), autoVerify: false })
    ).toBe('The check was turned off for this run.');
  });
});

describe('Saved compare tasks', () => {
  // A project file written before the single task sheet.
  const saved = () => {
    const data = JSON.parse(JSON.stringify(projectData(desktop(ready))));
    const [thread] = data.threads;
    Object.assign(thread, {
      taskMode: 'compare',
      view: 'arena',
      arenaComparePath: 'src/cart.js',
      arenaCompareModels: ['A', 'B'],
      contestants: [{ id: 'A' }, { id: 'B' }],
      submittedComparison: { generation: 3, slots: [], selectedWinners: [] },
      terminalOutput: 'old output',
    });
    Object.assign(thread.review, {
      origin: 'compare',
      comparisonGeneration: 3,
      check: {
        command: 'npm test',
        token: 'rw-check-7',
        state: 'passed',
        exitCode: 0,
        appliedIds: [],
      },
    });
    thread.rounds[0].mode = 'compare';
    thread.rounds[0].status = 'compared';
    return { ...data, lastEditTaskMode: 'compare' };
  };
  const decode = S.decodeUnknownOption(Project);

  it('fails to decode without the migration, which would drop every task', () => {
    expect(Option.isNone(decode(saved()))).toBe(true);
  });

  it('loads a saved compare thread as a single task', () => {
    const project = Option.getOrThrow(decode(migrateProject(saved())));
    const [thread, ...rest] = project.threads!;
    expect(thread).toMatchObject({
      taskMode: 'single',
      view: 'workspace',
      title: ready.threads[0].title,
    });
    expect(thread.review).toMatchObject({ origin: 'task' });
    expect(thread.review?.changes).toHaveLength(review.changes.length);
    // A token-proved exit code cannot be re-read. It stays as a spent record.
    expect(thread.review?.check).toMatchObject({
      runId: 'rw-check-7',
      state: 'passed',
      invalidated: true,
      elapsedMs: 0,
    });
    expect(thread.rounds[0]).toMatchObject({ mode: 'single', status: 'draft' });
    for (const key of [
      'contestants',
      'submittedComparison',
      'arenaComparePath',
      'arenaCompareModels',
      'terminalOutput',
    ])
      expect(thread).not.toHaveProperty(key);
    expect(project).not.toHaveProperty('lastEditTaskMode');
    expect(rest).toHaveLength(ready.threads.length - 1);
  });

  it('leaves a current project and unknown input alone', () => {
    const current = JSON.parse(JSON.stringify(projectData(desktop(ready))));
    expect(Option.getOrThrow(decode(migrateProject(current)))).toEqual(
      Option.getOrThrow(decode(current))
    );
    for (const raw of [null, 'text', 3, []])
      expect(migrateProject(raw)).toBe(raw);
    expect(migrateProject({ threads: 'broken' })).toEqual({
      threads: 'broken',
    });
  });
});

describe('Docked terminal rules', () => {
  const press = (
    key: string,
    mods: Partial<Record<'meta' | 'ctrl' | 'shift' | 'alt', boolean>> = {},
    type = 'keydown'
  ) => ({
    type,
    key,
    metaKey: !!mods.meta,
    ctrlKey: !!mods.ctrl,
    shiftKey: !!mods.shift,
    altKey: !!mods.alt,
  });

  it('keeps the app shortcuts and sends everything else to the shell', () => {
    for (const key of ['k', 'j', ','])
      expect(terminalKeys(press(key, { meta: true }), true)).toBe('app');
    for (const key of ['k', 'j', ','])
      expect(terminalKeys(press(key, { ctrl: true }), false)).toBe('app');
    for (const mac of [true, false])
      expect(terminalKeys(press('`', { ctrl: true }), mac)).toBe('app');
    expect(terminalKeys(press('c', { meta: true }), true)).toBe('copy');
    expect(terminalKeys(press('v', { meta: true }), true)).toBe('paste');
    expect(terminalKeys(press('C', { ctrl: true, shift: true }), false)).toBe(
      'copy'
    );
    expect(terminalKeys(press('V', { ctrl: true, shift: true }), false)).toBe(
      'paste'
    );
    // Ctrl+C interrupts the program in the shell on every platform.
    for (const mac of [true, false])
      expect(terminalKeys(press('c', { ctrl: true }), mac)).toBe('shell');
    // Readline keys stay with the shell on macOS.
    for (const key of ['k', 'j', 'a', 'e', 'r'])
      expect(terminalKeys(press(key, { ctrl: true }), true)).toBe('shell');
    expect(terminalKeys(press('k', { meta: true, shift: true }), true)).toBe(
      'shell'
    );
    expect(terminalKeys(press('k', { meta: true }, 'keyup'), true)).toBe(
      'shell'
    );
    expect(terminalKeys(press('Enter'), true)).toBe('shell');
  });

  it('gives each window its own shell for the same folder', () => {
    const main = shellIdFor('main', '/repo'),
      second = shellIdFor('main-7f3a', '/repo');
    expect(main).toBe('shell:main:/repo');
    expect(second).not.toBe(main);
    // The backend ends a destroyed window's shells by this prefix.
    expect(main.startsWith('shell:main:')).toBe(true);
    expect(second.startsWith('shell:main:')).toBe(false);
    // Outside Tauri the page still gets one stable owner of its own.
    expect(shellId('/repo')).toMatch(/^shell:page-[a-z0-9]+:\/repo$/);
    expect(shellId('/repo')).toBe(shellId('/repo'));
  });

  it('opens web links only', () => {
    for (const uri of ['http://localhost:5173', 'HTTPS://example.com/a?b=1'])
      expect(safeLink(uri)).toBe(true);
    for (const uri of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'vscode://file/x',
      'ssh://host',
      ' https://padded.example',
      '',
    ])
      expect(safeLink(uri)).toBe(false);
  });

  it('clamps the height between 140 px and 60% of the center', () => {
    expect(TERMINAL_DEFAULT).toBe(260);
    expect(TERMINAL_MIN).toBe(140);
    expect(clampTerminalHeight(260, 752)).toBe(260);
    expect(clampTerminalHeight(10, 752)).toBe(140);
    expect(clampTerminalHeight(900, 752)).toBe(451);
    expect(clampTerminalHeight(Infinity, 1000)).toBe(600);
    // A very short window still gets the minimum.
    expect(clampTerminalHeight(300, 200)).toBe(140);
    expect(clampTerminalHeight(260.4, 752)).toBe(260);
  });

  it('keeps the panel closed by default and remembers its size', () => {
    expect(draft).toMatchObject({
      terminalOpen: false,
      terminalHeight: 260,
      terminalTab: 'shell',
    });
    const opened = transition(draft, M.ToggleTerminal()).model;
    expect(opened.terminalOpen).toBe(true);
    const sized = transition(
      opened,
      M.SetTerminalHeight({ height: 320 })
    ).model;
    expect(sized.terminalHeight).toBe(320);
    expect(transition(sized, M.ToggleTerminal()).model).toMatchObject({
      terminalOpen: false,
      terminalHeight: 320,
    });
  });
});

describe('Leaving the diff', () => {
  const diff = sampleModel({ state: 'diff' });
  const key = {
    key: 'Escape',
    composing: false,
    defaultPrevented: false,
    modal: false,
  };
  const at = (...selectors: string[]) => ({
    closest: (query: string) =>
      query.split(',').some(part => selectors.includes(part.trim())),
  });

  it('goes back to the task on Escape', () => {
    expect(diff.view).toBe('review');
    expect(leaveDiff(diff, key, at('.rw-review'))).toEqual(
      M.SetView({ view: 'workspace' })
    );
    expect(leaveDiff(diff, key, null)).toEqual(
      M.SetView({ view: 'workspace' })
    );
    // Monaco renders a textarea. Escape there still leaves the diff.
    expect(leaveDiff(diff, key, at('textarea', '.monaco-editor'))).toEqual(
      M.SetView({ view: 'workspace' })
    );
  });

  it('leaves the key to a field, the find box, the terminal and overlays', () => {
    for (const selector of [
      '.find-widget',
      '.rw-term',
      'input',
      'select',
      '[contenteditable=true]',
      '[role=dialog]',
      'textarea',
    ])
      expect(leaveDiff(diff, key, at(selector)), selector).toBeUndefined();
    for (const patch of [
      { modal: 'palette' },
      { menu: 'actions' },
      { drawer: 'file' },
      { confirmation: { _tag: 'Discard' } },
      { view: 'workspace' },
    ] as const)
      expect(leaveDiff({ ...diff, ...patch }, key, null)).toBeUndefined();
    for (const event of [
      { key: 'Enter' },
      { composing: true },
      { defaultPrevented: true },
      { modal: true },
    ])
      expect(leaveDiff(diff, { ...key, ...event }, null)).toBeUndefined();
  });
});

describe('Source rules', () => {
  const repo = process.cwd();
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (name === 'node_modules') return [];
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  const styles = walk(join(repo, 'src/styles')).filter(p => p.endsWith('.css'));
  const read = (path: string) => readFileSync(path, 'utf8');

  it('keeps the sheet flat: no accent stripe, no shadow, no chat log', () => {
    expect(styles.length).toBeGreaterThan(4);
    for (const path of styles)
      expect(read(path), path).not.toMatch(/inset 3px/);
    const sheet = read(join(repo, 'src/styles/sheet.css'));
    expect(sheet).not.toMatch(/box-shadow/);
    expect(sheet).toMatch(/\.rw-card\s*\{[^}]*border: 1px solid/);
    for (const path of walk(join(repo, 'src/app')).filter(
      p => p.endsWith('.ts') && !p.endsWith('.test.ts')
    ))
      expect(read(path), path).not.toMatch(/role['"]?[:=,]\s*['"]log['"]/);
  });

  it('never hides the sample label at any width', () => {
    const hidden = styles.flatMap(path =>
      [...read(path).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(
          ([, selector, body]) =>
            /\.rw-sample\b/.test(selector!.replace(/:not\([^)]*\)/g, '')) &&
            /display:\s*none/.test(body!)
        )
        .map(([, selector]) => path + ': ' + selector!.trim())
    );
    expect(hidden).toEqual([]);
  });

  it('carries no trace of the old sample', () => {
    const old = new RegExp(['out', 'box'].join(''), 'i');
    const text = /\.(ts|js|json|css|md|html|svg|txt)$/;
    const files = [join(repo, 'src'), join(repo, 'samples')]
      .flatMap(walk)
      .filter(path => text.test(path));
    expect(files.length).toBeGreaterThan(50);
    expect(
      files.filter(path => old.test(path) || old.test(read(path)))
    ).toEqual([]);
  });

  it('loads xterm only through the lazy runtime module', () => {
    const importers = walk(join(repo, 'src'))
      .filter(p => p.endsWith('.ts') && !p.endsWith('.test.ts'))
      .filter(p =>
        /^(import|export) (?!type ).*'@xterm\/|import\('@xterm\//m.test(read(p))
      )
      .map(p => p.slice(repo.length + 1));
    expect(importers).toEqual(['src/app/terminal/xterm_runtime.ts']);
    const sessions = read(join(repo, 'src/app/terminal/sessions.ts'));
    expect(sessions).toMatch(/import\('\.\/xterm_runtime'\)/);
    expect(sessions).not.toMatch(/^import .*xterm_runtime/m);
  });
});
