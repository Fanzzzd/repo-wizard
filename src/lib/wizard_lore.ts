import type { ArenaAnalysis } from '../types';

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
      title: 'No usable edits',
      quip: 'No edits were found.',
      serious: 'No valid patch operations could be applied.',
      tone: 'rose',
    };
  }

  if (analysis.errors.length > 0) {
    return {
      title: 'Warnings',
      quip: `Parsed ${analysis.fileCount} files with ${analysis.errors.length} errors.`,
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
      title: 'Low match confidence',
      quip: serious,
      serious,
      tone: 'amber',
    };
  }

  if (totalChurn > 350) {
    return {
      title: 'Large change',
      quip: `Touched ${totalChurn} lines. Inspect the changes before applying.`,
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
      title: fuzzy ? 'Fuzzy match' : 'Indentation adjusted',
      quip: serious,
      serious,
      tone: warnings ? 'amber' : 'indigo',
    };
  }

  if (warnings) {
    return {
      title: 'Warnings',
      quip: 'Check warnings on the affected lines.',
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
        title: exact ? 'Exact match' : 'Whole-file rewrite',
        quip: serious,
        serious,
        tone: 'emerald',
      };
    }
  }

  return {
    title: 'Parsed',
    quip: 'Parsed the proposed edits.',
    serious: 'Parsed the proposed edits.',
    tone: 'indigo',
  };
}

export function getLockfileRoast(filename: string, _arcaneQuips: boolean) {
  return (
    filename +
    ' is a lockfile or generated bundle. Remove it if it is unrelated to the task.'
  );
}
