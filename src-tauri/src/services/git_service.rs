use crate::types::{Commit, DiffOption, GitStatus};
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::env;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

pub const DEFAULT_GIT_TIMEOUT: Duration = Duration::from_secs(15);
pub const MAX_METADATA_OUTPUT_BYTES: usize = 1024 * 1024;
pub const MAX_DIFF_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 256 * 1024;

#[derive(Debug)]
enum StreamReadError {
    Io(std::io::Error),
    LimitExceeded { stream: &'static str, limit: usize },
}

#[derive(Debug)]
struct BoundedOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

async fn read_bounded<R: AsyncRead + Unpin>(
    mut reader: R,
    stream: &'static str,
    limit: usize,
) -> std::result::Result<Vec<u8>, StreamReadError> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader.read(&mut chunk).await.map_err(StreamReadError::Io)?;
        if n == 0 {
            return Ok(buf);
        }
        if buf.len().saturating_add(n) > limit {
            return Err(StreamReadError::LimitExceeded { stream, limit });
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

async fn run_bounded_command(
    program: &str,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Result<BoundedOutput> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                anyhow!("Git executable '{}' not found in PATH", program)
            } else {
                anyhow!("Failed to launch '{}': {}", program, err)
            }
        })?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("Failed to capture stdout for '{}'", program))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| anyhow!("Failed to capture stderr for '{}'", program))?;

    let wait_and_drain = async {
        tokio::try_join!(
            read_bounded(stdout, "stdout", max_stdout_bytes),
            read_bounded(stderr, "stderr", MAX_STDERR_BYTES),
            async { child.wait().await.map_err(StreamReadError::Io) }
        )
    };

    match tokio::time::timeout(timeout, wait_and_drain).await {
        Ok(Ok((stdout, stderr, status))) => Ok(BoundedOutput {
            status,
            stdout,
            stderr,
        }),
        Ok(Err(StreamReadError::LimitExceeded { stream, limit })) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(anyhow!(
                "{} {} exceeded output limit of {} bytes",
                program,
                stream,
                limit
            ))
        }
        Ok(Err(StreamReadError::Io(err))) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(anyhow!("Failed reading output from '{}': {}", program, err))
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(anyhow!(
                "{} command timed out after {:.1}s",
                program,
                timeout.as_secs_f64()
            ))
        }
    }
}

async fn run_git_bytes(cwd: &Path, args: &[&str], max_stdout_bytes: usize) -> Result<Vec<u8>> {
    let output =
        run_bounded_command("git", cwd, args, DEFAULT_GIT_TIMEOUT, max_stdout_bytes).await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.to_ascii_lowercase().contains("not a git repository") {
            return Err(anyhow!("Not a git repository: {}", stderr));
        }
        return Err(anyhow!("git command failed: {}", stderr));
    }

    Ok(output.stdout)
}

async fn run_git_command(cwd: &Path, args: &[&str], max_stdout_bytes: usize) -> Result<String> {
    let stdout = run_git_bytes(cwd, args, max_stdout_bytes).await?;
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

pub async fn get_git_version(cwd: &Path) -> Result<String> {
    let output = run_git_command(cwd, &["--version"], MAX_METADATA_OUTPUT_BYTES).await?;
    Ok(output.trim().to_string())
}

pub async fn is_git_repository(path: &Path) -> Result<bool> {
    let output = run_bounded_command(
        "git",
        path,
        &["rev-parse", "--is-inside-work-tree"],
        DEFAULT_GIT_TIMEOUT,
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await?;

    if !output.status.success() {
        return Ok(false);
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim() == "true")
}

pub async fn get_git_status(repo_path: &Path) -> Result<GitStatus> {
    let output = run_git_command(
        repo_path,
        &["status", "--porcelain"],
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await?;
    let mut status = GitStatus {
        has_staged_changes: false,
        has_unstaged_changes: false,
    };
    for line in output.lines() {
        if let Some(first_char) = line.chars().next() {
            if "MADRC".contains(first_char) {
                status.has_staged_changes = true;
            }
        }
        if line.len() > 1 {
            if let Some(second_char) = line.chars().nth(1) {
                if "MD".contains(second_char) {
                    status.has_unstaged_changes = true;
                }
            }
        }
    }
    Ok(status)
}

pub async fn get_recent_commits(repo_path: &Path, count: u32) -> Result<Vec<Commit>> {
    let log_format = "--pretty=format:%H%x1F%s%x1F%an%x1F%ar";
    let count_str = count.to_string();
    let output = run_git_command(
        repo_path,
        &["log", "-n", &count_str, log_format],
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await?;

    let commits = output
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split('\x1F').collect();
            if parts.len() == 4 {
                Some(Commit {
                    hash: parts[0].to_string(),
                    message: parts[1].to_string(),
                    author: parts[2].to_string(),
                    date: parts[3].to_string(),
                })
            } else {
                None
            }
        })
        .collect();

    Ok(commits)
}

pub async fn get_git_diff(repo_path: &Path, option: DiffOption) -> Result<String> {
    match option {
        DiffOption::Staged => {
            run_git_command(repo_path, &["diff", "--staged"], MAX_DIFF_OUTPUT_BYTES).await
        }
        DiffOption::Unstaged => run_git_command(repo_path, &["diff"], MAX_DIFF_OUTPUT_BYTES).await,
        DiffOption::Commit { hash } => {
            run_git_command(repo_path, &["show", &hash], MAX_DIFF_OUTPUT_BYTES).await
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_bare: bool,
    pub is_detached: bool,
    pub is_locked: bool,
    pub prunable: bool,
    pub is_managed: bool,
}

fn managed_worktree_root() -> Result<PathBuf> {
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .context("Could not resolve home directory")?;
    Ok(PathBuf::from(home).join(".repo-wizard").join("worktrees"))
}

fn strictly_inside(path: &Path, root: &Path) -> bool {
    path != root && path.starts_with(root)
}

pub async fn list_worktrees(repo_path: &Path) -> Result<Vec<WorktreeInfo>> {
    list_worktrees_with_root(repo_path, &managed_worktree_root()?).await
}

async fn list_worktrees_with_root(
    repo_path: &Path,
    managed_root: &Path,
) -> Result<Vec<WorktreeInfo>> {
    // NUL delimiters keep paths and lock reasons intact, even across newlines.
    // Never use a lossy conversion for paths we may later pass to Git for removal.
    let output = String::from_utf8(
        run_git_bytes(
            repo_path,
            &["worktree", "list", "--porcelain", "-z"],
            MAX_METADATA_OUTPUT_BYTES,
        )
        .await?,
    )
    .context("Git worktree list contains non-UTF-8 data")?;
    let root = managed_root.canonicalize().ok();
    let mut entries = Vec::new();
    for block in output.split("\0\0").filter(|block| !block.is_empty()) {
        let mut fields = block.split('\0');
        let path = fields
            .next()
            .and_then(|line| line.strip_prefix("worktree "))
            .context("Invalid Git worktree entry")?;
        let is_managed = root.as_ref().is_some_and(|root| {
            Path::new(path)
                .canonicalize()
                .is_ok_and(|p| strictly_inside(&p, root))
        });
        let mut entry = WorktreeInfo {
            path: path.to_owned(),
            head: String::new(),
            branch: None,
            is_main: entries.is_empty(),
            is_bare: false,
            is_detached: false,
            is_locked: false,
            prunable: false,
            is_managed,
        };
        for field in fields {
            let (key, value) = field.split_once(' ').unwrap_or((field, ""));
            match key {
                "HEAD" => entry.head = value.to_owned(),
                "branch" => {
                    entry.branch = Some(
                        value
                            .strip_prefix("refs/heads/")
                            .unwrap_or(value)
                            .to_owned(),
                    )
                }
                "bare" => entry.is_bare = true,
                "detached" => entry.is_detached = true,
                "locked" => entry.is_locked = true,
                "prunable" => entry.prunable = true,
                _ => {}
            }
        }
        entries.push(entry);
    }
    Ok(entries)
}

fn valid_ref_input(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && !value
            .chars()
            .any(|c| c.is_ascii_control() || c.is_whitespace())
}

async fn validate_new_branch(repo_path: &Path, branch: &str) -> Result<()> {
    if !valid_ref_input(branch)
        || branch.chars().count() > 120
        || branch.contains("..")
        || branch.contains("@{")
        || branch.contains('\\')
        || branch.ends_with('.')
        || branch.ends_with(".lock")
    {
        bail!("Invalid branch name. Use a valid Git branch name of up to 120 characters.");
    }
    run_git_command(
        repo_path,
        &["check-ref-format", "--branch", branch],
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await
    .map_err(|err| anyhow!("Invalid branch name '{branch}': {err}"))?;
    let local_ref = format!("refs/heads/{branch}");
    let check = run_bounded_command(
        "git",
        repo_path,
        &["show-ref", "--verify", "--quiet", &local_ref],
        DEFAULT_GIT_TIMEOUT,
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await?;
    match check.status.code() {
        Some(0) => bail!("Local branch '{branch}' already exists. Choose a new branch name."),
        Some(1) => Ok(()),
        _ => bail!(
            "Could not check local branch '{branch}': {}",
            String::from_utf8_lossy(&check.stderr)
        ),
    }
}

async fn resolve_base_commit(repo_path: &Path, base: &str) -> Result<String> {
    if !valid_ref_input(base) {
        bail!("Invalid base ref. Specify a commit, tag, or branch name.");
    }
    let commit = run_git_command(
        repo_path,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{base}^{{commit}}"),
        ],
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await
    .map_err(|err| anyhow!("Cannot resolve base ref '{base}' to a commit: {err}"))?;
    Ok(commit.trim().to_owned())
}

fn worktree_slug(name: &str) -> String {
    let mut slug = String::new();
    for c in name.chars().take(120) {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_') {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    match slug.trim_matches(['.', '-']) {
        "" => "worktree".to_owned(),
        value => value.to_owned(),
    }
}

fn worktree_target(managed_root: &Path, entries: &[WorktreeInfo], branch: &str) -> Result<PathBuf> {
    // Use the primary checkout for a stable namespace even when called from a linked one.
    let main = entries.first().context("Missing primary Git worktree")?;
    let repo = Path::new(&main.path).canonicalize()?;
    let repo_slug = worktree_slug(repo.file_name().and_then(|s| s.to_str()).unwrap_or("repo"));
    let mut hasher = DefaultHasher::new();
    repo.hash(&mut hasher);
    let namespace = format!("{repo_slug}-{:08x}", hasher.finish() as u32);

    // Check the nearest existing ancestor before creating anything inside a checkout.
    let ancestor = managed_root
        .ancestors()
        .find_map(|path| path.canonicalize().ok())
        .context("Could not resolve the managed worktree root")?;
    if ancestor.starts_with(&repo) {
        bail!("Managed worktrees must be outside the main repository");
    }
    fs::create_dir_all(managed_root)?;
    let root = managed_root.canonicalize()?;
    let parent = root.join(namespace);
    fs::create_dir_all(&parent)?;
    let parent = parent.canonicalize()?;
    if !strictly_inside(&parent, &root) || parent.starts_with(&repo) {
        bail!("Unsafe managed worktree directory: {}", parent.display());
    }

    let slug = worktree_slug(branch);
    for index in 1..=1000 {
        let target = if index == 1 {
            parent.join(&slug)
        } else {
            parent.join(format!("{slug}-{index}"))
        };
        // A dangling symlink is occupied, as is a missing but still registered checkout.
        match target.symlink_metadata() {
            Ok(_) => continue,
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
        if !entries.iter().any(|entry| Path::new(&entry.path) == target) {
            return Ok(target);
        }
    }
    bail!("No available managed worktree path for '{branch}'")
}

pub async fn create_worktree(
    repo_path: &Path,
    branch_name: &str,
    base_ref: Option<&str>,
) -> Result<WorktreeInfo> {
    create_worktree_with_root(repo_path, branch_name, base_ref, &managed_worktree_root()?).await
}

async fn create_worktree_with_root(
    repo_path: &Path,
    branch_name: &str,
    base_ref: Option<&str>,
    managed_root: &Path,
) -> Result<WorktreeInfo> {
    let branch = branch_name.trim();
    validate_new_branch(repo_path, branch).await?;
    let commit = match base_ref {
        Some(raw) => Some(resolve_base_commit(repo_path, raw.trim()).await?),
        None => None,
    };
    let entries = list_worktrees_with_root(repo_path, managed_root).await?;
    let target = worktree_target(managed_root, &entries, branch)?;
    let target_str = target
        .to_str()
        .context("Managed worktree path is not valid UTF-8")?;
    let mut args = vec!["worktree", "add", "-b", branch, "--", target_str];
    if let Some(commit) = commit.as_deref() {
        args.push(commit);
    }
    run_git_command(repo_path, &args, MAX_METADATA_OUTPUT_BYTES).await?;
    list_worktrees_with_root(repo_path, managed_root)
        .await?
        .into_iter()
        .find(|entry| {
            entry.is_managed
                && Path::new(&entry.path)
                    .canonicalize()
                    .is_ok_and(|p| p == target)
        })
        .context("Git added the worktree but it was not found in the managed worktree list")
}

// Include untracked and ignored files even when Git hides them from status.
// Use the same test before offering cleanup and immediately before removal.
pub async fn worktree_is_clean(path: &Path) -> Result<bool> {
    let status = run_git_command(
        path,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--untracked-files=normal",
            "--ignored=traditional",
            "--ignore-submodules=none",
        ],
        MAX_METADATA_OUTPUT_BYTES,
    )
    .await?;
    Ok(status.is_empty())
}

#[derive(Debug, thiserror::Error)]
pub(super) enum WorktreeRefusal {
    #[error("Worktree has uncommitted changes or ignored files. Commit, stash, or move them, or explicitly confirm force removal to discard them.")]
    Dirty,
    #[error("The worktree is locked. Unlock it in Git before removing it.")]
    Locked,
}

pub async fn remove_worktree(repo_path: &Path, worktree_path: &Path, force: bool) -> Result<()> {
    remove_worktree_with_root(repo_path, worktree_path, force, &managed_worktree_root()?).await
}

async fn remove_worktree_with_root(
    repo_path: &Path,
    worktree_path: &Path,
    force: bool,
    managed_root: &Path,
) -> Result<()> {
    let entries = list_worktrees_with_root(repo_path, managed_root).await?;
    let requested = match worktree_path.canonicalize() {
        Ok(path) => Some(path),
        Err(err) if err.kind() == ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let entry = entries
        .iter()
        .find(|entry| {
            let registered = Path::new(&entry.path);
            match &requested {
                Some(path) => registered.canonicalize().is_ok_and(|p| &p == path),
                None => entry.prunable && registered == worktree_path,
            }
        })
        .context("Path is not a registered worktree of this repository")?;
    if entry.is_main {
        bail!("Cannot remove the main repository worktree");
    }
    if entry.prunable && requested.is_some() {
        bail!("Refusing to remove a directory that replaced a missing worktree");
    }

    if entry.is_locked {
        bail!(WorktreeRefusal::Locked);
    }
    if !entry.prunable && !entry.is_managed {
        bail!("Only managed worktrees can be removed.");
    }
    if !force && !entry.prunable && !worktree_is_clean(Path::new(&entry.path)).await? {
        bail!(WorktreeRefusal::Dirty);
    }

    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", &entry.path]);
    run_git_command(repo_path, &args, MAX_METADATA_OUTPUT_BYTES).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn init_test_repo(dir: &Path) -> Result<()> {
        for args in [
            &["init"][..],
            &["config", "user.email", "test@example.com"][..],
            &["config", "user.name", "Test User"][..],
        ] {
            let out = run_bounded_command("git", dir, args, DEFAULT_GIT_TIMEOUT, 64 * 1024).await?;
            assert!(out.status.success(), "git {:?} failed", args);
        }
        Ok(())
    }

    async fn worktree_fixture(dir: &Path) -> Result<(PathBuf, PathBuf)> {
        let repo = dir.join("example repo");
        fs::create_dir(&repo)?;
        init_test_repo(&repo).await?;
        fs::write(repo.join("tracked"), "initial\n")?;
        for args in [
            &["symbolic-ref", "HEAD", "refs/heads/main"][..],
            &["add", "tracked"],
            &["commit", "--no-gpg-sign", "-m", "initial"],
        ] {
            run_git_command(&repo, args, MAX_METADATA_OUTPUT_BYTES).await?;
        }
        Ok((repo, dir.join("managed worktrees")))
    }

    #[tokio::test]
    async fn list_worktrees_identifies_primary_and_bare_repositories() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        let entries = list_worktrees_with_root(&repo, &managed).await?;
        assert_eq!(entries.len(), 1);
        let main = &entries[0];
        assert!(main.is_main && !main.is_managed && !main.is_bare);
        assert!(!main.is_locked && !main.is_detached && !main.prunable);
        assert_eq!(main.branch.as_deref(), Some("main"));
        assert_eq!(main.head, get_recent_commits(&repo, 1).await?[0].hash);
        assert_eq!(Path::new(&main.path).canonicalize()?, repo.canonicalize()?);
        assert!(!managed.exists());
        assert!(!list_worktrees_with_root(&repo, &repo).await?[0].is_managed);

        let bare = dir.path().join("bare.git");
        fs::create_dir(&bare)?;
        run_git_command(&bare, &["init", "--bare"], MAX_METADATA_OUTPUT_BYTES).await?;
        let entries = list_worktrees_with_root(&bare, &managed).await?;
        assert!(entries[0].is_bare && entries[0].is_main);
        assert_eq!(entries[0].branch, None);
        Ok(())
    }

    #[tokio::test]
    async fn create_worktree_uses_resolved_base_and_distinct_managed_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        fs::write(repo.join("tracked"), "second\n")?;
        run_git_command(
            &repo,
            &["commit", "--no-gpg-sign", "-am", "second"],
            MAX_METADATA_OUTPUT_BYTES,
        )
        .await?;
        let created =
            create_worktree_with_root(&repo, "  feature/one  ", Some(" HEAD~1 "), &managed).await?;
        let path = Path::new(&created.path);
        assert!(created.is_managed && !created.is_main && !created.is_detached);
        assert_eq!(created.branch.as_deref(), Some("feature/one"));
        assert_eq!(created.head, get_recent_commits(&repo, 2).await?[1].hash);
        assert!(path.canonicalize()?.starts_with(managed.canonicalize()?));
        assert!(path.ends_with("feature-one"));
        assert!(path
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("example-repo-"));
        assert_eq!(fs::read_to_string(path.join("tracked"))?, "initial\n");
        fs::write(path.join("tracked"), "linked only\n")?;
        assert_eq!(fs::read_to_string(repo.join("tracked"))?, "second\n");
        assert!(
            run_git_command(&repo, &["status", "--porcelain"], MAX_METADATA_OUTPUT_BYTES)
                .await?
                .is_empty()
        );

        let duplicate = create_worktree_with_root(&repo, "feature/one", None, &managed)
            .await
            .unwrap_err();
        assert!(duplicate.to_string().contains("already exists"));
        let second = create_worktree_with_root(path, "feature--one", None, &managed).await?;
        assert_eq!(
            Path::new(&second.path),
            path.with_file_name("feature-one-2")
        );
        assert_eq!(second.head, created.head);
        assert_eq!(list_worktrees_with_root(&repo, &managed).await?.len(), 3);
        Ok(())
    }

    #[tokio::test]
    async fn create_worktree_rejects_invalid_input_before_allocating_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        for name in [
            "",
            "   ",
            "-foo",
            "../evil",
            "a..b",
            "a@{b",
            "a\\b",
            "a.",
            "a.lock",
            "a b",
            "a\x7fb",
            "a:b",
            "a//b",
            &"x".repeat(121),
        ] {
            let err = create_worktree_with_root(&repo, name, None, &managed)
                .await
                .unwrap_err();
            assert!(
                err.to_string().contains("Invalid branch name"),
                "{name}: {err}"
            );
        }
        for base in [
            "",
            " --help",
            "HEAD main",
            "a\x01b",
            "unknown-ref",
            "HEAD:tracked",
        ] {
            let err = create_worktree_with_root(&repo, "topic", Some(base), &managed)
                .await
                .unwrap_err();
            assert!(err.to_string().contains("base ref"), "{base}: {err}");
        }
        assert!(!managed.exists());
        assert_eq!(list_worktrees_with_root(&repo, &managed).await?.len(), 1);
        assert!(
            create_worktree_with_root(&repo, "topic", None, &repo.join("nested"))
                .await
                .is_err()
        );
        assert!(!repo.join("nested").exists());
        validate_new_branch(&repo, "topic").await?;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_worktree_refuses_symlink_escape_and_skips_dangling_links() -> Result<()> {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        let entries = list_worktrees_with_root(&repo, &managed).await?;
        let target = worktree_target(&managed, &entries, "topic")?;
        let parent = target.parent().unwrap();
        fs::remove_dir(parent)?;
        symlink(dir.path(), parent)?;
        assert!(create_worktree_with_root(&repo, "topic", None, &managed)
            .await
            .is_err());
        assert!(!dir.path().join("topic").exists());
        fs::remove_file(parent)?;
        fs::create_dir(parent)?;
        symlink(dir.path().join("missing"), &target)?;
        let created = create_worktree_with_root(&repo, "topic", None, &managed).await?;
        assert_eq!(Path::new(&created.path), parent.join("topic-2"));
        Ok(())
    }

    #[tokio::test]
    async fn remove_worktree_guards_main_unregistered_and_dirty_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        let linked = create_worktree_with_root(&repo, "topic", None, &managed).await?;
        let path = Path::new(&linked.path);
        let err = remove_worktree_with_root(path, &repo, true, &managed)
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Cannot remove the main repository worktree"
        );
        for invalid in [&managed, &managed.join("missing"), &path.join("tracked")] {
            let err = remove_worktree_with_root(&repo, invalid, true, &managed)
                .await
                .unwrap_err();
            assert!(err.to_string().contains("not a registered worktree"));
        }
        fs::write(path.join("tracked"), "dirty")?;
        fs::write(path.join("new file"), "untracked")?;
        let err = remove_worktree_with_root(&repo, path, false, &managed)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("uncommitted changes") && err.to_string().contains("force")
        );
        assert_eq!(fs::read_to_string(path.join("tracked"))?, "dirty");
        assert!(path.join("new file").exists());
        remove_worktree_with_root(&repo, path, true, &managed).await?;
        assert!(!path.exists());
        assert_eq!(list_worktrees_with_root(&repo, &managed).await?.len(), 1);
        let clean = create_worktree_with_root(&repo, "clean", None, &managed).await?;
        let path = Path::new(&clean.path);
        remove_worktree_with_root(path, path, false, &managed).await?;
        assert!(!path.exists());
        assert_eq!(list_worktrees_with_root(&repo, &managed).await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn remove_worktree_protects_untracked_files_hidden_by_git_config() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        let linked = create_worktree_with_root(&repo, "topic", None, &managed).await?;
        let path = Path::new(&linked.path);
        run_git_command(
            &repo,
            &["config", "status.showUntrackedFiles", "no"],
            MAX_METADATA_OUTPUT_BYTES,
        )
        .await?;
        fs::write(path.join("untracked"), "keep")?;
        let err = remove_worktree_with_root(&repo, path, false, &managed)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("uncommitted changes"));
        assert_eq!(fs::read_to_string(path.join("untracked"))?, "keep");
        Ok(())
    }

    #[tokio::test]
    async fn remove_worktree_protects_gitignored_untracked_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        fs::write(repo.join(".gitignore"), ".env\n.local/\n")?;
        run_git_command(&repo, &["add", ".gitignore"], MAX_METADATA_OUTPUT_BYTES).await?;
        run_git_command(
            &repo,
            &["commit", "-m", "ignore local secrets"],
            MAX_METADATA_OUTPUT_BYTES,
        )
        .await?;
        let linked = create_worktree_with_root(&repo, "secrets", None, &managed).await?;
        let path = Path::new(&linked.path);
        fs::write(path.join(".env"), "API_KEY=secret\n")?;
        fs::create_dir_all(path.join(".local"))?;
        fs::write(path.join(".local/db.sqlite"), "sqlite")?;

        let err = remove_worktree_with_root(&repo, path, false, &managed)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("uncommitted changes") && err.to_string().contains("force")
        );
        assert_eq!(fs::read_to_string(path.join(".env"))?, "API_KEY=secret\n");
        assert_eq!(fs::read_to_string(path.join(".local/db.sqlite"))?, "sqlite");

        remove_worktree_with_root(&repo, path, true, &managed).await?;
        assert!(!path.exists());
        assert_eq!(list_worktrees_with_root(&repo, &managed).await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn detached_locked_and_prunable_worktrees_preserve_git_registration() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let (repo, managed) = worktree_fixture(dir.path()).await?;
        let external = dir.path().join("external checkout");
        let path = external.to_str().unwrap();
        run_git_command(
            &repo,
            &[
                "worktree",
                "add",
                "--detach",
                "--lock",
                "--reason",
                "offline\nbackup",
                "--",
                path,
                "HEAD",
            ],
            MAX_METADATA_OUTPUT_BYTES,
        )
        .await?;
        let entries = list_worktrees_with_root(&repo, &managed).await?;
        let linked = &entries[1];
        assert!(linked.is_locked && linked.is_detached);
        assert!(!linked.is_main && !linked.is_managed && !linked.prunable);
        assert_eq!(linked.branch, None);
        assert!(remove_worktree_with_root(&repo, &external, true, &managed)
            .await
            .is_err());
        run_git_command(
            &repo,
            &["worktree", "unlock", "--", path],
            MAX_METADATA_OUTPUT_BYTES,
        )
        .await?;
        fs::remove_dir_all(&external)?;
        let entries = list_worktrees_with_root(&repo, &managed).await?;
        assert!(entries[1].prunable);
        let registered = Path::new(&entries[1].path);
        assert!(
            remove_worktree_with_root(&repo, &registered.join("missing"), true, &managed)
                .await
                .is_err()
        );
        fs::create_dir(&external)?;
        fs::write(external.join("unrelated"), "keep")?;
        assert!(remove_worktree_with_root(&repo, registered, true, &managed)
            .await
            .is_err());
        assert!(external.join("unrelated").exists());
        fs::remove_dir_all(&external)?;
        remove_worktree_with_root(&repo, registered, false, &managed).await?;
        assert_eq!(list_worktrees_with_root(&repo, &managed).await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn normal_repo_status_log_and_diff() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        init_test_repo(root).await?;

        assert!(is_git_repository(root).await?);

        fs::write(root.join("hello.txt"), "line1\n")?;
        let add = run_bounded_command(
            "git",
            root,
            &["add", "hello.txt"],
            DEFAULT_GIT_TIMEOUT,
            64 * 1024,
        )
        .await?;
        assert!(add.status.success());
        let commit = run_bounded_command(
            "git",
            root,
            &["commit", "-m", "Initial commit"],
            DEFAULT_GIT_TIMEOUT,
            64 * 1024,
        )
        .await?;
        assert!(commit.status.success());

        // Stage one change and make another unstaged change.
        fs::write(root.join("hello.txt"), "line1\nstaged\n")?;
        let add2 = run_bounded_command(
            "git",
            root,
            &["add", "hello.txt"],
            DEFAULT_GIT_TIMEOUT,
            64 * 1024,
        )
        .await?;
        assert!(add2.status.success());
        fs::write(root.join("hello.txt"), "line1\nstaged\nunstaged\n")?;

        let status = get_git_status(root).await?;
        assert!(status.has_staged_changes);
        assert!(status.has_unstaged_changes);

        let commits = get_recent_commits(root, 5).await?;
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].message, "Initial commit");
        assert_eq!(commits[0].author, "Test User");

        let staged_diff = get_git_diff(root, DiffOption::Staged).await?;
        assert!(staged_diff.contains("+staged"));

        let unstaged_diff = get_git_diff(root, DiffOption::Unstaged).await?;
        assert!(unstaged_diff.contains("+unstaged"));

        let commit_diff = get_git_diff(
            root,
            DiffOption::Commit {
                hash: commits[0].hash.clone(),
            },
        )
        .await?;
        assert!(commit_diff.contains("Initial commit"));
        assert!(commit_diff.contains("+line1"));
        Ok(())
    }

    #[tokio::test]
    async fn non_repo_and_missing_executable_return_clear_errors() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert!(!is_git_repository(dir.path()).await?);

        let err = get_git_status(dir.path()).await.unwrap_err();
        assert!(
            err.to_string()
                .to_ascii_lowercase()
                .contains("not a git repository"),
            "unexpected error: {err}"
        );

        let missing = run_bounded_command(
            "definitely-nonexistent-git-binary-rw-test",
            dir.path(),
            &["--version"],
            Duration::from_secs(2),
            1024,
        )
        .await
        .unwrap_err();
        assert!(
            missing.to_string().contains("not found"),
            "unexpected error: {missing}"
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bounded_command_enforces_timeout_and_output_limit() -> Result<()> {
        let dir = tempfile::tempdir()?;

        // Timeout termination test.
        let started = std::time::Instant::now();
        let timeout_err = run_bounded_command(
            "sh",
            dir.path(),
            &["-c", "sleep 5"],
            Duration::from_millis(150),
            1024,
        )
        .await
        .unwrap_err();
        assert!(
            timeout_err.to_string().contains("timed out"),
            "unexpected timeout error: {timeout_err}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "timeout took too long: {:?}",
            started.elapsed()
        );

        // Oversized output must fail rather than returning truncated bytes.
        let limit_err = run_bounded_command(
            "sh",
            dir.path(),
            &["-c", "head -c 4096 /dev/zero | tr '\\0' 'a'"],
            Duration::from_secs(5),
            512,
        )
        .await
        .unwrap_err();
        assert!(
            limit_err.to_string().contains("exceeded output limit"),
            "unexpected limit error: {limit_err}"
        );

        // Concurrent stdout + stderr writes under limit should complete without pipe deadlock.
        let both = run_bounded_command(
            "sh",
            dir.path(),
            &[
                "-c",
                "head -c 80000 /dev/zero | tr '\\0' 'x'; head -c 80000 /dev/zero | tr '\\0' 'e' >&2",
            ],
            Duration::from_secs(5),
            128 * 1024,
        )
        .await?;
        assert!(both.status.success());
        assert_eq!(both.stdout.len(), 80_000);
        assert_eq!(both.stderr.len(), 80_000);
        Ok(())
    }
}
