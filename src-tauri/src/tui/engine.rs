use super::{app::*, demo, TuiArgs};
use anyhow::{ensure, Context, Result};
use repo_wizard::{
    services::{
        acp_service,
        trial_check::VerdictId,
        trial_engine::{self as trial, TrialEvent, TrialRequest},
        trial_lock::FolderLock,
        trial_sanitize::{redact, sanitize_error, sanitize_filename},
        trial_task::{self as task, Outcome, TaskEvent},
    },
    types::AcpAgentConfig,
};
use std::{path::Path, process::Command, sync::Arc, time::Instant};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

pub enum Message {
    Progress(TaskEvent),
    Amended(Result<()>, String),
    Result(Box<Result<Outcome>>),
}

pub struct LiveEngine {
    request: TrialRequest,
    tx: UnboundedSender<Message>,
    pub rx: UnboundedReceiver<Message>,
    start: Option<Instant>,
    lock: Arc<FolderLock>,
    _temp: Option<demo::Sample>,
}

fn branch(root: &Path) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(["symbolic-ref", "--short", "-q", "HEAD"])
        .output();
    match output {
        Ok(out) if out.status.success() => {
            sanitize_filename(String::from_utf8_lossy(&out.stdout).trim())
        }
        Ok(out) if out.status.code() == Some(1) => "detached".into(),
        _ => "local".into(),
    }
}

impl LiveEngine {
    pub fn lock(&self) -> &FolderLock {
        &self.lock
    }
    pub fn init(args: &TuiArgs) -> Result<(Self, App)> {
        let sample = args.demo.then(demo::prepare).transpose()?;
        let root = match &sample {
            Some(s) => s.root.clone(),
            None => args.repo.canonicalize()?,
        };
        let lock = if args.demo {
            trial::temporary_session(&root, "rw tui")?
        } else {
            FolderLock::acquire(&root, "rw tui")?
        };
        let recovery = trial::recover_locked(&lock)?;
        let task = task::open_locked(&lock, None, args.new || args.goal.is_some())?;
        let trusted = if args.trust {
            eprintln!("{}", trial::TRUST_NOTICE);
            trial::acknowledge_folder_trust(&root)?;
            true
        } else {
            args.demo || trial::get_folder_trust(&root)?
        };
        let config = if let Some(s) = &sample {
            s.agent.clone()
        } else if let Some(name) = &args.agent {
            crate::agent_config(name)?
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
                .unwrap_or_default()
        };
        let agent = if args.demo {
            demo::AGENT.into()
        } else {
            sanitize_filename(&crate::sanitize_doctor_command(&config.command))
        };
        let request = TrialRequest {
            root_path: root.clone(),
            config,
            model_id: args.model.clone(),
            auto_verify: !args.no_verify,
            verify_cmd: args.verify.clone(),
            setup_command: args.setup.clone(),
            agent_timeout_secs: args.agent_timeout,
            check_timeout_secs: args.check_timeout,
            max_tries: args.max_tries,
            prompt_permissions: true,
            ..Default::default()
        };
        let folder = Folder {
            command: command(&request),
            setup: args.setup.as_deref().map(redact),
            branch: if args.demo {
                "main".into()
            } else {
                branch(&root)
            },
            root,
            trusted,
        };
        let mut turn = Turn::default();

        turn.goal.insert(
            args.goal
                .as_deref()
                .unwrap_or(if args.demo { demo::GOAL } else { "" }),
        );
        let mut app = App {
            project: sanitize_filename(
                &folder
                    .root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy(),
            ),
            agent,
            demo: args.demo,
            folder,
            turn,
            task,
            preview: None,
            latest: false,
            quit_armed: false,
            overlay: None,
            scroll: 0,
            file: 0,
            confirm: None,
            after_trust: None,
            permission: None,
            quitting: false,
        };
        let (tx, rx) = unbounded_channel();
        let engine = Self {
            request,
            tx,
            rx,
            start: None,
            lock: Arc::new(lock),
            _temp: sample,
        };

        engine.present(&mut app)?;
        if let Some(notice) = recovery {
            app.turn.notice = notice;
        }
        Ok((engine, app))
    }
    fn present(&self, app: &mut App) -> Result<()> {
        let t = &app.task;
        let turn = &mut app.turn;
        turn.result = None;
        turn.files.clear();
        turn.delta.clear();
        app.scroll = 0;
        app.file = 0;
        app.folder.command = command(&self.request);
        if app.preview.is_none() {
            if let Some(a) = &t.last_attempt {
                turn.result = task::attempt_locked(&self.lock, t)?;
                if turn.result.is_none() {
                    turn.notice = format!("Run stopped. {}", a.reason.as_deref().unwrap_or(""));
                }
                if turn.goal.text.is_empty() && !turn.checking {
                    turn.goal.insert(&a.ask);
                }
                return Ok(());
            }
        }
        let preview = app
            .preview
            .and_then(|n| t.steps.iter().find(|s| s.ordinal == n));
        if let Some(s) = preview.or_else(|| t.current()) {
            let (v, delta) = task::review_locked(&self.lock, t, &s.id)?;
            turn.result = Some(v.receipt);
            turn.files = v.files.into_iter().map(|f| f.stat).collect();
            turn.delta = delta.into_iter().map(|f| f.stat).collect();
            if s.omitted > 0 {
                turn.notice = format!(
                    "{} earlier instructions omitted from this brief.",
                    s.omitted
                );
            }
        } else if t.last_write().is_some() {
            let v = task::written_locked(&self.lock, t)?;
            if !v.receipt.partial {
                let w = t.last_write().unwrap();
                let (_, delta) = task::review_locked(&self.lock, t, &w.step_id)?;
                turn.delta = delta.into_iter().map(|f| f.stat).collect();
            }
            turn.result = Some(v.receipt);
            turn.files = v.files.into_iter().map(|f| f.stat).collect();
        }
        Ok(())
    }
    pub fn refresh(&self, app: &mut App) -> Result<()> {
        if !app.busy() {
            app.task = task::resume_locked(&self.lock, &app.task.id)?;
            self.present(app)?;
        }
        Ok(())
    }
    pub fn tick(&self, app: &mut App) {
        if let Some(start) = self.start {
            app.turn.elapsed = start.elapsed().as_secs();
            if app.turn.cancelling {
                cancel(&mut app.turn)
            }
        }
    }
    pub async fn close(&mut self, app: &mut App) -> Result<()> {
        cancel(&mut app.turn);
        while app.busy() {
            tokio::select! {
                Some(event)=self.rx.recv()=>self.receive(app,event),
                _=tokio::time::sleep(std::time::Duration::from_millis(50))=>self.tick(app),
            }
        }
        Ok(())
    }
    fn start(&mut self, app: &mut App, effect: Effect) -> Result<()> {
        let checking = effect == Effect::Check;
        let retry = effect == Effect::Retry;
        let t = &app.task;
        let turn = &mut app.turn;
        if !checking {
            ensure!(
                !self.request.config.command.is_empty(),
                "No agent found. Run rw doctor."
            );
        }
        let current = command(&self.request);
        if current != app.folder.command {
            app.folder.command = current;
            anyhow::bail!("Check changed. Review it and send again.");
        }
        if !app.folder.trusted {
            app.after_trust = Some(effect);
            app.confirm = Some((Effect::Trust, TRUST.into()));
            return Ok(());
        }
        let stale = turn
            .result
            .as_ref()
            .is_some_and(|r| r.verdict_id == VerdictId::Stale);
        let source = if retry {
            t.current()
                .or_else(|| app.published().next_back())
                .context("No step to retry.")?
                .id
                .clone()
        } else if checking {
            t.pointer.clone().context("No pending step to check.")?
        } else {
            String::new()
        };
        let replay = retry && (stale || t.step(&source)?.epoch != t.folder_line.epoch);
        let mut req = self.request.clone();
        let turn = &mut app.turn;
        if !checking && !retry {
            let text = &turn.goal.text;
            let ask = text
                .strip_prefix("//")
                .map_or_else(|| text.clone(), |rest| format!("/{rest}"));
            if app.demo {
                let n = t
                    .current()
                    .or_else(|| t.step(t.folder_line.context_head.as_deref()?).ok())
                    .and_then(|s| demo::GOALS.iter().position(|g| *g == s.ask))
                    .map_or(0, |i| i + 1);
                let next = demo::GOALS
                    .get(n)
                    .context("Sample complete. Other edits need a real agent.")?;
                ensure!(ask == *next, "Sample only. Next: {next}");
            }
            turn.goal = Goal::default();
            req.prompt = ask;
        }
        turn.prompt = if retry {
            t.step(&source)?.ask.clone()
        } else {
            req.prompt.clone()
        };
        turn.run_id = Some(String::new());
        turn.checking = checking;
        turn.step = "Preparing a private copy.".into();
        turn.elapsed = 0;
        self.start = Some(Instant::now());
        let tx = self.tx.clone();
        let lock = self.lock.clone();
        let id = t.id.clone();
        let generation = t.generation;
        tokio::spawn(async move {
            let progress = tx.clone();
            let out: task::Emit = Arc::new(move |event| {
                let _ = progress.send(Message::Progress(event));
            });
            let result = if checking {
                task::task_recheck_step(&lock, &id, generation, &source, req, out).await
            } else if replay {
                task::task_replay_step(&lock, &id, generation, &source, req, out).await
            } else if retry {
                task::task_retry_step(&lock, &id, generation, &source, req, out).await
            } else {
                task::task_run_step(&lock, &id, generation, req, out).await
            };
            let _ = tx.send(Message::Result(Box::new(result)));
        });
        Ok(())
    }
    pub fn execute(&mut self, app: &mut App, effect: Effect) -> Result<()> {
        use Effect::*;
        if !matches!(effect, Cancel | Quit | Allow | Deny | Amend) {
            ensure!(!app.busy(), "A run is in progress.");
        }
        app.turn.notice.clear();
        let t = &app.task;
        let id = &t.id;
        let generation = t.generation;
        match effect {
            Trust => {
                let action = app.after_trust.take().context("No action pending.")?;
                trial::acknowledge_folder_trust(&app.folder.root)?;
                app.folder.trusted = true;
                return self.start(app, action);
            }
            Allow | Deny => {
                let (id, _) = app
                    .permission
                    .take()
                    .context("Permission request expired.")?;
                trial::answer_trial_permission(&id, effect == Allow);
            }
            Run | Retry | Check => return self.start(app, effect),
            Amend => {
                ensure!(!app.demo, "Scripted sample. Steering needs a real agent.");
                ensure!(
                    !app.turn.amending && !app.turn.cancelling && !app.turn.checking,
                    "Wait for the current operation."
                );
                let a = t
                    .active
                    .clone()
                    .context("Starting. Send again when working.")?;
                let root = app.folder.root.clone();
                let id = id.clone();
                let text = std::mem::take(&mut app.turn.goal).text;
                let tx = self.tx.clone();
                app.turn.amending = true;
                tokio::spawn(async move {
                    let r =
                        task::task_amend_step(&root, &id, a.generation, &a.step_id, text.clone())
                            .await;
                    let _ = tx.send(Message::Amended(r, text));
                });
            }
            Accept(_) | Undo | Clear => {
                ensure!(
                    app.turn.goal.text.is_empty() && app.preview.is_none(),
                    "Send or clear your draft first."
                );
                let result = match effect {
                    Accept(anyway) => {
                        let s = t.current().context("No pending change.")?;
                        let r = app.turn.result.as_ref().context("No change.")?;
                        ensure!(
                            r.can_accept() && s.bundle_id == r.run_id && t.last_attempt.is_none(),
                            "Review this step first."
                        );
                        task::task_accept(
                            &self.lock,
                            id,
                            generation,
                            &s.id,
                            &r.diff_sha256,
                            anyway,
                            None,
                        )
                        .map(|o| o.task)
                    }
                    Undo => task::task_undo_write(&self.lock, id, generation),
                    _ => task::task_clear_pending(&self.lock, id, generation),
                };
                self.refresh(app)?;
                result?;
                if effect == Undo {
                    app.turn.notice = "Files restored.".into();
                }
                if effect == Clear {
                    app.turn.notice = "Session cleared.".into();
                }
            }
            Preview(direction) => {
                let current = app
                    .preview
                    .or_else(|| app.task.current().map(|s| s.ordinal));
                app.preview = match direction {
                    -1 => app
                        .published()
                        .rev()
                        .find(|s| current.is_none_or(|n| s.ordinal < n))
                        .or_else(|| app.published().next())
                        .map(|s| s.ordinal),
                    1 if app.preview.is_some() => app
                        .published()
                        .find(|s| Some(s.ordinal) > current)
                        .map(|s| s.ordinal),
                    _ => None,
                };
                self.present(app)?;
            }
            Back | Redo | Use(_) => {
                let target = match effect {
                    Back => t
                        .base_step(t.current().context("Already at the folder.")?)
                        .map(|s| s.id.as_str()),
                    Redo => Some(t.redo.last().context("No step to redo.")?.as_str()),
                    Use(n) => Some(
                        app.published()
                            .find(|s| s.ordinal == n)
                            .context("No such step.")?
                            .id
                            .as_str(),
                    ),
                    _ => unreachable!(),
                };
                app.task = task::use_step(&self.lock, id, generation, target)?;
                app.preview = None;
                self.present(app)?;
            }
            Cancel => cancel(&mut app.turn),
            Quit => app.quitting = true,
            Shell => (),
            Refresh => self.refresh(app)?,
        }
        Ok(())
    }
    pub fn receive(&mut self, app: &mut App, message: Message) {
        let turn = &mut app.turn;
        match message {
            Message::Progress(TaskEvent::Started(a)) => {
                turn.run_id = Some(a.run_id.clone());
                app.task.active = Some(a);
                app.permission = None;
                app.confirm = None;
                self.start = Some(Instant::now());
                if turn.cancelling {
                    cancel(turn);
                }
            }
            Message::Progress(TaskEvent::Progress { run_id, event }) => {
                if turn.run_id.as_ref() != Some(&run_id) {
                    return;
                }
                match event {
                    TrialEvent::Pinned(check) => app.folder.command = check.command,
                    TrialEvent::Step(step) => turn.step = step,
                    TrialEvent::Permission { request_id, title } => {
                        app.permission = Some((request_id, title))
                    }
                    _ => (),
                }
            }
            Message::Amended(result, text) => {
                turn.amending = false;
                if let Err(e) = result {
                    turn.goal.insert(&text);
                    turn.notice = sanitize_error(&e.to_string());
                } else {
                    turn.prompt.push_str("\n+ ");
                    turn.prompt.push_str(&text);
                }
            }
            Message::Result(result) => {
                self.start = None;
                turn.run_id = None;
                turn.cancelling = false;
                app.confirm = None;
                app.permission = None;
                match *result {
                    Ok(out) => {
                        app.task = out.task;
                        if let Err(e) = self.present(app) {
                            app.turn.notice = sanitize_error(&e.to_string());
                        }
                        if app.task.last_attempt.is_some() {
                            app.turn.result = Some(out.receipt);
                        }
                    }
                    Err(e) => {
                        let _ = self.refresh(app);
                        app.turn.notice = sanitize_error(&e.to_string());
                        if !app.turn.checking && app.turn.goal.text.is_empty() {
                            app.turn.goal.insert(&app.turn.prompt);
                        }
                    }
                }
            }
        }
    }
}
fn command(req: &TrialRequest) -> Option<String> {
    trial::pinned_check(req).command.map(|s| redact(&s))
}
fn cancel(turn: &mut Turn) {
    if let Some(id) = &turn.run_id {
        turn.cancelling = true;
        trial::cancel_trial(id);
    }
}
