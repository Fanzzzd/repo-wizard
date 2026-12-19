import type { ComposerMode, EditFormat } from '../types';

export type SpellTone = 'indigo' | 'emerald' | 'amber' | 'rose' | 'violet';

export interface SpellRecipe {
  id: string;
  title: string;
  quipTagline: string;
  seriousTagline: string;
  mode: ComposerMode;
  recommendedFormat: EditFormat;
  instructions: string;
  tone: SpellTone;
}

export const ARCANE_SPELLBOOK: SpellRecipe[] = [
  {
    id: 'exorcise-bugs',
    title: 'Bug Exorcism',
    quipTagline:
      'Banish the haunted branch and salt the earth with a regression test.',
    seriousTagline:
      'Isolate root cause, patch cleanly, and add an edge-case regression test.',
    mode: 'edit',
    recommendedFormat: 'unified',
    tone: 'rose',
    instructions: [
      'Perform a root-cause bug exorcism on the selected files:',
      '1. Diagnose the underlying invariant violation or state-transition bug rather than patching symptoms.',
      '2. Apply the minimal, surgical fix while preserving existing public contracts and error-handling conventions.',
      '3. Add a focused regression test covering the exact failure trigger and adjacent boundary cases (null/empty, concurrency/ordering, or malformed input).',
      '4. Briefly state the root cause, the fix mechanism, and what the regression test verifies.',
    ].join('\n'),
  },
  {
    id: 'scalpel-refactor',
    title: 'Refactor Scalpel',
    quipTagline:
      'Trim shallow wrappers and spaghetti without spilling a drop of public API.',
    seriousTagline:
      'Simplify internals into deeper modules while keeping public behavior unchanged.',
    mode: 'edit',
    recommendedFormat: 'diff',
    tone: 'indigo',
    instructions: [
      'Refactor the selected files for clarity and deep-module design without changing observable public behavior:',
      '1. Collapse pass-through wrappers, duplicate branching, and leaked internal state behind cohesive boundaries.',
      '2. Keep all exported signatures, return shapes, and side effects strictly backward-compatible.',
      '3. Prefer flat control flow (early returns, narrow helper functions, explicit invariants) over premature abstractions.',
      '4. Keep the diff focused and reviewable; do not reformat untouched sections.',
    ].join('\n'),
  },
  {
    id: 'test-forge',
    title: 'Test Forge',
    quipTagline:
      'Hammer out high-signal boundary tests that actually catch regressions.',
    seriousTagline:
      'Generate targeted unit tests for critical invariants and edge cases.',
    mode: 'edit',
    recommendedFormat: 'diff',
    tone: 'emerald',
    instructions: [
      'Write targeted, high-signal unit tests for the selected files:',
      '1. Match the repository test runner, assertion style, and fixture conventions.',
      '2. Focus on non-trivial invariants, error paths, boundary values, state transitions, and idempotency rather than trivial getters.',
      '3. Keep tests deterministic (no wall-clock flakiness or unmocked network/filesystem hazards) with clear failure messages.',
      '4. Avoid mocking the unit under test; assert on observable outputs and state.',
    ].join('\n'),
  },
  {
    id: 'sota-upgrade',
    title: 'SOTA Alchemy',
    quipTagline:
      'Transmute quadratic bottlenecks and lock contention into clean O(n) gold.',
    seriousTagline:
      'Optimize algorithmic complexity, allocations, and concurrency with explicit invariants.',
    mode: 'edit',
    recommendedFormat: 'unified',
    tone: 'amber',
    instructions: [
      'Upgrade the algorithmic and concurrency performance of the selected files:',
      '1. Identify the dominant time, memory, or synchronization bottleneck (e.g., quadratic scans, redundant allocations, serial I/O, or coarse locks).',
      '2. Replace it with a cleaner asymptotic or concurrent design using libraries already present in the codebase.',
      '3. Document every correctness invariant (ordering, cancellation, memory bounds, thread/async safety) inline only where non-obvious.',
      '4. State the before/after complexity and any edge-case trade-offs introduced.',
    ].join('\n'),
  },
  {
    id: 'arch-roast',
    title: 'Architecture Roast',
    quipTagline:
      'Summon a ruthless red-team audit before production does it for you.',
    seriousTagline:
      'Red-team review surfacing the top 3 failure modes with concrete fixes.',
    mode: 'qa',
    recommendedFormat: 'diff',
    tone: 'violet',
    instructions: [
      'Conduct a sharp, zero-fluff red-team architecture review of the selected files:',
      '1. Identify the top 3 highest-severity failure modes (correctness bugs, race conditions, security/footgun APIs, coupling traps, or scaling cliffs).',
      '2. For each failure mode, cite the exact file and symbol, explain the concrete trigger scenario, and propose a specific, minimal fix.',
      '3. Call out one hidden assumption or missing invariant that is most likely to break under future changes.',
      '4. Skip generic style nitpicks; prioritize impact and falsifiable engineering evidence.',
    ].join('\n'),
  },
  {
    id: 'lore-map',
    title: 'Codebase Lore',
    quipTagline:
      'Chart the hidden ley lines of control flow and state across these files.',
    seriousTagline:
      'Produce a crisp control-flow and data-flow walkthrough of selected files.',
    mode: 'qa',
    recommendedFormat: 'diff',
    tone: 'indigo',
    instructions: [
      'Create a concise control-flow and data-flow map of the selected files:',
      '1. Summarize each file responsibility in one line and identify the primary entry points.',
      '2. Trace the main execution path end-to-end (inputs -> state mutations/side effects -> outputs), citing concrete symbols.',
      '3. Highlight key invariants, external boundaries (IPC, disk, network, stores), and non-obvious coupling between files.',
      '4. End with a short "safe places to extend" checklist for future edits.',
    ].join('\n'),
  },
];

export function getSpellById(id: string): SpellRecipe | undefined {
  return ARCANE_SPELLBOOK.find(spell => spell.id === id);
}
