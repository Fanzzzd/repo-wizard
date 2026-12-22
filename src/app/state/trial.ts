import type {
  CheckClass,
  TrialFile,
  TrialReceipt,
  VerdictId,
} from '../../types';

export const verdictIds = [
  'passed',
  'passed_protected',
  'no_tests_ran',
  'non_test_check',
  'not_checked',
  'check_failed',
  'check_not_run',
  'stale',
  'no_change',
  'run_stopped',
  'refused',
  'applied',
] as const satisfies readonly VerdictId[];

export const classLabels: Record<CheckClass, string> = {
  tests: 'tests',
  type_check: 'type check',
  build: 'build',
  lint: 'lint',
  syntax: 'syntax check',
  exit_code_only: 'exit code only',
  none: 'none',
};

const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;
const CONTROL = /\p{Cc}/u;

/**
 * Second layer under the engine's `sanitize_plain`: drops escape sequences,
 * control characters and bidi controls. The result is for text nodes only.
 */
export const inert = (text: string, color = false): string => {
  const chars = Array.from(text);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === '\x1b') {
      const kind = chars[++i];
      if (kind === '[') {
        let params = '';
        while (++i < chars.length && !(chars[i]! >= '@' && chars[i]! <= '~'))
          params += chars[i];
        // Colour is the one sequence a check terminal may keep.
        if (color && chars[i] === 'm' && /^[0-9;:]*$/.test(params))
          out += '\x1b[' + params + 'm';
      } else if (kind !== undefined && ']P_^X'.includes(kind)) {
        while (++i < chars.length) {
          if (chars[i] === '\x07' || chars[i] === '\u009c') break;
          if (chars[i] === '\x1b' && chars[i + 1] === '\\') {
            i++;
            break;
          }
        }
      }
    } else if (c === '\n' || c === '\t' || !(CONTROL.test(c) || BIDI.test(c))) {
      out += c;
    }
  }
  return out;
};

/** Check output for a terminal: numeric SGR colour stays, nothing else. */
export const inertSgr = (text: string) => inert(text, true);

/** One line, safe as a file name or reason. */
export const inertLine = (text: string) => inert(text).replace(/[\n\t]/g, ' ');

interface SentenceFacts {
  reason?: string;
  protected?: readonly string[];
  stale?: readonly string[];
  count?: number;
  class?: CheckClass;
  partial?: boolean;
}

/**
 * The canonical sentences of `trial_check::verdict_sentence`. Live receipts
 * carry the engine's own sentence. This copy words recorded samples and the
 * check line of an applied result.
 */
export const verdictSentence = (id: VerdictId, c: SentenceFacts = {}) => {
  const names = (items: readonly string[] = []) =>
    items.map(inertLine).join(', ');
  const reason = inertLine(c.reason ?? '');
  const count = c.count ?? 0;
  switch (id) {
    case 'passed':
      return 'The check passed in a fresh copy.';
    case 'passed_protected':
      return `The check passed with protected edits to ${names(c.protected)}.`;
    case 'no_tests_ran':
      return 'The check finished without running any tests.';
    case 'non_test_check':
      return `The ${classLabels[c.class ?? 'none']} finished without confirming any tests ran.`;
    case 'not_checked':
      return 'No check ran.';
    case 'check_failed':
      return 'The check failed.';
    case 'check_not_run':
      return `The check could not run. ${reason}`;
    case 'stale':
      return `The folder changed. Review ${names(c.stale)} and run again.`;
    case 'no_change':
      return 'The agent made no changes.';
    case 'run_stopped':
      return `Run stopped. ${reason}`;
    case 'refused':
      return `Cannot import this change. ${reason}`;
    case 'applied':
      return c.partial
        ? `Applied ${count} files without checking this subset. Undo is available.`
        : count === 1
          ? 'Applied 1 file. Undo is available.'
          : `Applied ${count} files. Undo is available.`;
  }
};

/** A result already written to the folder, including one the folder moved past. */
export const isApplied = (r: TrialReceipt) =>
  r.verdict_id === 'applied' ||
  (r.verdict_id === 'stale' && r.prior_verdict !== null);

const acceptable: ReadonlySet<VerdictId> = new Set([
  'passed',
  'passed_protected',
  'no_tests_ran',
  'non_test_check',
  'not_checked',
  'check_failed',
  'check_not_run',
]);

/** `TrialReceipt::can_accept` in the engine. */
export const canAccept = (r: TrialReceipt) =>
  r.operations.length > 0 && acceptable.has(r.verdict_id);

/** The verdict of the check itself, as `TrialReceipt::check_verdict`. */
export const checkVerdict = (r: TrialReceipt): VerdictId =>
  r.verdict_id !== 'applied'
    ? r.verdict_id
    : r.partial
      ? 'not_checked'
      : (r.prior_verdict ?? 'not_checked');

/** The sentence for the check behind an applied result. */
export const checkSentence = (r: TrialReceipt) =>
  verdictSentence(checkVerdict(r), {
    reason: r.reason ?? '',
    protected: r.protected_edits,
    stale: r.stale_paths,
    count: r.operations.length,
    class: r.evidence_class,
    partial: r.partial,
  });

/**
 * What Accept does to a receipt, for the recorded sample only. A subset is
 * recorded as partial and loses its check facts, as in the engine.
 */
export const appliedLocally = (
  r: TrialReceipt,
  subset: readonly string[] | null
): TrialReceipt => {
  const operations = subset
    ? r.operations.filter(op => subset.includes(op.path))
    : r.operations;
  const partial = operations.length !== r.operations.length;
  return {
    ...r,
    operations,
    partial,
    prior_verdict: r.verdict_id,
    verdict_id: 'applied',
    applied: true,
    apply_status: 'applied',
    verdict_sentence: verdictSentence('applied', {
      count: operations.length,
      partial,
    }),
    green: !partial && r.verdict_id === 'passed',
    ...(partial
      ? {
          evidence_class: 'none' as const,
          exit_code: null,
          tests_run: null,
          check_ran: false,
          check_output: '',
          protected_edits: r.protected_edits.filter(p => subset!.includes(p)),
        }
      : {}),
  };
};

export type Tone = 'good' | 'warn' | 'bad';

/** Green needs the engine's own `green` flag. Nothing else earns it. */
export const toneOf = (r: TrialReceipt): Tone =>
  r.green && checkVerdict(r) === 'passed' && !r.partial
    ? 'good'
    : r.verdict_id === 'check_failed' ||
        r.verdict_id === 'run_stopped' ||
        r.verdict_id === 'refused'
      ? 'bad'
      : 'warn';

export const verdictTitles: Record<VerdictId, string> = {
  passed: 'Check passed',
  passed_protected: 'Passed with protected edits',
  no_tests_ran: 'No tests ran',
  non_test_check: 'Not a test run',
  not_checked: 'Not checked',
  check_failed: 'Check failed',
  check_not_run: 'Check did not run',
  stale: 'Folder changed',
  no_change: 'No changes',
  run_stopped: 'Run stopped',
  refused: 'Change refused',
  applied: 'Applied',
};

const lines = (text: string | null) =>
  text === null || text === '' ? [] : text.replace(/\n$/, '').split('\n');

// Myers' greedy pass. Returns the edit distance in lines, without a trace.
const editDistance = (a: readonly string[], b: readonly string[]) => {
  const n = a.length,
    m = b.length,
    max = n + m;
  if (max === 0) return 0;
  const v = new Int32Array(2 * max + 2);
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!);
      let x = down ? v[max + k + 1]! : v[max + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[max + k] = x;
      if (x >= n && y >= m) return d;
    }
  }
  return max;
};

export interface DiffStat {
  readonly added: number;
  readonly removed: number;
}

const stats = new WeakMap<TrialFile, DiffStat>();
/** Added and removed line counts of one file. */
export const fileStat = (file: TrialFile): DiffStat => {
  if (
    'added' in file &&
    'removed' in file &&
    typeof file.added === 'number' &&
    typeof file.removed === 'number'
  )
    return { added: file.added, removed: file.removed };
  const known = stats.get(file);
  if (known) return known;
  const a = lines(file.before),
    b = lines(file.after);
  // Very large files count whole, which stays an upper bound.
  const d =
    a.length + b.length > 40_000 ? a.length + b.length : editDistance(a, b);
  const stat = {
    added: (d + b.length - a.length) / 2,
    removed: (d - b.length + a.length) / 2,
  };
  stats.set(file, stat);
  return stat;
};

export const totalStat = (files: readonly TrialFile[]): DiffStat =>
  files.reduce<DiffStat>(
    (sum, file) => {
      const s = fileStat(file);
      return { added: sum.added + s.added, removed: sum.removed + s.removed };
    },
    { added: 0, removed: 0 }
  );

export const fileKind = (file: TrialFile) =>
  file.before === null ? 'create' : file.after === null ? 'delete' : 'modify';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `Changed 2 files +6 -1`, the first row of the result card. */
export const changedLine = (
  r: TrialReceipt,
  files: readonly TrialFile[],
  n = r.operations.length
) => {
  if (files.length === 0) return `Changed ${plural(n, 'file')}`;
  const s = totalStat(files);
  return `Changed ${plural(n, 'file')} +${s.added} -${s.removed}`;
};

/** `npm test · 5 tests · exit 0`, or null when no check was pinned. */
export const checkLine = (r: TrialReceipt): string | null => {
  if (r.check_command === null) return null;
  const evidence =
    r.tests_run !== null
      ? plural(r.tests_run, 'test')
      : classLabels[r.evidence_class];
  const exit = r.exit_code === null ? 'no exit code' : `exit ${r.exit_code}`;
  return `${inertLine(r.check_command)} · ${evidence} · ${exit}`;
};

/** Engine errors are sentences. Strip the transport wrapper, keep the words. */
export const engineError = (error: unknown) =>
  inertLine(error instanceof Error ? error.message : String(error));

export const trialId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `rw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function outcomeNote(r: TrialReceipt, sample: boolean) {
  if (r.verdict_id === 'stale') {
    return isApplied(r)
      ? 'The folder changed after Accept. Undo is disabled.'
      : 'The folder changed. Accept is disabled until you run again.';
  }
  if (r.verdict_id === 'refused') {
    const reason = r.refused_reason || r.reason || r.verdict_sentence;
    return 'Accept is disabled. ' + inertLine(reason);
  }
  if (sample)
    return 'Sample: the buttons act in memory. Your disk is untouched.';
  if (isApplied(r))
    return 'These files are in your folder. Undo write restores their previous bytes and modes.';
  return r.operations.length
    ? 'Your folder is unchanged. Accept writes the change.'
    : 'Your folder is unchanged.';
}
