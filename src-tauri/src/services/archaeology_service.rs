use crate::types::{CoChangePair, FileHotspot, RepoArchaeology};
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

const DEFAULT_MAX_COMMITS: usize = 200;
const MIN_COMMITS: usize = 10;
const MAX_COMMITS: usize = 500;
const MAX_CO_CHANGE_FILES_PER_COMMIT: usize = 20;
const MIN_CO_COMMITS: usize = 2;
const MIN_CO_CHANGE_CONFIDENCE: f32 = 0.35;
const MAX_HOTSPOTS: usize = 15;
const MAX_CO_CHANGE_PAIRS: usize = 25;
const MAX_FORGOTTEN_TOMBS: usize = 8;
const SECS_PER_DAY: u64 = 86_400;

const NOISE_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "target",
    "out",
    "coverage",
    "vendor",
    ".next",
    ".nuxt",
    ".cache",
    ".git",
    "evo",
    ".evo",
    ".evokit",
];

const NOISE_FILENAMES: &[&str] = &[
    "cargo.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "poetry.lock",
    "gemfile.lock",
    "composer.lock",
    "flake.lock",
    "go.sum",
    ".evo.toml",
    ".ds_store",
];

const ACTIONABLE_SOURCE_EXTENSIONS: &[&str] = &[
    "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "java", "kt", "swift", "c", "h",
    "cpp", "hpp", "cc", "cs", "rb", "php", "vue", "svelte", "css", "scss",
];

#[derive(Default)]
struct FileAccumulator {
    commit_count: usize,
    lines_added: usize,
    lines_removed: usize,
    last_touched_ts: i64,
}

struct ParsedCommit {
    timestamp: i64,
    raw_file_count: usize,
    /// Deduplicated per-commit file stats (relative_path -> (added, removed)).
    files: Vec<(String, usize, usize)>,
}

fn empty_non_git() -> RepoArchaeology {
    RepoArchaeology {
        is_git_repo: false,
        commits_scanned: 0,
        hotspots: Vec::new(),
        co_change_pairs: Vec::new(),
        forgotten_tombs: Vec::new(),
    }
}

/// Normalize git `--numstat` paths, including rename syntax like
/// `src/{old.rs => new.rs}` or `old.rs => new.rs`.
fn normalize_numstat_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let resolved = if let (Some(open), Some(close)) = (trimmed.find('{'), trimmed.find('}')) {
        if open < close {
            let inside = &trimmed[open + 1..close];
            if let Some((_, new_part)) = inside.split_once(" => ") {
                format!("{}{}{}", &trimmed[..open], new_part, &trimmed[close + 1..])
            } else {
                trimmed.to_string()
            }
        } else {
            trimmed.to_string()
        }
    } else if let Some((_, new_part)) = trimmed.split_once(" => ") {
        new_part.to_string()
    } else {
        trimmed.to_string()
    };

    let normalized = resolved.replace('\\', "/");
    let mut parts = Vec::new();
    for seg in normalized.split('/') {
        if !seg.is_empty() && seg != "." {
            parts.push(seg);
        }
    }
    parts.join("/")
}

fn is_actionable_source_file(rel_path: &str) -> bool {
    let file_name = match rel_path.rsplit('/').next() {
        Some(name) if !name.is_empty() => name,
        _ => return false,
    };
    if file_name.starts_with('.') {
        return false;
    }
    let ext = match Path::new(file_name).extension().and_then(|e| e.to_str()) {
        Some(ext) if !ext.is_empty() => ext.to_ascii_lowercase(),
        _ => return false,
    };
    ACTIONABLE_SOURCE_EXTENSIONS.contains(&ext.as_str())
}

fn is_noise_path(rel_path: &str) -> bool {
    if rel_path.is_empty() {
        return true;
    }

    let lower = rel_path.to_ascii_lowercase();
    let segments: Vec<&str> = lower.split('/').collect();
    if let Some((file_name, dirs)) = segments.split_last() {
        if NOISE_FILENAMES.contains(file_name)
            || file_name.ends_with(".lock")
            || file_name.ends_with(".min.js")
            || file_name.ends_with(".min.css")
            || file_name.ends_with(".map")
        {
            return true;
        }
        if dirs.iter().any(|dir| NOISE_DIRS.contains(dir)) {
            return true;
        }
    }

    !is_actionable_source_file(rel_path)
}

fn parse_git_log(log_output: &str, fallback_ts: i64) -> Vec<ParsedCommit> {
    let mut commits: Vec<ParsedCommit> = Vec::new();
    let mut current_ts: Option<i64> = None;
    let mut current_raw_count: usize = 0;
    let mut current_files: HashMap<String, (usize, usize)> = HashMap::new();

    let flush = |commits: &mut Vec<ParsedCommit>,
                 ts_opt: &mut Option<i64>,
                 raw_count: &mut usize,
                 files: &mut HashMap<String, (usize, usize)>| {
        if let Some(timestamp) = ts_opt.take() {
            let drained = files
                .drain()
                .map(|(path, (added, removed))| (path, added, removed))
                .collect();
            commits.push(ParsedCommit {
                timestamp,
                raw_file_count: *raw_count,
                files: drained,
            });
            *raw_count = 0;
        }
    };

    for line in log_output.lines() {
        if let Some(ts_str) = line.strip_prefix("COMMIT:") {
            flush(
                &mut commits,
                &mut current_ts,
                &mut current_raw_count,
                &mut current_files,
            );
            let parsed_ts = ts_str.trim().parse::<i64>().unwrap_or(fallback_ts);
            current_ts = Some(parsed_ts);
            continue;
        }

        if current_ts.is_none() || line.trim().is_empty() {
            continue;
        }

        let mut parts = line.splitn(3, '\t');
        let (Some(added_str), Some(removed_str), Some(raw_path)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };

        current_raw_count += 1;

        // Ignore binary numstat entries (`-\t-\tpath`).
        if added_str == "-" || removed_str == "-" {
            continue;
        }

        let (Ok(added), Ok(removed)) = (added_str.parse::<usize>(), removed_str.parse::<usize>())
        else {
            continue;
        };

        let rel_path = normalize_numstat_path(raw_path);
        if is_noise_path(&rel_path) {
            continue;
        }

        let entry = current_files.entry(rel_path).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(added);
        entry.1 = entry.1.saturating_add(removed);
    }

    flush(
        &mut commits,
        &mut current_ts,
        &mut current_raw_count,
        &mut current_files,
    );

    commits
}

fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn title_case_token(raw: &str) -> String {
    let mut out = String::new();
    for segment in raw.split(['_', '-', '.']).filter(|s| !s.is_empty()) {
        let mut chars = segment.chars();
        if let Some(first) = chars.next() {
            for c in first.to_uppercase() {
                out.push(c);
            }
            out.push_str(chars.as_str());
        }
    }
    if out.is_empty() {
        "Artifact".to_string()
    } else {
        out
    }
}

fn display_stem(rel_path: &str) -> String {
    let path = Path::new(rel_path);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .or_else(|| path.file_name().and_then(|s| s.to_str()))
        .unwrap_or(rel_path);

    let lower = stem.to_ascii_lowercase();
    if matches!(lower.as_str(), "index" | "mod" | "lib" | "main") {
        if let Some(parent_name) = path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
        {
            if !parent_name.eq_ignore_ascii_case("src") {
                return format!(
                    "{} {}",
                    title_case_token(parent_name),
                    title_case_token(stem)
                );
            }
        }
    }

    title_case_token(stem)
}

fn assign_boss_name(
    rel_path: &str,
    commit_count: usize,
    total_churn: usize,
    last_touched_days_ago: u64,
    danger_score: u32,
) -> String {
    let stem = display_stem(rel_path);
    let hash = fnv1a_64(rel_path) as usize;

    let title = if last_touched_days_ago >= 180 && commit_count <= 2 {
        const RELIC_TITLES: &[&str] = &["Ancient Relic", "Forgotten Crypt", "Sunken Obelisk"];
        RELIC_TITLES[hash % RELIC_TITLES.len()]
    } else if danger_score >= 85 && total_churn >= 400 {
        const TITAN_TITLES: &[&str] = &["Churn Titan", "The Eternal", "Leviathan"];
        TITAN_TITLES[hash % TITAN_TITLES.len()]
    } else if danger_score >= 70 {
        const ELDRITCH_TITLES: &[&str] = &["Eldritch", "Chaos Hydra", "The Eternal"];
        ELDRITCH_TITLES[hash % ELDRITCH_TITLES.len()]
    } else if commit_count >= 5 {
        const RESTLESS_TITLES: &[&str] = &["The Eternal", "Restless Wraith", "Churn Titan"];
        RESTLESS_TITLES[hash % RESTLESS_TITLES.len()]
    } else if last_touched_days_ago >= 60 {
        const OLD_TITLES: &[&str] = &["Ancient Relic", "Dusty Grimoire", "Silent Sentinel"];
        OLD_TITLES[hash % OLD_TITLES.len()]
    } else {
        const GENERAL_TITLES: &[&str] = &[
            "The Eternal",
            "Churn Titan",
            "Eldritch",
            "Ancient Relic",
            "Arcane Warden",
        ];
        GENERAL_TITLES[hash % GENERAL_TITLES.len()]
    };

    format!("{title} {stem}")
}

fn build_archaeology_from_log<F>(
    log_output: &str,
    root_path: &Path,
    now_secs: i64,
    file_exists: F,
) -> RepoArchaeology
where
    F: Fn(&str) -> bool,
{
    let commits = parse_git_log(log_output, now_secs);
    let commits_scanned = commits.len();

    let mut exists_cache: HashMap<String, bool> = HashMap::new();
    let mut file_stats: HashMap<String, FileAccumulator> = HashMap::new();
    let mut co_change_counts: HashMap<(String, String), usize> = HashMap::new();

    for commit in commits {
        let mut surviving_in_commit: Vec<String> = Vec::new();
        let mut seen_in_commit: HashSet<String> = HashSet::new();

        for (rel_path, added, removed) in commit.files {
            let exists = *exists_cache
                .entry(rel_path.clone())
                .or_insert_with(|| file_exists(&rel_path));
            if !exists {
                continue;
            }

            if !seen_in_commit.insert(rel_path.clone()) {
                continue;
            }

            let acc = file_stats.entry(rel_path.clone()).or_default();
            acc.commit_count += 1;
            acc.lines_added = acc.lines_added.saturating_add(added);
            acc.lines_removed = acc.lines_removed.saturating_add(removed);
            if acc.commit_count == 1 || commit.timestamp > acc.last_touched_ts {
                acc.last_touched_ts = commit.timestamp;
            }

            surviving_in_commit.push(rel_path);
        }

        // Anti-noise red-team guard (IDEA-009): skip mega-commits/merges touching > 20 files.
        if commit.raw_file_count <= MAX_CO_CHANGE_FILES_PER_COMMIT && surviving_in_commit.len() >= 2
        {
            surviving_in_commit.sort();
            for i in 0..surviving_in_commit.len() {
                for j in (i + 1)..surviving_in_commit.len() {
                    let pair = (
                        surviving_in_commit[i].clone(),
                        surviving_in_commit[j].clone(),
                    );
                    *co_change_counts.entry(pair).or_insert(0) += 1;
                }
            }
        }
    }

    let raw_entries: Vec<(String, &FileAccumulator, usize, f64)> = file_stats
        .iter()
        .map(|(rel_path, acc)| {
            let total_churn = acc.lines_added.saturating_add(acc.lines_removed);
            let raw_danger = (acc.commit_count as f64) * 2.0 + ((total_churn as f64) + 1.0).log2();
            (rel_path.clone(), acc, total_churn, raw_danger)
        })
        .collect();

    let max_raw_danger = raw_entries
        .iter()
        .map(|(_, _, _, raw)| *raw)
        .fold(0.0_f64, f64::max);

    let mut all_scored: Vec<(FileHotspot, f64, i64)> = raw_entries
        .into_iter()
        .map(|(rel_path, acc, total_churn, raw_danger)| {
            let elapsed_secs = now_secs.saturating_sub(acc.last_touched_ts).max(0) as u64;
            let last_touched_days_ago = elapsed_secs / SECS_PER_DAY;
            let danger_score = if max_raw_danger > 0.0 {
                ((raw_danger / max_raw_danger) * 100.0)
                    .round()
                    .clamp(0.0, 100.0) as u32
            } else {
                0
            };
            let boss_name = assign_boss_name(
                &rel_path,
                acc.commit_count,
                total_churn,
                last_touched_days_ago,
                danger_score,
            );
            let full_path = root_path.join(&rel_path).to_string_lossy().to_string();

            let hotspot = FileHotspot {
                relative_path: rel_path,
                path: full_path,
                commit_count: acc.commit_count,
                lines_added: acc.lines_added,
                lines_removed: acc.lines_removed,
                total_churn,
                last_touched_days_ago,
                boss_name,
                danger_score,
            };
            (hotspot, raw_danger, acc.last_touched_ts)
        })
        .collect();

    // Hotspots: descending by danger_score (tie-break by raw_danger, commit_count, total_churn, path).
    all_scored.sort_by(|a, b| {
        b.0.danger_score
            .cmp(&a.0.danger_score)
            .then_with(|| b.1.total_cmp(&a.1))
            .then_with(|| b.0.commit_count.cmp(&a.0.commit_count))
            .then_with(|| b.0.total_churn.cmp(&a.0.total_churn))
            .then_with(|| a.0.relative_path.cmp(&b.0.relative_path))
    });
    let hotspots: Vec<FileHotspot> = all_scored
        .iter()
        .take(MAX_HOTSPOTS)
        .map(|(h, _, _)| h.clone())
        .collect();

    // Forgotten tombs: descending by last_touched_days_ago (oldest timestamp first).
    all_scored.sort_by(|a, b| {
        b.0.last_touched_days_ago
            .cmp(&a.0.last_touched_days_ago)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.0.commit_count.cmp(&b.0.commit_count))
            .then_with(|| a.0.relative_path.cmp(&b.0.relative_path))
    });
    let forgotten_tombs: Vec<FileHotspot> = all_scored
        .iter()
        .take(MAX_FORGOTTEN_TOMBS)
        .map(|(h, _, _)| h.clone())
        .collect();

    // Co-change pairs (Zimmermann ROSE): co_commits >= 2, confidence >= 0.35.
    let mut scored_pairs: Vec<(CoChangePair, f32)> = co_change_counts
        .into_iter()
        .filter_map(|((file_a, file_b), co_commits)| {
            if co_commits < MIN_CO_COMMITS {
                return None;
            }
            let count_a = file_stats.get(&file_a)?.commit_count;
            let count_b = file_stats.get(&file_b)?.commit_count;
            let denom = count_a.min(count_b);
            if denom == 0 {
                return None;
            }
            let confidence = (co_commits as f32 / denom as f32).clamp(0.0, 1.0);
            if confidence < MIN_CO_CHANGE_CONFIDENCE {
                return None;
            }
            let rank = confidence * ((co_commits as f32) + 1.0).log2();
            Some((
                CoChangePair {
                    file_a,
                    file_b,
                    co_commits,
                    confidence,
                },
                rank,
            ))
        })
        .collect();

    scored_pairs.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| b.0.co_commits.cmp(&a.0.co_commits))
            .then_with(|| a.0.file_a.cmp(&b.0.file_a))
            .then_with(|| a.0.file_b.cmp(&b.0.file_b))
    });

    let co_change_pairs: Vec<CoChangePair> = scored_pairs
        .into_iter()
        .take(MAX_CO_CHANGE_PAIRS)
        .map(|(pair, _)| pair)
        .collect();

    RepoArchaeology {
        is_git_repo: true,
        commits_scanned,
        hotspots,
        co_change_pairs,
        forgotten_tombs,
    }
}

pub fn analyze_repo_archaeology(
    root_path: &Path,
    max_commits: Option<usize>,
) -> Result<RepoArchaeology> {
    if !root_path.is_dir() {
        return Ok(empty_non_git());
    }

    let limit = max_commits
        .unwrap_or(DEFAULT_MAX_COMMITS)
        .clamp(MIN_COMMITS, MAX_COMMITS);
    let limit_arg = limit.to_string();

    let output = match Command::new("git")
        .arg("-C")
        .arg(root_path)
        .args([
            "-c",
            "core.quotepath=false",
            "log",
            "-n",
            &limit_arg,
            "--numstat",
            "--format=COMMIT:%ct",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
    {
        Ok(out) => out,
        Err(_) => return Ok(empty_non_git()),
    };

    if !output.status.success() {
        return Ok(empty_non_git());
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let log_output = String::from_utf8_lossy(&output.stdout);
    Ok(build_archaeology_from_log(
        &log_output,
        root_path,
        now_secs,
        |rel| root_path.join(rel).is_file(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn parses_numstat_filters_noise_and_skips_mega_commits() {
        let now = 1_750_000_000_i64;
        let day = SECS_PER_DAY as i64;

        let mut log = String::new();
        // Commit 1: normal co-change + binary + lockfile + metadata/config + dist + evo noise + deleted file.
        log.push_str(&format!("COMMIT:{}\n\n", now - day));
        log.push_str("12\t4\tsrc/alpha.rs\n");
        log.push_str("8\t2\tsrc/beta.tsx\n");
        log.push_str("50\t20\tpackage.json\n");
        log.push_str("80\t10\tCHANGELOG.md\n");
        log.push_str("15\t5\tCargo.toml\n");
        log.push_str("6\t2\t.gitignore\n");
        log.push_str("4\t1\t.prettierrc\n");
        log.push_str("10\t3\ttsconfig.json\n");
        log.push_str("12\t4\tci/pipeline.yaml\n");
        log.push_str("-\t-\tassets/logo.png\n");
        log.push_str("200\t100\tCargo.lock\n");
        log.push_str("500\t0\tdist/bundle.js\n");
        log.push_str("10\t2\tevo/ideas/IDEA-009.md\n");
        log.push_str("30\t10\tsrc/deleted.rs\n");

        // Commit 2: second co-change of alpha + beta (with rename syntax -> beta.tsx) + metadata repeats.
        log.push_str(&format!("COMMIT:{}\n\n", now - 3 * day));
        log.push_str("20\t5\tsrc/alpha.rs\n");
        log.push_str("15\t3\tsrc/{old_beta.tsx => beta.tsx}\n");
        log.push_str("25\t5\tpackage.json\n");
        log.push_str("40\t0\tCHANGELOG.md\n");
        log.push_str("2\t1\t.gitignore\n");

        // Commit 3: ancient untouched source file + ancient metadata files (metadata must NOT enter forgotten tombs).
        log.push_str(&format!("COMMIT:{}\n\n", now - 250 * day));
        log.push_str("40\t0\tsrc/relic.ts\n");
        log.push_str("30\t0\t.gitignore\n");
        log.push_str("20\t0\tCHANGELOG.md\n");
        log.push_str("15\t0\tpackage.json\n");

        // Commit 4 & 5: two mega-commits touching 21 files each (must be skipped for co-change!).
        for offset in [5 * day, 6 * day] {
            log.push_str(&format!("COMMIT:{}\n\n", now - offset));
            for i in 0..21 {
                log.push_str(&format!("1\t1\tsrc/mega_{i}.rs\n"));
            }
        }

        let existing: HashSet<String> = {
            let mut set = HashSet::from([
                "src/alpha.rs".to_string(),
                "src/beta.tsx".to_string(),
                "src/relic.ts".to_string(),
                "package.json".to_string(),
                "CHANGELOG.md".to_string(),
                "Cargo.toml".to_string(),
                ".gitignore".to_string(),
                ".prettierrc".to_string(),
                "tsconfig.json".to_string(),
                "ci/pipeline.yaml".to_string(),
                "Cargo.lock".to_string(),
                "dist/bundle.js".to_string(),
                "evo/ideas/IDEA-009.md".to_string(),
            ]);
            for i in 0..21 {
                set.insert(format!("src/mega_{i}.rs"));
            }
            set
        };

        let result =
            build_archaeology_from_log(&log, Path::new("/repo"), now, |rel| existing.contains(rel));

        assert!(result.is_git_repo);
        assert_eq!(result.commits_scanned, 5);

        // Noise, metadata/config, and deleted files must not appear in hotspots.
        let hotspot_paths: Vec<&str> = result
            .hotspots
            .iter()
            .map(|h| h.relative_path.as_str())
            .collect();
        assert!(hotspot_paths.contains(&"src/alpha.rs"));
        assert!(hotspot_paths.contains(&"src/beta.tsx"));
        for excluded in [
            "package.json",
            "CHANGELOG.md",
            "Cargo.toml",
            ".gitignore",
            ".prettierrc",
            "tsconfig.json",
            "ci/pipeline.yaml",
            "Cargo.lock",
            "dist/bundle.js",
            "evo/ideas/IDEA-009.md",
            "src/deleted.rs",
            "assets/logo.png",
        ] {
            assert!(
                !hotspot_paths.contains(&excluded),
                "expected {excluded} to be excluded from hotspots"
            );
        }

        // Top hotspot should be alpha.rs (highest churn & commits), score 100.
        assert_eq!(result.hotspots[0].relative_path, "src/alpha.rs");
        assert_eq!(result.hotspots[0].commit_count, 2);
        assert_eq!(result.hotspots[0].lines_added, 32);
        assert_eq!(result.hotspots[0].lines_removed, 9);
        assert_eq!(result.hotspots[0].total_churn, 41);
        assert_eq!(result.hotspots[0].last_touched_days_ago, 1);
        assert_eq!(result.hotspots[0].danger_score, 100);
        assert!(!result.hotspots[0].boss_name.is_empty());

        // Only (src/alpha.rs, src/beta.tsx) should appear; mega-commit & metadata pairs must be excluded!
        assert_eq!(result.co_change_pairs.len(), 1);
        let pair = &result.co_change_pairs[0];
        assert_eq!(pair.file_a, "src/alpha.rs");
        assert_eq!(pair.file_b, "src/beta.tsx");
        assert_eq!(pair.co_commits, 2);
        assert!((pair.confidence - 1.0).abs() < 1e-5);

        // Oldest forgotten tomb must be src/relic.ts (250 days ago), never metadata files.
        let tomb_paths: Vec<&str> = result
            .forgotten_tombs
            .iter()
            .map(|h| h.relative_path.as_str())
            .collect();
        assert_eq!(result.forgotten_tombs[0].relative_path, "src/relic.ts");
        assert_eq!(result.forgotten_tombs[0].last_touched_days_ago, 250);
        assert!(!tomb_paths.contains(&"package.json"));
        assert!(!tomb_paths.contains(&"CHANGELOG.md"));
        assert!(!tomb_paths.contains(&".gitignore"));
    }

    #[test]
    fn analyzes_live_repo_wizard_fast_with_real_results() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("src-tauri has repo root parent")
            .to_path_buf();

        let result = analyze_repo_archaeology(&repo_root, Some(200)).expect("analysis succeeds");

        assert!(result.is_git_repo);
        assert!(result.commits_scanned > 0);
        assert!(!result.hotspots.is_empty());
        assert!(result.hotspots.len() <= MAX_HOTSPOTS);
        assert!(!result.co_change_pairs.is_empty());
        assert!(result.co_change_pairs.len() <= MAX_CO_CHANGE_PAIRS);
        assert!(!result.forgotten_tombs.is_empty());
        assert!(result.forgotten_tombs.len() <= MAX_FORGOTTEN_TOMBS);

        // Verify sorting invariants, source-only filter, and disk existence.
        for hotspot in &result.hotspots {
            assert!(hotspot.danger_score <= 100);
            assert!(Path::new(&hotspot.path).is_file());
            assert!(
                is_actionable_source_file(&hotspot.relative_path),
                "non-source file leaked into hotspots: {}",
                hotspot.relative_path
            );
        }
        for tomb in &result.forgotten_tombs {
            assert!(Path::new(&tomb.path).is_file());
            assert!(
                is_actionable_source_file(&tomb.relative_path),
                "non-source file leaked into forgotten_tombs: {}",
                tomb.relative_path
            );
        }
        for pair in &result.co_change_pairs {
            assert!(pair.co_commits >= MIN_CO_COMMITS);
            assert!(pair.confidence >= MIN_CO_CHANGE_CONFIDENCE && pair.confidence <= 1.0);
            assert!(is_actionable_source_file(&pair.file_a));
            assert!(is_actionable_source_file(&pair.file_b));
        }
    }

    #[test]
    fn non_git_tempdir_returns_gracefully() {
        let tmp = tempfile::tempdir().expect("tempdir created");
        let result = analyze_repo_archaeology(tmp.path(), None).expect("never errors on non-git");
        assert!(!result.is_git_repo);
        assert_eq!(result.commits_scanned, 0);
        assert!(result.hotspots.is_empty());
        assert!(result.co_change_pairs.is_empty());
        assert!(result.forgotten_tombs.is_empty());
    }
}
