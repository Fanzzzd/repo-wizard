use crate::types::{Commit, DiffOption, GitStatus};
use anyhow::{anyhow, Result};
use std::io::ErrorKind;
use std::path::Path;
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

async fn run_git_command(cwd: &Path, args: &[&str], max_stdout_bytes: usize) -> Result<String> {
    let output =
        run_bounded_command("git", cwd, args, DEFAULT_GIT_TIMEOUT, max_stdout_bytes).await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.to_ascii_lowercase().contains("not a git repository") {
            return Err(anyhow!("Not a git repository: {}", stderr));
        }
        return Err(anyhow!("git command failed: {}", stderr));
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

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
