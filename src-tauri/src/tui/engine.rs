use super::{app::*, demo, diff, TuiArgs};
use anyhow::{ensure, Context, Result};
use repo_wizard::{
    services::{
        acp_service,
        check_service::{self, CheckOutcome, CheckRequest},
        context_graph_service::pack_harness_context,
        git_service, harness_service,
        review_service::{self as review, StagedChange},
    },
    types::*,
};
use std::{path::PathBuf, time::Instant};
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
    Progress(usize, HarnessStreamEvent),
    Result(usize, Box<Result<HarnessRunResult>>),
    Check(usize, Result<CheckOutcome>),
}

pub struct LiveEngine {
    config: Option<AcpAgentConfig>,
    model: Option<String>,
    auto: bool,
    tx: UnboundedSender<Message>,
    pub rx: UnboundedReceiver<Message>,
    starts: std::collections::HashMap<usize, Instant>,
    _temp: Option<demo::Sample>,
}

pub trait Engine {
    async fn execute(&mut self, app: &mut App, effect: Effect) -> Result<()>;
    async fn receive(&mut self, app: &mut App, message: Message);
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
        let folder = |root: PathBuf, branch: String| Folder {
            command: if auto {
                args.verify
                    .clone()
                    .or_else(|| harness_service::detect_verify_command(&root))
            } else {
                None
            },
            root,
            branch,
        };
        let trees = git_service::list_worktrees(&root)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|w| !w.is_bare && !w.prunable)
            .filter_map(|w| {
                let path = PathBuf::from(w.path).canonicalize().ok()?;
                if args.demo && path.parent() != root.parent() {
                    return None;
                }
                Some(folder(path, w.branch.unwrap_or_else(|| "detached".into())))
            })
            .collect::<Vec<_>>();
        let main = trees
            .iter()
            .find(|t| t.root == root)
            .cloned()
            .unwrap_or_else(|| {
                folder(
                    root.clone(),
                    if args.demo { "main" } else { "local" }.into(),
                )
            });
        let title = if args.demo && args.goal.is_none() {
            demo::TITLE
        } else {
            ""
        };
        let mut tasks = vec![Task::new(
            main.clone(),
            title,
            args.goal
                .as_deref()
                .unwrap_or(if args.demo { demo::GOAL } else { "" }),
        )];
        if args.demo {
            tasks.push(Task::new(
                trees
                    .iter()
                    .find(|t| t.branch == "wt/free-shipping")
                    .cloned()
                    .unwrap_or(main),
                "Free shipping over $50",
                "Make shipping free when the order is over $50.",
            ));
        }
        let app = App {
            project: root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            agent,
            demo: args.demo,
            missing_node,
            max_turns: args.max_turns,
            tasks,
            index: 0,
            trees,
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
                starts: Default::default(),
                _temp: sample,
            },
            app,
        ))
    }

    pub fn tick(&self, app: &mut App) {
        for (&index, start) in &self.starts {
            let task = &mut app.tasks[index];
            task.elapsed = start.elapsed().as_secs();
            if task.cancelling {
                cancel(task);
            }
        }
    }
    pub async fn close(&mut self, app: &mut App) -> Result<()> {
        // Do not abort a harness future while its transaction is on disk.
        for task in &mut app.tasks {
            cancel(task);
        }
        while app.busy() {
            tokio::select! {
                Some(event)=self.rx.recv()=>self.receive(app,event).await,
                _=tokio::time::sleep(std::time::Duration::from_millis(50))=>self.tick(app),
            }
        }
        for task in &mut app.tasks {
            release(task).await?;
        }
        Ok(())
    }

    async fn run(&mut self, app: &mut App) -> Result<()> {
        let config = self
            .config
            .clone()
            .context("No agent found. Run `rw doctor`.")?;
        let index = app.index;
        let max_turns = Some(app.max_turns);
        let task = app.current();
        ensure!(!task.goal.text.trim().is_empty(), "Enter a goal first.");
        release(task).await?;
        let run_id = uuid::Uuid::new_v4().to_string();
        let request = HarnessRunRequest {
            config,
            run_id: run_id.clone(),
            root_path: task.folder.root.to_string_lossy().into_owned(),
            prompt: task.goal.text.clone(),
            model_id: self.model.clone(),
            settings: IgnoreSettings::default(),
            max_turns,
            verify_cmd: task.folder.command.clone(),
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
        task.run_id = Some(run_id);
        task.phase = Phase::Running;
        task.focused = false;
        task.outcome = Outcome::default();
        task.step = 0;
        task.turn = 1;
        task.elapsed = 0;
        task.packed.clear();
        task.notice.clear();
        self.starts.insert(index, Instant::now());
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let progress = tx.clone();
            let result = harness_service::run_harness_loop(request, move |event| {
                if !matches!(
                    event,
                    HarnessStreamEvent::Chunk(_) | HarnessStreamEvent::Thought(_)
                ) {
                    let _ = progress.send(Message::Progress(index, event));
                }
            })
            .await;
            let _ = tx.send(Message::Result(index, Box::new(result)));
        });
        Ok(())
    }
}

fn cancel(task: &mut Task) {
    if let Some(id) = &task.run_id {
        task.cancelling = true;
        task.notice = "Cancelling. Waiting for file cleanup.".into();
        acp_service::cancel_acp_run(id);
        check_service::cancel_check(id);
    }
}
fn staged(task: &Task) -> Result<&StagedChange> {
    task.outcome.staged.as_ref().context("No staged change.")
}
async fn release(task: &mut Task) -> Result<()> {
    if let Some(stage) = &task.outcome.staged {
        review::release_staged(stage).await?;
    }
    task.outcome.staged = None;
    Ok(())
}
pub fn invalidate(task: &mut Task) {
    if let Some(check) = &mut task.outcome.check {
        check.stale = true;
    }
    if task.phase.pending() {
        task.phase = Phase::Unchecked;
    }
}

async fn finish(task: &mut Task, result: HarnessRunResult) -> Result<()> {
    if let Some(err) = &result.error {
        if result.operations.is_empty()
            && (err.contains("No edits parsed") || err.contains("No operations in proposal"))
        {
            task.phase = Phase::NoChange;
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
        task.phase = Phase::NoChange;
        return Ok(());
    }
    let staged = review::stage_operations(&task.folder.root, &result.operations).await?;
    let files = staged
        .files()
        .map(|(p, a, b)| diff::compare(p, a, b))
        .collect::<Vec<_>>();
    task.folder.command.clone_from(&result.verify_cmd);
    task.outcome = Outcome {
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
    task.phase = task.outcome.verdict();
    if task.phase == Phase::NoChange {
        release(task).await?;
    }
    Ok(())
}

impl Engine for LiveEngine {
    async fn execute(&mut self, app: &mut App, effect: Effect) -> Result<()> {
        use Effect::*;
        if matches!(effect, Run | Accept | Undo | Check | Shell | Preview) {
            ensure!(
                !app.folder_busy(),
                "Another task is working in this folder."
            );
        }
        let index = app.index;
        if matches!(effect, Accept | Undo | Shell) {
            let root = app.task().folder.root.clone();
            for (i, other) in app.tasks.iter_mut().enumerate() {
                if i != index && other.folder.root == root {
                    invalidate(other);
                }
            }
        }
        let task = app.current();
        task.notice.clear();
        match effect {
            Run => return self.run(app).await,
            Preview => {
                let root = task.folder.root.clone();
                let goal = task.goal.text.clone();
                task.packed = tokio::task::spawn_blocking(move || {
                    pack_harness_context(
                        &root,
                        &goal,
                        IgnoreSettings::default(),
                        DEFAULT_TOKEN_BUDGET,
                        HarnessPackMode::AutoCast,
                    )
                })
                .await??
                .files
                .into_iter()
                .map(|f| f.info)
                .collect();
            }
            Accept => {
                if let Err(err) = review::apply_staged(staged(task)?).await {
                    invalidate(task);
                    return Err(err);
                }
                task.phase = Phase::Applied;
                task.notice = format!(
                    "Applied {} files. Press u to undo.",
                    task.outcome.files.len()
                );
            }
            Undo | Discard | Finish => {
                if effect == Undo {
                    review::revert_staged(staged(task)?).await?;
                }
                release(task).await?;
                if effect == Finish {
                    task.phase = Phase::Done;
                    task.notice = "Done. Undo copy removed.".into();
                } else {
                    task.phase = Phase::Draft;
                    task.focused = true;
                    task.outcome = Outcome::default();
                    task.notice = if effect == Undo {
                        "Files restored."
                    } else {
                        "Change discarded."
                    }
                    .into();
                }
            }
            Check => {
                let command = task.folder.command.clone().context("No check command.")?;
                invalidate(task);
                staged(task)?.verify(true)?;
                let req = CheckRequest {
                    run_id: uuid::Uuid::new_v4().to_string(),
                    root_path: task.folder.root.clone(),
                    command,
                    timeout_secs: None,
                };
                task.run_id = Some(req.run_id.clone());
                task.elapsed = 0;
                task.notice = "Checking applied files. Esc cancels.".into();
                let tx = self.tx.clone();
                self.starts.insert(index, Instant::now());
                tokio::spawn(async move {
                    let _ = tx.send(Message::Check(
                        index,
                        check_service::run_check(req, |_| {}).await,
                    ));
                });
            }
            Cancel => cancel(task),
            Quit => app.quitting = true,
            Shell => invalidate(task),
        }
        Ok(())
    }
    async fn receive(&mut self, app: &mut App, message: Message) {
        let index = match &message {
            Message::Progress(i, _) | Message::Result(i, _) | Message::Check(i, _) => *i,
        };
        let task = &mut app.tasks[index];
        if let Message::Progress(_, event) = message {
            task.progress(event);
            return;
        }
        self.starts.remove(&index);
        task.run_id = None;
        if index == app.index {
            app.confirm = None;
        }
        if std::mem::take(&mut task.cancelling) {
            if task.phase == Phase::Running {
                task.phase = Phase::Draft;
                task.focused = true;
            }
            task.notice = "Cancelled.".into();
            return;
        }
        match message {
            Message::Result(_, run) => {
                let result = match *run {
                    Ok(run) => finish(task, run).await,
                    Err(err) => Err(err),
                };
                if let Err(err) = result {
                    task.phase = Phase::Failed;
                    task.notice = err.to_string();
                }
            }
            Message::Check(_, Ok(result)) => {
                task.outcome.rechecked = true;
                task.outcome.check = Executed::manual(&result);
                task.outcome.diagnostic = result.tail;
                if staged(task).and_then(|s| s.verify(true)).is_err() {
                    invalidate(task);
                }
                task.notice = if result.timed_out {
                    "Check timed out."
                } else if task.outcome.passed() {
                    "Check passed."
                } else {
                    "Check did not pass."
                }
                .into();
            }
            Message::Check(_, Err(err)) => task.notice = err.to_string(),
            Message::Progress(..) => unreachable!(),
        }
    }
}
