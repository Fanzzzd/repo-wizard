use crate::core::entropy_meter;
use crate::core::patch_engine::{self, DeletionPreimage, MatchStrategy, PatchTelemetry};
use crate::core::{fs_utils, parser};
use crate::types::{ArenaAnalysis, ChangeOperation};
use anyhow::{anyhow, ensure, Context, Result};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Default)]
struct EvaluatedChanges {
    operations: Vec<ChangeOperation>,
    errors: Vec<String>,
    deleted_lines: usize,
}

async fn validate_deletion(
    root: &Path,
    file_path: &str,
    expected_preimage: Option<&DeletionPreimage>,
) -> Result<(usize, Option<String>)> {
    let path_buf = root.join(file_path);
    ensure!(
        path_buf.is_file(),
        "Cannot delete '{file_path}': file does not exist"
    );
    let original = fs_utils::read_file_bytes(&path_buf)
        .await
        .with_context(|| format!("Cannot delete '{file_path}': could not read file"))?;
    if let Some(preimage) = expected_preimage {
        // Lossy decoding could make different byte sequences match the same diff.
        let original_str = String::from_utf8(original)
            .with_context(|| format!("Cannot delete '{file_path}': file is not valid UTF-8"))?;
        ensure!(
            preimage.matches(&original_str),
            "Cannot delete '{file_path}': unified diff preimage does not match the entire file, including its final newline"
        );
        return Ok((preimage.lines.len(), Some(original_str)));
    }
    Ok((String::from_utf8_lossy(&original).lines().count(), None))
}

// Validate the whole proposal before grouping edits or scoring any files.
// A duplicate creation/deletion is a conflict even if its payload is identical.
fn parse_proposal(markdown: &str, root: &Path) -> Result<Vec<parser::IntermediateOperation>> {
    use parser::IntermediateOperation::*;

    let operations = parser::parse(markdown)?;
    let mut seen = HashSet::new();
    for operation in &operations {
        let (kind, file_path) = match operation {
            Rewrite {
                file_path,
                is_new_file: true,
                ..
            }
            | Modify {
                file_path,
                is_new_file: true,
                ..
            } => ("CREATE", file_path),
            Delete { file_path, .. } => ("DELETE", file_path),
            _ => continue,
        };
        let mut target = PathBuf::new();
        for component in root.join(file_path).components() {
            if component == std::path::Component::ParentDir {
                target.pop();
            } else {
                target.push(component);
            }
        }
        ensure!(
            seen.insert((kind, target)),
            "Duplicate {kind} for '{file_path}'"
        );
    }
    Ok(operations)
}

async fn evaluate_markdown_internal(
    markdown: &str,
    root_path: &str,
    fail_fast: bool,
) -> Result<EvaluatedChanges> {
    let mut changes = EvaluatedChanges::default();
    let root_path_buf = PathBuf::from(root_path);
    let intermediate_ops = match parse_proposal(markdown, &root_path_buf) {
        Err(err) if !fail_fast => {
            changes.errors.push(err.to_string());
            return Ok(changes);
        }
        result => result?,
    };

    let mut file_order: Vec<String> = Vec::new();
    let mut file_ops: HashMap<String, Vec<parser::IntermediateOperation>> = HashMap::new();
    let mut other_ops: Vec<parser::IntermediateOperation> = Vec::new();

    for op in intermediate_ops {
        match &op {
            parser::IntermediateOperation::Modify { file_path, .. }
            | parser::IntermediateOperation::Rewrite { file_path, .. } => {
                if !file_ops.contains_key(file_path) {
                    file_order.push(file_path.clone());
                }
                file_ops.entry(file_path.clone()).or_default().push(op);
            }
            _ => other_ops.push(op),
        }
    }

    for file_path in file_order {
        let ops = match file_ops.remove(&file_path) {
            Some(v) => v,
            None => continue,
        };

        let path_buf = root_path_buf.join(&file_path);
        let exists = path_buf.exists();
        let require_absent = ops.iter().any(|op| {
            matches!(
                op,
                parser::IntermediateOperation::Rewrite {
                    require_absent: true,
                    ..
                }
            )
        });
        if exists && require_absent {
            let err = anyhow!("Cannot create '{file_path}': file already exists");
            if fail_fast {
                return Err(err);
            }
            changes.errors.push(err.to_string());
            continue;
        }
        let original_bytes = if exists {
            fs_utils::read_file_bytes(&path_buf).await?
        } else {
            Vec::new()
        };
        let original_str = String::from_utf8_lossy(&original_bytes).to_string();
        let mut current_str = original_str.clone();

        let mut is_new_file_flag = !exists;
        let mut last_op_type_is_modify = false;
        let mut combined_telemetry: Option<PatchTelemetry> = None;
        let mut file_failed = false;

        let multiple_edits = ops.len() > 1;
        for op in ops {
            match op {
                parser::IntermediateOperation::Modify {
                    hunks, is_new_file, ..
                } => match patch_engine::apply_hunks(&current_str, &hunks, &file_path) {
                    Ok(applied) => {
                        current_str = applied.content;
                        if is_new_file {
                            is_new_file_flag = true;
                        }
                        last_op_type_is_modify = true;
                        combined_telemetry = Some(match combined_telemetry {
                            None => applied.telemetry,
                            Some(mut prev) => {
                                prev.confidence = prev.confidence.min(applied.telemetry.confidence);
                                prev.hunks_applied += applied.telemetry.hunks_applied;
                                prev.warnings.extend(applied.telemetry.warnings);
                                if matches!(applied.telemetry.strategy, MatchStrategy::Fuzzy) {
                                    prev.strategy = MatchStrategy::Fuzzy;
                                } else if matches!(
                                    applied.telemetry.strategy,
                                    MatchStrategy::IndentNormalized
                                ) && prev.strategy == MatchStrategy::Exact
                                {
                                    prev.strategy = MatchStrategy::IndentNormalized;
                                }
                                prev
                            }
                        });
                    }
                    Err(err) => {
                        if fail_fast {
                            return Err(err);
                        }
                        changes.errors.push(err.to_string());
                        file_failed = true;
                        break;
                    }
                },
                parser::IntermediateOperation::Rewrite {
                    mut content,
                    is_new_file,
                    ..
                } => {
                    if !is_new_file {
                        // The closing Markdown fence consumes a line ending.
                        if original_str.ends_with('\n')
                            && !content.is_empty()
                            && !content.ends_with('\n')
                        {
                            content.push('\n');
                        }
                        content = patch_engine::restore_line_endings(&original_str, content);
                    }
                    let telem = patch_engine::telemetry_for_rewrite(
                        &current_str,
                        &content,
                        is_new_file || !exists,
                    );
                    current_str = content;
                    if is_new_file {
                        is_new_file_flag = true;
                    }
                    last_op_type_is_modify = false;
                    combined_telemetry = Some(telem);
                }
                _ => {}
            }
        }

        if file_failed {
            continue;
        }

        // Enrich telemetry with Agentless canonical hash (IDEA-006) & local 3-gram Entropy Curse Meter (IDEA-005)
        if let Some(ref mut telem) = combined_telemetry {
            if multiple_edits {
                (telem.added_lines, telem.removed_lines) =
                    patch_engine::compute_line_churn(&original_str, &current_str);
            }
            telem.canonical_hash =
                Some(entropy_meter::canonical_code_hash(&file_path, &current_str));
            // Gather up to 4 sibling files of same extension in same directory for richer baseline
            let mut sibling_samples: Vec<String> = Vec::new();
            if let Some(parent_dir) = path_buf.parent() {
                let target_ext = path_buf.extension().and_then(|e| e.to_str());
                if let Ok(entries) = std::fs::read_dir(parent_dir) {
                    for entry in entries.flatten().take(20) {
                        if sibling_samples.len() >= 4 {
                            break;
                        }
                        let ep = entry.path();
                        if ep != path_buf
                            && ep.is_file()
                            && ep.extension().and_then(|e| e.to_str()) == target_ext
                        {
                            if let Ok(text) = std::fs::read_to_string(&ep) {
                                if text.len() <= 64 * 1024 {
                                    sibling_samples.push(text);
                                }
                            }
                        }
                    }
                }
            }
            telem.entropy = entropy_meter::score_patch_entropy_for_file(
                &file_path,
                &sibling_samples,
                &original_str,
                &current_str,
                is_new_file_flag,
            );
        }

        // A later hunk on a newly created file must keep the creation precondition.
        if last_op_type_is_modify && !require_absent {
            changes.operations.push(ChangeOperation::Modify {
                file_path,
                content: current_str,
                is_new_file: is_new_file_flag,
                match_info: combined_telemetry,
            });
        } else {
            changes.operations.push(ChangeOperation::Rewrite {
                file_path,
                content: current_str,
                is_new_file: is_new_file_flag,
                require_absent,
                match_info: combined_telemetry,
            });
        }
    }

    for op in other_ops {
        match op {
            parser::IntermediateOperation::Delete {
                file_path,
                expected_preimage,
            } => {
                match validate_deletion(&root_path_buf, &file_path, expected_preimage.as_ref())
                    .await
                {
                    Ok((removed, expected_content)) => {
                        changes.deleted_lines += removed;
                        changes.operations.push(ChangeOperation::Delete {
                            file_path,
                            expected_content,
                        });
                    }
                    Err(err) if fail_fast => return Err(err),
                    Err(err) => changes.errors.push(err.to_string()),
                }
            }
            parser::IntermediateOperation::Move { from_path, to_path } => {
                changes
                    .operations
                    .push(ChangeOperation::Move { from_path, to_path });
            }
            _ => {}
        }
    }

    Ok(changes)
}

pub async fn process_markdown_changes(
    markdown: &str,
    root_path: &str,
) -> Result<Vec<ChangeOperation>> {
    Ok(evaluate_markdown_internal(markdown, root_path, true)
        .await?
        .operations)
}

/// Pure, zero-disk-write simulation & scoring for Multi-Model Patch Arena ("Wizard Duel").
pub async fn analyze_markdown_response(markdown: &str, root_path: &str) -> Result<ArenaAnalysis> {
    let EvaluatedChanges {
        operations,
        errors,
        deleted_lines,
    } = evaluate_markdown_internal(markdown, root_path, false).await?;

    let mut total_added_lines = 0usize;
    let mut total_removed_lines = deleted_lines;
    let mut confidence_sum = 0.0f32;
    let mut confidence_count = 0usize;
    let mut fuzzy_hunk_files = 0usize;
    let mut warnings: Vec<String> = Vec::new();

    for op in &operations {
        let telem = match op {
            ChangeOperation::Modify { match_info, .. }
            | ChangeOperation::Rewrite { match_info, .. } => match_info.as_ref(),
            ChangeOperation::Delete { .. } => {
                confidence_sum += 1.0;
                confidence_count += 1;
                continue;
            }
            ChangeOperation::Move { .. } => None,
        };
        if let Some(t) = telem {
            total_added_lines += t.added_lines;
            total_removed_lines += t.removed_lines;
            confidence_sum += t.confidence;
            confidence_count += 1;
            if matches!(
                t.strategy,
                MatchStrategy::Fuzzy | MatchStrategy::IndentNormalized
            ) {
                fuzzy_hunk_files += 1;
            }
            warnings.extend(t.warnings.clone());
        }
    }

    let avg_confidence = if confidence_count > 0 {
        ((confidence_sum / confidence_count as f32) * 1000.0).round() / 1000.0
    } else if errors.is_empty() {
        1.0
    } else {
        0.0
    };

    Ok(ArenaAnalysis {
        file_count: operations.len(),
        operations,
        total_added_lines,
        total_removed_lines,
        avg_confidence,
        fuzzy_hunk_files,
        warnings,
        errors,
    })
}

pub async fn backup_files(root_path: &Path, paths: Vec<PathBuf>) -> Result<String> {
    fs_utils::backup_files(root_path, paths).await
}

pub async fn revert_file_from_backup(
    root_path: &Path,
    backup_id: &str,
    relative_path: &Path,
) -> Result<()> {
    fs_utils::revert_file_from_backup(root_path, backup_id, relative_path).await
}

pub async fn read_file_from_backup(backup_id: &str, relative_path: &Path) -> Result<String> {
    fs_utils::read_file_from_backup(backup_id, relative_path).await
}

pub async fn delete_backup(backup_id: &str) -> Result<()> {
    fs_utils::delete_backup(backup_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    async fn assert_rejected(original: Option<&str>, markdown: &str, reason: &str) {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let path = dir.path().join("x");
        if let Some(content) = original {
            std::fs::write(&path, content).unwrap();
        }
        let review = process_markdown_changes(markdown, root).await.unwrap_err();
        assert!(review.to_string().contains(reason), "{markdown}: {review}");
        let arena = analyze_markdown_response(markdown, root).await.unwrap();
        assert!(arena.operations.is_empty(), "{markdown}: {arena:?}");
        assert_eq!(arena.file_count, 0);
        assert_eq!(arena.total_added_lines, 0);
        assert_eq!(arena.total_removed_lines, 0);
        assert_eq!(arena.avg_confidence, 0.0);
        assert_eq!(arena.errors, [review.to_string()]);
        assert_eq!(std::fs::read_to_string(path).ok().as_deref(), original);
    }

    async fn assert_accepted(
        original: Option<&str>,
        markdown: &str,
        expected: &str,
    ) -> ArenaAnalysis {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let path = dir.path().join("x");
        if let Some(content) = original {
            std::fs::write(&path, content).unwrap();
        }
        let review = process_markdown_changes(markdown, root)
            .await
            .unwrap_or_else(|e| panic!("{markdown}: {e}"));
        let [ChangeOperation::Modify {
            file_path, content, ..
        }
        | ChangeOperation::Rewrite {
            file_path, content, ..
        }] = &review[..]
        else {
            panic!("{markdown}: {review:?}");
        };
        assert_eq!(file_path, "x");
        assert_eq!(content.as_bytes(), expected.as_bytes(), "{markdown}");
        let arena = analyze_markdown_response(markdown, root).await.unwrap();
        assert!(arena.errors.is_empty(), "{markdown}: {arena:?}");
        assert_eq!(arena.operations, review);
        assert_eq!(arena.avg_confidence, 1.0);
        assert_eq!(std::fs::read_to_string(path).ok().as_deref(), original);
        arena
    }

    // Generate a real -U3 patch and apply it in isolation. Feed the identical
    // patch to Review and Arena, with and without Markdown wrappers.
    async fn compare_with_git(original: Option<&str>, updated: &str) {
        use std::process::Command;

        let dir = tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("a")).unwrap();
        std::fs::create_dir(root.join("b")).unwrap();
        if let Some(content) = original {
            std::fs::write(root.join("a/x"), content).unwrap();
            std::fs::write(root.join("x"), content).unwrap();
        }
        std::fs::write(root.join("b/x"), updated).unwrap();
        let git = || {
            let mut cmd = Command::new("git");
            cmd.current_dir(root).args(["-c", "core.autocrlf=false"]);
            cmd
        };
        let result = git()
            .args([
                "diff",
                "--no-index",
                "--no-prefix",
                "--no-color",
                "--no-ext-diff",
                "-U3",
                "--",
                if original.is_some() {
                    "a/x"
                } else {
                    "/dev/null"
                },
                "b/x",
            ])
            .output();
        if matches!(&result, Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
            eprintln!("Skipping git apply comparison because Git is unavailable");
            return;
        }
        let diff = result.unwrap();
        assert_eq!(diff.status.code(), Some(1), "{diff:?}");
        std::fs::write(root.join("change.patch"), &diff.stdout).unwrap();
        let applied = git()
            .args(["apply", "--whitespace=nowarn", "change.patch"])
            .output()
            .unwrap();
        assert!(applied.status.success(), "{applied:?}");
        let expected = std::fs::read_to_string(root.join("x")).unwrap();
        assert_eq!(expected, updated);

        let raw = String::from_utf8(diff.stdout).unwrap();
        for indent in ["", "  ", " \t"] {
            let patch: String = raw
                .split_inclusive('\n')
                .map(|line| format!("{indent}{line}"))
                .collect();
            for md in [format!("```diff\n{patch}```"), patch] {
                assert_accepted(original, &md, &expected).await;
            }
        }
    }

    #[tokio::test]
    async fn git_apply_selects_the_block_with_whitespace_context() {
        for spaces in ["  ", "\t", " \t  "] {
            let original = format!(
                "start\n{spaces}\nbefore\nold\nafter\nmore\nend\nmiddle\nstart\n\nbefore\nold\nafter\nmore\nend\n"
            );
            let updated = original.replacen("old", "new", 1);
            compare_with_git(Some(&original), &updated).await;
        }
    }

    #[tokio::test]
    async fn git_apply_agrees_on_eof_crlf_and_creation_metadata() {
        for (old, new) in [
            (Some("foo"), "foo\n"),
            (Some("foo\n"), "foo"),
            (Some("foo"), "bar"),
            (Some("foo\ncontext"), "bar\ncontext"),
            (Some("first\nlast"), "first\n"),
            (Some("first\r\nold\r\nlast\r\n"), "first\r\nnew\r\nlast\r\n"),
            (Some("first\r\nold"), "first\r\nnew\r\n"),
            (Some("first\r\nold\r\n"), "first\r\nnew"),
            (Some(""), "new\n"),
            (Some(""), "new"),
            (None, "created\n"),
        ] {
            compare_with_git(old, new).await;
        }
    }

    #[tokio::test]
    async fn eof_flags_must_match_the_actual_last_line() {
        let marker = "\n\\ No newline at end of file";
        for (old, hunk) in [
            ("foo\n", format!("@@ -1 +1 @@\n-foo{marker}\n+foo")),
            ("foo", "@@ -1 +1 @@\n-foo\n+bar".to_string()),
            ("foo", "@@\n-foo\n+bar".to_string()),
            ("foo", format!("@@ -1 +1 @@\n-foo\n+bar{marker}")),
            ("foo\nend", format!("@@ -1 +1 @@\n-foo{marker}\n+bar")),
            ("foo\nend\n", format!("@@ -1 +1 @@\n-foo\n+bar{marker}")),
            (
                "foo\nend\n",
                format!("@@ -1,2 +1,2 @@\n-foo\n+bar\n end{marker}"),
            ),
            ("foo\nend", "@@ -1,2 +1,2 @@\n-foo\n+bar\n end".to_string()),
            ("    foo\r\n", format!("@@ -1 +1 @@\n- foo{marker}\n+ bar")),
        ] {
            let diff = format!("--- a/x\n+++ b/x\n{hunk}");
            assert_rejected(Some(old), &diff, "final newline").await;
        }
    }

    #[tokio::test]
    async fn partial_search_replace_cannot_leave_a_valid_prefix() {
        let valid = "MODIFY x\n```\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE";
        for bad in [
            "<<<<<<< SEARCH",
            "<<<<<<< SEARCH\nnew\n>>>>>>> REPLACE",
            "<<<<<<< SEARCH\nnew\n=======\nother",
            "<<<<<<< SEARCH\nnew\n<<<<<<< SEARCH\nnew\n=======\nother\n>>>>>>> REPLACE",
            "<<<<<<< SEARCH\nnew\n=======\nother\n=======\n>>>>>>> REPLACE",
            ">>>>>>> REPLACE",
            "  >>>>>>> REPLACE  ",
            "<<<<<<< SEARCH missing line break",
            ">>>>>>> REPLACE unexpected suffix",
        ] {
            for md in [
                format!("{valid}\n{bad}\n```"),
                format!("{valid}\n```\nMODIFY x\n```\n{bad}\n```"),
                format!("{valid}\n```\n```txt\n{bad}\n```"),
                format!("{valid}\n```\n{bad}"),
                format!("{valid}\n```\nMODIFY x\n```\n{bad}"),
            ] {
                assert_rejected(Some("old\n"), &md, "SEARCH/REPLACE").await;
            }
        }
        let md =
            format!("Title\n=======\n{valid}\n```\n=======\n```js\nconst line = '=======';\n```");
        assert_accepted(Some("old\n"), &md, "new\n").await;
    }

    #[tokio::test]
    async fn duplicate_creates_and_deletes_invalidate_the_whole_response() {
        let create = "--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+first";
        let delete = "--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-old";
        for md in [
            format!("{create}\n{}", create.replace("first", "second")),
            format!("```diff\n{create}\n```\nCREATE ./x\n```\nsecond\n```"),
            "CREATE x\n```\nfirst\n```\nCREATE sub/../x\n```\nsecond\n```".to_owned(),
            "CREATE x\n```\nfirst\n```\nCREATE x\n```\nfirst\n```".to_owned(),
            "CREATE x\n```\nfirst\n```\nMODIFY x\n```\n<<<<<<< SEARCH\n=======\nsecond\n>>>>>>> REPLACE\n```".to_owned(),
        ] {
            let response = format!("CREATE unrelated\n```\nvalid\n```\n{md}");
            assert_rejected(None, &response, "Duplicate CREATE").await;
        }
        for md in [
            format!("{delete}\n{delete}"),
            format!("DELETE x\n{delete}"),
            "DELETE x\nDELETE ./x".to_owned(),
        ] {
            assert_rejected(Some("old\n"), &md, "Duplicate DELETE").await;
        }
    }

    #[tokio::test]
    async fn rewrites_and_search_replace_respect_original_terminators() {
        for (old, body, new) in [
            ("old\n", "a\nb", "a\nb\n"),
            ("old\r\n", "a\nb", "a\r\nb\r\n"),
            ("old\r\n", "new\n", "new\r\n"),
            ("old", "new", "new"),
            ("old\n", "", ""),
            ("first\r\nlast", "a\nb", "a\r\nb"),
        ] {
            let md = format!("REWRITE x\n```\n{body}\n```");
            assert_accepted(Some(old), &md, new).await;
        }
        let md = "MODIFY x\n```\n<<<<<<< SEARCH\nold\n=======\nfirst\nsecond\n>>>>>>> REPLACE\n```";
        for end in ["", "\r\n"] {
            let old = format!("start\r\nold\r\nlast{end}");
            let new = format!("start\r\nfirst\r\nsecond\r\nlast{end}");
            assert_accepted(Some(&old), md, &new).await;
        }
    }

    #[tokio::test]
    async fn telemetry_counts_net_changes_across_operations() {
        let first =
            "MODIFY x\n```\n<<<<<<< SEARCH\nold\n=======\nold\none\ntwo\n>>>>>>> REPLACE\n```";
        for (second, result, added, removed) in [
            (
                "--- a/x\n+++ b/x\n@@ -1,3 +1 @@\n old\n-one\n-two",
                "old\n",
                0,
                0,
            ),
            ("REWRITE x\n```\nold\n```", "old\n", 0, 0),
            ("REWRITE x\n```\nnew\n```", "new\n", 1, 1),
            (
                "--- a/x\n+++ b/x\n@@ -1,3 +1,2 @@\n old\n one\n-two",
                "old\none\n",
                1,
                0,
            ),
        ] {
            let md = format!("{first}\n{second}");
            let arena = assert_accepted(Some("old\n"), &md, result).await;
            assert_eq!(
                (arena.total_added_lines, arena.total_removed_lines),
                (added, removed)
            );
            let (ChangeOperation::Modify {
                match_info: Some(info),
                ..
            }
            | ChangeOperation::Rewrite {
                match_info: Some(info),
                ..
            }) = &arena.operations[0]
            else {
                panic!("missing match telemetry");
            };
            assert_eq!((info.added_lines, info.removed_lines), (added, removed));
        }
    }

    #[tokio::test]
    async fn stale_unified_deletion_is_rejected_in_review_and_arena() {
        for body in [
            "-old\n-last",
            "-last\n-first",
            "- first\n-last",
            "-first\n-last ",
        ] {
            let diff = format!("--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n{body}");
            assert_rejected(Some("first\nlast\n"), &diff, "preimage").await;
        }
    }

    #[tokio::test]
    async fn removed_markdown_cannot_turn_into_an_unconditional_delete() {
        let diff = "--- a/x\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-```\n-DELETE x\n-```";
        assert_rejected(Some("different\n"), diff, "preimage").await;
    }

    #[tokio::test]
    async fn unrelated_fence_cannot_redirect_a_stale_unified_deletion() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(dir.path().join("x"), "different\n").unwrap();
        std::fs::write(dir.path().join("y"), "keep me\n").unwrap();
        for removed in ["-DELETE y", "- DELETE y", "-MOVE y TO z"] {
            let diff =
                format!("```txt\nnote\n```\n--- a/x\n+++ /dev/null\n@@ -1,1 +0,0 @@\n{removed}");
            let err = process_markdown_changes(&diff, root).await.unwrap_err();
            assert!(err
                .to_string()
                .contains("Cannot delete 'x': unified diff preimage"));
            let arena = analyze_markdown_response(&diff, root).await.unwrap();
            assert_eq!(arena.errors, [err.to_string()]);
            assert!(arena.operations.is_empty(), "{arena:?}");
            assert_eq!(arena.avg_confidence, 0.0);
        }
    }

    #[tokio::test]
    async fn partial_or_oversized_unified_deletion_is_rejected_in_review_and_arena() {
        for body in [
            "@@ -1 +0,0 @@\n-first",
            "@@\n-last",
            "@@\n-first\n-last\n-extra",
        ] {
            let diff = format!("--- a/x\n+++ /dev/null\n{body}");
            assert_rejected(Some("first\nlast\n"), &diff, "preimage").await;
        }
    }

    #[tokio::test]
    async fn unified_deletion_checks_the_final_newline_and_empty_preimage() {
        let diff = "--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-only";
        assert_rejected(Some("only"), diff, "preimage").await;
        let marked = format!("{diff}\n\\ No newline at end of file");
        assert_rejected(Some("only\n"), &marked, "preimage").await;
        for original in ["\n", "only", "only\n"] {
            assert_rejected(Some(original), "--- a/x\n+++ /dev/null", "preimage").await;
        }
    }

    #[tokio::test]
    async fn full_deletion_is_accepted_and_counts_all_removed_lines() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        for (original, diff) in [
            ("first\nlast\n", "--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-last"),
            ("first\r\n\r\nlast", "--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-\n@@ -3 +0,0 @@\n-last\n\\ No newline at end of file"),
            ("\r\n", "--- a/x\n+++ /dev/null\n@@\n-"),
            ("", "deleted file mode 100644\n--- a/x\n+++ /dev/null"),
            ("arbitrary\ntext", "DELETE x"),
        ] {
            std::fs::write(dir.path().join("x"), original).unwrap();
            let review = process_markdown_changes(diff, root).await.unwrap();
            let expected = (diff != "DELETE x").then_some(original);
            assert_eq!(review, [ChangeOperation::Delete {
                file_path: "x".into(),
                expected_content: expected.map(str::to_owned),
            }]);
            let arena = analyze_markdown_response(diff, root).await.unwrap();
            assert!(arena.errors.is_empty(), "{diff}: {arena:?}");
            assert_eq!(arena.operations, review);
            let json = serde_json::to_value(&arena.operations[0]).unwrap();
            assert_eq!(json.get("expectedContent"), expected.map(serde_json::Value::from).as_ref());
            assert_eq!(serde_json::from_value::<ChangeOperation>(json).unwrap(), review[0]);
            assert_eq!(arena.total_removed_lines, original.lines().count());
            assert_eq!(arena.avg_confidence, 1.0);
        }
    }

    #[tokio::test]
    async fn deletion_requires_an_existing_file_even_without_a_preimage() {
        for markdown in ["DELETE x", "--- a/x\n+++ /dev/null"] {
            assert_rejected(None, markdown, "Cannot delete 'x': file does not exist").await;
        }
    }

    #[tokio::test]
    async fn unified_creation_rejects_an_existing_file_in_review_and_arena() {
        for original in ["", "old\n"] {
            assert_rejected(
                Some(original),
                "--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+new",
                "Cannot create 'x': file already exists",
            )
            .await;
        }
    }

    #[tokio::test]
    async fn unified_creation_accepts_an_absent_target_without_writing_it() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let diff = "--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+new";
        let review = process_markdown_changes(diff, root).await.unwrap();
        assert!(matches!(
            &review[..],
            [ChangeOperation::Rewrite { file_path, content, is_new_file: true, .. }]
                if file_path == "x" && content == "new\n"
        ));
        let arena = analyze_markdown_response(diff, root).await.unwrap();
        assert!(arena.errors.is_empty());
        assert_eq!(arena.operations, review);
        let json = serde_json::to_value(&arena.operations[0]).unwrap();
        assert_eq!(json["requireAbsent"], true);
        assert_eq!(
            serde_json::from_value::<ChangeOperation>(json).unwrap(),
            review[0]
        );
        assert_eq!(arena.total_added_lines, 1);
        assert!(!dir.path().join("x").exists());
    }

    #[tokio::test]
    async fn only_unified_creations_require_absence_even_after_a_followup_edit() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let diff = "--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+old\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new";
        let staged = process_markdown_changes(diff, root).await.unwrap();
        assert!(matches!(&staged[..], [ChangeOperation::Rewrite {
            require_absent: true, content, ..
        }] if content == "new\n"));
        for command in ["CREATE", "REWRITE"] {
            let markdown = format!("{command} x\n```\nnew\n```");
            let ops = process_markdown_changes(&markdown, root).await.unwrap();
            let json = serde_json::to_value(&ops[0]).unwrap();
            assert!(json.get("requireAbsent").is_none());
            assert_eq!(
                serde_json::from_value::<ChangeOperation>(json).unwrap(),
                ops[0]
            );
        }
    }

    #[tokio::test]
    async fn review_scores_python_floor_division_as_code() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(dir.path().join("math.py"), "x = a // 2\n").unwrap();
        std::fs::write(
            dir.path().join("other.py"),
            "left = value + offset\nright = value - offset\n".repeat(6),
        )
        .unwrap();
        let diff = "--- a/math.py\n+++ b/math.py\n@@ -1 +1 @@\n-x = a // 2\n+x = a // 3";
        let ops = process_markdown_changes(diff, root).await.unwrap();
        let [ChangeOperation::Modify {
            match_info: Some(info),
            ..
        }] = &ops[..]
        else {
            panic!("missing patch telemetry: {ops:?}");
        };
        assert_ne!(info.entropy.as_ref().unwrap().z_score, 0.0);
    }

    #[tokio::test]
    async fn malformed_creation_and_deletion_report_zero_confidence() {
        assert_rejected(
            Some("old\n"),
            "--- a/x\n+++ /dev/null\n@@\n-old\n+new",
            "deletion",
        )
        .await;
        assert_rejected(
            None,
            "--- /dev/null\n+++ b/x\n@@\n context\n+new",
            "creation",
        )
        .await;
    }

    #[tokio::test]
    async fn arena_skips_invalid_files_and_scores_only_accepted_changes() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        for (path, content) in [
            ("stale", "actual\n"),
            ("existing", ""),
            ("valid", "one\ntwo\n"),
            ("edit", "    old\n"),
        ] {
            std::fs::write(dir.path().join(path), content).unwrap();
        }
        let diff = "--- a/stale
+++ /dev/null
@@ -1 +0,0 @@
-wrong
--- /dev/null
+++ b/existing
@@ -0,0 +1 @@
+new
--- a/valid
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
--- a/edit
+++ b/edit
@@ -1 +1 @@
- old
+ new";
        let arena = analyze_markdown_response(diff, root).await.unwrap();
        assert_eq!(arena.errors.len(), 2);
        assert_eq!(arena.file_count, 2);
        assert_eq!(arena.total_removed_lines, 3);
        assert_eq!(arena.total_added_lines, 1);
        assert_eq!(arena.avg_confidence, 0.985);
    }
}

/// A review owns one backup until discard, undo, or done. Paths are relative
/// and immutable so callers cannot redirect a write after validation.
pub struct StagedChange {
    root: PathBuf,
    backup: String,
    entries: Vec<StagedEntry>,
    new_dirs: std::collections::BTreeSet<PathBuf>,
}

struct StagedEntry {
    path: PathBuf,
    before: Option<Vec<u8>>,
    permissions: Option<std::fs::Permissions>,
    after: Option<String>,
}

impl StagedChange {
    pub fn files(&self) -> impl Iterator<Item = (&Path, Option<&[u8]>, Option<&str>)> {
        self.entries
            .iter()
            .map(|e| (e.path.as_path(), e.before.as_deref(), e.after.as_deref()))
    }

    pub fn verify(&self, applied: bool) -> Result<()> {
        for entry in &self.entries {
            let path = checked_target(&self.root, &entry.path)?;
            let expected = if applied {
                entry.after.as_deref().map(str::as_bytes)
            } else {
                entry.before.as_deref()
            };
            let actual = read_optional(&path)?;
            ensure!(
                actual.as_deref() == expected,
                "File changed since review: {}",
                entry.path.display()
            );
        }
        Ok(())
    }

    fn clean_dirs(&self) {
        for dir in self.new_dirs.iter().rev() {
            // Only remove still-empty directories, never follow a replaced parent.
            if checked_target(&self.root, &dir.join(".probe")).is_ok() {
                let _ = std::fs::remove_dir(self.root.join(dir));
            }
        }
    }
}

fn checked_target(root: &Path, relative: &Path) -> Result<PathBuf> {
    use std::{fs, io::ErrorKind, path::Component};
    ensure!(
        root.canonicalize()? == root && !relative.as_os_str().is_empty(),
        "Invalid review path"
    );
    let mut path = root.to_owned();
    for part in relative.components() {
        ensure!(
            matches!(part, Component::Normal(_)) && !part.as_os_str().eq_ignore_ascii_case(".git"),
            "Unsafe review path: {}",
            relative.display()
        );
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                ensure!(
                    !meta.is_symlink(),
                    "Symlink in review path: {}",
                    relative.display()
                );
                if path == root.join(relative) {
                    ensure!(meta.is_file(), "Expected a regular file");
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        ensure!(meta.nlink() == 1, "Cannot write through hard links");
                    }
                } else {
                    ensure!(meta.is_dir(), "Expected a directory");
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => (),
            Err(err) => return Err(err.into()),
        }
    }
    Ok(path)
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

pub async fn stage_operations(root: &Path, operations: &[ChangeOperation]) -> Result<StagedChange> {
    let root = root.canonicalize()?;
    ensure!(root.is_dir(), "Expected a directory");
    let mut entries = Vec::new();
    let mut paths = HashSet::new();
    let mut new_dirs = std::collections::BTreeSet::new();
    let mut add =
        |name: &str, after: Option<String>, new: bool, expected: Option<&str>| -> Result<()> {
            let path = PathBuf::from(name);
            let target = checked_target(&root, &path)?;
            ensure!(paths.insert(path.clone()), "Conflicting changes for {name}");
            let before = read_optional(&target)?;
            ensure!(before.is_none() == new, "Unexpected file existence: {name}");
            if let Some(expected) = expected {
                ensure!(
                    before.as_deref() == Some(expected.as_bytes()),
                    "Stale deletion: {name}"
                );
            }
            if before.as_deref() == after.as_deref().map(str::as_bytes) {
                return Ok(());
            }
            for dir in path
                .ancestors()
                .skip(1)
                .take_while(|p| !root.join(p).exists())
            {
                new_dirs.insert(dir.to_owned());
            }
            let permissions = before
                .as_ref()
                .map(|_| std::fs::metadata(target).map(|m| m.permissions()))
                .transpose()?;
            entries.push(StagedEntry {
                path,
                before,
                after,
                permissions,
            });
            Ok(())
        };
    for op in operations {
        match op {
            ChangeOperation::Modify {
                file_path,
                content,
                is_new_file,
                ..
            } => add(file_path, Some(content.clone()), *is_new_file, None)?,
            ChangeOperation::Rewrite {
                file_path,
                content,
                is_new_file,
                require_absent,
                ..
            } => add(
                file_path,
                Some(content.clone()),
                *is_new_file || *require_absent,
                None,
            )?,
            ChangeOperation::Delete {
                file_path,
                expected_content,
            } => add(file_path, None, false, expected_content.as_deref())?,
            ChangeOperation::Move { from_path, to_path } => {
                let source = std::fs::read_to_string(checked_target(&root, Path::new(from_path))?)?;
                add(to_path, Some(source.clone()), true, None)?;
                add(from_path, None, false, Some(&source))?;
            }
        }
    }
    let backup = backup_files(&root, paths.into_iter().collect()).await?;
    let change = StagedChange {
        root,
        backup,
        entries,
        new_dirs,
    };
    if let Err(err) = change.verify(false) {
        release_staged(&change).await?;
        return Err(err);
    }
    Ok(change)
}

async fn restore_entry(change: &StagedChange, entry: &StagedEntry) -> Result<()> {
    let target = checked_target(&change.root, &entry.path)?;
    if let Some(mode) = &entry.permissions {
        revert_file_from_backup(&change.root, &change.backup, &entry.path).await?;
        std::fs::set_permissions(target, mode.clone())?;
    } else {
        fs_utils::delete_file_if_matches(&target, entry.after.as_deref()).await?;
    }
    Ok(())
}

pub async fn apply_staged(change: &StagedChange) -> Result<()> {
    change.verify(false)?;
    for (index, entry) in change.entries.iter().enumerate() {
        let mut attempted = index;
        let result: Result<()> = async {
            let target = checked_target(&change.root, &entry.path)?;
            ensure!(
                read_optional(&target)? == entry.before,
                "Stale file: {}",
                entry.path.display()
            );
            match (&entry.before, &entry.after) {
                (Some(_), Some(text)) => {
                    // An in-place write can truncate a file even when it returns Err.
                    attempted += 1;
                    fs_utils::write_file_content(&target, text).await
                }
                (None, Some(text)) => fs_utils::create_file_exclusive(&target, text).await,
                (_, None) => {
                    fs_utils::delete_file_if_matches(
                        &target,
                        entry
                            .before
                            .as_deref()
                            .map(std::str::from_utf8)
                            .transpose()?,
                    )
                    .await
                }
            }
        }
        .await;
        if let Err(err) = result {
            let mut failures = Vec::new();
            for written in change.entries[..attempted].iter().rev() {
                if let Err(error) = restore_entry(change, written).await {
                    failures.push(error.to_string());
                }
            }
            change.clean_dirs();
            ensure!(
                failures.is_empty(),
                "{err}. Rollback failed: {}. Backup {}",
                failures.join(", "),
                change.backup
            );
            return Err(err);
        }
    }
    Ok(())
}

pub async fn revert_staged(change: &StagedChange) -> Result<()> {
    change.verify(true)?;
    for entry in change.entries.iter().rev() {
        restore_entry(change, entry).await?;
    }
    change.clean_dirs();
    Ok(())
}

pub async fn release_staged(change: &StagedChange) -> Result<()> {
    delete_backup(&change.backup).await
}

#[cfg(test)]
mod staging_tests {
    use super::*;
    use std::fs;

    fn write(path: &str, new: bool) -> ChangeOperation {
        ChangeOperation::Modify {
            file_path: path.into(),
            content: "edited\n".into(),
            is_new_file: new,
            match_info: None,
        }
    }

    #[tokio::test]
    async fn rejects_escapes_and_swapped_parents() -> Result<()> {
        let root = tempfile::tempdir()?;
        let outside = tempfile::tempdir()?;
        for name in ["a/../b", "../x", "/tmp/x", ".git/config"] {
            assert!(stage_operations(root.path(), &[write(name, true)])
                .await
                .is_err());
        }
        #[cfg(unix)]
        {
            let change = stage_operations(root.path(), &[write("link/file", true)]).await?;
            std::os::unix::fs::symlink(outside.path(), root.path().join("link"))?;
            assert!(stage_operations(root.path(), &[write("link/file", true)])
                .await
                .is_err());
            assert!(apply_staged(&change).await.is_err());
            assert!(!outside.path().join("file").exists());
            release_staged(&change).await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn apply_rolls_back_prior_writes_on_failure() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        fs::write(root.join("first"), "original")?;
        let change = stage_operations(
            root,
            &[write("first", false), write("a", true), write("a/b", true)],
        )
        .await?;
        assert!(apply_staged(&change).await.is_err());
        assert_eq!(fs::read(root.join("first"))?, b"original");
        assert!(!root.join("a").exists());
        release_staged(&change).await
    }

    #[tokio::test]
    async fn undo_restores_bytes_deletes_creations_and_refuses_stale_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let path = root.join("x");
        let original = b"\xffhello\r\n";
        fs::write(&path, original)?;
        let change = stage_operations(root, &[write("sub/new", true), write("x", false)]).await?;
        fs::write(&path, "else")?;
        assert!(apply_staged(&change).await.is_err());
        assert!(!root.join("sub/new").exists());
        fs::write(&path, original)?;
        apply_staged(&change).await?;
        assert_eq!(fs::read(&path)?, b"edited\n");
        revert_staged(&change).await?;
        assert_eq!(fs::read(&path)?, original);
        assert!(!root.join("sub").exists());
        release_staged(&change).await
    }
}
