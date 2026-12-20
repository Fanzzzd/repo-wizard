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

function migrateReview(review: unknown) {
  if (!isObject(review)) return review;
  const { comparisonGeneration: _generation, ...rest } = review;
  const next: Json = { ...rest, origin: 'task' };
  if (isObject(rest.check)) {
    // The old check proved its exit code with a printed token. That result
    // cannot be re-read, so it is kept only as an invalidated record.
    const { token, ...check } = rest.check;
    next.check = {
      elapsedMs: 0,
      ...check,
      runId:
        typeof check.runId === 'string' ? check.runId : String(token ?? ''),
      ...(typeof check.runId === 'string' ? {} : { invalidated: true }),
    };
  }
  return next;
}

function migrateThread(thread: unknown) {
  if (!isObject(thread)) return thread;
  const next: Json = { ...thread };
  for (const key of dropped) delete next[key];
  next.taskMode = taskMode(next.taskMode);
  if (next.view === 'arena') next.view = 'workspace';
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
