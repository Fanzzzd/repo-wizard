/**
 * Code + CJK BPE-calibrated token estimator (mirrors Rust `estimate_tokens_smart`).
 * Far more accurate than naive `text.length / 4` for dense code punctuation and CJK text.
 */
export const estimateTokens = (text: string): number => {
  if (!text) return 0;

  let tokens = 0;
  let inWord = false;
  let wordLen = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isAsciiWord =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      code === 95; // _

    if (isAsciiWord) {
      if (!inWord) {
        inWord = true;
        wordLen = 1;
      } else {
        wordLen++;
      }
    } else {
      if (inWord) {
        tokens += Math.max(1, Math.ceil(wordLen / 5));
        inWord = false;
        wordLen = 0;
      }

      if (code === 10) {
        tokens += 0.35;
      } else if (code === 32 || code === 9 || code === 13) {
        // Spaces/tabs usually merge into adjacent BPE tokens
      } else if (code >= 0x2e80) {
        // CJK / fullwidth chars average ~0.9 tokens in modern BPE tokenizers
        tokens += 0.9;
      } else {
        // Code punctuation / symbols
        tokens += 0.55;
      }
    }
  }

  if (inWord) {
    tokens += Math.max(1, Math.ceil(wordLen / 5));
  }

  return Math.ceil(tokens);
};

export interface BudgetPreset {
  id: string;
  label: string;
  limit: number;
  sweetSpot: number;
}

export const CONTEXT_BUDGET_PRESETS: BudgetPreset[] = [
  { id: 'snipe', label: '32k Sniper', limit: 32_000, sweetSpot: 18_000 },
  { id: 'focus', label: '64k Focus', limit: 64_000, sweetSpot: 36_000 },
  { id: 'deep', label: '128k Grimoire', limit: 128_000, sweetSpot: 64_000 },
  { id: 'titan', label: '200k Titan', limit: 200_000, sweetSpot: 96_000 },
];

/**
 * Formats a token count for display, using 'k' for thousands.
 */
export const formatTokenCount = (tokens: number): string => {
  if (tokens < 1000) {
    return tokens.toLocaleString();
  }
  const thousands = tokens / 1000;
  return `${parseFloat(thousands.toFixed(1))}k`;
};
