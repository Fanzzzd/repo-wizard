use crate::types::{IgnoreSettings, SearchResult};
use anyhow::Result;
use crossbeam_channel::unbounded;
use ignore::{WalkBuilder, WalkState};
use std::cmp::Ordering;
use std::collections::BinaryHeap;
use std::path::Path;

#[derive(Debug)]
struct WorstFirst(SearchResult);

impl WorstFirst {
    fn cmp_best_first(a: &SearchResult, b: &SearchResult) -> Ordering {
        b.score
            .cmp(&a.score)
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    }
}

impl PartialEq for WorstFirst {
    fn eq(&self, other: &Self) -> bool {
        self.0.score == other.0.score && self.0.relative_path == other.0.relative_path
    }
}

impl Eq for WorstFirst {}

impl PartialOrd for WorstFirst {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for WorstFirst {
    fn cmp(&self, other: &Self) -> Ordering {
        // BinaryHeap is a max-heap, so place the WORST kept candidate at the root
        // (lower score first; on ties, lexicographically larger relative_path first).
        other
            .0
            .score
            .cmp(&self.0.score)
            .then_with(|| self.0.relative_path.cmp(&other.0.relative_path))
    }
}

fn score_entry(
    query: &str,
    file_name: &str,
    relative_path: &str,
    extension: Option<&str>,
    is_directory: bool,
) -> Option<i32> {
    let filename_score = calculate_fuzzy_score(query, file_name);
    let path_score = calculate_fuzzy_score(query, relative_path);

    let segment_score = relative_path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(|segment| calculate_fuzzy_score(query, segment))
        .max();

    let extension_score = if !is_directory {
        extension.map(|ext| calculate_fuzzy_score(query, ext))
    } else {
        None
    };

    let adjusted_filename_score = if filename_score > 0 {
        if is_directory {
            filename_score + 800
        } else {
            filename_score + 1000
        }
    } else {
        filename_score
    };

    [
        Some(adjusted_filename_score),
        Some(path_score),
        segment_score,
        extension_score,
    ]
    .into_iter()
    .flatten()
    .max()
}

fn normalize_path_str(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn calculate_fuzzy_score(query: &str, text: &str) -> i32 {
    if query.is_empty() {
        return 0;
    }

    let query_lower = query.to_lowercase();
    let text_lower = text.to_lowercase();

    // Exact match gets highest score
    if query_lower == text_lower {
        return 10000;
    }

    // Prefix match gets very high score
    if text_lower.starts_with(&query_lower) {
        return 5000 + (1000 - text.len() as i32);
    }

    // Contains match gets good score
    if text_lower.contains(&query_lower) {
        let pos = text_lower.find(&query_lower).unwrap_or(text.len()) as i32;
        return 3000 - pos + (1000 - text.len() as i32);
    }

    // Fuzzy character-by-character matching
    let query_chars: Vec<char> = query_lower.chars().collect();
    let text_chars: Vec<char> = text_lower.chars().collect();

    if query_chars.len() > text_chars.len() {
        return -100;
    }

    let mut query_idx = 0;
    let mut text_idx = 0;
    let mut score = 0;
    let mut consecutive_matches = 0;
    let mut first_match_idx = None;
    let mut matched_chars = 0;

    while query_idx < query_chars.len() && text_idx < text_chars.len() {
        if query_chars[query_idx] == text_chars[text_idx] {
            if first_match_idx.is_none() {
                first_match_idx = Some(text_idx);
            }

            query_idx += 1;
            matched_chars += 1;
            consecutive_matches += 1;

            // Bonus for consecutive matches
            score += consecutive_matches * 3;

            // Bonus for matches at word boundaries
            if text_idx == 0
                || text_chars[text_idx - 1] == '/'
                || text_chars[text_idx - 1] == '_'
                || text_chars[text_idx - 1] == '-'
                || text_chars[text_idx - 1] == '.'
            {
                score += 15;
            }
        } else {
            consecutive_matches = 0;
        }
        text_idx += 1;
    }

    // Calculate match ratio
    let match_ratio = matched_chars as f32 / query_chars.len() as f32;

    // If we didn't match all characters, give partial credit
    if query_idx < query_chars.len() {
        if match_ratio >= 0.7 {
            // At least 70% of characters matched
            score = (score as f32 * match_ratio) as i32;
        } else {
            return -50; // Poor match
        }
    }

    // Penalty for late first match
    if let Some(first_idx) = first_match_idx {
        score -= (first_idx as f32 * 0.5) as i32;
    }

    // Bonus for shorter strings (more precise matches)
    score += 500 - (text_chars.len() as i32 / 2);

    // Ensure we have some minimum score for partial matches
    if score < -10 && match_ratio >= 0.5 {
        score = -5; // Give partial matches a chance
    }

    score
}

struct TopKCollector {
    limit: usize,
    heap: BinaryHeap<WorstFirst>,
    tx: crossbeam_channel::Sender<SearchResult>,
}

impl TopKCollector {
    fn push(&mut self, item: SearchResult) {
        if self.limit == 0 {
            return;
        }
        if self.heap.len() < self.limit {
            self.heap.push(WorstFirst(item));
        } else if let Some(worst) = self.heap.peek() {
            if WorstFirst::cmp_best_first(&item, &worst.0) == Ordering::Less {
                self.heap.pop();
                self.heap.push(WorstFirst(item));
            }
        }
    }
}

impl Drop for TopKCollector {
    fn drop(&mut self) {
        for WorstFirst(item) in self.heap.drain() {
            let _ = self.tx.send(item);
        }
    }
}

pub async fn search_files(
    root_path: &Path,
    query: &str,
    settings: IgnoreSettings,
    limit: Option<usize>,
) -> Result<Vec<SearchResult>> {
    let limit = limit.unwrap_or(100);
    if query.trim().is_empty() || limit == 0 {
        return Ok(vec![]);
    }

    let root_path_owned = root_path.to_owned();
    let query_owned = query.to_string();

    let results = tokio::task::spawn_blocking(move || {
        let root_path = &root_path_owned;
        let query = &query_owned;

        let mut builder = WalkBuilder::new(root_path);
        builder.hidden(false).git_ignore(settings.respect_gitignore);

        if !settings.custom_ignore_patterns.is_empty() {
            if let Err(e) = builder.add_custom_ignore_patterns(&settings.custom_ignore_patterns) {
                log::error!("Error adding custom ignore patterns: {}", e);
            }
        }

        let (tx, rx) = unbounded::<SearchResult>();
        builder.build_parallel().run(|| {
            let mut collector = TopKCollector {
                limit,
                heap: BinaryHeap::with_capacity(limit.min(256)),
                tx: tx.clone(),
            };
            let root_path = root_path.clone();
            let query = query.clone();
            Box::new(move |result| {
                let entry = match result {
                    Ok(entry) => entry,
                    Err(e) => {
                        log::warn!("Error during file walk for search: {}", e);
                        return WalkState::Continue;
                    }
                };

                // Skip root path itself
                if entry.path() == root_path {
                    return WalkState::Continue;
                }

                let path = entry.path();
                let is_directory = entry.file_type().is_some_and(|ft| ft.is_dir());
                let file_name = entry.file_name().to_str().unwrap_or("").to_string();
                let relative_path = path
                    .strip_prefix(&root_path)
                    .map(normalize_path_str)
                    .unwrap_or_else(|_| normalize_path_str(path));
                let extension = path.extension().and_then(|e| e.to_str());

                let Some(final_score) =
                    score_entry(&query, &file_name, &relative_path, extension, is_directory)
                else {
                    return WalkState::Continue;
                };

                if final_score >= -10 {
                    let parent_dir = path
                        .parent()
                        .and_then(|p| p.strip_prefix(&root_path).ok())
                        .map(normalize_path_str)
                        .unwrap_or_default();

                    collector.push(SearchResult {
                        path: normalize_path_str(path),
                        relative_path,
                        name: file_name,
                        parent_dir,
                        score: final_score,
                        is_directory,
                    });
                }

                WalkState::Continue
            })
        });
        drop(tx);

        let mut merged: BinaryHeap<WorstFirst> = BinaryHeap::with_capacity(limit.min(256));
        for item in rx {
            if merged.len() < limit {
                merged.push(WorstFirst(item));
            } else if let Some(worst) = merged.peek() {
                if WorstFirst::cmp_best_first(&item, &worst.0) == Ordering::Less {
                    merged.pop();
                    merged.push(WorstFirst(item));
                }
            }
        }

        let mut scored_results: Vec<SearchResult> = merged.into_iter().map(|w| w.0).collect();
        scored_results.sort_by(WorstFirst::cmp_best_first);
        scored_results
    })
    .await?;

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn test_fuzzy_scoring() {
        // Exact match should score highest
        assert!(calculate_fuzzy_score("test", "test") > calculate_fuzzy_score("test", "testing"));

        // Prefix match should score higher than substring
        assert!(calculate_fuzzy_score("te", "test") > calculate_fuzzy_score("te", "item"));

        // Should not match all characters
        assert_eq!(calculate_fuzzy_score("xyz", "abc"), -50);

        // Empty query should return 0
        assert_eq!(calculate_fuzzy_score("", "anything"), 0);
    }

    #[tokio::test]
    async fn unrelated_extensionless_files_and_dirs_do_not_match() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();

        fs::create_dir_all(root.join("docs/guides"))?;
        fs::create_dir_all(root.join("src"))?;
        fs::write(root.join("Makefile"), "all:\n\techo hi\n")?;
        fs::write(root.join("README"), "readme\n")?;
        fs::write(root.join("LICENSE"), "apache\n")?;
        fs::write(root.join("src/main.rs"), "fn main() {}\n")?;

        let results = search_files(root, "foobar_xyz", IgnoreSettings::default(), Some(50)).await?;
        assert!(
            results.is_empty(),
            "unrelated files/dirs should not match: {:?}",
            results
                .iter()
                .map(|r| (&r.relative_path, r.score))
                .collect::<Vec<_>>()
        );
        Ok(())
    }

    #[tokio::test]
    async fn ranking_and_limits_are_accurate_and_deterministic() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();

        fs::create_dir_all(root.join("src"))?;
        fs::create_dir_all(root.join("other"))?;
        fs::write(root.join("Makefile"), "all:\n")?;
        fs::write(root.join("src/widget.rs"), "pub struct Widget;")?;
        fs::write(root.join("src/widget_helper.rs"), "pub fn help() {}")?;
        fs::write(root.join("other/my_widget_util.rs"), "pub fn util() {}")?;

        // Limit 0 returns empty immediately.
        let empty = search_files(root, "widget", IgnoreSettings::default(), Some(0)).await?;
        assert!(empty.is_empty());

        // Exact/prefix filename beats longer/substring matches; unrelated Makefile excluded.
        let all = search_files(root, "widget", IgnoreSettings::default(), Some(10)).await?;
        let rels: Vec<&str> = all.iter().map(|r| r.relative_path.as_str()).collect();
        assert!(!rels.contains(&"Makefile"));
        assert_eq!(rels[0], "src/widget.rs");
        assert_eq!(rels[1], "src/widget_helper.rs");
        assert_eq!(rels[2], "other/my_widget_util.rs");

        // Limit 1 returns only the top-ranked match.
        let top1 = search_files(root, "widget", IgnoreSettings::default(), Some(1)).await?;
        assert_eq!(top1.len(), 1);
        assert_eq!(top1[0].relative_path, "src/widget.rs");

        // Extensionless exact match still works when queried directly.
        let make = search_files(root, "Makefile", IgnoreSettings::default(), Some(5)).await?;
        assert_eq!(make.len(), 1);
        assert_eq!(make[0].relative_path, "Makefile");
        Ok(())
    }
}
