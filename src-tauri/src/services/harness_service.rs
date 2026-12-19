//! Bounded, staged ACP edits shared by the desktop and the headless runner.
use super::{
    acp_service,
    context_graph_service::{
        estimate_tokens_smart, extract_defined_symbols, extract_focused_excerpt, is_test_path,
        pack_terminal_workspace, pack_with_limits, repo_overview, split_query_terms,
    },
    review_service,
};
use crate::core::{
    fs_utils,
    parser::{self, IntermediateOperation},
    patch_engine,
};
use crate::types::*;
use anyhow::{bail, ensure, Context, Result};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt::Write as _,
    fs,
    io::{ErrorKind, Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::{process::Command, time::timeout};

pub fn detect_verify_command(root_path: &Path) -> Option<String> {
    let exists = |name: &str| root_path.join(name).is_file();
    if exists("Cargo.toml") {
        return Some("cargo test".into());
    }
    if exists("src-tauri/Cargo.toml") {
        return Some("cargo test --manifest-path src-tauri/Cargo.toml".into());
    }
    if let Ok(bytes) = fs::read(root_path.join("package.json")) {
        if let Ok(pkg) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            let has = |name: &str| {
                pkg["scripts"][name]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
            };
            if has("check:web") && has("test:ui") {
                return Some("pnpm check:web && pnpm test:ui".into());
            }
            if has("test") {
                return Some("npm test".into());
            }
        }
    }
    if exists("tsconfig.json") {
        return Some("npx tsc --noEmit".into());
    }
    let has_test = |ext: &str| {
        fs::read_dir(root_path.join("tests"))
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.path().extension().is_some_and(|x| x == ext) && e.path().is_file())
    };
    if has_test("ts") {
        return Some("node --test tests/*.test.ts".into());
    }
    if has_test("py") || exists("pyproject.toml") {
        return Some("python3 -m unittest discover -s tests".into());
    }
    None
}

fn shell_path(name: &str) -> String {
    let name = if name.starts_with('-') {
        format!("./{name}")
    } else {
        name.to_owned()
    };
    format!("'{}'", name.replace('\'', "'\\''"))
}

/// Restrict automatic Python verification to public tests related to edited
/// modules. No matches means syntax checking only, never whole-suite discovery.
pub fn build_targeted_verify_command(
    root_path: &Path,
    touched_files: &[String],
    prompt: &str,
) -> Option<String> {
    let python_files: Vec<_> = touched_files
        .iter()
        .filter(|name| {
            name.ends_with(".py") && checked_path(root_path, name).is_ok_and(|p| p.is_file())
        })
        .collect();
    if python_files.is_empty() {
        return None;
    }

    let available = |name: &str| acp_service::find_executable(name).is_some();
    let python = if root_path.join(".venv/bin/python").is_file() {
        ".venv/bin/python"
    } else if available("python3") {
        "python3"
    } else {
        "python"
    };
    let args = python_files
        .iter()
        .map(|name| shell_path(name))
        .collect::<Vec<_>>()
        .join(" ");
    let mut cmd = format!("{python} -m py_compile {args}");
    let mut stems = BTreeSet::new();
    let mut symbols = BTreeSet::new();
    for file in python_files {
        let path = Path::new(file);
        let stem = path.file_stem()?.to_str()?;
        let stem = if stem == "__init__" {
            path.parent()?
                .file_name()
                .and_then(|p| p.to_str())
                .unwrap_or(stem)
        } else {
            stem
        };
        stems.insert(stem);
        if let Ok(content) = fs::read_to_string(root_path.join(file)) {
            for symbol in extract_defined_symbols(&content, "py") {
                if symbol.len() >= 3 && !symbol.starts_with("__") {
                    symbols.insert(symbol);
                }
            }
        }
    }

    let mut tests: Vec<(std::cmp::Reverse<usize>, String)> = Vec::new();
    let mut walker = ignore::WalkBuilder::new(root_path);
    let _ = walker.add_custom_ignore_patterns(&IgnoreSettings::default().custom_ignore_patterns);
    for entry in walker.build().flatten() {
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(root_path) else {
            continue;
        };
        let Some(name) = relative.to_str() else {
            continue;
        };
        let in_test_dir = relative.parent().is_some_and(|dir| {
            dir.iter()
                .any(|component| component.to_str().is_some_and(|s| s.starts_with("test")))
        });
        if !name.ends_with(".py")
            || (!is_test_path(name) && !in_test_dir)
            || name.ends_with("/__init__.py")
            || name.ends_with("conftest.py")
            || name.split('/').any(|part| part == "fixtures")
        {
            continue;
        }
        let Some(test) = relative.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let exact = test
            .strip_prefix("test_")
            .or_else(|| test.strip_suffix("_test"))
            .is_some_and(|stem| stems.contains(stem));
        let mut score = if exact { 100 } else { 0 };
        if let Ok(content) = fs::read_to_string(entry.path()) {
            let words: BTreeSet<_> = content
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .collect();
            if stems.iter().any(|stem| words.contains(stem)) {
                score += 20;
            }
            for &word in &words {
                if symbols.contains(word) {
                    score += if prompt.contains(word) { 25 } else { 1 };
                }
            }
        }
        if score > 0 {
            tests.push((std::cmp::Reverse(score), name.to_owned()));
        }
    }
    tests.sort_unstable();
    if !tests.is_empty() {
        let pytest = if root_path.join(".venv/bin/pytest").is_file() {
            ".venv/bin/pytest".to_owned()
        } else if available("pytest") {
            "pytest".to_owned()
        } else {
            format!("{python} -m pytest")
        };
        let prefix = if root_path.join("src").is_dir() {
            ".:src"
        } else {
            "."
        };
        let _ = write!(
            cmd,
            " && PYTHONPATH=\"{prefix}:$PYTHONPATH\" {pytest} -q --tb=short --maxfail=5"
        );
        for (_, test) in tests.iter().take(6) {
            let _ = write!(cmd, " {}", shell_path(test));
        }
    }
    Some(cmd)
}

fn has_colon_digit(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes
        .windows(2)
        .any(|w| w[0] == b':' && w[1].is_ascii_digit())
}

fn has_ts_error_code(s: &str) -> bool {
    let bytes = s.as_bytes();
    s.match_indices("TS").any(|(j, _)| {
        let prev_ok = j == 0 || !bytes[j - 1].is_ascii_alphanumeric();
        prev_ok && bytes.get(j + 2).is_some_and(u8::is_ascii_digit)
    })
}

fn has_file_line_location(line: &str) -> bool {
    let t = line.trim_start();
    if (t.starts_with("File \"") && t.contains("\", line "))
        || (t.starts_with("--> ") && has_colon_digit(t))
        || (t.starts_with("❯ ") && has_colon_digit(t))
        || (t.starts_with("at ") && has_colon_digit(t))
    {
        return true;
    }
    const EXTS: &[&str] = &[
        ".py", ".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".c", ".cc", ".cpp",
        ".cxx", ".h", ".hpp", ".java", ".kt", ".rb", ".php", ".swift", ".cs",
    ];
    let bytes = t.as_bytes();
    for ext in EXTS {
        for (idx, _) in t.match_indices(ext) {
            let after = idx + ext.len();
            if bytes.get(after) == Some(&b':')
                && bytes.get(after + 1).is_some_and(u8::is_ascii_digit)
            {
                return true;
            }
            // TypeScript compiler format: `src/x.ts(7,2): error TS2322`
            if bytes.get(after) == Some(&b'(')
                && bytes.get(after + 1).is_some_and(u8::is_ascii_digit)
            {
                let rest = &t[after + 1..];
                if let Some(close) = rest.find(')') {
                    let inner = &rest[..close];
                    if inner.split_once(',').is_some_and(|(a, b)| {
                        !a.is_empty()
                            && !b.is_empty()
                            && a.bytes().all(|c| c.is_ascii_digit())
                            && b.bytes().all(|c| c.is_ascii_digit())
                    }) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn is_caret_or_gutter_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return false;
    }
    if t.contains('^')
        && t.chars()
            .all(|c| matches!(c, ' ' | '\t' | '^' | '~' | '|' | '-' | '+'))
    {
        return true;
    }
    t.starts_with("| ")
        && (t.contains('^')
            || t.contains("expected ")
            || t.contains("found ")
            || t.contains("help:"))
}

fn is_companion_detail_line(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("Expected")
        || t.starts_with("Received")
        || t.starts_with("- Expected")
        || t.starts_with("+ Received")
        || t.starts_with("expected ")
        || t.starts_with("found ")
        || (t.contains("expected ") && t.contains("found "))
        || t.starts_with("left:")
        || t.starts_with("right:")
        || t.starts_with("actual:")
        || t.starts_with("expected:")
        || t.starts_with("note:")
        || t.starts_with("help:")
        || is_caret_or_gutter_line(t)
}

fn is_root_error_detail_line(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("Traceback")
        || t.starts_with("E ")
        || t == "E"
        || t.starts_with("> ")
        || t.starts_with("assert ")
        || (t.contains("assertion") && t.contains("failed"))
        || t.contains("panicked at")
        || t.starts_with("error[")
        || t.starts_with("error:")
        || t.contains(": error:")
        || t.contains(": fatal error:")
        || t.contains("Error:")
        || t.contains("Exception:")
        || t.contains("AssertionError")
        || t.contains("SyntaxError")
        || t.contains("expect(")
        || has_ts_error_code(t)
}

fn is_failure_header_line(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("FAIL ")
        || t == "FAIL"
        || t.starts_with("FAIL:")
        || t.starts_with("FAILED")
        || t.starts_with("--- FAIL:")
        || t.starts_with("● ")
        || t.starts_with("ERROR")
        || t.starts_with("not ok")
        || (t.starts_with("___") && t.ends_with("___") && t.len() >= 6)
        || (t.starts_with("===") && t.ends_with("===") && t.len() >= 6)
        || (t.starts_with("test ") && t.ends_with("... FAILED"))
}

fn is_failure_signal_line(line: &str) -> bool {
    is_root_error_detail_line(line)
        || has_file_line_location(line)
        || is_companion_detail_line(line)
        || is_failure_header_line(line)
}

fn clip_utf8_bytes(line: &str, max_chars: usize, max_bytes: usize, suffix: &str) -> String {
    if line.chars().count() <= max_chars && line.len() <= max_bytes {
        return line.to_owned();
    }
    if max_bytes <= suffix.len() {
        let mut end = 0;
        for (idx, ch) in line.char_indices() {
            if idx + ch.len_utf8() > max_bytes {
                break;
            }
            end = idx + ch.len_utf8();
        }
        return line[..end].to_owned();
    }
    let content_byte_limit = max_bytes - suffix.len();
    let mut end = 0;
    for (count, (idx, ch)) in line.char_indices().enumerate() {
        if count >= max_chars || idx + ch.len_utf8() > content_byte_limit {
            break;
        }
        end = idx + ch.len_utf8();
    }
    let mut out = String::with_capacity(end + suffix.len());
    out.push_str(&line[..end]);
    out.push_str(suffix);
    out
}

fn compact_diagnostic(output: &str) -> String {
    const MAX_LINES: usize = 45;
    let lines: Vec<_> = output.lines().collect();
    let mut indices = BTreeSet::new();
    if lines.len() <= MAX_LINES {
        indices.extend(0..lines.len());
    } else {
        let tail = lines.len().saturating_sub(8);
        indices.extend(tail..lines.len());
        let primary: Vec<_> = (0..tail)
            .filter(|&i| is_root_error_detail_line(lines[i]) || has_file_line_location(lines[i]))
            .collect();
        for &i in &primary {
            if indices.len() >= MAX_LINES {
                break;
            }
            indices.insert(i);
        }
        let secondary: Vec<_> = (0..tail)
            .filter(|&i| is_companion_detail_line(lines[i]) || is_failure_header_line(lines[i]))
            .collect();
        for &i in &secondary {
            if indices.len() >= MAX_LINES {
                break;
            }
            indices.insert(i);
        }
        for i in primary.into_iter().chain(secondary) {
            for j in i.saturating_sub(1)..=(i + 4).min(lines.len() - 1) {
                if indices.len() < MAX_LINES {
                    indices.insert(j);
                }
            }
        }
        for i in (0..lines.len()).rev() {
            if indices.len() == MAX_LINES {
                break;
            }
            indices.insert(i);
        }
    }
    indices
        .into_iter()
        .map(|i| clip_utf8_bytes(lines[i], 1024, 1024, "…"))
        .collect::<Vec<_>>()
        .join("\n")
}

pub async fn run_verify_command(
    root_path: &Path,
    cmd: &str,
    timeout_secs: u64,
) -> Result<VerifyCheckResult> {
    run_shell_command(root_path, cmd, timeout_secs, false).await
}

async fn run_shell_command(
    root_path: &Path,
    cmd: &str,
    timeout_secs: u64,
    terminal_mode: bool,
) -> Result<VerifyCheckResult> {
    run_shell_command_detailed(root_path, cmd, timeout_secs, terminal_mode)
        .await
        .map(|(check, _)| check)
}

async fn run_shell_command_detailed(
    root_path: &Path,
    cmd: &str,
    timeout_secs: u64,
    terminal_mode: bool,
) -> Result<(VerifyCheckResult, bool)> {
    ensure!(!cmd.trim().is_empty(), "Verification command is empty");
    let start = Instant::now();
    // A shared descriptor preserves stdout/stderr ordering and avoids waiting
    // on a pipe inherited by a background process after the shell exits.
    let mut output = tempfile::tempfile()?;
    let shell = if Path::new("/bin/bash").is_file() {
        "/bin/bash"
    } else {
        "/bin/sh"
    };
    let mut command = Command::new(shell);
    if !terminal_mode {
        command.env("PATH", acp_service::build_enriched_path());
    }
    command
        .arg("-c")
        .arg(cmd)
        .current_dir(root_path)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output.try_clone()?)
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().context("Unable to start verification")?;
    let status = match timeout(Duration::from_secs(timeout_secs), child.wait()).await {
        Ok(status) => Some(status?),
        Err(_) => {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                // Kill the entire process group, including grandchildren running tests.
                // Call POSIX kill(-pgid, SIGKILL) directly so `/bin/kill -9 -<pid>` flag parsing
                // (e.g. procps-ng without `--` interpreting `-10` as a broadcast kill) can never
                // kill unrelated processes or container PID 1, nor silently ignore large PIDs.
                if let Ok(pgid) = i32::try_from(pid) {
                    if pgid > 1 {
                        extern "C" {
                            fn kill(pid: i32, sig: i32) -> i32;
                        }
                        // SAFETY: `pgid > 1` guarantees `-pgid < -1`, targeting only the child's
                        // own process group created via `command.process_group(0)`.
                        unsafe {
                            let _ = kill(-pgid, 9);
                        }
                    }
                }
            }
            let _ = child.kill().await;
            None
        }
    };
    let timed_out = status.is_none();
    output.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    output.read_to_end(&mut bytes)?;
    let mut raw_output = String::from_utf8_lossy(&bytes).into_owned();
    if timed_out {
        let _ = writeln!(raw_output, "\nVerification timed out after {timeout_secs}s");
    }
    let passed = status.is_some_and(|s| s.success());
    let exit_code = status.and_then(|s| s.code());
    if !passed && raw_output.trim().is_empty() {
        raw_output = format!("Verification failed ({})", status.unwrap());
    }
    Ok((
        VerifyCheckResult {
            passed,
            exit_code,
            elapsed_ms: start.elapsed().as_millis() as u64,
            compact_diagnostic: compact_diagnostic(&raw_output),
            raw_output,
        },
        timed_out,
    ))
}

const EDIT_RULES: &str = r#"Address EVERY requirement and sub-issue. Edit production source only; strictly respect any declared Editable root, and never change tests, fixtures, or reproduction scripts to force a pass.
Output ONLY fenced edit blocks with repo-relative paths. No commentary.
Lines in <file mode="excerpt"> are verbatim. Use unique contiguous lines directly in SEARCH/REPLACE. Never copy `--- lines A-B ---` headers or omission markers, and never cross a gap. Skeletons show structure only.
MODIFY <relative_path>
```
<<<<<<< SEARCH
old lines
=======
new lines
>>>>>>> REPLACE
```
Use REWRITE only for complete files under 120 lines or CREATE for new files, followed by a fenced complete file."#;

fn append_file(out: &mut String, path: &str, mode: &str, content: &str) {
    let path = path
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;");
    let _ = writeln!(
        out,
        "<file path=\"{path}\" mode=\"{mode}\">\n{content}\n</file>"
    );
}

pub fn build_harness_prompt(
    prompt: &str,
    packed: &HarnessPackResult,
    verify_cmd: Option<&str>,
) -> String {
    let mut out = format!("Task: {prompt}\n");
    if let Some(cmd) = verify_cmd {
        let _ = writeln!(out, "Will verify with: {cmd}");
    }
    out.push_str("File map:\n");
    for file in &packed.files {
        let _ = writeln!(out, "- {}", file.info.path);
    }
    for f in &packed.files {
        let mode = match f.info.mode {
            HarnessFileMode::Full => "full",
            HarnessFileMode::Excerpt => "excerpt",
            HarnessFileMode::Skeleton => "skeleton",
        };
        append_file(&mut out, &f.info.path, mode, &f.content);
    }
    out.push_str(EDIT_RULES);
    out
}

/// Parse common traceback and compiler locations without following links or
/// interpreting arbitrary absolute paths as workspace paths.
pub fn extract_diagnostic_file_refs(root: &Path, diagnostic: &str) -> BTreeMap<String, Vec<usize>> {
    let mut refs: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut record = |raw: &str, number: &str| {
        let Some(line) = number
            .split(|c: char| !c.is_ascii_digit())
            .next()
            .and_then(|s| s.parse::<usize>().ok())
        else {
            return;
        };
        if line == 0 {
            return;
        }
        let raw = raw
            .trim()
            .trim_start_matches("file://")
            .trim_start_matches("./");
        let path = Path::new(raw);
        let relative = path
            .strip_prefix(root)
            .or_else(|_| path.strip_prefix("/app"))
            .unwrap_or(path);
        let Some(name) = relative.to_str() else {
            return;
        };
        if checked_path(root, name).is_ok_and(|p| p.is_file()) {
            refs.entry(name.to_owned()).or_default().push(line);
        }
    };
    for line in diagnostic.lines() {
        if let Some((_, frame)) = line.split_once("File \"") {
            if let Some((name, number)) = frame.split_once("\", line ") {
                record(name, number);
            }
        }
        for (colon, _) in line.match_indices(':') {
            let number = &line[colon + 1..];
            if !number.starts_with(|c: char| c.is_ascii_digit()) {
                continue;
            }
            let prefix = &line[..colon];
            let path = if let Some(start) = prefix.rfind(root.to_string_lossy().as_ref()) {
                &prefix[start..]
            } else {
                prefix
                    .rsplit([' ', '\t', '(', '"', '\''])
                    .next()
                    .unwrap_or_default()
            };
            let path = path.trim_start_matches("file://");
            if path.contains('.') && !path.contains(':') {
                record(path, number);
            }
        }
    }
    for lines in refs.values_mut() {
        lines.sort_unstable();
        lines.dedup();
    }
    refs
}

pub fn build_repair_prompt(
    original_task: &str,
    prior_response: &str,
    failure_stage: &str,
    diagnostic: &str,
    touched_files_snapshot: &[(String, String)],
) -> String {
    repair_context(
        original_task,
        prior_response,
        failure_stage,
        diagnostic,
        touched_files_snapshot,
        &BTreeMap::new(),
    )
}

fn repair_context(
    task: &str,
    prior_response: &str,
    stage: &str,
    diagnostic: &str,
    files: &[(String, String)],
    refs: &BTreeMap<String, Vec<usize>>,
) -> String {
    let mut out = format!(
        "Task: {task}\n{stage} failed:\n{}\nFix against current files:\n",
        compact_diagnostic(diagnostic)
    );
    let terms = split_query_terms(task);
    let prior = parser::parse(prior_response).unwrap_or_default();
    let mut budget = 10_000usize;
    let limit = if stage == "apply" { 4000 } else { 2800 };
    let sizes: Vec<_> = files
        .iter()
        .map(|(_, text)| estimate_tokens_smart(text))
        .collect();
    let mut pending: usize = sizes.iter().map(|s| (*s).min(limit)).sum();
    for (i, (path, content)) in files.iter().enumerate() {
        if budget == 0 {
            break;
        }
        let cap = if pending <= budget {
            budget.min(limit)
        } else {
            budget / (files.len() - i)
        };
        pending -= sizes[i].min(limit);
        if sizes[i] <= cap {
            append_file(&mut out, path, "full", content);
            budget -= sizes[i];
            continue;
        }
        let mut focus = refs.get(path).cloned().unwrap_or_default();
        // A failed SEARCH often still contains a unique signature or context
        // line. On a successful apply the replacement is the current text.
        for op in &prior {
            let IntermediateOperation::Modify {
                file_path, hunks, ..
            } = op
            else {
                continue;
            };
            if file_path != path {
                continue;
            }
            for hunk in hunks {
                let needle = if stage == "apply" {
                    hunk.search.clone()
                } else {
                    hunk.replace_lines.join("\n")
                };
                if let Some(pos) = content.find(&needle).filter(|_| !needle.is_empty()) {
                    focus.push(content[..pos].bytes().filter(|&b| b == b'\n').count() + 1);
                } else if let Some(pos) = needle
                    .lines()
                    .map(str::trim)
                    .filter(|s| s.len() >= 5)
                    .find_map(|s| content.find(s))
                {
                    focus.push(content[..pos].bytes().filter(|&b| b == b'\n').count() + 1);
                } else if let Some(hint) = hunk.line_hint {
                    focus.push(hint);
                }
            }
        }
        let excerpt = extract_focused_excerpt(path, content, &focus, &terms, cap);
        if !excerpt.is_empty() {
            budget = budget.saturating_sub(estimate_tokens_smart(&excerpt));
            append_file(&mut out, path, "excerpt", &excerpt);
        }
    }
    out.push_str(EDIT_RULES);
    out
}

// Validate before review_service can read a model-supplied path. Reject links,
// aliases and special files even for paths whose final component is missing.
fn checked_path(root: &Path, name: &str) -> Result<PathBuf> {
    checked_entry(root, name, false)
}

fn checked_entry(root: &Path, name: &str, allow_dir: bool) -> Result<PathBuf> {
    ensure!(
        !name.contains(['\\', '\0', '\n', '\r'])
            && name.split('/').all(|s| !s.is_empty()
                && !matches!(s, "." | "..")
                && !s.eq_ignore_ascii_case(".git")),
        "Invalid edit path: {name:?}"
    );
    let mut full = root.to_owned();
    for part in Path::new(name).components() {
        let Component::Normal(segment) = part else {
            bail!("Expected relative path: {name}")
        };
        full.push(segment);
        match fs::symlink_metadata(&full) {
            Ok(meta) => {
                ensure!(
                    meta.is_file() || meta.is_dir(),
                    "Not a regular path: {name}"
                );
                #[cfg(unix)]
                if meta.is_file() {
                    use std::os::unix::fs::MetadataExt;
                    ensure!(meta.nlink() == 1, "Hard-linked file: {name}");
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        }
    }
    let path = root.join(name);
    ensure!(allow_dir || !path.is_dir(), "Expected a file: {name}");
    Ok(path)
}

fn check_editable_root(path: &str, editable_root: Option<&str>) -> std::result::Result<(), String> {
    let Some(prefix) = normalize_editable_root(editable_root) else {
        return Ok(());
    };
    let required = format!("{prefix}/");
    if path.starts_with(&required) {
        Ok(())
    } else {
        Err(format!(
            "ERROR: edits are restricted to `{prefix}/`; do not modify `{path}`."
        ))
    }
}

fn read_target(root: &Path, name: &str) -> Result<Option<String>> {
    match fs::read_to_string(checked_path(root, name)?) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("Cannot read {name}")),
    }
}

struct Edit {
    name: String,
    before: Option<String>,
    after: Option<String>,
    permissions: Option<fs::Permissions>,
    in_place_attempted: bool,
}

// Stage rewrites on the same filesystem: a failed write cannot truncate the
// original, and readers only see complete versions of the file. When the parent
// directory is read-only (e.g. 0555) but the target file is writable, fall back
// to an in-place write after verifying the preimage. `in_place_touched` is set
// BEFORE attempting the in-place write so a partial/short write still enters rollback.
async fn replace_contents_bytes_with_writer<F>(
    root: &Path,
    name: &str,
    expected_old: &[u8],
    new_bytes: &[u8],
    in_place_touched: &mut bool,
    in_place_writer: F,
) -> Result<()>
where
    F: FnOnce(&Path, &[u8]) -> std::io::Result<()>,
{
    let path = checked_path(root, name)?;
    let permissions = fs::metadata(&path)?.permissions();
    ensure!(!permissions.readonly(), "Read-only target: {name}");
    let parent = path.parent().context("Missing parent")?;
    match tempfile::NamedTempFile::new_in(parent) {
        Ok(temp) => {
            tokio::fs::write(temp.path(), new_bytes).await?;
            temp.as_file().set_permissions(permissions)?;
            let current = fs::read(&path).with_context(|| format!("Cannot read {name}"))?;
            ensure!(
                current.as_slice() == expected_old,
                "{name} changed during staging"
            );
            temp.persist(path)?;
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
            let current = fs::read(&path).with_context(|| format!("Cannot read {name}"))?;
            ensure!(
                current.as_slice() == expected_old,
                "{name} changed during staging"
            );
            *in_place_touched = true;
            in_place_writer(&path, new_bytes)?;
            Ok(())
        }
        Err(err) => Err(err.into()),
    }
}

async fn replace_contents_bytes(
    root: &Path,
    name: &str,
    expected_old: &[u8],
    new_bytes: &[u8],
) -> Result<()> {
    let mut touched = false;
    replace_contents_bytes_with_writer(root, name, expected_old, new_bytes, &mut touched, |p, b| {
        fs::write(p, b)
    })
    .await
}

struct Checkpoint {
    backup_id: String,
    edits: Vec<Edit>,
    applied: usize,
    new_dirs: BTreeSet<PathBuf>,
}

impl Checkpoint {
    async fn prepare(
        root: &Path,
        response: &str,
        touched: &mut BTreeSet<String>,
        editable_root: Option<&str>,
    ) -> Result<(Self, Vec<ChangeOperation>)> {
        let parsed = parser::parse(response)?;
        ensure!(
            !parsed.is_empty(),
            "No edits parsed. Include the command line and fenced edit block."
        );
        let mut before = BTreeMap::new();
        for op in &parsed {
            let paths: &[&str] = match op {
                IntermediateOperation::Modify { file_path, .. }
                | IntermediateOperation::Rewrite { file_path, .. }
                | IntermediateOperation::Delete { file_path, .. } => &[file_path],
                IntermediateOperation::Move { from_path, to_path } => &[from_path, to_path],
            };
            for path in paths {
                checked_path(root, path)?;
                if let Err(msg) = check_editable_root(path, editable_root) {
                    bail!("{msg}");
                }
                let text = read_target(root, path)?;
                touched.insert(path.to_string());
                before.insert(path.to_string(), text);
            }
        }
        let mut operations =
            review_service::process_markdown_changes(response, &root.to_string_lossy()).await?;
        ensure!(!operations.is_empty(), "No operations in proposal");
        for op in &operations {
            let paths: &[&str] = match op {
                ChangeOperation::Modify { file_path, .. }
                | ChangeOperation::Rewrite { file_path, .. }
                | ChangeOperation::Delete { file_path, .. } => &[file_path],
                ChangeOperation::Move { from_path, to_path } => &[from_path, to_path],
            };
            for path in paths {
                if let Err(msg) = check_editable_root(path, editable_root) {
                    bail!("{msg}");
                }
            }
        }
        let mut edits = Vec::new();
        let mut new_dirs = BTreeSet::new();
        let mut add = |name: &str, after: Option<String>| -> Result<()> {
            let original = before
                .remove(name)
                .with_context(|| format!("Conflicting operations on {name}"))?;
            let path = root.join(name);
            for dir in path.ancestors().skip(1).take_while(|p| !p.exists()) {
                new_dirs.insert(dir.to_owned());
            }
            let permissions = if original.is_some() {
                Some(fs::metadata(path)?.permissions())
            } else {
                None
            };
            edits.push(Edit {
                name: name.into(),
                before: original,
                after,
                permissions,
                in_place_attempted: false,
            });
            Ok(())
        };
        for op in &mut operations {
            match op {
                ChangeOperation::Modify {
                    file_path,
                    content,
                    is_new_file,
                    ..
                }
                | ChangeOperation::Rewrite {
                    file_path,
                    content,
                    is_new_file,
                    ..
                } => {
                    if *is_new_file {
                        ensure!(
                            !root.join(&*file_path).exists(),
                            "Cannot create '{file_path}': file already exists"
                        );
                    }
                    add(file_path, Some(content.clone()))?;
                    if let ChangeOperation::Rewrite {
                        require_absent,
                        is_new_file: true,
                        ..
                    } = op
                    {
                        *require_absent = true;
                    }
                }
                ChangeOperation::Delete {
                    file_path,
                    expected_content,
                } => {
                    *expected_content = read_target(root, file_path)?;
                    add(file_path, None)?;
                }
                ChangeOperation::Move { from_path, to_path } => {
                    ensure!(
                        !root.join(&*to_path).exists(),
                        "Move destination exists: {to_path}"
                    );
                    let source = read_target(root, from_path)?.context("Move source missing")?;
                    add(to_path, Some(source))?;
                    add(from_path, None)?;
                }
            }
        }
        let paths = edits.iter().map(|e| PathBuf::from(&e.name)).collect();
        let backup_id = review_service::backup_files(root, paths).await?;
        Ok((
            Self {
                backup_id,
                edits,
                applied: 0,
                new_dirs,
            },
            operations,
        ))
    }

    async fn apply(&mut self, root: &Path) -> Result<()> {
        self.apply_with_in_place_writer(root, |path, bytes| fs::write(path, bytes))
            .await
    }

    async fn apply_with_in_place_writer<F>(&mut self, root: &Path, mut writer: F) -> Result<()>
    where
        F: FnMut(&Path, &[u8]) -> std::io::Result<()>,
    {
        for idx in 0..self.edits.len() {
            let name = self.edits[idx].name.clone();
            let before = self.edits[idx].before.clone();
            let after = self.edits[idx].after.clone();
            let path = root.join(&name);
            ensure!(
                read_target(root, &name)? == before,
                "{name} changed during review"
            );
            match (before.as_deref(), after.as_deref()) {
                (None, Some(new)) => fs_utils::create_file_exclusive(&path, new).await?,
                (Some(old), Some(new)) => {
                    let mut in_place_touched = false;
                    let res = replace_contents_bytes_with_writer(
                        root,
                        &name,
                        old.as_bytes(),
                        new.as_bytes(),
                        &mut in_place_touched,
                        |p, b| writer(p, b),
                    )
                    .await;
                    if in_place_touched {
                        self.edits[idx].in_place_attempted = true;
                        self.applied = self.applied.max(idx + 1);
                    }
                    res?;
                }
                (Some(old), None) => fs_utils::delete_file_if_matches(&path, Some(old)).await?,
                (None, None) => bail!("Missing delete target: {name}"),
            }
            self.applied = self.applied.max(idx + 1);
        }
        Ok(())
    }

    async fn restore(&self, root: &Path, edit: &Edit) -> Result<()> {
        let path = checked_path(root, &edit.name)?;
        let current_bytes = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e).with_context(|| format!("Cannot read {}", edit.name)),
        };
        if current_bytes.as_deref() == edit.before.as_deref().map(str::as_bytes) {
            return Ok(());
        }
        let matches_expected_after =
            current_bytes.as_deref() == edit.after.as_deref().map(str::as_bytes);
        let matches_in_place_short_write = edit.in_place_attempted
            && edit.after.as_deref().is_some_and(|after| {
                current_bytes
                    .as_deref()
                    .is_some_and(|cur| after.as_bytes().starts_with(cur))
            });
        ensure!(
            matches_expected_after || matches_in_place_short_write,
            "{} changed externally or has unconfirmed partial state during the run",
            edit.name
        );
        if let Some(perms) = &edit.permissions {
            let original =
                fs_utils::read_file_from_backup(&self.backup_id, Path::new(&edit.name)).await?;
            if let Some(old_bytes) = current_bytes {
                replace_contents_bytes(root, &edit.name, &old_bytes, original.as_bytes()).await?;
            } else {
                fs_utils::create_file_exclusive(&path, &original).await?;
            }
            if fs::metadata(&path)?.permissions() != *perms {
                fs::set_permissions(&path, perms.clone())?;
            }
        } else {
            fs_utils::delete_file_if_matches(&path, edit.after.as_deref()).await?;
        }
        Ok(())
    }

    async fn finish(&self, root: &Path, rollback: bool) -> Result<()> {
        if rollback {
            let mut errors = Vec::new();
            for edit in self.edits[..self.applied].iter().rev() {
                if let Err(error) = self.restore(root, edit).await {
                    errors.push(format!("{}: {error:#}", edit.name));
                }
            }
            for dir in self.new_dirs.iter().rev() {
                // Only remove directories created by the patch if still empty.
                let _ = fs::remove_dir(dir);
            }
            ensure!(
                errors.is_empty(),
                "Rollback incomplete, retained backup {}: {}",
                self.backup_id,
                errors.join(", ")
            );
        }
        fs_utils::delete_backup(&self.backup_id).await
    }
}

#[derive(Default)]
struct Transaction {
    turns: Vec<Checkpoint>,
    touched: BTreeSet<String>,
}

impl Transaction {
    async fn finish(self, root: &Path, keep: bool) -> Result<()> {
        let mut errors = Vec::new();
        for turn in self.turns.iter().rev() {
            if let Err(err) = turn.finish(root, !keep).await {
                errors.push(format!("{err:#}"));
            }
        }
        ensure!(errors.is_empty(), "{}", errors.join("\n"));
        Ok(())
    }

    fn repair_prompt(
        &self,
        root: &Path,
        task: &str,
        prior: &str,
        stage: &str,
        diagnostic: &str,
    ) -> String {
        let mut refs = extract_diagnostic_file_refs(root, diagnostic);
        let snapshot: Vec<_> = self
            .touched
            .iter()
            .chain(refs.keys().filter(|path| !self.touched.contains(*path)))
            .filter_map(|name| {
                let content = read_target(root, name).ok()??;
                Some((name.clone(), content))
            })
            .collect();
        for checkpoint in &self.turns {
            for edit in &checkpoint.edits {
                if let (Some(before), Some(after)) = (&edit.before, &edit.after) {
                    let common = before
                        .lines()
                        .zip(after.lines())
                        .take_while(|(a, b)| a == b)
                        .count();
                    refs.entry(edit.name.clone()).or_default().push(common + 1);
                }
            }
        }
        repair_context(task, prior, stage, diagnostic, &snapshot, &refs)
    }

    // Re-evaluate all successful turns on the original preimages. A standalone
    // turn-two diff would otherwise omit changes, or target stale search text.
    async fn replay(&self, markdown: &str) -> Result<Vec<ChangeOperation>> {
        let baseline = tempfile::tempdir()?;
        let mut final_state = BTreeMap::new();
        for turn in &self.turns {
            for edit in &turn.edits {
                if final_state.insert(&edit.name, &edit.after).is_none() {
                    if let Some(original) = &edit.before {
                        fs_utils::create_file_exclusive(
                            &baseline.path().join(&edit.name),
                            original,
                        )
                        .await?;
                    }
                }
            }
        }
        let mut operations =
            review_service::process_markdown_changes(markdown, &baseline.path().to_string_lossy())
                .await?;
        for op in &mut operations {
            match op {
                ChangeOperation::Modify {
                    file_path, content, ..
                }
                | ChangeOperation::Rewrite {
                    file_path, content, ..
                } => {
                    ensure!(
                        final_state.remove(file_path).and_then(|x| x.as_ref()) == Some(content),
                        "Combined edit does not reproduce {file_path}"
                    );
                    if let ChangeOperation::Rewrite {
                        require_absent,
                        is_new_file: true,
                        ..
                    } = op
                    {
                        *require_absent = true;
                    }
                }
                ChangeOperation::Delete { file_path, .. } => {
                    ensure!(
                        matches!(final_state.remove(file_path), Some(None)),
                        "Conflicting delete for {file_path}"
                    );
                }
                ChangeOperation::Move { from_path, to_path } => {
                    ensure!(
                        matches!(final_state.remove(from_path), Some(None))
                            && final_state.remove(to_path)
                                == Some(&read_target(baseline.path(), from_path)?),
                        "Conflicting move from {from_path} to {to_path}"
                    );
                }
            }
        }
        ensure!(
            final_state.is_empty(),
            "Combined edits omitted a touched file"
        );
        Ok(operations)
    }
}

// Plain HTTP for a local Responses broker. Keep this path independent of
// desktop webviews, external agents and platform TLS libraries.
mod responses {
    use super::*;
    use serde_json::{json, Value};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpStream;

    #[derive(Debug, thiserror::Error)]
    #[error("Responses broker returned HTTP 429")]
    struct RateLimited;

    fn usage(raw: &Value) -> HarnessUsage {
        let count = |key: &str, nested: &str| {
            raw[key]
                .as_u64()
                .or_else(|| raw.pointer(nested).and_then(Value::as_u64))
                .unwrap_or(0) as usize
        };
        HarnessUsage {
            input_tokens: count("input_tokens", ""),
            cached_input_tokens: count(
                "cached_input_tokens",
                "/input_tokens_details/cached_tokens",
            ),
            cache_write_input_tokens: count(
                "cache_write_input_tokens",
                "/input_tokens_details/cache_write_tokens",
            ),
            output_tokens: count("output_tokens", ""),
            reasoning_output_tokens: count(
                "reasoning_output_tokens",
                "/output_tokens_details/reasoning_tokens",
            ),
            total_tokens: count("total_tokens", ""),
        }
    }

    /// A model-emitted function call, stripped of provider item IDs.
    #[derive(Debug, Clone, Default, PartialEq)]
    pub(super) struct FunctionCall {
        pub call_id: String,
        pub name: String,
        pub arguments: String,
    }

    #[derive(Debug, Clone, PartialEq)]
    pub(super) enum OutputItem {
        Message(String),
        Call(FunctionCall),
        Reasoning {
            encrypted_content: String,
            summary: Value,
        },
    }

    #[derive(Debug, Default)]
    pub(super) struct Reply {
        pub text: String,
        pub items: Vec<OutputItem>,
    }

    impl Reply {
        pub fn calls(&self) -> impl Iterator<Item = &FunctionCall> {
            self.items.iter().filter_map(|item| match item {
                OutputItem::Call(call) => Some(call),
                OutputItem::Message(_) | OutputItem::Reasoning { .. } => None,
            })
        }
    }

    fn output_item(item: &Value) -> Option<OutputItem> {
        match item["type"].as_str()? {
            "function_call" => Some(OutputItem::Call(FunctionCall {
                call_id: item["call_id"]
                    .as_str()
                    .or_else(|| item["id"].as_str())?
                    .to_owned(),
                name: item["name"].as_str()?.to_owned(),
                arguments: match &item["arguments"] {
                    Value::String(s) => s.clone(),
                    Value::Null => "{}".to_owned(),
                    other => other.to_string(),
                },
            })),
            "message" => Some(OutputItem::Message(
                item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|part| part["text"].as_str())
                    .collect(),
            )),
            "reasoning" => {
                let encrypted_content = item["encrypted_content"]
                    .as_str()
                    .filter(|s| !s.is_empty())?;
                Some(OutputItem::Reasoning {
                    encrypted_content: encrypted_content.to_owned(),
                    summary: item
                        .get("summary")
                        .filter(|v| !v.is_null())
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                })
            }
            _ => None,
        }
    }

    fn is_rate_limited_event(frame: &Value, response: &Value) -> bool {
        let is_429_code = |v: &Value| {
            v.as_u64() == Some(429) || v.as_i64() == Some(429) || v.as_str() == Some("429")
        };
        let is_exhausted = |v: &Value| v.as_str() == Some("RESOURCE_EXHAUSTED");
        let mentions_limit = |v: &Value| {
            v.as_str()
                .is_some_and(|s| s.contains("429") || s.contains("RESOURCE_EXHAUSTED"))
        };
        [
            frame.pointer("/error/code"),
            response.pointer("/error/code"),
            frame.get("code"),
        ]
        .into_iter()
        .flatten()
        .any(is_429_code)
            || [
                frame.pointer("/error/status"),
                response.pointer("/error/status"),
                frame.get("status"),
            ]
            .into_iter()
            .flatten()
            .any(is_exhausted)
            || [
                frame.pointer("/error/message"),
                response.pointer("/error/message"),
                frame.get("message"),
            ]
            .into_iter()
            .flatten()
            .any(mentions_limit)
    }

    #[derive(Default)]
    struct Stream {
        line: Vec<u8>,
        data: String,
        event: String,
        generated: bool,
        text: String,
        items: Vec<OutputItem>,
    }

    impl Stream {
        fn dispatch(
            &mut self,
            call: &mut HarnessLlmCall,
            emit: &impl Fn(HarnessStreamEvent),
        ) -> Result<bool> {
            let data = std::mem::take(&mut self.data);
            let event = std::mem::take(&mut self.event);
            if data.is_empty() {
                return Ok(false);
            }
            ensure!(
                data.trim() != "[DONE]",
                "Responses stream ended without completion"
            );
            let frame: Value = serde_json::from_str(&data).context("Invalid Responses SSE data")?;
            let kind = frame["type"].as_str().unwrap_or(&event);
            let response = &frame["response"];
            if let Some(id) = response["id"].as_str() {
                call.response_id = Some(id.into());
            }
            if let Some(model) = response["model"].as_str() {
                call.model = Some(model.into());
            }
            if let Some(tier) = response["service_tier"].as_str() {
                call.service_tier = Some(tier.into());
            }
            if response["usage"].is_object() {
                call.usage = Some(usage(&response["usage"]));
                call.raw_usage = Some(response["usage"].clone());
            }
            match kind {
                "response.output_text.delta" => {
                    let delta = frame["delta"].as_str().context("Expected text delta")?;
                    self.generated = true;
                    self.text.push_str(delta);
                    emit(HarnessStreamEvent::Chunk(delta.to_owned()));
                }
                // Once the provider accepted the request, a retry could bill twice.
                "response.created" | "response.in_progress" => self.generated = true,
                "response.output_item.done" => {
                    self.generated = true;
                    if let Some(item) = output_item(&frame["item"]) {
                        self.items.push(item);
                    }
                }
                "response.completed" => {
                    // Some brokers only report items (or reasoning carriers) in the final response.
                    let completed_items: Vec<OutputItem> = response["output"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(output_item)
                        .collect();
                    if self.items.is_empty() || completed_items.len() > self.items.len() {
                        self.items = completed_items;
                    }
                    let has_calls = self
                        .items
                        .iter()
                        .any(|item| matches!(item, OutputItem::Call(_)));
                    let has_message = self
                        .items
                        .iter()
                        .any(|item| matches!(item, OutputItem::Message(t) if !t.is_empty()));
                    if self.text.is_empty() {
                        for item in &self.items {
                            if let OutputItem::Message(text) = item {
                                self.text.push_str(text);
                            }
                        }
                        ensure!(
                            !self.text.is_empty() || has_calls,
                            "Responses completion contained no text"
                        );
                        if !self.text.is_empty() {
                            emit(HarnessStreamEvent::Chunk(self.text.clone()));
                        }
                    } else if !has_message {
                        let pos = self
                            .items
                            .iter()
                            .position(|item| !matches!(item, OutputItem::Reasoning { .. }))
                            .unwrap_or(self.items.len());
                        self.items
                            .insert(pos, OutputItem::Message(self.text.clone()));
                    }
                    return Ok(true);
                }
                "response.failed" | "response.incomplete" | "error" => {
                    if matches!(kind, "error" | "response.failed")
                        && !self.generated
                        && is_rate_limited_event(&frame, response)
                    {
                        return Err(RateLimited.into());
                    }
                    let reason = response
                        .pointer("/error/message")
                        .or_else(|| frame.pointer("/error/message"))
                        .or_else(|| response.pointer("/incomplete_details/reason"))
                        .or_else(|| frame.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("no details");
                    bail!("{kind}: {reason}");
                }
                _ if kind.starts_with("response.output")
                    || kind.starts_with("response.reasoning")
                    || kind.ends_with(".delta") =>
                {
                    self.generated = true;
                }
                _ => {}
            }
            Ok(false)
        }

        // HTTP chunks and SSE events may split anywhere, even within UTF-8.
        fn feed(
            &mut self,
            bytes: &[u8],
            call: &mut HarnessLlmCall,
            emit: &impl Fn(HarnessStreamEvent),
        ) -> Result<bool> {
            for part in bytes.split_inclusive(|b| *b == b'\n') {
                self.line.extend_from_slice(part);
                if !part.ends_with(b"\n") {
                    continue;
                }
                let line = std::str::from_utf8(&self.line)?.trim_end_matches(['\r', '\n']);
                if line.is_empty() {
                    if self.dispatch(call, emit)? {
                        return Ok(true);
                    }
                } else if let Some(value) = line.strip_prefix("data:") {
                    if !self.data.is_empty() {
                        self.data.push('\n');
                    }
                    self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
                } else if let Some(event) = line.strip_prefix("event:") {
                    self.event = event.trim().to_owned();
                }
                self.line.clear();
            }
            Ok(false)
        }
    }

    async fn attempt(
        req: &HarnessRunRequest,
        body: &str,
        call: &mut HarnessLlmCall,
        sse: &mut Stream,
        emit: &impl Fn(HarnessStreamEvent),
    ) -> Result<()> {
        let url = req
            .responses_url
            .as_deref()
            .and_then(|s| s.strip_prefix("http://"))
            .context("Expected an http:// local Responses broker URL")?;
        let (host, path) = url.split_once('/').unwrap_or((url, ""));
        ensure!(
            !host.is_empty()
                && !host.contains('@')
                && !url.contains(['#', '\\'])
                && !url.chars().any(|c| c.is_whitespace() || c.is_control()),
            "Invalid Responses URL"
        );
        let mut request = format!("POST /{path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
        if let Some(key) = req.api_key.as_deref().filter(|s| !s.is_empty()) {
            ensure!(!key.chars().any(char::is_control), "Invalid API key");
            let _ = write!(request, "Authorization: Bearer {key}\r\n");
        }
        for (name, value) in req.extra_headers.iter().flatten() {
            ensure!(
                !name.is_empty()
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    && !matches!(
                        name.to_ascii_lowercase().as_str(),
                        "host" | "content-length" | "transfer-encoding" | "connection"
                    )
                    && !value.chars().any(char::is_control),
                "Invalid extra HTTP header"
            );
            let _ = write!(request, "{name}: {value}\r\n");
        }
        let address = if host.contains(':') && !host.ends_with(']') {
            host.to_owned()
        } else {
            format!("{host}:80")
        };
        let mut socket = TcpStream::connect(address).await?;
        socket.write_all(request.as_bytes()).await?;
        socket.write_all(b"\r\n").await?;
        socket.write_all(body.as_bytes()).await?;

        let mut reader = BufReader::new(socket.take(64 * 1024 * 1024));
        let mut line = String::new();
        if reader.read_line(&mut line).await? == 0 {
            return Err(std::io::Error::from(ErrorKind::UnexpectedEof).into());
        }
        let status: u16 = line
            .split_whitespace()
            .nth(1)
            .context("Missing HTTP status")?
            .parse()?;
        let mut chunked = false;
        let mut length = None;
        loop {
            line.clear();
            if reader.read_line(&mut line).await? == 0 {
                return Err(std::io::Error::from(ErrorKind::UnexpectedEof).into());
            }
            if line.trim().is_empty() {
                break;
            }
            let (key, value) = line.split_once(':').context("Malformed HTTP header")?;
            let value = value.trim();
            match key.to_ascii_lowercase().as_str() {
                "transfer-encoding" => chunked = value.eq_ignore_ascii_case("chunked"),
                "content-length" => length = Some(value.parse::<usize>()?),
                "x-request-id" => call.x_request_id = Some(value.into()),
                "x-cpa-trace-id" => call.x_cpa_trace_id = Some(value.into()),
                _ => {}
            }
        }
        call.request_id = call
            .x_request_id
            .clone()
            .or_else(|| call.x_cpa_trace_id.clone());
        if status == 429 {
            return Err(RateLimited.into());
        }
        ensure!(
            (200..300).contains(&status),
            "Responses broker returned HTTP {status}"
        );
        let mut buf = [0u8; 8192];
        loop {
            let mut remaining = if chunked {
                line.clear();
                if reader.read_line(&mut line).await? == 0 {
                    break;
                }
                usize::from_str_radix(line.split(';').next().unwrap_or_default().trim(), 16)?
            } else {
                length.unwrap_or(usize::MAX)
            };
            if remaining == 0 {
                break;
            }
            while remaining > 0 {
                let size = remaining.min(buf.len());
                let read = reader.read(&mut buf[..size]).await?;
                if read == 0 {
                    break;
                }
                remaining -= read;
                if sse.feed(&buf[..read], call, emit)? {
                    return Ok(());
                }
            }
            if !chunked || remaining > 0 {
                break;
            }
            let mut end = [0; 2];
            reader.read_exact(&mut end).await?;
            ensure!(end == *b"\r\n", "Malformed HTTP chunk");
        }
        if sse.feed(b"\n\n", call, emit)? {
            return Ok(());
        }
        Err(std::io::Error::new(
            ErrorKind::UnexpectedEof,
            "Responses stream closed before completion",
        )
        .into())
    }

    pub(super) fn model(req: &HarnessRunRequest) -> Result<&str> {
        req.model_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .context("Responses requires a model ID")
    }

    pub(super) fn effort(req: &HarnessRunRequest) -> Option<&str> {
        req.reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty() && !e.eq_ignore_ascii_case("none"))
    }

    /// Single-generation request with every model action disabled.
    pub(super) async fn run(
        req: &HarnessRunRequest,
        prompt: &str,
        call: &mut HarnessLlmCall,
        emit: &impl Fn(HarnessStreamEvent),
        retry_delay: Duration,
    ) -> Result<String> {
        let mut body = json!({
            "model": model(req)?,
            "tools": [],
            "tool_choice": "none",
            "stream": true,
            "input": [{"role": "user", "content": [{"type": "input_text", "text": prompt}]}]
        });
        if let Some(effort) = effort(req) {
            body["reasoning"] = json!({"effort": effort});
        }
        Ok(run_body(req, &body, call, emit, retry_delay).await?.text)
    }

    pub(super) async fn run_body(
        req: &HarnessRunRequest,
        body: &Value,
        call: &mut HarnessLlmCall,
        emit: &impl Fn(HarnessStreamEvent),
        retry_delay: Duration,
    ) -> Result<Reply> {
        let body = body.to_string();
        loop {
            let mut stream = Stream::default();
            let result = timeout(
                Duration::from_secs(1200),
                attempt(req, &body, call, &mut stream, emit),
            )
            .await
            .unwrap_or_else(|_| Err(std::io::Error::from(ErrorKind::TimedOut).into()));
            match result {
                Ok(()) => {
                    return Ok(Reply {
                        text: stream.text,
                        items: stream.items,
                    })
                }
                Err(error) => {
                    let connection = error.downcast_ref::<std::io::Error>().is_some_and(|e| {
                        matches!(
                            e.kind(),
                            ErrorKind::ConnectionRefused
                                | ErrorKind::ConnectionReset
                                | ErrorKind::ConnectionAborted
                                | ErrorKind::NotConnected
                                | ErrorKind::BrokenPipe
                                | ErrorKind::UnexpectedEof
                                | ErrorKind::NetworkUnreachable
                                | ErrorKind::HostUnreachable
                        )
                    });
                    if stream.generated
                        || call.transport_retries >= 2
                        || !(connection || error.is::<RateLimited>())
                    {
                        return Err(error);
                    }
                    let start = Instant::now();
                    tokio::time::sleep(retry_delay).await;
                    let transport_retries = call.transport_retries + 1;
                    let retry_wait_ms = call
                        .retry_wait_ms
                        .saturating_add(start.elapsed().as_millis() as u64);
                    *call = HarnessLlmCall {
                        turn: call.turn,
                        model: req.model_id.clone(),
                        transport_retries,
                        retry_wait_ms,
                        ..Default::default()
                    };
                }
            }
        }
    }
}

fn record_call(result: &mut HarnessRunResult, call: HarnessLlmCall) {
    result.llm_ms += call.elapsed_ms;
    if let Some(u) = &call.usage {
        let total = result.usage.get_or_insert_default();
        total.input_tokens += u.input_tokens;
        total.cached_input_tokens += u.cached_input_tokens;
        total.cache_write_input_tokens += u.cache_write_input_tokens;
        total.output_tokens += u.output_tokens;
        total.reasoning_output_tokens += u.reasoning_output_tokens;
        total.total_tokens += u.total_tokens;
        result.prompt_tokens = total.input_tokens;
        result.total_tokens = total.total_tokens;
    }
    result.llm_calls.push(call);
}

fn prompt_cost(text: &str) -> usize {
    estimate_tokens_smart(acp_service::STAGING_HEADER) + estimate_tokens_smart(text)
}

async fn run_turns<F>(
    root: &Path,
    req: &HarnessRunRequest,
    emit: Arc<F>,
    txn: &mut Transaction,
    result: &mut HarnessRunResult,
) -> Result<()>
where
    F: Fn(HarnessStreamEvent) + Send + Sync + 'static,
{
    use HarnessStreamEvent as Event;
    emit(Event::Packing);
    let start = Instant::now();
    let packed = pack_request(root, req).await?;
    let verify_cmd = req
        .verify_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    result.verify_cmd.clone_from(&verify_cmd);
    let mut prompt = build_oneshot_prompt_with_root(
        root,
        &req.prompt,
        &packed,
        verify_cmd.as_deref(),
        req.editable_root.as_deref(),
    );
    result.pack_ms = start.elapsed().as_millis() as u64;
    result.skeleton_tokens_saved = packed.skeleton_tokens_saved;
    result.naive_full_tokens = packed.naive_full_tokens;
    emit(Event::Packed {
        files: packed.files.into_iter().map(|f| f.info).collect(),
        prompt_tokens: if req.responses_url.is_some() {
            estimate_tokens_smart(&prompt)
        } else {
            prompt_cost(&prompt)
        },
        skeleton_tokens_saved: result.skeleton_tokens_saved,
        pack_ms: result.pack_ms,
    });

    let max_turns = req.max_turns.unwrap_or(2).clamp(1, 3);
    for turn in 1..=max_turns {
        result.turns = turn;
        emit(Event::Prompting { turn, max_turns });
        let started = Instant::now();
        let mut call = HarnessLlmCall {
            turn,
            model: req.model_id.clone(),
            ..Default::default()
        };
        let reply = if req.responses_url.is_some() {
            responses::run(
                req,
                &prompt,
                &mut call,
                emit.as_ref(),
                Duration::from_secs(30),
            )
            .await
        } else {
            let tokens = prompt_cost(&prompt);
            result.prompt_tokens += tokens;
            result.total_tokens += tokens;
            let stream = Arc::clone(&emit);
            let agent = acp_service::run_acp_prompt_headless(
                req.run_id.clone(),
                req.config.clone(),
                root,
                prompt,
                req.model_id.clone(),
                true,
                move |e| match e {
                    AcpStreamEvent::TextDelta(text) => stream(Event::Chunk(text)),
                    AcpStreamEvent::ThoughtDelta(text) => stream(Event::Thought(text)),
                    _ => {}
                },
            );
            timeout(Duration::from_secs(180), agent)
                .await
                .context("ACP prompt timed out after 180s")
                .and_then(|reply| reply)
                .map(|reply| {
                    result.total_tokens += estimate_tokens_smart(&reply.full_text)
                        + estimate_tokens_smart(&reply.thought_text);
                    reply.full_text
                })
        };
        call.elapsed_ms = started.elapsed().as_millis() as u64;
        record_call(result, call);
        let response = reply?;
        let apply_start = Instant::now();
        emit(Event::Applying { turn });
        // Salvage valid target names for a repair even if the block is malformed.
        for line in response.lines() {
            if let Some(("MODIFY" | "REWRITE" | "CREATE", name)) = line.split_once(' ') {
                if checked_path(root, name).is_ok()
                    && check_editable_root(name, req.editable_root.as_deref()).is_ok()
                {
                    txn.touched.insert(name.into());
                }
            }
        }
        let attempt = match Checkpoint::prepare(
            root,
            &response,
            &mut txn.touched,
            req.editable_root.as_deref(),
        )
        .await
        {
            Ok((mut checkpoint, ops)) => {
                if let Err(err) = checkpoint.apply(root).await {
                    checkpoint.finish(root, true).await?;
                    Err(err)
                } else {
                    txn.turns.push(checkpoint);
                    Ok(ops)
                }
            }
            Err(e) => Err(e),
        };
        result.apply_ms += apply_start.elapsed().as_millis() as u64;
        result.apply_ok = attempt.is_ok();
        if turn == 1 {
            result.first_try_apply_ok = result.apply_ok;
        }
        let (stage, diagnostic) = match attempt {
            Err(err) => ("apply", compact_diagnostic(&format!("{err:#}"))),
            Ok(ops) => {
                if !result.final_markdown.is_empty() {
                    result.final_markdown.push_str("\n\n");
                }
                result.final_markdown.push_str(&response);
                result.operations = if txn.turns.len() > 1 {
                    txn.replay(&result.final_markdown)
                        .await
                        .context("Cannot stage combined repair")?
                } else {
                    ops
                };
                if verify_cmd.is_none() && req.auto_verify {
                    let touched: Vec<_> = txn
                        .turns
                        .iter()
                        .flat_map(|turn| turn.edits.iter())
                        .map(|edit| edit.name.clone())
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect();
                    result.verify_cmd = build_targeted_verify_command(root, &touched, &req.prompt)
                        .or_else(|| detect_verify_command(root));
                }
                let Some(ref cmd) = result.verify_cmd else {
                    return Ok(());
                };
                emit(Event::Verifying {
                    turn,
                    command: cmd.clone(),
                });
                let check = run_verify_command(
                    root,
                    cmd,
                    req.verify_timeout_secs.unwrap_or(DEFAULT_VERIFY_TIMEOUT),
                )
                .await?;
                result.verify_ms += check.elapsed_ms;
                result.verify_output = Some(check.raw_output);
                if check.passed {
                    result.verified = true;
                    return Ok(());
                }
                ("verify", check.compact_diagnostic)
            }
        };
        if turn == max_turns {
            bail!("{stage} failed: {diagnostic}");
        }
        let details = if stage == "verify" {
            result.verify_output.as_deref().unwrap_or(&diagnostic)
        } else {
            &diagnostic
        };
        prompt = txn.repair_prompt(root, &req.prompt, &response, stage, details);
        emit(Event::Repairing {
            turn: turn + 1,
            stage: stage.into(),
            diagnostic,
        });
    }
    unreachable!("turn count is always nonzero")
}

// ---------------------------------------------------------------------------
// Shared Turn-0 context. rw-oneshot and rw-loop see identical repository
// context for the same budget; only the trailing instructions differ.

fn mode_name(mode: HarnessFileMode) -> &'static str {
    match mode {
        HarnessFileMode::Full => "full",
        HarnessFileMode::Excerpt => "excerpt",
        HarnessFileMode::Skeleton => "skeleton",
    }
}

fn python_test_runner(root: &Path) -> String {
    let runner = if root.join(".venv/bin/pytest").is_file() {
        ".venv/bin/pytest"
    } else {
        "pytest"
    };
    if root.join("src").is_dir() {
        format!("PYTHONPATH=.:src {runner}")
    } else {
        runner.to_owned()
    }
}

pub fn build_turn0_context(root: &Path, prompt: &str, packed: &HarnessPackResult) -> String {
    build_turn0_context_with_root(root, prompt, packed, None)
}

pub fn build_turn0_context_with_root(
    root: &Path,
    prompt: &str,
    packed: &HarnessPackResult,
    editable_root: Option<&str>,
) -> String {
    let paths: Vec<_> = packed.files.iter().map(|f| f.info.path.clone()).collect();
    let overview = repo_overview(root, prompt, &paths, &IgnoreSettings::default());
    let total_lines: Vec<usize> = packed
        .files
        .iter()
        .map(|f| match f.info.mode {
            HarnessFileMode::Full => f.content.lines().count(),
            _ => fs::read_to_string(root.join(&f.info.path))
                .map(|text| text.lines().count())
                .unwrap_or(0),
        })
        .collect();
    let mut out = String::from("Repository map:\n");
    if let Some(prefix) = normalize_editable_root(editable_root) {
        let _ = writeln!(
            out,
            "Editable root: {prefix}/ (edit files ONLY under {prefix}/; do not modify fixtures, reproduction scripts, or reports outside {prefix}/)"
        );
    }
    if !overview.top_level.is_empty() {
        let _ = writeln!(out, "Top level: {}", overview.top_level.join(", "));
    }
    out.push_str("Packed files:\n");
    for (f, lines) in packed.files.iter().zip(&total_lines) {
        let _ = writeln!(
            out,
            "- {} ({}, {lines} lines)",
            f.info.path,
            mode_name(f.info.mode)
        );
    }
    if !overview.root_references.is_empty() {
        out.push_str("Root reference files:\n");
        for (path, lines) in &overview.root_references {
            let _ = writeln!(out, "- {path} ({lines} lines)");
        }
    }
    if !overview.unit_tests.is_empty() {
        out.push_str("Likely unit tests:\n");
        for test in &overview.unit_tests {
            let _ = writeln!(out, "- {test}");
        }
    }
    let runner = if overview.has_python {
        Some(python_test_runner(root))
    } else {
        detect_verify_command(root)
    };
    if let Some(runner) = runner {
        let _ = writeln!(out, "Test runner: {runner}");
    }
    for (f, lines) in packed.files.iter().zip(&total_lines) {
        let path = f
            .info
            .path
            .replace('&', "&amp;")
            .replace('"', "&quot;")
            .replace('<', "&lt;");
        let _ = writeln!(
            out,
            "<file path=\"{path}\" mode=\"{}\" total_lines=\"{lines}\">\n{}\n</file>",
            mode_name(f.info.mode),
            f.content
        );
    }
    out
}

/// rw-oneshot: Task + shared Turn-0 context + edit rules, no model tools.
pub fn build_oneshot_prompt(
    root: &Path,
    prompt: &str,
    packed: &HarnessPackResult,
    verify_cmd: Option<&str>,
) -> String {
    build_oneshot_prompt_with_root(root, prompt, packed, verify_cmd, None)
}

pub fn build_oneshot_prompt_with_root(
    root: &Path,
    prompt: &str,
    packed: &HarnessPackResult,
    verify_cmd: Option<&str>,
    editable_root: Option<&str>,
) -> String {
    let mut out = build_hybrid_prompt_with_root(root, prompt, packed, editable_root);
    if let Some(cmd) = verify_cmd {
        let _ = writeln!(out, "Will verify with: {cmd}");
    }
    out.push_str(EDIT_RULES);
    out
}

/// rw-loop first user message: Task + shared Turn-0 context.
pub fn build_hybrid_prompt(root: &Path, prompt: &str, packed: &HarnessPackResult) -> String {
    build_hybrid_prompt_with_root(root, prompt, packed, None)
}

pub fn build_hybrid_prompt_with_root(
    root: &Path,
    prompt: &str,
    packed: &HarnessPackResult,
    editable_root: Option<&str>,
) -> String {
    format!(
        "Task: {prompt}\n{}",
        build_turn0_context_with_root(root, prompt, packed, editable_root)
    )
}

pub fn oneshot_edit_rules() -> &'static str {
    EDIT_RULES
}

async fn pack_request(root: &Path, req: &HarnessRunRequest) -> Result<HarnessPackResult> {
    let pack_root = root.to_owned();
    let task = req.prompt.clone();
    let settings = req.settings.clone();
    let budget = req.token_budget.unwrap_or(DEFAULT_TOKEN_BUDGET);
    let (mode, max_full, max_skeleton) = (req.pack_mode, req.max_full, req.max_skeleton);
    let editable_root = req.editable_root.clone();
    tokio::task::spawn_blocking(move || {
        pack_with_limits(
            &pack_root,
            &task,
            settings,
            budget,
            mode,
            max_full,
            max_skeleton,
            editable_root.as_deref(),
        )
    })
    .await?
}

// ---------------------------------------------------------------------------
// Hybrid loop: three frozen tools, append-only Responses input.

pub const HYBRID_SYSTEM_PROMPT: &str = r#"You are an expert software engineer resolving a task in a local repository (the working directory). The first user message holds the task and a pre-packed slice of the repository: a repo map, a test runner hint and <file> blocks. Excerpt blocks mark exact 1-based ranges with `--- lines A-B ---` headers; code lines are verbatim and unnumbered.

Tools:
- inspect: read exact line ranges (up to 350 lines), search (regex) or list files. Batch up to 4 inspect calls in one turn.
- edit: atomic batch of up to 64 exact search/replace edits (plus create/delete). Copy `search` verbatim from the file without line-number prefixes, include enough context to be unique, and pass `start_line` as an anchor.
- verify: run a targeted test or check command directly (e.g. specific test files, a reproduction script, or `python3 -c` assertions). After targeted `-k` checks pass, run the full unit test file(s) covering every modified module via `verify` before finishing (do not stop with only a `-k` filter while turns remain). Never run the whole suite, never pipe/redirect away test exit codes, and never run `git commit`/`git push`/`git reset`/`git checkout`.

Work efficiently: you have at most 12 responses and 24 tool calls. Use the packed context first and inspect only what is missing; aim to apply your first batched edit by turn 4-5 so you keep 5+ turns to run verify, inspect failures, and refine. Ignore contributor/process docs (`AGENTS.md`, `CONTRIBUTING.md`) and leave all changes uncommitted in the working tree.

Verification discipline:
- If a root reproduction script (e.g. `reproduce.py`) or method/spec doc (e.g. `paper.md`, `reproduction.md`) exists, inspect the relevant spec and run the reproduction early via `verify`. Never trust exit code 0 alone: diagnostic scripts often exit 0 while printing failing or inconsistent outputs, so always inspect the actual printed values.
- Verify every fix with independent `python3 -c` behavioral, numerical, and edge-case assertions (and existing unit tests when present) proving general correctness without hard-coding fixtures.
- Respect any declared `Editable root` strictly (edit files ONLY under that directory) and leave no stray untracked temporary files in the repository.

Rules: address EVERY requirement and edge case in the task (re-read every sentence and check all sibling entry points, e.g. sync/async or parallel provider/handler paths, before stopping). Change production code; never weaken, skip or delete existing tests, and never modify fixtures to force a pass. You may add a focused regression test inside the editable scope. Keep changes minimal and in the existing style. When complete and verified, stop calling tools and reply with a one-line summary."#;

pub const TERMINAL_SYSTEM_PROMPT: &str = r#"Solve the task in this container; leave requested files, processes, permissions, and system state in place. Start from the first message (task, toolchain brief, workspace listing, selected files) and skip routine ls/which/uname calls. Relative paths start in the working directory; absolute paths work for system files. Respect any Editable root strictly.

- Large-repo navigation & batching: batch independent `inspect` searches/reads in a single turn instead of serial 1-call turns, and prefer `inspect` over shell `cat`/`sed`/`head`/`rg`. Locate definitions and callers with `inspect op=search` (`context: 2`) before reading, and keep `op=read` windows tight (`start_line`+`end_line`, 60-120 lines; default 120, max 240) instead of paging whole files. Aim for a reproduction or first edit within ~8 tool calls.
- Multimodal inspection: `inspect op=read` displays local images (`.png`/`.jpg`/`.webp`/`.gif`) directly: use it to view drawings, plots, or screenshots (crop zoomed regions to `/tmp/*.png` + `inspect op=read` when small labels need magnification) instead of writing ASCII-art decoders.
- Surgical minimal edits: prefer atomic `edit` batches over heredocs or `sed`. Use `start_line`+`end_line` range replacement after reading numbered lines (no `search` needed; empty `replace` deletes lines), or fall back to unique verbatim `search`. Modify only changed logic lines; never re-emit unchanged docstrings, imports, or formatting, and never run `git diff`/`cat` via `verify` just to re-read files you edited (`edit` confirms exact line ranges).
- Parallelism and container paths: consecutive `inspect` or independent `verify` calls run in parallel. Use `verify` for builds, scripts, Git, system commands, and assertions (fresh shell each call). Assume offline containers: inspect preinstalled packages/versions locally before editing manifests. Keep temporary reproducers under `/tmp/`, and treat read-only or system paths (`/usr`, `/opt`, prebuilt toolchains) as inspect-only unless explicitly asked.
- Test, build, and verification budgeting: run targeted tests first with the active project toolchain before widening to sibling unit tests covering modified modules:
  - Python: use `Test Python` when shown (`<Test Python> -m pytest -q --tb=short <file> -k <expr>`, or `pytest -q --tb=short <file>`) rather than bare system `python3`.
  - JS/TS, Go, Rust: use `vitest run <file>`, `go test ./pkg -run <name>`, or `cargo test <name>`.
  - Compiled/typed repos: run typecheck/build checks (`tsc --noEmit`, `go vet ./...`, `cargo check`, or project build targets) after edits.
  - Keep exploratory widened test runs bounded (`timeout_secs: 30-45`, verbose flags so any timeout names the slow test) and avoid running an overlapping filtered test immediately before its full file with no intervening edit. Validate heavy workloads on a tiny synthetic slice (<1s) before one full run.
- Contract verification before finishing: visible tests are a floor, not proof. When the task shows a public example/API/CLI, check before/after at that same public entry point (never substitute a private helper or text-only round-trip when AST/return type, state/`os.environ`, default preservation, or exact stdout matters). Exercise at least one contrasting boundary across every branch you added or changed (e.g. short vs long, unset vs set, default vs explicit). Put assertions in one fail-fast script (never treat exit 0 from a trailing `git status`/`stat` as proof earlier checks passed). Re-read every requirement sentence, check sibling entry points, and in Git repos run `git status --short` to ensure no stray untracked files remain.

Keep tool calls and the final one-line summary concise; report any failure honestly."#;

pub const DEFAULT_TERMINAL_TURNS: usize = 24;
pub const DEFAULT_TERMINAL_TOOL_CALLS: usize = 48;
pub const DEFAULT_TERMINAL_TOKEN_BUDGET: usize = 4_800;

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    meta.is_file()
}

fn detect_test_python(root: &Path, path_dirs: &[PathBuf]) -> Option<String> {
    use std::io::Read;
    if let Some(pytest_path) = path_dirs
        .iter()
        .map(|dir| dir.join("pytest"))
        .find(|p| is_executable_file(p))
    {
        if let Ok(file) = fs::File::open(&pytest_path) {
            let mut head = Vec::with_capacity(256);
            if file.take(512).read_to_end(&mut head).is_ok() {
                if let Ok(text) = std::str::from_utf8(&head) {
                    if let Some(first_line) = text.lines().next() {
                        if let Some(interp) = first_line
                            .trim_end_matches('\r')
                            .strip_prefix("#!")
                            .map(str::trim)
                            .and_then(|s| s.split_whitespace().next())
                        {
                            let interp_path = Path::new(interp);
                            let is_python = interp_path
                                .file_name()
                                .and_then(|n| n.to_str())
                                .is_some_and(|n| n.to_ascii_lowercase().starts_with("python"));
                            if interp != "/usr/bin/env"
                                && is_python
                                && is_executable_file(interp_path)
                            {
                                return Some(interp.to_owned());
                            }
                        }
                    }
                }
            }
        }
    }
    if is_executable_file(&root.join(".venv/bin/python")) {
        return Some(".venv/bin/python".to_owned());
    }
    const CONDA_TESTBED_PYTHON: &str = "/opt/conda/envs/testbed/bin/python";
    if is_executable_file(Path::new(CONDA_TESTBED_PYTHON)) {
        return Some(CONDA_TESTBED_PYTHON.to_owned());
    }
    None
}

fn terminal_brief(root: &Path) -> String {
    let path = std::env::var_os("PATH").unwrap_or_default();
    terminal_brief_with_path(root, &path)
}

fn terminal_brief_with_path(root: &Path, path: &std::ffi::OsStr) -> String {
    const TOOLS: &[&str] = &[
        "python3", "pytest", "uv", "pip", "gcc", "g++", "clang", "rustc", "cargo", "go", "node",
        "npm", "git", "make", "cmake", "ninja", "bash", "jq", "rg", "curl", "sqlite3", "java",
        "mvn", "gradle", "perl", "ruby", "gdb",
    ];
    let dirs: Vec<_> = std::env::split_paths(path).map(|p| root.join(p)).collect();
    let installed: Vec<_> = TOOLS
        .iter()
        .copied()
        .filter(|name| dirs.iter().any(|dir| is_executable_file(&dir.join(name))))
        .collect();
    let release = fs::read_to_string("/etc/os-release").unwrap_or_default();
    let mut os = release
        .lines()
        .filter(|line| !line.starts_with('#') && line.contains('='))
        .take(2)
        .map(|line| clip(line, 96))
        .collect::<Vec<_>>()
        .join(" ");
    if os.is_empty() {
        os = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
    }
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get());
    let mut out = format!(
        "Environment & Toolchain Brief\nWorking directory: {}\nOS: {os}\nCPU parallelism: {cpus}\nTools on PATH: {}\n",
        clip(&root.to_string_lossy(), 256),
        installed.join(" ")
    );
    if let Some(py) = detect_test_python(root, &dirs) {
        let _ = writeln!(out, "Test Python: {}", clip(&py, 256));
    }
    out
}

fn build_terminal_turn0_context(
    root: &Path,
    req: &HarnessRunRequest,
) -> (String, HarnessPackResult) {
    let (listing, packed) = pack_terminal_workspace(
        root,
        &req.prompt,
        req.token_budget.unwrap_or(DEFAULT_TERMINAL_TOKEN_BUDGET),
    );
    let mut text = format!("Task: {}\n{}", req.prompt, terminal_brief(root));
    if let Some(prefix) = normalize_editable_root(req.editable_root.as_deref()) {
        let _ = writeln!(
            text,
            "Editable root: {prefix}/ (edit only inside this directory)"
        );
    }
    let _ = writeln!(text, "Workspace:\n{listing}");
    for file in &packed.files {
        append_file(
            &mut text,
            &file.info.path,
            mode_name(file.info.mode),
            &file.content,
        );
    }
    (text, packed)
}

pub const MAX_HYBRID_TURNS: usize = 12;
pub const MAX_HYBRID_TOOL_CALLS: usize = 24;
const COMPACTION_THRESHOLD_CHARS: usize = 360_000;
const INPUT_IMAGE_EQUIV_CHARS: usize = 4_000;
const MAX_INLINE_IMAGES: usize = 6;
const MAX_INLINE_IMAGE_BASE64_BYTES: usize = 6 * 1024 * 1024;
const HYBRID_VERIFY_TIMEOUT: u64 = 60;
const NUDGE: &str =
    "No edits have been applied yet. Use inspect, edit, and verify to complete the task.";

const TOOL_SCHEMAS: &str = r#"[
{"type":"function","name":"inspect","description":"read: lines (120, max 240) or image. search: regex, context 0-5. list: paths (omit unused optional fields).","parameters":{"type":"object","properties":{"op":{"type":"string","enum":["read","search","list"]},"path":{"type":"string"},"start_line":{"type":"integer"},"end_line":{"type":"integer"},"query":{"type":"string"},"glob":{"type":"string"},"max_results":{"type":"integer"},"context":{"type":"integer"}},"required":["op"]}},
{"type":"function","name":"edit","description":"Atomic batch. replace: start_line+end_line or search (start_line picks repeats). create: content. delete (omit unused optional fields).","parameters":{"type":"object","properties":{"edits":{"type":"array","items":{"type":"object","properties":{"path":{"type":"string"},"op":{"type":"string","enum":["replace","create","delete"]},"search":{"type":"string"},"replace":{"type":"string"},"start_line":{"type":"integer"},"end_line":{"type":"integer"},"content":{"type":"string"}},"required":["path"]}}},"required":["edits"]}},
{"type":"function","name":"verify","description":"Run shell in repo root; returns PASS/FAIL.","parameters":{"type":"object","properties":{"command":{"type":"string"},"timeout_secs":{"type":"integer"}},"required":["command"]}}
]"#;

/// The exact tool array sent on every hybrid request.
pub fn hybrid_tool_schemas() -> serde_json::Value {
    serde_json::from_str(TOOL_SCHEMAS).expect("frozen tool schemas are valid JSON")
}

/// SHA-256 of the serialized tool array, byte-identical to the request field.
pub fn hybrid_tool_schemas_json() -> String {
    hybrid_tool_schemas().to_string()
}

pub fn hybrid_tool_schema_sha256() -> String {
    sha256_hex(hybrid_tool_schemas_json().as_bytes())
}

pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *x = x.wrapping_add(y);
        }
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

/// Small backtracking regex for `inspect search`: literals, `.`, classes,
/// `\d\w\s\b` (and negations), anchors, groups, alternation and greedy
/// quantifiers. Unsupported syntax returns None and the caller searches the
/// query literally.
mod mini_regex {
    use std::cell::Cell;

    #[derive(Debug, Clone)]
    enum Node {
        Lit(char),
        Any,
        Class(Vec<(char, char)>, bool),
        Start,
        End,
        WordBoundary(bool),
        Alt(Vec<Vec<Node>>),
        Repeat(Box<Node>, usize, usize),
    }

    #[derive(Debug, Clone)]
    pub struct Regex {
        nodes: Vec<Node>,
        icase: bool,
    }

    const DIGIT: &[(char, char)] = &[('0', '9')];
    const WORD: &[(char, char)] = &[('a', 'z'), ('A', 'Z'), ('0', '9'), ('_', '_')];
    const SPACE: &[(char, char)] = &[(' ', ' '), ('\t', '\r')];

    struct Parser {
        chars: Vec<char>,
        pos: usize,
        icase: bool,
    }

    impl Parser {
        fn peek(&self) -> Option<char> {
            self.chars.get(self.pos).copied()
        }
        fn next(&mut self) -> Option<char> {
            let c = self.peek()?;
            self.pos += 1;
            Some(c)
        }
        fn lit(&self, c: char) -> Node {
            Node::Lit(if self.icase {
                c.to_ascii_lowercase()
            } else {
                c
            })
        }
        fn alt(&mut self, depth: usize) -> Option<Vec<Node>> {
            let mut branches = vec![self.seq(depth)?];
            while self.peek() == Some('|') {
                self.pos += 1;
                branches.push(self.seq(depth)?);
            }
            Some(if branches.len() == 1 {
                branches.pop()?
            } else {
                vec![Node::Alt(branches)]
            })
        }
        fn seq(&mut self, depth: usize) -> Option<Vec<Node>> {
            let mut out = Vec::new();
            while let Some(c) = self.peek() {
                if c == '|' || c == ')' {
                    break;
                }
                let atom = self.atom(depth)?;
                out.push(self.quantifier(atom)?);
            }
            Some(out)
        }
        fn atom(&mut self, depth: usize) -> Option<Node> {
            Some(match self.next()? {
                '.' => Node::Any,
                '^' => Node::Start,
                '$' => Node::End,
                '(' => {
                    if depth > 24 {
                        return None;
                    }
                    if self.peek() == Some('?') {
                        self.pos += 1;
                        if self.next()? != ':' {
                            return None;
                        }
                    }
                    let inner = self.alt(depth + 1)?;
                    if self.next()? != ')' {
                        return None;
                    }
                    Node::Alt(vec![inner])
                }
                ')' | '*' | '+' | '?' => return None,
                '[' => self.class()?,
                '\\' => self.escape()?,
                c => self.lit(c),
            })
        }
        fn escape(&mut self) -> Option<Node> {
            Some(match self.next()? {
                'd' => Node::Class(DIGIT.to_vec(), false),
                'D' => Node::Class(DIGIT.to_vec(), true),
                'w' => Node::Class(WORD.to_vec(), false),
                'W' => Node::Class(WORD.to_vec(), true),
                's' => Node::Class(SPACE.to_vec(), false),
                'S' => Node::Class(SPACE.to_vec(), true),
                'b' => Node::WordBoundary(true),
                'B' => Node::WordBoundary(false),
                'n' => Node::Lit('\n'),
                't' => Node::Lit('\t'),
                c if c.is_ascii_alphanumeric() => return None,
                c => self.lit(c),
            })
        }
        fn class(&mut self) -> Option<Node> {
            let negated = self.peek() == Some('^');
            if negated {
                self.pos += 1;
            }
            let mut ranges = Vec::new();
            let mut first = true;
            loop {
                let c = self.next()?;
                if c == ']' && !first {
                    break;
                }
                first = false;
                let lo = if c == '\\' {
                    match self.next()? {
                        'd' => {
                            ranges.extend_from_slice(DIGIT);
                            continue;
                        }
                        'w' => {
                            ranges.extend_from_slice(WORD);
                            continue;
                        }
                        's' => {
                            ranges.extend_from_slice(SPACE);
                            continue;
                        }
                        'n' => '\n',
                        't' => '\t',
                        c if c.is_ascii_alphanumeric() => return None,
                        c => c,
                    }
                } else {
                    c
                };
                if self.peek() == Some('-')
                    && self.chars.get(self.pos + 1).is_some_and(|c| *c != ']')
                {
                    self.pos += 1;
                    let mut hi = self.next()?;
                    if hi == '\\' {
                        hi = self.next()?;
                    }
                    if hi < lo {
                        return None;
                    }
                    ranges.push((lo, hi));
                } else {
                    ranges.push((lo, lo));
                }
            }
            Some(Node::Class(ranges, negated))
        }
        fn number(&mut self) -> Option<usize> {
            let start = self.pos;
            while self.peek().is_some_and(|c| c.is_ascii_digit()) {
                self.pos += 1;
            }
            self.chars[start..self.pos]
                .iter()
                .collect::<String>()
                .parse()
                .ok()
        }
        fn quantifier(&mut self, atom: Node) -> Option<Node> {
            let (min, max) = match self.peek() {
                Some('*') => (0, usize::MAX),
                Some('+') => (1, usize::MAX),
                Some('?') => (0, 1),
                Some('{') => {
                    let save = self.pos;
                    self.pos += 1;
                    let Some(min) = self.number() else {
                        self.pos = save;
                        return Some(atom);
                    };
                    let max = if self.peek() == Some(',') {
                        self.pos += 1;
                        if self.peek() == Some('}') {
                            usize::MAX
                        } else {
                            self.number()?
                        }
                    } else {
                        min
                    };
                    if self.peek() != Some('}') || max < min || min > 1000 {
                        return None;
                    }
                    (min, max)
                }
                _ => return Some(atom),
            };
            self.pos += 1;
            if matches!(self.peek(), Some('?' | '+')) {
                self.pos += 1;
            }
            if matches!(self.peek(), Some('*' | '+' | '?')) {
                return None;
            }
            Some(Node::Repeat(Box::new(atom), min, max))
        }
    }

    struct Matcher<'a> {
        text: &'a [char],
        steps: Cell<usize>,
        icase: bool,
    }

    impl Matcher<'_> {
        fn is_word(&self, i: usize) -> bool {
            self.text
                .get(i)
                .is_some_and(|c| c.is_alphanumeric() || *c == '_')
        }
        fn step(&self, node: &Node, i: usize) -> Option<usize> {
            let c = self.text.get(i).copied();
            match node {
                Node::Lit(l) => {
                    let c = c?;
                    let c = if self.icase {
                        c.to_ascii_lowercase()
                    } else {
                        c
                    };
                    (c == *l).then_some(i + 1)
                }
                Node::Any => c.filter(|c| *c != '\n').map(|_| i + 1),
                Node::Class(ranges, negated) => {
                    let c = c?;
                    let inside = |ch: char| ranges.iter().any(|(lo, hi)| (*lo..=*hi).contains(&ch));
                    let hit = inside(c)
                        || (self.icase
                            && (inside(c.to_ascii_lowercase()) || inside(c.to_ascii_uppercase())));
                    (hit != *negated).then_some(i + 1)
                }
                Node::Start => (i == 0).then_some(i),
                Node::End => (i == self.text.len()).then_some(i),
                Node::WordBoundary(want) => {
                    let at = i > 0 && self.is_word(i - 1);
                    ((at != self.is_word(i)) == *want).then_some(i)
                }
                Node::Alt(_) | Node::Repeat(..) => None,
            }
        }
        fn seq(&self, nodes: &[Node], i: usize, k: &dyn Fn(usize) -> bool) -> bool {
            let left = self.steps.get();
            if left == 0 {
                return false;
            }
            self.steps.set(left - 1);
            let Some((first, rest)) = nodes.split_first() else {
                return k(i);
            };
            match first {
                Node::Alt(branches) => branches
                    .iter()
                    .any(|b| self.seq(b, i, &|j| self.seq(rest, j, k))),
                Node::Repeat(inner, min, max) => {
                    self.repeat(inner, *min, *max, 0, i, &|j| self.seq(rest, j, k))
                }
                node => self.step(node, i).is_some_and(|j| self.seq(rest, j, k)),
            }
        }
        fn repeat(
            &self,
            inner: &Node,
            min: usize,
            max: usize,
            count: usize,
            i: usize,
            k: &dyn Fn(usize) -> bool,
        ) -> bool {
            if count < max
                && self.seq(std::slice::from_ref(inner), i, &|j| {
                    (j > i || count < min) && self.repeat(inner, min, max, count + 1, j, k)
                })
            {
                return true;
            }
            count >= min && k(i)
        }
    }

    impl Regex {
        pub fn new(pattern: &str, icase: bool) -> Option<Self> {
            let mut parser = Parser {
                chars: pattern.chars().collect(),
                pos: 0,
                icase,
            };
            let nodes = parser.alt(0)?;
            (parser.pos == parser.chars.len() && !nodes.is_empty()).then_some(Self { nodes, icase })
        }

        pub fn is_match(&self, line: &str) -> bool {
            let text: Vec<char> = line.chars().take(1000).collect();
            let matcher = Matcher {
                text: &text,
                steps: Cell::new(50_000),
                icase: self.icase,
            };
            let anchored = matches!(self.nodes.first(), Some(Node::Start));
            let last = if anchored { 0 } else { text.len() };
            (0..=last).any(|start| matcher.seq(&self.nodes, start, &|_| true))
        }
    }
}

/// Lenient path glob: `*`/`**` match any run (including `/`), `?` one
/// character, `[..]` a class. Patterns without `/` also match the file name.
fn glob_match(pattern: &str, path: &str) -> bool {
    fn matches(p: &[char], s: &[char]) -> bool {
        match p.split_first() {
            None => s.is_empty(),
            Some(('*', rest)) => {
                let rest = if rest.first() == Some(&'*') {
                    &rest[1..]
                } else {
                    rest
                };
                (0..=s.len()).any(|i| matches(rest, &s[i..]))
            }
            Some(('?', rest)) => !s.is_empty() && matches(rest, &s[1..]),
            Some(('[', rest)) => {
                let Some(close) = rest.iter().position(|c| *c == ']') else {
                    return s.first() == Some(&'[') && matches(rest, &s[1..]);
                };
                let Some(c) = s.first() else {
                    return false;
                };
                let (negated, set) = match rest[..close].split_first() {
                    Some(('!' | '^', set)) => (true, set),
                    _ => (false, &rest[..close]),
                };
                let mut hit = false;
                let mut i = 0;
                while i < set.len() {
                    if i + 2 < set.len() && set[i + 1] == '-' {
                        hit |= (set[i]..=set[i + 2]).contains(c);
                        i += 3;
                    } else {
                        hit |= set[i] == *c;
                        i += 1;
                    }
                }
                hit != negated && matches(&rest[close + 1..], &s[1..])
            }
            Some((c, rest)) => s.first() == Some(c) && matches(rest, &s[1..]),
        }
    }
    let pattern = pattern.trim().trim_start_matches("./");
    if pattern.is_empty() {
        return true;
    }
    // Expand one level of {a,b} alternatives.
    if let (Some(open), Some(close)) = (pattern.find('{'), pattern.find('}')) {
        if open < close {
            return pattern[open + 1..close].split(',').any(|alt| {
                glob_match(
                    &format!("{}{alt}{}", &pattern[..open], &pattern[close + 1..]),
                    path,
                )
            });
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let full: Vec<char> = path.chars().collect();
    let name: Vec<char> = path.rsplit('/').next().unwrap_or(path).chars().collect();
    matches(&p, &full)
        || (!pattern.contains('/') && matches(&p, &name))
        || path.starts_with(&format!("{}/", pattern.trim_end_matches('/')))
}

fn arg_str<'a>(args: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    args.get(key)?.as_str()
}

fn arg_num(args: &serde_json::Value, key: &str) -> Option<i64> {
    match args.get(key)? {
        serde_json::Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        serde_json::Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// Map `./x`, `/app/x` and absolute paths under the workspace to repo-relative form.
fn normalize_tool_path(root: &Path, raw: &str) -> String {
    let mut p = raw.trim().replace('\\', "/");
    let root_str = root.to_string_lossy();
    for prefix in [format!("{root_str}/"), "/app/".to_owned()] {
        if let Some(rest) = p.strip_prefix(&prefix) {
            p = rest.to_owned();
        }
    }
    if p == root_str || p == "/app" {
        p.clear();
    }
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.to_owned();
    }
    let p = p.trim_end_matches('/');
    if p == "." {
        String::new()
    } else {
        p.to_owned()
    }
}

fn tool_walker(scope: &Path) -> ignore::Walk {
    let mut builder = ignore::WalkBuilder::new(scope);
    builder.hidden(false).sort_by_file_path(|a, b| a.cmp(b));
    let _ = builder.add_custom_ignore_patterns(&IgnoreSettings::default().custom_ignore_patterns);
    builder.build()
}

fn repo_files(root: &Path, scope: &Path, limit: usize) -> Vec<(String, PathBuf)> {
    tool_walker(scope)
        .flatten()
        .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
        .filter_map(|e| {
            let rel = e
                .path()
                .strip_prefix(root)
                .unwrap_or(e.path())
                .to_str()?
                .replace('\\', "/");
            (!rel.split('/').any(|s| s.eq_ignore_ascii_case(".git")))
                .then(|| (rel, e.path().to_owned()))
        })
        .take(limit)
        .collect()
}

fn closest_paths(root: &Path, wanted: &str) -> Vec<String> {
    let wanted = wanted.to_ascii_lowercase();
    let name = wanted.rsplit('/').next().unwrap_or(&wanted).to_owned();
    let stem = name.split('.').next().unwrap_or(&name).to_owned();
    let dirs: Vec<_> = wanted.split('/').rev().skip(1).collect();
    let mut scored: Vec<(std::cmp::Reverse<usize>, usize, String)> = repo_files(root, root, 60_000)
        .into_iter()
        .filter_map(|(rel, _)| {
            let lower = rel.to_ascii_lowercase();
            let file = lower.rsplit('/').next().unwrap_or(&lower);
            let mut score = if file == name {
                100
            } else if stem.len() >= 3 && file.contains(stem.as_str()) {
                40
            } else if name.len() >= 3 && lower.contains(name.as_str()) {
                30
            } else {
                0
            };
            if score == 0 {
                return None;
            }
            score += 5 * dirs
                .iter()
                .filter(|d| lower.split('/').any(|p| p == **d))
                .count();
            Some((std::cmp::Reverse(score), rel.len(), rel))
        })
        .collect();
    scored.sort();
    scored.into_iter().take(8).map(|(_, _, rel)| rel).collect()
}

fn not_found(root: &Path, path: &str) -> String {
    let close = closest_paths(root, path);
    if close.is_empty() {
        format!("ERROR: file not found: {path}. Use inspect op=list or op=search to locate it.")
    } else {
        format!(
            "ERROR: file not found: {path}. Closest repository paths:\n{}",
            close.join("\n")
        )
    }
}

fn clip(line: &str, max: usize) -> String {
    if line.chars().count() <= max {
        line.to_owned()
    } else {
        let mut out: String = line.chars().take(max).collect();
        out.push('…');
        out
    }
}

fn numbered_window(content: &str, start: usize, end: usize) -> String {
    let mut out = String::new();
    for (i, line) in content
        .lines()
        .enumerate()
        .skip(start - 1)
        .take(end + 1 - start)
    {
        let _ = writeln!(out, "{}| {}", i + 1, clip(line.trim_end_matches('\r'), 400));
    }
    out
}

const INSPECT_BYTES: u64 = 2 * 1024 * 1024;
const INSPECT_IMAGE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct InlineImage {
    mime: &'static str,
    data_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReadSpanMeta {
    cache_key: String,
    path: String,
    file_hash: String,
    content: String,
    start: usize,
    end: usize,
    total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InspectOutput {
    text: String,
    ok: bool,
    image: Option<InlineImage>,
    read_meta: Option<ReadSpanMeta>,
}

fn encode_base64_into(bytes: &[u8], out: &mut String) {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    out.reserve(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(chunk.get(1).copied().unwrap_or(0));
        let b2 = u32::from(chunk.get(2).copied().unwrap_or(0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
}

fn detect_image_mime(header: &[u8]) -> Option<&'static str> {
    if header.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2;
    while i + 1 < bytes.len() {
        if bytes[i] != 0xFF {
            break;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x00 || marker == 0x01 || marker == 0xD8 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = usize::from(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
        if seg_len < 2 {
            break;
        }
        if (0xC0..=0xC3).contains(&marker) && seg_len >= 7 && i + 7 <= bytes.len() {
            let h = u32::from(u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]));
            let w = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }
        if seg_len > bytes.len() - i {
            break;
        }
        i += seg_len;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 16 {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" if bytes.len() >= 30 => {
            let w = 1
                + (u32::from(bytes[24])
                    | (u32::from(bytes[25]) << 8)
                    | (u32::from(bytes[26]) << 16));
            let h = 1
                + (u32::from(bytes[27])
                    | (u32::from(bytes[28]) << 8)
                    | (u32::from(bytes[29]) << 16));
            Some((w, h))
        }
        b"VP8L" if bytes.len() >= 25 && bytes[20] == 0x2F => {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            Some((w, h))
        }
        b"VP8 "
            if bytes.len() >= 30 && (bytes[20] & 1) == 0 && bytes[23..26] == [0x9D, 0x01, 0x2A] =>
        {
            let w = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF);
            let h = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF);
            (w > 0 && h > 0).then_some((w, h))
        }
        _ => None,
    }
}

fn image_dimensions(mime: &str, bytes: &[u8]) -> Option<(u32, u32)> {
    match mime {
        "image/png" if bytes.len() >= 24 && &bytes[12..16] == b"IHDR" => {
            let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
            let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
            (w > 0 && h > 0).then_some((w, h))
        }
        "image/gif" if bytes.len() >= 10 => {
            let w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
            let h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
            (w > 0 && h > 0).then_some((w, h))
        }
        "image/jpeg" => jpeg_dimensions(bytes),
        "image/webp" => webp_dimensions(bytes),
        _ => None,
    }
}

fn format_image_summary(
    path: &str,
    mime: &str,
    dims: Option<(u32, u32)>,
    byte_len: usize,
) -> String {
    let size_kb = (byte_len as f64 / 1024.0).max(0.1);
    match dims {
        Some((w, h)) => format!("IMAGE {path} ({w}x{h}, {mime}, {size_kb:.1} KB)"),
        None => format!("IMAGE {path} (unknown, {mime}, {size_kb:.1} KB)"),
    }
}

fn read_text(path: &Path, terminal: bool) -> std::result::Result<String, String> {
    let error = |e| format!("ERROR: cannot read file: {e}");
    if terminal {
        let file = fs::File::open(path).map_err(error)?;
        let mut bytes = Vec::new();
        file.take(INSPECT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(error)?;
        if bytes.len() as u64 > INSPECT_BYTES {
            return Err("ERROR: file exceeds 2 MiB".into());
        }
        if bytes.contains(&0) {
            return Err("ERROR: binary file".into());
        }
        return String::from_utf8(bytes).map_err(|_| "ERROR: binary or non-UTF-8 file".into());
    }
    let bytes = fs::read(path).map_err(error)?;
    if bytes[..bytes.len().min(8000)].contains(&0) {
        return Err("ERROR: binary file".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn merge_seen_span(spans: &mut Vec<(usize, usize)>, span: (usize, usize)) {
    spans.push(span);
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for (s, e) in spans.drain(..) {
        if let Some(last) = merged.last_mut() {
            if s <= last.1.saturating_add(1) {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }
    *spans = merged;
}

type SeenReadSpans = HashMap<String, (String, Vec<(usize, usize)>)>;

fn apply_read_span_dedup(
    seen_reads: &mut SeenReadSpans,
    meta: &ReadSpanMeta,
    default_text: String,
) -> String {
    const SMALL_REREAD_LIMIT: usize = 25;
    const BOUNDARY_OVERLAP: usize = 5;

    let entry = seen_reads
        .entry(meta.cache_key.clone())
        .or_insert_with(|| (meta.file_hash.clone(), Vec::new()));
    if entry.0 != meta.file_hash {
        entry.0 = meta.file_hash.clone();
        entry.1.clear();
    }

    let req_len = meta.end.saturating_sub(meta.start) + 1;
    if entry.1.is_empty() || req_len <= SMALL_REREAD_LIMIT {
        merge_seen_span(&mut entry.1, (meta.start, meta.end));
        return default_text;
    }

    if entry
        .1
        .iter()
        .any(|&(s, e)| s <= meta.start && e >= meta.end)
    {
        return format!(
            "FILE {} (lines {}-{} of {}; already shown unchanged earlier in this session — reuse prior numbered lines, or request a <=25-line slice to re-anchor)",
            meta.path, meta.start, meta.end, meta.total
        );
    }

    let mut new_start = meta.start;
    let mut trimmed_leading = None;
    if let Some(&(_, e)) = entry
        .1
        .iter()
        .find(|&&(s, e)| s <= meta.start && meta.start <= e)
    {
        let candidate = (e + 1).saturating_sub(BOUNDARY_OVERLAP).max(meta.start);
        if candidate > meta.start {
            trimmed_leading = Some((meta.start, candidate - 1));
            new_start = candidate;
        }
    }

    let mut new_end = meta.end;
    let mut trimmed_trailing = None;
    if let Some(&(s, _)) = entry
        .1
        .iter()
        .find(|&&(s, e)| s <= meta.end && meta.end <= e)
    {
        let candidate = s
            .saturating_sub(1)
            .saturating_add(BOUNDARY_OVERLAP)
            .min(meta.end);
        if candidate < meta.end {
            trimmed_trailing = Some((candidate + 1, meta.end));
            new_end = candidate;
        }
    }

    if trimmed_leading.is_none() && trimmed_trailing.is_none() {
        merge_seen_span(&mut entry.1, (meta.start, meta.end));
        return default_text;
    }

    let mut out = format!(
        "FILE {} (lines {}-{} of {})\n",
        meta.path, meta.start, meta.end, meta.total
    );
    if let Some((a, b)) = trimmed_leading {
        let _ = writeln!(out, "[lines {a}-{b} already shown unchanged]");
    }
    out.push_str(&numbered_window(&meta.content, new_start, new_end));
    if let Some((a, b)) = trimmed_trailing {
        let _ = writeln!(out, "[lines {a}-{b} already shown unchanged]");
    }
    if meta.end < meta.total {
        let _ = write!(
            out,
            "[{} more lines; continue with start_line={}]",
            meta.total - meta.end,
            meta.end + 1
        );
    }
    merge_seen_span(&mut entry.1, (new_start, new_end));
    out.trim_end().to_owned()
}

fn inspect_read(
    root: &Path,
    args: &serde_json::Value,
    terminal: bool,
) -> std::result::Result<(String, Option<InlineImage>, Option<ReadSpanMeta>), String> {
    arg_str(args, "path").ok_or("ERROR: op=read requires `path`")?;
    let (path, full) = tool_scope(root, args, terminal)?;
    if full.is_dir() {
        return Err(format!(
            "ERROR: {path} is a directory; use op=list with path={path}"
        ));
    }
    let content = if terminal {
        let error = |e| format!("ERROR: cannot read file: {e}");
        let meta = fs::metadata(&full).map_err(error)?;
        if !meta.is_file() {
            return Err("ERROR: expected a regular file".into());
        }
        let mut file = fs::File::open(&full).map_err(error)?;
        let mut header = [0u8; 12];
        let mut header_len = 0usize;
        while header_len < header.len() {
            match file.read(&mut header[header_len..]) {
                Ok(0) => break,
                Ok(n) => header_len += n,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(error(e)),
            }
        }
        if let Some(mime) = detect_image_mime(&header[..header_len]) {
            if meta.len() > INSPECT_IMAGE_BYTES {
                return Err("ERROR: image exceeds 4 MiB".into());
            }
            let mut bytes =
                Vec::with_capacity((meta.len() as usize).min(INSPECT_IMAGE_BYTES as usize));
            bytes.extend_from_slice(&header[..header_len]);
            file.take(INSPECT_IMAGE_BYTES + 1 - header_len as u64)
                .read_to_end(&mut bytes)
                .map_err(error)?;
            if bytes.len() as u64 > INSPECT_IMAGE_BYTES {
                return Err("ERROR: image exceeds 4 MiB".into());
            }
            let dims = image_dimensions(mime, &bytes);
            let mut data_url = String::with_capacity(
                "data:".len() + mime.len() + ";base64,".len() + bytes.len().div_ceil(3) * 4,
            );
            data_url.push_str("data:");
            data_url.push_str(mime);
            data_url.push_str(";base64,");
            encode_base64_into(&bytes, &mut data_url);
            let image = InlineImage { mime, data_url };
            let summary = format_image_summary(&path, image.mime, dims, bytes.len());
            return Ok((summary, Some(image), None));
        }
        if meta.len() > INSPECT_BYTES {
            return Err("ERROR: expected a regular file of at most 2 MiB".into());
        }
        let mut bytes = Vec::with_capacity((meta.len() as usize).min(INSPECT_BYTES as usize));
        bytes.extend_from_slice(&header[..header_len]);
        file.take(INSPECT_BYTES + 1 - header_len as u64)
            .read_to_end(&mut bytes)
            .map_err(error)?;
        if bytes.len() as u64 > INSPECT_BYTES {
            return Err("ERROR: file exceeds 2 MiB".into());
        }
        if bytes.contains(&0) {
            return Err("ERROR: binary file".into());
        }
        String::from_utf8(bytes).map_err(|_| "ERROR: binary or non-UTF-8 file".to_owned())?
    } else {
        read_text(&full, false)?
    };
    let total = content.lines().count();
    if total == 0 {
        return Ok((format!("FILE {path} (empty)"), None, None));
    }
    let start = arg_num(args, "start_line").unwrap_or(1).max(1) as usize;
    if start > total {
        return Err(format!(
            "ERROR: start_line {start} is past the end of {path} ({total} lines)"
        ));
    }
    let mut end = arg_num(args, "end_line")
        .filter(|&e| e > 0)
        .map_or(start.saturating_add(119), |e| {
            (e.max(start as i64) as usize).min(start.saturating_add(239))
        })
        .min(total);
    let mut window = numbered_window(&content, start, end);
    if terminal {
        let budget = 10_000usize.saturating_sub(path.len() + 160);
        if window.len() > budget {
            let prefix = &window[..window.floor_char_boundary(budget)];
            window.truncate(prefix.rfind('\n').map_or(0, |i| i + 1));
            end = start - 1 + window.lines().count();
        }
    }
    let mut out = format!("FILE {path} (lines {start}-{end} of {total})\n");
    out.push_str(&window);
    if end < total {
        let _ = write!(
            out,
            "[{} more lines; continue with start_line={}]",
            total - end,
            end + 1
        );
    }
    let read_meta = (end >= start).then(|| {
        let cache_key = fs::canonicalize(&full)
            .unwrap_or(full)
            .to_string_lossy()
            .into_owned();
        let file_hash = sha256_hex(content.as_bytes());
        ReadSpanMeta {
            cache_key,
            path,
            file_hash,
            content,
            start,
            end,
            total,
        }
    });
    Ok((out.trim_end().to_owned(), None, read_meta))
}

fn tool_scope(
    root: &Path,
    args: &serde_json::Value,
    terminal: bool,
) -> std::result::Result<(String, PathBuf), String> {
    let raw = arg_str(args, "path").unwrap_or("").trim();
    if terminal && Path::new(raw).is_absolute() {
        if raw.contains('\0') {
            return Err("ERROR: NUL in path".into());
        }
        let full = PathBuf::from(raw);
        if !full.is_file() && !full.is_dir() {
            return Err(format!("ERROR: missing or non-regular path: {raw}"));
        }
        return Ok((raw.to_owned(), full));
    }
    let path = normalize_tool_path(root, raw);
    if path.is_empty() {
        return Ok((String::new(), root.to_owned()));
    }
    match checked_entry(root, &path, true) {
        Ok(full) if full.exists() => Ok((path, full)),
        Ok(_) => Err(not_found(root, &path)),
        Err(e) => Err(format!("ERROR: {e:#}")),
    }
}

const SEARCH_LINE_MAX_CHARS: usize = 180;

#[derive(Debug, Clone, PartialEq, Eq)]
enum SearchDisplayItem {
    Row {
        path: String,
        line: usize,
        sep: char,
        /// Exact clipped payload after `{path}{sep}{line}{sep} ` when that prefix fits strictly
        /// within `SEARCH_LINE_MAX_CHARS`; `None` when the prefix itself filled or exceeded the
        /// 180-char cap (must fall back to `ungrouped`).
        text: Option<String>,
        ungrouped: String,
    },
    Break,
}

impl SearchDisplayItem {
    fn row(path: &str, line: usize, sep: char, trimmed: &str) -> Self {
        let prefix = format!("{path}{sep}{line}{sep} ");
        let raw = format!("{prefix}{trimmed}");
        let ungrouped = clip(&raw, SEARCH_LINE_MAX_CHARS);
        let text = if prefix.chars().count() < SEARCH_LINE_MAX_CHARS {
            ungrouped.strip_prefix(&prefix).map(str::to_owned)
        } else {
            None
        };
        Self::Row {
            path: path.to_owned(),
            line,
            sep,
            text,
            ungrouped,
        }
    }

    fn ungrouped_len(&self) -> usize {
        match self {
            Self::Row { ungrouped, .. } => ungrouped.len(),
            Self::Break => 2,
        }
    }
}

fn decimal_len(mut n: usize) -> usize {
    let mut len = 1;
    while n >= 10 {
        n /= 10;
        len += 1;
    }
    len
}

fn is_groupable_search_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with("FILE ")
        && !path
            .chars()
            .any(|c| c.is_whitespace() || c == ':' || c == '\n' || c == '\r' || c.is_control())
}

fn looks_like_grouped_search_row(line: &str) -> bool {
    let bytes = line.as_bytes();
    let digit_end = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
    digit_end > 0
        && matches!(bytes.get(digit_end), Some(b':' | b'-'))
        && bytes.get(digit_end + 1) == Some(&b' ')
}

fn should_group_search_run(path: &str, run: &[SearchDisplayItem]) -> bool {
    if !is_groupable_search_path(path) {
        return false;
    }
    let mut row_count = 0usize;
    let mut ungrouped_bytes = 0usize;
    // Header line: "FILE {path}\n"
    let mut grouped_bytes = 5 + path.len() + 1;
    for item in run {
        match item {
            SearchDisplayItem::Row {
                line,
                sep,
                text,
                ungrouped,
                ..
            } => {
                let Some(text) = text.as_deref() else {
                    return false;
                };
                row_count += 1;
                ungrouped_bytes += ungrouped.len() + 1;
                // Row line: "{line}{sep} {text}\n"
                grouped_bytes += decimal_len(*line) + sep.len_utf8() + 1 + text.len() + 1;
            }
            SearchDisplayItem::Break => {
                // "--\n" contributes identically to both layouts.
                ungrouped_bytes += 3;
                grouped_bytes += 3;
            }
        }
    }
    row_count >= 2 && grouped_bytes < ungrouped_bytes
}

fn has_control_byte(path: &str) -> bool {
    path.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn render_ungrouped_search_display_items(items: &[SearchDisplayItem]) -> String {
    items
        .iter()
        .map(|item| match item {
            SearchDisplayItem::Row { ungrouped, .. } => ungrouped.as_str(),
            SearchDisplayItem::Break => "--",
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn render_search_display_items(items: &[SearchDisplayItem]) -> String {
    if items.iter().any(|item| match item {
        SearchDisplayItem::Row { path, .. } => has_control_byte(path),
        SearchDisplayItem::Break => false,
    }) {
        return render_ungrouped_search_display_items(items);
    }
    let mut out_lines: Vec<String> = Vec::with_capacity(items.len());
    let mut i = 0;
    while i < items.len() {
        match &items[i] {
            SearchDisplayItem::Break => {
                out_lines.push("--".to_owned());
                i += 1;
            }
            SearchDisplayItem::Row { path, .. } => {
                let run_start = i;
                let mut run_end = i + 1;
                let mut cursor = i + 1;
                while cursor < items.len() {
                    match &items[cursor] {
                        SearchDisplayItem::Row { path: p, .. } if p == path => {
                            cursor += 1;
                            run_end = cursor;
                        }
                        SearchDisplayItem::Break => {
                            cursor += 1;
                        }
                        SearchDisplayItem::Row { .. } => break,
                    }
                }
                let run = &items[run_start..run_end];
                let next_row_looks_grouped = items[run_end..].iter().find_map(|item| match item {
                    SearchDisplayItem::Row { ungrouped, .. } => {
                        Some(looks_like_grouped_search_row(ungrouped))
                    }
                    SearchDisplayItem::Break => None,
                }) == Some(true);

                if !next_row_looks_grouped && should_group_search_run(path, run) {
                    out_lines.push(format!("FILE {path}"));
                    for item in run {
                        match item {
                            SearchDisplayItem::Row {
                                line,
                                sep,
                                text: Some(text),
                                ..
                            } => out_lines.push(format!("{line}{sep} {text}")),
                            SearchDisplayItem::Row { ungrouped, .. } => {
                                out_lines.push(ungrouped.clone());
                            }
                            SearchDisplayItem::Break => out_lines.push("--".to_owned()),
                        }
                    }
                } else {
                    for item in run {
                        match item {
                            SearchDisplayItem::Row { ungrouped, .. } => {
                                out_lines.push(ungrouped.clone());
                            }
                            SearchDisplayItem::Break => out_lines.push("--".to_owned()),
                        }
                    }
                }
                i = run_end;
            }
        }
    }
    out_lines.join("\n")
}

fn inspect_search(
    root: &Path,
    args: &serde_json::Value,
    terminal: bool,
) -> std::result::Result<String, String> {
    let query = arg_str(args, "query")
        .filter(|q| !q.trim().is_empty())
        .ok_or("ERROR: op=search requires a non-empty `query`")?;
    if query.len() > 500 {
        return Err("ERROR: query is longer than 500 characters".into());
    }
    let (scope_name, scope) = tool_scope(root, args, terminal)?;
    if terminal
        && scope
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() > INSPECT_BYTES)
    {
        return Err("ERROR: file exceeds 2 MiB".into());
    }
    let glob = arg_str(args, "glob").filter(|g| !g.trim().is_empty());
    let max = arg_num(args, "max_results").unwrap_or(25).clamp(1, 40) as usize;
    let context = arg_num(args, "context").unwrap_or(0).clamp(0, 5) as usize;
    let icase = !query.chars().any(char::is_uppercase);
    let regex = mini_regex::Regex::new(query, icase);
    let needle = if icase {
        query.to_lowercase()
    } else {
        query.to_owned()
    };
    let is_match = |line: &str| match &regex {
        Some(re) => re.is_match(line),
        None if icase => line.to_lowercase().contains(&needle),
        None => line.contains(&needle),
    };
    let mut shown: Vec<SearchDisplayItem> = Vec::new();
    let mut shown_matches = 0usize;
    let mut chars = 0usize;
    let char_budget = if context > 0 { 8_000 } else { 6_000 };
    let (mut total, mut files) = (0usize, 0usize);
    for (rel, full) in repo_files(root, &scope, 30_000) {
        if glob.is_some_and(|g| !glob_match(g, &rel))
            || fs::metadata(&full).map_or(true, |m| m.len() > INSPECT_BYTES)
        {
            continue;
        }
        let content = match read_text(&full, terminal) {
            Ok(content) => content,
            Err(error) if terminal && full == scope => return Err(error),
            Err(_) => continue,
        };
        if context == 0 {
            let mut hit = false;
            for (i, line) in content.lines().enumerate() {
                if !is_match(line) {
                    continue;
                }
                hit = true;
                total += 1;
                let item = SearchDisplayItem::row(&rel, i + 1, ':', line.trim());
                let entry_len = item.ungrouped_len();
                if shown_matches < max && chars + entry_len < char_budget {
                    chars += entry_len + 1;
                    shown.push(item);
                    shown_matches += 1;
                }
            }
            files += usize::from(hit);
            continue;
        }
        let lines: Vec<&str> = content.lines().collect();
        let matches: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, line)| is_match(line).then_some(i))
            .collect();
        if matches.is_empty() {
            continue;
        }
        files += 1;
        total += matches.len();
        if shown_matches >= max || chars >= char_budget {
            continue;
        }
        let active_matches = &matches[..matches.len().min(max - shown_matches)];
        let match_set: BTreeSet<usize> = active_matches.iter().copied().collect();
        let last_line = lines.len() - 1;
        let mut windows: Vec<(usize, usize)> = Vec::new();
        for &m in active_matches {
            let start = m.saturating_sub(context);
            let end = (m + context).min(last_line);
            if let Some((_, prev_end)) = windows.last_mut() {
                if start <= *prev_end + 1 {
                    *prev_end = (*prev_end).max(end);
                    continue;
                }
            }
            windows.push((start, end));
        }
        for (win_start, win_end) in windows {
            let mut block: Vec<(SearchDisplayItem, bool)> =
                Vec::with_capacity(win_end - win_start + 1);
            for (offset, line) in lines[win_start..=win_end].iter().enumerate() {
                let idx = win_start + offset;
                let is_hit = match_set.contains(&idx);
                let sep = if is_hit { ':' } else { '-' };
                let item = SearchDisplayItem::row(&rel, idx + 1, sep, line.trim());
                block.push((item, is_hit));
            }
            let sep_cost = if shown.is_empty() { 0 } else { 3 };
            let first_hit_pos = block.iter().position(|(_, hit)| *hit).unwrap_or(0);
            let min_needed: usize = sep_cost
                + block[..=first_hit_pos]
                    .iter()
                    .map(|(item, _)| item.ungrouped_len() + 1)
                    .sum::<usize>();
            if chars + min_needed > char_budget {
                break;
            }
            if !shown.is_empty() {
                shown.push(SearchDisplayItem::Break);
                chars += 3;
            }
            for (item, is_hit) in block {
                let entry_len = item.ungrouped_len();
                if chars + entry_len + 1 > char_budget {
                    break;
                }
                chars += entry_len + 1;
                shown.push(item);
                if is_hit {
                    shown_matches += 1;
                }
            }
            if chars >= char_budget || shown_matches >= max {
                break;
            }
        }
    }
    let scope_label = if scope_name.is_empty() {
        "repository".to_owned()
    } else {
        scope_name
    };
    let kind = if regex.is_some() {
        "regex"
    } else {
        "literal (invalid regex)"
    };
    if total == 0 {
        return Ok(format!(
            "SEARCH {kind} {query:?} in {scope_label}: no matches"
        ));
    }
    let mut out = format!(
        "SEARCH {kind} {query:?} in {scope_label}: {total} match(es) in {files} file(s)\n{}",
        render_search_display_items(&shown)
    );
    if shown_matches < total {
        let _ = write!(
            out,
            "\n[showing {shown_matches} of {total} matches; narrow with path or glob]"
        );
    }
    Ok(out)
}

fn inspect_list(
    root: &Path,
    args: &serde_json::Value,
    terminal: bool,
) -> std::result::Result<String, String> {
    let (scope_name, scope) = tool_scope(root, args, terminal)?;
    let glob = arg_str(args, "glob").filter(|g| !g.trim().is_empty());
    let max = arg_num(args, "max_results").unwrap_or(60).clamp(1, 120) as usize;
    let paths: Vec<_> = repo_files(root, &scope, 60_000)
        .into_iter()
        .map(|(rel, _)| rel)
        .filter(|rel| glob.is_none_or(|g| glob_match(g, rel)))
        .collect();
    let label = if scope_name.is_empty() {
        "."
    } else {
        &scope_name
    };
    let mut out = format!("LIST {label}: {} file(s)\n", paths.len());
    out.push_str(&paths[..paths.len().min(max)].join("\n"));
    if paths.len() > max {
        let _ = write!(
            out,
            "\n[... {} more; narrow with path or glob]",
            paths.len() - max
        );
    }
    Ok(out.trim_end().to_owned())
}

fn execute_inspect(root: &Path, args: &serde_json::Value, terminal: bool) -> InspectOutput {
    let result = match arg_str(args, "op").map(str::trim) {
        Some("read") => inspect_read(root, args, terminal),
        Some("search") => inspect_search(root, args, terminal).map(|text| (text, None, None)),
        Some("list") => inspect_list(root, args, terminal).map(|text| (text, None, None)),
        other => Err(format!(
            "ERROR: unknown op {other:?}; use read, search or list"
        )),
    };
    let (mut text, ok, image, read_meta) = match result {
        Ok((text, image, read_meta)) => (text, true, image, read_meta),
        Err(text) => (text, false, None, None),
    };
    if terminal && text.len() > 20_000 {
        let end = text.floor_char_boundary(19_960);
        text.truncate(text[..end].rfind('\n').unwrap_or(end));
        text.push_str("\n[truncated at 20 KB]");
    }
    InspectOutput {
        text,
        ok,
        image,
        read_meta,
    }
}

fn line_of(content: &str, pos: usize) -> usize {
    content[..pos].bytes().filter(|&b| b == b'\n').count() + 1
}

/// Strip `12| ` / `12 | ` prefixes copied from inspect output.
fn strip_line_prefixes(text: &str) -> Option<String> {
    let mut stripped = Vec::new();
    let mut any = false;
    for line in text.split('\n') {
        if line.trim().is_empty() {
            stripped.push(line.to_owned());
            continue;
        }
        let trimmed = line.trim_start();
        let digits = trimmed.bytes().take_while(u8::is_ascii_digit).count();
        let rest = trimmed[digits..].trim_start_matches(' ');
        let rest = (digits > 0).then(|| rest.strip_prefix('|')).flatten()?;
        any = true;
        stripped.push(rest.strip_prefix(' ').unwrap_or(rest).to_owned());
    }
    any.then(|| stripped.join("\n"))
}

enum Exact {
    Applied(String),
    Missing,
    Ambiguous(Vec<usize>),
}

fn exact_replace(content: &str, search: &str, replace: &str, hint: Option<usize>) -> Exact {
    let positions: Vec<_> = content.match_indices(search).map(|(i, _)| i).collect();
    let pos = match positions.as_slice() {
        [] => return Exact::Missing,
        [pos] => *pos,
        _ => {
            let lines: Vec<_> = positions.iter().map(|&p| line_of(content, p)).collect();
            let Some(hint) = hint else {
                return Exact::Ambiguous(lines);
            };
            let mut ranked: Vec<_> = lines
                .iter()
                .zip(&positions)
                .map(|(line, pos)| (line.abs_diff(hint), *pos))
                .collect();
            ranked.sort_unstable();
            if ranked[0].0 == ranked[1].0 {
                return Exact::Ambiguous(lines);
            }
            ranked[0].1
        }
    };
    Exact::Applied(format!(
        "{}{replace}{}",
        &content[..pos],
        &content[pos + search.len()..]
    ))
}

fn find_snippet_anchor(content: &str, search: &str, hint: Option<usize>) -> Option<usize> {
    let file_lines: Vec<_> = content.lines().map(str::trim).collect();
    search
        .lines()
        .enumerate()
        .filter(|(_, l)| l.trim().len() >= 4)
        .find_map(|(offset, l)| {
            let needle = l.trim();
            let hits: Vec<_> = file_lines
                .iter()
                .enumerate()
                .filter(|(_, f)| **f == needle)
                .map(|(i, _)| i + 1)
                .collect();
            let best = match hint {
                Some(h) => hits.iter().min_by_key(|n| n.abs_diff(h + offset)).copied(),
                None => hits.first().copied(),
            }?;
            Some(best.saturating_sub(offset).max(1))
        })
        .or(hint)
}

/// Exact first, then start_line disambiguation, then the patch engine's
/// whitespace/indent/fuzzy tiers. Errors preserve patch-engine rejection details
/// and label staged provisional text vs persisted on-disk lines truthfully.
fn apply_replace_with_persisted(
    path: &str,
    content: &str,
    persisted: Option<&str>,
    search: &str,
    replace: &str,
    hint: Option<usize>,
) -> std::result::Result<(String, Option<String>), String> {
    if search.is_empty() {
        return Err("`search` is empty; use op=create for new files".into());
    }
    let crlf = content.contains("\r\n") && !search.contains('\r');
    let variants = if crlf {
        vec![
            (search.to_owned(), replace.to_owned()),
            (search.replace('\n', "\r\n"), replace.replace('\n', "\r\n")),
        ]
    } else {
        vec![(search.to_owned(), replace.to_owned())]
    };
    for (s, r) in &variants {
        match exact_replace(content, s, r, hint) {
            Exact::Applied(new) => return Ok((new, None)),
            Exact::Ambiguous(lines) => {
                let lines: Vec<_> = lines.iter().map(usize::to_string).collect();
                return Err(format!(
                    "`search` matches {} locations in {path} (lines {}). Add surrounding lines to make it unique or set start_line to the intended location.",
                    lines.len(),
                    lines.join(", ")
                ));
            }
            Exact::Missing => {}
        }
    }
    let trim_nl = |s: &str| {
        s.strip_suffix("\r\n")
            .or_else(|| s.strip_suffix('\n'))
            .unwrap_or(s)
            .to_owned()
    };
    let mut hunk =
        patch_engine::SearchReplaceHunk::from_blocks(&trim_nl(search), &trim_nl(replace));
    hunk.line_hint = hint;
    let engine_reason = match patch_engine::apply_hunks(content, &[hunk], path) {
        Ok(out) => {
            let note = format!(
                "matched with {:?} tier ({:.0}% confidence)",
                out.telemetry.strategy,
                out.telemetry.confidence * 100.0
            );
            return Ok((
                patch_engine::restore_line_endings(content, out.content),
                Some(note),
            ));
        }
        Err(err) => err.to_string(),
    };
    if let Some(clean) = strip_line_prefixes(search) {
        let clean_replace = strip_line_prefixes(replace).unwrap_or_else(|| replace.to_owned());
        if let Ok((new, _)) =
            apply_replace_with_persisted(path, content, persisted, &clean, &clean_replace, hint)
        {
            return Ok((new, Some("stripped copied line-number prefixes".into())));
        }
    }
    let mut message = if engine_reason.contains("Ambiguous") {
        format!("`search` rejected in {path}: {engine_reason}")
    } else {
        format!("`search` text not found in {path} ({engine_reason}).")
    };
    if strip_line_prefixes(search).is_some() {
        message.push_str(" It contains line-number prefixes like `12| ` copied from inspect output; copy only the code after `| `.");
    }
    let is_staged_provisional = persisted != Some(content);
    let total = content.lines().count();
    let anchor = find_snippet_anchor(content, search, hint);
    match anchor {
        Some(center) if total > 0 => {
            let start = center.min(total).saturating_sub(10).max(1);
            let end = (start + 29).min(total);
            if is_staged_provisional {
                let _ = write!(
                    message,
                    "\nStaged lines (uncommitted provisional buffer): {path} ({start}-{end})\n{}",
                    numbered_window(content, start, end)
                );
                match persisted {
                    Some(orig) if !orig.is_empty() => {
                        let orig_total = orig.lines().count();
                        let orig_center = find_snippet_anchor(orig, search, hint)
                            .unwrap_or(center)
                            .min(orig_total)
                            .max(1);
                        let orig_start = orig_center.saturating_sub(4).max(1);
                        let orig_end = (orig_start + 9).min(orig_total);
                        let _ = write!(
                            message,
                            "Current lines on disk: {path} ({orig_start}-{orig_end})\n{}",
                            numbered_window(orig, orig_start, orig_end)
                        );
                    }
                    Some(_) => {
                        let _ = write!(message, "Current lines on disk: {path} (empty file)");
                    }
                    None => {
                        let _ = write!(
                            message,
                            "Current lines on disk: {path} (file does not exist on disk yet)"
                        );
                    }
                }
            } else {
                let _ = write!(
                    message,
                    "\nCurrent lines on disk: {path} ({start}-{end})\n{}",
                    numbered_window(content, start, end)
                );
            }
        }
        _ => message.push_str(" Use inspect op=read to view the current text."),
    }
    Err(message.trim_end().to_owned())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AppliedHunk {
    start_line: usize,
    added: usize,
    removed: usize,
}

fn myers_diff_ops(a: &[&str], b: &[&str]) -> Option<Vec<u8>> {
    const MAX_D: usize = 256;
    let n = a.len();
    let m = b.len();
    if n == 0 && m == 0 {
        return Some(Vec::new());
    }
    let max_d = MAX_D.min(n + m);
    let offset = max_d as isize;
    let mut v = vec![0isize; 2 * max_d + 1];
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let mut found_d = None;

    for d in 0..=max_d {
        let di = d as isize;
        for k in (-di..=di).step_by(2) {
            let idx = (k + offset) as usize;
            let mut x = if d == 0 {
                0
            } else if k == -di
                || (k != di && v[(k - 1 + offset) as usize] < v[(k + 1 + offset) as usize])
            {
                v[(k + 1 + offset) as usize]
            } else {
                v[(k - 1 + offset) as usize] + 1
            };
            let mut y = x - k;
            while x >= 0
                && y >= 0
                && (x as usize) < n
                && (y as usize) < m
                && a[x as usize] == b[y as usize]
            {
                x += 1;
                y += 1;
            }
            v[idx] = x;
            if x >= 0 && y >= 0 && (x as usize) == n && (y as usize) == m {
                trace.push(v.clone());
                found_d = Some(d);
                break;
            }
        }
        if found_d.is_some() {
            break;
        }
        trace.push(v.clone());
    }
    let final_d = found_d?;

    let mut ops: Vec<u8> = Vec::with_capacity(n + m);
    let mut x = n as isize;
    let mut y = m as isize;
    for d in (1..=final_d).rev() {
        let prev_v = &trace[d - 1];
        let k = x - y;
        let di = d as isize;
        let prev_k = if k == -di
            || (k != di && prev_v[(k - 1 + offset) as usize] < prev_v[(k + 1 + offset) as usize])
        {
            k + 1
        } else {
            k - 1
        };
        let prev_x = prev_v[(prev_k + offset) as usize];
        let prev_y = prev_x - prev_k;
        while x > prev_x && y > prev_y {
            ops.push(0);
            x -= 1;
            y -= 1;
        }
        if x == prev_x {
            ops.push(2);
            y -= 1;
        } else {
            ops.push(1);
            x -= 1;
        }
    }
    while x > 0 && y > 0 {
        ops.push(0);
        x -= 1;
        y -= 1;
    }
    ops.reverse();
    Some(ops)
}

fn myers_diff_hunks(a: &[&str], b: &[&str], line_offset: usize) -> Option<Vec<AppliedHunk>> {
    let ops = myers_diff_ops(a, b)?;
    let mut hunks = Vec::new();
    let mut b_idx = 0usize;
    let mut cur: Option<AppliedHunk> = None;
    for op in ops {
        match op {
            0 => {
                if let Some(h) = cur.take() {
                    hunks.push(h);
                }
                b_idx += 1;
            }
            1 => {
                let h = cur.get_or_insert(AppliedHunk {
                    start_line: line_offset + b_idx + 1,
                    added: 0,
                    removed: 0,
                });
                h.removed += 1;
            }
            _ => {
                let h = cur.get_or_insert(AppliedHunk {
                    start_line: line_offset + b_idx + 1,
                    added: 0,
                    removed: 0,
                });
                h.added += 1;
                b_idx += 1;
            }
        }
    }
    if let Some(h) = cur {
        hunks.push(h);
    }
    Some(hunks)
}

fn diff_stat(before: Option<&str>, after: Option<&str>) -> String {
    match (before, after) {
        (None, Some(after)) => format!("+{} new", after.lines().count()),
        (Some(_), None) => "deleted".into(),
        (Some(before), Some(after)) => {
            if before == after {
                return "unchanged".into();
            }
            let a: Vec<_> = before.lines().collect();
            let b: Vec<_> = after.lines().collect();
            let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
            let suffix = a[prefix..]
                .iter()
                .rev()
                .zip(b[prefix..].iter().rev())
                .take_while(|(x, y)| x == y)
                .count();
            let a_mid = &a[prefix..a.len() - suffix];
            let b_mid = &b[prefix..b.len() - suffix];
            if let Some(hunks) = myers_diff_hunks(a_mid, b_mid, prefix) {
                if hunks.is_empty() {
                    return "+0/-0".into();
                }
                let total_added: usize = hunks.iter().map(|h| h.added).sum();
                let total_removed: usize = hunks.iter().map(|h| h.removed).sum();
                let mut ranges: Vec<String> = hunks
                    .iter()
                    .take(4)
                    .map(|h| {
                        if h.added > 1 {
                            format!("L{}-{}", h.start_line, h.start_line + h.added - 1)
                        } else {
                            format!("L{}", h.start_line)
                        }
                    })
                    .collect();
                if hunks.len() > 4 {
                    ranges.push(format!("+{} more", hunks.len() - 4));
                }
                return format!("+{total_added}/-{total_removed} @ {}", ranges.join(", "));
            }
            let removed = a_mid.len();
            let added = b_mid.len();
            let range = if added > 1 {
                format!("L{}-{}", prefix + 1, prefix + added)
            } else {
                format!("L{}", prefix + 1)
            };
            format!("+{added}/-{removed} @ {range}")
        }
        (None, None) => "unchanged".into(),
    }
}

const SYNTAX_CHECK: &str = r#"import sys
bad = 0
for f in sys.argv[1:]:
    try:
        compile(open(f, 'rb').read(), f, 'exec', dont_inherit=True)
    except SyntaxError as e:
        bad = 1
        print(f"{f}:{e.lineno}:{e.offset}: {type(e).__name__}: {e.msg}")
        if e.text:
            print('    ' + e.text.rstrip())
sys.exit(bad)
"#;

#[derive(Debug, Clone, PartialEq, Eq)]
enum PythonSyntaxOutcome {
    Ok,
    SyntaxError {
        detail: String,
        first_location: Option<(String, usize)>,
    },
    ValidatorUnavailable(String),
}

fn resolve_python_syntax_interpreter(root: &Path, path_env: &std::ffi::OsStr) -> Option<PathBuf> {
    let dirs: Vec<_> = std::env::split_paths(path_env)
        .map(|p| root.join(p))
        .collect();
    if let Some(test_py) = detect_test_python(root, &dirs) {
        let p = Path::new(&test_py);
        return Some(if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        });
    }
    for name in ["python3", "python"] {
        if let Some(found) = dirs
            .iter()
            .map(|dir| dir.join(name))
            .find(|p| is_executable_file(p))
        {
            return Some(found);
        }
    }
    acp_service::find_executable("python3").or_else(|| acp_service::find_executable("python"))
}

fn parse_python_syntax_location(detail: &str) -> Option<(String, usize)> {
    for line in detail.lines() {
        let t = line.trim();
        let Some((head, _msg)) = t.split_once(": ") else {
            continue;
        };
        // Format: `{file}:{lineno}:{offset}`
        let mut parts = head.rsplitn(3, ':');
        let _col = parts.next()?;
        let line_str = parts.next()?;
        let file = parts.next()?;
        if let Ok(lineno) = line_str.parse::<usize>() {
            if lineno >= 1 && !file.is_empty() {
                return Some((file.to_owned(), lineno));
            }
        }
    }
    None
}

fn format_python_rollback_context(
    root: &Path,
    base: &Path,
    edits: &[Edit],
    first_location: Option<&(String, usize)>,
) -> String {
    let Some((file, lineno)) = first_location else {
        return String::new();
    };
    let Some(edit) = edits
        .iter()
        .find(|e| display_edit_path(root, base, &e.name) == *file || e.name == *file)
    else {
        return String::new();
    };
    let mut out = String::new();
    if let Some(proposed) = edit.after.as_deref() {
        let total = proposed.lines().count();
        if total > 0 {
            let center = (*lineno).min(total).max(1);
            let start = center.saturating_sub(1).max(1);
            let end = (center + 1).min(total);
            let _ = write!(
                out,
                "\nProposed lines ({file} {start}-{end}):\n{}",
                numbered_window(proposed, start, end)
            );
        }
    }
    match edit.before.as_deref() {
        Some(orig) if !orig.is_empty() => {
            let total = orig.lines().count();
            let center = (*lineno).min(total).max(1);
            let start = center.saturating_sub(1).max(1);
            let end = (center + 1).min(total);
            let _ = write!(
                out,
                "Original anchor lines on disk ({file} {start}-{end}):\n{}",
                numbered_window(orig, start, end)
            );
        }
        Some(_) => {
            let _ = writeln!(out, "Original anchor lines on disk ({file}): (empty file)");
        }
        None => {
            let _ = writeln!(
                out,
                "Original anchor lines on disk ({file}): (new file; not on disk)"
            );
        }
    }
    out.trim_end().to_owned()
}

fn format_rollback_outcome(rollback: Result<()>) -> String {
    match rollback {
        Ok(()) => "All edits in this batch were rolled back cleanly.".into(),
        Err(r) => format!("Rollback FAILED (recovery backup retained): {r:#}"),
    }
}

/// Compile edited Python files without writing bytecode into the checkout,
/// aligning interpreter resolution with `Test Python` (pytest shebang / .venv / conda testbed).
async fn python_syntax(
    root: &Path,
    files: &[String],
    terminal_mode: bool,
) -> Option<PythonSyntaxOutcome> {
    if files.is_empty() {
        return None;
    }
    let path_env = if terminal_mode {
        std::env::var_os("PATH").unwrap_or_default()
    } else {
        std::ffi::OsString::from(acp_service::build_enriched_path())
    };
    let Some(python) = resolve_python_syntax_interpreter(root, &path_env) else {
        return Some(PythonSyntaxOutcome::ValidatorUnavailable(
            "no python interpreter found".into(),
        ));
    };
    let mut cmd = Command::new(&python);
    cmd.arg("-c")
        .arg(SYNTAX_CHECK)
        .args(files)
        .current_dir(root)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    if !terminal_mode {
        cmd.env("PATH", acp_service::build_enriched_path());
    }
    let output = timeout(Duration::from_secs(30), cmd.output()).await;
    Some(match output {
        Ok(Ok(out)) if out.status.success() => PythonSyntaxOutcome::Ok,
        Ok(Ok(out)) => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            let text = if stdout.is_empty() { stderr } else { stdout };
            let is_syntax_err = text.contains("SyntaxError:")
                || text.contains("IndentationError:")
                || text.contains("TabError:")
                || parse_python_syntax_location(&text).is_some();
            if is_syntax_err {
                let first_location = parse_python_syntax_location(&text);
                PythonSyntaxOutcome::SyntaxError {
                    detail: clip(&text, 1500),
                    first_location,
                }
            } else {
                let reason = if text.is_empty() {
                    format!("checker exited with {}", out.status)
                } else {
                    clip(&text, 300)
                };
                PythonSyntaxOutcome::ValidatorUnavailable(reason)
            }
        }
        Ok(Err(e)) => {
            PythonSyntaxOutcome::ValidatorUnavailable(format!("failed to spawn checker: {e}"))
        }
        Err(_) => PythonSyntaxOutcome::ValidatorUnavailable("syntax checker timed out".into()),
    })
}

#[derive(Default)]
struct HybridState {
    terminal_mode: bool,
    edited: BTreeSet<String>,
    nudged: bool,
    verified: bool,
    first_edit: Option<bool>,
    last_edit_turn: Option<usize>,
    last_verify_turn: Option<usize>,
    last_exec_verify_ok_turn: Option<usize>,
    only_filtered_test_since_edit: bool,
    latest_exec_verify_zero_tests: bool,
    pre_completion_gate_fired: bool,
    filtered_hint_emitted: bool,
    failed_call_counts: HashMap<(String, String), usize>,
    seen_reads: SeenReadSpans,
}

// Backups must always receive relative keys. In an unrestricted container,
// anchor the whole batch at / so mixed workspace and absolute edits share
// one transaction, including when rolling back a dry run.
fn edit_base<'a>(root: &'a Path, terminal: bool, editable_root: Option<&str>) -> &'a Path {
    if terminal && editable_root.is_none() {
        Path::new("/")
    } else {
        root
    }
}

fn terminal_edit_key(root: &Path, base: &Path, raw: &str) -> Result<String> {
    let path = Path::new(raw.trim());
    ensure!(
        !raw.contains('\0') && !path.components().any(|p| p == Component::ParentDir),
        "Invalid edit path: {raw:?}"
    );
    let mut full = root.join(path);
    if path.is_absolute() {
        // Resolve aliases such as /tmp and /etc on macOS, including for creates.
        if let Some(parent) = full
            .parent()
            .and_then(|p| p.ancestors().find(|p| p.exists()))
        {
            full = parent.canonicalize()?.join(full.strip_prefix(parent)?);
        }
    }
    let key = full
        .strip_prefix(base)
        .context("Path outside the editable workspace")?;
    Ok(key.to_str().context("Invalid path encoding")?.to_owned())
}

fn display_edit_path(root: &Path, base: &Path, key: &str) -> String {
    let full = base.join(key);
    full.strip_prefix(root)
        .unwrap_or(&full)
        .to_string_lossy()
        .into_owned()
}

impl Checkpoint {
    async fn stage(
        root: &Path,
        changes: Vec<(String, Option<String>, Option<String>)>,
    ) -> Result<Self> {
        let mut edits = Vec::new();
        let mut new_dirs = BTreeSet::new();
        for (name, before, after) in changes {
            let path = root.join(&name);
            for dir in path.ancestors().skip(1).take_while(|p| !p.exists()) {
                new_dirs.insert(dir.to_owned());
            }
            let permissions = if before.is_some() {
                Some(fs::metadata(&path)?.permissions())
            } else {
                None
            };
            edits.push(Edit {
                name,
                before,
                after,
                permissions,
                in_place_attempted: false,
            });
        }
        let paths = edits.iter().map(|e| PathBuf::from(&e.name)).collect();
        let backup_id = review_service::backup_files(root, paths).await?;
        Ok(Self {
            backup_id,
            edits,
            applied: 0,
            new_dirs,
        })
    }
}

impl Transaction {
    /// Combine all checkpoints into one change set against the original files.
    fn combined_operations(&self, root: &Path, base: &Path) -> Vec<ChangeOperation> {
        let mut states: BTreeMap<&str, (Option<&String>, Option<&String>)> = BTreeMap::new();
        for turn in &self.turns {
            for edit in &turn.edits[..turn.applied] {
                states
                    .entry(&edit.name)
                    .or_insert((edit.before.as_ref(), None))
                    .1 = edit.after.as_ref();
            }
        }
        states
            .into_iter()
            .filter(|(_, (before, after))| before != after)
            .map(|(name, (before, after))| match (before, after) {
                (_, Some(content)) => ChangeOperation::Modify {
                    file_path: display_edit_path(root, base, name),
                    content: content.clone(),
                    is_new_file: before.is_none(),
                    match_info: None,
                },
                (before, None) => ChangeOperation::Delete {
                    file_path: display_edit_path(root, base, name),
                    expected_content: before.cloned(),
                },
            })
            .collect()
    }
}

async fn tool_edit(
    root: &Path,
    args: &serde_json::Value,
    txn: &mut Transaction,
    state: &mut HybridState,
    result: &mut HarnessRunResult,
    editable_root: Option<&str>,
) -> (String, bool) {
    let outcome = stage_edits(root, args, txn, editable_root, state.terminal_mode).await;
    let ok = outcome.is_ok();
    result.first_try_apply_ok = *state.first_edit.get_or_insert(ok);
    match outcome {
        Ok((summary, changed, syntax)) => {
            if !changed.is_empty() {
                state.verified = false;
                state.only_filtered_test_since_edit = false;
                state.latest_exec_verify_zero_tests = false;
            }
            state.edited.extend(changed);
            result.apply_ok = !state.edited.is_empty();

            match syntax {
                Some(s) => (format!("{summary} | {s}"), true),
                None => (summary, true),
            }
        }
        Err((message, rolled_back)) => {
            result.edit_failures += 1;
            result.rollbacks += usize::from(rolled_back);
            (message, false)
        }
    }
}

type StagedEdits = (String, Vec<String>, Option<String>);

/// Replace 1-based inclusive line range `start_line..=end_line` with `replace`,
/// preserving the provided line ending style (`eol`) and trailing newline discipline.
/// An empty `replace` deletes the targeted lines cleanly.
fn apply_line_range_replace_with_style(
    path: &str,
    content: &str,
    start_line: usize,
    end_line: usize,
    replace: &str,
    eol: &str,
    had_trailing_nl: bool,
) -> std::result::Result<String, String> {
    if content.is_empty() {
        return Err(format!(
            "{path} is empty; use op=create to write new content"
        ));
    }
    let mut spans = Vec::new();
    let mut offset = 0usize;
    for slice in content.split_inclusive('\n') {
        spans.push((offset, offset + slice.len()));
        offset += slice.len();
    }
    let total_lines = spans.len();
    if start_line == 0 || end_line < start_line || end_line > total_lines {
        return Err(format!(
            "line range {start_line}..={end_line} is out of bounds for {path} ({total_lines} lines; expected 1 <= start_line <= end_line <= {total_lines})"
        ));
    }
    let mut prefix = &content[..spans[start_line - 1].0];
    let suffix = &content[spans[end_line - 1].1..];
    if replace.is_empty() {
        if suffix.is_empty() && !had_trailing_nl {
            prefix = prefix
                .strip_suffix("\r\n")
                .or_else(|| prefix.strip_suffix('\n'))
                .unwrap_or(prefix);
        }
        return Ok(format!("{prefix}{suffix}"));
    }
    let replacement_lines: Vec<&str> = replace.lines().collect();
    let mut middle = replacement_lines.join(eol);
    if !suffix.is_empty() || had_trailing_nl {
        middle.push_str(eol);
    }
    Ok(format!("{prefix}{middle}{suffix}"))
}

enum ParsedEditOp<'a> {
    Create(&'a str),
    Delete,
    SearchReplace {
        search: &'a str,
        replace: &'a str,
        hint: Option<usize>,
    },
}

struct ParsedEdit<'a> {
    idx: usize,
    path: String,
    display: String,
    op: ParsedEditOp<'a>,
}

struct LineRangeEdit<'a> {
    start_line: usize,
    end_line: usize,
    idx: usize,
    display: String,
    replace: &'a str,
}

/// Apply a batch in memory, then commit atomically. On failure nothing
/// changes on disk; the bool reports whether a partial write was rolled back.
async fn stage_edits(
    root: &Path,
    args: &serde_json::Value,
    txn: &mut Transaction,
    editable_root: Option<&str>,
    terminal: bool,
) -> std::result::Result<StagedEdits, (String, bool)> {
    let base = edit_base(root, terminal, editable_root);
    let fail = |m: String| (m, false);
    let edits = args
        .get("edits")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| fail("ERROR: `edits` must be an array of edit objects".into()))?;
    if edits.is_empty() || edits.len() > 64 {
        return Err(fail(format!(
            "ERROR: `edits` must contain 1-64 items (got {})",
            edits.len()
        )));
    }
    let total = edits.len();
    let edit_err = |k: usize, display: &str, m: String| {
        fail(format!(
            "ERROR: edit {}/{total} ({display}) failed: {m}\nNo edits were applied (the batch is atomic).",
            k + 1
        ))
    };
    let mut original: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut current: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut parsed: Vec<ParsedEdit<'_>> = Vec::with_capacity(total);
    let mut line_range_by_path: BTreeMap<String, Vec<LineRangeEdit<'_>>> = BTreeMap::new();
    let mut create_or_delete_by_path: BTreeMap<String, (usize, String)> = BTreeMap::new();

    for (k, edit) in edits.iter().enumerate() {
        let raw = arg_str(edit, "path").unwrap_or("");
        let path = if terminal {
            terminal_edit_key(root, base, raw).map_err(|e| fail(format!("ERROR: {e:#}")))?
        } else {
            normalize_tool_path(root, raw)
        };
        let display = display_edit_path(root, base, &path);
        if raw.trim().is_empty() || path.is_empty() {
            return Err(edit_err(k, &display, "missing `path`".into()));
        }
        if let Err(e) = checked_path(base, &path) {
            return Err(edit_err(k, &display, format!("{e:#}")));
        }
        if let Err(msg) = check_editable_root(&path, editable_root) {
            return Err(fail(if total > 1 {
                format!("{msg}\nNo edits were applied (the batch is atomic).")
            } else {
                msg
            }));
        }
        if !current.contains_key(&path) {
            let text = match read_target(base, &path) {
                Ok(text) => text,
                Err(e) => return Err(edit_err(k, &display, format!("{e:#}"))),
            };
            original.insert(path.clone(), text.clone());
            current.insert(path.clone(), text);
        }
        let op_name = arg_str(edit, "op").map(str::trim).unwrap_or("replace");
        let parsed_op = match op_name {
            "create" => {
                let Some(content) = arg_str(edit, "content").or_else(|| arg_str(edit, "replace"))
                else {
                    return Err(edit_err(k, &display, "op=create requires `content`".into()));
                };
                create_or_delete_by_path
                    .entry(path.clone())
                    .or_insert_with(|| (k, display.clone()));
                ParsedEditOp::Create(content)
            }
            "delete" => {
                create_or_delete_by_path
                    .entry(path.clone())
                    .or_insert_with(|| (k, display.clone()));
                ParsedEditOp::Delete
            }
            "replace" => {
                let raw_search = arg_str(edit, "search");
                let non_empty_search = raw_search.filter(|s| !s.is_empty());
                let raw_start = arg_num(edit, "start_line");
                let raw_end = arg_num(edit, "end_line").filter(|n| *n > 0);
                let Some(replace) = arg_str(edit, "replace") else {
                    return Err(edit_err(
                        k,
                        &display,
                        "op=replace requires `replace` plus either `search` or `start_line`+`end_line`"
                            .into(),
                    ));
                };
                if let Some(search) = non_empty_search {
                    let hint = raw_start.filter(|n| *n > 0).map(|n| n as usize);
                    ParsedEditOp::SearchReplace {
                        search,
                        replace,
                        hint,
                    }
                } else if let (Some(start), Some(end)) = (raw_start, raw_end) {
                    if start <= 0 || end < start {
                        let mut msg = format!(
                            "invalid line range {start}..={end}; expected 1 <= start_line <= end_line"
                        );
                        if start > 0 && end < start {
                            let _ = write!(
                                msg,
                                " To insert before line {start} without deleting it, use search/replace or start_line={start}, end_line={start} keeping line {start} in replace."
                            );
                        }
                        return Err(edit_err(k, &display, msg));
                    }
                    let (start_line, end_line) = (start as usize, end as usize);
                    line_range_by_path
                        .entry(path.clone())
                        .or_default()
                        .push(LineRangeEdit {
                            start_line,
                            end_line,
                            idx: k,
                            display: display.clone(),
                            replace,
                        });
                    continue;
                } else if raw_search == Some("") {
                    return Err(edit_err(
                        k,
                        &display,
                        "`search` is empty; pass `start_line`+`end_line` for line-range replace or use op=create for new files"
                            .into(),
                    ));
                } else {
                    return Err(edit_err(
                        k,
                        &display,
                        "op=replace requires `search` (or both `start_line` and `end_line`) and `replace`"
                            .into(),
                    ));
                }
            }
            other => {
                return Err(edit_err(
                    k,
                    &display,
                    format!("unknown op {other:?}; use replace, create or delete"),
                ));
            }
        };
        parsed.push(ParsedEdit {
            idx: k,
            path,
            display,
            op: parsed_op,
        });
    }

    // Validate and apply line-range edits per file in descending start_line order so
    // earlier edits never shift line numbers of later edits; any search-replace edits
    // on the same file then apply in original batch order against the updated buffer.
    for (path, mut ranges) in line_range_by_path {
        if let Some((other_k, other_display)) = create_or_delete_by_path.get(&path) {
            let max_range_k = ranges.iter().map(|r| r.idx).max().unwrap_or(0);
            let report_k = max_range_k.max(*other_k);
            return Err(edit_err(
                report_k,
                other_display,
                "cannot mix line-range replace with create/delete on the same file in one batch"
                    .into(),
            ));
        }
        let slot = current.get_mut(&path).expect("inserted above");
        let display = ranges[0].display.clone();
        let Some(initial_text) = slot.as_ref() else {
            let first_k = ranges[0].idx;
            return Err(match closest_paths(root, &display).as_slice() {
                [] => edit_err(
                    first_k,
                    &display,
                    "file does not exist; use op=create".into(),
                ),
                close => edit_err(
                    first_k,
                    &display,
                    format!("file does not exist. Closest paths: {}", close.join(", ")),
                ),
            });
        };
        if initial_text.is_empty() {
            return Err(edit_err(
                ranges[0].idx,
                &display,
                format!("{display} is empty; use op=create to write new content"),
            ));
        }
        let total_lines = initial_text.split_inclusive('\n').count();
        for range in &ranges {
            if range.end_line > total_lines {
                return Err(edit_err(
                    range.idx,
                    &range.display,
                    format!(
                        "line range {}..={} is out of bounds for {} ({total_lines} lines; expected 1 <= start_line <= end_line <= {total_lines})",
                        range.start_line, range.end_line, range.display
                    ),
                ));
            }
        }
        ranges.sort_by_key(|r| (r.start_line, r.end_line, r.idx));
        for pair in ranges.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            if a.end_line >= b.start_line {
                return Err(edit_err(
                    a.idx.max(b.idx),
                    &b.display,
                    format!(
                        "overlapping line ranges {}..={} and {}..={} on {}; ranges on the same file must be strictly disjoint",
                        a.start_line, a.end_line, b.start_line, b.end_line, b.display
                    ),
                ));
            }
        }
        let eol = if initial_text.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let had_trailing_nl = initial_text.ends_with('\n');
        let mut updated = initial_text.clone();
        for range in ranges.into_iter().rev() {
            updated = apply_line_range_replace_with_style(
                &range.display,
                &updated,
                range.start_line,
                range.end_line,
                range.replace,
                eol,
                had_trailing_nl,
            )
            .map_err(|m| edit_err(range.idx, &range.display, m))?;
        }
        *slot = Some(updated);
    }

    let mut notes = Vec::new();
    for item in parsed {
        let slot = current.get_mut(&item.path).expect("inserted above");
        match item.op {
            ParsedEditOp::Create(content) => {
                if slot.is_some() {
                    notes.push(format!(
                        "{}: create replaced the existing file",
                        item.display
                    ));
                }
                *slot = Some(content.to_owned());
            }
            ParsedEditOp::Delete => {
                if slot.take().is_none() {
                    return Err(edit_err(
                        item.idx,
                        &item.display,
                        "cannot delete a missing file".into(),
                    ));
                }
            }
            ParsedEditOp::SearchReplace {
                search,
                replace,
                hint,
            } => {
                let Some(text) = slot.as_ref() else {
                    return Err(match closest_paths(root, &item.display).as_slice() {
                        [] => edit_err(
                            item.idx,
                            &item.display,
                            "file does not exist; use op=create".into(),
                        ),
                        close => edit_err(
                            item.idx,
                            &item.display,
                            format!("file does not exist. Closest paths: {}", close.join(", ")),
                        ),
                    });
                };
                let persisted = original.get(&item.path).and_then(Option::as_deref);
                match apply_replace_with_persisted(
                    &item.display,
                    text,
                    persisted,
                    search,
                    replace,
                    hint,
                ) {
                    Ok((new, note)) => {
                        if let Some(note) = note {
                            notes.push(format!("{}: {note}", item.display));
                        }
                        *slot = Some(new);
                    }
                    Err(m) => return Err(edit_err(item.idx, &item.display, m)),
                }
            }
        }
    }
    let changes: Vec<_> = current
        .into_iter()
        .filter_map(|(name, after)| {
            let before = original.remove(&name).flatten();
            (before != after).then_some((name, before, after))
        })
        .collect();
    if changes.is_empty() {
        return Ok((
            "OK: no changes (every replacement equals the current text)".into(),
            vec![],
            None,
        ));
    }
    let mut json_checked = false;
    if terminal {
        for (name, _, after) in &changes {
            if let Some(content) = after.as_ref().filter(|_| name.ends_with(".json")) {
                serde_json::from_str::<serde_json::Value>(content).map_err(|e| {
                    fail(format!(
                        "Syntax: ERROR in {name}: {e}. No edits were applied."
                    ))
                })?;
                json_checked = true;
            }
        }
    }
    let mut checkpoint = Checkpoint::stage(base, changes)
        .await
        .map_err(|e| fail(format!("ERROR: cannot stage edits: {e:#}")))?;
    if let Err(e) = checkpoint.apply(base).await {
        let rollback = checkpoint.finish(base, true).await;
        let status = format_rollback_outcome(rollback);
        return Err((
            format!("ERROR: writing edits failed: {e:#}. {status}"),
            true,
        ));
    }
    #[cfg(unix)]
    if terminal {
        use std::os::unix::fs::PermissionsExt;
        for edit in &checkpoint.edits {
            if edit.before.is_none() && edit.after.as_deref().is_some_and(|c| c.starts_with("#!")) {
                if let Err(e) =
                    fs::set_permissions(base.join(&edit.name), fs::Permissions::from_mode(0o755))
                {
                    let rollback = checkpoint.finish(base, true).await;
                    let status = format_rollback_outcome(rollback);
                    return Err((
                        format!("ERROR: setting executable mode failed: {e:#}. {status}"),
                        true,
                    ));
                }
            }
        }
    }
    let mut summary = Vec::new();
    let mut changed = Vec::new();
    let mut python = Vec::new();
    for edit in &checkpoint.edits {
        let name = display_edit_path(root, base, &edit.name);
        summary.push(format!(
            "{} ({})",
            name,
            diff_stat(edit.before.as_deref(), edit.after.as_deref())
        ));
        if edit.after.is_some() && edit.name.ends_with(".py") {
            python.push(name.clone());
        }
        changed.push(name);
    }
    let syntax_outcome = python_syntax(root, &python, terminal).await;
    let mut syntax = match &syntax_outcome {
        None => None,
        Some(PythonSyntaxOutcome::Ok) => Some("Syntax: OK".into()),
        Some(PythonSyntaxOutcome::SyntaxError { detail, .. }) => {
            Some(format!("Syntax: ERROR (syntax_error)\n{detail}"))
        }
        Some(PythonSyntaxOutcome::ValidatorUnavailable(reason)) => {
            Some(format!("Syntax: skipped (validator_unavailable: {reason})"))
        }
    };
    if terminal {
        match syntax_outcome {
            Some(PythonSyntaxOutcome::SyntaxError {
                detail,
                first_location,
            }) => {
                let snippet = format_python_rollback_context(
                    root,
                    base,
                    &checkpoint.edits,
                    first_location.as_ref(),
                );
                let rollback = checkpoint.finish(base, true).await;
                let status = format_rollback_outcome(rollback);
                let mut error = format!("Syntax: ERROR (syntax_error)\n{detail}");
                if !snippet.is_empty() {
                    let _ = write!(error, "\n{snippet}");
                }
                let _ = write!(error, "\n{status}");
                return Err((error, true));
            }
            Some(PythonSyntaxOutcome::ValidatorUnavailable(reason)) => {
                let rollback = checkpoint.finish(base, true).await;
                let status = format_rollback_outcome(rollback);
                let error = format!("Syntax: validator_unavailable ({reason})\n{status}");
                return Err((error, true));
            }
            Some(PythonSyntaxOutcome::Ok) | None => {}
        }
        if json_checked {
            syntax = Some("Syntax: OK".into());
        }
    }
    txn.touched.extend(changed.iter().cloned());
    txn.turns.push(checkpoint);
    let mut text = format!(
        "OK: edited {} file(s): {}",
        summary.len(),
        summary.join(", ")
    );
    if !notes.is_empty() {
        let _ = write!(text, " [{}]", notes.join("; "));
    }
    Ok((text, changed, syntax))
}

/// Remove ANSI escapes and carriage-return progress redraws.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out.lines()
        .map(|line| {
            line.trim_end_matches('\r')
                .rsplit('\r')
                .next()
                .unwrap_or_default()
                .trim_end()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn has_word_bounded_phrase(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    haystack.match_indices(needle).any(|(idx, _)| {
        let before_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        let after = idx + needle.len();
        let after_ok = after >= bytes.len() || !bytes[after].is_ascii_alphanumeric();
        before_ok && after_ok
    })
}

fn is_exit0_anomaly_line(line: &str) -> bool {
    if line.contains("PASSED") {
        return false;
    }
    let t = line.trim_start();
    if t.starts_with("Traceback (most recent call last):")
        || t.starts_with("AssertionError:")
        || t.contains(": AssertionError:")
        || t.starts_with("FAILED ")
        || t.starts_with("collected 0 items")
        || t.starts_with("Ran 0 tests")
    {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    has_word_bounded_phrase(&lower, "0 passed")
        || has_word_bounded_phrase(&lower, "no tests ran")
        || has_word_bounded_phrase(&lower, "collected 0 items")
        || has_word_bounded_phrase(&lower, "ran 0 tests")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct VerifySummary {
    tag: String,
    passed: usize,
    failed: usize,
    skipped: usize,
    deselected: usize,
    zero_tests: bool,
}

fn format_verify_summary_tag(
    passed: usize,
    failed: usize,
    skipped: usize,
    deselected: usize,
) -> String {
    let mut parts = Vec::new();
    if passed == 0 && failed == 0 {
        parts.push("0 passed".to_owned());
    } else {
        parts.push(format!("{passed} passed"));
        parts.push(format!("{failed} failed"));
    }
    if skipped > 0 {
        parts.push(format!("{skipped} skipped"));
    }
    if deselected > 0 {
        parts.push(format!("{deselected} deselected"));
    }
    parts.join(", ")
}

fn parse_preceding_count(segment: &str, keyword: &str) -> Option<usize> {
    let tokens: Vec<_> = segment
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty())
        .collect();
    for pair in tokens.windows(2) {
        if pair[1].eq_ignore_ascii_case(keyword) {
            if let Ok(n) = pair[0].parse::<usize>() {
                return Some(n);
            }
        }
    }
    None
}

fn parse_named_kv_count(segment: &str, key: &str) -> Option<usize> {
    let lower = segment.to_ascii_lowercase();
    let needle = format!("{key}=");
    let idx = lower.find(&needle)?;
    let digits: String = lower[idx + needle.len()..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

fn is_pytest_duration_token(dur: &str) -> bool {
    let tok = dur.split_whitespace().next().unwrap_or("");
    let Some(num) = tok.strip_suffix('s') else {
        return false;
    };
    if num.is_empty() || !num.as_bytes()[0].is_ascii_digit() {
        return false;
    }
    let mut dots = 0usize;
    num.bytes().all(|b| {
        if b == b'.' {
            dots += 1;
            dots <= 1
        } else {
            b.is_ascii_digit()
        }
    })
}

fn is_pytest_summary_lhs(lhs: &str) -> bool {
    let trimmed = lhs.trim();
    if trimmed == "no tests ran" {
        return true;
    }
    let mut saw_outcome = false;
    for clause in trimmed.split(',') {
        let clause_trimmed = clause.trim();
        if clause_trimmed == "no tests ran" {
            saw_outcome = true;
            continue;
        }
        let words: Vec<_> = clause_trimmed.split_whitespace().collect();
        if words.len() != 2 {
            return false;
        }
        if words[0].parse::<usize>().is_err() {
            return false;
        }
        let kind = words[1];
        let known = matches!(
            kind,
            "passed"
                | "failed"
                | "error"
                | "errors"
                | "skipped"
                | "xfailed"
                | "xpassed"
                | "deselected"
                | "warning"
                | "warnings"
                | "rerun"
                | "reruns"
                | "subtest"
                | "subtests"
        );
        if !known {
            return false;
        }
        // Require at least one test-specific outcome keyword; never treat standalone
        // linter/compiler lines like `0 errors in 0.02s` as a pytest summary.
        if matches!(
            kind,
            "passed" | "failed" | "skipped" | "xfailed" | "xpassed" | "deselected"
        ) {
            saw_outcome = true;
        }
    }
    saw_outcome
}

fn parse_verify_summary(clean: &str) -> Option<VerifySummary> {
    let lines: Vec<_> = clean.lines().map(str::trim).collect();
    let mut collected: Vec<VerifySummary> = Vec::new();

    // 1. cargo test: sum across all `test result:` lines (unit + integration + doc tests).
    let mut cargo_seen = false;
    let (mut c_passed, mut c_failed, mut c_skipped, mut c_deselected) =
        (0usize, 0usize, 0usize, 0usize);
    for &line in &lines {
        if let Some(rest) = line.strip_prefix("test result:") {
            if rest.contains("passed;") && rest.contains("failed;") {
                cargo_seen = true;
                c_passed += parse_preceding_count(rest, "passed").unwrap_or(0);
                c_failed += parse_preceding_count(rest, "failed").unwrap_or(0);
                c_skipped += parse_preceding_count(rest, "ignored").unwrap_or(0);
                if let Some((before_filtered, _)) = rest.split_once("filtered out") {
                    if let Some(num) = before_filtered
                        .split_whitespace()
                        .last()
                        .and_then(|s| s.parse::<usize>().ok())
                    {
                        c_deselected += num;
                    }
                }
            }
        }
    }
    if cargo_seen {
        collected.push(VerifySummary {
            tag: format_verify_summary_tag(c_passed, c_failed, c_skipped, c_deselected),
            passed: c_passed,
            failed: c_failed,
            skipped: c_skipped,
            deselected: c_deselected,
            zero_tests: c_passed == 0 && c_failed == 0,
        });
    }

    // 2. unittest: `Ran N test(s) in ...s` followed by `OK` / `OK (skipped=...)` / `FAILED (...)`.
    let mut ut_seen = false;
    let (mut ut_passed, mut ut_failed, mut ut_skipped) = (0usize, 0usize, 0usize);
    for (idx, &line) in lines.iter().enumerate() {
        if let Some(rest) = line.strip_prefix("Ran ") {
            if let Some((count_str, after)) = rest.split_once(' ') {
                if let Ok(ran) = count_str.parse::<usize>() {
                    if let Some(dur) = after
                        .strip_prefix("test in ")
                        .or_else(|| after.strip_prefix("tests in "))
                    {
                        if is_pytest_duration_token(dur) {
                            ut_seen = true;
                            let status_line = lines[idx + 1..]
                                .iter()
                                .copied()
                                .find(|l| !l.is_empty())
                                .unwrap_or("");
                            let skipped = parse_named_kv_count(status_line, "skipped").unwrap_or(0);
                            let failures =
                                parse_named_kv_count(status_line, "failures").unwrap_or(0);
                            let errors = parse_named_kv_count(status_line, "errors").unwrap_or(0);
                            let failed = failures + errors;
                            let passed = ran.saturating_sub(failed + skipped);
                            ut_passed += passed;
                            ut_failed += failed;
                            ut_skipped += skipped;
                        }
                    }
                }
            }
        }
    }
    if ut_seen {
        collected.push(VerifySummary {
            tag: format_verify_summary_tag(ut_passed, ut_failed, ut_skipped, 0),
            passed: ut_passed,
            failed: ut_failed,
            skipped: ut_skipped,
            deselected: 0,
            zero_tests: ut_passed == 0 && ut_failed == 0,
        });
    }

    // 3. Jest (`Tests: 12 passed, 12 total`) and Vitest (`Tests  12 passed (12)`).
    let mut js_seen = false;
    let (mut js_passed, mut js_failed, mut js_skipped) = (0usize, 0usize, 0usize);
    for &line in &lines {
        if let Some(rest) = line.strip_prefix("Tests:") {
            let has_metric = rest.contains("passed")
                || rest.contains("failed")
                || rest.contains("skipped")
                || rest.contains("total");
            if has_metric {
                js_seen = true;
                js_passed += parse_preceding_count(rest, "passed").unwrap_or(0);
                js_failed += parse_preceding_count(rest, "failed").unwrap_or(0);
                js_skipped += parse_preceding_count(rest, "skipped").unwrap_or(0)
                    + parse_preceding_count(rest, "pending").unwrap_or(0)
                    + parse_preceding_count(rest, "todo").unwrap_or(0);
            }
        } else if let Some(rest) = line.strip_prefix("Tests  ") {
            let has_metric = rest.contains("passed")
                || rest.contains("failed")
                || rest.contains("skipped")
                || rest.contains("todo");
            if has_metric {
                js_seen = true;
                js_passed += parse_preceding_count(rest, "passed").unwrap_or(0);
                js_failed += parse_preceding_count(rest, "failed").unwrap_or(0);
                js_skipped += parse_preceding_count(rest, "skipped").unwrap_or(0)
                    + parse_preceding_count(rest, "todo").unwrap_or(0);
            }
        }
    }
    if js_seen {
        collected.push(VerifySummary {
            tag: format_verify_summary_tag(js_passed, js_failed, js_skipped, 0),
            passed: js_passed,
            failed: js_failed,
            skipped: js_skipped,
            deselected: 0,
            zero_tests: js_passed == 0 && js_failed == 0,
        });
    }

    // 4. pytest / generic count summary lines (`=== 12 passed, 1 skipped, 40 deselected in 0.42s ===`,
    //    `no tests ran in 0.01s`, or bare `0 passed` / `0 passed, 3 skipped` / `10 passed`).
    //    Strictly validate outcome clauses (requiring a test-specific keyword, never `errors` alone)
    //    so linter lines like `Found 0 errors in 1 file` or `0 errors in 0.02s` never match.
    let mut pt_seen = false;
    let (mut pt_passed, mut pt_failed, mut pt_skipped, mut pt_deselected) =
        (0usize, 0usize, 0usize, 0usize);
    for &line in &lines {
        let stripped = line.trim_matches('=').trim();
        let lower = stripped.to_ascii_lowercase();
        let summary_lhs = if let Some((lhs, dur)) = lower.rsplit_once(" in ") {
            if is_pytest_duration_token(dur) && is_pytest_summary_lhs(lhs) {
                Some(lhs)
            } else {
                None
            }
        } else if is_pytest_summary_lhs(&lower)
            && (lower == "no tests ran"
                || parse_preceding_count(&lower, "passed").is_some()
                || parse_preceding_count(&lower, "failed").is_some()
                || parse_preceding_count(&lower, "deselected").is_some())
        {
            Some(lower.as_str())
        } else {
            None
        };
        let Some(lhs) = summary_lhs else {
            continue;
        };
        pt_seen = true;
        if lhs.trim() == "no tests ran" {
            pt_deselected += parse_preceding_count(lhs, "deselected").unwrap_or(0);
            continue;
        }
        pt_passed += parse_preceding_count(lhs, "passed").unwrap_or(0);
        pt_failed += parse_preceding_count(lhs, "failed").unwrap_or(0)
            + parse_preceding_count(lhs, "error")
                .or_else(|| parse_preceding_count(lhs, "errors"))
                .unwrap_or(0);
        pt_skipped += parse_preceding_count(lhs, "skipped").unwrap_or(0);
        pt_deselected += parse_preceding_count(lhs, "deselected").unwrap_or(0);
    }
    if pt_seen {
        collected.push(VerifySummary {
            tag: format_verify_summary_tag(pt_passed, pt_failed, pt_skipped, pt_deselected),
            passed: pt_passed,
            failed: pt_failed,
            skipped: pt_skipped,
            deselected: pt_deselected,
            zero_tests: pt_passed == 0 && pt_failed == 0,
        });
    }

    // 5. go test (`--- PASS:`/`--- FAIL:`/`--- SKIP:` and package summary lines `ok\t...`, `?\t...[no test files]`).
    let mut go_v_pass = 0usize;
    let mut go_v_fail = 0usize;
    let mut go_v_skip = 0usize;
    let mut go_pkg_ok = 0usize;
    let mut go_pkg_fail = 0usize;
    let mut go_no_tests = false;
    for &line in &lines {
        if line.starts_with("--- PASS:") {
            go_v_pass += 1;
        } else if line.starts_with("--- FAIL:") {
            go_v_fail += 1;
        } else if line.starts_with("--- SKIP:") {
            go_v_skip += 1;
        } else if line.contains("testing: warning: no tests to run")
            || line.contains("[no tests to run]")
            || (line.starts_with('?') && line.contains("[no test files]"))
        {
            go_no_tests = true;
        } else if (line.starts_with("ok\t") || line.starts_with("ok  "))
            && (line.ends_with('s') || line.ends_with("(cached)"))
        {
            go_pkg_ok += 1;
        } else if (line.starts_with("FAIL\t") || line.starts_with("FAIL  "))
            && (line.ends_with('s') || line.contains("[build failed]"))
        {
            go_pkg_fail += 1;
        }
    }
    if go_v_pass + go_v_fail + go_v_skip > 0 {
        collected.push(VerifySummary {
            tag: format_verify_summary_tag(go_v_pass, go_v_fail, go_v_skip, 0),
            passed: go_v_pass,
            failed: go_v_fail,
            skipped: go_v_skip,
            deselected: 0,
            zero_tests: go_v_pass == 0 && go_v_fail == 0,
        });
    } else if go_pkg_ok + go_pkg_fail > 0 || go_no_tests {
        let passed = if go_no_tests && go_pkg_ok == 0 {
            0
        } else {
            go_pkg_ok
        };
        collected.push(VerifySummary {
            tag: format_verify_summary_tag(passed, go_pkg_fail, 0, 0),
            passed,
            failed: go_pkg_fail,
            skipped: 0,
            deselected: 0,
            zero_tests: passed == 0 && go_pkg_fail == 0,
        });
    }

    if collected.is_empty() {
        for &l in &lines {
            if l.contains("PASSED") {
                continue;
            }
            let lower = l.to_ascii_lowercase();
            if l.starts_with("collected 0 items")
                || lower.contains("no tests ran")
                || has_word_bounded_phrase(&lower, "0 passed")
            {
                let skipped = parse_preceding_count(&lower, "skipped").unwrap_or(0);
                let deselected = parse_preceding_count(&lower, "deselected").unwrap_or(0);
                return Some(VerifySummary {
                    tag: format_verify_summary_tag(0, 0, skipped, deselected),
                    passed: 0,
                    failed: 0,
                    skipped,
                    deselected,
                    zero_tests: true,
                });
            }
        }
        return None;
    }
    if collected.len() == 1 {
        return collected.pop();
    }
    let total_passed: usize = collected.iter().map(|s| s.passed).sum();
    let total_failed: usize = collected.iter().map(|s| s.failed).sum();
    let total_skipped: usize = collected.iter().map(|s| s.skipped).sum();
    let total_deselected: usize = collected.iter().map(|s| s.deselected).sum();
    Some(VerifySummary {
        tag: format_verify_summary_tag(total_passed, total_failed, total_skipped, total_deselected),
        passed: total_passed,
        failed: total_failed,
        skipped: total_skipped,
        deselected: total_deselected,
        zero_tests: total_passed == 0 && total_failed == 0,
    })
}

fn bounded_pass_output(
    text: &str,
    head_lines: usize,
    tail_lines: usize,
    max_chars: usize,
) -> String {
    const LINE_TRUNC_MARKER: &str = " ... [line truncated]";
    const MAX_ANOMALIES: usize = 12;
    let all: Vec<_> = text.lines().collect();
    if all.len() <= head_lines + tail_lines && text.len() <= max_chars {
        return text.trim_end().to_owned();
    }
    let line_byte_cap = 360usize.min(max_chars.saturating_sub(32).max(48));
    let clip_line = |l: &str| clip_utf8_bytes(l, 300, line_byte_cap, LINE_TRUNC_MARKER);

    let mut head = Vec::new();
    let mut head_bytes = 0usize;
    let head_budget = (max_chars / 3).max(line_byte_cap + 1);
    for line in all.iter().take(head_lines) {
        let clipped = clip_line(line);
        if !head.is_empty() && head_bytes + clipped.len() + 1 > head_budget {
            break;
        }
        head_bytes += clipped.len() + 1;
        head.push(clipped);
    }

    let remaining_after_head = all.len().saturating_sub(head.len());
    // Reserve space for up to 12 omitted-middle anomaly lines before finalizing tail budget.
    let tentative_tail_start = all
        .len()
        .saturating_sub(tail_lines.min(remaining_after_head));
    let tentative_anomalies: Vec<_> = if tentative_tail_start > head.len() {
        (head.len()..tentative_tail_start)
            .filter(|&i| is_exit0_anomaly_line(all[i]))
            .take(MAX_ANOMALIES)
            .map(|i| format!("[anomaly L{}] {}", i + 1, clip_line(all[i])))
            .collect()
    } else {
        Vec::new()
    };
    let anomaly_reserve = if tentative_anomalies.is_empty() {
        0
    } else {
        let needed: usize = tentative_anomalies.iter().map(|s| s.len() + 1).sum();
        needed.min(max_chars / 3)
    };

    let mut tail = Vec::new();
    let tail_budget = max_chars
        .saturating_sub(head_bytes)
        .saturating_sub(anomaly_reserve)
        .saturating_sub(72);
    let mut tail_bytes = 0usize;
    for line in all.iter().rev().take(tail_lines.min(remaining_after_head)) {
        let clipped = clip_line(line);
        if tail_bytes + clipped.len() + 1 > tail_budget {
            break;
        }
        tail_bytes += clipped.len() + 1;
        tail.push(clipped);
    }
    tail.reverse();

    let middle_end = all.len().saturating_sub(tail.len());
    let omitted = middle_end.saturating_sub(head.len());
    let mut surfaced = Vec::new();
    if omitted > 0 {
        let marker_reserve = 72usize;
        let mut anomaly_budget = max_chars.saturating_sub(head_bytes + tail_bytes + marker_reserve);
        for (i, raw_line) in all.iter().enumerate().take(middle_end).skip(head.len()) {
            if surfaced.len() >= MAX_ANOMALIES {
                break;
            }
            if is_exit0_anomaly_line(raw_line) {
                let entry = format!("[anomaly L{}] {}", i + 1, clip_line(raw_line));
                if entry.len() < anomaly_budget {
                    anomaly_budget -= entry.len() + 1;
                    surfaced.push(entry);
                }
            }
        }
        if surfaced.is_empty() {
            head.push(format!("... [{omitted} lines omitted] ..."));
        } else {
            head.push(format!(
                "... [{omitted} lines omitted; {} anomaly line(s) surfaced] ...",
                surfaced.len()
            ));
            head.extend(surfaced);
        }
    }
    head.extend(tail);
    let out = head.join("\n");
    if out.len() <= max_chars {
        out
    } else {
        clip_utf8_bytes(&out, max_chars, max_chars, LINE_TRUNC_MARKER)
    }
}

/// Keep the first actionable failure block, later error/location signals, and the summary tail,
/// enforcing real UTF-8 byte caps (including gap markers and multi-byte lines).
fn compact_failure(text: &str, max_lines: usize, max_chars: usize) -> String {
    let lines: Vec<_> = text.lines().collect();
    if lines.len() <= max_lines && text.len() <= max_chars {
        return text.to_owned();
    }
    let tail_start = lines.len().saturating_sub(12);
    let mut keep = BTreeSet::new();
    keep.extend(tail_start..lines.len());

    // 1. Reserve the FIRST actionable failure block before general signals so a long
    //    header/FAILED prelude cannot crowd out the root traceback/location/assertion.
    let mut priority_block = BTreeSet::new();
    let first_detail_or_loc = (0..tail_start)
        .find(|&i| is_root_error_detail_line(lines[i]) || has_file_line_location(lines[i]));
    let first_header_overall = (0..tail_start).find(|&i| is_failure_header_line(lines[i]));

    if let Some(anchor) = first_detail_or_loc {
        // Attach the closest failure header immediately preceding the anchor (within 4 lines).
        if let Some(hdr) = (anchor.saturating_sub(4)..anchor)
            .rev()
            .find(|&i| is_failure_header_line(lines[i]))
        {
            priority_block.insert(hdr);
        } else if let Some(hdr) = first_header_overall {
            priority_block.insert(hdr);
        }
        priority_block.insert(anchor);

        let block_end = (anchor + 14).min(tail_start);
        let mut neutral_streak = 0usize;
        let mut prev_was_source_trigger = false;
        let mut in_rustc_snippet = false;
        let mut after_diff_header = false;
        for (idx, &raw_line) in lines.iter().enumerate().take(block_end).skip(anchor) {
            let t = raw_line.trim_start();
            let signal = is_failure_signal_line(raw_line);
            let source_followup = prev_was_source_trigger && !t.is_empty();
            let rustc_gutter = in_rustc_snippet
                && (t.starts_with('|')
                    || t.split_once('|')
                        .is_some_and(|(lhs, _)| lhs.trim().bytes().all(|b| b.is_ascii_digit())));
            let diff_value = after_diff_header && (t.starts_with("- ") || t.starts_with("+ "));

            if signal || source_followup || rustc_gutter || diff_value {
                priority_block.insert(idx);
                neutral_streak = 0;
            } else if t.is_empty() {
                // Allow a single blank separator inside a Vitest/Jest/unittest block.
                neutral_streak += 1;
                if neutral_streak >= 2 {
                    break;
                }
            } else {
                neutral_streak += 1;
                if neutral_streak >= 2 {
                    break;
                }
            }
            prev_was_source_trigger = (t.starts_with("File \"") && t.contains("\", line "))
                || t.contains(": error:")
                || t.contains(": fatal error:");
            if t.starts_with("--> ") && has_colon_digit(t) {
                in_rustc_snippet = true;
            } else if !rustc_gutter && !signal && !t.is_empty() {
                in_rustc_snippet = false;
            }
            if t.starts_with("- Expected") || t.starts_with("+ Received") {
                after_diff_header = true;
            } else if !diff_value && !t.starts_with("- Expected") && !t.starts_with("+ Received") {
                after_diff_header = false;
            }
        }
        // If anchor was `Traceback` and the actual exception/assertion sits further down
        // past deep stack frames, protect that first exception + first location frame too.
        if lines[anchor].trim_start().starts_with("Traceback") {
            if let Some(first_loc) =
                (anchor + 1..tail_start).find(|&i| has_file_line_location(lines[i]))
            {
                priority_block.insert(first_loc);
                if first_loc + 1 < tail_start && !lines[first_loc + 1].trim().is_empty() {
                    priority_block.insert(first_loc + 1);
                }
            }
            if let Some(first_exc) = (anchor + 1..tail_start).find(|&i| {
                let t = lines[i].trim_start();
                !t.starts_with("Traceback") && is_root_error_detail_line(lines[i])
            }) {
                priority_block.insert(first_exc);
            }
        }
    } else if let Some(hdr) = first_header_overall {
        priority_block.insert(hdr);
        if hdr + 1 < tail_start {
            priority_block.insert(hdr + 1);
        }
    }

    for &i in &priority_block {
        if keep.len() >= max_lines {
            break;
        }
        keep.insert(i);
    }

    // 2. Fill remaining budget with high-value detail/location/companion lines first,
    //    then failure headers, then ±1 neighbors.
    let detail_signals: Vec<_> = (0..tail_start)
        .filter(|&i| {
            is_root_error_detail_line(lines[i])
                || has_file_line_location(lines[i])
                || is_companion_detail_line(lines[i])
        })
        .collect();
    let header_signals: Vec<_> = (0..tail_start)
        .filter(|&i| is_failure_header_line(lines[i]))
        .collect();

    for &i in &detail_signals {
        if keep.len() >= max_lines {
            break;
        }
        keep.insert(i);
    }
    for &i in &header_signals {
        if keep.len() >= max_lines {
            break;
        }
        keep.insert(i);
    }
    for &i in detail_signals.iter().chain(header_signals.iter()) {
        for j in i.saturating_sub(1)..=(i + 1).min(lines.len() - 1) {
            if keep.len() >= max_lines {
                break;
            }
            keep.insert(j);
        }
    }

    // 3. Fallback head when nothing matched in the prefix.
    if detail_signals.is_empty() && header_signals.is_empty() {
        for i in 0..tail_start.min(8) {
            if keep.len() >= max_lines {
                break;
            }
            keep.insert(i);
        }
    }

    let render = |selected: &BTreeSet<usize>, line_byte_cap: usize| -> (Vec<String>, usize) {
        let mut out = Vec::new();
        let mut previous = None;
        for &i in selected {
            if previous.is_some_and(|p: usize| i > p + 1) || (previous.is_none() && i > 0) {
                out.push("[...]".to_owned());
            }
            out.push(clip_utf8_bytes(lines[i], 300, line_byte_cap, "…"));
            previous = Some(i);
        }
        let total = out.iter().map(String::len).sum::<usize>() + out.len().saturating_sub(1);
        (out, total)
    };

    let mut line_byte_cap = 360usize.min(max_chars.max(24));
    let (mut out, mut total) = render(&keep, line_byte_cap);

    // 4. Enforce real UTF-8 byte cap including gap markers:
    //    First prune non-priority, non-tail lines from the back of the middle.
    while total > max_chars {
        let victim = keep
            .iter()
            .copied()
            .rev()
            .find(|&i| i < tail_start && !priority_block.contains(&i));
        let Some(idx) = victim else {
            break;
        };
        keep.remove(&idx);
        let next = render(&keep, line_byte_cap);
        out = next.0;
        total = next.1;
    }

    // Next, if still over budget, trim oldest tail lines down to the final 4 summary lines.
    let protected_tail = lines.len().saturating_sub(4);
    while total > max_chars {
        let victim = keep
            .iter()
            .copied()
            .find(|&i| i >= tail_start && i < protected_tail);
        let Some(idx) = victim else {
            break;
        };
        keep.remove(&idx);
        let next = render(&keep, line_byte_cap);
        out = next.0;
        total = next.1;
    }

    // Next, if still over budget, trim non-location/non-anchor lines from priority_block.
    while total > max_chars {
        let victim = keep.iter().copied().rev().find(|&i| {
            priority_block.contains(&i)
                && !has_file_line_location(lines[i])
                && Some(i) != first_detail_or_loc
        });
        let Some(idx) = victim else {
            break;
        };
        keep.remove(&idx);
        let next = render(&keep, line_byte_cap);
        out = next.0;
        total = next.1;
    }

    // Finally, if long multi-byte lines (e.g. CJK) still exceed max_chars, shrink per-line byte cap.
    while total > max_chars && line_byte_cap > 32 {
        let count = keep.len().max(1);
        let marker_overhead = out.len().saturating_sub(keep.len()) * 6 + out.len();
        let target = max_chars.saturating_sub(marker_overhead) / count;
        let next_cap = target.min(line_byte_cap / 2).max(32);
        if next_cap == line_byte_cap {
            break;
        }
        line_byte_cap = next_cap;
        let next = render(&keep, line_byte_cap);
        out = next.0;
        total = next.1;
    }

    let joined = out.join("\n");
    if joined.len() <= max_chars {
        joined
    } else {
        clip_utf8_bytes(&joined, max_chars, max_chars, "…")
    }
}

fn disallowed_git_mutation(command: &str) -> Option<&'static str> {
    for segment in command.split([';', '|', '&', '\n']) {
        let mut tokens = segment.split_whitespace().peekable();
        while tokens.peek().is_some_and(|t| t.contains('=')) {
            tokens.next();
        }
        if tokens.next() != Some("git") {
            continue;
        }
        while let Some(tok) = tokens.next() {
            if matches!(tok, "-c" | "-C" | "--git-dir" | "--work-tree") {
                tokens.next();
                continue;
            }
            if tok.starts_with('-') {
                continue;
            }
            return match tok {
                "commit" => Some("git commit"),
                "push" => Some("git push"),
                "reset" => Some("git reset"),
                "checkout" => Some("git checkout"),
                "rebase" => Some("git rebase"),
                "merge" => Some("git merge"),
                "cherry-pick" => Some("git cherry-pick"),
                "stash" => Some("git stash"),
                _ => None,
            };
        }
    }
    None
}

struct VerifyRunOutcome {
    text: String,
    ok: bool,
    elapsed_ms: u64,
    command: Option<String>,
    raw_output: Option<String>,
    summary: Option<VerifySummary>,
}

fn prepare_verify_command(
    args: &serde_json::Value,
    terminal_mode: bool,
) -> std::result::Result<(String, String, u64), String> {
    let Some(command) = arg_str(args, "command").filter(|c| !c.trim().is_empty()) else {
        return Err("ERROR: verify requires a non-empty `command`".into());
    };
    if !terminal_mode {
        if let Some(sub) = disallowed_git_mutation(command) {
            return Err(format!(
                "ERROR: `{sub}` is not allowed in verify; keep all edits uncommitted in the working tree."
            ));
        }
    }
    let secs = arg_num(args, "timeout_secs")
        .unwrap_or(HYBRID_VERIFY_TIMEOUT as i64)
        .clamp(5, 550) as u64;
    // Keep interpreter bytecode out of the checkout and the captured diff.
    let shell = if terminal_mode {
        command.to_owned()
    } else {
        format!("export PYTHONDONTWRITEBYTECODE=1\n{command}")
    };
    Ok((command.to_owned(), shell, secs))
}

async fn run_prepared_verify(
    root: &Path,
    command: String,
    shell: String,
    secs: u64,
    terminal_mode: bool,
) -> VerifyRunOutcome {
    let started = Instant::now();
    let (check, timed_out) =
        match run_shell_command_detailed(root, &shell, secs, terminal_mode).await {
            Ok(outcome) => outcome,
            Err(e) => {
                return VerifyRunOutcome {
                    text: format!("ERROR: cannot run command: {e:#}"),
                    ok: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    command: None,
                    raw_output: None,
                    summary: None,
                };
            }
        };
    let clean = strip_ansi(&check.raw_output);
    let summary = parse_verify_summary(&clean);
    let seconds = check.elapsed_ms as f64 / 1000.0;
    let text = if check.passed {
        let body = if terminal_mode {
            bounded_pass_output(&clean, 80, 120, 14_000)
        } else {
            bounded_pass_output(&clean, 15, 35, 5000)
        };
        if let Some(sum) = &summary {
            format!(
                "PASS (exit 0, {seconds:.1}s) [verify-summary: {}]\n{body}",
                sum.tag
            )
        } else {
            format!("PASS (exit 0, {seconds:.1}s)\n{body}")
        }
    } else {
        let status = if timed_out {
            "timeout".to_owned()
        } else {
            check
                .exit_code
                .map_or_else(|| "signal".to_owned(), |c| format!("exit {c}"))
        };
        let body = if terminal_mode {
            compact_failure(&clean, 100, 12_000)
        } else {
            compact_failure(&clean, 60, 6000)
        };
        let mut msg = format!("FAIL ({status}, {seconds:.1}s)\n{body}");
        if timed_out {
            let trimmed = msg.trim_end();
            msg = format!(
                "{trimmed}\n[timed out — narrow test scope or pass -v to identify the slow test]"
            );
        }
        msg
    };
    VerifyRunOutcome {
        text: text.trim_end().to_owned(),
        ok: check.passed,
        elapsed_ms: check.elapsed_ms,
        command: Some(command),
        raw_output: Some(check.raw_output),
        summary,
    }
}

fn has_shell_command_substitution(command: &str) -> bool {
    let bytes = command.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if b == b'\\' && !in_single {
            escaped = true;
            i += 1;
            continue;
        }
        if b == b'\'' && !in_double {
            in_single = !in_single;
            i += 1;
            continue;
        }
        if b == b'"' && !in_single {
            in_double = !in_double;
            i += 1;
            continue;
        }
        if !in_single && (b == b'`' || (b == b'$' && bytes.get(i + 1) == Some(&b'('))) {
            return true;
        }
        i += 1;
    }
    false
}

fn split_shell_segments(command: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if escaped {
            cur.push(c);
            escaped = false;
            i += 1;
            continue;
        }
        if c == '\\' && !in_single {
            cur.push(c);
            escaped = true;
            i += 1;
            continue;
        }
        if c == '\'' && !in_double {
            in_single = !in_single;
            cur.push(c);
            i += 1;
            continue;
        }
        if c == '"' && !in_single {
            in_double = !in_double;
            cur.push(c);
            i += 1;
            continue;
        }
        if !in_single && !in_double {
            if c == ';' || c == '\n' {
                segments.push(std::mem::take(&mut cur));
                i += 1;
                continue;
            }
            if c == '&' && chars.get(i + 1) == Some(&'&') {
                segments.push(std::mem::take(&mut cur));
                i += 2;
                continue;
            }
            if c == '|' {
                segments.push(std::mem::take(&mut cur));
                i += if chars.get(i + 1) == Some(&'|') { 2 } else { 1 };
                continue;
            }
        }
        cur.push(c);
        i += 1;
    }
    if !cur.trim().is_empty() {
        segments.push(cur);
    }
    segments
}

fn shell_words(segment: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for c in segment.chars() {
        if escaped {
            cur.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && !in_single {
            escaped = true;
            continue;
        }
        if c == '\'' && !in_double {
            in_single = !in_single;
            continue;
        }
        if c == '"' && !in_single {
            in_double = !in_double;
            continue;
        }
        if !in_single && !in_double && c.is_ascii_whitespace() {
            if !cur.is_empty() {
                words.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    words
}

/// Returns true ONLY when every segment of `command` is a pure VCS or directory status
/// inspection (`git status/diff/log/show/branch/rev-parse/ls-files`, `ls`, `ll`, `pwd`,
/// `tree`, `which`, `command -v`, with optional leading `cd`). Substantive commands like
/// `cat`, `python`, `pytest`, `cargo`, `go`, `./script`, `grep`, `test`, etc. return false.
fn is_pure_vcs_or_dir_status_command(command: &str) -> bool {
    if has_shell_command_substitution(command) {
        return false;
    }
    let segments = split_shell_segments(command);
    let mut saw_status = false;
    for raw_seg in segments {
        let seg = raw_seg.trim();
        if seg.is_empty() {
            continue;
        }
        let words = shell_words(seg);
        let mut filtered: Vec<&str> = Vec::with_capacity(words.len());
        let mut skip_next = false;
        for w in &words {
            if skip_next {
                skip_next = false;
                continue;
            }
            if matches!(
                w.as_str(),
                "2>&1" | ">&2" | "2>/dev/null" | "1>/dev/null" | ">/dev/null"
            ) {
                continue;
            }
            if matches!(w.as_str(), "2>" | "1>" | ">") {
                // Only allow redirection to /dev/null; any file write is substantive.
                skip_next = true;
                continue;
            }
            if w.contains('>') {
                return false;
            }
            filtered.push(w.as_str());
        }
        // Check if a standalone `>` / `2>` redirected somewhere other than /dev/null.
        for pair in words.windows(2) {
            if matches!(pair[0].as_str(), "2>" | "1>" | ">") && pair[1] != "/dev/null" {
                return false;
            }
        }
        let mut idx = 0usize;
        while idx < filtered.len() {
            let tok = filtered[idx];
            if tok == "env" {
                idx += 1;
                while idx < filtered.len() && filtered[idx].starts_with('-') {
                    idx += 1;
                }
                continue;
            }
            if tok.contains('=') && !tok.starts_with('-') {
                idx += 1;
                continue;
            }
            break;
        }
        let Some(&cmd_raw) = filtered.get(idx) else {
            return false;
        };
        let cmd = cmd_raw.rsplit('/').next().unwrap_or(cmd_raw);
        let rest = &filtered[idx + 1..];
        match cmd {
            "cd" => continue,
            "ls" | "ll" | "pwd" | "tree" | "which" => {
                saw_status = true;
            }
            "command" => {
                if matches!(rest.first().copied(), Some("-v" | "-V")) {
                    saw_status = true;
                } else {
                    return false;
                }
            }
            "git" => {
                let mut i = 0usize;
                let mut sub: Option<&str> = None;
                while i < rest.len() {
                    let tok = rest[i];
                    if matches!(
                        tok,
                        "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace"
                    ) {
                        i += 2;
                        continue;
                    }
                    if tok.starts_with('-') {
                        i += 1;
                        continue;
                    }
                    sub = Some(tok);
                    i += 1;
                    break;
                }
                match sub {
                    Some("status" | "diff" | "log" | "show" | "rev-parse" | "ls-files") => {
                        saw_status = true;
                    }
                    Some("branch") => {
                        let branch_args = &rest[i..];
                        let mutating = branch_args.iter().any(|a| {
                            matches!(
                                *a,
                                "-d" | "-D"
                                    | "-m"
                                    | "-M"
                                    | "-c"
                                    | "-C"
                                    | "-u"
                                    | "--delete"
                                    | "--move"
                                    | "--copy"
                                    | "--set-upstream-to"
                                    | "--unset-upstream"
                            ) || a.starts_with("--set-upstream-to=")
                        });
                        if mutating {
                            return false;
                        }
                        saw_status = true;
                    }
                    _ => return false,
                }
            }
            _ => return false,
        }
    }
    saw_status
}

fn is_filtered_test_command(command: &str, summary: Option<&VerifySummary>) -> bool {
    if summary.is_some_and(|s| s.deselected > 0) {
        return true;
    }
    for seg in split_shell_segments(command) {
        let words = shell_words(seg.trim());
        let first_cmd = words
            .iter()
            .find(|w| !w.contains('=') && !w.starts_with('-'))
            .map(|w| w.rsplit('/').next().unwrap_or(w.as_str()))
            .unwrap_or("");
        let skip_dash_k = matches!(
            first_cmd,
            "curl" | "sort" | "df" | "du" | "ssh" | "scp" | "kill" | "pkill" | "tar" | "gzip"
        );
        for tok in &words {
            if tok == "--filter" || tok.starts_with("--filter=") {
                return true;
            }
            if !skip_dash_k && (tok == "-k" || tok.starts_with("-k=")) {
                return true;
            }
        }
    }
    false
}

fn record_substantive_verify_outcome(
    state: &mut HybridState,
    turn: usize,
    command: &str,
    ok: bool,
    summary: Option<&VerifySummary>,
) {
    if ok {
        let had_post_edit_pass = state
            .last_edit_turn
            .is_some_and(|e| state.last_exec_verify_ok_turn.is_some_and(|v| v >= e));
        let post_edit = state.last_edit_turn.is_some_and(|e| turn >= e);
        let filtered = is_filtered_test_command(command, summary);
        let zero_tests = summary.is_some_and(|s| s.zero_tests);
        state.verified = true;
        state.last_verify_turn = Some(turn);
        state.last_exec_verify_ok_turn = Some(turn);
        if post_edit {
            if filtered {
                if !had_post_edit_pass {
                    state.only_filtered_test_since_edit = true;
                }
            } else {
                state.only_filtered_test_since_edit = false;
            }
            if zero_tests {
                if !had_post_edit_pass {
                    state.latest_exec_verify_zero_tests = true;
                }
            } else {
                state.latest_exec_verify_zero_tests = false;
            }
        } else {
            state.latest_exec_verify_zero_tests = zero_tests;
        }
    } else {
        state.verified = false;
    }
}

fn canonicalize_json_value(val: &serde_json::Value) -> serde_json::Value {
    match val {
        serde_json::Value::Object(map) => {
            let mut sorted: BTreeMap<&str, serde_json::Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.as_str(), canonicalize_json_value(v));
            }
            let mut out = serde_json::Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k.to_owned(), v);
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canonicalize_json_value).collect())
        }
        other => other.clone(),
    }
}

fn normalize_call_key(
    name: &str,
    raw_args: &str,
    parsed_args: Option<&serde_json::Value>,
) -> (String, String) {
    let norm_args = parsed_args
        .and_then(|v| serde_json::to_string(&canonicalize_json_value(v)).ok())
        .unwrap_or_else(|| raw_args.trim().to_owned());
    (name.to_owned(), norm_args)
}

fn record_tool_call_outcome(
    state: &mut HybridState,
    name: &str,
    raw_args: &str,
    parsed_args: Option<&serde_json::Value>,
    executed: bool,
    ok: bool,
) -> bool {
    if !executed {
        return false;
    }
    let key = normalize_call_key(name, raw_args, parsed_args);
    if ok {
        state.failed_call_counts.remove(&key);
        false
    } else {
        let count = state.failed_call_counts.entry(key).or_insert(0);
        *count += 1;
        *count >= 2
    }
}

async fn tool_verify(
    root: &Path,
    args: &serde_json::Value,
    turn: usize,
    state: &mut HybridState,
    result: &mut HarnessRunResult,
    emit: &impl Fn(HarnessStreamEvent),
) -> (String, bool) {
    let (command, shell, secs) = match prepare_verify_command(args, state.terminal_mode) {
        Ok(prepared) => prepared,
        Err(error) => {
            state.verified = false;
            return (error, false);
        }
    };
    emit(HarnessStreamEvent::Verifying {
        turn,
        command: command.clone(),
    });
    let outcome = run_prepared_verify(root, command, shell, secs, state.terminal_mode).await;
    if let (Some(cmd), Some(raw)) = (outcome.command, outcome.raw_output) {
        result.verify_ms += outcome.elapsed_ms;
        let pure_status = is_pure_vcs_or_dir_status_command(&cmd);
        if !pure_status || result.verify_cmd.is_none() {
            result.verify_cmd = Some(cmd.clone());
            result.verify_output = Some(raw);
        }
        if !pure_status {
            record_substantive_verify_outcome(
                state,
                turn,
                &cmd,
                outcome.ok,
                outcome.summary.as_ref(),
            );
        }
    } else {
        state.verified = false;
    }
    (outcome.text, outcome.ok)
}

struct AbortOnDrop(Vec<tokio::task::AbortHandle>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        for handle in &self.0 {
            handle.abort();
        }
    }
}

async fn join_all_handles<T: Send + 'static>(
    handles: Vec<tokio::task::JoinHandle<T>>,
) -> Vec<std::result::Result<T, tokio::task::JoinError>> {
    let _guard = AbortOnDrop(handles.iter().map(|h| h.abort_handle()).collect());
    let mut out = Vec::with_capacity(handles.len());
    for handle in handles {
        out.push(handle.await);
    }
    out
}

fn output_image_stats(item: &serde_json::Value) -> (usize, usize) {
    if item["type"] != "function_call_output" {
        return (0, 0);
    }
    let Some(parts) = item["output"].as_array() else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut bytes = 0usize;
    for part in parts {
        if part["type"] == "input_image" {
            count += 1;
            bytes += part["image_url"].as_str().map_or(0, str::len);
        }
    }
    (count, bytes)
}

fn item_effective_chars(item: &serde_json::Value) -> usize {
    if item["type"] == "function_call_output" {
        if let Some(parts) = item["output"].as_array() {
            if parts.iter().any(|p| p["type"] == "input_image") {
                let call_id_len = item["call_id"].as_str().map_or(0, str::len);
                let parts_len: usize = parts
                    .iter()
                    .map(|part| {
                        if part["type"] == "input_image" {
                            INPUT_IMAGE_EQUIV_CHARS
                        } else {
                            part.to_string().len()
                        }
                    })
                    .sum();
                return 64 + call_id_len + parts_len;
            }
        }
    }
    item.to_string().len()
}

fn input_chars(input: &[serde_json::Value]) -> usize {
    input.iter().map(item_effective_chars).sum()
}

fn compact_array_stub(parts: &[serde_json::Value], tool: &str) -> String {
    let has_image = parts.iter().any(|p| p["type"] == "input_image");
    let first_line = parts
        .iter()
        .filter_map(|p| {
            (p["type"] == "input_text")
                .then(|| p["text"].as_str())
                .flatten()
        })
        .flat_map(str::lines)
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let total_len: usize = parts.iter().map(|p| p.to_string().len()).sum();
    let kind = if has_image { "image" } else { "output" };
    format!(
        "[compacted {tool} {kind}: {} ({total_len} chars)]",
        clip(first_line, 160)
    )
}

/// Replace large tool outputs older than the last two turns with one-line
/// stubs. Deterministic, and only above the high-watermark or inline-image cap.
fn compact_input(
    input: &mut [serde_json::Value],
    item_turns: &[usize],
    turn: usize,
) -> Option<HarnessCompactionEvent> {
    let before = input_chars(input);
    let (mut total_images, mut total_image_bytes) =
        input.iter().fold((0usize, 0usize), |acc, it| {
            let (c, b) = output_image_stats(it);
            (acc.0 + c, acc.1 + b)
        });
    let over_text = before > COMPACTION_THRESHOLD_CHARS;
    let over_images =
        total_images > MAX_INLINE_IMAGES || total_image_bytes > MAX_INLINE_IMAGE_BASE64_BYTES;
    if !over_text && !over_images {
        return None;
    }
    let names: BTreeMap<String, String> = input
        .iter()
        .filter(|item| item["type"] == "function_call")
        .filter_map(|item| {
            Some((
                item["call_id"].as_str()?.to_owned(),
                item["name"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let mut compacted = 0;
    for (item, &item_turn) in input.iter_mut().zip(item_turns) {
        if item["type"] != "function_call_output" || item_turn + 2 > turn {
            continue;
        }
        let tool = item["call_id"]
            .as_str()
            .and_then(|id| names.get(id))
            .map_or("tool", String::as_str);
        if over_text {
            if let Some(output) = item["output"].as_str() {
                if output.len() <= 500 || output.starts_with("[compacted ") {
                    continue;
                }
                let stub = format!(
                    "[compacted {tool} output: {} ({} chars)]",
                    clip(output.lines().next().unwrap_or_default().trim(), 160),
                    output.len()
                );
                item["output"] = serde_json::Value::String(stub);
                compacted += 1;
            } else if let Some(parts) = item["output"].as_array() {
                let (img_count, img_bytes) = output_image_stats(item);
                let raw_len: usize = parts.iter().map(|p| p.to_string().len()).sum();
                if img_count == 0 && raw_len <= 500 {
                    continue;
                }
                let stub = compact_array_stub(parts, tool);
                item["output"] = serde_json::Value::String(stub);
                total_images = total_images.saturating_sub(img_count);
                total_image_bytes = total_image_bytes.saturating_sub(img_bytes);
                compacted += 1;
            }
        } else {
            if total_images <= MAX_INLINE_IMAGES
                && total_image_bytes <= MAX_INLINE_IMAGE_BASE64_BYTES
            {
                break;
            }
            let (img_count, img_bytes) = output_image_stats(item);
            if img_count == 0 {
                continue;
            }
            if let Some(parts) = item["output"].as_array() {
                let stub = compact_array_stub(parts, tool);
                item["output"] = serde_json::Value::String(stub);
                total_images = total_images.saturating_sub(img_count);
                total_image_bytes = total_image_bytes.saturating_sub(img_bytes);
                compacted += 1;
            }
        }
    }
    (compacted > 0).then(|| HarnessCompactionEvent {
        turn,
        before_chars: before,
        after_chars: input_chars(input),
        compacted_items: compacted,
    })
}

fn tool_label(name: &str, args: &serde_json::Value) -> String {
    let field = |k: &str| arg_str(args, k).unwrap_or_default();
    let label = match name {
        "inspect" => format!(
            "inspect {} {} {}",
            field("op"),
            field("path"),
            field("query")
        ),
        "edit" => {
            let paths: Vec<_> = args["edits"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|e| e["path"].as_str())
                .collect();
            format!("edit {}", paths.join(", "))
        }
        "verify" => format!("verify {}", field("command")),
        other => other.to_owned(),
    };
    clip(label.trim(), 200)
}

async fn run_hybrid<F>(
    root: &Path,
    req: &HarnessRunRequest,
    emit: Arc<F>,
    txn: &mut Transaction,
    result: &mut HarnessRunResult,
) -> Result<()>
where
    F: Fn(HarnessStreamEvent) + Send + Sync + 'static,
{
    use responses::OutputItem;
    use serde_json::{json, Value};
    use HarnessStreamEvent as Event;
    ensure!(
        req.responses_url.is_some(),
        "Hybrid mode requires a Responses broker (--responses-url)"
    );
    let model = responses::model(req)?.to_owned();
    emit(Event::Packing);
    let start = Instant::now();
    let (system, user_text, packed) = if req.terminal_mode {
        let (dir, request) = (root.to_owned(), req.clone());
        let (text, packed) =
            tokio::task::spawn_blocking(move || build_terminal_turn0_context(&dir, &request))
                .await?;
        (TERMINAL_SYSTEM_PROMPT, text, packed)
    } else {
        let packed = pack_request(root, req).await?;
        let text =
            build_hybrid_prompt_with_root(root, &req.prompt, &packed, req.editable_root.as_deref());
        (HYBRID_SYSTEM_PROMPT, text, packed)
    };
    result.pack_ms = start.elapsed().as_millis() as u64;
    result.skeleton_tokens_saved = packed.skeleton_tokens_saved;
    result.naive_full_tokens = packed.naive_full_tokens;
    emit(Event::Packed {
        files: packed.files.into_iter().map(|f| f.info).collect(),
        prompt_tokens: estimate_tokens_smart(system) + estimate_tokens_smart(&user_text),
        skeleton_tokens_saved: result.skeleton_tokens_saved,
        pack_ms: result.pack_ms,
    });

    let tools = hybrid_tool_schemas();
    result.tool_schema_sha256 = Some(sha256_hex(tools.to_string().as_bytes()));
    let (max_turns, max_tools) = if req.terminal_mode {
        (
            req.max_turns.unwrap_or(DEFAULT_TERMINAL_TURNS).max(1),
            req.max_tool_calls
                .unwrap_or(DEFAULT_TERMINAL_TOOL_CALLS)
                .max(1),
        )
    } else {
        (
            req.max_turns
                .unwrap_or(MAX_HYBRID_TURNS)
                .clamp(1, MAX_HYBRID_TURNS),
            req.max_tool_calls
                .unwrap_or(MAX_HYBRID_TOOL_CALLS)
                .clamp(1, MAX_HYBRID_TOOL_CALLS),
        )
    };
    let (mut input, mut item_turns, instructions) = if model.starts_with("gpt-") {
        (
            vec![
                json!({"role":"developer","content":[{"type":"input_text","text":system}]}),
                json!({"role":"user","content":[{"type":"input_text","text":user_text}]}),
            ],
            vec![0, 0],
            "",
        )
    } else {
        (
            vec![json!({"role":"user","content":[{"type":"input_text","text":user_text}]})],
            vec![0],
            system,
        )
    };
    let mut state = HybridState {
        terminal_mode: req.terminal_mode,
        ..Default::default()
    };
    let mut turn = 1usize;
    while turn <= max_turns {
        result.turns = turn;
        emit(Event::Prompting { turn, max_turns });
        let remaining_tools = max_tools.saturating_sub(result.tool_calls);
        let mut body = json!({
            "model": model,
            "instructions": instructions,
            "input": input,
            "tools": tools,
            "tool_choice": "auto",
            "parallel_tool_calls": remaining_tools > 2,
            "store": false,
            "stream": true,
            "prompt_cache_key": req.run_id,
        });
        if let Some(effort) = responses::effort(req) {
            body["reasoning"] = json!({"effort": effort});
        }
        if req.terminal_mode && model.starts_with("gpt-") {
            body["include"] = json!(["reasoning.encrypted_content"]);
        }
        let started = Instant::now();
        let mut call = HarnessLlmCall {
            turn,
            model: req.model_id.clone(),
            ..Default::default()
        };
        let reply = responses::run_body(
            req,
            &body,
            &mut call,
            emit.as_ref(),
            Duration::from_secs(30),
        )
        .await;
        call.elapsed_ms = started.elapsed().as_millis() as u64;
        record_call(result, call);
        let reply = reply?;
        if !reply.text.trim().is_empty() {
            result.final_markdown = reply.text.trim().to_owned();
        }
        // Echo model items statelessly (no provider IDs), preserving encrypted reasoning carriers.
        for item in &reply.items {
            match item {
                OutputItem::Reasoning {
                    encrypted_content,
                    summary,
                } => input.push(json!({
                    "type": "reasoning",
                    "encrypted_content": encrypted_content,
                    "summary": summary
                })),
                OutputItem::Message(text) if !text.is_empty() => input.push(json!({
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text}]
                })),
                OutputItem::Call(c) => input.push(json!({
                    "type": "function_call",
                    "call_id": c.call_id,
                    "name": c.name,
                    "arguments": c.arguments
                })),
                OutputItem::Message(_) => continue,
            }
            item_turns.push(turn);
        }
        let calls: Vec<_> = reply.calls().cloned().collect();
        if calls.is_empty() {
            let turns_left = max_turns.saturating_sub(turn);
            if state.edited.is_empty()
                && !(req.terminal_mode && state.verified)
                && !state.nudged
                && result.tool_calls < max_tools
                && turns_left >= 1
            {
                state.nudged = true;
                input.push(json!({"role":"user","content":[{"type":"input_text","text":NUDGE}]}));
                item_turns.push(turn);
                turn += 1;
                continue;
            }
            let unverified_latest_edit = state.last_edit_turn.is_some_and(|e| {
                !state.verified || state.last_exec_verify_ok_turn.is_none_or(|v| v < e)
            });
            let zero_test_only = state.latest_exec_verify_zero_tests;
            if !state.edited.is_empty()
                && !state.pre_completion_gate_fired
                && turns_left >= 1
                && result.tool_calls < max_tools
                && (unverified_latest_edit || zero_test_only)
            {
                state.pre_completion_gate_fired = true;
                let modified: Vec<_> = state.edited.iter().take(12).cloned().collect();
                let files_note = if state.edited.len() > 12 {
                    format!(
                        "{} (+{} more)",
                        modified.join(", "),
                        state.edited.len() - 12
                    )
                } else {
                    modified.join(", ")
                };
                let deficit = if unverified_latest_edit {
                    "no passing substantive verification command has succeeded since your latest edit"
                } else {
                    "your post-edit test runner exited 0 with 0 passing tests"
                };
                let gate_msg = format!(
                    "Pre-completion check: {deficit}. Modified file(s): {files_note}. Run a focused verification command now; edit again only if it fails."
                );
                input
                    .push(json!({"role":"user","content":[{"type":"input_text","text":gate_msg}]}));
                item_turns.push(turn);
                turn += 1;
                continue;
            }
            break;
        }
        let mut outputs: Vec<(String, String, Option<InlineImage>)> =
            Vec::with_capacity(calls.len());
        struct PreparedCall {
            call: responses::FunctionCall,
            budget_idx: usize,
            executed: bool,
            args: std::result::Result<Value, serde_json::Error>,
        }
        enum CallGroup {
            Inspect(Vec<PreparedCall>),
            Verify(Vec<PreparedCall>),
            Single(PreparedCall),
        }
        let base_tool_calls = result.tool_calls;
        result.tool_calls += calls.len();
        let mut groups: Vec<CallGroup> = Vec::new();
        for (offset, call) in calls.into_iter().enumerate() {
            let budget_idx = base_tool_calls + offset + 1;
            let executed = budget_idx <= max_tools;
            let args = serde_json::from_str::<Value>(&call.arguments);
            let item = PreparedCall {
                call,
                budget_idx,
                executed,
                args,
            };
            if item.executed && item.args.is_ok() && item.call.name == "inspect" {
                if let Some(CallGroup::Inspect(batch)) = groups.last_mut() {
                    batch.push(item);
                } else {
                    groups.push(CallGroup::Inspect(vec![item]));
                }
            } else if item.executed && item.args.is_ok() && item.call.name == "verify" {
                if let Some(CallGroup::Verify(batch)) = groups.last_mut() {
                    batch.push(item);
                } else {
                    groups.push(CallGroup::Verify(vec![item]));
                }
            } else {
                groups.push(CallGroup::Single(item));
            }
        }
        let emit_thought = |item: &PreparedCall| {
            emit(Event::Thought(format!(
                "[tool {}] {}\n",
                item.budget_idx,
                item.args.as_ref().map_or_else(
                    |_| item.call.name.clone(),
                    |a| tool_label(&item.call.name, a)
                )
            )));
        };
        let mut repeat_failure_this_turn = false;
        for group in groups {
            match group {
                CallGroup::Inspect(batch) => {
                    for item in &batch {
                        emit_thought(item);
                    }
                    let terminal = req.terminal_mode;
                    let handles: Vec<_> = batch
                        .iter()
                        .map(|item| {
                            let dir = root.to_owned();
                            let a = item.args.as_ref().expect("validated above").clone();
                            tokio::task::spawn_blocking(move || {
                                let started = Instant::now();
                                let out = execute_inspect(&dir, &a, terminal);
                                (out, started.elapsed().as_millis() as u64)
                            })
                        })
                        .collect();
                    let results = join_all_handles(handles).await;
                    for (item, joined) in batch.into_iter().zip(results) {
                        let (mut out, elapsed_ms) = joined.unwrap_or_else(|e| {
                            (
                                InspectOutput {
                                    text: format!("ERROR: inspect crashed: {e}"),
                                    ok: false,
                                    image: None,
                                    read_meta: None,
                                },
                                0,
                            )
                        });
                        if out.ok && out.image.is_none() {
                            if let Some(meta) = out.read_meta.take() {
                                out.text =
                                    apply_read_span_dedup(&mut state.seen_reads, &meta, out.text);
                            }
                        }
                        repeat_failure_this_turn |= record_tool_call_outcome(
                            &mut state,
                            &item.call.name,
                            &item.call.arguments,
                            item.args.as_ref().ok(),
                            true,
                            out.ok,
                        );
                        result.tool_events.push(HarnessToolEvent {
                            turn,
                            call_id: item.call.call_id.clone(),
                            name: item.call.name,
                            arguments: item.call.arguments,
                            executed: true,
                            ok: out.ok,
                            elapsed_ms,
                            output_chars: out.text.len(),
                            output: out.text.clone(),
                        });
                        outputs.push((item.call.call_id, out.text, out.image));
                    }
                }
                CallGroup::Verify(batch) if batch.len() >= 2 => {
                    for item in &batch {
                        emit_thought(item);
                    }
                    let terminal_mode = state.terminal_mode;
                    let batch_started = Instant::now();
                    enum PendingVerify {
                        Immediate {
                            text: String,
                            ok: bool,
                            elapsed_ms: u64,
                        },
                        Spawned(tokio::task::JoinHandle<VerifyRunOutcome>),
                    }
                    let mut pending = Vec::with_capacity(batch.len());
                    for item in &batch {
                        let a = item.args.as_ref().expect("validated above");
                        match prepare_verify_command(a, terminal_mode) {
                            Err(error) => pending.push(PendingVerify::Immediate {
                                text: error,
                                ok: false,
                                elapsed_ms: 0,
                            }),
                            Ok((command, shell, secs)) => {
                                emit(Event::Verifying {
                                    turn,
                                    command: command.clone(),
                                });
                                let dir = root.to_owned();
                                let handle = tokio::spawn(async move {
                                    run_prepared_verify(&dir, command, shell, secs, terminal_mode)
                                        .await
                                });
                                pending.push(PendingVerify::Spawned(handle));
                            }
                        }
                    }
                    let _guard = AbortOnDrop(
                        pending
                            .iter()
                            .filter_map(|slot| match slot {
                                PendingVerify::Spawned(handle) => Some(handle.abort_handle()),
                                PendingVerify::Immediate { .. } => None,
                            })
                            .collect(),
                    );
                    let mut all_substantive_ok = true;
                    let mut any_substantive = false;
                    let mut any_ran = false;
                    let mut passed_substantive: Vec<(String, Option<VerifySummary>)> = Vec::new();
                    for (item, slot) in batch.into_iter().zip(pending) {
                        let outcome = match slot {
                            PendingVerify::Immediate {
                                text,
                                ok,
                                elapsed_ms,
                            } => VerifyRunOutcome {
                                text,
                                ok,
                                elapsed_ms,
                                command: None,
                                raw_output: None,
                                summary: None,
                            },
                            PendingVerify::Spawned(handle) => match handle.await {
                                Ok(outcome) => outcome,
                                Err(e) => VerifyRunOutcome {
                                    text: format!("ERROR: verify crashed: {e}"),
                                    ok: false,
                                    elapsed_ms: batch_started.elapsed().as_millis() as u64,
                                    command: None,
                                    raw_output: None,
                                    summary: None,
                                },
                            },
                        };
                        repeat_failure_this_turn |= record_tool_call_outcome(
                            &mut state,
                            &item.call.name,
                            &item.call.arguments,
                            item.args.as_ref().ok(),
                            true,
                            outcome.ok,
                        );
                        if let (Some(cmd), Some(raw)) = (outcome.command, outcome.raw_output) {
                            any_ran = true;
                            let pure_status = is_pure_vcs_or_dir_status_command(&cmd);
                            if !pure_status || result.verify_cmd.is_none() {
                                result.verify_cmd = Some(cmd.clone());
                                result.verify_output = Some(raw);
                            }
                            if !pure_status {
                                any_substantive = true;
                                all_substantive_ok &= outcome.ok;
                                if outcome.ok {
                                    passed_substantive.push((cmd, outcome.summary));
                                }
                            }
                        } else {
                            any_substantive = true;
                            all_substantive_ok = false;
                        }
                        result.tool_events.push(HarnessToolEvent {
                            turn,
                            call_id: item.call.call_id.clone(),
                            name: item.call.name,
                            arguments: item.call.arguments,
                            executed: true,
                            ok: outcome.ok,
                            elapsed_ms: outcome.elapsed_ms,
                            output_chars: outcome.text.len(),
                            output: outcome.text.clone(),
                        });
                        outputs.push((item.call.call_id, outcome.text, None));
                    }
                    if any_ran {
                        result.verify_ms += batch_started.elapsed().as_millis() as u64;
                    }
                    if any_substantive {
                        if all_substantive_ok {
                            for (cmd, sum) in passed_substantive {
                                record_substantive_verify_outcome(
                                    &mut state,
                                    turn,
                                    &cmd,
                                    true,
                                    sum.as_ref(),
                                );
                            }
                        } else {
                            state.verified = false;
                        }
                    }
                }
                CallGroup::Verify(mut batch) => {
                    let item = batch.pop().expect("non-empty verify batch");
                    emit_thought(&item);
                    let started = Instant::now();
                    let a = item.args.as_ref().expect("validated above");
                    let (text, ok) =
                        tool_verify(root, a, turn, &mut state, result, emit.as_ref()).await;
                    repeat_failure_this_turn |= record_tool_call_outcome(
                        &mut state,
                        &item.call.name,
                        &item.call.arguments,
                        item.args.as_ref().ok(),
                        true,
                        ok,
                    );
                    result.tool_events.push(HarnessToolEvent {
                        turn,
                        call_id: item.call.call_id.clone(),
                        name: item.call.name,
                        arguments: item.call.arguments,
                        executed: true,
                        ok,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                        output_chars: text.len(),
                        output: text.clone(),
                    });
                    outputs.push((item.call.call_id, text, None));
                }
                CallGroup::Single(item) => {
                    emit_thought(&item);
                    let started = Instant::now();
                    let (text, ok) = if !item.executed {
                        (
                            format!(
                                "ERROR: tool budget exhausted ({max_tools}/{max_tools} calls used); this call was not executed."
                            ),
                            false,
                        )
                    } else {
                        match (&item.args, item.call.name.as_str()) {
                            (Err(e), _) => {
                                (format!("ERROR: arguments are not valid JSON: {e}"), false)
                            }
                            (Ok(a), "edit") => {
                                emit(Event::Applying { turn });
                                let apply = Instant::now();
                                let prev_turns = txn.turns.len();
                                let out = tool_edit(
                                    root,
                                    a,
                                    txn,
                                    &mut state,
                                    result,
                                    req.editable_root.as_deref(),
                                )
                                .await;
                                if out.1 && txn.turns.len() > prev_turns {
                                    state.last_edit_turn = Some(turn);
                                    if state.last_verify_turn >= Some(turn) {
                                        state.last_verify_turn = None;
                                    }
                                    if state.last_exec_verify_ok_turn >= Some(turn) {
                                        state.last_exec_verify_ok_turn = None;
                                    }
                                    state.only_filtered_test_since_edit = false;
                                    state.latest_exec_verify_zero_tests = false;
                                }
                                result.apply_ms += apply.elapsed().as_millis() as u64;
                                out
                            }
                            (Ok(_), other) => (
                                format!(
                                    "ERROR: unknown tool `{other}`; available: inspect, edit, verify"
                                ),
                                false,
                            ),
                        }
                    };
                    repeat_failure_this_turn |= record_tool_call_outcome(
                        &mut state,
                        &item.call.name,
                        &item.call.arguments,
                        item.args.as_ref().ok(),
                        item.executed,
                        ok,
                    );
                    result.tool_events.push(HarnessToolEvent {
                        turn,
                        call_id: item.call.call_id.clone(),
                        name: item.call.name,
                        arguments: item.call.arguments,
                        executed: item.executed,
                        ok,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                        output_chars: text.len(),
                        output: text.clone(),
                    });
                    outputs.push((item.call.call_id, text, None));
                }
            }
        }
        let used = result.tool_calls.min(max_tools);
        let (turns_left, tools_left) = (max_turns - turn, max_tools - used);
        let mut footer = format!(
            "\n[budget: turn {turn}/{max_turns} · tools {used}/{max_tools} · edited {} file(s)]",
            state.edited.len()
        );
        let edit_unverified = state.last_edit_turn.is_some_and(|e| {
            !state.verified || state.last_exec_verify_ok_turn.is_none_or(|v| v < e)
        });
        if turns_left > 0 && turns_left <= 2 && edit_unverified {
            let _ = write!(
                footer,
                "\n[pacing: {turns_left} turn(s) left; edit unverified — run focused contract verification before finishing]"
            );
        } else if turns_left == 3 && state.edited.is_empty() {
            footer.push_str(
                "\n[pacing: 3 turns left with no edits applied — converge on minimal fix and verify]",
            );
        } else if req.terminal_mode
            && max_turns >= 12
            && turns_left == 4
            && (!state.verified || state.edited.is_empty())
        {
            footer.push_str(
                "\n[pacing: 4 turns left — converge on runnable deliverable and decisive check so you keep repair headroom]",
            );
        }
        if state.last_edit_turn.is_some_and(|e| {
            state.verified && state.last_exec_verify_ok_turn.is_some_and(|v| v >= e)
        }) && state.only_filtered_test_since_edit
            && !state.latest_exec_verify_zero_tests
            && turns_left >= 3
            && !state.filtered_hint_emitted
        {
            state.filtered_hint_emitted = true;
            footer.push_str(
                "\n[check: only a filtered test subset passed since your last edit — run the full affected test file and verify an unmodified sibling/edge case before finishing]",
            );
        }
        if repeat_failure_this_turn {
            footer.push_str(
                "\n[loop: identical failing call repeated — change strategy, inspect the underlying source directly, or narrow scope instead of retrying]",
            );
        }
        if req.terminal_mode {
            if (tools_left <= 4 || turns_left <= 2)
                && !(turns_left > 0 && turns_left <= 2 && edit_unverified)
            {
                footer.push_str("\nCheck outstanding requirements now and summarize the result.");
            }
        } else if turns_left <= 2 && state.edited.is_empty() {
            let _ = write!(
                footer,
                "\nURGENT: no edits applied and only {turns_left} response(s) left. Apply your fix with `edit` now."
            );
        } else if turn >= 5 && turns_left > 2 && state.edited.is_empty() {
            let _ = write!(
                footer,
                "\nPACING: turn {turn}/{max_turns} with 0 files edited. Apply your first batched `edit` next turn so you keep enough turns to verify and refine."
            );
        }
        if !req.terminal_mode && tools_left <= 4 {
            let _ = write!(
                footer,
                "\nWARNING: only {tools_left} tool call(s) left. Prioritize the final `edit`, then stop."
            );
        }
        if let Some((_, last, _)) = outputs.last_mut() {
            last.push_str(&footer);
        }
        for (call_id, text, image) in outputs {
            let output = match image {
                Some(img) if model.starts_with("gpt-") => json!([
                    {"type": "input_text", "text": text},
                    {"type": "input_image", "image_url": img.data_url, "detail": "high"}
                ]),
                _ => Value::String(text),
            };
            input.push(json!({"type":"function_call_output","call_id":call_id,"output":output}));
            item_turns.push(turn);
        }
        if let Some(event) = compact_input(&mut input, &item_turns, turn) {
            state.seen_reads.clear();
            result.compaction_events.push(event);
        }
        // No further generation can act once every tool invocation is spent.
        if result.tool_calls >= max_tools {
            break;
        }
        turn += 1;
    }
    result.apply_ok = !state.edited.is_empty();
    result.first_try_apply_ok = state.first_edit.unwrap_or(false);
    result.verified = state.verified && (req.terminal_mode || !state.edited.is_empty());
    Ok(())
}

// Multiple desktop windows can submit independent requests for the same
// workspace. Do not let one turn snapshot another run's temporary changes.
static ACTIVE_ROOTS: LazyLock<Mutex<BTreeSet<PathBuf>>> = LazyLock::new(Default::default);
struct WorkspaceGuard(PathBuf);

impl WorkspaceGuard {
    fn acquire(root: &str) -> Result<Self> {
        let path = fs::canonicalize(root)?;
        let mut active = ACTIVE_ROOTS.lock().unwrap_or_else(|err| err.into_inner());
        ensure!(
            active.insert(path.clone()),
            "A harness run is already active in {}",
            path.display()
        );
        Ok(Self(path))
    }
}

impl Drop for WorkspaceGuard {
    fn drop(&mut self) {
        ACTIVE_ROOTS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .remove(&self.0);
    }
}

pub async fn run_harness_loop<F>(
    mut req: HarnessRunRequest,
    on_event: F,
) -> Result<HarnessRunResult>
where
    F: Fn(HarnessStreamEvent) + Send + Sync + 'static,
{
    let started = Instant::now();
    let emit = Arc::new(on_event);
    if req.run_id.is_empty() {
        req.run_id = uuid::Uuid::new_v4().to_string();
    }
    req.hybrid |= req.terminal_mode;
    let guard = WorkspaceGuard::acquire(&req.root_path).inspect_err(|err| {
        emit(HarnessStreamEvent::Failed(err.to_string()));
    })?;
    let root = &guard.0;
    let mut result = HarnessRunResult::default();
    let mut txn = Transaction::default();
    // All exits (including ACP disconnect, timeout and parse errors) converge
    // here, before the UI can receive a successful staging result.
    let outcome = if req.hybrid {
        run_hybrid(root, &req, Arc::clone(&emit), &mut txn, &mut result).await
    } else {
        run_turns(root, &req, Arc::clone(&emit), &mut txn, &mut result).await
    };
    let base = edit_base(root, req.terminal_mode, req.editable_root.as_deref());
    let keep = if req.hybrid {
        // Hybrid edits are atomic per call; never discard a partial fix
        // unless the caller asked for a dry run or a staged review.
        result.operations = txn.combined_operations(root, base);
        if !req.keep_changes && !txn.turns.is_empty() {
            result.rollbacks += 1;
        }
        req.keep_changes
    } else if outcome.is_ok() {
        req.keep_changes
    } else {
        req.keep_failed
    };
    let cleanup = txn.finish(base, keep).await;
    result.wall_ms = started.elapsed().as_millis() as u64;
    result.success = outcome.is_ok() && cleanup.is_ok();
    if result.success {
        emit(HarnessStreamEvent::Done {
            verified: result.verified,
            turns: result.turns,
        });
    } else {
        result.verified = false;
        let message = [outcome.err(), cleanup.err()]
            .into_iter()
            .flatten()
            .map(|err| format!("{err:#}"))
            .collect::<Vec<_>>()
            .join("\n");
        emit(HarnessStreamEvent::Failed(message.clone()));
        result.error = Some(message);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::context_graph_service::pack_harness_context;
    use tempfile::tempdir;

    fn tool_inspect(root: &Path, args: &serde_json::Value, terminal: bool) -> (String, bool) {
        let out = execute_inspect(root, args, terminal);
        (out.text, out.ok)
    }

    #[test]
    fn diagnostic_references_expand_only_checked_workspace_files() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path();
        for file in [
            "pkg/a.py",
            "src/b.rs",
            "src/c.ts",
            "tests/test_a.py",
            "src/d.py",
        ] {
            fs::create_dir_all(root.join(file).parent().unwrap())?;
            fs::write(root.join(file), format!("contents of {file}"))?;
        }
        let big: String = (1..=800)
            .map(|i| format!("assert function_{i}(value) == {i}\n"))
            .collect();
        fs::write(root.join("tests/test_a.py"), &big)?;
        fs::write(root.join("src/d.py"), &big)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("pkg/a.py"), root.join("link.py"))?;
        let log = format!(
            "File \"/app/pkg/a.py\", line 123, in f\npkg/a.py:22: failure\npkg/a.py:22:\n --> src/b.rs:42:10\n at f ({}/src/c.ts:18:5)\ntests/test_a.py:622: AssertionError\nlink.py:11: \n../pkg/a.py:1:\n/other/src/b.rs:1:2\nmissing.py:32:\n{}",
            root.display(), "noise\n".repeat(100));
        let refs = extract_diagnostic_file_refs(root, &log);
        assert_eq!(refs.len(), 4, "{refs:?}");
        assert_eq!(refs["pkg/a.py"], [22, 123]);
        assert_eq!(refs["src/b.rs"], [42]);
        assert_eq!(refs["src/c.ts"], [18]);
        assert_eq!(refs["tests/test_a.py"], [622]);
        let mut txn = Transaction::default();
        txn.touched.insert("src/d.py".to_owned());
        let prompt = txn.repair_prompt(root, "Update behavior", "", "verify", &log);
        assert!(prompt.contains("assert function_622(value) == 622"));
        assert!(prompt.contains("path=\"tests/test_a.py\" mode=\"excerpt\""));
        assert!(prompt.contains("contents of src/b.rs") && prompt.contains("contents of pkg/a.py"));
        assert!(prompt.contains("path=\"src/d.py\""));
        assert!(!prompt.contains("assert function_455(value)"));
        let failed = "MODIFY src/d.py\n```\n<<<<<<< SEARCH\nassert function_718(value) == 718\nstale line\n=======\npass\n>>>>>>> REPLACE\n```";
        let repair = txn.repair_prompt(root, "Update behavior", failed, "apply", "stale");
        assert!(repair.contains("assert function_718(value) == 718"));
        assert!(!repair.contains("stale line"));
        Ok(())
    }

    #[test]
    fn targeted_python_checks_limit_and_quote_public_tests() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path();
        for path in ["src/pkg", "tests/unit", ".venv/bin"] {
            fs::create_dir_all(root.join(path))?;
        }
        for file in [
            "pyproject.toml",
            ".venv/bin/python",
            ".venv/bin/pytest",
            "tests/unit/test_widget.py",
            "tests/widget_test.py",
            "src/pkg/new user's.py",
            "tests/unrelated.py",
        ] {
            fs::write(root.join(file), "")?;
        }
        fs::write(root.join("src/pkg/widget.py"), "def example_symbol(): pass")?;
        fs::write(
            root.join("tests/test_behavior.py"),
            "assert example_symbol()",
        )?;
        for i in 0..10 {
            fs::write(
                root.join(format!("tests/test_case_{i}.py")),
                "from pkg import widget",
            )?;
        }
        let files = [
            "src/pkg/widget.py".into(),
            "src/pkg/new user's.py".into(),
            "deleted.py".into(),
        ];
        let cmd = build_targeted_verify_command(root, &files, "fix example_symbol").unwrap();
        assert!(
            cmd.starts_with(
                ".venv/bin/python -m py_compile 'src/pkg/widget.py' 'src/pkg/new user'\\''s.py' &&"
            ),
            "{cmd}"
        );
        assert!(cmd.contains(".venv/bin/pytest -q --tb=short --maxfail=5"));
        assert_eq!(cmd.matches("'tests/").count(), 6);
        assert!(
            cmd.contains("test_widget.py")
                && cmd.contains("widget_test.py")
                && cmd.contains("test_behavior.py")
        );
        assert!(!cmd.contains("unrelated") && !cmd.contains("deleted"));
        let compile = build_targeted_verify_command(root, &files[1..], "anything").unwrap();
        assert!(!compile.contains("pytest") && compile.contains("py_compile"));
        assert!(build_targeted_verify_command(root, &["src/lib.rs".into()], "").is_none());
        Ok(())
    }

    async fn broker(
        replies: Vec<Vec<u8>>,
    ) -> Result<(
        String,
        tokio::task::JoinHandle<Result<Vec<serde_json::Value>>>,
    )> {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}/v1/responses", listener.local_addr()?);
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for reply in replies {
                let (socket, _) = listener.accept().await?;
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await?;
                assert_eq!(line, "POST /v1/responses HTTP/1.1\r\n");
                let mut headers = BTreeMap::new();
                loop {
                    line.clear();
                    socket.read_line(&mut line).await?;
                    if line.trim().is_empty() {
                        break;
                    }
                    let (key, value) = line.split_once(':').unwrap();
                    headers.insert(key.to_lowercase(), value.trim().to_owned());
                }
                assert_eq!(headers["authorization"], "Bearer test-key");
                assert_eq!(headers["x-local"], "yes");
                let mut data = vec![0; headers["content-length"].parse()?];
                socket.read_exact(&mut data).await?;
                requests.push(serde_json::from_slice(&data)?);
                socket.get_mut().write_all(&reply).await?;
            }
            Ok(requests)
        });
        Ok((url, server))
    }

    fn direct_request(root: &Path, url: &str) -> HarnessRunRequest {
        serde_json::from_value(serde_json::json!({
            "rootPath": root, "prompt":"Fix value.py", "responsesUrl": url, "modelId":"demo",
            "reasoningEffort":"high", "apiKey":"test-key", "extraHeaders":{"X-Local":"yes"},
            "verifyCmd":"grep -q fixed value.py"
        }))
        .unwrap()
    }

    fn completion(text: &str, deltas: bool) -> Vec<u8> {
        use serde_json::json;
        let mut body = String::from(": ping\r\n\r\n");
        if deltas {
            for delta in [text, "\n"] {
                let _ = write!(
                    body,
                    "data: {}\r\n\r\n",
                    json!({"type":"response.output_text.delta","delta":delta})
                );
            }
        }
        let response = json!({"id":"resp-1","model":"actual","service_tier":"priority",
            "output":[{"type":"message","content":[{"type":"output_text","text":text}]}],
            "usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":20},
                "cache_write_input_tokens":7,"output_tokens":64,"output_tokens_details":{"reasoning_tokens":11},
                "total_tokens":164,"extra_detail":42}});
        let _ = write!(
            body,
            "event: response.completed\ndata: {}\n\n",
            json!({"response":response})
        );
        let mut reply = b"HTTP/1.1 200 OK\r\nX-Request-ID: req-1\r\nX-CPA-Trace-ID: trace-1\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        for part in body.as_bytes().chunks(5) {
            reply.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
            reply.extend_from_slice(part);
            reply.extend_from_slice(b"\r\n");
        }
        reply.extend_from_slice(b"0\r\n\r\n");
        reply
    }

    #[tokio::test]
    async fn direct_sse_retries_before_output_and_keeps_raw_usage() -> Result<()> {
        let limit = b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n".to_vec();
        let (url, server) = broker(vec![limit.clone(), completion("hello 🌍", true)]).await?;
        let root = tempdir()?;
        let req = direct_request(root.path(), &url);
        let mut call = HarnessLlmCall {
            turn: 1,
            ..Default::default()
        };
        let answer = responses::run(
            &req,
            "exact task",
            &mut call,
            &|_| {},
            Duration::from_millis(5),
        )
        .await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 2);
        for body in requests {
            assert_eq!(body["model"], "demo");
            assert_eq!(body["reasoning"]["effort"], "high");
            assert_eq!(body["tools"], serde_json::json!([]));
            assert_eq!(body["tool_choice"], "none");
            assert_eq!(body["stream"], true);
            assert_eq!(body["input"][0]["role"], "user");
            assert_eq!(body["input"][0]["content"][0]["text"], "exact task");
        }
        assert_eq!(answer, "hello 🌍\n");
        assert_eq!(call.transport_retries, 1);
        assert!(call.retry_wait_ms >= 5);
        assert_eq!(call.request_id.as_deref(), Some("req-1"));
        assert_eq!(call.x_cpa_trace_id.as_deref(), Some("trace-1"));
        assert_eq!(call.model.as_deref(), Some("actual"));
        assert_eq!(call.response_id.as_deref(), Some("resp-1"));
        assert_eq!(call.service_tier.as_deref(), Some("priority"));
        assert_eq!(call.raw_usage.unwrap()["extra_detail"], 42);
        let usage = call.usage.unwrap();
        assert_eq!(
            [
                usage.input_tokens,
                usage.cached_input_tokens,
                usage.cache_write_input_tokens,
                usage.output_tokens,
                usage.reasoning_output_tokens,
                usage.total_tokens
            ],
            [100, 20, 7, 64, 11, 164]
        );

        for (replies, retries, msg) in [
            (vec![limit.clone(), limit.clone(), limit], 2, "429"),
            (vec![b"HTTP/1.1 500 Error\r\n\r\n".to_vec()], 0, "500"),
            (vec![b"HTTP/1.1 200 OK\r\n\r\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"stop\"}}}\n\n".to_vec()], 0, "stop"),
            (vec![b"HTTP/1.1 200 OK\r\n\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n".to_vec()], 0, "closed")
        ] {
            let (url, server) = broker(replies).await?;
            let req = direct_request(root.path(), &url);
            let mut call = HarnessLlmCall::default();
            let error = responses::run(&req, "prompt", &mut call, &|_| {}, Duration::ZERO).await.unwrap_err();
            assert!(error.to_string().contains(msg), "{error}");
            assert_eq!(call.transport_retries, retries);
            server.await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn direct_loop_accumulates_exact_provider_totals_across_repair() -> Result<()> {
        let root = tempdir()?;
        fs::write(root.path().join("value.py"), "original\n")?;
        let patch = |value| format!("REWRITE value.py\n```\n{value}\n```");
        let (url, server) = broker(vec![
            completion(&patch("bad"), true),
            completion(&patch("fixed"), false),
        ])
        .await?;
        let result = run_harness_loop(direct_request(root.path(), &url), |_| {}).await?;
        assert!(result.verified, "{:?}", result.error);
        let requests = server.await??;
        assert!(requests[1]["input"][0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("verify failed"));
        assert_eq!(result.llm_calls.len(), 2);
        assert_eq!(result.llm_calls[1].turn, 2);
        assert_eq!(result.prompt_tokens, 200);
        assert_eq!(result.total_tokens, 328);
        assert_eq!(result.usage.unwrap().cached_input_tokens, 40);
        assert_eq!(
            fs::read_to_string(root.path().join("value.py"))?,
            "original\n"
        );
        Ok(())
    }

    #[test]
    fn detects_checks_in_priority_order() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path();
        assert_eq!(detect_verify_command(root), None);
        for (path, content, expected) in [
            (
                "tests/test_app.py",
                "",
                "python3 -m unittest discover -s tests",
            ),
            ("tests/app.test.ts", "", "node --test tests/*.test.ts"),
            ("tsconfig.json", "{}", "npx tsc --noEmit"),
            (
                "package.json",
                r#"{"scripts":{"test":"node --test"}}"#,
                "npm test",
            ),
            (
                "package.json",
                r#"{"scripts":{"test":"npm","check:web":"tsc","test:ui":"node"}}"#,
                "pnpm check:web && pnpm test:ui",
            ),
            (
                "src-tauri/Cargo.toml",
                "",
                "cargo test --manifest-path src-tauri/Cargo.toml",
            ),
            ("Cargo.toml", "", "cargo test"),
        ] {
            let file = root.join(path);
            fs::create_dir_all(file.parent().unwrap())?;
            fs::write(file, content)?;
            assert_eq!(detect_verify_command(root).as_deref(), Some(expected));
        }
        Ok(())
    }

    #[test]
    fn diagnostic_preserves_early_errors_and_tail() {
        let errors = [
            "error[E0308]",
            "TS2451",
            "FAIL suite",
            "AssertionError",
            "Traceback",
            "panicked at",
            "not ok 8",
        ];
        let verbose = errors.join("\n") + "\n" + &"build noise\n".repeat(200) + "summary";
        let diagnostic = compact_diagnostic(&verbose);
        assert!(diagnostic.lines().count() <= 45);
        assert!(errors.iter().all(|s| diagnostic.contains(s)));
        assert!(diagnostic.ends_with("summary"));
        let prompt = build_repair_prompt(
            "task",
            "noisy old response",
            "verify",
            &verbose,
            &[("target.rs".into(), "fn current() {}".into())],
        );
        assert!(!prompt.contains("noisy old response"));
        assert!(prompt.contains("fn current()"));
    }

    #[tokio::test]
    async fn verification_captures_both_streams_and_times_out() -> Result<()> {
        let dir = tempdir()?;
        let failed =
            run_verify_command(dir.path(), "echo stdout; echo 'FAIL stderr' >&2; exit 3", 5)
                .await?;
        assert_eq!(failed.exit_code, Some(3));
        assert!(failed.raw_output.contains("stdout\nFAIL stderr"));
        let timeout = run_verify_command(dir.path(), "sleep 5", 0).await?;
        assert!(!timeout.passed);
        assert_eq!(timeout.exit_code, None);
        assert!(timeout.compact_diagnostic.contains("timed out"));
        Ok(())
    }

    #[test]
    fn auto_cast_favors_symbols_tests_and_one_hop_skeletons() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path();
        fs::write(
            root.join("main.ts"),
            "import { helper } from './dependency';\nexport function verify() { return helper(); }",
        )?;
        fs::write(root.join("main.test.ts"), "test('works', check);")?;
        fs::write(
            root.join("dependency.ts"),
            format!(
                "import './indirect';\nexport function helper() {{\n{} }}",
                "  doWork();\n".repeat(80)
            ),
        )?;
        fs::write(root.join("indirect.ts"), "export const indirect = 1;")?;
        fs::write(root.join("noise.ts"), "verify();\n".repeat(40))?;
        let auto = pack_with_limits(
            root,
            "verify",
            IgnoreSettings::default(),
            100,
            HarnessPackMode::AutoCast,
            Some(2),
            None,
            None,
        )?;
        assert!(auto.packed_tokens <= 100);
        assert_eq!(
            auto.files
                .iter()
                .map(|f| f.info.path.as_str())
                .collect::<Vec<_>>(),
            ["main.ts", "dependency.ts", "main.test.ts"]
        );
        assert_eq!(auto.files[1].info.mode, HarnessFileMode::Skeleton);
        assert!(auto.skeleton_tokens_saved > 0);
        let naive = pack_harness_context(
            root,
            "verify",
            IgnoreSettings::default(),
            auto.naive_full_tokens.div_ceil(2),
            HarnessPackMode::NaiveFull,
        )?;
        assert_eq!(naive.packed_tokens, auto.naive_full_tokens);
        assert_eq!(naive.files[0].info.path, "noise.ts");
        assert!(naive
            .files
            .iter()
            .all(|f| f.info.mode == HarnessFileMode::Full));
        let explicit = pack_harness_context(
            root,
            "noise.ts verify",
            IgnoreSettings::default(),
            500,
            HarnessPackMode::AutoCast,
        )?;
        assert_eq!(explicit.files[0].info.path, "noise.ts");
        let large = pack_harness_context(
            root,
            "dependency.ts verify",
            IgnoreSettings::default(),
            50,
            HarnessPackMode::AutoCast,
        )?;
        assert!(
            large.packed_tokens <= 50
                && large
                    .files
                    .iter()
                    .any(|f| f.info.path == "dependency.ts"
                        && f.info.mode == HarnessFileMode::Skeleton)
        );
        Ok(())
    }

    #[tokio::test]
    async fn partial_apply_reverts_only_our_writes() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path();
        fs::write(root.join("old"), "initial")?;
        let response = "REWRITE old\n```\nchanged\n```\nCREATE next\n```\nnew\n```";
        let (mut checkpoint, _) =
            Checkpoint::prepare(root, response, &mut BTreeSet::new(), None).await?;
        fs::write(root.join("next"), "concurrent")?;
        assert!(checkpoint.apply(root).await.is_err());
        checkpoint.finish(root, true).await?;
        assert_eq!(fs::read_to_string(root.join("old"))?, "initial");
        assert_eq!(fs::read_to_string(root.join("next"))?, "concurrent");
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_paths_outside_the_workspace_before_reading() -> Result<()> {
        let dir = tempdir()?;
        std::os::unix::fs::symlink(dir.path().parent().unwrap(), dir.path().join("link"))?;
        for path in [
            "absent/../../other",
            "../outside",
            "link/target",
            ".git/config",
            "/absolute",
        ] {
            let proposal = format!("CREATE {path}\n```\nnew\n```");
            assert!(
                Checkpoint::prepare(dir.path(), &proposal, &mut BTreeSet::new(), None)
                    .await
                    .is_err()
            );
        }
        Ok(())
    }

    // Exercise the real ACP handshake, event stream, parser and filesystem.
    fn mock_request(root: &Path, first: &str, second: &str) -> HarnessRunRequest {
        let script = r#"
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    result = {}
    if method == 'initialize':
        assert not req['params']['clientCapabilities']['fs']['writeTextFile']
    if method == 'session/new':
        result = {'sessionId': 'mock'}
    if method == 'session/prompt':
        prompt = req['params']['prompt'][0]['text']
        assert 'READ-ONLY STAGING MODE' in prompt
        is_repair = 'failed:\n' in prompt
        if is_repair:
            assert 'File map:' not in prompt and 'main.txt' in prompt
            if 'verify failed:' in prompt:
                assert 'wrong' in prompt and 'FAIL check' in prompt
        answer = sys.argv[2 if is_repair else 1]
        if answer == 'EOF': sys.exit(1)
        for kind, text in [('agent_thought_chunk','planning'),('agent_message_chunk',answer)]:
            print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'update':{
                'sessionUpdate':kind,'content':{'type':'text','text':text}}}}), flush=True)
        result = {'stopReason':'end_turn'}
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}), flush=True)
"#;
        serde_json::from_value(serde_json::json!({
            "rootPath":root, "prompt":"Update main.txt", "verifyCmd":"grep -q right main.txt || { echo 'FAIL check'; exit 1; }",
            "config":{"id":"mock", "name":"Mock", "command":"python3", "args":["-c",script,first,second]}
        })).unwrap()
    }

    const FIRST: &str = "REWRITE main.txt\n```\nwrong\n```\nCREATE new/file.txt\n```\nadded\n```\nDELETE removed.txt";
    const SECOND: &str = "MODIFY main.txt\n```\n<<<<<<< SEARCH\nwrong\n=======\nright\n>>>>>>> REPLACE\n```\nMODIFY new/file.txt\n```\n<<<<<<< SEARCH\nadded\n=======\nupdated\n>>>>>>> REPLACE\n```";

    fn baseline(root: &Path) -> Result<()> {
        fs::write(root.join("main.txt"), "old\r\n")?;
        fs::write(root.join("removed.txt"), "keep me")?;
        Ok(())
    }

    fn check_restored(root: &Path) -> Result<()> {
        assert_eq!(fs::read_to_string(root.join("main.txt"))?, "old\r\n");
        assert_eq!(fs::read_to_string(root.join("removed.txt"))?, "keep me");
        assert!(!root.join("new").exists());
        Ok(())
    }

    #[tokio::test]
    async fn failed_verification_and_acp_disconnect_roll_back_all_turns() -> Result<()> {
        for second in ["REWRITE main.txt\n```\nwrong again\n```", "EOF"] {
            let dir = tempdir()?;
            baseline(dir.path())?;
            let mut req = mock_request(dir.path(), FIRST, second);
            req.keep_changes = true;
            let result = run_harness_loop(req, |_| {}).await?;
            assert!(!result.success && !result.verified && result.first_try_apply_ok);
            assert_eq!(result.turns, 2);
            assert!(result.error.is_some());
            check_restored(dir.path())?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn self_repair_stages_a_replayable_combined_proposal() -> Result<()> {
        let dir = tempdir()?;
        baseline(dir.path())?;
        let req = mock_request(dir.path(), FIRST, SECOND);
        let events = Arc::new(Mutex::new(Vec::new()));
        let stream = Arc::clone(&events);
        let result = run_harness_loop(req, move |event| stream.lock().unwrap().push(event)).await?;
        assert!(
            result.success && result.verified && result.first_try_apply_ok,
            "{result:?}"
        );
        assert_eq!(result.turns, 2);
        assert!(result.total_tokens > result.prompt_tokens);
        check_restored(dir.path())?;
        let ops = review_service::process_markdown_changes(
            &result.final_markdown,
            &dir.path().to_string_lossy(),
        )
        .await?;
        assert_eq!(ops.len(), 3);
        assert!(matches!(&ops[0], ChangeOperation::Modify {content, ..} if content == "right\r\n"));
        assert!(
            matches!(&ops[1], ChangeOperation::Modify {content, is_new_file: true, ..} if content == "updated")
        );
        let events = events.lock().unwrap();
        assert!(events
            .iter()
            .any(|e| matches!(e, HarnessStreamEvent::Thought(_))));
        assert!(events
            .iter()
            .any(|e| matches!(e, HarnessStreamEvent::Chunk(_))));
        assert!(events
            .iter()
            .any(|e| matches!(e, HarnessStreamEvent::Repairing { turn: 2, .. })));
        assert!(matches!(
            events.last(),
            Some(HarnessStreamEvent::Done { verified: true, .. })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn invalid_first_patch_can_be_repaired_and_kept() -> Result<()> {
        let dir = tempdir()?;
        baseline(dir.path())?;
        let mut req = mock_request(
            dir.path(),
            "MODIFY main.txt\n```\n<<<<<<< SEARCH\nmissing\n=======\nright\n>>>>>>> REPLACE\n```",
            "REWRITE main.txt\n```\nright\n```",
        );
        req.keep_changes = true;
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(
            result.success && result.verified && !result.first_try_apply_ok,
            "{result:?}"
        );
        assert!(!result.final_markdown.contains("missing"));
        assert_eq!(
            fs::read_to_string(dir.path().join("main.txt"))?,
            "right\r\n"
        );
        Ok(())
    }

    // ----------------------------------------------------------------------
    // Hybrid tools and loop.

    #[test]
    fn sha256_and_frozen_tool_schemas() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        let tools = hybrid_tool_schemas();
        let names: Vec<_> = tools
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["inspect", "edit", "verify"]);
        assert!(tools
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["type"] == "function"));
        assert_eq!(
            hybrid_tool_schema_sha256(),
            sha256_hex(hybrid_tool_schemas_json().as_bytes())
        );
        let tokens = estimate_tokens_smart(&hybrid_tool_schemas_json());
        assert!(tokens <= 450, "tool schemas cost {tokens} tokens");
    }

    #[test]
    fn mini_regex_and_glob_semantics() {
        let re = |p: &str, icase| mini_regex::Regex::new(p, icase);
        assert!(re(r"def func_\d+\(", false)
            .unwrap()
            .is_match("def func_12(a):"));
        assert!(!re(r"def func_\d+\(", false)
            .unwrap()
            .is_match("def func_x(a):"));
        assert!(re(r"^class \w+Error\b", false)
            .unwrap()
            .is_match("class ValueError(Exception):"));
        assert!(re("foo|bar", false).unwrap().is_match("a bar b"));
        assert!(re("(?:ab)+c$", false).unwrap().is_match("xxababc"));
        assert!(re("colou?r", true).unwrap().is_match("COLOR"));
        assert!(re("[a-c]{2,3}z", false).unwrap().is_match("abz"));
        assert!(!re("[^a-c]z", false).unwrap().is_match("az"));
        assert!(
            re(r"x\.y", false).unwrap().is_match("x.y")
                && !re(r"x\.y", false).unwrap().is_match("xzy")
        );
        for invalid in ["func(", "a)", "*a", "[abc", r"\p{L}", "a**"] {
            assert!(re(invalid, false).is_none(), "{invalid}");
        }
        // Catastrophic patterns stop at the step budget instead of hanging.
        let slow = re("(a*)*b", false).unwrap();
        assert!(!slow.is_match(&"a".repeat(200)));
        assert!(glob_match("*.py", "pkg/sub/mod.py"));
        assert!(glob_match("tests/*", "tests/unit/test_a.py"));
        assert!(glob_match("tests", "tests/test_a.py"));
        assert!(glob_match("src/**/*.{py,pyi}", "src/a/b.pyi"));
        assert!(glob_match("test_[ab].py", "x/test_b.py"));
        assert!(!glob_match("*.rs", "pkg/mod.py"));
        assert!(!glob_match("tests/*", "src/tests.py"));
    }

    fn inspect_repo() -> Result<tempfile::TempDir> {
        let dir = tempdir()?;
        let root = dir.path();
        fs::create_dir_all(root.join("pkg"))?;
        fs::create_dir_all(root.join("tests"))?;
        fs::create_dir_all(root.join(".git"))?;
        let body: String = (1..=300)
            .map(|i| format!("def func_{i}(value):\n    return value + {i}\n"))
            .collect();
        fs::write(root.join("pkg/mod.py"), body)?;
        fs::write(
            root.join("tests/test_mod.py"),
            "from pkg.mod import func_1\n\ndef test_one():\n    assert func_1(1) == 2\n",
        )?;
        fs::write(root.join(".git/config"), "secret func_1")?;
        fs::write(root.join("README.md"), "Uses FUNC_1 heavily\n")?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.parent().unwrap(), root.join("link"))?;
        Ok(dir)
    }

    #[test]
    fn inspect_reads_searches_and_lists_inside_the_workspace() -> Result<()> {
        use serde_json::json;
        let dir = inspect_repo()?;
        let root = &fs::canonicalize(dir.path())?;
        let run = |args: serde_json::Value| tool_inspect(root, &args, false);

        let (out, ok) = run(json!({"op":"read","path":"pkg/mod.py","start_line":3,"end_line":4}));
        assert!(ok);
        assert_eq!(
            out,
            "FILE pkg/mod.py (lines 3-4 of 600)\n3| def func_2(value):\n4|     return value + 2\n[596 more lines; continue with start_line=5]"
        );
        let (out, _) = run(json!({"op":"read","path":"./pkg/mod.py","end_line":"5000"}));
        assert!(
            out.starts_with("FILE pkg/mod.py (lines 1-240 of 600)"),
            "{out}"
        );
        assert!(out.contains("240|     return value + 120") && !out.contains("\n241|"));
        let absolute = format!("{}/pkg/mod.py", root.display());
        let (out, ok) = run(json!({"op":"read","path":absolute,"start_line":599}));
        assert!(ok && out.starts_with("FILE pkg/mod.py (lines 599-600 of 600)"));
        let (out, ok) = run(json!({"op":"read","path":"mod.py"}));
        assert!(
            !ok && out.contains("Closest repository paths:\npkg/mod.py"),
            "{out}"
        );
        let (out, ok) = run(json!({"op":"read","path":"pkg/mod.py","start_line":900}));
        assert!(!ok && out.contains("past the end"));

        let (out, ok) = run(json!({"op":"search","query":r"def func_1\d\(","glob":"*.py"}));
        assert!(ok);
        assert!(out.starts_with("SEARCH regex"), "{out}");
        assert!(
            out.contains("10 match(es) in 1 file(s)\nFILE pkg/mod.py\n")
                && out.contains("\n21: def func_11(value):"),
            "{out}"
        );
        let (out, _) = run(json!({"op":"search","query":"func_1(","path":"tests"}));
        assert!(
            out.contains("literal (invalid regex)") && out.contains("tests/test_mod.py:4:"),
            "{out}"
        );
        // Smart case: lowercase ignores case, any capital is exact.
        let (out, _) = run(json!({"op":"search","query":"func_1\\b","glob":"*.md"}));
        assert!(out.contains("README.md:1:"), "{out}");
        let (out, _) = run(json!({"op":"search","query":"Func_1","glob":"*.md"}));
        assert!(out.contains("no matches"), "{out}");
        let (out, _) = run(json!({"op":"search","query":"return","max_results":3}));
        assert!(out.contains("[showing 3 of 300 matches"), "{out}");
        assert!(!out.contains(".git/") && !out.contains("secret"));

        let (out, ok) = run(json!({"op":"list"}));
        assert!(
            ok && out.starts_with("LIST .: 3 file(s)\nREADME.md\npkg/mod.py\ntests/test_mod.py"),
            "{out}"
        );
        let (out, _) = run(json!({"op":"list","glob":"tests/*"}));
        assert_eq!(out, "LIST .: 1 file(s)\ntests/test_mod.py");
        let (out, _) = run(json!({"op":"list","path":"pkg","max_results":1}));
        assert_eq!(out, "LIST pkg: 1 file(s)\npkg/mod.py");

        for path in [
            "../outside",
            ".git/config",
            "link/x",
            "pkg/../../x",
            ".GIT/config",
        ] {
            for op in ["read", "list", "search"] {
                let (out, ok) = run(json!({"op":op,"path":path,"query":"x"}));
                assert!(!ok && out.starts_with("ERROR"), "{op} {path}: {out}");
            }
        }
        let (out, ok) = run(json!({"op":"delete"}));
        assert!(!ok && out.contains("unknown op"));
        Ok(())
    }

    fn has_python() -> bool {
        acp_service::find_executable("python3").is_some()
    }

    #[tokio::test]
    async fn edit_batches_are_atomic_anchored_and_syntax_checked() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let source = "def f():\n    return 0\n\ndef g():\n    return 0\n";
        fs::write(root.join("a.py"), source)?;
        fs::write(root.join("b.txt"), "alpha\nbeta\n")?;
        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        macro_rules! edit {
            ($args:expr) => {
                tool_edit(root, &$args, &mut txn, &mut state, &mut result, None).await
            };
        }

        let (out, ok) = edit!(
            json!({"edits":[{"path":"a.py","search":"    return 0","replace":"    return 1"}]})
        );
        assert!(
            !ok && out.contains("matches 2 locations in a.py (lines 2, 5)"),
            "{out}"
        );
        assert_eq!(fs::read_to_string(root.join("a.py"))?, source);

        let (out, ok) = edit!(
            json!({"edits":[{"path":"a.py","search":"    return 0","replace":"    return 5","start_line":6}]})
        );
        assert!(ok, "{out}");
        assert!(
            out.starts_with("OK: edited 1 file(s): a.py (+1/-1 @ L5)"),
            "{out}"
        );
        assert_eq!(
            fs::read_to_string(root.join("a.py"))?,
            "def f():\n    return 0\n\ndef g():\n    return 5\n"
        );

        // The second edit fails, so the first must not reach the disk.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"b.txt","search":"alpha","replace":"ALPHA"},
            {"path":"a.py","search":"def h():\n    return 9","replace":"x","start_line":4}
        ]}));
        assert!(
            !ok && out.contains("edit 2/2 (a.py) failed") && out.contains("atomic"),
            "{out}"
        );
        assert!(
            out.contains("Current lines on disk: a.py (1-5)\n1| def f():")
                && out.contains("Ambiguous fuzzy match"),
            "{out}"
        );
        assert_eq!(fs::read_to_string(root.join("b.txt"))?, "alpha\nbeta\n");

        // Copied line-number prefixes are stripped when that yields a match.
        let (out, ok) = edit!(
            json!({"edits":[{"path":"a.py","search":"1| def f():\n2|     return 0","replace":"1| def f():\n2|     return 1"}]})
        );
        assert!(
            ok && out.contains("stripped copied line-number prefixes"),
            "{out}"
        );
        let (out, ok) = edit!(
            json!({"edits":[{"path":"a.py","search":"7| missing line\n8| other","replace":"x"}]})
        );
        assert!(
            !ok && out.contains("line-number prefixes like `12| `"),
            "{out}"
        );

        // Whitespace drift falls back to the patch engine.
        let (out, ok) = edit!(
            json!({"edits":[{"path":"b.txt","search":"alpha  \nbeta","replace":"gamma\nbeta"}]})
        );
        assert!(ok && out.contains("tier"), "{out}");

        let (out, ok) = edit!(json!({"edits":[
            {"path":"pkg/new.py","op":"create","content":"VALUE = 1\n"},
            {"path":"b.txt","op":"delete"},
            {"path":"a.py","search":"def g():","replace":"def g(:"}
        ]}));
        assert!(ok, "{out}");
        assert!(
            out.contains("edited 3 file(s)")
                && out.contains("pkg/new.py (+1 new)")
                && out.contains("b.txt (deleted)"),
            "{out}"
        );
        if has_python() {
            assert!(
                out.contains("Syntax: ERROR") && out.contains("a.py:4"),
                "{out}"
            );
            assert!(!root.join("__pycache__").exists() && !root.join("pkg/__pycache__").exists());
            let (out, _) =
                edit!(json!({"edits":[{"path":"a.py","search":"def g(:","replace":"def g():"}]}));
            assert!(out.ends_with("| Syntax: OK"), "{out}");
        }
        assert!(!root.join("b.txt").exists());
        let (out, ok) =
            edit!(json!({"edits":[{"path":"../escape.py","op":"create","content":"x"}]}));
        assert!(!ok && out.starts_with("ERROR: edit 1/1"), "{out}");
        let (_, ok) = edit!(json!({"edits":[]}));
        assert!(!ok);
        assert_eq!(state.edited.len(), 3);
        assert!(result.edit_failures >= 4);

        let ops = txn.combined_operations(root, root);
        assert_eq!(ops.len(), 3, "{ops:?}");
        assert!(ops.iter().any(|op| matches!(op, ChangeOperation::Delete { file_path, expected_content: Some(c) } if file_path == "b.txt" && c == "alpha\nbeta\n")));
        assert!(ops.iter().any(|op| matches!(op, ChangeOperation::Modify { file_path, is_new_file: true, .. } if file_path == "pkg/new.py")));
        txn.finish(root, false).await?;
        assert_eq!(fs::read_to_string(root.join("a.py"))?, source);
        assert_eq!(fs::read_to_string(root.join("b.txt"))?, "alpha\nbeta\n");
        assert!(!root.join("pkg").exists());
        Ok(())
    }

    #[tokio::test]
    async fn verify_reports_compact_pass_fail_and_timeout() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = dir.path();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        let (out, ok) = tool_verify(
            root,
            &json!({"command":"printf '\\033[32mok\\033[0m\\n'; seq 1 40"}),
            1,
            &mut state,
            &mut result,
            &|_| {},
        )
        .await;
        assert!(ok && state.verified);
        assert!(out.starts_with("PASS (exit 0, "), "{out}");
        assert_eq!(out.lines().count(), 42);
        assert!(out.contains("\nok\n1\n") && out.ends_with("\n40") && !out.contains('\u{1b}'));

        let (long_out, ok) = tool_verify(
            root,
            &json!({"command":"printf 'header\\n'; seq 1 80"}),
            1,
            &mut state,
            &mut result,
            &|_| {},
        )
        .await;
        assert!(ok && state.verified);
        assert!(long_out.contains("\nheader\n1\n"));
        assert!(long_out.contains("... [31 lines omitted] ..."));
        assert!(long_out.ends_with("\n80") && long_out.lines().count() == 52);

        let script = "for i in $(seq 1 400); do echo noise $i; done; echo '___ test_add ___'; echo 'E   assert 1 == 2'; echo 'tests/test_a.py:7: AssertionError'; for i in $(seq 1 300); do echo more $i; done; echo 'FAILED tests/test_a.py::test_add'; echo '1 failed in 0.1s'; exit 1";
        let (out, ok) = tool_verify(
            root,
            &json!({"command":script}),
            1,
            &mut state,
            &mut result,
            &|_| {},
        )
        .await;
        assert!(!ok && !state.verified);
        assert!(out.starts_with("FAIL (exit 1, "), "{out}");
        assert!(
            out.contains("E   assert 1 == 2") && out.contains("tests/test_a.py:7: AssertionError")
        );
        assert!(
            out.contains("FAILED tests/test_a.py::test_add") && out.ends_with("1 failed in 0.1s")
        );
        assert!(
            out.lines().count() <= 75 && out.len() <= 6200,
            "{}",
            out.len()
        );
        assert!(!out.contains("noise 200"));
        assert_eq!(result.verify_cmd.as_deref(), Some(script));
        if has_python() {
            fs::write(root.join("m.py"), "X = 1\n")?;
            let (out, ok) = tool_verify(
                root,
                &json!({"command":"python3 -c 'import m'"}),
                1,
                &mut state,
                &mut result,
                &|_| {},
            )
            .await;
            assert!(ok, "{out}");
            assert!(!root.join("__pycache__").exists());
        }

        let (out, ok) = tool_verify(
            root,
            &json!({"command":""}),
            1,
            &mut state,
            &mut result,
            &|_| {},
        )
        .await;
        assert!(!ok && out.contains("non-empty"));
        let started = Instant::now();
        let (out, ok) = tool_verify(
            root,
            &json!({"command":"sleep 30","timeout_secs":1}),
            1,
            &mut state,
            &mut result,
            &|_| {},
        )
        .await;
        assert!(
            !ok && out.starts_with("FAIL (timeout,") && out.contains("timed out after 5s"),
            "{out}"
        );
        assert!(started.elapsed() < Duration::from_secs(20));
        Ok(())
    }

    #[test]
    fn compaction_stubs_only_old_large_outputs() {
        use serde_json::json;
        let big = "first line\n".to_owned() + &"x".repeat(200_000);
        let mut input = vec![
            json!({"role":"user","content":[{"type":"input_text","text":"task"}]}),
            json!({"type":"function_call","call_id":"c1","name":"inspect","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"c1","output":big}),
            json!({"type":"function_call","call_id":"c2","name":"verify","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"c2","output":"short"}),
            json!({"type":"function_call","call_id":"c3","name":"inspect","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"c3","output":big}),
        ];
        let turns = [0, 1, 1, 1, 1, 2, 2];
        let original = input.clone();
        // Below the watermark, or nothing old enough: unchanged.
        assert!(compact_input(&mut input[..3], &turns[..3], 3).is_none());
        assert!(compact_input(&mut input, &turns, 2).is_none());
        assert_eq!(input, original);
        let event = compact_input(&mut input, &turns, 3).unwrap();
        assert_eq!((event.turn, event.compacted_items), (3, 1));
        assert!(event.before_chars > 360_000 && event.after_chars < 220_000);
        assert_eq!(
            input[2]["output"],
            format!(
                "[compacted inspect output: first line ({} chars)]",
                big.len()
            )
        );
        assert_eq!(input[4]["output"], "short");
        assert_eq!(input[6]["output"].as_str().unwrap().len(), big.len());
    }

    fn tool_reply(items: Vec<serde_json::Value>, stream_items: bool) -> Vec<u8> {
        use serde_json::json;
        let mut body = format!(
            "data: {}\n\n",
            json!({"type":"response.created","response":{"id":"resp-x"}})
        );
        if stream_items {
            for item in &items {
                let _ = write!(
                    body,
                    "data: {}\n\n",
                    json!({"type":"response.output_item.done","item":item})
                );
            }
        }
        let output = if stream_items {
            json!([])
        } else {
            json!(items)
        };
        let response = json!({"id":"resp-x","model":"actual","output":output,
            "usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":800},
                "output_tokens":50,"output_tokens_details":{"reasoning_tokens":20},"total_tokens":1050}});
        let _ = write!(
            body,
            "data: {}\n\n",
            json!({"type":"response.completed","response":response})
        );
        let mut reply = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        for part in body.as_bytes().chunks(700) {
            reply.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
            reply.extend_from_slice(part);
            reply.extend_from_slice(b"\r\n");
        }
        reply.extend_from_slice(b"0\r\n\r\n");
        reply
    }

    fn fcall(id: &str, name: &str, args: serde_json::Value) -> serde_json::Value {
        serde_json::json!({"type":"function_call","id":format!("fc_{id}"),"call_id":id,
            "name":name,"arguments":args.to_string(),"status":"completed"})
    }

    fn message(text: &str) -> serde_json::Value {
        serde_json::json!({"type":"message","id":"msg_1","role":"assistant",
            "content":[{"type":"output_text","text":text}]})
    }

    fn hybrid_request(root: &Path, url: &str) -> HarnessRunRequest {
        let mut req = direct_request(root, url);
        req.prompt = "Fix `add` in calc.py so it returns the sum".into();
        req.hybrid = true;
        req.keep_changes = true;
        req
    }

    #[test]
    fn terminal_turn0_is_bounded_and_deterministic_without_git() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path();
        let mut req = hybrid_request(root, "unused");
        req.terminal_mode = true;
        req.prompt = "Fix the widget in driver.custom".into();
        req.token_budget = Some(450);
        let (empty, packed) = build_terminal_turn0_context(root, &req);
        assert!(empty.contains("(empty)") && packed.files.is_empty());
        fs::create_dir_all(root.join("src/lib/d3/d4/d5/d6"))?;
        fs::create_dir(root.join(".venv"))?;
        fs::write(root.join(".venv/ignore.py"), "unwanted")?;
        fs::write(root.join("src/lib/d3/d4/d5/d6/hidden.py"), "unwanted")?;
        fs::write(root.join("src/lib/build.sh"), "#!/bin/sh\nmake\n")?;
        fs::write(root.join("Makefile"), "build:\n\techo ok\n")?;
        fs::write(root.join("driver.custom"), "widget = true\n")?;
        fs::write(root.join("blob.py"), b"unwanted\0binary")?;
        fs::write(root.join("data.py"), "unwanted".repeat(7000))?;
        fs::write(root.join("long.py"), "print('hello')\n".repeat(700))?;
        let start = Instant::now();
        let (text, packed) = build_terminal_turn0_context(root, &req);
        eprintln!("terminal Turn-0 fixture: {:?}", start.elapsed());
        assert_eq!(text, build_terminal_turn0_context(root, &req).0);
        for part in [
            "Environment & Toolchain Brief",
            &root.display().to_string(),
            "OS: ",
            "CPU parallelism: ",
            "Tools on PATH:",
            "Workspace:",
            "src/lib/build.sh (15 B, 2 lines)",
            "widget = true",
            "echo ok",
            "--- lines",
        ] {
            assert!(text.contains(part), "missing {part}: {text}");
        }
        assert!(
            !text.contains("unwanted") && !text.contains(".venv") && !text.contains("hidden.py")
        );
        assert_eq!(packed.files[0].info.path, "driver.custom");
        assert!(packed.packed_tokens <= 450);
        for i in 0..100 {
            fs::write(root.join(format!("entry{i}")), "")?;
        }
        let (listing, packed) = pack_terminal_workspace(root, &req.prompt, 0);
        assert!(
            listing.lines().count() <= 46 && estimate_tokens_smart(&listing) <= 380,
            "lines={}, tokens={}\n{listing}",
            listing.lines().count(),
            estimate_tokens_smart(&listing)
        );
        assert!(listing.ends_with("[listing truncated]\n") && packed.files.is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_absolute_tools_preserve_modes_and_roll_back_batches() -> Result<()> {
        use serde_json::json;
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir()?;
        let parent = dir.path().canonicalize()?;
        let root = &parent.join("work");
        fs::create_dir(root)?;
        let script = parent.join("run.sh");
        fs::write(&script, "#!/bin/sh\necho old\n")?;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o751))?;
        for args in [
            json!({"op":"read","path":script}),
            json!({"op":"search","path":parent,"query":"echo old"}),
            json!({"op":"list","path":parent}),
        ] {
            assert!(!tool_inspect(root, &args, false).1);
            let (out, ok) = tool_inspect(root, &args, true);
            assert!(ok && out.contains("run.sh"), "{out}");
        }
        let bad = parent.join("bad");
        for content in [b"abc\0def".to_vec(), vec![b'x'; 2 * 1024 * 1024 + 1]] {
            fs::write(&bad, content)?;
            assert!(!tool_inspect(root, &json!({"op":"read","path":bad}), true).1);
        }
        for path in ["/missing\0path", "/does-not-exist-rw-test", "../run.sh"] {
            assert!(!tool_inspect(root, &json!({"op":"read","path":path}), true).1);
        }
        fs::write(&bad, format!("{}\n", "界".repeat(500)).repeat(500))?;
        let (text, ok) = tool_inspect(root, &json!({"op":"read","path":bad}), true);
        assert!(ok && text.len() <= 10_000 && !text.contains("241|"));
        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        macro_rules! edit {
            ($args:expr, $restrict:expr) => {
                tool_edit(root, &$args, &mut txn, &mut state, &mut result, $restrict).await
            };
        }
        let created = parent.join("nested/settings.json");
        let args = json!({"edits":[
            {"path":script, "search":"old", "replace":"new"},
            {"path":created, "op":"create", "content":"{}"},
            {"path":"local", "op":"create", "content":"ok"}
        ]});
        assert!(!edit!(args, None).1);
        state.terminal_mode = true;
        assert!(!edit!(args, Some("src")).1);
        let (out, ok) = edit!(args, None);
        assert!(ok, "{out}");
        assert_eq!(fs::metadata(&script)?.permissions().mode() & 0o777, 0o751);
        assert!(fs::read_to_string(&script)?.contains("new"));
        assert!(created.exists() && root.join("local").exists());
        assert!(
            !edit!(
                json!({"edits":[{"path":created,"search":"{}","replace":"{"}]}),
                None
            )
            .1
        );
        assert_eq!(fs::read_to_string(&created)?, "{}");
        if has_python() {
            let (out, ok) = edit!(
                json!({"edits":[
                    {"path":script,"op":"delete"},
                    {"path":"broken.py","op":"create","content":"def f(:\n"}
                ]}),
                None
            );
            assert!(!ok && out.contains("Syntax: ERROR"), "{out}");
            assert!(!root.join("broken.py").exists() && script.exists());
            assert_eq!(result.rollbacks, 1);
        }
        assert!(edit!(json!({"edits":[{"path":script,"op":"delete"}]}), None).1);
        assert!(!script.exists());
        txn.finish(edit_base(root, true, None), false).await?;
        assert_eq!(fs::read_to_string(&script)?, "#!/bin/sh\necho old\n");
        assert_eq!(fs::metadata(&script)?.permissions().mode() & 0o777, 0o751);
        assert!(!created.exists() && !root.join("local").exists());
        Ok(())
    }

    #[tokio::test]
    async fn terminal_verify_permits_git_workflows_only_when_enabled() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        let commit = "git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit --allow-empty -m initial";
        for (terminal, command, expected) in [
            (false, commit, false),
            (true, "git init -q && git status --short", true),
            (true, commit, true),
            (
                true,
                "git status && git log -1 --format=%s | grep initial",
                true,
            ),
        ] {
            state.terminal_mode = terminal;
            let (out, ok) = tool_verify(
                dir.path(),
                &json!({"command":command}),
                1,
                &mut state,
                &mut result,
                &|_| {},
            )
            .await;
            assert_eq!(ok, expected, "{out}");
            if !terminal {
                assert!(out.contains("not allowed"), "{out}");
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn terminal_broker_preserves_reasoning_and_full_parallel_budget() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = dir.path();
        let carrier = json!({"type":"reasoning", "encrypted_content":"opaque", "summary":[{"type":"summary_text","text":"plan"}]});
        let mut item = carrier.clone();
        item["id"] = json!("rs_1");
        item["status"] = json!("completed");
        let mut first = vec![item];
        first.extend((1..=45).map(|i| fcall(&format!("i{i}"), "inspect", json!({"op":"list"}))));
        let (url, server) = broker(vec![
            tool_reply(first, true),
            tool_reply(
                vec![fcall(
                    "edit",
                    "edit",
                    json!({"edits":[{"path":"answer.json","op":"create","content":"42"}]}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "check",
                    "verify",
                    json!({"command":"grep -qx 42 answer.json"}),
                )],
                true,
            ),
            tool_reply(vec![message("Verified answer.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.max_tool_calls = Some(48);
        req.model_id = Some("gpt-6.3-astra".into());
        req.reasoning_effort = Some("medium".into());
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(
            result.success && result.verified && result.apply_ok,
            "{result:?}"
        );
        assert_eq!(result.tool_calls, 47);
        assert_eq!(result.final_markdown, "Verified answer.");
        assert_eq!(fs::read_to_string(root.join("answer.json"))?, "42");
        let requests = server.await??;
        assert_eq!(
            requests[0]["input"][0],
            json!({"role":"developer","content":[{"type":"input_text","text":TERMINAL_SYSTEM_PROMPT}]})
        );
        assert!(requests[0]["input"][1]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Environment & Toolchain Brief"));
        assert_eq!(requests[1]["input"][2], carrier);
        for (idx, request) in requests.iter().enumerate() {
            assert_eq!(request["model"], "gpt-6.3-astra");
            assert_eq!(request["instructions"], "");
            assert_eq!(request["tools"], hybrid_tool_schemas());
            assert_eq!(request["reasoning"], json!({"effort":"medium"}));
            assert_eq!(request["include"], json!(["reasoning.encrypted_content"]));
            assert_eq!(request["parallel_tool_calls"], idx < 2);
        }
        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "check",
                    "verify",
                    json!({"command":"test -f answer.json"}),
                )],
                true,
            ),
            tool_reply(vec![message("Already present.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.reasoning_effort = None;
        req.model_id = Some("gemini-4-neon-high".into());
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(
            result.success && result.verified && result.turns == 2,
            "{result:?}"
        );
        for request in server.await?? {
            assert!(request.get("reasoning").is_none());
            assert!(request.get("include").is_none());
            assert_eq!(request["model"], "gemini-4-neon-high");
            assert_eq!(request["instructions"], TERMINAL_SYSTEM_PROMPT);
            assert_eq!(request["input"][0]["role"], "user");
        }
        Ok(())
    }

    fn calc_repo() -> Result<tempfile::TempDir> {
        let dir = tempdir()?;
        let root = dir.path();
        fs::create_dir_all(root.join("tests"))?;
        fs::write(root.join("calc.py"), "def add(a, b):\n    return a - b\n")?;
        fs::write(
            root.join("tests/test_calc.py"),
            "from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n",
        )?;
        let wide: String = (1..=300)
            .map(|i| format!("ROW_{i:03} = '{}'\n", "w".repeat(380)))
            .collect();
        fs::write(root.join("big_table.py"), wide)?;
        Ok(dir)
    }

    #[tokio::test]
    async fn hybrid_loop_inspects_edits_verifies_and_preserves_prefix() -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = dir.path();
        let (url, server) = broker(vec![
            tool_reply(
                vec![
                    json!({"type":"reasoning","id":"rs_1","summary":[]}),
                    message("Inspecting."),
                    fcall("c1", "inspect", json!({"op":"read","path":"big_table.py"})),
                    fcall("c2", "inspect", json!({"op":"read","path":"big_table.py","start_line":81})),
                    fcall("c3", "inspect", json!({"op":"search","query":"def add"})),
                ],
                true,
            ),
            tool_reply(
                vec![fcall("c4", "edit", json!({"edits":[{"path":"calc.py","search":"return a - b","replace":"return a + b","start_line":2}]}))],
                false,
            ),
            tool_reply(
                vec![fcall("c5", "verify", json!({"command":"grep -q 'a + b' calc.py && echo ok"}))],
                true,
            ),
            tool_reply(vec![message("Fixed add.")], true),
        ])
        .await?;
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let result = run_harness_loop(hybrid_request(root, &url), move |e| {
            sink.lock().unwrap().push(e)
        })
        .await?;
        let requests = server.await??;
        assert!(
            result.success && result.verified && result.apply_ok,
            "{result:?}"
        );
        assert!(result.first_try_apply_ok);
        assert_eq!(result.turns, 4);
        assert_eq!(result.llm_calls.len(), 4);
        assert_eq!(result.tool_calls, 5);
        assert_eq!(result.tool_events.len(), 5);
        assert!(result.tool_events.iter().all(|e| e.ok && e.executed));
        assert_eq!(
            result
                .tool_events
                .iter()
                .map(|e| e.turn)
                .collect::<Vec<_>>(),
            [1, 1, 1, 2, 3]
        );
        assert_eq!(result.edit_failures, 0);
        assert_eq!(result.rollbacks, 0);
        assert_eq!(result.final_markdown, "Fixed add.");
        assert_eq!(
            result.tool_schema_sha256.as_deref(),
            Some(hybrid_tool_schema_sha256().as_str())
        );
        let usage = result.usage.clone().unwrap();
        assert_eq!(
            [
                usage.input_tokens,
                usage.cached_input_tokens,
                usage.output_tokens,
                usage.reasoning_output_tokens,
                usage.total_tokens
            ],
            [4000, 3200, 200, 80, 4200]
        );
        assert_eq!(
            fs::read_to_string(root.join("calc.py"))?,
            "def add(a, b):\n    return a + b\n"
        );
        assert!(
            matches!(&result.operations[..], [ChangeOperation::Modify { file_path, .. }] if file_path == "calc.py")
        );

        // Below the 360k safety watermark, keep the prefix strictly append-only so KV caches stay hot.
        assert!(
            result.compaction_events.is_empty(),
            "{:?}",
            result.compaction_events
        );

        assert_eq!(requests.len(), 4);
        for (k, body) in requests.iter().enumerate() {
            assert_eq!(body["instructions"], HYBRID_SYSTEM_PROMPT);
            assert_eq!(body["tools"], hybrid_tool_schemas());
            assert_eq!(body["tool_choice"], "auto");
            assert_eq!(body["parallel_tool_calls"], true);
            assert_eq!(body["store"], false);
            assert_eq!(body["reasoning"]["effort"], "high");
            let input = body["input"].as_array().unwrap();
            for item in input {
                assert!(item.get("id").is_none(), "provider ids leak: {item}");
                assert_ne!(item["type"], "reasoning");
            }
            // Append-only: each request extends the previous one verbatim
            // until the single compaction pass at the end of turn 3.
            if (1..3).contains(&k) {
                let previous = requests[k - 1]["input"].as_array().unwrap();
                assert_eq!(&input[..previous.len()], &previous[..]);
            }
        }
        let first = requests[0]["input"][0]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert!(first.starts_with("Task: Fix `add` in calc.py"));
        assert!(first.contains("<file path=\"calc.py\" mode=\"full\" total_lines=\"2\">"));
        assert!(
            first.contains("Likely unit tests:\n- tests/test_calc.py"),
            "{first}"
        );
        assert!(first.contains("Test runner: pytest"));
        let second = requests[1]["input"].as_array().unwrap();
        assert_eq!(second.len(), 8);
        assert_eq!(
            second[1],
            json!({"role":"assistant","content":[{"type":"output_text","text":"Inspecting."}]})
        );
        assert_eq!(second[2]["type"], "function_call");
        assert_eq!(second[2]["call_id"], "c1");
        assert_eq!(second[5]["type"], "function_call_output");
        assert!(second[5]["output"]
            .as_str()
            .unwrap()
            .starts_with("FILE big_table.py (lines 1-120 of 300)"));
        let last_output = second[7]["output"].as_str().unwrap();
        assert!(last_output.contains("calc.py:1: def add(a, b):"));
        assert!(
            last_output.ends_with("[budget: turn 1/12 · tools 3/24 · edited 0 file(s)]"),
            "{last_output}"
        );
        let fourth = requests[3]["input"].as_array().unwrap();
        assert!(fourth[5]["output"]
            .as_str()
            .unwrap()
            .starts_with("FILE big_table.py (lines 1-120 of 300)"));
        let edit_output = fourth[9]["output"].as_str().unwrap();
        assert!(
            edit_output.starts_with("OK: edited 1 file(s): calc.py (+1/-1 @ L2)"),
            "{edit_output}"
        );
        let verify_output = fourth[11]["output"].as_str().unwrap();
        assert!(
            verify_output.starts_with("PASS (exit 0") && verify_output.contains("edited 1 file(s)")
        );
        let events = events.lock().unwrap();
        assert!(events
            .iter()
            .any(|e| matches!(e, HarnessStreamEvent::Verifying { turn: 3, .. })));
        assert!(matches!(
            events.last(),
            Some(HarnessStreamEvent::Done {
                verified: true,
                turns: 4
            })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn hybrid_enforces_tool_budget_and_counts_rejected_calls() -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = dir.path();
        let list = |id: &str| fcall(id, "inspect", json!({"op":"list"}));
        let (url, server) = broker(vec![
            tool_reply(vec![list("a"), list("b")], true),
            tool_reply(
                vec![list("c"), fcall("d", "bogus", json!({})), list("e")],
                true,
            ),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.max_tool_calls = Some(3);
        let result = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 2, "no generation after the budget is spent");
        assert_eq!(result.tool_calls, 5);
        assert_eq!(result.llm_calls.len(), 2);
        let executed: Vec<_> = result.tool_events.iter().map(|e| e.executed).collect();
        assert_eq!(executed, [true, true, true, false, false]);
        assert!(result.tool_events[3]
            .output
            .contains("tool budget exhausted (3/3"));
        let footer = requests[1]["input"].as_array().unwrap().last().unwrap()["output"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(footer.contains("[budget: turn 1/12 · tools 2/3 · edited 0 file(s)]"));
        assert!(footer.contains("WARNING: only 1 tool call(s) left"));
        assert!(result.success && !result.apply_ok && !result.verified);
        Ok(())
    }

    #[tokio::test]
    async fn hybrid_nudges_once_and_dry_run_stages_operations() -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = dir.path();
        let (url, server) = broker(vec![
            tool_reply(vec![message("The code looks fine.")], true),
            tool_reply(
                vec![
                    fcall("e1", "edit", json!({"edits":[{"path":"calc.py","search":"return a - b","replace":"return a + b"}]})),
                    fcall("e2", "edit", json!({"edits":[{"path":"calc.py","search":"missing","replace":"x"}]})),
                ],
                true,
            ),
            tool_reply(vec![message("Done.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.keep_changes = false;
        req.max_turns = Some(3);
        let result = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 3);
        let nudge = requests[1]["input"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .clone();
        assert_eq!(
            nudge,
            json!({"role":"user","content":[{"type":"input_text","text":NUDGE}]})
        );
        assert!(
            result.success && result.apply_ok && !result.verified,
            "{result:?}"
        );
        assert_eq!((result.edit_failures, result.rollbacks), (1, 1));
        assert_eq!(result.tool_calls, 2);
        assert_eq!(
            fs::read_to_string(root.join("calc.py"))?,
            "def add(a, b):\n    return a - b\n"
        );
        assert!(
            matches!(&result.operations[..], [ChangeOperation::Modify { file_path, content, is_new_file: false, .. }]
            if file_path == "calc.py" && content.contains("a + b"))
        );

        // A second text-only answer ends the run without another nudge.
        let (url, server) = broker(vec![
            tool_reply(vec![message("No change needed.")], true),
            tool_reply(vec![message("Still no change.")], true),
        ])
        .await?;
        let result = run_harness_loop(hybrid_request(root, &url), |_| {}).await?;
        assert_eq!(server.await??.len(), 2);
        assert!(result.success && !result.apply_ok && result.tool_calls == 0);
        Ok(())
    }

    #[tokio::test]
    async fn oneshot_disables_tools_and_shares_turn0_context() -> Result<()> {
        let dir = calc_repo()?;
        let root = &fs::canonicalize(dir.path())?;
        let patch = "MODIFY calc.py\n```\n<<<<<<< SEARCH\n    return a - b\n=======\n    return a + b\n>>>>>>> REPLACE\n```";
        let (url, server) = broker(vec![completion(patch, false)]).await?;
        let mut req = hybrid_request(root, &url);
        req.hybrid = false;
        req.max_turns = Some(1);
        req.verify_cmd = None;
        req.auto_verify = false;
        let packed = pack_with_limits(
            root,
            &req.prompt,
            IgnoreSettings::default(),
            DEFAULT_TOKEN_BUDGET,
            HarnessPackMode::AutoCast,
            None,
            None,
            None,
        )?;
        let hybrid_text = build_hybrid_prompt(root, &req.prompt, &packed);
        let result = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert!(result.success && result.apply_ok, "{result:?}");
        assert_eq!(result.tool_calls, 0);
        assert!(result.tool_schema_sha256.is_none());
        let body = &requests[0];
        assert_eq!(body["tools"], serde_json::json!([]));
        assert_eq!(body["tool_choice"], "none");
        assert!(body.get("instructions").is_none());
        let text = body["input"][0]["content"][0]["text"].as_str().unwrap();
        assert_eq!(text, format!("{hybrid_text}{EDIT_RULES}"));
        assert_eq!(
            build_oneshot_prompt(root, "t", &packed, Some("make check")),
            format!(
                "{}Will verify with: make check\n{EDIT_RULES}",
                build_hybrid_prompt(root, "t", &packed)
            )
        );
        assert_eq!(
            fs::read_to_string(root.join("calc.py"))?,
            "def add(a, b):\n    return a + b\n"
        );
        Ok(())
    }

    #[test]
    fn hybrid_rejects_missing_broker_before_any_edit() -> Result<()> {
        let dir = calc_repo()?;
        let mut req = hybrid_request(dir.path(), "http://127.0.0.1:9/v1/responses");
        req.responses_url = None;
        let result = tokio::runtime::Runtime::new()?.block_on(run_harness_loop(req, |_| {}))?;
        assert!(!result.success);
        assert!(result
            .error
            .unwrap()
            .contains("requires a Responses broker"));
        Ok(())
    }

    #[tokio::test]
    async fn hybrid_echoes_encrypted_reasoning_carrier_without_leaking_it() -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = dir.path();
        let carrier1 = "cpa-gemini-responses-carrier-v1:next:function:sig-turn-1";
        let carrier2 = "cpa-gemini-responses-carrier-v1:next:text:sig-turn-2";
        let (url, server) = broker(vec![
            tool_reply(
                vec![
                    json!({
                        "id": "rs_turn_1",
                        "type": "reasoning",
                        "encrypted_content": carrier1,
                        "summary": []
                    }),
                    fcall(
                        "c1",
                        "edit",
                        json!({"edits":[{"path":"calc.py","search":"return a - b","replace":"return a + b"}]}),
                    ),
                ],
                true,
            ),
            tool_reply(
                vec![
                    json!({
                        "id": "rs_turn_2",
                        "type": "reasoning",
                        "encrypted_content": carrier2,
                        "summary": [{"type": "summary_text", "text": "verified"}]
                    }),
                    message("Fixed add in calc.py."),
                ],
                false,
            ),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.max_turns = Some(2);
        let result = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert!(result.success && result.apply_ok, "{result:?}");
        assert_eq!(result.turns, 2);
        assert_eq!(result.final_markdown, "Fixed add in calc.py.");
        let serialized = serde_json::to_string(&result)?;
        assert!(!serialized.contains(carrier1));
        assert!(!serialized.contains(carrier2));
        assert!(!result.final_markdown.contains(carrier1));
        assert!(!result.final_markdown.contains(carrier2));

        let turn2_input = requests[1]["input"].as_array().unwrap();
        assert_eq!(
            turn2_input[1],
            json!({
                "type": "reasoning",
                "encrypted_content": carrier1,
                "summary": []
            })
        );
        assert!(turn2_input[1].get("id").is_none());
        assert_eq!(turn2_input[2]["type"], "function_call");
        assert_eq!(turn2_input[2]["call_id"], "c1");
        assert!(requests[0]["instructions"]
            .as_str()
            .unwrap()
            .contains("After targeted `-k` checks pass"));

        // A reasoning-only completion with no text and no tool calls must still error.
        let (url, server) = broker(vec![tool_reply(
            vec![json!({
                "id": "rs_only",
                "type": "reasoning",
                "encrypted_content": carrier1,
                "summary": []
            })],
            true,
        )])
        .await?;
        let mut call = HarnessLlmCall::default();
        let err = responses::run_body(
            &direct_request(root, &url),
            &json!({"model": "gemini-4-neon-high", "stream": true, "input": []}),
            &mut call,
            &|_| {},
            Duration::ZERO,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("no text"), "{err}");
        server.await??;
        Ok(())
    }

    #[tokio::test]
    async fn optional_reasoning_effort_omits_reasoning_key_when_none() -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = dir.path();
        let (url, server) = broker(vec![
            completion("ok", false),
            completion("ok", false),
            completion("ok", false),
        ])
        .await?;
        for effort in [None, Some("none".to_owned()), Some("medium".to_owned())] {
            let mut req = direct_request(root, &url);
            req.model_id = Some(
                if effort.is_none() {
                    "gemini-4-neon-high"
                } else {
                    "gpt-6.2-sol"
                }
                .into(),
            );
            req.reasoning_effort = effort;
            let mut call = HarnessLlmCall::default();
            responses::run(&req, "ping", &mut call, &|_| {}, Duration::ZERO).await?;
        }
        let requests = server.await??;
        assert!(requests[0].get("reasoning").is_none(), "{}", requests[0]);
        assert!(requests[1].get("reasoning").is_none(), "{}", requests[1]);
        assert_eq!(requests[2]["reasoning"], json!({"effort": "medium"}));
        assert_eq!(requests[0]["model"], "gemini-4-neon-high");
        assert_eq!(requests[2]["model"], "gpt-6.2-sol");

        let (url, server) = broker(vec![
            tool_reply(vec![message("done")], true),
            tool_reply(vec![message("done")], true),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.reasoning_effort = None;
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(result.success, "{result:?}");
        let requests = server.await??;
        assert!(requests[0].get("reasoning").is_none(), "{}", requests[0]);
        assert!(requests[1].get("reasoning").is_none(), "{}", requests[1]);
        Ok(())
    }

    #[tokio::test]
    async fn sse_429_retries_only_before_generation_up_to_two_times() -> Result<()> {
        let root = tempdir()?;
        let sse_rate_limit = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: error\ndata: {\"type\":\"error\",\"error\":{\"code\":429,\"status\":\"RESOURCE_EXHAUSTED\",\"message\":\"quota exceeded\"}}\n\n".to_vec();
        let sse_failed_429 = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":429,\"message\":\"rate limited\"}}}\n\n".to_vec();
        let (url, server) = broker(vec![
            sse_rate_limit.clone(),
            sse_failed_429,
            completion("recovered", false),
        ])
        .await?;
        let req = direct_request(root.path(), &url);
        let mut call = HarnessLlmCall {
            turn: 1,
            ..Default::default()
        };
        let text =
            responses::run(&req, "prompt", &mut call, &|_| {}, Duration::from_millis(5)).await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 3);
        assert_eq!(text, "recovered");
        assert_eq!(call.transport_retries, 2);
        assert!(
            call.retry_wait_ms >= 10,
            "retry_wait_ms={}",
            call.retry_wait_ms
        );

        // Post-response.created error must NEVER retry, even when code is 429 / RESOURCE_EXHAUSTED.
        let post_created_error = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp-live\"}}\n\nevent: error\ndata: {\"type\":\"error\",\"error\":{\"code\":429,\"status\":\"RESOURCE_EXHAUSTED\",\"message\":\"mid-stream quota\"}}\n\n".to_vec();
        let (url, server) = broker(vec![post_created_error]).await?;
        let req = direct_request(root.path(), &url);
        let mut call = HarnessLlmCall {
            turn: 1,
            ..Default::default()
        };
        let err = responses::run(&req, "prompt", &mut call, &|_| {}, Duration::from_millis(5))
            .await
            .unwrap_err();
        let requests = server.await??;
        assert_eq!(requests.len(), 1);
        assert_eq!(call.transport_retries, 0);
        assert!(err.to_string().contains("mid-stream quota"), "{err}");
        Ok(())
    }

    #[tokio::test]
    async fn editable_root_blocks_outside_edits_in_hybrid_and_oneshot() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        fs::create_dir_all(root.join("source"))?;
        fs::write(
            root.join("source/mod.py"),
            "def solve(x):\n    return x - 1\n",
        )?;
        fs::write(
            root.join("reproduce.py"),
            "from source.mod import solve\nprint(solve(2))\n",
        )?;
        fs::write(root.join("outside.py"), "VALUE = 1\n")?;
        fs::write(root.join("paper.md"), "# Method\nEquation 1\nEquation 2\n")?;
        fs::write(root.join("reproduction.md"), "Run python3 reproduce.py\n")?;
        fs::write(root.join("MATERIALS.json"), "{\"id\": 1}\n")?;

        // Hybrid `tool_edit` enforces editable_root atomically.
        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[{"path":"reproduce.py","search":"solve(2)","replace":"solve(3)"}]}),
            &mut txn,
            &mut state,
            &mut result,
            Some("source"),
        )
        .await;
        assert!(!ok, "{out}");
        assert_eq!(
            out,
            "ERROR: edits are restricted to `source/`; do not modify `reproduce.py`."
        );
        assert_eq!(
            fs::read_to_string(root.join("reproduce.py"))?,
            "from source.mod import solve\nprint(solve(2))\n"
        );

        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[
                {"path":"source/mod.py","search":"return x - 1","replace":"return x + 1"},
                {"path":"outside.py","search":"VALUE = 1","replace":"VALUE = 2"}
            ]}),
            &mut txn,
            &mut state,
            &mut result,
            Some("./source/"),
        )
        .await;
        assert!(!ok, "{out}");
        assert!(
            out.starts_with(
                "ERROR: edits are restricted to `source/`; do not modify `outside.py`."
            ),
            "{out}"
        );
        assert_eq!(
            fs::read_to_string(root.join("source/mod.py"))?,
            "def solve(x):\n    return x - 1\n"
        );

        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[{"path":"source/mod.py","search":"return x - 1","replace":"return x + 1"}]}),
            &mut txn,
            &mut state,
            &mut result,
            Some("source"),
        )
        .await;
        assert!(ok, "{out}");
        assert_eq!(
            fs::read_to_string(root.join("source/mod.py"))?,
            "def solve(x):\n    return x + 1\n"
        );

        // One-shot `Checkpoint::prepare` blocks Modify/Rewrite/Create/Delete/Move outside editable_root.
        for (proposal, bad_path) in [
            (
                "MODIFY reproduce.py\n```\n<<<<<<< SEARCH\nprint(solve(2))\n=======\nprint(solve(9))\n>>>>>>> REPLACE\n```",
                "reproduce.py",
            ),
            ("REWRITE outside.py\n```\nVALUE = 2\n```", "outside.py"),
            ("CREATE stray.py\n```\nx = 1\n```", "stray.py"),
            ("DELETE outside.py", "outside.py"),
            ("MOVE source/mod.py TO outside_moved.py", "outside_moved.py"),
        ] {
            let err = Checkpoint::prepare(root, proposal, &mut BTreeSet::new(), Some("source"))
                .await
                .err()
                .expect("expected editable_root rejection");
            assert!(
                err.to_string().contains(&format!(
                    "ERROR: edits are restricted to `source/`; do not modify `{bad_path}`."
                )),
                "unexpected error for {bad_path}: {err:#}"
            );
        }

        let valid_oneshot = "MODIFY source/mod.py\n```\n<<<<<<< SEARCH\n    return x + 1\n=======\n    return x + 2\n>>>>>>> REPLACE\n```";
        let (mut cp, _) =
            Checkpoint::prepare(root, valid_oneshot, &mut BTreeSet::new(), Some("source")).await?;
        cp.apply(root).await?;
        cp.finish(root, false).await?;
        assert_eq!(
            fs::read_to_string(root.join("source/mod.py"))?,
            "def solve(x):\n    return x + 2\n"
        );

        // Turn-0 header parity between rw-loop and rw-oneshot, including editable_root & root refs.
        let packed = pack_with_limits(
            root,
            "Fix solve",
            IgnoreSettings::default(),
            DEFAULT_TOKEN_BUDGET,
            HarnessPackMode::AutoCast,
            None,
            None,
            Some("source"),
        )?;
        let hybrid = build_hybrid_prompt_with_root(root, "Fix solve", &packed, Some("source"));
        let oneshot =
            build_oneshot_prompt_with_root(root, "Fix solve", &packed, None, Some("source"));
        assert!(
            hybrid.contains("Editable root: source/ (edit files ONLY under source/; do not modify fixtures, reproduction scripts, or reports outside source/)"),
            "{hybrid}"
        );
        assert!(hybrid.contains("Root reference files:\n"), "{hybrid}");
        for expected in [
            "- reproduce.py (2 lines)",
            "- reproduction.md (1 lines)",
            "- paper.md (3 lines)",
            "- MATERIALS.json (1 lines)",
        ] {
            assert!(
                hybrid.contains(expected),
                "missing {expected} in:\n{hybrid}"
            );
        }
        assert_eq!(oneshot, format!("{hybrid}{EDIT_RULES}"));
        Ok(())
    }

    #[tokio::test]
    async fn parallel_verify_batch_runs_concurrently_preserves_order_and_budget() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = dir.path();
        let (url, server) = broker(vec![tool_reply(
            vec![
                fcall(
                    "v1",
                    "verify",
                    json!({"command": "sleep 0.35 && echo first"}),
                ),
                fcall(
                    "v2",
                    "verify",
                    json!({"command": "sleep 0.35 && echo second"}),
                ),
                fcall("v3", "verify", json!({"command": "echo over_budget"})),
            ],
            true,
        )])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.max_tool_calls = Some(2);
        let verifying = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&verifying);
        let started = Instant::now();
        let result = run_harness_loop(req, move |event| {
            if let HarnessStreamEvent::Verifying { command, .. } = event {
                sink.lock().unwrap().push(command);
            }
        })
        .await?;
        let elapsed = started.elapsed();
        let requests = server.await??;
        assert_eq!(requests.len(), 1);
        assert!(result.success && result.verified, "{result:?}");
        assert!(
            elapsed < Duration::from_millis(650),
            "expected two 0.35s verify commands to run concurrently (<650ms), took {elapsed:?}"
        );
        assert!(
            result.verify_ms < 650,
            "expected batch wall verify_ms < 650, got {}",
            result.verify_ms
        );
        assert_eq!(result.tool_calls, 3);
        let call_ids: Vec<_> = result
            .tool_events
            .iter()
            .map(|e| e.call_id.as_str())
            .collect();
        assert_eq!(call_ids, ["v1", "v2", "v3"]);
        let executed: Vec<_> = result.tool_events.iter().map(|e| e.executed).collect();
        assert_eq!(executed, [true, true, false]);
        assert!(result.tool_events[0].ok && result.tool_events[0].output.contains("first"));
        assert!(result.tool_events[1].ok && result.tool_events[1].output.contains("second"));
        assert!(
            !result.tool_events[2].ok
                && result.tool_events[2]
                    .output
                    .contains("tool budget exhausted (2/2")
        );
        assert_eq!(
            result.verify_cmd.as_deref(),
            Some("sleep 0.35 && echo second")
        );
        assert!(result
            .verify_output
            .as_deref()
            .is_some_and(|o| o.contains("second")));
        assert_eq!(
            *verifying.lock().unwrap(),
            vec![
                "sleep 0.35 && echo first".to_owned(),
                "sleep 0.35 && echo second".to_owned()
            ]
        );

        // If any call in a parallel verify batch fails, state.verified must be false even when the last call passes.
        let (url, server) = broker(vec![
            tool_reply(
                vec![
                    fcall("f1", "verify", json!({"command": "echo fail && exit 1"})),
                    fcall("f2", "verify", json!({"command": "echo pass"})),
                ],
                true,
            ),
            tool_reply(vec![message("Done.")], false),
            tool_reply(vec![message("Still failing.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        let result = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 3);
        assert!(result.success && !result.verified, "{result:?}");
        assert_eq!(result.verify_cmd.as_deref(), Some("echo pass"));
        let turn2_input = requests[1]["input"].as_array().unwrap();
        let outputs: Vec<_> = turn2_input
            .iter()
            .filter(|item| item["type"] == "function_call_output")
            .map(|item| item["call_id"].as_str().unwrap())
            .collect();
        assert_eq!(outputs, ["f1", "f2"]);
        Ok(())
    }

    #[tokio::test]
    async fn edit_line_range_replace_handles_lf_crlf_delete_and_oob() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        fs::write(root.join("lf.txt"), "one\ntwo\nthree\nfour\n")?;
        fs::write(root.join("no_nl.txt"), "alpha\nbeta\ngamma")?;
        fs::write(root.join("crlf.txt"), "a\r\nb\r\nc\r\n")?;
        fs::write(root.join("empty.txt"), "")?;

        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        macro_rules! edit {
            ($args:expr) => {
                tool_edit(root, &$args, &mut txn, &mut state, &mut result, None).await
            };
        }

        // LF replace with empty search + trailing newline preserved.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"lf.txt","start_line":2,"end_line":3,"search":"","replace":"TWO\nTHREE_A\nTHREE_B"}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(
            fs::read_to_string(root.join("lf.txt"))?,
            "one\nTWO\nTHREE_A\nTHREE_B\nfour\n"
        );

        // Empty replace deletes lines cleanly.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"lf.txt","start_line":3,"end_line":4,"replace":""}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(fs::read_to_string(root.join("lf.txt"))?, "one\nTWO\nfour\n");

        // CRLF line endings preserved even when replacement uses LF.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"crlf.txt","start_line":2,"end_line":2,"replace":"B1\nB2"}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(
            fs::read_to_string(root.join("crlf.txt"))?,
            "a\r\nB1\r\nB2\r\nc\r\n"
        );

        // No trailing newline preserved on replacement and on deleting last line.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"no_nl.txt","start_line":2,"end_line":3,"replace":"BETA\nGAMMA\n"}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(
            fs::read_to_string(root.join("no_nl.txt"))?,
            "alpha\nBETA\nGAMMA"
        );
        let (out, ok) = edit!(json!({"edits":[
            {"path":"no_nl.txt","start_line":3,"end_line":3,"replace":""}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(fs::read_to_string(root.join("no_nl.txt"))?, "alpha\nBETA");

        // Out-of-bounds batch is atomically rejected without touching other files.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"lf.txt","start_line":1,"end_line":1,"replace":"MODIFIED"},
            {"path":"crlf.txt","start_line":2,"end_line":99,"replace":"bad"}
        ]}));
        assert!(
            !ok && out.contains("out of bounds") && out.contains("atomic"),
            "{out}"
        );
        assert_eq!(fs::read_to_string(root.join("lf.txt"))?, "one\nTWO\nfour\n");

        // Empty file rejected with clear op=create guidance.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"empty.txt","start_line":1,"end_line":1,"replace":"x"}
        ]}));
        assert!(!ok && out.contains("op=create"), "{out}");

        // Non-empty search alongside start_line/end_line stays backward compatible.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"lf.txt","search":"TWO","replace":"2","start_line":2,"end_line":2}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(fs::read_to_string(root.join("lf.txt"))?, "one\n2\nfour\n");
        Ok(())
    }

    #[tokio::test]
    async fn edit_multi_line_range_same_file_applies_descending_and_rejects_overlap() -> Result<()>
    {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let original = "L1\nL2\nL3\nL4\nL5\nL6\n";
        fs::write(root.join("multi.txt"), original)?;

        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        macro_rules! edit {
            ($args:expr) => {
                tool_edit(root, &$args, &mut txn, &mut state, &mut result, None).await
            };
        }

        // Ascending input order: first edit expands 1 line into 3 lines, second edit deletes L4,
        // third edit replaces L6 — descending application prevents any line-shift corruption.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"multi.txt","start_line":1,"end_line":1,"replace":"A1\nA2\nA3"},
            {"path":"multi.txt","start_line":4,"end_line":4,"replace":""},
            {"path":"multi.txt","start_line":6,"end_line":6,"replace":"END"}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(
            fs::read_to_string(root.join("multi.txt"))?,
            "A1\nA2\nA3\nL2\nL3\nL5\nEND\n"
        );

        let before_reject = fs::read_to_string(root.join("multi.txt"))?;
        // Overlapping inclusive ranges (2..=4 and 4..=5) are rejected atomically.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"multi.txt","start_line":2,"end_line":4,"replace":"x"},
            {"path":"multi.txt","start_line":4,"end_line":5,"replace":"y"}
        ]}));
        assert!(
            !ok && out.contains("overlapping") && out.contains("atomic"),
            "{out}"
        );
        assert_eq!(fs::read_to_string(root.join("multi.txt"))?, before_reject);

        // Mixing line-range replace with create/delete on the same file is rejected atomically.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"multi.txt","start_line":1,"end_line":1,"replace":"X"},
            {"path":"multi.txt","op":"delete"}
        ]}));
        assert!(
            !ok && out.contains("cannot mix") && out.contains("atomic"),
            "{out}"
        );
        assert_eq!(fs::read_to_string(root.join("multi.txt"))?, before_reject);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_create_shebang_sets_executable_bit_only_for_new_files() -> Result<()> {
        use serde_json::json;
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let existing = root.join("existing.sh");
        fs::write(&existing, "#!/bin/sh\necho old\n")?;
        fs::set_permissions(&existing, fs::Permissions::from_mode(0o644))?;

        let mut txn = Transaction::default();
        let mut state = HybridState {
            terminal_mode: true,
            ..Default::default()
        };
        let mut result = HarnessRunResult::default();
        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[
                {"path":"run.sh","op":"create","content":"#!/usr/bin/env bash\necho ok\n"},
                {"path":"plain.txt","op":"create","content":"not a script\n"},
                {"path":"existing.sh","op":"create","content":"#!/bin/sh\necho new\n"}
            ]}),
            &mut txn,
            &mut state,
            &mut result,
            None,
        )
        .await;
        assert!(ok, "{out}");
        assert_eq!(
            fs::metadata(root.join("run.sh"))?.permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(root.join("plain.txt"))?.permissions().mode() & 0o111,
            0
        );
        assert_eq!(fs::metadata(&existing)?.permissions().mode() & 0o777, 0o644);
        Ok(())
    }

    #[tokio::test]
    async fn terminal_verify_preserves_over_100_middle_lines_without_clipping() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = dir.path();
        let mut state = HybridState {
            terminal_mode: true,
            ..Default::default()
        };
        let mut result = HarnessRunResult::default();
        let (out, ok) = tool_verify(
            root,
            &json!({"command": "seq 1 160"}),
            1,
            &mut state,
            &mut result,
            &|_| {},
        )
        .await;
        assert!(ok && state.verified, "{out}");
        assert!(!out.contains("lines omitted"), "{out}");
        assert!(
            out.contains("\n1\n")
                && out.contains("\n80\n")
                && out.contains("\n120\n")
                && out.ends_with("\n160"),
            "{out}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn gpt_models_put_system_prompt_in_developer_prefix_and_compaction_preserves_it(
    ) -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = dir.path();

        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","search":"return a - b","replace":"return a + b"}]}),
                )],
                true,
            ),
            tool_reply(vec![message("Done.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.model_id = Some("gpt-6.3-astra".into());
        req.max_turns = Some(2);
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(result.success, "{result:?}");
        let gpt_requests = server.await??;
        assert_eq!(gpt_requests.len(), 2);
        for req_body in &gpt_requests {
            assert_eq!(req_body["instructions"], "");
            assert_eq!(
                req_body["input"][0],
                json!({"role":"developer","content":[{"type":"input_text","text":HYBRID_SYSTEM_PROMPT}]})
            );
            assert_eq!(req_body["input"][1]["role"], "user");
        }

        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","search":"return a + b","replace":"return a - b"}]}),
                )],
                true,
            ),
            tool_reply(vec![message("Done.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.model_id = Some("gemini-4-neon-high".into());
        req.max_turns = Some(2);
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(result.success, "{result:?}");
        let gemini_requests = server.await??;
        assert_eq!(gemini_requests.len(), 2);
        for req_body in &gemini_requests {
            assert_eq!(req_body["instructions"], HYBRID_SYSTEM_PROMPT);
            assert_eq!(req_body["input"][0]["role"], "user");
        }

        // Compaction must never touch input[0] (developer) or input[1] (user).
        let big = "line\n".to_owned() + &"x".repeat(400_000);
        let dev = json!({"role":"developer","content":[{"type":"input_text","text":big}]});
        let user = json!({"role":"user","content":[{"type":"input_text","text":"task"}]});
        let mut input = vec![
            dev.clone(),
            user.clone(),
            json!({"type":"function_call","call_id":"c1","name":"inspect","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"c1","output":big}),
        ];
        let turns = [0, 0, 1, 1];
        let event = compact_input(&mut input, &turns, 3).expect("should compact old output");
        assert_eq!(event.compacted_items, 1);
        assert_eq!(input[0], dev);
        assert_eq!(input[1], user);
        assert!(input[3]["output"]
            .as_str()
            .unwrap()
            .starts_with("[compacted inspect output:"));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn readonly_parent_dir_allows_edit_and_rollback() -> Result<()> {
        use serde_json::json;
        use std::os::unix::fs::PermissionsExt;

        struct RestoreDirMode(PathBuf);
        impl Drop for RestoreDirMode {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
            }
        }

        let dir = tempdir()?;
        let root = fs::canonicalize(dir.path())?;
        let target = root.join("app.txt");
        fs::write(&target, "before\nline2\n")?;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644))?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o555))?;
        let _restore = RestoreDirMode(root.clone());

        let mut txn = Transaction::default();
        let mut state = HybridState {
            terminal_mode: true,
            ..Default::default()
        };
        let mut result = HarnessRunResult::default();
        let (out, ok) = tool_edit(
            &root,
            &json!({"edits":[{"path":"app.txt","start_line":1,"end_line":1,"replace":"after"}]}),
            &mut txn,
            &mut state,
            &mut result,
            None,
        )
        .await;
        assert!(ok, "{out}");
        assert_eq!(fs::read_to_string(&target)?, "after\nline2\n");
        assert_eq!(fs::metadata(&target)?.permissions().mode() & 0o777, 0o644);

        // Dry-run rollback restores original content while the parent directory is still 0555.
        txn.finish(edit_base(&root, true, None), false).await?;
        assert_eq!(fs::read_to_string(&target)?, "before\nline2\n");
        assert_eq!(fs::metadata(&target)?.permissions().mode() & 0o777, 0o644);
        Ok(())
    }

    #[tokio::test]
    async fn edit_batch_mixes_line_range_and_search_on_same_file_and_ignores_zero_end_line(
    ) -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        fs::write(root.join("mix.txt"), "L1\nL2\nL3\nL4\nL5\n")?;

        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        macro_rules! edit {
            ($args:expr) => {
                tool_edit(root, &$args, &mut txn, &mut state, &mut result, None).await
            };
        }

        // Batch places search edits before and after line-range edits on the same file:
        // line ranges apply first in descending order, then search edits apply in batch order.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"mix.txt","search":"NEW_ONE","replace":"FIRST","end_line":0},
            {"path":"mix.txt","start_line":1,"end_line":1,"replace":"NEW_ONE\nEXTRA"},
            {"path":"mix.txt","start_line":4,"end_line":5,"replace":"TAIL"},
            {"path":"mix.txt","search":"TAIL","replace":"TAIL_DONE","start_line":4,"end_line":0}
        ]}));
        assert!(ok, "{out}");
        assert_eq!(
            fs::read_to_string(root.join("mix.txt"))?,
            "FIRST\nEXTRA\nL2\nL3\nTAIL_DONE\n"
        );

        let before = fs::read_to_string(root.join("mix.txt"))?;
        // Mixing line-range with create on the same file stays rejected atomically.
        let (out, ok) = edit!(json!({"edits":[
            {"path":"mix.txt","start_line":1,"end_line":1,"replace":"NOPE"},
            {"path":"mix.txt","op":"create","content":"overwrite"}
        ]}));
        assert!(
            !ok && out.contains("cannot mix") && out.contains("atomic"),
            "{out}"
        );
        assert_eq!(fs::read_to_string(root.join("mix.txt"))?, before);
        Ok(())
    }

    #[test]
    fn inspect_read_defaults_to_120_and_search_context_merges_windows() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let big: String = (1..=450).map(|i| format!("line_{i}\n")).collect();
        fs::write(root.join("big.txt"), big)?;
        let wide: String = (1..=120)
            .map(|i| format!("row_{i:03} {}\n", "x".repeat(160)))
            .collect();
        fs::write(root.join("wide.txt"), wide)?;
        let ctx: String = (1..=25)
            .map(|i| {
                if matches!(i, 2 | 5 | 10 | 20) {
                    format!("HIT_{i}\n")
                } else {
                    format!("ctx_{i}\n")
                }
            })
            .collect();
        fs::write(root.join("ctx.txt"), ctx)?;

        // Omitted or <= 0 end_line defaults to 120 lines; explicit end_line allows up to 240.
        let (out, ok) = tool_inspect(root, &json!({"op":"read","path":"big.txt"}), false);
        assert!(
            ok && out.starts_with("FILE big.txt (lines 1-120 of 450)"),
            "{out}"
        );
        assert!(out.contains("120| line_120") && !out.contains("121|"));

        let (out, ok) = tool_inspect(
            root,
            &json!({"op":"read","path":"big.txt","start_line":10,"end_line":0}),
            false,
        );
        assert!(
            ok && out.starts_with("FILE big.txt (lines 10-129 of 450)"),
            "{out}"
        );

        let (out, ok) = tool_inspect(
            root,
            &json!({"op":"read","path":"big.txt","start_line":1,"end_line":450}),
            false,
        );
        assert!(
            ok && out.starts_with("FILE big.txt (lines 1-240 of 450)"),
            "{out}"
        );
        assert!(out.contains("240| line_240") && !out.contains("241|"));

        // Terminal mode caps read output at 10_000 bytes cleanly on newline boundary.
        let (out, ok) = tool_inspect(root, &json!({"op":"read","path":"wide.txt"}), true);
        assert!(
            ok && out.len() <= 10_000 && out.contains("more lines; continue with start_line="),
            "len={} out={out}",
            out.len()
        );

        // context: 0 groups multi-hit single-file runs under `FILE <path>`.
        let (out, ok) = tool_inspect(
            root,
            &json!({"op":"search","path":"ctx.txt","query":"HIT_","context":0}),
            false,
        );
        assert!(ok, "{out}");
        assert_eq!(
            out,
            "SEARCH regex \"HIT_\" in ctx.txt: 4 match(es) in 1 file(s)\n\
             FILE ctx.txt\n\
             2: HIT_2\n\
             5: HIT_5\n\
             10: HIT_10\n\
             20: HIT_20"
        );

        // context: 2 merges overlapping (2->1..=4, 5->3..=7) and adjacent (10->8..=12) windows,
        // separates non-adjacent (20->18..=22) with `--`, and keeps one `FILE ctx.txt` header.
        let (out, ok) = tool_inspect(
            root,
            &json!({"op":"search","path":"ctx.txt","query":"HIT_","context":2}),
            false,
        );
        assert!(ok, "{out}");
        assert_eq!(
            out,
            "SEARCH regex \"HIT_\" in ctx.txt: 4 match(es) in 1 file(s)\n\
             FILE ctx.txt\n\
             1- ctx_1\n\
             2: HIT_2\n\
             3- ctx_3\n\
             4- ctx_4\n\
             5: HIT_5\n\
             6- ctx_6\n\
             7- ctx_7\n\
             8- ctx_8\n\
             9- ctx_9\n\
             10: HIT_10\n\
             11- ctx_11\n\
             12- ctx_12\n\
             --\n\
             18- ctx_18\n\
             19- ctx_19\n\
             20: HIT_20\n\
             21- ctx_21\n\
             22- ctx_22"
        );

        // max_results caps match anchors even with context > 0.
        let (out, ok) = tool_inspect(
            root,
            &json!({"op":"search","path":"ctx.txt","query":"HIT_","context":1,"max_results":2}),
            false,
        );
        assert!(ok, "{out}");
        assert!(
            out.contains("FILE ctx.txt\n")
                && out.contains("\n2: HIT_2\n")
                && out.contains("\n5: HIT_5\n"),
            "{out}"
        );
        assert!(!out.contains("HIT_10"));
        assert!(
            out.contains("[showing 2 of 4 matches; narrow with path or glob]"),
            "{out}"
        );

        assert_eq!(DEFAULT_TERMINAL_TOKEN_BUDGET, 4_800);
        let words = TERMINAL_SYSTEM_PROMPT.split_whitespace().count();
        let chars = TERMINAL_SYSTEM_PROMPT.len();
        assert!(
            (450..=560).contains(&words) && (3_400..=4_200).contains(&chars),
            "TERMINAL_SYSTEM_PROMPT has {words} words, {chars} chars"
        );
        assert!(
            TERMINAL_SYSTEM_PROMPT.contains("pytest -q --tb=short")
                && TERMINAL_SYSTEM_PROMPT.contains("vitest run <file>")
                && TERMINAL_SYSTEM_PROMPT.contains("go test ./pkg -run <name>")
                && TERMINAL_SYSTEM_PROMPT.contains("cargo test <name>"),
            "multi-language targeted runner flags must be qualified cleanly"
        );
        let schemas_json = hybrid_tool_schemas_json();
        let prefix_tokens =
            estimate_tokens_smart(TERMINAL_SYSTEM_PROMPT) + estimate_tokens_smart(&schemas_json);
        assert!(
            prefix_tokens >= 1_250,
            "smart-estimated static prefix tokens {prefix_tokens} below conservative floor"
        );
        // Conservative lower bound against o200k_base (~4.5 chars/tok prose, ~4.05 chars/tok schema JSON).
        let conservative_o200k_floor =
            (TERMINAL_SYSTEM_PROMPT.len() * 10 / 45) + (schemas_json.len() * 10 / 42);
        assert!(
            (1_080..=1_350).contains(&conservative_o200k_floor),
            "conservative o200k_base lower bound {conservative_o200k_floor} outside [1080, 1350]"
        );

        // When tiktoken is available offline (direct python3 or cached uv env), assert exact o200k_base count.
        let py_check = r#"
import os, tiktoken
enc = tiktoken.get_encoding("o200k_base")
print(len(enc.encode(os.environ["RW_PROMPT"])), len(enc.encode(os.environ["RW_SCHEMAS"])))
"#;
        let run_tiktoken = |prog: &str, args: &[&str]| -> Option<(usize, usize)> {
            let out = std::process::Command::new(prog)
                .args(args)
                .env("RW_PROMPT", TERMINAL_SYSTEM_PROMPT)
                .env("RW_SCHEMAS", &schemas_json)
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8(out.stdout).ok()?;
            let mut parts = text.split_whitespace();
            let p = parts.next()?.parse::<usize>().ok()?;
            let s = parts.next()?.parse::<usize>().ok()?;
            Some((p, s))
        };
        if let Some((prompt_o200k, schema_o200k)) = run_tiktoken("python3", &["-c", py_check])
            .or_else(|| {
                run_tiktoken(
                    "uv",
                    &[
                        "run",
                        "--offline",
                        "--no-project",
                        "--with",
                        "tiktoken",
                        "python3",
                        "-c",
                        py_check,
                    ],
                )
            })
        {
            let total = prompt_o200k + schema_o200k;
            assert!(
                (1_080..=1_350).contains(&total),
                "exact o200k_base prefix count {total} ({prompt_o200k} + {schema_o200k}) outside [1080, 1350]"
            );
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn terminal_brief_surfaces_test_python_from_pytest_shebang_and_venv() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let env_bin = root.join("mock_env/bin");
        fs::create_dir_all(&env_bin)?;
        let mock_py = env_bin.join("python");
        fs::write(&mock_py, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&mock_py, fs::Permissions::from_mode(0o755))?;
        let mock_pytest = env_bin.join("pytest");
        fs::write(
            &mock_pytest,
            format!("#!{}\nimport sys\n", mock_py.display()),
        )?;
        fs::set_permissions(&mock_pytest, fs::Permissions::from_mode(0o755))?;

        let brief = terminal_brief_with_path(root, env_bin.as_os_str());
        assert!(
            brief.contains(&format!("Test Python: {}", mock_py.display())),
            "expected pytest shebang python in brief:\n{brief}"
        );

        // `/usr/bin/env` shebang is ignored and falls back to `.venv/bin/python` when executable.
        fs::write(&mock_pytest, "#!/usr/bin/env python3\nimport sys\n")?;
        let venv_bin = root.join(".venv/bin");
        fs::create_dir_all(&venv_bin)?;
        let venv_py = venv_bin.join("python");
        fs::write(&venv_py, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&venv_py, fs::Permissions::from_mode(0o755))?;
        let brief_fallback = terminal_brief_with_path(root, env_bin.as_os_str());
        assert!(
            brief_fallback.contains("Test Python: .venv/bin/python"),
            "expected .venv fallback in brief:\n{brief_fallback}"
        );
        Ok(())
    }

    fn make_test_png(width: u32, height: u32, extra_bytes: usize) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(24 + extra_bytes);
        bytes.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.resize(bytes.len() + extra_bytes, 0x42);
        bytes
    }

    #[test]
    fn inspect_read_multimodal_images_and_binary_guards() -> Result<()> {
        use serde_json::json;

        let b64 = |data: &[u8]| {
            let mut s = String::new();
            encode_base64_into(data, &mut s);
            s
        };
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"foob"), "Zm9vYg==");
        assert_eq!(b64(b"fooba"), "Zm9vYmE=");
        assert_eq!(b64(b"foobar"), "Zm9vYmFy");
        assert_eq!(b64(&[0x00, 0xFF, 0x89]), "AP+J");

        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;

        // PNG (640x480)
        let png = make_test_png(640, 480, 16);
        fs::write(root.join("plot.png"), &png)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"plot.png"}), true);
        assert!(out.ok, "{out:?}");
        assert_eq!(out.text, "IMAGE plot.png (640x480, image/png, 0.1 KB)");
        let img = out.image.expect("inline png");
        assert_eq!(img.mime, "image/png");
        assert_eq!(img.data_url, format!("data:image/png;base64,{}", b64(&png)));

        // Non-terminal (SWE) mode stays unchanged and rejects PNG as binary.
        let swe = execute_inspect(root, &json!({"op":"read","path":"plot.png"}), false);
        assert!(!swe.ok && swe.text == "ERROR: binary file" && swe.image.is_none());

        // GIF87a and GIF89a (320x240 LE)
        for (name, sig) in [("a.gif", b"GIF87a"), ("b.gif", b"GIF89a")] {
            let mut gif = sig.to_vec();
            gif.extend_from_slice(&320u16.to_le_bytes());
            gif.extend_from_slice(&240u16.to_le_bytes());
            gif.extend_from_slice(&[0x00, 0x00, 0x00, 0x3B]);
            fs::write(root.join(name), &gif)?;
            let out = execute_inspect(root, &json!({"op":"read","path":name}), true);
            assert!(out.ok && out.text.contains("320x240, image/gif"), "{out:?}");
            let img = out.image.expect("inline gif");
            assert_eq!(img.mime, "image/gif");
            assert_eq!(img.data_url, format!("data:image/gif;base64,{}", b64(&gif)));
        }

        // JPEG: APP0 + fill 0xFF + SOF0 (800x600), SOF2 (1024x768), and unknown fallback.
        let mut jpg_sof0 = vec![
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x06, b'J', b'F', b'I', b'F', 0xFF, 0xFF, 0xC0, 0x00,
            0x0B, 0x08,
        ];
        jpg_sof0.extend_from_slice(&600u16.to_be_bytes());
        jpg_sof0.extend_from_slice(&800u16.to_be_bytes());
        jpg_sof0.extend_from_slice(&[0x03, 0x01, 0xFF, 0xD9]);
        fs::write(root.join("sof0.jpg"), &jpg_sof0)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"sof0.jpg"}), true);
        assert!(
            out.ok && out.text.contains("800x600, image/jpeg"),
            "{out:?}"
        );
        assert_eq!(out.image.as_ref().unwrap().mime, "image/jpeg");

        let mut jpg_sof2 = vec![0xFF, 0xD8, 0xFF, 0xC2, 0x00, 0x0B, 0x08];
        jpg_sof2.extend_from_slice(&768u16.to_be_bytes());
        jpg_sof2.extend_from_slice(&1024u16.to_be_bytes());
        jpg_sof2.extend_from_slice(&[0x03, 0x01, 0xFF, 0xD9]);
        fs::write(root.join("sof2.jpg"), &jpg_sof2)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"sof2.jpg"}), true);
        assert!(
            out.ok && out.text.contains("1024x768, image/jpeg"),
            "{out:?}"
        );

        let jpg_unknown = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xD9];
        fs::write(root.join("nosof.jpg"), &jpg_unknown)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"nosof.jpg"}), true);
        assert!(
            out.ok && out.text.contains("unknown, image/jpeg") && out.image.is_some(),
            "{out:?}"
        );

        // WebP: VP8X (1920x1080), VP8L (512x256), VP8 (400x300), and unknown chunk fallback.
        let mut vp8x = Vec::new();
        vp8x.extend_from_slice(b"RIFF\x16\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00\x00\x00\x00\x00");
        let (w_m1, h_m1) = (1919u32, 1079u32);
        vp8x.extend_from_slice(&[
            (w_m1 & 0xFF) as u8,
            ((w_m1 >> 8) & 0xFF) as u8,
            ((w_m1 >> 16) & 0xFF) as u8,
            (h_m1 & 0xFF) as u8,
            ((h_m1 >> 8) & 0xFF) as u8,
            ((h_m1 >> 16) & 0xFF) as u8,
        ]);
        fs::write(root.join("vp8x.webp"), &vp8x)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"vp8x.webp"}), true);
        assert!(
            out.ok && out.text.contains("1920x1080, image/webp") && out.image.is_some(),
            "{out:?}"
        );

        let mut vp8l = Vec::new();
        vp8l.extend_from_slice(b"RIFF\x11\x00\x00\x00WEBPVP8L\x05\x00\x00\x00\x2f");
        let packed_bits: u32 = 511 | (255 << 14);
        vp8l.extend_from_slice(&packed_bits.to_le_bytes());
        fs::write(root.join("vp8l.webp"), &vp8l)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"vp8l.webp"}), true);
        assert!(
            out.ok && out.text.contains("512x256, image/webp") && out.image.is_some(),
            "{out:?}"
        );

        let mut vp8 = Vec::new();
        vp8.extend_from_slice(b"RIFF\x16\x00\x00\x00WEBPVP8 \x0a\x00\x00\x00");
        vp8.extend_from_slice(&[0x00, 0x00, 0x00, 0x9D, 0x01, 0x2A]);
        vp8.extend_from_slice(&400u16.to_le_bytes());
        vp8.extend_from_slice(&300u16.to_le_bytes());
        fs::write(root.join("vp8.webp"), &vp8)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"vp8.webp"}), true);
        assert!(
            out.ok && out.text.contains("400x300, image/webp") && out.image.is_some(),
            "{out:?}"
        );

        fs::write(
            root.join("raw.webp"),
            b"RIFF\x0c\x00\x00\x00WEBPPAD \x00\x00\x00\x00",
        )?;
        let out = execute_inspect(root, &json!({"op":"read","path":"raw.webp"}), true);
        assert!(
            out.ok && out.text.contains("unknown, image/webp") && out.image.is_some(),
            "{out:?}"
        );

        // Images between 2 MiB and 4 MiB succeed; >4 MiB fails with explicit error.
        let big_ok_png = make_test_png(100, 100, 2_500_000);
        fs::write(root.join("big_ok.png"), &big_ok_png)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"big_ok.png"}), true);
        assert!(
            out.ok && out.text.contains("100x100, image/png") && out.image.is_some(),
            "{out:?}"
        );

        let too_big_png = make_test_png(100, 100, 4 * 1024 * 1024);
        fs::write(root.join("too_big.png"), &too_big_png)?;
        let out = execute_inspect(root, &json!({"op":"read","path":"too_big.png"}), true);
        assert!(
            !out.ok && out.text == "ERROR: image exceeds 4 MiB" && out.image.is_none(),
            "{out:?}"
        );

        // Non-image binary files remain rejected.
        fs::write(root.join("elf.bin"), b"\x7fELF\x02\x01\x01\x00\x00")?;
        let out = execute_inspect(root, &json!({"op":"read","path":"elf.bin"}), true);
        assert!(
            !out.ok && out.text == "ERROR: binary file" && out.image.is_none(),
            "{out:?}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn terminal_run_hybrid_sends_inline_image_array_without_logging_base64() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let png = make_test_png(320, 240, 32);
        fs::write(root.join("drawing.png"), &png)?;
        let mut expected_url = String::from("data:image/png;base64,");
        encode_base64_into(&png, &mut expected_url);

        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "img1",
                    "inspect",
                    json!({"op":"read","path":"drawing.png"}),
                )],
                true,
            ),
            tool_reply(
                vec![fcall(
                    "v1",
                    "verify",
                    json!({"command":"test -f drawing.png"}),
                )],
                true,
            ),
            tool_reply(vec![message("Read drawing.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.model_id = Some("gpt-6.2-astra".into());
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(result.success && result.verified, "{result:?}");

        // Tool event stores only the concise caption, never base64 payload.
        assert_eq!(result.tool_events.len(), 2);
        let ev = &result.tool_events[0];
        assert!(ev.ok);
        assert_eq!(ev.output, "IMAGE drawing.png (320x240, image/png, 0.1 KB)");
        assert_eq!(ev.output_chars, ev.output.len());
        assert!(!ev.output.contains("base64"));

        // Second request's function_call_output carries [input_text (+footer), input_image].
        let requests = server.await??;
        assert_eq!(requests.len(), 3);
        let fco = requests[1]["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["type"] == "function_call_output" && item["call_id"] == "img1")
            .expect("image function_call_output");
        let parts = fco["output"]
            .as_array()
            .expect("gpt model receives multimodal output array");
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["type"], "input_text");
        let caption = parts[0]["text"].as_str().unwrap();
        assert!(
            caption.starts_with("IMAGE drawing.png (320x240, image/png, 0.1 KB)")
                && caption.contains("[budget: turn 1/"),
            "{caption}"
        );
        assert_eq!(
            parts[1],
            json!({"type":"input_image","image_url":expected_url,"detail":"high"})
        );

        // Non-gpt models stay text-only (plain JSON string output).
        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "img2",
                    "inspect",
                    json!({"op":"read","path":"drawing.png"}),
                )],
                true,
            ),
            tool_reply(
                vec![fcall(
                    "v2",
                    "verify",
                    json!({"command":"test -f drawing.png"}),
                )],
                true,
            ),
            tool_reply(vec![message("Done.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.model_id = Some("gemini-4-neon-high".into());
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(result.success && result.verified, "{result:?}");
        let requests = server.await??;
        let fco = requests[1]["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["type"] == "function_call_output" && item["call_id"] == "img2")
            .expect("non-gpt function_call_output");
        let plain = fco["output"]
            .as_str()
            .expect("non-gpt model receives plain string output");
        assert!(
            plain.starts_with("IMAGE drawing.png (320x240, image/png, 0.1 KB)")
                && plain.contains("[budget: turn 1/"),
            "{plain}"
        );
        Ok(())
    }

    #[test]
    fn compaction_preserves_prefix_cache_for_images_and_compacts_over_budget() {
        use serde_json::json;

        let make_img_out = |id: &str, name: &str, b64_len: usize| {
            let url = format!("data:image/png;base64,{}", "A".repeat(b64_len));
            json!({
                "type": "function_call_output",
                "call_id": id,
                "output": [
                    {"type": "input_text", "text": format!("IMAGE {name} (800x600, image/png, 300.0 KB)\n[budget: turn 1/24]")},
                    {"type": "input_image", "image_url": url, "detail": "high"}
                ]
            })
        };

        // 1. A single 400k-char base64 PNG must NOT trip COMPACTION_THRESHOLD_CHARS (preserves prefix cache).
        let mut input = vec![
            json!({"role":"developer","content":[{"type":"input_text","text":"sys"}]}),
            json!({"role":"user","content":[{"type":"input_text","text":"task"}]}),
            json!({"type":"function_call","call_id":"i1","name":"inspect","arguments":"{}"}),
            make_img_out("i1", "drawing.png", 400_000),
            json!({"type":"function_call","call_id":"v1","name":"verify","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"v1","output":"PASS"}),
        ];
        let turns = [0, 0, 1, 1, 2, 2];
        assert!(
            input_chars(&input) < 20_000,
            "input_image should count ~4k equiv chars, got {}",
            input_chars(&input)
        );
        assert!(compact_input(&mut input, &turns, 5).is_none());
        assert!(input[3]["output"].is_array());

        // 2. When text budget exceeds COMPACTION_THRESHOLD_CHARS, old image arrays are compacted too.
        let big_text = "header line\n".to_owned() + &"z".repeat(200_000);
        let mut over_text_input = vec![
            json!({"role":"user","content":[{"type":"input_text","text":"task"}]}),
            json!({"type":"function_call","call_id":"i1","name":"inspect","arguments":"{}"}),
            make_img_out("i1", "drawing.png", 400_000),
            json!({"type":"function_call","call_id":"t1","name":"inspect","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"t1","output":big_text}),
            json!({"type":"function_call","call_id":"t2","name":"inspect","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"t2","output":big_text}),
        ];
        let over_text_turns = [0, 1, 1, 1, 1, 2, 2];
        let ev = compact_input(&mut over_text_input, &over_text_turns, 3)
            .expect("over-text compaction should run");
        assert_eq!(ev.compacted_items, 2);
        let img_stub = over_text_input[2]["output"]
            .as_str()
            .expect("old image compacted to stub");
        assert!(
            img_stub.starts_with(
                "[compacted inspect image: IMAGE drawing.png (800x600, image/png, 300.0 KB) ("
            ) && img_stub.ends_with(" chars)]"),
            "{img_stub}"
        );
        assert!(over_text_input[6]["output"].as_str().unwrap().len() > 200_000);

        // 3. Exceeding MAX_INLINE_IMAGES (>6) compacts only the oldest eligible image(s).
        let mut many_imgs =
            vec![json!({"role":"user","content":[{"type":"input_text","text":"t"}]})];
        let mut many_turns = vec![0usize];
        for idx in 1..=7usize {
            let id = format!("img{idx}");
            many_imgs.push(
                json!({"type":"function_call","call_id":id,"name":"inspect","arguments":"{}"}),
            );
            many_turns.push(idx);
            many_imgs.push(make_img_out(
                &format!("img{idx}"),
                &format!("p{idx}.png"),
                50_000,
            ));
            many_turns.push(idx);
        }
        let ev = compact_input(&mut many_imgs, &many_turns, 7).expect("image count cap should run");
        assert_eq!(ev.compacted_items, 1);
        assert!(many_imgs[2]["output"]
            .as_str()
            .unwrap()
            .starts_with("[compacted inspect image: IMAGE p1.png"));
        // Remaining 6 images stay untouched as arrays.
        for idx in 2..=7usize {
            assert!(many_imgs[idx * 2]["output"].is_array(), "img{idx} kept");
        }

        // 4. Exceeding MAX_INLINE_IMAGE_BASE64_BYTES (>6 MiB) compacts oldest old image only.
        let mut heavy_imgs = vec![
            json!({"role":"user","content":[{"type":"input_text","text":"t"}]}),
            json!({"type":"function_call","call_id":"h1","name":"inspect","arguments":"{}"}),
            make_img_out("h1", "heavy1.png", 3_500_000),
            json!({"type":"function_call","call_id":"h2","name":"inspect","arguments":"{}"}),
            make_img_out("h2", "heavy2.png", 3_500_000),
        ];
        let heavy_turns = [0, 1, 1, 2, 2];
        assert!(compact_input(&mut heavy_imgs, &heavy_turns, 2).is_none());
        let ev =
            compact_input(&mut heavy_imgs, &heavy_turns, 3).expect("image byte cap should run");
        assert_eq!(ev.compacted_items, 1);
        assert!(ev.after_chars < ev.before_chars);
        assert!(heavy_imgs[2]["output"]
            .as_str()
            .unwrap()
            .starts_with("[compacted inspect image: IMAGE heavy1.png"));
        assert!(heavy_imgs[4]["output"].is_array());
    }

    #[tokio::test]
    async fn inspect_read_span_dedup_covers_stub_partial_small_and_invalidation() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let sample: String = (1..=260).map(|i| format!("line_{i}\n")).collect();
        fs::write(root.join("sample.py"), &sample)?;

        let mut seen = HashMap::new();
        let mut read_dedup = |args: serde_json::Value| -> String {
            let mut out = execute_inspect(root, &args, true);
            assert!(out.ok, "{}", out.text);
            if let Some(meta) = out.read_meta.take() {
                out.text = apply_read_span_dedup(&mut seen, &meta, out.text);
            }
            out.text
        };

        // 1. Initial read 1..=100 emits full numbered lines.
        let first =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":1,"end_line":100}));
        assert!(
            first.contains("1| line_1") && first.contains("100| line_100"),
            "{first}"
        );

        // 2. 100%-covered slice >25 lines emits concise stub.
        let stub =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":20,"end_line":80}));
        assert_eq!(
            stub,
            "FILE sample.py (lines 20-80 of 260; already shown unchanged earlier in this session — reuse prior numbered lines, or request a <=25-line slice to re-anchor)"
        );

        // 3. Small <=25-line reread is always emitted in full for edit-anchor re-anchoring.
        let small =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":30,"end_line":54}));
        assert!(
            small.contains("30| line_30") && small.contains("54| line_54"),
            "{small}"
        );
        assert!(!small.contains("already shown unchanged"), "{small}");

        // 4. Leading partial overlap trims already-shown prefix while keeping 5-line boundary (96..=100).
        let lead =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":60,"end_line":140}));
        assert!(
            lead.contains("[lines 60-95 already shown unchanged]"),
            "{lead}"
        );
        assert!(!lead.contains("\n95| line_95"), "{lead}");
        assert!(
            lead.contains("\n96| line_96") && lead.contains("\n140| line_140"),
            "{lead}"
        );

        // 5. Trailing partial overlap trims already-shown suffix while keeping 5-line boundary (200..=204).
        let tail_seed =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":200,"end_line":260}));
        assert!(tail_seed.contains("200| line_200") && tail_seed.contains("260| line_260"));
        let trail =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":160,"end_line":240}));
        assert!(
            trail.contains("\n160| line_160") && trail.contains("\n204| line_204"),
            "{trail}"
        );
        assert!(!trail.contains("\n205| line_205"), "{trail}");
        assert!(
            trail.contains("[lines 205-240 already shown unchanged]"),
            "{trail}"
        );

        // 6. External file mutation changes SHA-256 and automatically invalidates cached spans.
        let mutated = sample.replace("line_50\n", "line_50_changed\n");
        fs::write(root.join("sample.py"), &mutated)?;
        let fresh =
            read_dedup(json!({"op":"read","path":"sample.py","start_line":1,"end_line":100}));
        assert!(fresh.contains("50| line_50_changed"), "{fresh}");
        assert!(!fresh.contains("already shown unchanged"), "{fresh}");

        // 7. Parallel inspect batch in run_hybrid deduplicates duplicate/overlapping reads in call_id order.
        let (url, server) = broker(vec![
            tool_reply(
                vec![
                    fcall(
                        "r1",
                        "inspect",
                        json!({"op":"read","path":"sample.py","start_line":1,"end_line":80}),
                    ),
                    fcall(
                        "r2",
                        "inspect",
                        json!({"op":"read","path":"sample.py","start_line":1,"end_line":80}),
                    ),
                    fcall(
                        "r3",
                        "inspect",
                        json!({"op":"read","path":"sample.py","start_line":40,"end_line":120}),
                    ),
                ],
                false,
            ),
            tool_reply(vec![message("Done inspecting.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.max_turns = Some(2);
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(result.success, "{result:?}");
        assert!(result.tool_events[0].output.contains("1| line_1"));
        assert!(result.tool_events[1]
            .output
            .contains("already shown unchanged earlier in this session"));
        assert!(result.tool_events[2]
            .output
            .contains("[lines 40-75 already shown unchanged]"));
        assert!(result.tool_events[2].output.contains("\n76| line_76"));
        let _ = server.await??;
        Ok(())
    }

    #[tokio::test]
    async fn edit_receipt_reports_true_multi_hunk_deltas_and_intervals() -> Result<()> {
        use serde_json::json;
        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let original: String = (1..=400).map(|i| format!("row_{i:03} = {i}\n")).collect();
        fs::write(root.join("multi.py"), &original)?;

        // 1. Disjoint multi-hunk line-range replace reports exact +9/-6 across L42-47 and L312-314.
        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[
                {"path":"multi.py","op":"replace","start_line":42,"end_line":45,"replace":"a = 1\nb = 2\nc = 3\nd = 4\ne = 5\nf = 6"},
                {"path":"multi.py","op":"replace","start_line":310,"end_line":311,"replace":"x = 1\ny = 2\nz = 3"}
            ]}),
            &mut txn,
            &mut state,
            &mut result,
            None,
        )
        .await;
        assert!(ok, "{out}");
        assert!(
            out.starts_with("OK: edited 1 file(s): multi.py (+9/-6 @ L42-47, L312-314)"),
            "expected true per-hunk receipt, got: {out}"
        );

        // 2. Five disjoint search/replace hunks report true +5/-5 and cap interval list at 4 + "+1 more".
        fs::write(root.join("five.py"), &original)?;
        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[
                {"path":"five.py","op":"replace","search":"row_010 = 10","replace":"row_010 = 100"},
                {"path":"five.py","op":"replace","search":"row_080 = 80","replace":"row_080 = 800"},
                {"path":"five.py","op":"replace","search":"row_150 = 150","replace":"row_150 = 1500"},
                {"path":"five.py","op":"replace","search":"row_250 = 250","replace":"row_250 = 2500"},
                {"path":"five.py","op":"replace","search":"row_350 = 350","replace":"row_350 = 3500"}
            ]}),
            &mut txn,
            &mut state,
            &mut result,
            None,
        )
        .await;
        assert!(ok, "{out}");
        assert!(
            out.starts_with(
                "OK: edited 1 file(s): five.py (+5/-5 @ L10, L80, L150, L250, +1 more)"
            ),
            "expected capped 5-hunk receipt, got: {out}"
        );

        // 3. Overlapping edits in one batch coalesce accurately from net final content.
        assert_eq!(
            diff_stat(
                Some("l1\nl2\nl3\nl4\nl5\nl6\nl7\n"),
                Some("l1\nl2\nl3\nl4\nn1\nn3\nn4\nl7\n")
            ),
            "+3/-2 @ L5-7"
        );

        // 4. Reverted edit on L1 combined with edit on L3 reports ONLY L3 (+1/-1 @ L3).
        fs::write(root.join("revert.py"), "line1 = 1\nline2 = 2\nline3 = 3\n")?;
        let (out, ok) = tool_edit(
            root,
            &json!({"edits":[
                {"path":"revert.py","op":"replace","search":"line1 = 1","replace":"line1 = 99"},
                {"path":"revert.py","op":"replace","search":"line1 = 99","replace":"line1 = 1"},
                {"path":"revert.py","op":"replace","search":"line3 = 3","replace":"line3 = 30"}
            ]}),
            &mut txn,
            &mut state,
            &mut result,
            None,
        )
        .await;
        assert!(ok, "{out}");
        assert!(
            out.starts_with("OK: edited 1 file(s): revert.py (+1/-1 @ L3)"),
            "expected net-only receipt after revert, got: {out}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn hybrid_turn_budget_pacing_and_verify_timeout_defaults() -> Result<()> {
        use serde_json::json;
        // 1. Default verify timeout is 60s and schemas instruct omitting unused optional fields.
        assert_eq!(HYBRID_VERIFY_TIMEOUT, 60);
        let (_, _, default_secs) =
            prepare_verify_command(&json!({"command":"true"}), true).map_err(anyhow::Error::msg)?;
        assert_eq!(default_secs, 60);
        let (_, _, custom_secs) =
            prepare_verify_command(&json!({"command":"true","timeout_secs":240}), true)
                .map_err(anyhow::Error::msg)?;
        assert_eq!(custom_secs, 240);
        let schemas = hybrid_tool_schemas();
        let arr = schemas.as_array().expect("tool schema array");
        assert!(arr[0]["description"]
            .as_str()
            .unwrap()
            .contains("(omit unused optional fields)"));
        assert!(arr[1]["description"]
            .as_str()
            .unwrap()
            .contains("(omit unused optional fields)"));

        // 2. Turn-budget pacing note fires at 3 turns left (no edits) and 2 turns left (unverified edit),
        //    persists across a FAILED verification, clears once verified, and never mutates prior turns.
        let dir = calc_repo()?;
        let root = dir.path();
        let (url, server) = broker(vec![
            // Turn 1 of 5 (turns_left = 4)
            tool_reply(
                vec![fcall(
                    "c1",
                    "inspect",
                    json!({"op":"read","path":"calc.py"}),
                )],
                false,
            ),
            // Turn 2 of 5 (turns_left = 3, no edits yet -> 3-turn pacing)
            tool_reply(vec![fcall("c2", "inspect", json!({"op":"list"}))], false),
            // Turn 3 of 5 (turns_left = 2, unverified edit -> unverified pacing)
            tool_reply(
                vec![fcall(
                    "c3",
                    "edit",
                    json!({"edits":[{"path":"calc.py","op":"replace","search":"a - b","replace":"a + b"}]}),
                )],
                false,
            ),
            // Turn 4 of 5 (turns_left = 1, FAILED verify -> MUST KEEP unverified pacing!)
            tool_reply(
                vec![fcall("c4", "verify", json!({"command":"exit 1"}))],
                false,
            ),
            // Turn 5 of 5 (final answer)
            tool_reply(vec![message("Stopped after failure.")], false),
        ])
        .await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.max_turns = Some(5);
        req.model_id = Some("gpt-6.3-astra".into());
        let result = run_harness_loop(req, |_| {}).await?;
        assert!(
            result.success && !result.verified && result.apply_ok,
            "{result:?}"
        );

        let requests = server.await??;
        assert_eq!(requests.len(), 5);
        for pair in requests.windows(2) {
            let prev = pair[0]["input"].as_array().unwrap();
            let next = pair[1]["input"].as_array().unwrap();
            assert_eq!(&next[..prev.len()], prev.as_slice());
        }
        let find_output = |req_val: &serde_json::Value, call_id: &str| -> String {
            req_val["input"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["call_id"] == call_id && item["type"] == "function_call_output")
                .and_then(|item| item["output"].as_str())
                .unwrap()
                .to_owned()
        };
        let t2_out = find_output(&requests[2], "c2");
        assert!(
            t2_out.contains(
                "[pacing: 3 turns left with no edits applied — converge on minimal fix and verify]"
            ),
            "{t2_out}"
        );
        let t3_out = find_output(&requests[3], "c3");
        assert!(
            t3_out.contains(
                "[pacing: 2 turn(s) left; edit unverified — run focused contract verification before finishing]"
            ),
            "{t3_out}"
        );
        let t4_out = find_output(&requests[4], "c4");
        assert!(
            t4_out.contains(
                "[pacing: 1 turn(s) left; edit unverified — run focused contract verification before finishing]"
            ) && !t4_out.contains("Check outstanding requirements now"),
            "failed verify must keep unverified pacing active: {t4_out}"
        );

        // 3. Passing verification clears unverified pacing.
        let dir_ok = calc_repo()?;
        let (url_ok, server_ok) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","op":"replace","search":"a - b","replace":"a + b"}]}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "v1",
                    "verify",
                    json!({"command":"python3 -c 'import calc; assert calc.add(2, 3) == 5'"}),
                )],
                false,
            ),
            tool_reply(vec![message("Fixed and verified.")], false),
        ])
        .await?;
        let mut req_ok = hybrid_request(dir_ok.path(), &url_ok);
        req_ok.terminal_mode = true;
        req_ok.max_turns = Some(3);
        req_ok.model_id = Some("gpt-6.3-astra".into());
        let res_ok = run_harness_loop(req_ok, |_| {}).await?;
        assert!(
            res_ok.success && res_ok.verified && res_ok.apply_ok,
            "{res_ok:?}"
        );
        let reqs_ok = server_ok.await??;
        let v1_out = find_output(&reqs_ok[2], "v1");
        assert!(
            !v1_out.contains("edit unverified")
                && v1_out.contains("Check outstanding requirements now"),
            "passing verify should emit completion guidance: {v1_out}"
        );

        // 4. Timed-out verify appends narrow-scope hint; SIGTERM reports signal without timeout hint.
        #[cfg(unix)]
        {
            let outcome =
                run_prepared_verify(root, "sleep 10".into(), "sleep 10".into(), 1, true).await;
            assert!(!outcome.ok, "{}", outcome.text);
            assert!(
                outcome.text.starts_with("FAIL (timeout,")
                    && outcome.text.ends_with(
                        "[timed out — narrow test scope or pass -v to identify the slow test]"
                    ),
                "{}",
                outcome.text
            );

            let sig = run_prepared_verify(
                root,
                "kill -TERM $$".into(),
                "kill -TERM $$".into(),
                10,
                true,
            )
            .await;
            assert!(!sig.ok, "{}", sig.text);
            assert!(
                sig.text.starts_with("FAIL (signal,") && !sig.text.contains("[timed out"),
                "signal termination must not be mislabeled as timeout: {}",
                sig.text
            );
        }

        // 5. Compaction clears seen_reads so rereading compacted lines returns full source.
        let dir_c = tempdir()?;
        let big: String = (1..=120).map(|i| format!("line_{i:03} = {i}\n")).collect();
        fs::write(dir_c.path().join("big.py"), &big)?;
        let pad = "p".repeat(COMPACTION_THRESHOLD_CHARS + 5_000);
        let (url_c, server_c) = broker(vec![
            tool_reply(
                vec![fcall(
                    "r1",
                    "inspect",
                    json!({"op":"read","path":"big.py","start_line":1,"end_line":120}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "r2",
                    "inspect",
                    json!({"op":"read","path":"big.py","start_line":1,"end_line":120}),
                )],
                false,
            ),
            tool_reply(
                vec![message(&pad), fcall("r3", "inspect", json!({"op":"list"}))],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "r4",
                    "inspect",
                    json!({"op":"read","path":"big.py","start_line":1,"end_line":120}),
                )],
                false,
            ),
            tool_reply(vec![message("Done.")], false),
        ])
        .await?;
        let mut req_c = hybrid_request(dir_c.path(), &url_c);
        req_c.terminal_mode = true;
        req_c.max_turns = Some(5);
        req_c.model_id = Some("gpt-6.3-astra".into());
        let res_c = run_harness_loop(req_c, |_| {}).await?;
        assert!(
            res_c.success && !res_c.compaction_events.is_empty(),
            "{res_c:?}"
        );
        let reqs_c = server_c.await??;
        let r2_out = find_output(&reqs_c[2], "r2");
        assert!(r2_out.contains("already shown unchanged"), "{r2_out}");
        let r4_out = find_output(&reqs_c[4], "r4");
        assert!(
            r4_out.contains("1| line_001 = 1") && !r4_out.contains("already shown unchanged"),
            "compacted read must be re-served in full: {r4_out}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn late_repair_reserve_pacing_and_invalid_line_range_hint() -> Result<()> {
        use serde_json::json;
        let dir = calc_repo()?;
        let root = &fs::canonicalize(dir.path())?;

        // 1. start_line > end_line appends actionable insertion hint and rejects atomically.
        let before = fs::read_to_string(root.join("calc.py"))?;
        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut result = HarnessRunResult::default();
        let (err_msg, ok) = tool_edit(
            root,
            &json!({"edits":[
                {"path":"calc.py","op":"replace","search":"a - b","replace":"a + b"},
                {"path":"calc.py","op":"replace","start_line":2,"end_line":1,"replace":"# inserted"}
            ]}),
            &mut txn,
            &mut state,
            &mut result,
            None,
        )
        .await;
        assert!(!ok, "{err_msg}");
        assert!(
            err_msg.contains("To insert before line 2 without deleting it, use search/replace or start_line=2, end_line=2 keeping line 2 in replace."),
            "missing insertion hint: {err_msg}"
        );
        assert!(
            err_msg.contains("No edits were applied (the batch is atomic)."),
            "{err_msg}"
        );
        assert_eq!(fs::read_to_string(root.join("calc.py"))?, before);

        // 2. turns_left == 4 in max_turns >= 12 emits late repair reserve pacing when unverified / 0 edits.
        let mut replies = Vec::new();
        for i in 1..=8 {
            replies.push(tool_reply(
                vec![fcall(&format!("i{i}"), "inspect", json!({"op":"list"}))],
                false,
            ));
        }
        replies.push(tool_reply(vec![message("Done.")], false));
        // Turn 10 responds after 0-edit NUDGE.
        replies.push(tool_reply(vec![message("Done after nudge.")], false));
        let (url, server) = broker(replies).await?;
        let mut req = hybrid_request(root, &url);
        req.terminal_mode = true;
        req.max_turns = Some(12);
        req.model_id = Some("gpt-6.2-astra".into());
        let res = run_harness_loop(req, |_| {}).await?;
        assert!(res.success, "{res:?}");
        let reqs = server.await??;
        // Turn 8 has turns_left == 4 (12 - 8), and output is visible in reqs[8].
        let t8_out = reqs[8]["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["call_id"] == "i8" && item["type"] == "function_call_output")
            .and_then(|item| item["output"].as_str())
            .unwrap();
        assert!(
            t8_out.contains(
                "[pacing: 4 turns left — converge on runnable deliverable and decisive check so you keep repair headroom]"
            ),
            "missing turns_left==4 pacing hint: {t8_out}"
        );
        Ok(())
    }

    #[test]
    fn v12_pillar1_compact_failure_all_nine_runners_prelude_and_cjk_byte_cap() {
        let tail_noise: String = (1..=115)
            .map(|i| format!("neutral log line {i}\n"))
            .collect();

        let fixtures: &[(&str, &[&str])] = &[
            (
                "pytest",
                &[
                    ">       assert add(1, 2) == 4",
                    "E       AssertionError: assert 3 == 4",
                    "tests/test_math.py:17: AssertionError",
                ],
            ),
            (
                "unittest",
                &[
                    "FAIL: test_add (tests.test_math.MathTest)",
                    "Traceback (most recent call last):",
                    "  File \"tests/test_math.py\", line 17, in test_add",
                    "    self.assertEqual(add(1, 2), 4)",
                    "AssertionError: 3 != 4",
                ],
            ),
            (
                "vitest",
                &[
                    "FAIL  src/math.test.ts > math > adds",
                    "AssertionError: expected 3 to be 4",
                    "- Expected",
                    "+ Received",
                    " ❯ src/math.test.ts:12:5",
                ],
            ),
            (
                "jest",
                &[
                    "● math › adds",
                    "  expect(received).toBe(expected)",
                    "  Expected: 4",
                    "  Received: 3",
                    "    at Object.x (src/math.test.js:12:5)",
                ],
            ),
            (
                "go_test",
                &[
                    "--- FAIL: TestAdd (0.00s)",
                    "    math_test.go:7: mismatch: got 3 want 4",
                ],
            ),
            (
                "cargo_test",
                &[
                    "thread 'tests::test_add' panicked at src/lib.rs:12:9:",
                    "assertion `left == right` failed",
                    "  left: 3",
                    " right: 4",
                ],
            ),
            (
                "gcc",
                &[
                    "main.c:9:2: error: 'missing_var' undeclared",
                    "    int y = missing_var + 1;",
                    "            ^~~~~~~~~~~",
                ],
            ),
            (
                "rustc",
                &[
                    "error[E0308]: mismatched types",
                    " --> src/lib.rs:7:2",
                    "  | expected `i32`, found `&str`",
                ],
            ),
            ("tsc", &["src/x.ts(7,2): error TS2322: Type 'string' is not assignable to type 'number'."]),
        ];

        for (name, block) in fixtures {
            let log = format!("opening neutral line\n{}\n{tail_noise}", block.join("\n"));
            for (max_lines, max_bytes) in [(60, 6_000), (100, 12_000)] {
                let compacted = compact_failure(&log, max_lines, max_bytes);
                assert!(
                    compacted.len() <= max_bytes,
                    "{name} exceeded {max_bytes} bytes: {}",
                    compacted.len()
                );
                for &expected in *block {
                    assert!(
                        compacted.contains(expected.trim()),
                        "{name} ({max_bytes}B) lost `{expected}`:\n{compacted}"
                    );
                }
            }
            let diag = compact_diagnostic(&log);
            assert!(
                diag.contains(block[0].trim()),
                "{name} compact_diagnostic lost first signal:\n{diag}"
            );
        }

        // 100-line FAILED prelude followed by traceback + frame + assertion + 15 neutral lines.
        let mut prelude_log = String::new();
        for i in 0..100 {
            let _ = writeln!(
                prelude_log,
                "FAILED tests/test_prelude_{i:03}.py::test_case"
            );
        }
        prelude_log.push_str("Traceback (most recent call last):\n");
        prelude_log.push_str("  File \"src/core.py\", line 88, in compute\n");
        prelude_log.push_str("AssertionError: root invariant violated\n");
        for i in 0..15 {
            let _ = writeln!(prelude_log, "trailing neutral line {i}");
        }
        let compacted_prelude = compact_failure(&prelude_log, 60, 6_000);
        assert!(compacted_prelude.len() <= 6_000);
        for needle in [
            "Traceback (most recent call last):",
            "File \"src/core.py\", line 88, in compute",
            "AssertionError: root invariant violated",
        ] {
            assert!(
                compacted_prelude.contains(needle),
                "100-line FAILED prelude dropped `{needle}`:\n{compacted_prelude}"
            );
        }

        // 15 x 300-char CJK lines (13,500+ raw UTF-8 bytes) must stay strictly <= 6,000 bytes.
        let cjk_line = "界".repeat(300);
        let cjk_log = (0..15)
            .map(|i| format!("L{i}:{cjk_line}"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(cjk_log.len() > 13_000);
        let cjk_6k = compact_failure(&cjk_log, 60, 6_000);
        assert!(
            cjk_6k.len() <= 6_000,
            "CJK output exceeded 6000 bytes: {}",
            cjk_6k.len()
        );
        let cjk_12k = compact_failure(&cjk_log, 100, 12_000);
        assert!(
            cjk_12k.len() <= 12_000,
            "CJK output exceeded 12000 bytes: {}",
            cjk_12k.len()
        );

        // Fallback head when nothing matches + short output unchanged.
        let neutral_only: String = (0..120).map(|i| format!("plain step {i}\n")).collect();
        let fallback = compact_failure(&neutral_only, 60, 6_000);
        assert!(
            fallback.contains("plain step 0") && fallback.contains("plain step 119"),
            "fallback head/tail missing:\n{fallback}"
        );
        let short = "line 1\nline 2  \n\n";
        assert_eq!(
            compact_failure(short, 60, 6_000),
            short,
            "short failure output must remain byte-for-byte unchanged including trailing whitespace"
        );
    }

    #[tokio::test]
    async fn v12_review_p1_1_zero_tests_linter_and_compound_output_regression() -> Result<()> {
        use serde_json::json;

        // 1. `pytest && mypy`: linter line `Found 0 errors in 1 file` must NOT cause `zero_tests = true`.
        let compound_mypy = "1 passed in 0.04s\nFound 0 errors in 1 file\n";
        let sum = parse_verify_summary(compound_mypy).expect("pytest summary must be detected");
        assert_eq!(sum.passed, 1);
        assert_eq!(sum.failed, 0);
        assert!(
            !sum.zero_tests,
            "linter output must not flip zero_tests: {sum:?}"
        );

        // 2. Standalone linter/compiler output (`Found 0 errors in 1 file`, `0 errors in 0.02s`) is NOT a test-runner summary.
        assert!(
            parse_verify_summary("Found 0 errors in 1 file\n").is_none(),
            "mypy/ruff summary must not be misparsed as pytest"
        );
        assert!(
            parse_verify_summary("0 errors in 0.02s\n").is_none(),
            "standalone `0 errors in 0.02s` must not be misparsed as pytest"
        );
        assert!(parse_verify_summary("Success: no issues found in 3 source files\n").is_none());

        // 2b. Bare `0 passed` and `0 passed, 3 skipped` must set `zero_tests = true`;
        //     bare `10 passed` must parse as `passed = 10, zero_tests = false`.
        let bare_zero = parse_verify_summary("0 passed\n").expect("bare 0 passed");
        assert!(bare_zero.zero_tests && bare_zero.passed == 0 && bare_zero.tag == "0 passed");

        let bare_zero_skip =
            parse_verify_summary("0 passed, 3 skipped\n").expect("bare 0 passed, 3 skipped");
        assert!(
            bare_zero_skip.zero_tests
                && bare_zero_skip.passed == 0
                && bare_zero_skip.skipped == 3
                && bare_zero_skip.tag == "0 passed, 3 skipped"
        );

        let bare_ten = parse_verify_summary("10 passed\n").expect("bare 10 passed");
        assert_eq!(bare_ten.passed, 10);
        assert!(
            !bare_ten.zero_tests,
            "`10 passed` must not match `0 passed`: {bare_ten:?}"
        );

        // Compound with positive pass + bare `0 passed` keeps `zero_tests = false`.
        let compound_pos_and_zero =
            parse_verify_summary("10 passed\n0 passed\n").expect("compound bare summaries");
        assert_eq!(compound_pos_and_zero.passed, 10);
        assert!(!compound_pos_and_zero.zero_tests);

        // 3. Compound test runs where ANY recognized test runner passes > 0 must have zero_tests = false.
        let compound_two_pytest =
            "=== 2 passed in 0.03s ===\ncollected 0 items\n=== no tests ran in 0.01s ===\n";
        let sum_multi =
            parse_verify_summary(compound_two_pytest).expect("aggregated pytest summary");
        assert_eq!(sum_multi.passed, 2);
        assert!(!sum_multi.zero_tests, "{sum_multi:?}");

        // 4. Genuine 0-passed test-runner summaries MUST still set zero_tests = true.
        let skipped_only = parse_verify_summary("=== 0 passed, 5 skipped in 0.02s ===")
            .expect("0 passed, 5 skipped");
        assert!(skipped_only.zero_tests && skipped_only.passed == 0 && skipped_only.skipped == 5);

        let all_skipped =
            parse_verify_summary("=== 5 skipped in 0.02s ===").expect("5 skipped only");
        assert!(all_skipped.zero_tests && all_skipped.passed == 0 && all_skipped.skipped == 5);

        let no_tests = parse_verify_summary("=== no tests ran in 0.01s ===").expect("no tests ran");
        assert!(no_tests.zero_tests && no_tests.passed == 0);

        let vitest_skipped =
            parse_verify_summary(" Tests  5 skipped (5)").expect("vitest 5 skipped");
        assert!(vitest_skipped.zero_tests && vitest_skipped.passed == 0);

        // 5. End-to-end run_hybrid: `1 passed in 0.04s\nFound 0 errors in 1 file` must NOT trigger pre-completion gate.
        let dir = calc_repo()?;
        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","search":"a - b","replace":"a + b"}]}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "v1",
                    "verify",
                    json!({"command":"printf '1 passed in 0.04s\\nFound 0 errors in 1 file\\n'"}),
                )],
                false,
            ),
            tool_reply(vec![message("Done.")], false),
        ])
        .await?;
        let mut req = hybrid_request(dir.path(), &url);
        req.terminal_mode = true;
        req.max_turns = Some(8);
        let run = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(
            requests.len(),
            3,
            "compound pytest+mypy pass must not trigger false-positive pre-completion gate"
        );
        assert!(run.success && run.verified);
        Ok(())
    }

    #[tokio::test]
    async fn v12_pillar1_exit0_anomaly_truncation_marker_and_verify_summary_headers() -> Result<()>
    {
        // 1. Omitted-middle anomaly scan excludes PASSED and `10 passed`, surfaces true anomalies (<= 12).
        let mut middle = String::new();
        for i in 1..=20 {
            let _ = writeln!(middle, "head line {i}");
        }
        middle.push_str("tests/test_err.py::test_assertion_error PASSED\n");
        middle.push_str("10 passed in 0.12s\n");
        middle.push_str("Traceback (most recent call last):\n");
        middle.push_str("AssertionError: hidden exit-0 failure\n");
        middle.push_str("FAILED tests/test_silent.py::test_case\n");
        middle.push_str("collected 0 items\n");
        middle.push_str("Ran 0 tests in 0.000s\n");
        middle.push_str("=== no tests ran in 0.01s ===\n");
        middle.push_str("0 passed, 2 skipped\n");
        for i in 1..=60 {
            let _ = writeln!(middle, "tail line {i}");
        }
        let pass_out = bounded_pass_output(&middle, 15, 35, 5_000);
        assert!(pass_out.len() <= 5_000, "len={}", pass_out.len());
        for needle in [
            "Traceback (most recent call last):",
            "AssertionError: hidden exit-0 failure",
            "FAILED tests/test_silent.py::test_case",
            "collected 0 items",
            "Ran 0 tests in 0.000s",
            "no tests ran",
            "0 passed, 2 skipped",
        ] {
            assert!(
                pass_out.contains(needle),
                "exit-0 anomaly `{needle}` lost:\n{pass_out}"
            );
        }
        assert!(
            !pass_out.contains("[anomaly L21]"),
            "PASSED line must be excluded from anomalies:\n{pass_out}"
        );
        assert!(
            !pass_out.contains("[anomaly L22]"),
            "`10 passed` must not false-match `0 passed`:\n{pass_out}"
        );

        // 2. Single oversized line appends explicit truncation marker.
        let huge_line = "x".repeat(15_000);
        let clipped_single = bounded_pass_output(&huge_line, 15, 35, 5_000);
        assert!(
            clipped_single.contains("... [line truncated]") && clipped_single.len() <= 5_000,
            "{clipped_single}"
        );

        // 3. Test runner summary parser covers pytest, unittest, vitest, jest, go test, cargo test.
        let pytest = parse_verify_summary("=== 12 passed, 1 skipped, 40 deselected in 0.42s ===")
            .expect("pytest summary");
        assert_eq!(pytest.tag, "12 passed, 0 failed, 1 skipped, 40 deselected");
        assert!(!pytest.zero_tests && pytest.deselected == 40);

        let pytest_zero =
            parse_verify_summary("collected 0 items\n\n=== no tests ran in 0.01s ===")
                .expect("pytest zero");
        assert_eq!(pytest_zero.tag, "0 passed");
        assert!(pytest_zero.zero_tests);

        let unittest_ok =
            parse_verify_summary("....\n---\nRan 4 tests in 0.002s\n\nOK (skipped=1)")
                .expect("unittest summary");
        assert_eq!(unittest_ok.tag, "3 passed, 0 failed, 1 skipped");
        assert!(!unittest_ok.zero_tests);

        let unittest_zero =
            parse_verify_summary("Ran 0 tests in 0.000s\n\nOK").expect("unittest 0");
        assert!(unittest_zero.zero_tests && unittest_zero.tag == "0 passed");

        let vitest = parse_verify_summary(" Tests  9 passed | 1 skipped (10)").expect("vitest");
        assert_eq!(vitest.tag, "9 passed, 0 failed, 1 skipped");

        let jest =
            parse_verify_summary("Tests:       2 skipped, 8 passed, 10 total").expect("jest");
        assert_eq!(jest.tag, "8 passed, 0 failed, 2 skipped");

        let go_ok = parse_verify_summary(
            "--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\nPASS\nok  \tpkg/a\t0.002s",
        )
        .expect("go test");
        assert_eq!(go_ok.tag, "2 passed, 0 failed");
        let go_zero = parse_verify_summary("?   \tpkg/empty\t[no test files]").expect("go zero");
        assert!(go_zero.zero_tests && go_zero.tag == "0 passed");

        let cargo = parse_verify_summary(
            "test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 40 filtered out; finished in 0.05s\n\
             test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
        )
        .expect("cargo test");
        assert_eq!(cargo.tag, "12 passed, 0 failed, 1 skipped, 40 deselected");
        assert!(!cargo.zero_tests && cargo.deselected == 40);

        // 4. Live run_prepared_verify surfaces `[verify-summary: ...]` in PASS header.
        let dir = tempdir()?;
        let outcome = run_prepared_verify(
            dir.path(),
            "echo '=== 12 passed, 1 skipped, 40 deselected in 0.42s ==='".into(),
            "echo '=== 12 passed, 1 skipped, 40 deselected in 0.42s ==='".into(),
            10,
            true,
        )
        .await;
        assert!(outcome.ok);
        assert!(
            outcome.text.starts_with("PASS (exit 0, ")
                && outcome
                    .text
                    .contains("[verify-summary: 12 passed, 0 failed, 1 skipped, 40 deselected]"),
            "{}",
            outcome.text
        );
        Ok(())
    }

    #[tokio::test]
    async fn v12_pillar2_semantic_verified_hard_gate_and_filtered_loop_hints() -> Result<()> {
        use serde_json::json;

        // 1. Pure VCS/dir status command classifier.
        for pure in [
            "git status",
            "git status --short && git diff --stat",
            "git -C sub log -n 5; git show HEAD",
            "git branch --show-current || git rev-parse HEAD",
            "git ls-files && ls -la && pwd",
            "ll; tree src; which python3 && command -v git",
            "cd sub && git status",
        ] {
            assert!(
                is_pure_vcs_or_dir_status_command(pure),
                "expected pure status: `{pure}`"
            );
        }
        for substantive in [
            "cat calc.py",
            "python3 -c 'print(1)'",
            "pytest -q",
            "cargo test",
            "go test ./...",
            "./run_check.sh",
            "git status && pytest -q",
            "git log -1 --format=%s | grep initial",
            "git branch -d old-branch",
        ] {
            assert!(
                !is_pure_vcs_or_dir_status_command(substantive),
                "expected substantive command: `{substantive}`"
            );
        }

        // 2. Pure status commands must NOT overwrite state.verified or last_exec_verify_ok_turn;
        //    failed prepare clears stale state.verified.
        let dir = calc_repo()?;
        let root = dir.path();
        let mut state = HybridState {
            terminal_mode: true,
            ..Default::default()
        };
        let mut res = HarnessRunResult::default();
        let (_, ok) = tool_verify(
            root,
            &json!({"command":"ls && pwd"}),
            1,
            &mut state,
            &mut res,
            &|_| {},
        )
        .await;
        assert!(ok && !state.verified && state.last_exec_verify_ok_turn.is_none());

        let (_, ok) = tool_verify(
            root,
            &json!({"command":"python3 -c 'print(1)'"}),
            2,
            &mut state,
            &mut res,
            &|_| {},
        )
        .await;
        assert!(ok && state.verified && state.last_exec_verify_ok_turn == Some(2));

        // Failing pure status (`which`) must not erase prior substantive verification.
        let (_, ok) = tool_verify(
            root,
            &json!({"command":"which __rw_nonexistent_bin_999__"}),
            3,
            &mut state,
            &mut res,
            &|_| {},
        )
        .await;
        assert!(!ok && state.verified && state.last_exec_verify_ok_turn == Some(2));

        // Empty-command prepare error must clear stale state.verified.
        let (_, ok) = tool_verify(
            root,
            &json!({"command":""}),
            4,
            &mut state,
            &mut res,
            &|_| {},
        )
        .await;
        assert!(!ok && !state.verified);

        // 3. Hard pre-completion gate: fires ONCE on unverified edit (even after `git status`),
        //    strictly append-only, and never fires a second time.
        let dir_gate = calc_repo()?;
        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","search":"a - b","replace":"a + b"}]}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall("s1", "verify", json!({"command":"ls && pwd"}))],
                false,
            ),
            // Model tries to stop without any substantive check -> gate fires!
            tool_reply(vec![message("Done prematurely.")], false),
            // Model tries to stop again without verifying -> gate capped at 1, stops cleanly.
            tool_reply(vec![message("Still stopping.")], false),
        ])
        .await?;
        let mut req = hybrid_request(dir_gate.path(), &url);
        req.terminal_mode = true;
        req.max_turns = Some(8);
        let run = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 4, "gate must fire at most once");
        assert!(!run.verified && run.apply_ok);
        for pair in requests.windows(2) {
            let prev = pair[0]["input"].as_array().unwrap();
            let next = pair[1]["input"].as_array().unwrap();
            assert_eq!(&next[..prev.len()], prev.as_slice(), "must be append-only");
        }
        let gate_item = requests[3]["input"].as_array().unwrap().last().unwrap();
        let gate_text = gate_item["content"][0]["text"].as_str().unwrap();
        assert!(
            gate_text.contains("Pre-completion check:")
                && gate_text.contains("calc.py")
                && gate_text.contains("no passing substantive verification"),
            "{gate_text}"
        );

        // 4. Hard pre-completion gate fires on zero-test exit-0 (`collected 0 items`).
        let dir_zero = calc_repo()?;
        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","search":"a - b","replace":"a + b"}]}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "v0",
                    "verify",
                    json!({"command":"echo 'collected 0 items' && echo '=== no tests ran in 0.01s ==='"}),
                )],
                false,
            ),
            tool_reply(vec![message("Tests exited 0.")], false),
            tool_reply(
                vec![fcall(
                    "v1",
                    "verify",
                    json!({"command":"echo '=== 2 passed in 0.01s ==='"}),
                )],
                false,
            ),
            tool_reply(vec![message("Verified for real.")], false),
        ])
        .await?;
        let mut req = hybrid_request(dir_zero.path(), &url);
        req.terminal_mode = true;
        req.max_turns = Some(8);
        let run = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(requests.len(), 5);
        assert!(run.verified);
        let zero_gate = requests[3]["input"].as_array().unwrap().last().unwrap()["content"][0]
            ["text"]
            .as_str()
            .unwrap();
        assert!(
            zero_gate.contains("0 passing tests") && zero_gate.contains("calc.py"),
            "{zero_gate}"
        );

        // 5. Zero-FP check (no gate when unfiltered check passes even without prior failure),
        //    plus filtered-subset hint (once) and repeat-failure loop hint (even with reordered JSON).
        let dir_hints = calc_repo()?;
        let (url, server) = broker(vec![
            tool_reply(
                vec![fcall(
                    "e1",
                    "edit",
                    json!({"edits":[{"path":"calc.py","search":"a - b","replace":"a + b"}]}),
                )],
                false,
            ),
            // Filtered check passes with turns_left >= 3 -> emits filtered hint once.
            tool_reply(
                vec![fcall(
                    "vf1",
                    "verify",
                    json!({"command":"echo '=== 1 passed, 10 deselected in 0.01s ==='"}),
                )],
                false,
            ),
            // Second filtered check -> hint must NOT emit a second time.
            tool_reply(
                vec![fcall(
                    "vf2",
                    "verify",
                    json!({"command":"echo '=== 1 passed, 10 deselected in 0.01s ==='"}),
                )],
                false,
            ),
            // Repeat failing inspect call with reordered JSON keys -> loop hint on 2nd failure.
            tool_reply(
                vec![fcall(
                    "r1",
                    "inspect",
                    json!({"op":"read","path":"no_such_file.py"}),
                )],
                false,
            ),
            tool_reply(
                vec![fcall(
                    "r2",
                    "inspect",
                    json!({"path":"no_such_file.py","op":"read"}),
                )],
                false,
            ),
            // Unfiltered pass -> clears filtered flag, clean exit with 0 gate trigger.
            tool_reply(
                vec![fcall(
                    "v_full",
                    "verify",
                    json!({"command":"echo '=== 11 passed in 0.02s ==='"}),
                )],
                false,
            ),
            tool_reply(vec![message("All good.")], false),
        ])
        .await?;
        let mut req = hybrid_request(dir_hints.path(), &url);
        req.terminal_mode = true;
        req.max_turns = Some(12);
        let run = run_harness_loop(req, |_| {}).await?;
        let requests = server.await??;
        assert_eq!(
            requests.len(),
            7,
            "zero-FP: clean pass must not trigger gate"
        );
        assert!(run.verified);
        let output_of = |req_idx: usize, cid: &str| -> String {
            requests[req_idx]["input"]
                .as_array()
                .unwrap()
                .iter()
                .find(|it| it["type"] == "function_call_output" && it["call_id"] == cid)
                .unwrap()["output"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let vf1_out = output_of(2, "vf1");
        let vf2_out = output_of(3, "vf2");
        let r1_out = output_of(4, "r1");
        let r2_out = output_of(5, "r2");
        assert!(
            vf1_out.contains("[check: only a filtered test subset passed since your last edit"),
            "{vf1_out}"
        );
        assert!(
            !vf2_out.contains("[check: only a filtered test subset passed"),
            "filtered hint must emit at most once: {vf2_out}"
        );
        assert!(
            !r1_out.contains("[loop: identical failing call repeated"),
            "{r1_out}"
        );
        assert!(
            r2_out.contains("[loop: identical failing call repeated — change strategy"),
            "{r2_out}"
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn v12_pillar4_edit_recovery_short_write_rollback_and_python_syntax_context() -> Result<()>
    {
        use serde_json::json;
        use std::os::unix::fs::PermissionsExt;

        struct RestoreDirMode(PathBuf);
        impl Drop for RestoreDirMode {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
            }
        }

        // 1. Short-write during read-only-parent in-place fallback triggers rollback cleanly.
        let dir = tempdir()?;
        let root = fs::canonicalize(dir.path())?;
        let target = root.join("app.txt");
        let original = "original line 1\noriginal line 2\n";
        fs::write(&target, original)?;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644))?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o555))?;
        let _restore = RestoreDirMode(root.clone());

        let mut cp = Checkpoint::stage(
            &root,
            vec![(
                "app.txt".into(),
                Some(original.into()),
                Some("updated content that gets truncated mid-write\n".into()),
            )],
        )
        .await?;
        let err = cp
            .apply_with_in_place_writer(&root, |p, bytes| {
                // Simulate a partial short write before failing with WriteZero.
                fs::write(p, &bytes[..7])?;
                Err(std::io::Error::new(
                    ErrorKind::WriteZero,
                    "simulated short write",
                ))
            })
            .await
            .unwrap_err();
        assert!(err.to_string().contains("simulated short write"));
        assert_eq!(
            cp.applied, 1,
            "in-place attempt must be recorded before failing"
        );
        assert!(cp.edits[0].in_place_attempted);
        assert_eq!(fs::read_to_string(&target)?, "updated");

        let rb = cp.finish(&root, true).await;
        assert!(rb.is_ok(), "short write must roll back cleanly: {rb:?}");
        assert_eq!(
            format_rollback_outcome(rb),
            "All edits in this batch were rolled back cleanly."
        );
        assert_eq!(fs::read_to_string(&target)?, original);
        assert_eq!(fs::metadata(&target)?.permissions().mode() & 0o777, 0o644);

        // 2. Unconfirmed external tampering during rollback retains backup and NEVER claims clean rollback.
        let mut cp2 = Checkpoint::stage(
            &root,
            vec![(
                "app.txt".into(),
                Some(original.into()),
                Some("new text\n".into()),
            )],
        )
        .await?;
        let backup_id = cp2.backup_id.clone();
        let _ = cp2
            .apply_with_in_place_writer(&root, |p, _bytes| {
                fs::write(p, b"unrelated external bytes")?;
                Err(std::io::Error::other("io failure"))
            })
            .await
            .unwrap_err();
        let rb2 = cp2.finish(&root, true).await;
        assert!(
            rb2.is_err(),
            "unconfirmed partial bytes must refuse overwrite"
        );
        let status2 = format_rollback_outcome(rb2);
        assert!(
            status2.contains("Rollback FAILED (recovery backup retained)")
                && !status2.contains("rolled back cleanly"),
            "{status2}"
        );
        let retained = fs_utils::read_file_from_backup(&backup_id, Path::new("app.txt")).await?;
        assert_eq!(retained, original);
        let _ = fs_utils::delete_backup(&backup_id).await;
        drop(_restore);

        // 3. Patch-engine ambiguity details & multi-edit staged-vs-disk labels.
        let ed_dir = tempdir()?;
        let ed_root = &fs::canonicalize(ed_dir.path())?;
        fs::write(
            ed_root.join("dup.py"),
            "def f():\n    x = 1\n    return x\n\ndef g():\n    x = 1\n    return x\n",
        )?;
        let mut txn = Transaction::default();
        let mut state = HybridState::default();
        let mut res = HarnessRunResult::default();
        // Indentation-normalized ambiguity (different indent so exact fails, patch engine reports lines [2, 6]).
        let (amb_out, ok) = tool_edit(
            ed_root,
            &json!({"edits":[{"path":"dup.py","search":"  x = 1\n  return x","replace":"    x = 2\n    return x"}]}),
            &mut txn,
            &mut state,
            &mut res,
            None,
        )
        .await;
        assert!(
            !ok && amb_out.contains("Ambiguous indentation-normalized match")
                && amb_out.contains("[2, 6]"),
            "{amb_out}"
        );

        // Multi-edit batch: edit 1 modifies dup.py provisionally, edit 2 misses on dup.py ->
        // must label Staged lines (uncommitted provisional buffer): AND Current lines on disk:.
        let (staged_out, ok) = tool_edit(
            ed_root,
            &json!({"edits":[
                {"path":"dup.py","search":"def f():","replace":"def f_renamed():"},
                {"path":"dup.py","search":"def f_renamed():\n    missing_line()","replace":"x","start_line":1}
            ]}),
            &mut txn,
            &mut state,
            &mut res,
            None,
        )
        .await;
        assert!(
            !ok && staged_out.contains("Staged lines (uncommitted provisional buffer):")
                && staged_out.contains("1| def f_renamed():")
                && staged_out.contains("Current lines on disk:")
                && staged_out.contains("1| def f():"),
            "{staged_out}"
        );

        // 4. Python syntax interpreter alignment (pytest shebang > .venv > system) + terminal rollback snippet.
        let py_dir = tempdir()?;
        let py_root = fs::canonicalize(py_dir.path())?;
        let bin_dir = py_root.join("bin");
        fs::create_dir_all(&bin_dir)?;
        let custom_py = bin_dir.join("python3.12");
        fs::write(&custom_py, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&custom_py, fs::Permissions::from_mode(0o755))?;
        let fake_pytest = bin_dir.join("pytest");
        fs::write(&fake_pytest, format!("#!{}\n", custom_py.display()))?;
        fs::set_permissions(&fake_pytest, fs::Permissions::from_mode(0o755))?;
        fs::create_dir_all(py_root.join(".venv/bin"))?;
        let venv_py = py_root.join(".venv/bin/python");
        fs::write(&venv_py, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&venv_py, fs::Permissions::from_mode(0o755))?;
        let resolved =
            resolve_python_syntax_interpreter(&py_root, bin_dir.as_os_str()).expect("resolved py");
        assert_eq!(
            resolved, custom_py,
            "must prefer pytest shebang like Test Python"
        );
        let resolved_venv =
            resolve_python_syntax_interpreter(&py_root, std::ffi::OsStr::new("")).expect("venv py");
        assert_eq!(resolved_venv, venv_py, "must fall back to .venv/bin/python");

        if has_python() {
            let syn_dir = tempdir()?;
            let syn_root = &fs::canonicalize(syn_dir.path())?;
            fs::write(
                syn_root.join("calc.py"),
                "def alpha():\n    return 1\n\ndef beta():\n    return 2\n",
            )?;
            let mut stxn = Transaction::default();
            let mut sstate = HybridState {
                terminal_mode: true,
                ..Default::default()
            };
            let mut sres = HarnessRunResult::default();
            let (syn_err, ok) = tool_edit(
                syn_root,
                &json!({"edits":[{"path":"calc.py","search":"def beta():","replace":"def beta(:"}]}),
                &mut stxn,
                &mut sstate,
                &mut sres,
                None,
            )
            .await;
            assert!(
                !ok && syn_err.contains("Syntax: ERROR (syntax_error)")
                    && syn_err.contains("Proposed lines (calc.py")
                    && syn_err.contains("4| def beta(:")
                    && syn_err.contains("Original anchor lines on disk (calc.py")
                    && syn_err.contains("4| def beta():")
                    && syn_err.contains("All edits in this batch were rolled back cleanly."),
                "{syn_err}"
            );
            assert_eq!(
                fs::read_to_string(syn_root.join("calc.py"))?,
                "def alpha():\n    return 1\n\ndef beta():\n    return 2\n"
            );
        }
        Ok(())
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum DecodedSearchTuple {
        Row {
            path: String,
            line: usize,
            sep: char,
            text: String,
        },
        ClippedRaw(String),
        Break,
    }

    fn decode_rendered_search_body(
        body: &str,
        ambiguous_paths: &[&str],
    ) -> Vec<DecodedSearchTuple> {
        let mut decoded = Vec::new();
        let mut current_file: Option<&str> = None;
        for line in body.lines() {
            if line == "--" {
                decoded.push(DecodedSearchTuple::Break);
                continue;
            }
            if let Some(path) = line.strip_prefix("FILE ").filter(|p| {
                is_groupable_search_path(p) && p.chars().count() < SEARCH_LINE_MAX_CHARS - 3
            }) {
                current_file = Some(path);
                continue;
            }
            if let Some(path) = current_file {
                if looks_like_grouped_search_row(line) {
                    let bytes = line.as_bytes();
                    let digit_end = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
                    let line_no: usize = line[..digit_end].parse().expect("valid grouped line no");
                    let sep = bytes[digit_end] as char;
                    let text = line[digit_end + 2..].to_owned();
                    decoded.push(DecodedSearchTuple::Row {
                        path: path.to_owned(),
                        line: line_no,
                        sep,
                        text,
                    });
                    continue;
                }
            }
            current_file = None;
            if let Some(row) = parse_ungrouped_search_row(line, ambiguous_paths) {
                decoded.push(row);
            } else {
                decoded.push(DecodedSearchTuple::ClippedRaw(line.to_owned()));
            }
        }
        decoded
    }

    fn parse_ungrouped_search_row(
        line: &str,
        ambiguous_paths: &[&str],
    ) -> Option<DecodedSearchTuple> {
        // Check known ambiguous paths (containing colons or spaces) longest-first.
        let mut sorted_ambiguous: Vec<&str> = ambiguous_paths.to_vec();
        sorted_ambiguous.sort_by_key(|p| std::cmp::Reverse(p.len()));
        for path in sorted_ambiguous {
            if let Some(rest) = line.strip_prefix(path) {
                if let Some((line_no, sep, text)) = parse_sep_line_sep_text(rest) {
                    return Some(DecodedSearchTuple::Row {
                        path: path.to_owned(),
                        line: line_no,
                        sep,
                        text,
                    });
                }
            }
        }
        // Standard path without `:` or spaces: find `{sep}{digits}{sep} `.
        for (idx, ch) in line.char_indices() {
            if idx == 0 || (ch != ':' && ch != '-') {
                continue;
            }
            if let Some((line_no, sep, text)) = parse_sep_line_sep_text(&line[idx..]) {
                return Some(DecodedSearchTuple::Row {
                    path: line[..idx].to_owned(),
                    line: line_no,
                    sep,
                    text,
                });
            }
        }
        None
    }

    fn parse_sep_line_sep_text(rest: &str) -> Option<(usize, char, String)> {
        let bytes = rest.as_bytes();
        let sep = match *bytes.first()? {
            b':' => ':',
            b'-' => '-',
            _ => return None,
        };
        let digits_start = 1;
        let digits_len = bytes[digits_start..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if digits_len == 0 {
            return None;
        }
        let sep2_idx = digits_start + digits_len;
        if bytes.get(sep2_idx) != Some(&(sep as u8)) || bytes.get(sep2_idx + 1) != Some(&b' ') {
            return None;
        }
        let line_no: usize = rest[digits_start..sep2_idx].parse().ok()?;
        Some((line_no, sep, rest[sep2_idx + 2..].to_owned()))
    }

    #[test]
    fn inspect_search_groups_same_file_runs_losslessly_with_safe_fallbacks() -> Result<()> {
        use serde_json::json;

        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        fs::create_dir_all(root.join("pkg"))?;
        fs::create_dir_all(root.join("dir"))?;

        // 1. Multi-hit single file (`context = 0` AND `context > 0` with `--` hunk breaks),
        // including a >200-char line to prove exact 180-char clipping parity.
        let long_tail = "z".repeat(210);
        let alpha_lines = [
            "ctx_1".to_owned(),
            format!("ALPHA_HIT_2 {long_tail}"),
            "ctx_3".to_owned(),
            "ALPHA_HIT_4 short".to_owned(),
            "ctx_5".to_owned(),
            "ctx_6".to_owned(),
            "ctx_7".to_owned(),
            "ctx_8".to_owned(),
            "ctx_9".to_owned(),
            "ALPHA_HIT_10 far".to_owned(),
            "ctx_11".to_owned(),
            "ALPHA_HIT_12 end".to_owned(),
        ];
        fs::write(
            root.join("pkg/alpha.py"),
            format!("{}\n", alpha_lines.join("\n")),
        )?;

        let (out_c0, ok) = tool_inspect(
            root,
            &json!({"op":"search","path":"pkg/alpha.py","query":"ALPHA_HIT_","context":0}),
            false,
        );
        assert!(ok, "{out_c0}");
        let expected_line2_ungrouped =
            clip(&format!("pkg/alpha.py:2: ALPHA_HIT_2 {long_tail}"), 180);
        let expected_line2_text = expected_line2_ungrouped
            .strip_prefix("pkg/alpha.py:2: ")
            .expect("prefix unclipped");
        let expected_c0_body = format!(
            "FILE pkg/alpha.py\n2: {expected_line2_text}\n4: ALPHA_HIT_4 short\n10: ALPHA_HIT_10 far\n12: ALPHA_HIT_12 end"
        );
        assert_eq!(
            out_c0,
            format!(
                "SEARCH regex \"ALPHA_HIT_\" in pkg/alpha.py: 4 match(es) in 1 file(s)\n{expected_c0_body}"
            )
        );
        let ungrouped_c0_body = [
            expected_line2_ungrouped.clone(),
            "pkg/alpha.py:4: ALPHA_HIT_4 short".to_owned(),
            "pkg/alpha.py:10: ALPHA_HIT_10 far".to_owned(),
            "pkg/alpha.py:12: ALPHA_HIT_12 end".to_owned(),
        ]
        .join("\n");
        assert!(
            expected_c0_body.len() < ungrouped_c0_body.len(),
            "grouping must save bytes: {} vs {}",
            expected_c0_body.len(),
            ungrouped_c0_body.len()
        );
        assert_eq!(
            decode_rendered_search_body(&expected_c0_body, &[]),
            vec![
                DecodedSearchTuple::Row {
                    path: "pkg/alpha.py".into(),
                    line: 2,
                    sep: ':',
                    text: expected_line2_text.to_owned(),
                },
                DecodedSearchTuple::Row {
                    path: "pkg/alpha.py".into(),
                    line: 4,
                    sep: ':',
                    text: "ALPHA_HIT_4 short".into(),
                },
                DecodedSearchTuple::Row {
                    path: "pkg/alpha.py".into(),
                    line: 10,
                    sep: ':',
                    text: "ALPHA_HIT_10 far".into(),
                },
                DecodedSearchTuple::Row {
                    path: "pkg/alpha.py".into(),
                    line: 12,
                    sep: ':',
                    text: "ALPHA_HIT_12 end".into(),
                },
            ]
        );

        // context > 0 with `--` hunk break + truncation footer preserved.
        let (out_c1, ok) = tool_inspect(
            root,
            &json!({"op":"search","path":"pkg/alpha.py","query":"ALPHA_HIT_","context":1,"max_results":3}),
            false,
        );
        assert!(ok, "{out_c1}");
        assert!(
            out_c1.starts_with(
                "SEARCH regex \"ALPHA_HIT_\" in pkg/alpha.py: 4 match(es) in 1 file(s)\nFILE pkg/alpha.py\n1- ctx_1\n"
            ),
            "{out_c1}"
        );
        assert!(
            out_c1.contains("\n--\n9- ctx_9\n10: ALPHA_HIT_10 far\n11- ctx_11\n"),
            "{out_c1}"
        );
        assert!(
            out_c1.ends_with("\n[showing 3 of 4 matches; narrow with path or glob]"),
            "{out_c1}"
        );
        assert_eq!(out_c1.matches("FILE pkg/alpha.py").count(), 1);

        // 2. Strict char_budget parity: saved bytes MUST NOT refill extra matches.
        let budget_dir = tempdir()?;
        let budget_root = &fs::canonicalize(budget_dir.path())?;
        let budget_rel = "deep/nested/module/budget_parity_check.py";
        fs::create_dir_all(budget_root.join("deep/nested/module"))?;
        let budget_payload = "x".repeat(160);
        let budget_content: String = (1..=40)
            .map(|i| format!("BUDGET_HIT_{i:02} {budget_payload}\n"))
            .collect();
        fs::write(budget_root.join(budget_rel), &budget_content)?;
        let mut expected_shown = 0usize;
        let mut expected_chars = 0usize;
        let mut ungrouped_budget_lines = Vec::new();
        for (i, line) in budget_content.lines().enumerate() {
            let entry = clip(&format!("{budget_rel}:{}: {}", i + 1, line.trim()), 180);
            if expected_shown < 40 && expected_chars + entry.len() < 6_000 {
                expected_chars += entry.len() + 1;
                expected_shown += 1;
                ungrouped_budget_lines.push(entry);
            }
        }
        assert!(
            expected_shown < 40,
            "fixture must hit the 6_000 ungrouped char_budget before max_results=40"
        );
        let (out_budget, ok) = tool_inspect(
            budget_root,
            &json!({"op":"search","query":"BUDGET_HIT_","max_results":40,"context":0}),
            false,
        );
        assert!(ok, "{out_budget}");
        assert!(
            out_budget.ends_with(&format!(
                "\n[showing {expected_shown} of 40 matches; narrow with path or glob]"
            )),
            "{out_budget}"
        );
        let budget_body = out_budget
            .lines()
            .skip(1)
            .take(expected_shown + 1)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(budget_body.starts_with(&format!("FILE {budget_rel}\n")));
        assert!(budget_body.len() < ungrouped_budget_lines.join("\n").len());
        assert_eq!(
            decode_rendered_search_body(&budget_body, &[]).len(),
            expected_shown
        );

        // 3. Multi-file interleaving, singleton fallback, non-shorter 4-char path fallback,
        // ambiguous paths (spaces, `FILE ` prefix, colon on Unix), and ultra-long path (>=175 chars clipped).
        let mix_dir = tempdir()?;
        let mix_root = &fs::canonicalize(mix_dir.path())?;
        // 4-char path with 2 hits: grouped bytes == ungrouped bytes (20 == 20) -> NOT strictly shorter -> ungrouped.
        fs::write(mix_root.join("a.py"), "MIX_HIT 1\nMIX_HIT 2\n")?;
        // Multi-hit normal file -> grouped.
        fs::write(
            mix_root.join("b_multi.py"),
            "MIX_HIT 1\nctx_2\nctx_3\nctx_4\nMIX_HIT 5\n",
        )?;
        // Singleton normal file -> stays exact `path:N: text`.
        fs::write(mix_root.join("c_single.py"), "MIX_HIT only\n")?;
        // Space in filename -> ambiguous, stays ungrouped.
        fs::write(mix_root.join("d space.py"), "MIX_HIT s1\nMIX_HIT s2\n")?;
        // `FILE ` prefix in filename -> ambiguous, stays ungrouped.
        fs::write(mix_root.join("FILE trap.py"), "MIX_HIT f1\nMIX_HIT f2\n")?;
        // Ultra-long path (>=175 chars clipped by 180-char prefix cap) -> never grouped.
        let deep_rel_dir = "p".repeat(16)
            + "/"
            + &"q".repeat(16)
            + "/"
            + &"r".repeat(16)
            + "/"
            + &"s".repeat(16)
            + "/"
            + &"t".repeat(16)
            + "/"
            + &"u".repeat(16)
            + "/"
            + &"v".repeat(16)
            + "/"
            + &"w".repeat(16)
            + "/"
            + &"x".repeat(16)
            + "/"
            + &"y".repeat(16);
        let deep_rel = format!("{deep_rel_dir}/long_file.py");
        assert!(deep_rel.len() >= 178, "deep_rel len={}", deep_rel.len());
        fs::create_dir_all(mix_root.join(&deep_rel_dir))?;
        fs::write(mix_root.join(&deep_rel), "MIX_HIT l1\nMIX_HIT l2\n")?;
        #[cfg(unix)]
        {
            fs::write(mix_root.join("e:colon.py"), "MIX_HIT c1\nMIX_HIT c2\n")?;
        }

        let (out_mix, ok) = tool_inspect(
            mix_root,
            &json!({"op":"search","query":"MIX_HIT","context":0,"max_results":40}),
            false,
        );
        assert!(ok, "{out_mix}");
        // Non-shorter 2-hit 4-char path stays ungrouped.
        assert!(
            out_mix.contains("\na.py:1: MIX_HIT 1\na.py:2: MIX_HIT 2\n"),
            "{out_mix}"
        );
        assert!(!out_mix.contains("FILE a.py"), "{out_mix}");
        // Multi-hit normal file is grouped.
        assert!(
            out_mix.contains("\nFILE b_multi.py\n1: MIX_HIT 1\n5: MIX_HIT 5\n"),
            "{out_mix}"
        );
        // Singleton stays byte-identical ungrouped.
        assert!(
            out_mix.contains("\nc_single.py:1: MIX_HIT only\n"),
            "{out_mix}"
        );
        assert!(!out_mix.contains("FILE c_single.py"), "{out_mix}");
        // Space and `FILE ` prefix stay ungrouped.
        assert!(
            out_mix.contains("\nd space.py:1: MIX_HIT s1\nd space.py:2: MIX_HIT s2\n"),
            "{out_mix}"
        );
        assert!(!out_mix.contains("FILE d space.py"), "{out_mix}");
        assert!(
            out_mix.contains("\nFILE trap.py:1: MIX_HIT f1\nFILE trap.py:2: MIX_HIT f2\n"),
            "{out_mix}"
        );
        // Clipped ultra-long path stays ungrouped and never gets a FILE header.
        let expected_deep_1 = clip(&format!("{deep_rel}:1: MIX_HIT l1"), 180);
        let expected_deep_2 = clip(&format!("{deep_rel}:2: MIX_HIT l2"), 180);
        assert!(
            out_mix.contains(&format!("\n{expected_deep_1}\n{expected_deep_2}")),
            "{out_mix}"
        );
        assert!(!out_mix.contains(&format!("FILE {deep_rel}")), "{out_mix}");
        #[cfg(unix)]
        {
            assert!(
                out_mix.contains("\ne:colon.py:1: MIX_HIT c1\ne:colon.py:2: MIX_HIT c2\n"),
                "{out_mix}"
            );
            assert!(!out_mix.contains("FILE e:colon.py"), "{out_mix}");
        }

        // Verify multi-file context > 0 preserves inter-file `--` breaks and groups cleanly.
        let (out_mix_ctx, ok) = tool_inspect(
            mix_root,
            &json!({"op":"search","query":"MIX_HIT","context":1,"max_results":40}),
            false,
        );
        assert!(ok, "{out_mix_ctx}");
        assert!(
            out_mix_ctx.contains("FILE b_multi.py\n1: MIX_HIT 1\n2- ctx_2\n--\n4- ctx_4\n5: MIX_HIT 5\n--\nc_single.py:1: MIX_HIT only"),
            "{out_mix_ctx}"
        );

        // 4. Exhaustive lossless round-trip decoding on synthetic interleaved runs, including
        // intra-run & inter-file breaks, empty trimmed lines, ambiguous paths (`10: trap.py`,
        // `has:colon.py`, `FILE foo.py`, `with space.py`), and prefix-clipped rows.
        let clipped_path = format!("{}.py", "a".repeat(176));
        let synthetic_items = vec![
            SearchDisplayItem::row("src/alpha.rs", 10, ':', "fn alpha()"),
            SearchDisplayItem::row("src/alpha.rs", 11, '-', ""),
            SearchDisplayItem::Break,
            SearchDisplayItem::row("src/alpha.rs", 40, ':', "alpha();"),
            SearchDisplayItem::Break,
            SearchDisplayItem::row("src/single.rs", 7, ':', "only_hit"),
            SearchDisplayItem::row("src/beta.rs", 1, ':', "beta_1"),
            SearchDisplayItem::row("src/beta.rs", 2, ':', "beta_2"),
            // Next row looks like a grouped row (`10: ...`); `src/beta.rs` must fall back to ungrouped.
            SearchDisplayItem::row("10: trap.py", 1, ':', "trap_hit"),
            SearchDisplayItem::row("dir/has:colon.py", 3, ':', "colon_1"),
            SearchDisplayItem::row("dir/has:colon.py", 4, ':', "colon_2"),
            SearchDisplayItem::row("FILE prefixed.py", 5, ':', "pref_1"),
            SearchDisplayItem::row("FILE prefixed.py", 6, ':', "pref_2"),
            SearchDisplayItem::row("dir/with space.py", 8, ':', "space_1"),
            SearchDisplayItem::row("dir/with space.py", 9, ':', "space_2"),
            SearchDisplayItem::row(&clipped_path, 1, ':', "clip_1"),
            SearchDisplayItem::row(&clipped_path, 2, ':', "clip_2"),
            SearchDisplayItem::row("src/gamma.rs", 100, ':', "gamma_1"),
            SearchDisplayItem::row("src/gamma.rs", 101, '-', "gamma_ctx"),
        ];
        let rendered = render_search_display_items(&synthetic_items);
        let raw_ungrouped = synthetic_items
            .iter()
            .map(|item| match item {
                SearchDisplayItem::Row { ungrouped, .. } => ungrouped.as_str(),
                SearchDisplayItem::Break => "--",
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            rendered.len() < raw_ungrouped.len(),
            "rendered={} vs ungrouped={}",
            rendered.len(),
            raw_ungrouped.len()
        );
        // `src/beta.rs` preceded `10: trap.py`, so it must NOT emit `FILE src/beta.rs`.
        assert!(!rendered.contains("FILE src/beta.rs"), "{rendered}");
        assert!(rendered.contains("FILE src/alpha.rs\n10: fn alpha()\n11- \n--\n40: alpha();\n--\nsrc/single.rs:7: only_hit"), "{rendered}");
        assert!(
            rendered.contains("FILE src/gamma.rs\n100: gamma_1\n101- gamma_ctx"),
            "{rendered}"
        );

        let expected_tuples: Vec<DecodedSearchTuple> = synthetic_items
            .iter()
            .map(|item| match item {
                SearchDisplayItem::Break => DecodedSearchTuple::Break,
                SearchDisplayItem::Row {
                    path,
                    line,
                    sep,
                    text: Some(text),
                    ..
                } => DecodedSearchTuple::Row {
                    path: path.clone(),
                    line: *line,
                    sep: *sep,
                    text: text.clone(),
                },
                SearchDisplayItem::Row {
                    text: None,
                    ungrouped,
                    ..
                } => DecodedSearchTuple::ClippedRaw(ungrouped.clone()),
            })
            .collect();
        let decoded = decode_rendered_search_body(
            &rendered,
            &[
                "10: trap.py",
                "dir/has:colon.py",
                "FILE prefixed.py",
                "dir/with space.py",
            ],
        );
        assert_eq!(decoded, expected_tuples, "rendered:\n{rendered}");
        Ok(())
    }

    #[test]
    fn inspect_search_newline_or_control_char_path_falls_back_to_ungrouped_for_entire_result(
    ) -> Result<()> {
        // Colliding two-file case: clean `Aaaaaa` (2 hits) + `zzzzzz` (2 hits) renders grouped,
        // while a newline-bearing filename impersonating `FILE Aaaaaa\n1: H\n2: H` + `zzzzzz`
        // (or `Aaaaaa` + a filename containing `\n1: H\n2: H`) must fall back to exact ungrouped
        // v12.1 lines for the ENTIRE slice so rendered outputs remain distinct and unambiguous.
        let clean_items = vec![
            SearchDisplayItem::row("Aaaaaa", 1, ':', "H"),
            SearchDisplayItem::row("Aaaaaa", 2, ':', "H:1: Z"),
            SearchDisplayItem::row("zzzzzz", 1, ':', "Z"),
            SearchDisplayItem::row("zzzzzz", 2, ':', "Z"),
        ];
        let newline_impersonator_header = vec![
            SearchDisplayItem::row("FILE Aaaaaa\n1: H\n2: H", 1, ':', "Z"),
            SearchDisplayItem::row("zzzzzz", 1, ':', "Z"),
            SearchDisplayItem::row("zzzzzz", 2, ':', "Z"),
        ];
        let newline_impersonator_rows = vec![
            SearchDisplayItem::row("Aaaaaa", 1, ':', "H"),
            SearchDisplayItem::row("Aaaaaa", 2, ':', "H"),
            SearchDisplayItem::row("tail\n1: H\n2: H", 1, ':', "Z"),
        ];

        let rendered_clean = render_search_display_items(&clean_items);
        let rendered_header = render_search_display_items(&newline_impersonator_header);
        let rendered_rows = render_search_display_items(&newline_impersonator_rows);

        assert_eq!(
            rendered_clean,
            "FILE Aaaaaa\n1: H\n2: H:1: Z\nFILE zzzzzz\n1: Z\n2: Z"
        );
        assert_eq!(
            rendered_header,
            render_ungrouped_search_display_items(&newline_impersonator_header)
        );
        assert_eq!(
            rendered_header,
            "FILE Aaaaaa\n1: H\n2: H:1: Z\nzzzzzz:1: Z\nzzzzzz:2: Z"
        );
        assert_eq!(
            rendered_rows,
            render_ungrouped_search_display_items(&newline_impersonator_rows)
        );
        assert_eq!(
            rendered_rows,
            "Aaaaaa:1: H\nAaaaaa:2: H\ntail\n1: H\n2: H:1: Z"
        );
        assert_ne!(rendered_header, rendered_clean);
        assert_ne!(rendered_rows, rendered_clean);
        assert_ne!(rendered_header, rendered_rows);

        // CR and other ASCII control bytes (< 0x20 or 0x7f) also force whole-slice ungrouped fallback.
        for ctrl_path in ["dir/cr\rfile.py", "dir/tab\tfile.py", "dir/del\x7ffile.py"] {
            let items = vec![
                SearchDisplayItem::row("src/normal.rs", 1, ':', "hit_1"),
                SearchDisplayItem::row("src/normal.rs", 2, ':', "hit_2"),
                SearchDisplayItem::Break,
                SearchDisplayItem::row(ctrl_path, 3, ':', "hit_3"),
            ];
            let rendered = render_search_display_items(&items);
            assert_eq!(rendered, render_ungrouped_search_display_items(&items));
            assert!(!rendered.contains("FILE src/normal.rs"), "{rendered}");
        }

        #[cfg(unix)]
        {
            use serde_json::json;
            let dir = tempdir()?;
            let root = &fs::canonicalize(dir.path())?;
            fs::write(root.join("FILE Aaaaaa\n1: H\n2: H"), "HIT_Z\n")?;
            fs::write(root.join("zzzzzz"), "HIT_Z\nHIT_Z\n")?;
            let (out, ok) = tool_inspect(
                root,
                &json!({"op":"search","query":"HIT_Z","context":0}),
                false,
            );
            assert!(ok, "{out}");
            assert!(
                out.contains("zzzzzz:1: HIT_Z\nzzzzzz:2: HIT_Z") && !out.contains("FILE zzzzzz"),
                "{out}"
            );
        }
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_shell_command_detailed_timeout_kills_process_group_grandchildren() -> Result<()> {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }

        let dir = tempdir()?;
        let root = &fs::canonicalize(dir.path())?;
        let (res, timed_out) = run_shell_command_detailed(
            root,
            "echo SHELL_PID=$$; sleep 30 & echo GRANDCHILD_PID=$!; wait",
            1,
            true,
        )
        .await?;

        assert!(timed_out, "expected timed_out == true, res={res:?}");
        assert!(!res.passed, "timed-out command must not pass");
        assert!(
            res.exit_code.is_none(),
            "timed-out command has no exit code"
        );
        assert!(
            res.raw_output.contains("Verification timed out after 1s"),
            "raw_output={}",
            res.raw_output
        );
        assert!(
            res.elapsed_ms < 10_000,
            "timeout kill waited too long: {}ms",
            res.elapsed_ms
        );

        let parse_pid = |prefix: &str| -> i32 {
            res.raw_output
                .lines()
                .find_map(|line| line.trim().strip_prefix(prefix))
                .and_then(|s| s.trim().parse::<i32>().ok())
                .unwrap_or_else(|| panic!("missing {prefix} in raw_output:\n{}", res.raw_output))
        };
        let shell_pid = parse_pid("SHELL_PID=");
        let grandchild_pid = parse_pid("GRANDCHILD_PID=");
        let self_pid = std::process::id() as i32;
        assert!(
            shell_pid > 1 && shell_pid != self_pid,
            "shell_pid={shell_pid}"
        );
        assert!(
            grandchild_pid > 1 && grandchild_pid != self_pid && grandchild_pid != shell_pid,
            "grandchild_pid={grandchild_pid} shell_pid={shell_pid}"
        );

        let wait_dead = |pid: i32| async move {
            for _ in 0..100 {
                // SAFETY: `kill(pid, 0)` only probes process existence without sending a signal.
                if unsafe { kill(pid, 0) } != 0 {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        };
        let shell_dead = wait_dead(shell_pid).await;
        let grandchild_dead = wait_dead(grandchild_pid).await;
        if !grandchild_dead {
            // SAFETY: clean up leaked test grandchild before failing assertion.
            unsafe {
                let _ = kill(grandchild_pid, 9);
            }
        }
        if !shell_dead {
            // SAFETY: clean up leaked test shell before failing assertion.
            unsafe {
                let _ = kill(shell_pid, 9);
            }
        }
        assert!(
            shell_dead,
            "shell process {shell_pid} still alive after timeout"
        );
        assert!(
            grandchild_dead,
            "grandchild process {grandchild_pid} still alive after process-group kill"
        );
        Ok(())
    }
}
