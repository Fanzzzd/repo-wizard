use crate::core::entropy_meter::EntropyTelemetry;
use anyhow::{anyhow, ensure, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum MatchStrategy {
    Exact,
    IndentNormalized,
    Fuzzy,
    UnifiedDiff,
    Rewrite,
    NewFile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PatchTelemetry {
    pub strategy: MatchStrategy,
    pub confidence: f32,
    pub hunks_applied: usize,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entropy: Option<EntropyTelemetry>,
}

#[derive(Debug, PartialEq)]
pub struct DeletionPreimage {
    pub lines: Vec<String>,
    pub no_trailing_newline: bool,
    pub allow_empty_only: bool,
}

impl DeletionPreimage {
    pub fn matches(&self, original: &str) -> bool {
        if self.allow_empty_only {
            return original.is_empty();
        }
        // lines() treats CRLF and LF alike, but omits the final terminator.
        original.ends_with('\n') != self.no_trailing_newline
            && original.lines().eq(self.lines.iter().map(String::as_str))
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct EofMarkers {
    pub old_no_newline: bool,
    pub new_no_newline: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SearchReplaceHunk {
    pub search: String,
    /// Zero lines delete the match. One empty string replaces it with a blank line.
    pub replace_lines: Vec<String>,
    pub line_hint: Option<usize>,
    /// Unified diff context positions (search index, replacement index), including interior lines.
    /// None denotes a SEARCH/REPLACE block.
    pub unified_context: Option<Vec<(usize, usize)>>,
    pub eof: EofMarkers,
}

impl SearchReplaceHunk {
    pub fn from_unified(
        search_lines: &[&str],
        replace_lines: Vec<String>,
        line_hint: Option<usize>,
        context: Vec<(usize, usize)>,
        eof: EofMarkers,
    ) -> Self {
        Self {
            // A single removed blank line must survive a round trip through lines().
            search: join_file_lines(search_lines, false),
            replace_lines,
            line_hint,
            unified_context: Some(context),
            eof,
        }
    }

    pub fn from_blocks(search: &str, replacement: &str) -> Self {
        Self {
            search: search.to_owned(),
            replace_lines: replacement.lines().map(str::to_owned).collect(),
            line_hint: None,
            unified_context: None,
            eof: EofMarkers::default(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ApplyHunksOutput {
    pub content: String,
    pub telemetry: PatchTelemetry,
}

const FUZZY_MIN_CONFIDENCE: f32 = 0.85;
const FUZZY_UNIQUENESS_MARGIN: f32 = 0.08;

fn normalize_newlines(s: &str) -> String {
    s.replace("\r\n", "\n")
}

pub(crate) fn restore_line_endings(original: &str, content: String) -> String {
    if original
        .split_once('\n')
        .is_some_and(|(first, _)| first.ends_with('\r'))
    {
        content.replace('\n', "\r\n")
    } else {
        content
    }
}

fn join_file_lines(lines: &[&str], trailing_newline: bool) -> String {
    let mut content = lines.join("\n");
    // A final blank line needs a terminator to distinguish it from no line at all.
    if !lines.is_empty() && (trailing_newline || lines.last() == Some(&"")) {
        content.push('\n');
    }
    content
}

fn leading_whitespace(line: &str) -> &str {
    let trimmed_start = line.trim_start_matches([' ', '\t']);
    &line[..line.len() - trimmed_start.len()]
}

fn common_indent(lines: &[&str]) -> String {
    let mut min_indent: Option<&str> = None;
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        let ws = leading_whitespace(line);
        min_indent = match min_indent {
            None => Some(ws),
            Some(cur) if ws.len() < cur.len() => Some(ws),
            Some(cur) => Some(cur),
        };
    }
    min_indent.unwrap_or("").to_string()
}

fn reindent_replacement(
    search_lines: &[&str],
    matched_lines: &[&str],
    replace_lines: &[&str],
    context: &[(usize, usize)],
) -> Vec<String> {
    let search_base = common_indent(search_lines);
    let matched_base = common_indent(matched_lines);

    let mut replacement: Vec<String> = replace_lines
        .iter()
        .map(|line| {
            if line.trim().is_empty() {
                String::new()
            } else if let Some(rest) = line.strip_prefix(&search_base) {
                format!("{}{}", matched_base, rest)
            } else {
                format!("{}{}", matched_base, line.trim_start())
            }
        })
        .collect();
    // Only added lines may be reindented. Preserve the file's original context verbatim.
    for &(old, new) in context {
        replacement[new] = matched_lines[old].to_owned();
    }
    replacement
}

/// Normalized Levenshtein similarity in [0.0, 1.0] for two lines.
fn line_similarity(a: &str, b: &str) -> f32 {
    let a = a.trim();
    let b = b.trim();
    if a == b {
        return 1.0;
    }
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }

    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    let n = a_chars.len();
    let m = b_chars.len();
    let max_len = n.max(m);

    // Quick length-ratio bound: if impossible to exceed 0.5, skip full DP
    let len_diff = n.abs_diff(m);
    if len_diff * 2 > max_len {
        return 1.0 - (len_diff as f32 / max_len as f32);
    }

    let mut prev: Vec<usize> = (0..=m).collect();
    let mut curr: Vec<usize> = vec![0; m + 1];

    for i in 1..=n {
        curr[0] = i;
        let ac = a_chars[i - 1];
        for j in 1..=m {
            let cost = usize::from(ac != b_chars[j - 1]);
            curr[j] = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    let dist = prev[m];
    1.0 - (dist as f32 / max_len as f32)
}

fn block_similarity(search_lines: &[&str], candidate_lines: &[&str]) -> f32 {
    if search_lines.is_empty() || candidate_lines.is_empty() {
        return 0.0;
    }
    if search_lines.len() != candidate_lines.len() {
        return 0.0;
    }
    let mut weighted_sum = 0.0f32;
    let mut total_weight = 0.0f32;
    for (s, c) in search_lines.iter().zip(candidate_lines.iter()) {
        // Non-empty lines carry weight proportional to trimmed length (min 2), empty lines carry weight 1
        let weight = (s.trim().len().max(c.trim().len()) as f32).clamp(1.0, 64.0);
        weighted_sum += line_similarity(s, c) * weight;
        total_weight += weight;
    }
    if total_weight == 0.0 {
        1.0
    } else {
        weighted_sum / total_weight
    }
}

fn count_overlapping_matches(haystack: &str, needle: &str, limit: usize) -> usize {
    if needle.is_empty() {
        return 0;
    }
    let mut count = 0;
    let mut start = 0;
    while count < limit {
        let Some(offset) = haystack[start..].find(needle) else {
            break;
        };
        count += 1;
        start += offset;
        // A nonempty match starts on a character boundary. Keep its suffix searchable.
        start += haystack[start..].chars().next().unwrap().len_utf8();
    }
    count
}

fn find_indent_normalized_matches(file_lines: &[&str], search_lines: &[&str]) -> Vec<usize> {
    if search_lines.is_empty() || search_lines.len() > file_lines.len() {
        return vec![];
    }
    let trimmed_search: Vec<&str> = search_lines.iter().map(|l| l.trim()).collect();
    let mut positions = Vec::new();
    for start in 0..=(file_lines.len() - search_lines.len()) {
        let mut all_match = true;
        for (offset, expected) in trimmed_search.iter().enumerate() {
            if file_lines[start + offset].trim() != *expected {
                all_match = false;
                break;
            }
        }
        if all_match {
            positions.push(start);
        }
    }
    positions
}

pub(crate) fn compute_line_churn(old: &str, new: &str) -> (usize, usize) {
    if old == new {
        return (0, 0);
    }
    // A final newline change replaces the last line, just as in a Git diff.
    let old_lines: Vec<&str> = old.split_inclusive('\n').collect();
    let new_lines: Vec<&str> = new.split_inclusive('\n').collect();

    // Fast LCS-free prefix/suffix trim + multiset diff approximation for telemetry
    let mut prefix = 0;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < (old_lines.len() - prefix)
        && suffix < (new_lines.len() - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let old_mid = &old_lines[prefix..old_lines.len() - suffix];
    let new_mid = &new_lines[prefix..new_lines.len() - suffix];

    if old_mid.is_empty() || new_mid.is_empty() {
        return (new_mid.len(), old_mid.len());
    }

    // True line-level LCS so reordered lines accurately report churn
    if old_mid.len().saturating_mul(new_mid.len()) <= 250_000 {
        let m = new_mid.len();
        let mut prev = vec![0usize; m + 1];
        let mut curr = vec![0usize; m + 1];
        for &ol in old_mid {
            for (j, &nl) in new_mid.iter().enumerate() {
                if ol == nl {
                    curr[j + 1] = prev[j] + 1;
                } else {
                    curr[j + 1] = prev[j + 1].max(curr[j]);
                }
            }
            std::mem::swap(&mut prev, &mut curr);
            curr.fill(0);
        }
        let lcs_len = prev[m];
        return (new_mid.len() - lcs_len, old_mid.len() - lcs_len);
    }

    // Fallback for gigantic files
    let mut counts: std::collections::HashMap<&str, isize> = std::collections::HashMap::new();
    for line in old_mid {
        *counts.entry(*line).or_insert(0) -= 1;
    }
    for line in new_mid {
        *counts.entry(*line).or_insert(0) += 1;
    }

    let mut added = 0usize;
    let mut removed = 0usize;
    for delta in counts.values() {
        if *delta > 0 {
            added += *delta as usize;
        } else if *delta < 0 {
            removed += (-*delta) as usize;
        }
    }
    (added, removed)
}

/// Apply hunks in order. Only explicit SEARCH/REPLACE blocks may use fuzzy matching.
pub fn apply_hunks(
    original_content: &str,
    hunks: &[SearchReplaceHunk],
    file_path: &str,
) -> Result<ApplyHunksOutput> {
    let normalized_original = normalize_newlines(original_content);
    let mut current = normalized_original.clone();

    let mut worst_strategy = MatchStrategy::Exact;
    let mut min_confidence = 1.0f32;
    let mut any_unified = false;
    let mut hunks_applied = 0usize;
    let mut warnings: Vec<String> = Vec::new();

    for (hunk_idx, hunk) in hunks.iter().enumerate() {
        let unified = hunk.unified_context.is_some();
        any_unified |= unified;
        let context = hunk.unified_context.as_deref().unwrap_or_default();
        let search_norm = normalize_newlines(&hunk.search);
        let replace_lines: Vec<&str> = hunk.replace_lines.iter().map(String::as_str).collect();

        // Tier 0: New file / empty search block
        if (!unified && search_norm.trim().is_empty() && current.trim().is_empty())
            || (unified && context.is_empty() && search_norm.is_empty() && current.is_empty())
        {
            let trailing = if unified {
                !hunk.eof.new_no_newline
            } else {
                current.ends_with('\n')
            };
            current = join_file_lines(&replace_lines, trailing);
            worst_strategy = MatchStrategy::NewFile;
            hunks_applied += 1;
            continue;
        }

        if search_norm.is_empty() {
            return Err(anyhow!(
                "Could not apply hunk #{} to '{}': empty SEARCH block on non-empty file.",
                hunk_idx + 1,
                file_path
            ));
        }

        // The final line terminator is not an extra blank line available for context.
        let file_lines: Vec<&str> = current.lines().collect();
        let search_lines: Vec<&str> = if unified {
            search_norm.lines().collect()
        } else {
            search_norm.split('\n').collect()
        };
        let replace_at = |pos: usize, reindent: bool| -> Result<String> {
            let end = pos + search_lines.len();
            let at_eof = end == file_lines.len();
            let mut trailing = current.ends_with('\n');
            if unified {
                // The absent terminator is part of the preimage. Neither
                // side may declare EOF in the middle of the file.
                ensure!(
                    hunk.eof.old_no_newline == (at_eof && !trailing)
                        && (!hunk.eof.new_no_newline || at_eof),
                    "Unified diff preimage or final newline mismatch in '{file_path}' at hunk #{}",
                    hunk_idx + 1
                );
                if at_eof {
                    trailing = !hunk.eof.new_no_newline;
                }
            }
            let mut updated = file_lines[..pos].to_vec();
            let adjusted;
            if reindent {
                adjusted = reindent_replacement(
                    &search_lines,
                    &file_lines[pos..end],
                    &replace_lines,
                    context,
                );
                updated.extend(adjusted.iter().map(String::as_str));
            } else {
                updated.extend_from_slice(&replace_lines);
            }
            updated.extend_from_slice(&file_lines[end..]);
            Ok(join_file_lines(&updated, trailing))
        };

        // Whitespace-only hunks must match whole lines. Counting individual
        // separators would make a unique blank line match every newline.
        let exact_count = if unified && search_norm.trim().is_empty() {
            file_lines
                .windows(search_lines.len())
                .filter(|window| *window == search_lines)
                .take(2)
                .count()
        } else {
            count_overlapping_matches(&current, &search_norm, 2)
        };
        if exact_count > 1 {
            return Err(anyhow!(
                "Ambiguous exact match in '{}' for hunk #{}: multiple SEARCH positions. Provide more surrounding context.",
                file_path,
                hunk_idx + 1
            ));
        }

        if exact_count == 1 {
            // Tier 1: Prefer whole lines so an empty replacement deletes the line break.
            if let Some(pos) = file_lines
                .windows(search_lines.len())
                .position(|window| window == search_lines)
            {
                current = replace_at(pos, false)?;
                hunks_applied += 1;
                continue;
            }
            let allow_inline_substring = !unified && search_lines.len() == 1;
            if allow_inline_substring {
                current = current.replacen(&search_norm, &replace_lines.join("\n"), 1);
                hunks_applied += 1;
                continue;
            }
        }

        // Tier 2: Whitespace / indentation-normalized line match
        let indent_matches = find_indent_normalized_matches(&file_lines, &search_lines);
        if let &[pos] = indent_matches.as_slice() {
            current = replace_at(pos, true)?;
            if worst_strategy == MatchStrategy::Exact {
                worst_strategy = MatchStrategy::IndentNormalized;
            }
            min_confidence = min_confidence.min(0.97);
            warnings.push(format!(
                "Hunk #{} matched at line {} via indentation normalization.",
                hunk_idx + 1,
                pos + 1
            ));
            hunks_applied += 1;
            continue;
        } else if indent_matches.len() > 1 {
            let line_nums: Vec<String> =
                indent_matches.iter().map(|p| (p + 1).to_string()).collect();
            return Err(anyhow!(
                "Ambiguous indentation-normalized match in '{}' for hunk #{} at lines [{}]. Refusing to guess.",
                file_path,
                hunk_idx + 1,
                line_nums.join(", ")
            ));
        }

        // A unified hunk asserts the entire old side, including every removal.
        // Unchanged context can otherwise hide a stale line in the similarity score.
        if unified {
            return Err(anyhow!(
                "Could not apply unified diff hunk #{} to '{}': context or removed line mismatch.",
                hunk_idx + 1,
                file_path
            ));
        }

        // Tier 3: Line-anchored fuzzy similarity sliding window (fail-closed P-01)
        if search_lines.len() <= file_lines.len() {
            let mut scored: Vec<(usize, f32)> = Vec::new();
            for start in 0..=(file_lines.len() - search_lines.len()) {
                let candidate = &file_lines[start..start + search_lines.len()];
                let sim = block_similarity(&search_lines, candidate);
                if sim >= FUZZY_MIN_CONFIDENCE - 0.15 {
                    scored.push((start, sim));
                }
            }

            // Sort by similarity descending, tie-breaking by proximity to line_hint
            scored.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| match hunk.line_hint {
                        Some(hint) => {
                            let h0 = hint.saturating_sub(1);
                            a.0.abs_diff(h0).cmp(&b.0.abs_diff(h0))
                        }
                        None => a.0.cmp(&b.0),
                    })
            });

            if let Some(&(best_pos, best_sim)) = scored.first() {
                // Strict P-01 uniqueness check: compare against ANY rival start position
                // (including overlapping windows) with full FUZZY_UNIQUENESS_MARGIN (0.08).
                let second_sim = scored
                    .iter()
                    .skip(1)
                    .find(|&&(pos, _)| pos != best_pos)
                    .map(|&(_, sim)| sim)
                    .unwrap_or(0.0);

                if best_sim >= FUZZY_MIN_CONFIDENCE
                    && (best_sim - second_sim) >= FUZZY_UNIQUENESS_MARGIN
                {
                    current = replace_at(best_pos, true)?;
                    worst_strategy = MatchStrategy::Fuzzy;
                    min_confidence = min_confidence.min(best_sim);
                    warnings.push(format!(
                        "Hunk #{} fuzzy-matched at line {} ({:.0}% confidence, margin +{:.0}%).",
                        hunk_idx + 1,
                        best_pos + 1,
                        best_sim * 100.0,
                        (best_sim - second_sim) * 100.0
                    ));
                    hunks_applied += 1;
                    continue;
                } else if best_sim >= FUZZY_MIN_CONFIDENCE {
                    return Err(anyhow!(
                        "Ambiguous fuzzy match in '{}' for hunk #{}: best candidate at line {} ({:.0}%) is too close to rival ({:.0}%). Refusing to apply unsafe patch.",
                        file_path,
                        hunk_idx + 1,
                        best_pos + 1,
                        best_sim * 100.0,
                        second_sim * 100.0
                    ));
                }
            }
        }

        return Err(anyhow!(
            "Could not apply modification to '{}' (hunk #{}): search block not found (no exact, indent-normalized, or >=85% unique fuzzy match).",
            file_path,
            hunk_idx + 1
        ));
    }

    let final_strategy = if any_unified && worst_strategy == MatchStrategy::Exact {
        MatchStrategy::UnifiedDiff
    } else {
        worst_strategy
    };

    let (added_lines, removed_lines) = compute_line_churn(&normalized_original, &current);

    Ok(ApplyHunksOutput {
        content: restore_line_endings(original_content, current),
        telemetry: PatchTelemetry {
            strategy: final_strategy,
            confidence: (min_confidence * 1000.0).round() / 1000.0,
            hunks_applied,
            added_lines,
            removed_lines,
            warnings,
            canonical_hash: None,
            entropy: None,
        },
    })
}

pub fn telemetry_for_rewrite(old: &str, new: &str, is_new_file: bool) -> PatchTelemetry {
    let old_norm = normalize_newlines(old);
    let new_norm = normalize_newlines(new);
    let (added_lines, removed_lines) = compute_line_churn(&old_norm, &new_norm);
    PatchTelemetry {
        strategy: if is_new_file {
            MatchStrategy::NewFile
        } else {
            MatchStrategy::Rewrite
        },
        confidence: 1.0,
        hunks_applied: 1,
        added_lines,
        removed_lines,
        warnings: vec![],
        canonical_hash: None,
        entropy: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::parser::{parse, IntermediateOperation};

    fn apply_unified_diff(content: &str, diff: &str) -> Result<ApplyHunksOutput> {
        let ops = parse(&format!("--- a/test.txt\n+++ b/test.txt\n{diff}")).unwrap();
        let [IntermediateOperation::Modify {
            file_path, hunks, ..
        }] = &ops[..]
        else {
            panic!("expected a single modification, got {ops:?}");
        };
        assert_eq!(hunks.len(), 1);
        assert!(hunks[0].unified_context.is_some());
        apply_hunks(content, hunks, file_path)
    }

    #[test]
    fn newline_only_changes_have_real_churn_and_keep_other_terminators() {
        let marker = r"\ No newline at end of file";
        for eol in ["\n", "\r\n"] {
            let without = format!("first{eol}last");
            let with = format!("{without}{eol}");
            for (old, diff, expected) in [
                (
                    &without,
                    format!("@@ -2 +2 @@\n-last\n{marker}\n+last"),
                    &with,
                ),
                (
                    &with,
                    format!("@@ -2 +2 @@\n-last\n+last\n{marker}"),
                    &without,
                ),
            ] {
                let out = apply_unified_diff(old, &diff).unwrap();
                assert_eq!(&out.content, expected);
                assert_eq!(
                    (out.telemetry.added_lines, out.telemetry.removed_lines),
                    (1, 1)
                );
            }
        }
        let mid = apply_unified_diff("foo\r\nend", "@@ -1 +1 @@\n-foo\n+bar").unwrap();
        assert_eq!(mid.content, "bar\r\nend");
    }

    #[test]
    fn crlf_survives_inline_and_indent_normalized_edits() {
        let hunks = [
            SearchReplaceHunk::from_blocks("n = 1", "n = 2"),
            SearchReplaceHunk::from_blocks("\tcall();", "\tother();\n\tmore();"),
        ];
        let out = apply_hunks("let n = 1;\r\n    call();\r\n", &hunks, "x").unwrap();
        assert_eq!(out.content, "let n = 2;\r\n    other();\r\n    more();\r\n");
        assert_eq!(out.telemetry.strategy, MatchStrategy::IndentNormalized);
        let out = apply_unified_diff(
            "first\r\n    old",
            "@@ -2 +2 @@\n- old\n\\ No newline at end of file\n+ new",
        )
        .unwrap();
        assert_eq!(out.content, "first\r\n    new\r\n");
    }

    #[test]
    fn test_unified_diff_rejects_stale_context_corruption() {
        let original = "const timeout = 10;\nconst enabled = false;\n";
        let diff =
            "@@ -1,2 +1,2 @@\n const timeout = 1;\n-const enabled = false;\n+const enabled = true;";
        assert!(apply_unified_diff(original, diff).is_err());

        // Interior and trailing context must be checked even when an insertion shifts it.
        for tail in ["", "\n-old\n+new"] {
            let diff =
                format!("@@\n-flag = false;\n+flag = true;\n+added();\n const timeout = 1;{tail}");
            assert!(
                apply_unified_diff("flag = false;\nconst timeout = 10;\nold\n", &diff).is_err()
            );
        }
    }

    #[test]
    fn test_unified_diff_preserves_context_whitespace() {
        let diff = "@@\n if (ready) {\n-call(oldValue);\n+  call(newValue);\n+  done();\n }";
        let original = "  if (ready) {  \n    call(oldValue);\n  }\t\n";
        let out = apply_unified_diff(original, diff).unwrap();
        assert_eq!(
            out.content,
            "  if (ready) {  \n    call(newValue);\n    done();\n  }\t\n"
        );
        assert_eq!(out.telemetry.strategy, MatchStrategy::IndentNormalized);
        assert!(apply_unified_diff(original, &diff.replace("oldValue", "oldValuE")).is_err());
    }

    #[test]
    fn unified_diff_rejects_stale_removals_even_with_matching_context() {
        let original = "const enabled = false;\nconst timeout = 10;\nstartTimer(timeout);\n";
        let diff = "@@ -1,3 +1,3 @@\n const enabled = false;\n-const timeout = 1;\n+const timeout = 2;\n startTimer(timeout);";
        let err = apply_unified_diff(original, diff).unwrap_err();
        assert!(err.to_string().contains("context or removed line mismatch"));
        let hunk = SearchReplaceHunk::from_blocks("const timeout = 1;", "const timeout = 2;");
        let applied = apply_hunks(original, &[hunk], "test.ts").unwrap();
        assert_eq!(applied.telemetry.strategy, MatchStrategy::Fuzzy);
    }

    #[test]
    fn unified_diff_line_hint_cannot_break_normalized_match_ties() {
        let err =
            apply_unified_diff("  old\t\n    old \n", "@@ -1 +1 @@\n- old  \n+ new").unwrap_err();
        assert!(err.to_string().contains("Ambiguous indentation-normalized"));
    }

    #[test]
    fn unified_diff_distinguishes_blank_removals_from_empty_old_ranges() {
        let diff = "@@ -2 +2 @@\n-\n+new";
        let applied = apply_unified_diff("a\n\nb\n", diff).unwrap();
        assert_eq!(applied.content, "a\nnew\nb\n");
        assert_eq!(applied.telemetry.confidence, 1.0);
        assert!(apply_unified_diff("", diff).is_err());
        assert!(apply_unified_diff("a\n\n\nb\n", diff).is_err());
        let insertion = apply_unified_diff("", "@@ -0,0 +1 @@\n+new").unwrap();
        assert_eq!(insertion.content, "new\n");
        let unterminated =
            apply_unified_diff("", "@@ -0,0 +1 @@\n+new\n\\ No newline at end of file").unwrap();
        assert_eq!(unterminated.content, "new");
        assert!(apply_unified_diff("a\n\nb\n", "@@ -1,0 +2 @@\n+new").is_err());
    }

    #[test]
    fn test_unified_diff_blank_replacement_preserves_blank_line() {
        let original = "a\nold\nb\n";
        let blank = apply_unified_diff(original, "@@ -2 +2 @@\n-old\n+").unwrap();
        assert_eq!(blank.content, "a\n\nb\n");
        let deleted = apply_unified_diff(original, "@@ -2 +1,0 @@\n-old").unwrap();
        assert_eq!(deleted.content, "a\nb\n");
        for (original, removal) in [
            ("old", "@@\n-old\n\\ No newline at end of file"),
            ("old\n", "@@\n-old"),
        ] {
            assert_eq!(
                apply_unified_diff(original, &format!("{removal}\n+"))
                    .unwrap()
                    .content,
                "\n"
            );
            assert_eq!(apply_unified_diff(original, removal).unwrap().content, "");
            assert!(apply_unified_diff(original, "@@\n-old\n+new\n ").is_err());
        }
    }

    #[test]
    fn test_search_replace_blank_line_and_deletion() {
        for (replacement, expected) in [("\n", "a\n\nb\n"), ("", "a\nb\n")] {
            let md = format!("MODIFY test.txt\n```\n<<<<<<< SEARCH\nold\n=======\n{replacement}>>>>>>> REPLACE\n```");
            let ops = parse(&md).unwrap();
            let [IntermediateOperation::Modify { hunks, .. }] = &ops[..] else {
                panic!("expected a modification");
            };
            let out = apply_hunks("a\nold\nb\n", hunks, "test.txt").unwrap();
            assert_eq!(out.content, expected);
        }
    }

    #[test]
    fn test_unified_diff_rejects_partial_line_substring() {
        assert!(apply_unified_diff("x=10\n", "@@ -1 +1 @@\n-x=1\n+x=2").is_err());
        // A longer prefix can exceed the fuzzy threshold while still dropping a digit.
        assert!(apply_unified_diff("timeout=10\n", "@@ -1 +1 @@\n-timeout=1\n+timeout=2").is_err());
    }

    #[test]
    fn test_unified_diff_whole_line_exact_still_passes() {
        let out = apply_unified_diff("x=1\n", "@@ -1 +1 @@\n-x=1\n+x=2").unwrap();
        assert_eq!(out.content, "x=2\n");
        assert_eq!(out.telemetry.strategy, MatchStrategy::UnifiedDiff);
    }

    #[test]
    fn test_search_replace_allows_unique_inline_match() {
        let hunk = SearchReplaceHunk::from_blocks("x=1", "x=2");
        let out = apply_hunks("let x=1;\n", &[hunk], "main.js").unwrap();
        assert_eq!(out.content, "let x=2;\n");
    }

    #[test]
    fn test_exact_match_patch_confidence() {
        let orig = "fn greet() {\n    println!(\"hello\");\n}\n";
        let hunks = vec![SearchReplaceHunk::from_blocks(
            "    println!(\"hello\");",
            "    println!(\"hello wizard\");",
        )];
        let out = apply_hunks(orig, &hunks, "main.rs").unwrap();
        assert!(out.content.contains("hello wizard"));
        assert_eq!(out.telemetry.strategy, MatchStrategy::Exact);
        assert_eq!(out.telemetry.confidence, 1.0);
        assert_eq!(out.telemetry.added_lines, 1);
        assert_eq!(out.telemetry.removed_lines, 1);
    }

    #[test]
    fn test_indent_normalized_patch_confidence() {
        let orig = "impl Foo {\n    fn calc(x: i32) -> i32 {\n        let y = x + 1;\n        y * 2\n    }\n}\n";
        // LLM forgot 4 spaces of outer indent
        let hunks = vec![SearchReplaceHunk::from_blocks(
            "fn calc(x: i32) -> i32 {\n    let y = x + 1;\n    y * 2\n}",
            "fn calc(x: i32) -> i32 {\n    let y = x + 42;\n    y * 2\n}",
        )];
        let out = apply_hunks(orig, &hunks, "foo.rs").unwrap();
        assert!(out.content.contains("        let y = x + 42;"));
        assert_eq!(out.telemetry.strategy, MatchStrategy::IndentNormalized);
        assert!(out.telemetry.confidence >= 0.95);
    }

    #[test]
    fn test_fuzzy_unique_patch_confidence() {
        let orig = "export function computeMagicScore(items: string[], weight: number) {\n  const baseScore = items.length * weight;\n  return Math.round(baseScore);\n}\n";
        // Minor typo in search line ("weights" instead of "weight")
        let hunks = vec![SearchReplaceHunk::from_blocks("export function computeMagicScore(items: string[], weights: number) {\n  const baseScore = items.length * weight;\n  return Math.round(baseScore);\n}", "export function computeMagicScore(items: string[], weight: number) {\n  const baseScore = items.length * weight * 1.5;\n  return Math.round(baseScore);\n}")];
        let out = apply_hunks(orig, &hunks, "score.ts").unwrap();
        assert!(out.content.contains("weight * 1.5"));
        assert_eq!(out.telemetry.strategy, MatchStrategy::Fuzzy);
        assert!(out.telemetry.confidence >= 0.85);
    }

    #[test]
    fn test_reject_overlapping_inline_matches() {
        for (content, search) in [("aaa", "aa"), ("ééé", "éé")] {
            let hunk = SearchReplaceHunk::from_blocks(search, "b");
            let err = apply_hunks(content, &[hunk], "overlap.txt").unwrap_err();
            assert!(err.to_string().contains("Ambiguous exact match"));
        }
    }

    #[test]
    fn test_exact_line_cannot_hide_another_match() {
        for (content, search) in [("aa\nxaa", "aa"), ("a\na\na", "a\na")] {
            let hunk = SearchReplaceHunk {
                search: search.into(),
                replace_lines: vec!["b".into()],
                line_hint: Some(1),
                unified_context: Some(Vec::new()),
                eof: EofMarkers::default(),
            };
            let err = apply_hunks(content, &[hunk], "ambiguous.txt").unwrap_err();
            assert!(err.to_string().contains("Ambiguous exact match"));
        }
    }

    #[test]
    fn test_reject_ambiguous_duplicate_blocks() {
        let orig = "fn a() {\n    let val = compute();\n    save(val);\n}\n\nfn b() {\n    let val = compute();\n    save(val);\n}\n";
        let hunks = vec![SearchReplaceHunk::from_blocks(
            "    let val = compute();\n    save(val);",
            "    let val = compute_v2();\n    save(val);",
        )];
        let err = apply_hunks(orig, &hunks, "dup.rs").unwrap_err();
        assert!(err.to_string().contains("Ambiguous"));
    }

    #[test]
    fn test_reject_ambiguous_fuzzy_blocks() {
        let orig = "function renderAlpha(inputValue: number) {\n  const scaledResult = inputValue * 2;\n  return scaledResult + 1;\n}\n\nfunction renderAlphas(inputValue: number) {\n  const scaledResult = inputValue * 2;\n  return scaledResult + 1;\n}\n";
        let hunks = vec![SearchReplaceHunk::from_blocks("function renderAlphx(inputValue: number) {\n  const scaledResult = inputValue * 2;\n  return scaledResult + 1;\n}", "function renderAlpha(inputValue: number) {\n  return inputValue * 3;\n}")];
        let err = apply_hunks(orig, &hunks, "fuzzy_dup.ts").unwrap_err();
        assert!(err.to_string().contains("Ambiguous"));
    }

    #[test]
    fn test_empty_replacement_deletes_lines_cleanly() {
        let orig = "line1\nline2\nline3\n";
        let hunks = vec![SearchReplaceHunk::from_blocks("line2", "")];
        let out = apply_hunks(orig, &hunks, "del.txt").unwrap();
        assert_eq!(out.content, "line1\nline3\n");
    }

    #[test]
    fn test_reordered_lines_report_nonzero_churn() {
        let (added, removed) = compute_line_churn("a\nb\nc\n", "c\nb\na\n");
        assert!(
            added > 0 && removed > 0,
            "expected nonzero churn for reordered lines"
        );
    }
}
