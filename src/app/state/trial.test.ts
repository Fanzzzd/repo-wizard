import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { verdictFixture } from '#lib/demo_workspace';
import type { TrialReceipt, VerdictId } from '../../types';
import {
  appliedLocally,
  canAccept,
  outcomeNote,
  cardActions,
  changedLine,
  checkLine,
  checkSentence,
  checkVerdict,
  classLabels,
  diffAction,
  fileAcceptBlock,
  fileKind,
  fileStat,
  inert,
  inertLine,
  inertSgr,
  isApplied,
  toneOf,
  totalStat,
  verdictIds,
  verdictSentence,
} from './trial';

const receipt = (id: VerdictId, facts: Partial<TrialReceipt> = {}) => ({
  ...verdictFixture(id).receipt,
  ...facts,
});
const ESC = '\x1b';

describe('Verdict sentences', () => {
  it('words all twelve verdicts exactly as the engine does', () => {
    const facts = {
      reason: 'The agent exited with code 3.',
      protected: ['package.json', 'test/cart.test.js'],
      stale: ['src/cart.js', 'README.md'],
      class: 'type_check' as const,
    };
    expect(verdictIds.map(id => [id, verdictSentence(id, facts)])).toEqual([
      ['passed', 'The check passed in a fresh copy.'],
      [
        'passed_protected',
        'The check passed with protected edits to package.json, test/cart.test.js.',
      ],
      ['no_tests_ran', 'The check finished without running any tests.'],
      [
        'non_test_check',
        'The type check finished without confirming any tests ran.',
      ],
      ['not_checked', 'No check ran.'],
      ['check_failed', 'The check failed.'],
      [
        'check_not_run',
        'The check could not run. The agent exited with code 3.',
      ],
      [
        'stale',
        'The folder changed. Review src/cart.js, README.md and run again.',
      ],
      ['no_change', 'The agent made no changes.'],
      ['run_stopped', 'Run stopped. The agent exited with code 3.'],
      ['refused', 'Cannot import this change. The agent exited with code 3.'],
      ['applied', 'Applied 0 files. Undo is available.'],
    ]);
    expect(verdictSentence('applied', { count: 1 })).toBe(
      'Applied 1 file. Undo is available.'
    );
    expect(verdictSentence('applied', { count: 3 })).toBe(
      'Applied 3 files. Undo is available.'
    );
    expect(verdictSentence('applied', { count: 1, partial: true })).toBe(
      'Applied 1 files without checking this subset. Undo is available.'
    );
    expect(Object.values(classLabels)).toEqual([
      'tests',
      'type check',
      'build',
      'lint',
      'syntax check',
      'exit code only',
      'none',
    ]);
  });

  it('keeps the same words as the Rust source', () => {
    const rust = readFileSync('src-tauri/src/services/trial_check.rs', 'utf8');
    for (const text of [
      'The check passed in a fresh copy.',
      'The check passed with protected edits to ',
      'The check finished without running any tests.',
      ' finished without confirming any tests ran.',
      'No check ran.',
      'The check failed.',
      'The check could not run. ',
      'The folder changed. Review ',
      ' and run again.',
      'The agent made no changes.',
      'Run stopped. ',
      'Cannot import this change. ',
      ' files without checking this subset. Undo is available.',
      'Applied 1 file. Undo is available.',
      ' files. Undo is available.',
    ])
      expect(rust, text).toContain(text);
  });
});

describe('Result buttons', () => {
  const labels = (r: TrialReceipt, sample = false) =>
    cardActions(r, sample).map(
      a => (a.primary ? '*' : '') + a.label + (a.disabled ? ' (off)' : '')
    );

  it('gives every verdict exactly one primary button', () => {
    for (const id of verdictIds) {
      const actions = cardActions(receipt(id));
      expect(
        actions.filter(a => a.primary),
        id
      ).toHaveLength(1);
      // A primary button is never the one that is off.
      expect(actions.find(a => a.primary)?.disabled, id).toBeNull();
      expect(new Set(actions.map(a => a.id)).size, id).toBe(actions.length);
    }
  });

  it('offers Accept as the primary button only for a green result', () => {
    expect(labels(receipt('passed'))).toEqual([
      '*Accept',
      'View diff',
      'Refine',
      'Discard',
    ]);
    for (const id of [
      'passed_protected',
      'no_tests_ran',
      'non_test_check',
      'not_checked',
      'check_failed',
      'check_not_run',
    ] as const)
      expect(labels(receipt(id)), id).toEqual([
        '*View diff',
        'Accept anyway',
        'Refine',
        'Discard',
      ]);
    expect(labels(receipt('applied'))).toEqual(['*Done', 'Undo', 'View diff']);
    expect(labels(receipt('no_change'))).toEqual(['*Edit goal', 'Run again']);
    expect(labels(receipt('run_stopped'))).toEqual([
      '*Run again',
      'Edit goal',
      'Discard',
    ]);
  });

  it('turns Accept off with a reason when the folder moved or the change was refused', () => {
    const stale = cardActions(receipt('stale'));
    expect(labels(receipt('stale'))).toEqual([
      '*Run again',
      'Accept (off)',
      'View diff',
      'Discard',
    ]);
    expect(stale.find(a => a.id === 'accept')?.disabled).toBe(
      'The folder changed after this result. Run again to check the current files.'
    );
    const refused = receipt('refused');
    expect(labels(refused)).toEqual(['*Edit goal', 'Accept (off)', 'Discard']);
    expect(cardActions(refused).find(a => a.id === 'accept')?.disabled).toBe(
      refused.refused_reason
    );
    for (const r of [receipt('stale'), refused, receipt('no_change')]) {
      expect(canAccept(r)).toBe(false);
      expect(diffAction(r)).toMatchObject({ id: 'view', primary: true });
      expect(fileAcceptBlock(r)).toBeTruthy();
    }
  });

  it('refuses Undo once the folder moved past an applied change', () => {
    const moved = receipt('stale', { prior_verdict: 'applied' });
    expect(isApplied(moved)).toBe(true);
    expect(labels(moved)).toEqual(['*Done', 'Undo (off)', 'View diff']);
    expect(cardActions(moved).find(a => a.id === 'undo')?.disabled).toMatch(
      /Undo is refused/
    );
    expect(fileAcceptBlock(moved)).toBe(
      'This change is already in your folder.'
    );
  });

  it('keeps Refine off in the sample, with the reason', () => {
    const refine = cardActions(receipt('passed'), true).find(
      a => a.id === 'refine'
    );
    expect(refine?.disabled).toBe('The sample has no agent.');
    expect(
      cardActions(receipt('passed')).find(a => a.id === 'refine')?.disabled
    ).toBeNull();
  });

  it('fills Accept in the diff only for a green result', () => {
    expect(diffAction(receipt('passed'))).toMatchObject({
      id: 'accept',
      label: 'Accept',
      primary: true,
    });
    for (const id of verdictIds.filter(id => id !== 'passed'))
      expect(diffAction(receipt(id)), id).toMatchObject({
        id: 'view',
        label: 'Back to result',
      });
    expect(fileAcceptBlock(receipt('passed'))).toBeNull();
    expect(fileAcceptBlock(receipt('check_failed'))).toBeNull();
    expect(
      fileAcceptBlock(
        receipt('passed', {
          operations: receipt('passed').operations.slice(0, 1),
        })
      )
    ).toBe('This is the only changed file. Use Accept.');
  });
});

describe('Green', () => {
  it('follows the receipt flag and nothing else', () => {
    for (const id of verdictIds) {
      const r = receipt(id);
      expect(toneOf(r) === 'good', id).toBe(r.green);
      // A verdict word alone never earns it.
      expect(toneOf({ ...r, green: false })).not.toBe('good');
    }
    expect(toneOf(receipt('check_failed'))).toBe('bad');
    expect(toneOf(receipt('run_stopped'))).toBe('bad');
    expect(toneOf(receipt('refused'))).toBe('bad');
    expect(toneOf(receipt('passed_protected'))).toBe('warn');
    expect(toneOf(receipt('stale'))).toBe('warn');
  });

  it('is lost when only part of a passed change is applied', () => {
    const passed = receipt('passed');
    const whole = appliedLocally(passed, null);
    expect(whole).toMatchObject({
      verdict_id: 'applied',
      prior_verdict: 'passed',
      partial: false,
      green: true,
      verdict_sentence: 'Applied 2 files. Undo is available.',
    });
    expect(checkVerdict(whole)).toBe('passed');
    const part = appliedLocally(passed, ['src/cart.js']);
    expect(part).toMatchObject({
      verdict_id: 'applied',
      partial: true,
      green: false,
      evidence_class: 'none',
      exit_code: null,
      tests_run: null,
      check_output: '',
      verdict_sentence:
        'Applied 1 files without checking this subset. Undo is available.',
    });
    expect(part.operations.map(op => op.path)).toEqual(['src/cart.js']);
    // The subset was never checked by itself.
    expect(checkVerdict(part)).toBe('not_checked');
    expect(checkSentence(part)).toBe('No check ran.');
    // A change applied without a pass stays without one.
    const forced = appliedLocally(receipt('check_failed'), null);
    expect(forced.green).toBe(false);
    expect(checkSentence(forced)).toBe('The check failed.');
  });
});

describe('Untrusted text', () => {
  const rows: [string, string, string][] = [
    ['CSI cursor movement', `a${ESC}[2Ab${ESC}[10;4Hc`, 'abc'],
    ['CSI erase', `keep${ESC}[2J${ESC}[K`, 'keep'],
    ['OSC 0 title', `${ESC}]0;owned\x07text`, 'text'],
    ['OSC 2 title with ST', `${ESC}]2;owned${ESC}\\text`, 'text'],
    [
      'OSC 8 hyperlink',
      `${ESC}]8;;https://evil.example${ESC}\\click${ESC}]8;;${ESC}\\`,
      'click',
    ],
    ['OSC 52 clipboard', `${ESC}]52;c;cm0gLXJmIH4=\x07done`, 'done'],
    ['DCS string', `${ESC}Pq#0;2;0;0;0${ESC}\\x`, 'x'],
    ['APC string', `${ESC}_payload${ESC}\\x`, 'x'],
    ['PM string', `${ESC}^payload${ESC}\\x`, 'x'],
    ['SOS string', `${ESC}Xpayload${ESC}\\x`, 'x'],
    ['C1 controls', 'a\u0080b\u009bc\u009fd', 'abcd'],
    ['BEL, backspace, carriage return', 'ok\x07\b\rFAIL', 'okFAIL'],
    ['alternate screen', `${ESC}[?1049hin${ESC}[?1049l`, 'in'],
    ['bidi override', 'src/\u202Egnp.exe', 'src/gnp.exe'],
    ['bidi isolates', '\u2066a\u2067b\u2068c\u2069', 'abc'],
    ['SGR colour', `${ESC}[31mred${ESC}[0m`, 'red'],
  ];

  it.each(rows)('drops %s and keeps the words', (_name, hostile, shown) => {
    expect(inert(hostile)).toBe(shown);
    expect(inertLine(hostile)).toBe(shown);
    expect(inert(inert(hostile))).toBe(shown);
  });

  it('keeps numeric colour for check output and nothing else', () => {
    expect(inertSgr(`${ESC}[1;31mFAIL${ESC}[0m`)).toBe(
      `${ESC}[1;31mFAIL${ESC}[0m`
    );
    for (const [, hostile, shown] of rows.slice(0, -1))
      expect(inertSgr(hostile)).toBe(shown);
    // A colour sequence cannot smuggle another command.
    expect(inertSgr(`${ESC}[31;?25lx`)).toBe('x');
  });

  it('leaves markup as plain characters and folds a name to one line', () => {
    const markup =
      '<script>alert(1)</script><img src=x onerror=alert(1)>[a](javascript:alert(1))![i](http://x/y.png)';
    expect(inert(markup)).toBe(markup);
    expect(inertLine('a\nb\tc')).toBe('a b c');
    expect(inert('a\nb\tc')).toBe('a\nb\tc');
  });
});

describe('Card facts', () => {
  it('counts added and removed lines per file', () => {
    const file = (before: string | null, after: string | null) => ({
      path: 'f',
      before,
      after,
    });
    expect(fileStat(file('a\nb\nc\n', 'a\nB\nc\nd\n'))).toEqual({
      added: 2,
      removed: 1,
    });
    expect(fileStat(file(null, 'x\ny\n'))).toEqual({ added: 2, removed: 0 });
    expect(fileStat(file('x\ny\n', null))).toEqual({ added: 0, removed: 2 });
    expect(fileStat(file('same\n', 'same\n'))).toEqual({
      added: 0,
      removed: 0,
    });
    expect(fileKind(file(null, 'x'))).toBe('create');
    expect(fileKind(file('x', null))).toBe('delete');
    expect(fileKind(file('x', 'y'))).toBe('modify');
    const { files } = verdictFixture('passed');
    expect(totalStat(files)).toEqual({ added: 6, removed: 1 });
  });

  it('prints the change and the check the way the terminal UI does', () => {
    const { receipt: r, files } = verdictFixture('passed');
    expect(changedLine(r, files)).toBe('Changed 2 files +6 -1');
    expect(changedLine(r, [])).toBe('Changed 2 files');
    expect(checkLine(r)).toBe('npm test · 5 tests · exit 0');
    expect(checkLine(receipt('non_test_check'))).toBe(
      'npx tsc --noEmit · type check · exit 0'
    );
    expect(checkLine(receipt('check_not_run'))).toBe(
      'npm test · none · no exit code'
    );
    expect(checkLine(receipt('not_checked'))).toBeNull();
    expect(checkLine({ ...r, check_command: `npm${ESC}[2J test\n` })).toBe(
      'npm test  · 5 tests · exit 0'
    );
  });
});

it('explains changed paths and disabled Accept for stale results and names refusals', () => {
  for (const sample of [false, true]) {
    const note = outcomeNote(receipt('stale'), sample);
    expect(note).not.toContain('unchanged');
    expect(note).toContain('folder changed');
    expect(note).toContain('Accept is disabled');
    expect(
      outcomeNote(receipt('refused', { refused_reason: 'Unsafe link' }), sample)
    ).toContain('Unsafe link');
  }
});
