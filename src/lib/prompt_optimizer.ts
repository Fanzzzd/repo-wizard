import { estimateTokens } from './token_estimator';
import { getLockfileRoast } from './wizard_lore';

export interface PromptContextFile {
  path: string;
  content: string;
  isSkeleton?: boolean;
  tokens?: number;
}

export interface ContextDiagnostic {
  id: string;
  severity: 'info' | 'warn' | 'roast';
  message: string;
  actionLabel?: string;
  actionType?: 'remove-lockfiles' | 'optimize-order' | 'skeletonize-heavy';
  targetPaths?: string[];
}

export interface PromptQualityReport {
  score: number;
  diagnostics: ContextDiagnostic[];
  isOptimalOrder: boolean;
  lockfilePaths: string[];
  heavyFilePaths: string[];
}

const LOCKFILE_RE =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$|\.min\.(js|css)$|\.map$/i;

export function isLockfileOrBundle(path: string): boolean {
  return LOCKFILE_RE.test(path);
}

/**
 * Lost-in-the-Middle (Liu et al. 2023) U-shaped context ordering:
 * Places highest-priority full files at the START and END of the prompt (primacy & recency peaks),
 * and sandwiches supporting/skeletonized files in the middle.
 */
export function orderFilesLostInTheMiddle<T extends PromptContextFile>(
  files: T[]
): T[] {
  if (files.length <= 2) return [...files];

  const ranked = [...files].sort((a, b) => {
    const aSkel = a.isSkeleton ? 1 : 0;
    const bSkel = b.isSkeleton ? 1 : 0;
    if (aSkel !== bSkel) return aSkel - bSkel; // Full focus files first
    const aTok = a.tokens ?? estimateTokens(a.content);
    const bTok = b.tokens ?? estimateTokens(b.content);
    // Moderately sized focus files beat giant files for edge slots
    return aTok - bTok;
  });

  const left: T[] = [];
  const right: T[] = [];

  ranked.forEach((item, idx) => {
    if (idx % 2 === 0) {
      left.push(item);
    } else {
      right.unshift(item);
    }
  });

  return [...left, ...right];
}

export function analyzePromptContext(params: {
  files: PromptContextFile[];
  instructions: string;
  totalTokens: number;
  budgetLimit: number;
  uShapedOrdering: boolean;
  arcaneQuips: boolean;
}): PromptQualityReport {
  const {
    files,
    instructions,
    totalTokens,
    budgetLimit,
    uShapedOrdering,
    arcaneQuips,
  } = params;

  let score = 100;
  const diagnostics: ContextDiagnostic[] = [];

  const lockfilePaths = files
    .filter(f => isLockfileOrBundle(f.path))
    .map(f => f.path);

  if (lockfilePaths.length > 0) {
    score -= Math.min(35, lockfilePaths.length * 20);
    diagnostics.push({
      id: 'lockfiles',
      severity: 'roast',
      message: getLockfileRoast(
        lockfilePaths[0].split('/').pop() || lockfilePaths[0],
        arcaneQuips
      ),
      actionLabel: `Purge ${lockfilePaths.length} bloat file(s)`,
      actionType: 'remove-lockfiles',
      targetPaths: lockfilePaths,
    });
  }

  const heavyFilePaths = files
    .filter(
      f =>
        !f.isSkeleton &&
        !isLockfileOrBundle(f.path) &&
        (f.tokens ?? estimateTokens(f.content)) > 4500
    )
    .map(f => f.path);

  if (heavyFilePaths.length > 0 && totalTokens > budgetLimit * 0.65) {
    score -= 12;
    diagnostics.push({
      id: 'heavy-files',
      severity: 'warn',
      message: arcaneQuips
        ? `${heavyFilePaths.length} heavyweight scroll(s) (>4.5k tok) could be Skeletonized to save mana.`
        : `${heavyFilePaths.length} large file(s) (>4.5k tokens) can be skeletonized to reduce token load.`,
      actionLabel: 'Skeletonize heavy files',
      actionType: 'skeletonize-heavy',
      targetPaths: heavyFilePaths,
    });
  }

  if (files.length >= 4 && !uShapedOrdering) {
    score -= 10;
    diagnostics.push({
      id: 'lost-in-middle',
      severity: 'info',
      message: arcaneQuips
        ? '4+ files without U-shaped attention ordering — enable Lost-in-the-Middle protection.'
        : 'Enable U-shaped ordering (Liu et al. 2023) to place focus files at prompt edges.',
      actionLabel: 'Enable U-Order',
      actionType: 'optimize-order',
    });
  }

  const trimmedInstr = instructions.trim();
  if (trimmedInstr.length === 0) {
    score -= 20;
  } else if (trimmedInstr.length < 24) {
    score -= 12;
    diagnostics.push({
      id: 'short-instructions',
      severity: 'warn',
      message: arcaneQuips
        ? 'Incantation too brief — vague prompts summon vague bugs. Add acceptance criteria.'
        : 'Instructions are very short; specify target behavior and constraints.',
    });
  }

  if (totalTokens > budgetLimit) {
    score -= 20;
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    diagnostics,
    isOptimalOrder: uShapedOrdering || files.length < 4,
    lockfilePaths,
    heavyFilePaths,
  };
}

export interface EditFormatAdvice {
  recommended: 'whole' | 'diff' | 'unified';
  reason: string;
  maxLoc: number;
}

/**
 * Adaptive Edit-Format Advisor (AdaEdit L-005 + Aider Unified Diff S-001):
 * Recommends unified/diff when target full files exceed 120 LOC (>30% output token/latency savings,
 * 3x fewer lazy elisions) and whole-file when editing small files (<60 LOC).
 */
export function recommendEditFormat(
  files: PromptContextFile[]
): EditFormatAdvice | null {
  const editableFiles = files.filter(f => !f.isSkeleton);
  if (editableFiles.length === 0) return null;

  const lineCounts = editableFiles.map(f => f.content.split('\n').length);
  const maxLoc = Math.max(...lineCounts);

  if (maxLoc >= 120) {
    return {
      recommended: 'unified',
      reason: `Largest target file is ${maxLoc} LOC — Unified Diff cuts output cost >30% and prevents lazy elisions (AdaEdit / Aider SOTA).`,
      maxLoc,
    };
  }
  if (maxLoc <= 60 && editableFiles.length <= 3) {
    return {
      recommended: 'whole',
      reason: `Short target files (<= ${maxLoc} LOC) — Whole File avoids diff-framing overhead.`,
      maxLoc,
    };
  }
  return {
    recommended: 'diff',
    reason: `Medium files (${maxLoc} LOC) — Search/Replace Diff gives clean surgical hunks.`,
    maxLoc,
  };
}

/**
 * Anti-Fatigue Risk-First Review Priority Score (Fregnan et al. ESEC/FSE 2022 L-007 + Ray et al. ICSE 2016 L-008):
 * Higher score = review FIRST while reviewer attention is at peak.
 */
export function computeChangeRiskScore(change: {
  operation: {
    type: string;
    matchInfo?: {
      strategy: string;
      confidence: number;
      addedLines: number;
      removedLines: number;
      entropy?: { zScore: number; curseLevel: string };
    };
  };
}): number {
  const op = change.operation;
  if (op.type === 'delete') return 75;
  if (op.type === 'move') return 40;
  const info = op.matchInfo;
  if (!info) return 20;

  let risk = 0;
  // 1. Non-exact fuzzy matching penalty (highest priority to verify!)
  if (info.strategy === 'fuzzy') {
    risk += 45 + (1 - info.confidence) * 100;
  } else if (info.strategy === 'indent_normalized') {
    risk += 22;
  } else if (info.strategy === 'rewrite') {
    risk += 18;
  }

  // 2. Local 3-gram Entropy "Curse" surprisal (Ray et al. ICSE 2016)
  if (info.entropy) {
    risk += Math.max(0, info.entropy.zScore) * 14;
  }

  // 3. Blast radius / diff churn (logarithmic so giant rewrites don't drown out fuzzy/cursed hunks)
  const churn = info.addedLines + info.removedLines;
  risk += Math.min(25, Math.log2(churn + 1) * 4);

  return Math.round(risk);
}
