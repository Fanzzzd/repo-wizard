use super::{app::*, demo, diff, TuiArgs};
use anyhow::{ensure, Context, Result};
use repo_wizard::{
    services::{
        acp_service,
        check_service::{self, CheckOutcome, CheckRequest},
        harness_service,
        review_service::{self as review, StagedChange},
    },
    types::*,
};
use std::{
    fs::{File, TryLockError},
    path::Path,
    process::Command,
    time::Instant,
};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

/// The harness records verified and raw output, but no numeric failure code.
/// Never fabricate one. Only verified runs have a known zero exit status.
pub struct Executed {
    code: Option<i32>,
    stale: bool,
}
impl Executed {
    fn harness(run: &HarnessRunResult) -> Option<Self> {
        run.verify_cmd.as_ref()?;
        run.verify_output.as_ref()?;
        Some(Self {
            code: (run.success && run.verified).then_some(0),
            stale: false,
        })
    }
    fn manual(check: &CheckOutcome) -> Option<Self> {
        (!check.cancelled && !check.timed_out).then_some(Self {
            code: check.exit_code,
            stale: false,
        })
    }
    pub fn passed(&self) -> bool {
        self.code == Some(0) && !self.stale
    }
    pub fn stale(&self) -> bool {
        self.stale
    }
    pub fn code(&self) -> Option<i32> {
        self.code
    }
    #[cfg(test)]
    pub fn fixture(code: i32) -> Self {
        Self {
            code: Some(code),
            stale: false,
        }
    }
}

pub enum Message {
    Progress(HarnessStreamEvent),
    Result(Box<Result<HarnessRunResult>>),
    Check(Result<CheckOutcome>),
}

pub struct LiveEngine {
    config: Option<AcpAgentConfig>,
    model: Option<String>,
    auto: bool,
    tx: UnboundedSender<Message>,
    pub rx: UnboundedReceiver<Message>,
    start: Option<Instant>,
    folder_lock: Option<FolderLock>,
    _temp: Option<demo::Sample>,
}

pub trait Engine {
    async fn execute(&mut self, app: &mut App, effect: Effect) -> Result<()>;
    async fn receive(&mut self, app: &mut App, message: Message);
}

fn branch(root: &Path) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(["symbolic-ref", "--short", "-q", "HEAD"])
        .output();
    match output {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).trim().into(),
        Ok(out) if out.status.code() == Some(1) => "detached".into(),
        _ => "local".into(),
    }
}

#[derive(Debug)]
struct FolderLock(File);

impl Drop for FolderLock {
    fn drop(&mut self) {
        // A concurrent fork can briefly retain a duplicate descriptor until exec.
        let _ = self.0.unlock();
    }
}

#[cfg(unix)]
fn current_uid() -> u32 {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: geteuid takes no arguments and returns the effective user ID.
    unsafe { geteuid() }
}

#[cfg(unix)]
fn open_lock_file(temp: &Path, name: &str) -> Result<File> {
    use std::{
        fs::DirBuilder,
        io::ErrorKind,
        os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    };

    let uid = current_uid();
    let dir = temp.join(format!("rw-tui-locks-{uid}"));
    if let Err(err) = DirBuilder::new().mode(0o700).create(&dir) {
        if err.kind() != ErrorKind::AlreadyExists {
            return Err(err.into());
        }
    }
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && !meta.is_symlink() && meta.uid() == uid && meta.mode() & 0o777 == 0o700,
        "Unsafe lock directory {}. Expected a real directory owned by UID {uid} with mode 0700.",
        dir.display()
    );
    let path = dir.join(name);
    match path.symlink_metadata() {
        Ok(meta) => ensure!(
            meta.is_file() && meta.uid() == uid && meta.nlink() == 1 && meta.mode() & 0o077 == 0,
            "Unsafe lock file: {}",
            path.display()
        ),
        Err(err) if err.kind() == ErrorKind::NotFound => (),
        Err(err) => return Err(err.into()),
    }

    // O_NOFOLLOW protects the final component even if it changes after the check.
    // Its value depends on both the OS and the Linux architecture.
    let no_follow = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos" | "ios" | "freebsd" | "openbsd" | "netbsd" | "dragonfly", _) => 0x0100,
        ("linux" | "android", "arm" | "aarch64" | "powerpc" | "powerpc64" | "m68k") => 0x8000,
        ("linux" | "android" | "solaris" | "illumos", _) => 0x20000,
        (os, _) => anyhow::bail!("Cannot safely open a lock file on {os}."),
    };
    Ok(File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(no_follow)
        .open(path)?)
}

#[cfg(not(unix))]
fn open_lock_file(temp: &Path, name: &str) -> Result<File> {
    Ok(File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(temp.join(name))?)
}

fn lock_folder(root: &Path) -> Result<FolderLock> {
    // FNV-1a keeps the filename stable across processes and Rust versions.
    let root = root.canonicalize()?;
    let key = root
        .as_os_str()
        .as_encoded_bytes()
        .iter()
        .fold(0xcbf29ce484222325_u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
        });
    // Keep the file in place. Unlinking it could let two sessions lock different inodes.
    let file = open_lock_file(&std::env::temp_dir(), &format!("rw-tui-{key:016x}.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(FolderLock(file)),
        Err(TryLockError::WouldBlock) => anyhow::bail!(
            "Another rw session is running in this folder. Try rw tui --repo WORKTREE."
        ),
        Err(TryLockError::Error(err)) => Err(err.into()),
    }
}

impl LiveEngine {
    pub async fn init(args: &TuiArgs) -> Result<(Self, App)> {
        let sample = args.demo.then(demo::prepare).transpose()?;
        let missing_node = sample.as_ref().is_some_and(|s| !s.node);
        let auto = !args.no_verify && !missing_node;
        let root = match &sample {
            Some(s) => s.root.clone(),
            None => args.repo.canonicalize()?,
        };
        ensure!(root.is_dir(), "Expected a repository directory");
        let config = if let Some(s) = &sample {
            Some(s.agent.clone())
        } else if let Some(name) = &args.agent {
            Some(crate::agent_config(name)?)
        } else {
            acp_service::discover_acp_agents()
                .into_iter()
                .find(|a| {
                    a.available && !crate::sanitize_doctor_command(&a.command).starts_with("npx")
                })
                .map(|a| AcpAgentConfig {
                    id: a.id,
                    name: a.name,
                    command: a.command,
                    args: a.args,
                    env: None,
                })
        };
        let agent = if args.demo {
            demo::AGENT.into()
        } else {
            config
                .as_ref()
                .map(|a| crate::sanitize_doctor_command(&a.command))
                .unwrap_or_default()
        };
        let folder = Folder {
            command: if auto {
                args.verify
                    .clone()
                    .or_else(|| harness_service::detect_verify_command(&root))
            } else {
                None
            },
            branch: if args.demo {
                "main".into()
            } else {
                branch(&root)
            },
            root,
        };
        let title = if args.demo && args.goal.is_none() {
            demo::TITLE
        } else {
            ""
        };
        let turn = Turn::new(
            title,
            args.goal
                .as_deref()
                .unwrap_or(if args.demo { demo::GOAL } else { "" }),
        );
        let app = App {
            project: folder
                .root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            agent,
            demo: args.demo,
            missing_node,
            max_turns: args.max_turns,
            folder,
            turn,
            receipts: vec![],
            quit_armed: false,
            overlay: None,
            scroll: 0,
            file: 0,
            confirm: None,
            quitting: false,
        };
        let (tx, rx) = unbounded_channel();
        Ok((
            Self {
                config,
                model: args.model.clone(),
                auto,
                tx,
                rx,
                start: None,
                folder_lock: None,
                _temp: sample,
            },
            app,
        ))
    }

    pub fn tick(&self, app: &mut App) {
        if let Some(start) = self.start {
            let turn = &mut app.turn;
            turn.elapsed = start.elapsed().as_secs();
            if turn.cancelling {
                cancel(turn);
            }
        }
    }
    pub async fn close(&mut self, app: &mut App) -> Result<()> {
        // Do not abort a harness future while its transaction is on disk.
        cancel(&mut app.turn);
        while app.busy() {
            tokio::select! {
                Some(event)=self.rx.recv()=>self.receive(app,event).await,
                _=tokio::time::sleep(std::time::Duration::from_millis(50))=>self.tick(app),
            }
        }
        release(&mut app.turn).await
    }

    async fn run(&mut self, app: &mut App) -> Result<()> {
        let config = self
            .config
            .clone()
            .context("No agent found. Run `rw doctor`.")?;
        let max_turns = Some(app.max_turns);
        let turn = &mut app.turn;
        ensure!(!turn.goal.text.trim().is_empty(), "Enter a goal first.");
        let lock = lock_folder(&app.folder.root)?;
        release(turn).await?;
        let run_id = uuid::Uuid::new_v4().to_string();
        let request = HarnessRunRequest {
            config,
            run_id: run_id.clone(),
            root_path: app.folder.root.to_string_lossy().into_owned(),
            prompt: turn.goal.text.clone(),
            model_id: self.model.clone(),
            settings: IgnoreSettings::default(),
            max_turns,
            verify_cmd: app.folder.command.clone(),
            auto_verify: self.auto,
            pack_mode: HarnessPackMode::AutoCast,
            token_budget: None,
            keep_changes: false,
            keep_failed: false,
            responses_url: None,
            reasoning_effort: None,
            api_key: None,
            extra_headers: None,
            max_full: None,
            max_skeleton: None,
            verify_timeout_secs: None,
            hybrid: false,
            terminal_mode: false,
            max_tool_calls: None,
            editable_root: None,
        };
        turn.run_id = Some(run_id);
        turn.phase = Phase::Running;
        turn.outcome = Outcome::default();
        turn.step = 0;
        turn.attempt = 1;
        turn.elapsed = 0;
        turn.packed.clear();
        turn.notice.clear();
        self.folder_lock = Some(lock);
        self.start = Some(Instant::now());
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let progress = tx.clone();
            let result = harness_service::run_harness_loop(request, move |event| {
                if !matches!(
                    event,
                    HarnessStreamEvent::Chunk(_) | HarnessStreamEvent::Thought(_)
                ) {
                    let _ = progress.send(Message::Progress(event));
                }
            })
            .await;
            let _ = tx.send(Message::Result(Box::new(result)));
        });
        Ok(())
    }
}

fn cancel(turn: &mut Turn) {
    if let Some(id) = &turn.run_id {
        turn.cancelling = true;
        turn.notice = "Cancelling. Waiting for file cleanup.".into();
        acp_service::cancel_acp_run(id);
        check_service::cancel_check(id);
    }
}
fn staged(turn: &Turn) -> Result<&StagedChange> {
    turn.outcome.staged.as_ref().context("No staged change.")
}
async fn release(turn: &mut Turn) -> Result<()> {
    if let Some(stage) = &turn.outcome.staged {
        review::release_staged(stage).await?;
    }
    turn.outcome.staged = None;
    Ok(())
}
fn invalidate(turn: &mut Turn) {
    if let Some(check) = &mut turn.outcome.check {
        check.stale = true;
    }
    if turn.phase.pending() {
        turn.phase = Phase::Unchecked;
    }
}

async fn finish(app: &mut App, result: HarnessRunResult) -> Result<()> {
    let turn = &mut app.turn;
    if let Some(err) = &result.error {
        if result.operations.is_empty()
            && (err.contains("No edits parsed") || err.contains("No operations in proposal"))
        {
            turn.phase = Phase::NoChange;
            return Ok(());
        }
        ensure!(
            // A rejected repair leaves the first checked proposal in operations.
            // A failed restore, in contrast, must never produce an acceptable change.
            !err.contains("Rollback incomplete")
                && (err.starts_with("verify failed:") || err.starts_with("apply failed:"))
                && result.verify_output.is_some()
                && !result.operations.is_empty(),
            "{}",
            err.lines().next().unwrap_or("Run failed")
        );
    }
    if result.operations.is_empty() {
        turn.phase = Phase::NoChange;
        return Ok(());
    }
    let staged = review::stage_operations(&app.folder.root, &result.operations).await?;
    let files = staged
        .files()
        .map(|(p, a, b)| diff::compare(p, a, b))
        .collect::<Vec<_>>();
    app.folder.command.clone_from(&result.verify_cmd);
    turn.outcome = Outcome {
        files,
        staged: Some(staged),
        check: Executed::harness(&result),
        turns: result.turns,
        diagnostic: if result.verified {
            String::new()
        } else {
            result
                .verify_output
                .unwrap_or_default()
                .lines()
                .take(8)
                .collect::<Vec<_>>()
                .join("\n")
        },
        rechecked: false,
    };
    turn.phase = turn.outcome.verdict();
    if turn.phase == Phase::NoChange {
        release(turn).await?;
    }
    Ok(())
}

fn keep(app: &mut App) {
    let turn = &mut app.turn;
    let outcome = &turn.outcome;
    let (added, removed) = outcome.totals();
    let receipt = Receipt {
        title: turn.name().to_owned(),
        goal: std::mem::take(&mut turn.goal).text,
        files: outcome.files.len(),
        added,
        removed,
        command: app.folder.command.clone(),
        check: if outcome.passed() {
            Kept::Passed
        } else if outcome.check.as_ref().is_some_and(|check| !check.stale()) {
            Kept::Failed
        } else {
            Kept::NotChecked
        },
    };
    if app.receipts.len() == 50 {
        app.receipts.remove(0);
    }
    app.receipts.push(receipt);
    turn.title.clear();
    turn.phase = Phase::Done;
    turn.notice = if app.demo {
        "Kept. Sample has one change. /undo to try again."
    } else {
        "Kept. /undo works until your next run."
    }
    .into();
}

impl Engine for LiveEngine {
    async fn execute(&mut self, app: &mut App, effect: Effect) -> Result<()> {
        use Effect::*;
        if matches!(effect, Run | Accept | Undo | Check | Shell | Clear) {
            ensure!(!app.busy(), "A run is in progress. Esc cancels.");
        }
        let turn = &mut app.turn;
        turn.notice.clear();
        match effect {
            Run => return self.run(app).await,
            Accept => {
                if let Err(err) = review::apply_staged(staged(turn)?).await {
                    invalidate(turn);
                    return Err(err);
                }
                turn.phase = Phase::Applied;
                turn.notice = format!(
                    "Applied {} files. Press u to undo.",
                    turn.outcome.files.len()
                );
            }
            Finish => keep(app),
            Undo | Discard => {
                if effect == Undo {
                    review::revert_staged(staged(turn)?).await?;
                }
                release(turn).await?;
                if turn.phase == Phase::Done {
                    if let Some(receipt) = app.receipts.pop() {
                        turn.goal.insert(&receipt.goal);
                    }
                }
                turn.phase = Phase::Draft;
                turn.outcome = Outcome::default();
                turn.notice = if effect == Undo {
                    "Files restored."
                } else {
                    "Change discarded."
                }
                .into();
            }
            Clear => {
                release(turn).await?;
                app.receipts.clear();
                *turn = Turn::new("", "");
                turn.notice = "Session cleared.".into();
            }
            Check => {
                let command = app
                    .folder
                    .command
                    .clone()
                    .context("No check command. Start with --verify CMD.")?;
                let lock = lock_folder(&app.folder.root)?;
                if turn.phase == Phase::Applied {
                    invalidate(turn);
                    staged(turn)?.verify(true)?;
                    turn.notice = "Checking applied files. Esc cancels.".into();
                } else {
                    turn.notice = "Checking. Esc cancels.".into();
                }
                let req = CheckRequest {
                    run_id: uuid::Uuid::new_v4().to_string(),
                    root_path: app.folder.root.clone(),
                    command,
                    timeout_secs: None,
                };
                turn.run_id = Some(req.run_id.clone());
                turn.elapsed = 0;
                let tx = self.tx.clone();
                self.folder_lock = Some(lock);
                self.start = Some(Instant::now());
                tokio::spawn(async move {
                    let _ = tx.send(Message::Check(check_service::run_check(req, |_| {}).await));
                });
            }
            Cancel => cancel(turn),
            Quit => {
                if turn.phase == Phase::Applied {
                    keep(app);
                }
                app.quitting = true;
            }
            Shell => invalidate(turn),
        }
        Ok(())
    }
    async fn receive(&mut self, app: &mut App, message: Message) {
        let turn = &mut app.turn;
        if let Message::Progress(event) = message {
            if let HarnessStreamEvent::Verifying { command, .. } = &event {
                app.folder.command = Some(command.clone());
            }
            turn.progress(event);
            return;
        }
        // Even a cancelled run must finish restoring files before another session starts.
        let _lock = self.folder_lock.take();
        self.start = None;
        turn.run_id = None;
        app.confirm = None;
        if std::mem::take(&mut turn.cancelling) {
            if turn.phase == Phase::Running {
                turn.phase = Phase::Draft;
            }
            turn.notice = "Cancelled.".into();
            return;
        }
        match message {
            Message::Result(run) => {
                let result = match *run {
                    Ok(run) => finish(app, run).await,
                    Err(err) => Err(err),
                };
                if let Err(err) = result {
                    app.turn.phase = Phase::Failed;
                    app.turn.notice = err.to_string();
                }
            }
            Message::Check(Ok(result)) if turn.phase != Phase::Applied => {
                let command = app.folder.command.as_deref().unwrap_or("Check");
                turn.notice = if result.timed_out {
                    "Check timed out.".into()
                } else if result.passed {
                    format!("{command} passed.")
                } else {
                    format!("{command} did not pass. /shell to look.")
                };
            }
            Message::Check(Ok(result)) => {
                turn.outcome.rechecked = true;
                turn.outcome.check = Executed::manual(&result);
                turn.outcome.diagnostic = result.tail;
                if staged(turn).and_then(|s| s.verify(true)).is_err() {
                    invalidate(turn);
                }
                turn.notice = if result.timed_out {
                    "Check timed out."
                } else if turn.outcome.passed() {
                    "Check passed."
                } else {
                    "Check did not pass."
                }
                .into();
            }
            Message::Check(Err(err)) => turn.notice = err.to_string(),
            Message::Progress(..) => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BUSY: &str = "Another rw session is running in this folder. Try rw tui --repo WORKTREE.";

    #[cfg(unix)]
    #[test]
    fn lock_directory_and_file_are_private() -> Result<()> {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let temp = tempfile::tempdir()?;
        let file = open_lock_file(temp.path(), "test.lock")?;
        let dir = temp.path().join(format!("rw-tui-locks-{}", current_uid()));
        let meta = dir.symlink_metadata()?;
        assert!(meta.is_dir() && !meta.is_symlink());
        assert_eq!(meta.uid(), current_uid());
        assert_eq!(meta.mode() & 0o777, 0o700);
        assert_eq!(file.metadata()?.mode() & 0o777, 0o600);

        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755))?;
        let err = open_lock_file(temp.path(), "new.lock").unwrap_err();
        assert!(err.to_string().contains("0700"));
        assert!(!dir.join("new.lock").exists());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn lock_rejects_symlinked_directory_and_file() -> Result<()> {
        use std::os::unix::fs::{symlink, DirBuilderExt};

        let temp = tempfile::tempdir()?;
        let target = temp.path().join("target");
        std::fs::DirBuilder::new().mode(0o700).create(&target)?;
        let dir = temp.path().join(format!("rw-tui-locks-{}", current_uid()));
        symlink(&target, &dir)?;
        let err = open_lock_file(temp.path(), "test.lock").unwrap_err();
        assert!(err.to_string().contains("Unsafe lock directory"));
        assert!(target.read_dir()?.next().is_none());

        std::fs::remove_file(&dir)?;
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        symlink(target.join("absent"), dir.join("test.lock"))?;
        let err = open_lock_file(temp.path(), "test.lock").unwrap_err();
        assert!(err.to_string().contains("Unsafe lock file"));
        assert!(target.read_dir()?.next().is_none());
        Ok(())
    }

    #[test]
    fn folder_lock_excludes_a_second_session_until_drop() -> Result<()> {
        const PROBE: &str = "RW_TEST_LOCK_FOLDER";
        if let Some(root) = std::env::var_os(PROBE) {
            assert_eq!(lock_folder(Path::new(&root)).unwrap_err().to_string(), BUSY);
            return Ok(());
        }
        let root = tempfile::tempdir()?;
        let lock = lock_folder(root.path())?;
        let err = lock_folder(&root.path().join(".")).unwrap_err();
        assert_eq!(err.to_string(), BUSY);
        // Run this assertion in an independent process as well.
        let child = Command::new(std::env::current_exe()?)
            .args(["--exact", std::thread::current().name().unwrap()])
            .env(PROBE, root.path())
            .output()?;
        assert!(
            child.status.success(),
            "{}",
            String::from_utf8_lossy(&child.stdout)
        );
        assert!(String::from_utf8_lossy(&child.stdout).contains("1 passed"));
        assert!(root.path().read_dir()?.next().is_none());
        let _duplicate = lock.0.try_clone()?;
        drop(lock);
        let _again = lock_folder(root.path())?;
        Ok(())
    }

    #[tokio::test]
    async fn run_and_check_observe_the_lock_through_cancellation() -> Result<()> {
        let args = crate::tui::parse(["--demo".to_owned()].into_iter(), true)?.unwrap();
        let (mut engine, mut app) = LiveEngine::init(&args).await?;
        app.folder.command = Some("exit 0".into());
        let lock = lock_folder(&app.folder.root)?;
        for effect in [Effect::Run, Effect::Check] {
            let err = engine.execute(&mut app, effect).await.unwrap_err();
            assert_eq!(err.to_string(), BUSY);
            assert!(!app.busy());
            assert_eq!(app.turn.phase, Phase::Draft);
        }
        drop(lock);

        engine.execute(&mut app, Effect::Check).await?;
        engine.execute(&mut app, Effect::Cancel).await?;
        assert_eq!(lock_folder(&app.folder.root).unwrap_err().to_string(), BUSY);
        engine.close(&mut app).await?;
        assert_eq!(app.turn.notice, "Cancelled.");
        let _again = lock_folder(&app.folder.root)?;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quit_during_recheck_keeps_applied_files_and_releases_undo() -> Result<()> {
        use crossterm::event::KeyCode::Char;
        use tokio::time::{timeout, Duration};

        let args = crate::tui::parse(["--demo".to_owned()].into_iter(), true)?.unwrap();
        let (mut engine, mut app) = LiveEngine::init(&args).await?;
        let ops = review::process_markdown_changes(
            include_str!("../../../samples/shop-app/change.md"),
            app.folder.root.to_str().unwrap(),
        )
        .await?;
        finish(
            &mut app,
            HarnessRunResult {
                operations: ops,
                verify_cmd: Some("touch checking && sleep 30".into()),
                verify_output: Some("previous check".into()),
                success: true,
                verified: true,
                ..Default::default()
            },
        )
        .await?;
        assert!(app.turn.outcome.passed());
        engine.execute(&mut app, Effect::Accept).await?;
        let check = app.key(Char('c').into()).unwrap();
        engine.execute(&mut app, check).await?;
        timeout(Duration::from_secs(5), async {
            while !app.folder.root.join("checking").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        assert!(app.busy() && app.turn.outcome.staged.is_some());
        assert_eq!(app.key(Char('q').into()), None);
        let quit = app.key(Char('y').into()).unwrap();
        engine.execute(&mut app, quit).await?;
        assert!(app.quitting);
        timeout(Duration::from_secs(5), engine.close(&mut app)).await??;
        assert!(!app.busy() && engine.folder_lock.is_none());
        assert_eq!(app.turn.notice, "Cancelled.");
        assert!(app.turn.outcome.staged.is_none());
        assert_eq!(app.receipts.len(), 1);
        assert_eq!(app.receipts[0].goal, demo::GOAL);
        assert_eq!(app.receipts[0].check, Kept::NotChecked);
        assert!(
            std::fs::read_to_string(app.folder.root.join("src/cart.js"))?
                .contains("discountFor(subtotal)")
        );
        let mut ledger = vec![];
        crate::tui::ledger(&app, &args.theme, &mut ledger)?;
        assert!(String::from_utf8(ledger)?
            .contains("○ 10% off orders over $100 · 2 files +6 -1 · not checked"));
        Ok(())
    }
}
