use super::{app::*, demo, diff, TuiArgs};
use anyhow::{ensure, Context, Result};
use repo_wizard::{
    services::{
        acp_service,
        trial_check::{self, VerdictId},
        trial_engine::{self as trial, TrialEvent, TrialReceipt, TrialRequest},
        trial_lock::FolderLock,
        trial_sanitize::{sanitize_filename, sanitize_plain},
    },
    types::{AcpAgentConfig, AcpStreamEvent},
};
use std::{path::Path, process::Command, sync::Arc, time::Instant};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

pub enum Message {
    Progress(TrialEvent),
    Result(Box<Result<TrialReceipt>>),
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
        let previous = trial::reclaim_locked(&lock)?;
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
            setup: args.setup.clone(),
            branch: if args.demo {
                "main".into()
            } else {
                branch(&root)
            },
            root,
            trusted,
        };
        let mut turn = Turn::default();
        if args.demo && args.goal.is_none() {
            turn.title = demo::TITLE.into();
        }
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
            receipts: vec![],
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
        if let Some(r) = previous.filter(|_| args.goal.is_none()) {
            app.turn.prompt = "Previous trial".into();
            engine.present(&mut app, r)?;
        }
        Ok((engine, app))
    }
    fn present(&self, app: &mut App, mut r: TrialReceipt) -> Result<()> {
        let turn = &mut app.turn;
        if turn
            .result
            .as_ref()
            .is_none_or(|old| old.run_id != r.run_id)
        {
            turn.files.clear();
            if !r.operations.is_empty() {
                let (current, files) = trial::review_locked(&self.lock, &r.run_id)?;
                r = current;
                turn.files = files
                    .into_iter()
                    .zip(&r.operations)
                    .map(|(f, op)| {
                        let mut stat = diff::compare(
                            Path::new(&f.path),
                            f.before.as_deref().map(str::as_bytes),
                            f.after.as_deref(),
                        );
                        stat.kind = op.kind.clone();
                        if stat.rows.is_empty() || op.mode_before != op.mode_after {
                            stat.rows.insert(
                                0,
                                (
                                    ' ',
                                    format!(
                                        "{}   mode {:o} -> {:o}",
                                        op.kind,
                                        op.mode_before.unwrap_or(0),
                                        op.mode_after.unwrap_or(0)
                                    ),
                                ),
                            );
                        }
                        stat
                    })
                    .collect();
            }
        }
        if turn.done {
            trial::finish_trial(&self.lock, &r.run_id)?;
            if let Some(line) = app.receipts.last_mut() {
                line.verdict = r.check_verdict();
            }
            turn.notice = if r.verdict_id == VerdictId::Applied {
                r.check_sentence()
            } else {
                r.verdict_sentence.clone()
            };
        }
        turn.result = Some(r);
        turn.composing = false;
        app.scroll = 0;
        Ok(())
    }
    pub fn refresh(&self, app: &mut App) -> Result<()> {
        if app.busy() {
            return Ok(());
        }
        app.folder.command = command(&self.request);
        if let Some(r) = &app.turn.result {
            let current = trial::get_locked(&self.lock, &r.run_id)?;
            if current.verdict_id != r.verdict_id {
                self.present(app, current)?;
            }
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
        if app.turn.applied() && !app.turn.done {
            self.finish(app)?;
        }
        Ok(())
    }
    fn start(&mut self, app: &mut App, effect: Effect) -> Result<()> {
        let checking = effect == Effect::Check;
        let turn = &mut app.turn;
        if !checking {
            ensure!(
                !self.request.config.command.is_empty(),
                "No agent found. Run `rw doctor`."
            );
            ensure!(!turn.goal.text.trim().is_empty(), "Enter a goal first.");
        }
        if checking
            && turn.result.as_ref().is_some_and(|r| {
                !r.can_accept() && r.verdict_id != VerdictId::Applied && !r.agent_id.is_empty()
            })
        {
            anyhow::bail!("Close this review before checking the folder.");
        }
        let current = command(&self.request);
        if current != app.folder.command {
            app.folder.command = current;
            anyhow::bail!("Check changed. Review the command and try again.");
        }
        ensure!(
            !checking || current.is_some(),
            "No check command. Start with --verify CMD."
        );
        if !app.folder.trusted {
            app.after_trust = Some(effect);
            app.confirm = Some((Effect::Trust, TRUST.into()));
            return Ok(());
        }
        if checking && turn.result.is_none() {
            turn.prompt = "Check the current folder".into();
        }
        let mut req = self.request.clone();
        req.run_id = uuid::Uuid::new_v4().to_string();
        let prior = turn
            .result
            .as_ref()
            .filter(|_| checking || effect == Effect::Refine)
            .map(|r| r.run_id.clone());
        if !checking {
            req.prompt = std::mem::take(&mut turn.goal).text;
            turn.prompt.clone_from(&req.prompt);
            if effect != Effect::Refine {
                turn.result = None;
                turn.files.clear();
            }
            turn.done = false;
        }
        turn.composing = false;
        turn.run_id = Some(req.run_id.clone());
        turn.step = if checking {
            "Preparing a fresh check copy."
        } else {
            "Preparing a private copy."
        }
        .into();
        turn.activity.clear();
        turn.elapsed = 0;
        self.start = Some(Instant::now());
        let tx = self.tx.clone();
        let lock = self.lock.clone();
        tokio::spawn(async move {
            let progress = tx.clone();
            let emit = Arc::new(move |event| {
                let _ = progress.send(Message::Progress(event));
            });
            let result = if checking {
                trial::recheck_locked(req, &lock, prior.as_deref(), emit).await
            } else {
                // The locked entry point implements both Run and Refine. Keep
                // ownership across review, shell handoff, Accept and Undo.
                trial::run_locked(req, &lock, prior.as_deref(), emit).await
            };
            let _ = tx.send(Message::Result(Box::new(result)));
        });
        Ok(())
    }
    fn finish(&self, app: &mut App) -> Result<()> {
        let id = trial_id(&app.turn)?;
        trial::finish_trial(&self.lock, id)?;
        fold(app, false);
        app.turn.done = true;
        app.turn.goal = Goal::default();
        app.turn.title.clear();
        app.turn.notice = "Kept. /undo restores the previous files.".into();
        app.folder.command = command(&self.request);
        Ok(())
    }
    pub fn execute(&mut self, app: &mut App, effect: Effect) -> Result<()> {
        use Effect::*;
        if !matches!(effect, Cancel | Quit | Allow | Deny) {
            ensure!(!app.busy(), "A run is in progress. Esc cancels.");
        }
        app.turn.notice.clear();
        match effect {
            Trust => {
                let action = app.after_trust.take().context("No action pending.")?;
                trial::acknowledge_folder_trust(&app.folder.root)?;
                app.folder.trusted = true;
                self.start(app, action)?;
            }
            Allow | Deny => {
                let id = app
                    .permission
                    .take()
                    .context("Permission request expired.")?;
                trial::answer_trial_permission(&id, effect == Allow);
            }
            Run | Refine | Check => self.start(app, effect)?,
            Accept => {
                let r = app.turn.result.as_ref().context("No change.")?;
                ensure!(r.can_accept(), "Cannot accept this result.");
                let result = trial::accept_locked(&self.lock, &r.run_id, !r.green, None)?;
                self.present(app, result)?;
            }
            Finish => self.finish(app)?,
            Undo => {
                let result = trial::undo_locked(&self.lock, Some(trial_id(&app.turn)?));
                if let Err(e) = result {
                    self.refresh(app)?;
                    return Err(e);
                }
                if app.turn.done {
                    app.receipts.pop();
                }
                fold(app, true);
                app.turn = Turn::default();
                app.turn.notice = "Files restored.".into();
                app.folder.command = command(&self.request);
            }
            Clear | Discard => {
                if let Some(r) = &app.turn.result {
                    if app.turn.applied() || r.prior_verdict.is_some() {
                        trial::finish_trial(&self.lock, &r.run_id)?;
                    } else {
                        trial::discard_trial(&self.lock, &r.run_id)?;
                    }
                }
                if effect == Clear {
                    app.receipts.clear()
                }
                app.turn = Turn::default();
                app.turn.notice = if effect == Clear {
                    "Session cleared."
                } else {
                    "Review closed."
                }
                .into();
                app.folder.command = command(&self.request);
            }
            Cancel => cancel(&mut app.turn),
            Quit => app.quitting = true,
            Shell => (),
            Refresh => self.refresh(app)?,
        }
        Ok(())
    }
    pub fn receive(&mut self, app: &mut App, message: Message) {
        use AcpStreamEvent::*;
        let turn = &mut app.turn;
        match message {
            Message::Progress(event) => match event {
                TrialEvent::Pinned(check) => app.folder.command = check.command,
                TrialEvent::Step(step) => {
                    turn.step = step;
                    turn.activity.clear();
                }
                TrialEvent::Permission { request_id, title } => {
                    app.permission = Some(request_id);
                    app.confirm = Some((Effect::Allow, format!("Allow agent action? {title}")));
                }
                TrialEvent::Agent(TextDelta(s) | ThoughtDelta(s) | Status(s) | Error(s))
                | TrialEvent::Check(s) => {
                    if let Some(line) = sanitize_plain(&s)
                        .lines()
                        .rev()
                        .find(|s| !s.trim().is_empty())
                    {
                        turn.activity = line.chars().take(512).collect();
                    }
                }
                TrialEvent::Agent(Done { .. }) => (),
            },
            Message::Result(result) => {
                self.start = None;
                turn.run_id = None;
                turn.cancelling = false;
                turn.notice.clear();
                app.confirm = None;
                app.permission = None;
                if let Err(err) = result.and_then(|r| self.present(app, r)) {
                    let _ = self.refresh(app);
                    app.turn.notice = sanitize_filename(&err.to_string());
                }
            }
        }
    }
}
fn command(req: &TrialRequest) -> Option<String> {
    if !req.auto_verify {
        None
    } else {
        req.verify_cmd
            .clone()
            .or_else(|| trial_check::detect_trial_check(&req.root_path).command)
    }
}
fn cancel(turn: &mut Turn) {
    if let Some(id) = &turn.run_id {
        turn.cancelling = true;
        trial::cancel_trial(id);
    }
}
fn trial_id(turn: &Turn) -> Result<&str> {
    Ok(&turn.result.as_ref().context("No active trial.")?.run_id)
}
pub(super) fn fold(app: &mut App, undone: bool) {
    let turn = &app.turn;
    let Some(r) = &turn.result else { return };
    let (added, removed) = turn.totals();
    if app.receipts.len() == 50 {
        app.receipts.remove(0);
    }
    app.receipts.push(Receipt {
        title: sanitize_filename(turn.name()),
        files: r.operations.len(),
        added,
        removed,
        command: r.check_command.clone(),
        verdict: r.check_verdict(),
        undone,
    });
}
