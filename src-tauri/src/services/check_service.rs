//! Non-interactive checks. Keep the shell contract in sync with run_verify_command.
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
};
use tokio::sync::Notify;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRequest {
    pub run_id: String,
    pub root_path: PathBuf,
    pub command: String,
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum CheckEvent {
    Output(Vec<u8>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckOutcome {
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub elapsed_ms: u64,
    pub timed_out: bool,
    pub cancelled: bool,
    pub tail: String,
    #[serde(skip)]
    pub(crate) summary: super::trial_check::CheckSummary,
    #[serde(skip)]
    pub(crate) excerpt: String,
}

static RUNS: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> = LazyLock::new(Default::default);

pub fn cancel_check(run_id: &str) {
    if let Some(cancel) = RUNS.lock().unwrap().get(run_id) {
        cancel.notify_one();
    }
}

#[cfg(unix)]
struct Registration(String);
#[cfg(unix)]
impl Drop for Registration {
    fn drop(&mut self) {
        RUNS.lock().unwrap().remove(&self.0);
    }
}

#[cfg(not(unix))]
pub async fn run_check<F: Fn(CheckEvent) + Send + Sync + 'static>(
    _: CheckRequest,
    _: F,
) -> Result<CheckOutcome> {
    anyhow::bail!("Checks require a Unix shell")
}

#[cfg(unix)]
pub async fn run_check<F: Fn(CheckEvent) + Send + Sync + 'static>(
    req: CheckRequest,
    on_event: F,
) -> Result<CheckOutcome> {
    use anyhow::ensure;
    use std::{
        path::Path,
        process::Stdio,
        time::{Duration, Instant},
    };
    use tokio::{
        io::AsyncReadExt,
        net::unix::pipe::Receiver,
        process::Command,
        time::{sleep, timeout},
    };

    ensure!(
        !req.command.trim().is_empty(),
        "Verification command is empty"
    );
    ensure!(!req.run_id.is_empty(), "Missing check id");
    let cancel = Arc::new(Notify::new());
    {
        let mut runs = RUNS.lock().unwrap();
        ensure!(!runs.contains_key(&req.run_id), "Check already running");
        runs.insert(req.run_id.clone(), cancel.clone());
    }
    let _registration = Registration(req.run_id);
    let started = Instant::now();
    let (read, write) = std::io::pipe()?;
    let mut reader = Receiver::from_owned_fd(read.into())?;
    let shell = if Path::new("/bin/bash").is_file() {
        "/bin/bash"
    } else {
        "/bin/sh"
    };
    let mut cmd = Command::new(shell);
    super::trial_diff::clear_git_env(cmd.as_std_mut());
    let mut child = cmd
        .env("PATH", super::acp_service::build_enriched_path())
        .args(["-c", &req.command])
        .current_dir(req.root_path)
        .stdin(Stdio::null())
        .stdout(write.try_clone()?)
        .stderr(write)
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    // The command keeps its copies of the pipe's write end. While it lives the
    // reader never sees the end, and every check waits out the drain timeout.
    drop(cmd);

    let _group = super::trial_process::ProcessGroup::watch(&child)?;
    // Only the parser sees raw bytes. Bound its input independently of the
    // redacted stream so a value resembling a test count cannot change evidence.
    const LIMIT: usize = 4 * 1024 * 1024;
    const TAIL: usize = 16 * 1024;
    let mut raw = Vec::new();
    let mut raw_tail = Vec::new();
    let mut tail = Vec::new();
    let mut excerpt = Vec::new();
    let mut redactor = super::trial_sanitize::SanitizingStream::check();
    let mut publish = |bytes: Vec<u8>| {
        if bytes.is_empty() {
            return;
        }
        tail.extend_from_slice(&bytes);
        tail.drain(..tail.len().saturating_sub(TAIL));
        excerpt.extend_from_slice(&bytes[..bytes.len().min(LIMIT - excerpt.len())]);
        on_event(CheckEvent::Output(bytes));
    };
    let (status, cancelled) = {
        let drain = async {
            let mut buf = [0; 8192];
            loop {
                let count = reader.read(&mut buf).await?;
                if count == 0 {
                    return std::io::Result::Ok(());
                }
                raw.extend_from_slice(&buf[..count.min(LIMIT - raw.len())]);
                raw_tail.extend_from_slice(&buf[..count]);
                raw_tail.drain(..raw_tail.len().saturating_sub(TAIL));
                publish(redactor.push(&buf[..count]));
            }
        };
        let wait = async {
            let cancelled = tokio::select! {
                status = child.wait() => return status.map(|s| (Some(s), false)),
                _ = cancel.notified() => true,
                _ = sleep(Duration::from_secs(req.timeout_secs.unwrap_or(600))) => false,
            };
            if let Some(pgid) = child
                .id()
                .and_then(|p| i32::try_from(p).ok())
                .filter(|p| *p > 1)
            {
                unsafe extern "C" {
                    fn kill(pid: i32, sig: i32) -> i32;
                }
                // SAFETY: process_group(0) created this child's own group and -pgid is below -1.
                unsafe {
                    kill(-pgid, 9);
                }
            }
            let _ = child.kill().await;
            Ok((None, cancelled))
        };
        tokio::pin!(drain, wait);
        tokio::select! {
            result = &mut wait => {
                // Descendants may outlive their shell with the pipe still open.
                if let Ok(rest) = timeout(Duration::from_millis(200), drain).await { rest?; }
                result?
            },
            drained = &mut drain => { drained?; wait.await? }
        }
    };
    publish(redactor.finish());
    let evidence = if raw.len() == LIMIT { &raw_tail } else { &raw };
    let summary = super::trial_check::parse_summary(&String::from_utf8_lossy(evidence));
    Ok(CheckOutcome {
        summary,
        excerpt: super::trial_sanitize::sanitize_redacted_plain(&String::from_utf8_lossy(&excerpt))
            .lines()
            .take(12)
            .collect::<Vec<_>>()
            .join("\n")
            .chars()
            .take(4096)
            .collect(),
        passed: status.is_some_and(|s| s.success()),
        exit_code: status.and_then(|s| s.code()),
        elapsed_ms: started.elapsed().as_millis() as u64,
        timed_out: status.is_none() && !cancelled,
        cancelled,
        tail: super::trial_sanitize::sanitize_redacted_plain(&String::from_utf8_lossy(&tail)),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;
    fn request(cmd: &str) -> CheckRequest {
        CheckRequest {
            run_id: uuid::Uuid::new_v4().to_string(),
            root_path: ".".into(),
            command: cmd.into(),
            timeout_secs: Some(5),
        }
    }

    #[tokio::test]
    async fn check_matches_harness_runner() -> Result<()> {
        let req = request("printf '%s\\n' \"$0\" \"$PATH\"; exit 7");
        let original =
            crate::services::harness_service::run_verify_command(&req.root_path, &req.command, 5)
                .await?;
        let check = run_check(req, |_| {}).await?;
        // A PATH component may itself be the value of another variable.
        assert_eq!(
            check.tail,
            crate::services::trial_sanitize::redact(&original.raw_output)
        );
        assert_eq!(check.exit_code, original.exit_code);
        assert_eq!(check.exit_code, Some(7));
        Ok(())
    }

    #[tokio::test]
    async fn timeout_has_no_verdict() -> Result<()> {
        let mut req = request("sleep 30");
        req.timeout_secs = Some(1);
        let result = run_check(req, |_| {}).await?;
        assert!(
            result.timed_out && !result.cancelled && !result.passed && result.exit_code.is_none()
        );
        Ok(())
    }

    #[tokio::test]
    async fn cancellation_kills_the_group() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut req = request("(sleep 0.4; touch survived) & echo started; wait");
        req.root_path = dir.path().to_owned();
        let id = req.run_id.clone();
        let result = run_check(req, move |_| cancel_check(&id)).await?;
        assert!(
            result.cancelled && !result.timed_out && !result.passed && result.exit_code.is_none()
        );
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(!dir.path().join("survived").exists());
        Ok(())
    }

    #[tokio::test]
    async fn background_pipe_has_bounded_drain() -> Result<()> {
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            run_check(request("echo ok; sleep 30 &"), |_| {}),
        )
        .await??;
        assert!(result.passed);
        assert_eq!(result.tail, "ok\n");
        Ok(())
    }

    #[tokio::test]
    async fn a_finished_check_returns_without_the_drain_wait() -> Result<()> {
        let mut fastest = u64::MAX;
        for _ in 0..5 {
            let result = run_check(request("echo ok"), |_| {}).await?;
            assert!(result.passed);
            fastest = fastest.min(result.elapsed_ms);
        }
        // The drain wait is 200 ms, so a check that hits it can never be faster.
        assert!(fastest < 200, "{fastest} ms");
        Ok(())
    }

    #[tokio::test]
    async fn merged_output_keeps_only_last_16k() -> Result<()> {
        let result = run_check(
            request("printf '%20000s' a; printf b >&2; printf c"),
            |_| {},
        )
        .await?;
        assert_eq!(result.tail.len(), 16384);
        assert!(result.tail.ends_with("abc"));
        Ok(())
    }
}
