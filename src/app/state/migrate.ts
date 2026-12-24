/**
 * Saved projects written before the single task sheet can hold compare-era
 * values the schema no longer accepts. One rejected thread would otherwise
 * fail the whole decode and drop every saved task, so those values are
 * rewritten first. Unknown extra keys are left for the decoder to ignore.
 */
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const dropped = [
  'contestants',
  'submittedComparison',
  'arenaComparePath',
  'arenaCompareModels',
  'lastEditTaskMode',
  'terminalCommand',
  'terminalInput',
  'terminalOutput',
] as const;

const taskMode = (mode: unknown) => (mode === 'compare' ? 'single' : mode);

/**
 * A saved result is kept only when it points at an engine receipt. Results
 * from before the trial engine described edits the app made in the folder
 * itself. Nothing can vouch for those now, so they are dropped.
 */
function migrateReview(review: unknown) {
  if (!isObject(review) || !isObject(review.receipt)) return null;
  const { run_id, verdict_id, operations } = review.receipt;
  if (
    typeof run_id !== 'string' ||
    typeof verdict_id !== 'string' ||
    !Array.isArray(operations) ||
    review.sample === true
  )
    return null;
  return {
    receipt: review.receipt,
    // File text is reloaded from the engine when the folder opens.
    files: [],
    activeId: typeof review.activeId === 'string' ? review.activeId : '',
    sideBySide: review.sideBySide === true,
    error: null,
    answer: typeof review.answer === 'string' ? review.answer : '',
  };
}

function migrateThread(thread: unknown) {
  if (!isObject(thread)) return thread;
  const next: Json = { ...thread };
  for (const key of dropped) delete next[key];
  next.taskMode = taskMode(next.taskMode);
  if (next.view !== 'review') next.view = 'workspace';
  next.review = migrateReview(next.review);
  // A compare review has no run facts, so it reopens on the diff.
  if (next.view === 'review' && !next.review) next.view = 'workspace';
  if (Array.isArray(next.rounds))
    next.rounds = next.rounds.map(round =>
      isObject(round)
        ? {
            ...round,
            mode: taskMode(round.mode),
            status: round.status === 'compared' ? 'draft' : round.status,
          }
        : round
    );
  return next;
}

export function migrateProject(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  const next: Json = { ...raw };
  delete next.lastEditTaskMode;
  if (Array.isArray(next.threads))
    next.threads = next.threads.map(migrateThread);
  return next;
}
