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
import * as check from '../terminal/check';
import { galleryStates } from '#lib/demo_workspace';
import type { VerdictId } from '../../types';
import { M, Project, type AppModel } from '../types';
import { projectData, transition } from './AppStore';
import { trialIdle } from './acp';
import { migrateProject } from './migrate';
import {
  pipeline,
  planLine,
  sheetFacts,
  sheetState,
  sheetTitle,
  sheetTone,
  type SheetState,
  type Tone,
} from './sheet';
import { verdictIds } from './trial';

const ready = sampleModel({ state: 'passed' }),
  review = ready.review!;
const draft = sampleModel();
/** A result the engine holds, as opposed to the in-memory sample. */
const real = (r: AppModel['review']): AppModel['review'] => {
  if (!r) return null;
  const { sample: _sample, ...rest } = r;
  return rest;
};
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
    review: real(s.review),
  })),
  review: real(m.review),
});
const shown = (id: VerdictId) => sampleModel({ state: id });
const names = (m: AppModel) =>
  pipeline(m).map(s => s.name + ':' + s.state + (s.fact ? ':' + s.fact : ''));

describe('Task sheet state', () => {
  it('shows one state for every gallery URL', () => {
    const states = galleryStates.map(
      state => [state, sheetState(sampleModel({ state }))] as const
    );
    expect(states).toEqual([
      ['draft', 'Draft'],
      ['running', 'Running'],
      ...verdictIds.map(id => [id, 'Result'] as const),
      ['diff', 'Result'],
      ['steps3', 'Result'],
      ['followup_running', 'Running'],
      ['viewing_earlier', 'Result'],
      ['set_aside', 'Result'],
      ['applied_continue', 'Result'],
      ['draft_pending', 'Result'],
      ['partial', 'Result'],
      ['steering', 'Running'],
    ]);
  });

  it('orders the states: a run hides a result, trust precedes a result and a result hides an error', () => {
    const run = sampleModel({ state: 'running' }).runs;
    const cases: [SheetState, Partial<AppModel>][] = [
      ['Draft', {}],
      ['Running', { runs: run }],
      ['Running', { preparing: 'single' }],
      ['Running', { runs: run, review, reviewError: 'old' }],
      ['Trust', { review, trustPrompt: '/repo', reviewError: 'old' }],
      ['Trust', { trustPrompt: '/repo', reviewError: 'old' }],
      // A notice for another folder is not this task's.
      ['Draft', { trustPrompt: '/elsewhere' }],
      ['Failed', { reviewError: 'The agent exited with code 3.' }],
    ];
    for (const [state, patch] of cases)
      expect(sheetState({ ...desktop(draft), ...patch }), state).toBe(state);
    // Loading the recording is not a run: no agent is at work.
    expect(sheetState({ ...draft, reviewBusy: true })).toBe('Draft');
  });

  it('holds a folder another task is working in', () => {
    const base = desktop(draft);
    const [, other] = base.threads;
    const held: AppModel = {
      ...base,
      threads: base.threads.map(s =>
        s.id === other.id
          ? {
              ...s,
              worktreePath: '/repo',
              runs: sampleModel({ state: 'running' }).runs,
            }
          : s
      ),
    };
    expect(sheetState(held)).toBe('Held');
    // A finished result in a sibling does not hold the folder.
    const idle: AppModel = {
      ...base,
      threads: base.threads.map(s =>
        s.id === other.id ? { ...s, worktreePath: '/repo', review } : s
      ),
    };
    expect(sheetState(idle)).toBe('Draft');
  });

  it('prints the sentence of the receipt, unchanged, as the title', () => {
    for (const id of verdictIds) {
      const m = shown(id);
      expect(sheetTitle(m), id).toBe(m.review!.receipt.verdict_sentence);
    }
    expect(sheetTitle(shown('passed'))).toBe(
      'The check passed in a fresh copy.'
    );
    expect(sheetTitle(shown('passed_protected'))).toBe(
      'The check passed with protected edits to package.json.'
    );
    expect(sheetTitle(shown('stale'))).toBe(
      'The folder changed. Review src/cart.js and run again.'
    );
    expect(sheetTitle(shown('non_test_check'))).toBe(
      'The type check finished without confirming any tests ran.'
    );
    expect(sheetTitle(shown('applied'))).toBe(
      'Applied 2 files. Undo is available.'
    );
    // The engine's sentence is text. Control characters in it never reach the page.
    const hostile = {
      ...ready,
      review: {
        ...review,
        receipt: {
          ...review.receipt,
          verdict_sentence: 'Run stopped. \x1b]0;owned\x07\u202Etxt\nnext',
        },
      },
    };
    expect(sheetTitle(hostile)).toBe('Run stopped. txt next');
    expect(sheetTitle(draft)).toBe('');
    expect(
      sheetTitle({
        ...desktop(draft),
        reviewError: '\n The agent crashed.\nstack',
      })
    ).toBe('The agent crashed.');
  });

  it('keeps emerald for a passed check and for the change applied from it', () => {
    const tones = Object.fromEntries(
      verdictIds.map(id => [id, sheetTone(shown(id))])
    ) as Record<VerdictId, Tone>;
    expect(tones).toEqual({
      passed: 'success',
      passed_protected: 'warning',
      no_tests_ran: 'warning',
      non_test_check: 'warning',
      not_checked: 'warning',
      check_failed: 'danger',
      check_not_run: 'warning',
      stale: 'warning',
      no_change: 'warning',
      run_stopped: 'danger',
      refused: 'danger',
      applied: 'success',
    });
    // Applied is green only through the pass behind it.
    const forced = transition(
      transition(shown('check_failed'), M.AcceptTrial()).model,
      M.Confirm()
    ).model;
    expect(forced.review?.receipt.verdict_id).toBe('applied');
    expect(sheetTone(forced)).toBe('warning');
    const part = transition(
      transition(shown('passed'), M.AcceptFile({ path: 'src/cart.js' })).model,
      M.Confirm()
    ).model;
    expect(part.review?.receipt).toMatchObject({
      verdict_id: 'applied',
      partial: true,
      green: false,
    });
    expect(sheetTone(part)).toBe('warning');
    // The flag decides. A verdict word without it is not green.
    expect(
      sheetTone({
        ...ready,
        review: { ...review, receipt: { ...review.receipt, green: false } },
      })
    ).toBe('warning');
    expect(sheetTone(draft)).toBe('neutral');
    expect(sheetTone(sampleModel({ state: 'running' }))).toBe('neutral');
    expect(sheetTone({ ...desktop(draft), reviewError: 'boom' })).toBe(
      'danger'
    );
  });

  it('walks Copy, Agent, Check, Result from the engine step lines', () => {
    const base = sampleModel({ state: 'running' });
    const at = (steps: string[], checking = false) =>
      names({
        ...base,
        harness: { ...base.harness!, steps, checking },
      });
    expect(at([])).toEqual([
      'Copy:active:a private copy of the folder',
      'Agent:pending',
      'Check:pending:npm test',
      'Result:pending',
    ]);
    expect(at(['Preparing a private copy.', 'Agent attempt 2.'])).toEqual([
      'Copy:done',
      'Agent:active:try 2 of 2',
      'Check:pending:npm test',
      'Result:pending',
    ]);
    expect(at(['Agent attempt 1.', 'Setup in a fresh copy.'])).toEqual([
      'Copy:done',
      'Agent:done',
      'Check:active:setup in a fresh copy',
      'Result:pending',
    ]);
    expect(at(['Agent attempt 1.', 'Check in a fresh copy.'])).toEqual([
      'Copy:done',
      'Agent:done',
      'Check:active:npm test',
      'Result:pending',
    ]);
    // Check output arriving also means the check is the step in progress.
    expect(at(['Agent attempt 1.'], true)[2]).toBe('Check:active:npm test');
    expect(names({ ...base, harness: trialIdle() })[2]).toBe('Check:pending');
  });

  it('leaves the last step to the user until Accept', () => {
    expect(names(draft)).toEqual([
      'Copy:pending',
      'Agent:pending',
      'Check:pending',
      'Result:pending',
    ]);
    expect(names(shown('passed'))).toEqual([
      'Copy:done',
      'Agent:done:2 files',
      'Check:done:passed',
      'Result:pending:your decision',
    ]);
    expect(names(shown('applied'))).toEqual([
      'Copy:done',
      'Agent:done:2 files',
      'Check:done:passed',
      'Result:done:in your folder',
    ]);
    const check = (id: VerdictId) => names(shown(id))[2];
    expect(check('passed_protected')).toBe(
      'Check:skipped:passed, protected edits'
    );
    expect(check('no_tests_ran')).toBe('Check:skipped:no tests ran');
    expect(check('non_test_check')).toBe('Check:skipped:type check');
    expect(check('not_checked')).toBe('Check:skipped:not run');
    expect(check('check_failed')).toBe('Check:failed:failed');
    expect(check('check_not_run')).toBe('Check:failed:could not run');
    expect(names(shown('stale')).slice(2)).toEqual([
      'Check:skipped:out of date',
      'Result:pending:Folder changed',
    ]);
    expect(names(shown('no_change'))).toEqual([
      'Copy:done',
      'Agent:done:no changes',
      'Check:pending',
      'Result:done:No changes',
    ]);
    for (const id of ['run_stopped', 'refused'] as const)
      expect(names(shown(id)), id).toEqual([
        'Copy:done',
        'Agent:failed',
        'Check:pending',
        'Result:failed:' +
          (id === 'refused' ? 'Change refused' : 'Run stopped'),
      ]);
    expect(names({ ...desktop(draft), reviewError: 'boom' })[3]).toBe(
      'Result:failed'
    );
  });

  it('prints only facts the receipt carries', () => {
    expect(sheetFacts(ready)).toMatchObject({
      sample: true,
      changed: 2,
      addedLines: 6,
      removedLines: 1,
      command: 'npm test',
      tries: 1,
      maxTries: 2,
      error: '',
    });
    expect(sheetFacts(draft)).toMatchObject({
      changed: 0,
      addedLines: 0,
      removedLines: 0,
      command: '',
      tries: 0,
    });
    // While a run is in flight the pinned command is the one on screen.
    expect(sheetFacts(sampleModel({ state: 'running' })).command).toBe(
      'npm test'
    );
    expect(sheetFacts(shown('not_checked')).command).toBe('');
    expect(sheetFacts(desktop(ready)).sample).toBe(false);
  });

  it('says before the run what will run and where', () => {
    const base: AppModel = {
      ...desktop(draft),
      detected: { command: 'cargo test', class: 'tests' },
    };
    expect(planLine(base)).toBe(
      'Your agent works in a private copy of this folder. Then cargo test runs in a second fresh copy.'
    );
    // A typed command wins over the detected one.
    expect(planLine({ ...base, verifyCmd: ' make test ' })).toMatch(
      /Then make test runs in a second fresh copy\.$/
    );
    expect(planLine({ ...base, autoVerify: false })).toMatch(
      /The check is off, so the result will say no check ran\.$/
    );
    expect(
      planLine({ ...base, detected: { command: null, class: 'none' } })
    ).toMatch(/No check was found, so the result will say no check ran\.$/);
    expect(planLine({ ...base, taskMode: 'ask', composerMode: 'qa' })).toBe(
      'Your agent answers in a private copy of this folder. Your folder is not changed.'
    );
    expect(planLine(draft)).toMatch(
      /^The sample agent works in a private copy/
    );
    // The command is printed as text.
    expect(planLine({ ...base, verifyCmd: 'npm\x1b[2J test\u202E' })).toMatch(
      /Then npm test runs/
    );
  });
});

describe('Check transcript', () => {
  const read = () => {
    const seen: string[] = [];
    const stop = check.subscribe(bytes =>
      seen.push(bytes === null ? '<clear>' : new TextDecoder().decode(bytes))
    );
    stop();
    return seen.join('');
  };

  it('belongs to one run and drops output of any other', () => {
    check.begin('run-1', 'npm test');
    check.write('run-1', 'ok 1\n');
    check.write('run-2', 'from another task\n');
    check.end('run-2', 0);
    expect(check.owner()).toBe('run-1');
    expect(read()).toBe('\x1b[2m$ npm test\x1b[0m\r\nok 1\r\n');
    check.end('run-1', 1);
    expect(read()).toMatch(/exit 1\x1b\[0m\r\n$/);
    // The next run starts from an empty screen.
    check.begin('run-2', 'cargo test');
    expect(check.owner()).toBe('run-2');
    expect(read()).toBe('\x1b[2m$ cargo test\x1b[0m\r\n');
    check.end('run-2', null);
    expect(read()).toMatch(/no exit code/);
  });

  it('keeps colour and drops every other control sequence', () => {
    check.begin('run-3', 'npm\x1b]0;owned\x07 test');
    check.write(
      'run-3',
      '\x1b[31mFAIL\x1b[0m\x1b[2J\x1b]52;c;eA==\x07\x1b[?1049h\u009b1A\x07\b done\n'
    );
    const text = read();
    expect(text).toContain('$ npm test');
    expect(text).toContain('\x1b[31mFAIL\x1b[0m');
    expect(text).toMatch(/1A done\r\n$/);
    for (const hostile of [
      '\x1b[2J',
      '\x1b]',
      '\x1b[?',
      '\x07',
      '\b',
      '\u009b',
    ])
      expect(text, JSON.stringify(hostile)).not.toContain(hostile);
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
    // A result from before the trial engine: edits the app itself staged.
    thread.review = {
      origin: 'compare',
      comparisonGeneration: 3,
      backupId: 'b-1',
      changes: [{ id: 'c1', status: 'applied' }],
      activeId: 'c1',
      check: { command: 'npm test', state: 'passed', exitCode: 0 },
    };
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
    // Nothing can vouch for an old staged change, so it is not shown as a result.
    expect(thread.review).toBeNull();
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
    const loaded = Option.getOrThrow(decode(migrateProject(current)));
    expect(loaded).toEqual(Option.getOrThrow(decode(current)));
    expect(loaded.threads![0].review).toBeNull();
    expect(current.threads[0].id).toBe(ready.activeThreadId);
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

  it('leaves the terminal on Shift+Escape and keeps Tab and plain Escape for the shell', () => {
    for (const mac of [true, false]) {
      expect(terminalKeys(press('Escape', { shift: true }), mac)).toBe('leave');
      expect(terminalKeys(press('Escape'), mac)).toBe('shell');
      expect(terminalKeys(press('Tab'), mac)).toBe('shell');
      expect(terminalKeys(press('Tab', { shift: true }), mac)).toBe('shell');
      // Only the plain chord leaves: programs may bind the others.
      for (const extra of ['ctrl', 'meta', 'alt'] as const)
        expect(
          terminalKeys(press('Escape', { shift: true, [extra]: true }), mac)
        ).toBe('shell');
      expect(terminalKeys(press('Escape', { shift: true }, 'keyup'), mac)).toBe(
        'shell'
      );
    }
    const panel = readFileSync('src/app/terminal/TerminalPanel.ts', 'utf8');
    // The way out is named next to the terminal and for a screen reader.
    expect(panel).toMatch(/h\.kbd\('Shift'\), '\+', h\.kbd\('Esc'\)/);
    expect(panel).toContain('Press Shift and Escape to leave it.');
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
