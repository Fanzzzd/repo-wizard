import type { ArenaAnalysis } from '../types';

export interface CauldronMood {
  zone: 'empty' | 'sharp' | 'sweet' | 'heavy' | 'danger' | 'singularity';
  title: string;
  quip: string;
  serious: string;
  barColor: string;
  badgeColor: string;
}

export function getCauldronMood(
  tokens: number,
  budgetLimit: number
): CauldronMood {
  if (tokens === 0) {
    return {
      zone: 'empty',
      title: 'Empty Cauldron',
      quip: 'Toss a few files in, or hit Auto-Summon to let PageRank do the heavy lifting.',
      serious: 'Select files to build prompt context.',
      barColor: 'bg-slate-300',
      badgeColor: 'bg-slate-100 text-slate-600',
    };
  }

  const ratio = tokens / Math.max(1, budgetLimit);
  if (ratio <= 0.35) {
    return {
      zone: 'sharp',
      title: 'Razor Cantrip',
      quip: 'Lean, crisp, and lethal. Zero attention wasted on boilerplate.',
      serious: 'Compact context: high attention density.',
      barColor: 'bg-emerald-500',
      badgeColor: 'bg-emerald-100 text-emerald-800',
    };
  }
  if (ratio <= 0.65) {
    return {
      zone: 'sweet',
      title: 'Peak Attention Zone',
      quip: 'Chef-kiss mana balance. Primacy and recency neurons firing on all cylinders.',
      serious: 'Optimal context range for multi-file reasoning.',
      barColor: 'bg-indigo-500',
      badgeColor: 'bg-indigo-100 text-indigo-800',
    };
  }
  if (ratio <= 0.9) {
    return {
      zone: 'heavy',
      title: 'Heavy Grimoire',
      quip: 'Getting chunky. Try Skeleton Mode on supporting files before the LLM starts skimming.',
      serious:
        'Approaching budget limit; consider skeletonizing reference files.',
      barColor: 'bg-amber-500',
      badgeColor: 'bg-amber-100 text-amber-800',
    };
  }
  if (ratio <= 1.2) {
    return {
      zone: 'danger',
      title: 'Lost-in-the-Middle Zone',
      quip: 'Middle files are entering the Bermuda Triangle of transformer attention.',
      serious: 'Over budget: enable U-shaped ordering or trim large files.',
      barColor: 'bg-orange-500',
      badgeColor: 'bg-orange-100 text-orange-800',
    };
  }
  return {
    zone: 'singularity',
    title: 'Context Singularity',
    quip: 'Warning: this much context may summon eldritch TypeScript and forgotten imports.',
    serious: 'Significantly over context budget; prune or skeletonize files.',
    barColor: 'bg-rose-600',
    badgeColor: 'bg-rose-100 text-rose-800',
  };
}

export interface ArenaVerdict {
  title: string;
  quip: string;
  serious: string;
  tone: 'emerald' | 'indigo' | 'amber' | 'rose';
}

export const formatConfidence = (confidence: number) =>
  Math.round(confidence * 1000) / 10 + '%';

export function getArenaVerdict(analysis: ArenaAnalysis): ArenaVerdict {
  const totalChurn = analysis.totalAddedLines + analysis.totalRemovedLines;

  if (!analysis.fileCount || !analysis.operations.length) {
    return {
      title: 'Fizzled Spell',
      quip: 'The spell left no patch to review.',
      serious: 'No valid patch operations could be applied.',
      tone: 'rose',
    };
  }

  if (analysis.errors.length > 0) {
    return {
      title: 'Patch Gremlin',
      quip: `Landed ${analysis.fileCount} file(s), tripped over ${analysis.errors.length} broken hunk(s).`,
      serious: `Partial match: ${analysis.errors.length} hunk error(s).`,
      tone: 'amber',
    };
  }

  const patches = analysis.operations.filter(
    op => op.type === 'modify' || op.type === 'rewrite'
  );
  const lowest = patches.reduce(
    (min, op) => Math.min(min, op.matchInfo?.confidence ?? min),
    analysis.avgConfidence
  );
  const warnings =
    analysis.warnings.length > 0 ||
    patches.some(op => op.matchInfo?.warnings?.length);
  const fuzzy = patches.some(op => op.matchInfo?.strategy === 'fuzzy');
  const indent = patches.some(
    op => op.matchInfo?.strategy === 'indent_normalized'
  );
  const fallback = fuzzy ? 'fuzzy' : indent ? 'indent-normalized' : null;
  const minimal = totalChurn <= 120;

  if (lowest < 0.9) {
    const serious = `Low match confidence (${formatConfidence(lowest)}). Inspect the affected lines before applying.`;
    return {
      title: 'Unsteady Spell',
      quip: serious,
      serious,
      tone: 'amber',
    };
  }

  if (totalChurn > 350) {
    return {
      title: 'Chaotic Rewriter',
      quip: `Touched ${totalChurn} lines. Bold rewrite energy — inspect every diff carefully.`,
      serious: `Large diff churn (${totalChurn} changed lines).`,
      tone: 'amber',
    };
  }

  if (fallback) {
    const footprint = minimal ? ' with minimal diff footprint' : '';
    const average = patches.length > 1 ? ' avg confidence' : '';
    const serious =
      `High-confidence ${fallback} match (${formatConfidence(analysis.avgConfidence)}${average})${footprint}.` +
      (warnings ? ' Review the match warnings.' : '');
    return {
      title: fuzzy ? 'Fuzzy Conjurer' : 'Indentation Charm',
      quip: warnings ? serious : serious + ' Check where the spell landed.',
      serious,
      tone: warnings ? 'amber' : 'indigo',
    };
  }

  if (warnings) {
    return {
      title: 'Patch Gremlin',
      quip: 'The spell landed with warnings. Check the affected lines.',
      serious:
        'Patch warnings detected. Inspect the affected lines before applying.',
      tone: 'amber',
    };
  }

  if (
    minimal &&
    patches.length &&
    analysis.avgConfidence === 1 &&
    lowest === 1 &&
    !analysis.fuzzyHunkFiles
  ) {
    const exact = patches.every(
      op =>
        op.type === 'modify' &&
        !op.isNewFile &&
        op.matchInfo?.strategy === 'exact' &&
        op.matchInfo.confidence === 1
    );
    const rewrite = patches.some(
      op =>
        !op.isNewFile &&
        (op.type === 'rewrite' || op.matchInfo?.strategy === 'rewrite')
    );
    if (exact || rewrite) {
      const serious = exact
        ? '100% exact hunks with minimal diff footprint.'
        : 'Clean whole-file rewrite with minimal diff footprint.';
      return {
        title: 'Surgical Archmage',
        quip: serious + ' Pure scalpel energy.',
        serious,
        tone: 'emerald',
      };
    }
  }

  return {
    title: 'Clean Enchanter',
    quip: 'Solid, clean transmutation across all target files.',
    serious: 'All operations matched cleanly.',
    tone: 'indigo',
  };
}

export function getLockfileRoast(
  filename: string,
  arcaneQuips: boolean
): string {
  if (!arcaneQuips) {
    return `${filename} is a lockfile or generated bundle and wastes context tokens.`;
  }
  return `You tossed ${filename} into the cauldron? Bold strategy, archmage — that is pure token soup.`;
}
