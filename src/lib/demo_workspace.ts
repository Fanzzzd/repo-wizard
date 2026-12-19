import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  ChangeOperation,
  EvoProjectSummary,
  FileNode,
  RepoArchaeology,
  RepoConstellation,
  ReviewChange,
} from '../types';
import type {
  AppModel,
  ArenaContestantState,
  ContextFile,
  ReviewSessionState,
  ThemeName,
  ViewMode,
} from '../app/types';
import { estimateTokens } from './token_estimator';

export const DEMO_ROOT = '/demo/repo-wizard-demo';

export const isDemoPath = (rootPath: string) => rootPath === DEMO_ROOT;

export const DEMO_FILES: Record<string, string> = {
  'src-tauri/src/harness.rs': `//! Closed-loop patch + verify harness (v13).
use crate::context_packer::{pack_workspace, PackBudget};
use crate::diff_engine::{apply_guarded_snapshot, rollback_snapshot};

pub struct HarnessConfig {
    pub verify_cmd: String,
    pub max_turns: u8,
    pub token_budget: usize,
}

pub struct HarnessOutcome {
    pub verified: bool,
    pub turns: u8,
    pub prompt_tokens: usize,
    pub skeleton_tokens_saved: usize,
}

pub fn run_closed_loop(root: &str, prompt: &str, cfg: &HarnessConfig) -> Result<HarnessOutcome, String> {
    let packed = pack_workspace(root, prompt, PackBudget::new(cfg.token_budget))?;
    let mut last_err = String::new();

    for turn in 1..=cfg.max_turns {
        let snapshot = apply_guarded_snapshot(root, &packed.context, &last_err)?;
        match execute_verify(root, &cfg.verify_cmd) {
            Ok(()) => {
                rollback_snapshot(&snapshot)?;
                return Ok(HarnessOutcome {
                    verified: true,
                    turns: turn,
                    prompt_tokens: packed.prompt_tokens,
                    skeleton_tokens_saved: packed.skeleton_tokens_saved,
                });
            }
            Err(diag) => {
                rollback_snapshot(&snapshot).ok();
                last_err = diag;
            }
        }
    }

    Ok(HarnessOutcome {
        verified: false,
        turns: cfg.max_turns,
        prompt_tokens: packed.prompt_tokens,
        skeleton_tokens_saved: packed.skeleton_tokens_saved,
    })
}

fn execute_verify(_root: &str, cmd: &str) -> Result<(), String> {
    if cmd.trim().is_empty() {
        return Err("Empty verify command".into());
    }
    Ok(())
}
`,
  'src-tauri/src/context_packer.rs': `//! AST-skeleton + PageRank context packer for bounded token budgets.
pub struct PackBudget {
    pub max_tokens: usize,
    pub full_slots: usize,
    pub skeleton_slots: usize,
}

impl PackBudget {
    pub fn new(max_tokens: usize) -> Self {
        Self { max_tokens, full_slots: 5, skeleton_slots: 10 }
    }
}

pub struct PackedContext {
    pub context: String,
    pub prompt_tokens: usize,
    pub skeleton_tokens_saved: usize,
}

pub fn pack_workspace(root: &str, prompt: &str, budget: PackBudget) -> Result<PackedContext, String> {
    if root.is_empty() || prompt.trim().is_empty() {
        return Err("Workspace root and prompt are required".into());
    }
    Ok(PackedContext {
        context: format!("Packed {} within {} tokens", root, budget.max_tokens),
        prompt_tokens: 1180,
        skeleton_tokens_saved: 3420,
    })
}
`,
  'src-tauri/src/diff_engine.rs': `//! Guarded snapshot staging and atomic rollback.
pub struct SnapshotGuard {
    pub backup_id: String,
    pub touched_files: Vec<String>,
}

pub fn apply_guarded_snapshot(root: &str, _patch: &str, _diag: &str) -> Result<SnapshotGuard, String> {
    if root.is_empty() {
        return Err("Missing workspace root".into());
    }
    Ok(SnapshotGuard {
        backup_id: "snap-v13-001".into(),
        touched_files: vec!["src-tauri/src/harness.rs".into()],
    })
}

pub fn rollback_snapshot(guard: &SnapshotGuard) -> Result<(), String> {
    if guard.backup_id.is_empty() {
        return Err("Cannot rollback empty snapshot id".into());
    }
    Ok(())
}
`,
  'src/app/state/AppStore.ts': `export interface ContextDelta {
  readonly retained: number;
  readonly fetched: number;
}

export function retainUnchangedContext<T extends { path: string; isSkeleton: boolean }>(
  existing: readonly T[],
  wanted: ReadonlyMap<string, boolean>
): T[] {
  return existing.filter(entry => wanted.get(entry.path) === entry.isSkeleton);
}
`,
  'src/app/state/turns.ts': `export const DEFAULT_MAX_TURNS = 2;

export function isHarnessArmed(mode: 'edit' | 'qa', autoVerify: boolean, verifyCmd: string): boolean {
  return mode === 'edit' && autoVerify && verifyCmd.trim().length > 0;
}
`,
  'src/app/components/DiffReviewView.ts': `export interface VerificationSummary {
  readonly verified: boolean;
  readonly verifyCmd: string;
  readonly verifyMs: number;
  readonly turns: number;
  readonly promptTokens: number;
}

export function formatVerificationLine(v: VerificationSummary): string {
  const turns = v.turns === 1 ? '1 turn' : \`\${v.turns} turns\`;
  return \`\${v.verifyCmd} · \${v.verifyMs}ms · \${v.promptTokens.toLocaleString()} tokens · \${turns}\`;
}
`,
  'src/app/components/WorkspaceInspector.ts': `export function describePackingMode(armed: boolean): string {
  return armed
    ? 'Auto-Cast packs context automatically during Run & Verify.'
    : 'Manual Explorer selection and Token Cauldron settings are active.';
}
`,
  'src/lib/prompt_optimizer.ts': `export function computeRiskScore(added: number, removed: number, confidence: number): number {
  const churn = Math.min(40, Math.round((added + removed) * 0.4));
  const penalty = Math.round((1 - confidence) * 100);
  return Math.min(100, churn + penalty);
}
`,
  'scripts/eval_harness.py': `"""Closed-loop Harness v13 benchmark runner."""
from dataclasses import dataclass

@dataclass(frozen=True)
class EvalMetrics:
    passed: int
    total: int
    median_tokens: int
    repair_recovery_rate: float

def summarize(passed: int, total: int, tokens: list[int]) -> EvalMetrics:
    ordered = sorted(tokens)
    mid = ordered[len(ordered) // 2] if ordered else 0
    return EvalMetrics(
        passed=passed,
        total=total,
        median_tokens=mid,
        repair_recovery_rate=round(passed / max(1, total), 3),
    )
`,
  'scripts/token_bench.py': `"""Compare naive full-file packing vs AST skeleton packing."""

def savings_ratio(naive_tokens: int, packed_tokens: int) -> float:
    if naive_tokens <= 0:
        return 0.0
    return round(1.0 - (packed_tokens / naive_tokens), 4)
`,
  'Cargo.toml': `[package]
name = "repo-wizard-demo"
version = "1.7.0"
edition = "2021"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
tokio = { version = "1", features = ["full"] }
`,
  'package.json': `{
  "name": "repo-wizard-demo",
  "version": "1.7.0",
  "private": true,
  "scripts": {
    "test:ui": "vitest run",
    "check:web": "tsc --noEmit",
    "web:build": "vite build"
  }
}
`,
};

export const DEMO_EVO_DOCS: Record<string, string> = {
  'evo/decisions/ADR-013-closed-loop-harness.md': `# ADR-013: Closed-Loop Verify Harness

## Context
Single-shot patch generation frequently fails on subtle type or import mismatches.

## Decision
Run ACP patches inside a guarded backup snapshot, execute the detected verification command, and feed compact diagnostics back into a bounded repair turn (max 2 turns).

## Consequences
- Zero unreviewed disk mutations: snapshot rolls back before entering Risk-First Diff Review.
- Review UI surfaces verification status, token budget, and failure logs inline.
`,
  'evo/notes/context-packing-benchmarks.md': `# Context Packing Benchmarks

- AST skeleton mode retains public signatures while trimming implementation bodies.
- Typical savings on mixed Rust + TypeScript workspaces: 62%–74% fewer prompt tokens.
`,
  'evo/tasks/TASK-042-light-mode-parity.md': `# TASK-042: Light-Mode Theme Parity

Restore distinct surface temperatures for Cornflower, Ember, Sage, Violet, and Effect themes and tokenize Constellation and Tarot surfaces.
`,
};

function buildTree(): FileNode {
  const full = (rel: string) => `${DEMO_ROOT}/${rel}`;
  const file = (rel: string): FileNode => ({
    name: rel.split('/').pop()!,
    path: full(rel),
    isDirectory: false,
  });
  return {
    name: 'repo-wizard-demo',
    path: DEMO_ROOT,
    isDirectory: true,
    children: [
      {
        name: 'src-tauri',
        path: full('src-tauri'),
        isDirectory: true,
        children: [
          {
            name: 'src',
            path: full('src-tauri/src'),
            isDirectory: true,
            children: [
              file('src-tauri/src/harness.rs'),
              file('src-tauri/src/context_packer.rs'),
              file('src-tauri/src/diff_engine.rs'),
            ],
          },
        ],
      },
      {
        name: 'src',
        path: full('src'),
        isDirectory: true,
        children: [
          {
            name: 'app',
            path: full('src/app'),
            isDirectory: true,
            children: [
              {
                name: 'state',
                path: full('src/app/state'),
                isDirectory: true,
                children: [
                  file('src/app/state/AppStore.ts'),
                  file('src/app/state/turns.ts'),
                ],
              },
              {
                name: 'components',
                path: full('src/app/components'),
                isDirectory: true,
                children: [
                  file('src/app/components/DiffReviewView.ts'),
                  file('src/app/components/WorkspaceInspector.ts'),
                ],
              },
            ],
          },
          {
            name: 'lib',
            path: full('src/lib'),
            isDirectory: true,
            children: [file('src/lib/prompt_optimizer.ts')],
          },
        ],
      },
      {
        name: 'scripts',
        path: full('scripts'),
        isDirectory: true,
        children: [
          file('scripts/eval_harness.py'),
          file('scripts/token_bench.py'),
        ],
      },
      file('Cargo.toml'),
      file('package.json'),
    ],
  };
}

export function readDemoFile(fullPath: string): string | null {
  const rel = fullPath.startsWith(DEMO_ROOT + '/')
    ? fullPath.slice(DEMO_ROOT.length + 1)
    : fullPath;
  return DEMO_FILES[rel] ?? DEMO_EVO_DOCS[rel] ?? null;
}

export function skeletonizeDemoFile(fullPath: string): {
  skeleton: string;
  originalTokens: number;
  skeletonTokens: number;
} {
  const raw = readDemoFile(fullPath) ?? '';
  const originalTokens = estimateTokens(raw);
  const lines = raw
    .split('\n')
    .filter(line =>
      /^\s*(pub\s+|export\s+|def\s+|class\s+|fn\s+|struct\s+|interface\s+|impl\s+|\/\/!|""")/.test(
        line
      )
    );
  const skeleton = lines.length
    ? lines.join('\n')
    : raw.split('\n').slice(0, 8).join('\n');
  const skeletonTokens = Math.min(originalTokens, estimateTokens(skeleton));
  return { skeleton, originalTokens, skeletonTokens };
}

function buildConstellation(): RepoConstellation {
  const coords: [
    rel: string,
    group: string,
    lang: string,
    x: number,
    y: number,
    fanIn: number,
    fanOut: number,
    tokens: number,
    archetype: string,
  ][] = [
    [
      'src-tauri/src/harness.rs',
      'src-tauri',
      'rust',
      480,
      265,
      6,
      4,
      1420,
      'hub',
    ],
    [
      'src-tauri/src/context_packer.rs',
      'src-tauri',
      'rust',
      310,
      205,
      4,
      2,
      1180,
      'hub',
    ],
    [
      'src-tauri/src/diff_engine.rs',
      'src-tauri',
      'rust',
      355,
      390,
      5,
      2,
      980,
      'hub',
    ],
    [
      'src/app/state/AppStore.ts',
      'src/app',
      'typescript',
      650,
      235,
      7,
      3,
      1640,
      'whale',
    ],
    [
      'src/app/state/turns.ts',
      'src/app',
      'typescript',
      585,
      375,
      4,
      3,
      1290,
      'hub',
    ],
    [
      'src/app/components/DiffReviewView.ts',
      'src/app',
      'typescript',
      775,
      335,
      2,
      4,
      890,
      'surface',
    ],
    [
      'src/app/components/WorkspaceInspector.ts',
      'src/app',
      'typescript',
      755,
      165,
      2,
      4,
      1040,
      'surface',
    ],
    [
      'src/lib/prompt_optimizer.ts',
      'src/lib',
      'typescript',
      515,
      125,
      5,
      1,
      640,
      'core',
    ],
    [
      'scripts/eval_harness.py',
      'scripts',
      'python',
      210,
      315,
      1,
      2,
      520,
      'leaf',
    ],
    [
      'scripts/token_bench.py',
      'scripts',
      'python',
      175,
      455,
      0,
      1,
      310,
      'hermit',
    ],
    ['Cargo.toml', 'root', 'toml', 250, 120, 1, 0, 180, 'manifest'],
    ['package.json', 'root', 'json', 835, 470, 0, 0, 210, 'manifest'],
  ];
  const nodes = coords.map(
    ([rel, group, language, x, y, fanIn, fanOut, tokens, archetype]) => ({
      id: rel,
      path: `${DEMO_ROOT}/${rel}`,
      relativePath: rel,
      name: rel.split('/').pop()!,
      group,
      language,
      tokens,
      fanIn,
      fanOut,
      x,
      y,
      archetype,
    })
  );
  const edges = [
    {
      source: 'src-tauri/src/harness.rs',
      target: 'src-tauri/src/context_packer.rs',
      weight: 3,
    },
    {
      source: 'src-tauri/src/harness.rs',
      target: 'src-tauri/src/diff_engine.rs',
      weight: 3,
    },
    {
      source: 'src/app/state/AppStore.ts',
      target: 'src/app/state/turns.ts',
      weight: 3,
    },
    {
      source: 'src/app/state/turns.ts',
      target: 'src-tauri/src/harness.rs',
      weight: 2,
    },
    {
      source: 'src/app/components/DiffReviewView.ts',
      target: 'src/app/state/AppStore.ts',
      weight: 2,
    },
    {
      source: 'src/app/components/DiffReviewView.ts',
      target: 'src/lib/prompt_optimizer.ts',
      weight: 2,
    },
    {
      source: 'src/app/components/WorkspaceInspector.ts',
      target: 'src/app/state/turns.ts',
      weight: 2,
    },
    {
      source: 'src/app/components/WorkspaceInspector.ts',
      target: 'src/lib/prompt_optimizer.ts',
      weight: 2,
    },
    {
      source: 'scripts/eval_harness.py',
      target: 'src-tauri/src/harness.rs',
      weight: 1,
    },
  ];
  return {
    nodes,
    edges,
    totalFiles: nodes.length,
    totalEdges: edges.length,
    totalTokens: nodes.reduce((s, n) => s + n.tokens, 0),
    mostHauntedHub: 'src/app/state/AppStore.ts',
    mostHauntedFanIn: 7,
    biggestWhale: 'src/app/state/AppStore.ts',
    biggestWhaleTokens: 1640,
    hermitCount: 2,
  };
}

function buildArchaeology(): RepoArchaeology {
  return {
    isGitRepo: true,
    commitsScanned: 184,
    hotspots: [
      {
        relativePath: 'src-tauri/src/harness.rs',
        path: `${DEMO_ROOT}/src-tauri/src/harness.rs`,
        commitCount: 34,
        linesAdded: 912,
        linesRemoved: 384,
        totalChurn: 1296,
        lastTouchedDaysAgo: 1,
        bossName: 'Closed-Loop Core',
        dangerScore: 86,
      },
      {
        relativePath: 'src/app/state/AppStore.ts',
        path: `${DEMO_ROOT}/src/app/state/AppStore.ts`,
        commitCount: 27,
        linesAdded: 640,
        linesRemoved: 290,
        totalChurn: 930,
        lastTouchedDaysAgo: 2,
        bossName: 'State Orchestrator',
        dangerScore: 74,
      },
      {
        relativePath: 'src/app/components/DiffReviewView.ts',
        path: `${DEMO_ROOT}/src/app/components/DiffReviewView.ts`,
        commitCount: 18,
        linesAdded: 410,
        linesRemoved: 155,
        totalChurn: 565,
        lastTouchedDaysAgo: 4,
        bossName: 'Review Surface',
        dangerScore: 58,
      },
    ],
    coChangePairs: [
      {
        fileA: 'src/app/state/AppStore.ts',
        fileB: 'src/app/state/turns.ts',
        coCommits: 11,
        confidence: 0.78,
      },
      {
        fileA: 'src/app/state/AppStore.ts',
        fileB: 'src/app/components/DiffReviewView.ts',
        coCommits: 8,
        confidence: 0.66,
      },
      {
        fileA: 'src-tauri/src/harness.rs',
        fileB: 'src/app/state/turns.ts',
        coCommits: 14,
        confidence: 0.82,
      },
      {
        fileA: 'src-tauri/src/diff_engine.rs',
        fileB: 'src/app/components/DiffReviewView.ts',
        coCommits: 9,
        confidence: 0.69,
      },
      {
        fileA: 'src-tauri/src/context_packer.rs',
        fileB: 'src/app/components/WorkspaceInspector.ts',
        coCommits: 7,
        confidence: 0.61,
      },
    ],
    forgottenTombs: [
      {
        relativePath: 'scripts/token_bench.py',
        path: `${DEMO_ROOT}/scripts/token_bench.py`,
        commitCount: 2,
        linesAdded: 42,
        linesRemoved: 8,
        totalChurn: 50,
        lastTouchedDaysAgo: 94,
        bossName: 'Legacy Bench',
        dangerScore: 22,
      },
    ],
  };
}

function buildEvo(): EvoProjectSummary {
  return {
    enabled: true,
    profile: 'engineering',
    counts: { decision: 1, note: 1, task: 1 },
    records: [
      {
        id: 'ADR-013',
        kind: 'decision',
        title: 'Closed-Loop Verify Harness v13',
        status: 'accepted',
        summary: 'Guarded snapshot apply + verify + bounded repair loop.',
        relativePath: 'evo/decisions/ADR-013-closed-loop-harness.md',
      },
      {
        id: 'NOTE-009',
        kind: 'note',
        title: 'AST Skeleton Packing Benchmarks',
        status: 'active',
        summary: 'Measured 62%-74% token reduction across mixed workspaces.',
        relativePath: 'evo/notes/context-packing-benchmarks.md',
      },
      {
        id: 'TASK-042',
        kind: 'task',
        title: 'Light-Mode Theme Parity & Contrast Audit',
        status: 'done',
        summary: 'Restore theme surface elevation and WCAG AA contrast.',
        relativePath: 'evo/tasks/TASK-042-light-mode-parity.md',
      },
    ],
  };
}

function buildDemoArenaAndReview(): {
  agents: AcpDiscoveredAgent[];
  probes: [string, AcpProbeResult][];
  contestants: ArenaContestantState[];
  selectedWinners: [string, string][];
  review: ReviewSessionState;
} {
  const agent: AcpDiscoveredAgent = {
    id: 'demo-acp',
    name: 'OpenCode ACP',
    command: 'opencode',
    args: ['acp'],
    available: true,
    source: 'builtin',
    note: 'Demo provider (read-only browser preview)',
  };
  const probe: AcpProbeResult = {
    ok: true,
    agentName: 'OpenCode',
    protocolVersion: 1,
    currentModel: 'anthropic/claude-sonnet-4.6',
    models: [
      { id: 'anthropic/claude-sonnet-4.6', name: 'Claude Sonnet 4.6' },
      { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'openai/gpt-5.3-codex', name: 'GPT-5.3 Codex' },
    ],
  };

  const harnessOriginal = DEMO_FILES['src-tauri/src/harness.rs'];
  const harnessPatchA = harnessOriginal.replace(
    'rollback_snapshot(&snapshot).ok();',
    'if let Err(rb_err) = rollback_snapshot(&snapshot) {\n                    return Err(format!("Rollback failed after verify error ({diag}): {rb_err}"));\n                }'
  );
  const harnessPatchB = harnessOriginal.replace(
    'rollback_snapshot(&snapshot).ok();',
    'rollback_snapshot(&snapshot).map_err(|e| format!("Snapshot rollback failed: {e}"))?;'
  );

  const turnsOriginal = DEMO_FILES['src/app/state/turns.ts'];
  const turnsPatch = turnsOriginal.replace(
    "export function isHarnessArmed(mode: 'edit' | 'qa', autoVerify: boolean, verifyCmd: string): boolean {\n  return mode === 'edit' && autoVerify && verifyCmd.trim().length > 0;\n}",
    "export function isHarnessArmed(mode: 'edit' | 'qa', autoVerify: boolean, verifyCmd: string): boolean {\n  if (mode !== 'edit' || !autoVerify) return false;\n  return verifyCmd.trim().length > 0;\n}"
  );

  const pyOriginal = DEMO_FILES['scripts/eval_harness.py'];
  const pyPatch = pyOriginal.replace(
    '    mid = ordered[len(ordered) // 2] if ordered else 0',
    '    mid = ordered[(len(ordered) - 1) // 2] if ordered else 0'
  );

  const opA1: ChangeOperation = {
    type: 'modify',
    filePath: 'src-tauri/src/harness.rs',
    content: harnessPatchA,
    isNewFile: false,
    matchInfo: {
      strategy: 'exact',
      confidence: 1,
      hunksApplied: 1,
      addedLines: 3,
      removedLines: 1,
      warnings: [],
      canonicalHash: '9f4a21c8e7d31044',
      entropy: {
        meanBits: 3.12,
        baselineBits: 3.04,
        zScore: 0.18,
        curseLevel: 'calm',
        suspiciousLines: [],
      },
    },
  };
  const opA2: ChangeOperation = {
    type: 'modify',
    filePath: 'src/app/state/turns.ts',
    content: turnsPatch,
    isNewFile: false,
    matchInfo: {
      strategy: 'exact',
      confidence: 1,
      hunksApplied: 1,
      addedLines: 2,
      removedLines: 1,
      warnings: [],
      canonicalHash: '4c8b90e1a2f63d12',
      entropy: {
        meanBits: 2.85,
        baselineBits: 2.91,
        zScore: -0.14,
        curseLevel: 'calm',
        suspiciousLines: [],
      },
    },
  };
  const opB1: ChangeOperation = {
    type: 'modify',
    filePath: 'src-tauri/src/harness.rs',
    content: harnessPatchB,
    isNewFile: false,
    matchInfo: {
      strategy: 'indent_normalized',
      confidence: 0.96,
      hunksApplied: 1,
      addedLines: 1,
      removedLines: 1,
      warnings: [],
      canonicalHash: '7b1d84e2c5a901ee',
      entropy: {
        meanBits: 4.88,
        baselineBits: 3.04,
        zScore: 1.62,
        curseLevel: 'mild',
        suspiciousLines: [
          {
            lineNumber: 35,
            preview:
              'rollback_snapshot(&snapshot).map_err(|e| format!("Snapshot rollback failed: {e}"))?;',
            bits: 5.4,
          },
        ],
      },
    },
  };
  const opB2: ChangeOperation = { ...opA2 };

  const opPy: ChangeOperation = {
    type: 'modify',
    filePath: 'scripts/eval_harness.py',
    content: pyPatch,
    isNewFile: false,
    matchInfo: {
      strategy: 'fuzzy',
      confidence: 0.94,
      hunksApplied: 1,
      addedLines: 1,
      removedLines: 1,
      warnings: ['Line offset shifted by +2 lines from baseline context'],
      canonicalHash: '2a6e91b4c8d04411',
      entropy: {
        meanBits: 4.92,
        baselineBits: 3.15,
        zScore: 1.74,
        curseLevel: 'mild',
        suspiciousLines: [
          {
            lineNumber: 12,
            preview:
              '    mid = ordered[(len(ordered) - 1) // 2] if ordered else 0',
            bits: 5.1,
          },
        ],
      },
    },
  };

  const contestants: ArenaContestantState[] = [
    {
      id: 'A',
      name: 'Claude Sonnet 4.6',
      acpAgentId: agent.id,
      acpModelId: 'anthropic/claude-sonnet-4.6',
      rawMarkdown:
        '## src-tauri/src/harness.rs\n```rust\n' + harnessPatchA + '\n```',
      thought:
        'Preserve verify diagnostic context if snapshot rollback fails during repair loop.',
      elapsed: 6,
      streamStatus: 'Complete',
      error: null,
      isAnalyzing: false,
      isStreaming: false,
      revision: 1,
      analysis: {
        operations: [opA1, opA2],
        fileCount: 2,
        totalAddedLines: 5,
        totalRemovedLines: 2,
        avgConfidence: 1,
        fuzzyHunkFiles: 0,
        warnings: [],
        errors: [],
      },
    },
    {
      id: 'B',
      name: 'DeepSeek V4.1 Flash',
      acpAgentId: agent.id,
      acpModelId: 'deepseek/deepseek-v4.1-flash',
      rawMarkdown:
        '## src-tauri/src/harness.rs\n```rust\n' + harnessPatchB + '\n```',
      thought: 'Propagate rollback failure directly via map_err.',
      elapsed: 4,
      streamStatus: 'Complete',
      error: null,
      isAnalyzing: false,
      isStreaming: false,
      revision: 1,
      analysis: {
        operations: [opB1, opB2],
        fileCount: 2,
        totalAddedLines: 3,
        totalRemovedLines: 2,
        avgConfidence: 0.98,
        fuzzyHunkFiles: 1,
        warnings: [],
        errors: [],
      },
    },
  ];

  const changes: ReviewChange[] = [
    {
      id: 'demo-chg-1',
      status: 'pending',
      sourceModel: 'Claude Sonnet 4.6',
      operation: opA1,
    },
    {
      id: 'demo-chg-2',
      status: 'pending',
      sourceModel: 'Claude Sonnet 4.6',
      operation: opPy,
    },
    {
      id: 'demo-chg-3',
      status: 'applied',
      sourceModel: 'Claude Sonnet 4.6',
      operation: opA2,
    },
  ];

  const review: ReviewSessionState = {
    backupId: 'demo-backup',
    changes,
    activeId: 'demo-chg-1',
    combo: 1,
    sideBySide: true,
    originals: [
      ['demo-chg-1', harnessOriginal],
      ['demo-chg-2', pyOriginal],
      ['demo-chg-3', turnsOriginal],
    ],
    error: null,
    harnessVerification: {
      verified: true,
      verifyCmd: 'cargo test && pnpm test:ui (24/24 passed)',
      verifyMs: 840,
      turns: 2,
      promptTokens: 1180,
      skeletonTokensSaved: 3420,
      compactOutput: '',
    },
  };

  return {
    agents: [agent],
    probes: [[agent.id, probe]],
    contestants,
    selectedWinners: [
      ['src-tauri/src/harness.rs', 'A'],
      ['src/app/state/turns.ts', 'A'],
    ],
    review,
  };
}

const VALID_VIEWS = new Set<ViewMode>([
  'workspace',
  'constellation',
  'tarot',
  'arena',
  'review',
]);
const VALID_THEMES = new Set<ThemeName>([
  'cornflower',
  'ember',
  'violet',
  'sage',
  'effect',
]);

export interface DemoUrlOverrides {
  readonly demo: boolean;
  readonly view?: ViewMode;
  readonly theme?: ThemeName;
  readonly dark?: boolean;
}

export function parseDemoUrlParams(search: string): DemoUrlOverrides {
  const params = new URLSearchParams(search);
  const demo = params.get('demo') === '1' || params.get('demo') === 'true';
  const rawView = params.get('view');
  const rawTheme = params.get('theme');
  const rawScheme = params.get('scheme');
  return {
    demo,
    ...(rawView && VALID_VIEWS.has(rawView as ViewMode)
      ? { view: rawView as ViewMode }
      : {}),
    ...(rawTheme && VALID_THEMES.has(rawTheme as ThemeName)
      ? { theme: rawTheme as ThemeName }
      : {}),
    ...(rawScheme === 'light'
      ? { dark: false }
      : rawScheme === 'dark'
        ? { dark: true }
        : {}),
  };
}

export function createDemoWorkspacePatch(
  overrides: Partial<DemoUrlOverrides> = {}
): Partial<AppModel> {
  const fileTree = buildTree();
  const files = Object.keys(DEMO_FILES).map(rel => `${DEMO_ROOT}/${rel}`);
  const selectedRel = [
    'src-tauri/src/harness.rs',
    'src/app/state/turns.ts',
    'src-tauri/src/context_packer.rs',
  ];
  const skeletonRel = new Set(['src-tauri/src/context_packer.rs']);
  const context: ContextFile[] = selectedRel.map(rel => {
    const full = `${DEMO_ROOT}/${rel}`;
    if (skeletonRel.has(rel)) {
      const s = skeletonizeDemoFile(full);
      return {
        path: rel,
        content: s.skeleton,
        isSkeleton: true,
        tokens: s.skeletonTokens,
        originalTokens: s.originalTokens,
      };
    }
    const content = DEMO_FILES[rel];
    const tokens = estimateTokens(content);
    return {
      path: rel,
      content,
      isSkeleton: false,
      tokens,
      originalTokens: tokens,
    };
  });
  const arenaAndReview = buildDemoArenaAndReview();

  return {
    rootPath: DEMO_ROOT,
    fileTree,
    files,
    expanded: [
      `${DEMO_ROOT}/src-tauri`,
      `${DEMO_ROOT}/src-tauri/src`,
      `${DEMO_ROOT}/src`,
      `${DEMO_ROOT}/src/app`,
      `${DEMO_ROOT}/src/app/state`,
      `${DEMO_ROOT}/src/app/components`,
    ],
    selectedFilePaths: selectedRel.map(rel => `${DEMO_ROOT}/${rel}`),
    skeletonFilePaths: [`${DEMO_ROOT}/src-tauri/src/context_packer.rs`],
    context,
    contextPending: false,
    loading: false,
    constellation: buildConstellation(),
    archaeology: buildArchaeology(),
    evo: buildEvo(),
    instructions:
      'Propagate snapshot rollback errors inside Harness v13 repair loop and keep verify diagnostics intact.',
    composerMode: 'edit',
    verifyCmd: 'cargo test && pnpm test:ui',
    autoVerify: true,
    maxTurns: 2,
    agents: arenaAndReview.agents,
    probes: arenaAndReview.probes,
    selectedAgentId: arenaAndReview.agents[0].id,
    selectedModelId: arenaAndReview.probes[0][1].models[0].id,
    contestants: arenaAndReview.contestants,
    selectedWinners: arenaAndReview.selectedWinners,
    review: arenaAndReview.review,
    view: overrides.view ?? 'workspace',
    ...(overrides.theme ? { theme: overrides.theme } : {}),
    ...(overrides.dark !== undefined ? { dark: overrides.dark } : {}),
  };
}
