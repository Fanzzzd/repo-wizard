//! A folder owns one writer. The task index only names immutable proposals.
//! File transactions use their own journal so a partial write cannot edit history.
use super::{
    git_service::{self, WorktreeRefusal},
    trial_check::VerdictId,
    trial_diff::{self as diff, folder_fingerprint, ChangeOp, Operation},
    trial_engine::{
        self as engine, read, save, Bundle, Folder, Phase, TrialEvent, TrialReceipt, TrialRequest,
    },
    trial_lock::{key, now, private_dir, TrialLock},
    trial_sanitize::{sanitize_error, sanitize_redacted_plain},
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

#[path = "trial_lines.rs"]
mod lines;
pub use lines::FileStat;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Task {
    pub schema: String,
    pub id: String,
    pub root: PathBuf,
    pub created_at: u64,
    pub generation: u64,
    pub next_ordinal: u64,
    pub pointer: Option<String>,
    #[serde(default)]
    pub displaced: Option<String>,
    pub folder_line: FolderLine,
    pub redo: Vec<String>,
    pub steps: Vec<Step>,
    pub writes: Vec<TaskWrite>,
    pub active: Option<ActiveRun>,
    pub closed: bool,
    pub last_attempt: Option<StepAttempt>,
    transaction: Option<TaskWrite>,
}
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct FolderLine {
    pub epoch: u64,
    pub fingerprint: String,
    pub context_head: Option<String>,
    #[serde(default)]
    pub accepted_files_changed: bool,
    pub write_id: Option<String>,
    pub at: Option<u64>,
    pub file_count: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Step {
    pub id: String,
    pub ordinal: u64,
    pub parent: Option<String>,
    pub epoch: u64,
    pub ask: String,
    pub amendments: Vec<String>,
    /// The step this one tries again, in the same folder state. A retry
    /// asks for a different approach.
    pub retry_of: Option<String>,
    /// The step this one runs again because the folder changed under it. A
    /// replay repeats the request as it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_of: Option<String>,
    pub run_id: String,
    pub bundle_id: String,
    pub diff_sha256: String,
    pub base_fingerprint: String,
    pub verdict_at_publish: VerdictId,
    pub touched: Vec<StepFileStat>,
    pub attempts: Vec<StepAttempt>,
    pub state: StepState,
    pub created_at: u64,
    pub omitted: usize,
    pub checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recovery_backups: Vec<String>,
    #[serde(default)]
    pub replayed: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StepState {
    Running,
    Published,
    Failed,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StepFileStat {
    pub path: String,
    pub kind: String,
    pub added: usize,
    pub removed: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StepAttempt {
    pub run_id: String,
    pub verdict_id: VerdictId,
    pub reason: Option<String>,
    pub at: u64,
    pub superseded_by: Option<String>,
    pub ask: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_of: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub replayed: Vec<String>,
    #[serde(default)]
    pub omitted: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActiveRun {
    pub step_id: String,
    pub run_id: String,
    pub generation: u64,
    pub checking: bool,
    #[serde(default)]
    pub amendments: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TaskWrite {
    pub id: String,
    pub step_id: String,
    pub run_id: String,
    pub journal_id: String,
    pub paths: Vec<String>,
    pub partial: bool,
    pub at: u64,
    pub undone_at: Option<u64>,
    pub previous_head: Option<String>,
}
#[derive(Serialize)]
pub struct StepView {
    pub receipt: TrialReceipt,
    pub files: Vec<StepFile>,
    pub usable: bool,
    pub stale_paths: Vec<String>,
}
#[derive(Serialize)]
pub struct StepFile {
    pub operation: Operation,
    pub before: Option<String>,
    pub after: Option<String>,
    #[serde(flatten)]
    pub stat: FileStat,
}
#[derive(Serialize, Debug)]
pub struct Outcome {
    pub task: Task,
    pub receipt: TrialReceipt,
}
#[derive(Serialize, Clone)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum TaskEvent {
    Started(ActiveRun),
    Progress { run_id: String, event: TrialEvent },
}
pub type Emit = Arc<dyn Fn(TaskEvent) + Send + Sync>;
const SCHEMA: &str = "rw.task/1";
fn uuid() -> String {
    Uuid::new_v4().to_string()
}
fn run_id() -> String {
    format!("task-{}", uuid())
}
fn clean(text: &str) -> String {
    sanitize_redacted_plain(text)
}
fn location(root: &Path) -> Result<Folder> {
    let root = root.canonicalize()?;
    let dir = engine::state_location()?;
    Ok(Folder {
        folder: dir.join(key(&root)),
        root,
        dir,
    })
}
fn path(f: &Folder, id: &str) -> Result<PathBuf> {
    engine::bundle_path(&f.dir, id)?;
    Ok(f.folder.join("tasks").join(format!("{id}.json")))
}
fn load(f: &Folder, id: &str) -> Result<Task> {
    let t = load_record(f, id)?;
    ensure!(!t.closed, "Task has been deleted.");
    Ok(t)
}
fn load_record(f: &Folder, id: &str) -> Result<Task> {
    let t: Task = read(&path(f, id)?)?;
    ensure!(
        t.schema == SCHEMA && t.id == id && t.root == f.root,
        "Mismatched task or folder."
    );
    Ok(t)
}
pub fn get_task(root: &Path, id: &str) -> Result<Task> {
    load(&location(root)?, id)
}
pub fn list_tasks(root: &Path) -> Result<Vec<Task>> {
    let mut all = task_records(&location(root)?)?;
    all.retain(|t| !t.closed);
    all.sort_by_key(|t| std::cmp::Reverse(t.created_at));
    Ok(all)
}
fn task_records(f: &Folder) -> Result<Vec<Task>> {
    let mut all = Vec::new();
    let tasks = f.folder.join("tasks");
    if tasks.try_exists()? {
        for entry in fs::read_dir(tasks)? {
            let p = entry?.path();
            if p.extension().is_some_and(|x| x == "json") {
                all.push(load_record(
                    f,
                    p.file_stem()
                        .unwrap()
                        .to_str()
                        .context("Invalid task name")?,
                )?);
            }
        }
    }
    Ok(all)
}
impl Task {
    fn new(f: &Folder, id: String) -> Result<Self> {
        Ok(Self {
            schema: SCHEMA.into(),
            id,
            root: f.root.clone(),
            created_at: now(),
            generation: 0,
            next_ordinal: 1,
            pointer: None,
            displaced: None,
            folder_line: FolderLine {
                fingerprint: folder_fingerprint(&f.root)?.digest,
                ..Default::default()
            },
            redo: vec![],
            steps: vec![],
            writes: vec![],
            active: None,
            closed: false,
            last_attempt: None,
            transaction: None,
        })
    }
    fn commit(&mut self, f: &Folder) -> Result<()> {
        self.generation += 1;
        save(&path(f, &self.id)?, self)
    }
    fn ensure_idle(&self, expected_generation: Option<u64>) -> Result<()> {
        ensure!(
            !self.closed
                && self.active.is_none()
                && self.transaction.is_none()
                && expected_generation.is_none_or(|g| self.generation == g),
            "Task changed. Refresh before continuing."
        );
        Ok(())
    }
    pub fn step(&self, id: &str) -> Result<&Step> {
        self.steps
            .iter()
            .find(|s| s.id == id && s.state == StepState::Published)
            .context("Unknown step.")
    }
    pub fn current(&self) -> Option<&Step> {
        self.step(self.pointer.as_deref()?).ok()
    }
    pub fn last_write(&self) -> Option<&TaskWrite> {
        self.writes
            .last()
            .filter(|w| Some(&w.id) == self.folder_line.write_id.as_ref() && w.undone_at.is_none())
    }
    pub fn chain<'a>(&'a self, mut id: Option<&'a str>) -> Result<Vec<&'a Step>> {
        let mut v = vec![];
        while let Some(key) = id {
            ensure!(v.len() < self.steps.len(), "Invalid step ancestry.");
            let step = self.step(key)?;
            v.push(step);
            id = step.parent.as_deref();
        }
        v.reverse();
        Ok(v)
    }
    pub fn base_step(&self, s: &Step) -> Option<&Step> {
        self.step(s.parent.as_deref()?)
            .ok()
            .filter(|p| p.epoch == s.epoch)
    }
    fn bundle(&self, f: &Folder, s: &Step) -> Result<Bundle> {
        let mut b = Bundle::load(&f.dir, &s.bundle_id)?;
        ensure!(
            b.root == self.root
                && b.phase == Phase::Ready
                && b.receipt.diff_sha256 == s.diff_sha256
                && b.base.digest == s.base_fingerprint
                && (s.bundle_id == s.run_id || s.checks.contains(&s.bundle_id)),
            "The step and its receipt disagree."
        );
        if !s.recovery_backups.is_empty() {
            b.receipt.recovery_backups.clone_from(&s.recovery_backups);
            b.receipt.refresh_sentence();
        }
        Ok(b)
    }
    fn pending(&self, f: &Folder, id: &str) -> Result<Bundle> {
        let step = self.step(id)?;
        let mut b = self.bundle(f, step)?;
        ensure!(
            step.epoch == self.folder_line.epoch && self.folder_line.fingerprint == b.base.digest,
            "This step belongs to an earlier folder version."
        );
        ensure!(!b.stale()?, "{}", b.receipt.verdict_sentence);
        ensure!(
            b.receipt.can_accept() || empty_step(&b),
            "This result cannot be used."
        );
        Ok(b)
    }
}
fn idle(f: &Folder, id: &str, generation: u64) -> Result<Task> {
    let t = load(f, id)?;
    t.ensure_idle(Some(generation))?;
    Ok(t)
}
fn empty_step(b: &Bundle) -> bool {
    b.ops.is_empty() && b.receipt.verdict_id == VerdictId::NoChange
}
fn compare(from: Option<Bundle>, to: Bundle) -> Result<Vec<ChangeOp>> {
    let Some(from) = from else { return Ok(to.ops) };
    ensure!(
        from.base == to.base,
        "Steps have different folder versions."
    );
    let mut ops = BTreeMap::new();
    for op in from.ops {
        ops.insert(
            op.path.clone(),
            ChangeOp {
                path: op.path,
                before: op.after,
                after: op.before,
            },
        );
    }
    for op in to.ops {
        if let Some(prev) = ops.get_mut(&op.path) {
            ensure!(prev.after == op.before, "Inconsistent base image.");
            prev.after = op.after;
        } else {
            ops.insert(op.path.clone(), op);
        }
    }
    Ok(ops
        .into_values()
        .filter(|op| op.before != op.after)
        .collect())
}
fn file(op: ChangeOp) -> StepFile {
    let operation = op.operation();
    let text = |img: diff::FileImage| match std::str::from_utf8(&img.bytes) {
        Ok(s) if !s.contains('\0') => clean(s),
        _ => format!("[binary, {} bytes]", img.bytes.len()),
    };
    let before = op.before.map(text);
    let after = op.after.map(text);
    let mut stat = lines::compare(
        Path::new(&sanitize_error(&op.path)),
        before.as_deref().map(str::as_bytes),
        after.as_deref(),
    );
    stat.kind = operation.kind.clone();
    if stat.rows.is_empty()
        || operation.mode_before != operation.mode_after
        || operation.symlink_before != operation.symlink_after
    {
        stat.rows.insert(
            0,
            (
                ' ',
                format!(
                    "{}   mode {:o} -> {:o}   symlink {} -> {}",
                    operation.kind,
                    operation.mode_before.unwrap_or(0),
                    operation.mode_after.unwrap_or(0),
                    operation.symlink_before,
                    operation.symlink_after
                ),
            ),
        );
    }
    StepFile {
        operation,
        before,
        after,
        stat,
    }
}
fn stats(from: Option<Bundle>, to: Bundle) -> Result<Vec<StepFileStat>> {
    Ok(compare(from, to)?
        .into_iter()
        .map(|op| {
            let stat = file(op).stat;
            StepFileStat {
                path: stat.path,
                kind: stat.kind,
                added: stat.added,
                removed: stat.removed,
            }
        })
        .collect())
}
fn files(f: &Folder, t: &Task, from: Option<&str>, to: &str) -> Result<Vec<StepFile>> {
    let b = t.bundle(f, t.step(to)?)?;
    let a = from.map(|id| t.bundle(f, t.step(id)?)).transpose()?;
    Ok(compare(a, b)?.into_iter().map(file).collect())
}
pub fn step_files(root: &Path, id: &str, from: Option<&str>, to: &str) -> Result<Vec<StepFile>> {
    let f = location(root)?;
    files(&f, &load(&f, id)?, from, to)
}
fn view(f: &Folder, t: &Task, id: &str) -> Result<StepView> {
    let s = t.step(id)?;
    let b = t.bundle(f, s)?;
    let live = folder_fingerprint(&f.root)?;
    let usable = b.base == live
        && s.epoch == t.folder_line.epoch
        && b.base.digest == t.folder_line.fingerprint
        && (b.receipt.can_accept() || empty_step(&b));
    Ok(StepView {
        receipt: b.receipt,
        files: b.ops.into_iter().map(file).collect(),
        usable,
        stale_paths: b.base.changed_paths(&live),
    })
}
pub fn view_step(root: &Path, id: &str, step: &str) -> Result<StepView> {
    let f = location(root)?;
    view(&f, &load(&f, id)?, step)
}
pub fn review_locked(lock: &TrialLock, t: &Task, step: &str) -> Result<(StepView, Vec<StepFile>)> {
    let f = inspect(lock)?;
    let index = load(&f, &t.id)?;
    ensure!(
        index.generation == t.generation,
        "The task changed during review."
    );
    let t = index;
    let s = t.step(step)?;
    let delta = files(&f, &t, t.base_step(s).map(|p| p.id.as_str()), step)?;
    let mut v = view(&f, &t, step)?;
    if !v.usable && !v.stale_paths.is_empty() {
        v.receipt.stale_paths.clone_from(&v.stale_paths);
        v.receipt.set(VerdictId::Stale, "");
    }
    Ok((v, delta))
}
pub fn use_step(lock: &TrialLock, id: &str, generation: u64, target: Option<&str>) -> Result<Task> {
    let f = Folder::open(lock)?;
    let mut t = idle(&f, id, generation)?;
    if let Some(id) = target {
        t.pending(&f, id)?;
    } else {
        ensure!(
            folder_fingerprint(&f.root)?.digest == t.folder_line.fingerprint,
            "The folder changed. Run again."
        );
    }
    let next = target.map(str::to_owned);
    if next != t.pointer {
        if t.current()
            .is_some_and(|s| t.base_step(s).map(|p| &p.id) == next.as_ref())
        {
            t.redo.push(t.pointer.take().unwrap());
        } else if t.redo.last() == next.as_ref() {
            t.redo.pop();
        } else {
            t.redo.clear();
        }
        t.pointer = next;
    }
    t.last_attempt = None;
    t.displaced = None;
    t.commit(&f)?;
    Ok(t)
}

fn attempt(
    step: &Step,
    verdict_id: VerdictId,
    reason: Option<String>,
    checking: bool,
) -> StepAttempt {
    StepAttempt {
        run_id: step.run_id.clone(),
        verdict_id,
        reason,
        at: now(),
        superseded_by: None,
        parent: step.parent.clone(),
        check_of: checking.then(|| step.id.clone()),
        retry_of: if checking {
            None
        } else {
            step.retry_of.clone()
        },
        replay_of: if checking {
            None
        } else {
            step.replay_of.clone()
        },
        replayed: vec![],
        omitted: step.omitted,
        ask: std::iter::once(&step.ask)
            .chain(&step.amendments)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n"),
    }
}
fn interrupted(t: &mut Task, reason: &str) -> Result<()> {
    let active = t.active.take().context("No active run.")?;
    let step = t
        .steps
        .iter_mut()
        .find(|s| s.id == active.step_id)
        .context("Missing active step.")?;
    let mut a = attempt(
        step,
        VerdictId::RunStopped,
        Some(sanitize_error(reason)),
        active.checking,
    );
    a.run_id = active.run_id;
    step.attempts.push(a.clone());
    if !active.checking {
        step.state = StepState::Failed;
    }
    t.last_attempt = Some(a);
    Ok(())
}
fn applied(f: &Folder) -> Result<Option<String>> {
    let p = f.folder.join("applied.json");
    if p.try_exists()? {
        Ok(Some(read(&p)?))
    } else {
        Ok(None)
    }
}
fn reconcile(f: &Folder, t: &mut Task) -> Result<()> {
    let mut changed = false;
    if t.active.is_some() {
        interrupted(t, "The previous session ended unexpectedly.")?;
        changed = true;
    }
    if let Some(mut w) = t.transaction.take() {
        let journal = engine::bundle_path(&f.dir, &w.journal_id)?;
        if journal.try_exists()? {
            let mut b = Bundle::load(&f.dir, &w.journal_id)?;
            ensure!(b.root == f.root, "Journal folder mismatch.");
            if b.phase == Phase::Applied || b.phase == Phase::Undone {
                // A standalone applied trial becomes task-owned only after
                // the importing task has durably recorded its write intent.
                if !b.task_owned {
                    b.task_owned = true;
                    b.save(&f.dir)?;
                }
                w.paths = b.ops.iter().map(|o| o.path.clone()).collect();
                w.partial = b.receipt.partial;
                t.folder_line = FolderLine {
                    epoch: t.folder_line.epoch + 1,
                    fingerprint: b.post.context("Missing post-write fingerprint.")?.digest,
                    context_head: (!w.partial).then(|| w.step_id.clone()),
                    // This write was built on the bytes it found, so edits
                    // made before it are part of what the folder now holds.
                    accepted_files_changed: false,
                    write_id: Some(w.id.clone()),
                    at: Some(w.at),
                    file_count: w.paths.len(),
                };
                t.writes.push(w);
                t.reset_selection();
            } else if b.phase == Phase::Ready {
                // The temporary write journal goes away. Keep the notice on
                // the proposal the user will see when the task reopens.
                if !b.receipt.recovery_backups.is_empty() {
                    let step = t
                        .steps
                        .iter_mut()
                        .find(|s| s.id == w.step_id)
                        .context("Missing write step.")?;
                    step.recovery_backups = b.receipt.recovery_backups;
                }
                let last = f.folder.join("last.json");
                if last.try_exists()? && read::<String>(&last)? == w.journal_id {
                    fs::remove_file(last)?;
                }
                fs::remove_file(journal)?;
            }
        }
        changed = true;
    }
    // Undo may also have completed in the CLI, independently of this index.
    if let Some(w) = t.last_write() {
        let b = Bundle::load(&f.dir, &w.journal_id)?;
        ensure!(b.root == f.root, "Wrong undo journal.");
        if b.phase == Phase::Undone {
            t.folder_line = FolderLine {
                epoch: t.folder_line.epoch + 1,
                context_head: w.previous_head.clone(),
                fingerprint: folder_fingerprint(&f.root)?.digest,
                ..Default::default()
            };
            t.writes.last_mut().unwrap().undone_at = Some(now());
            if t.pointer.is_some() {
                t.displaced = t.pointer.take();
            }
            t.redo.clear();
            t.last_attempt = None;
            changed = true;
        } else if applied(f)?.as_ref() != Some(&w.journal_id) {
            t.folder_line.write_id = None;
            changed = true;
        } else if let Some(post) = b.post {
            // A rolled-back Undo restores bytes but may change modification times.
            if post.digest != t.folder_line.fingerprint {
                t.folder_line.fingerprint = post.digest;
                changed = true;
            }
        }
    }
    if changed {
        t.commit(f)?;
    }
    Ok(())
}
// Both import and worktree removal must agree on what the next task could pick up.
fn eligible_last(f: &Folder) -> Result<Option<Bundle>> {
    let p = f.folder.join("last.json");
    if !p.try_exists()? {
        return Ok(None);
    }
    let id: String = read(&p)?;
    if id.starts_with("task-") || !engine::bundle_path(&f.dir, &id)?.try_exists()? {
        return Ok(None);
    }
    let b = Bundle::load(&f.dir, &id)?;
    if b.root != f.root || b.task_owned {
        return Ok(None);
    }
    match b.phase {
        Phase::Ready if b.receipt.can_accept() => (),
        Phase::Applied if applied(f)?.as_ref() == Some(&id) => (),
        _ => return Ok(None),
    }
    // Older journals predate the ownership flag. A tombstone still owns its writes.
    if task_records(f)?.iter().any(|t| t.owns_journal(&id)) {
        return Ok(None);
    }
    Ok(Some(b))
}
fn import_last(f: &Folder, t: &mut Task) -> Result<()> {
    let Some(mut b) = eligible_last(f)? else {
        return Ok(());
    };
    let mut s = new_step(t, "Previous trial".into(), None, None);
    if b.phase == Phase::Applied {
        let id = b.receipt.run_id.clone();
        let mut receipt = b.receipt.clone();
        receipt.set(receipt.check_verdict(), "");
        receipt.applied = false;
        receipt.apply_status = engine::ApplyStatus::NotApplied;
        b.receipt = receipt;
        b.phase = Phase::Ready;
        t.transaction = Some(write_intent(t, &s, id));
    }
    b.task_owned = true;
    b.receipt.run_id.clone_from(&s.run_id);
    b.post = None;
    b.save(&f.dir)?;
    s.state = StepState::Published;
    s.base_fingerprint = b.base.digest.clone();
    t.folder_line.fingerprint.clone_from(&b.base.digest);
    s.verdict_at_publish = b.receipt.verdict_id;
    s.diff_sha256 = b.receipt.diff_sha256.clone();
    s.touched = stats(None, b)?;
    t.pointer = Some(s.id.clone());
    t.steps.push(s);
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct OpenedTask {
    #[serde(flatten)]
    pub task: Task,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_notice: Option<String>,
}
pub fn open_or_create_task(root: &Path, id: Option<&str>, force_new: bool) -> Result<OpenedTask> {
    let lock = TrialLock::acquire(root, "Desktop")?;
    let f = Folder::open(&lock)?;
    let task = open_in_folder(&f, id, force_new)?;
    Ok(OpenedTask {
        task,
        recovery_notice: f.take_recovery_notice()?,
    })
}
pub fn open_locked(lock: &TrialLock, id: Option<&str>, force_new: bool) -> Result<Task> {
    // Folder::open recovers the same journal as reclaim_locked, without
    // refreshing (and potentially overwriting) a historical receipt.
    open_in_folder(&Folder::open(lock)?, id, force_new)
}
fn open_in_folder(f: &Folder, id: Option<&str>, force_new: bool) -> Result<Task> {
    private_dir(&f.folder.join("tasks"))?;
    sweep_closed_tasks(f);
    let active = f.folder.join("active_task.json");
    let previous = if active.try_exists()? {
        let id = read::<String>(&active)?;
        (path(f, &id)?.try_exists()? && !load_record(f, &id)?.closed).then_some(id)
    } else {
        None
    };
    let requested = id.or_else(|| previous.as_deref().filter(|_| !force_new));
    let key = requested.map(str::to_owned).unwrap_or_else(uuid);
    if let Some(prev) = previous.as_deref().filter(|prev| *prev != key) {
        let mut last = load(f, prev)?;
        reconcile(f, &mut last)?;
    }
    let mut t = if path(f, &key)?.try_exists()? {
        ensure!(!force_new, "Task already exists.");
        load(f, &key)?
    } else {
        let mut new = Task::new(f, key)?;
        if !force_new && previous.is_none() && task_records(f)?.iter().all(|t| t.closed) {
            import_last(f, &mut new)?;
        }
        new.commit(f)?;
        if let Some(step) = new.current() {
            save(&f.folder.join("last.json"), &step.run_id)?;
        }
        new
    };
    reconcile(f, &mut t)?;
    save(&active, &t.id)?;
    Ok(t)
}
fn write_intent(t: &Task, s: &Step, journal_id: String) -> TaskWrite {
    TaskWrite {
        id: uuid(),
        step_id: s.id.clone(),
        run_id: s.run_id.clone(),
        journal_id,
        paths: vec![],
        partial: false,
        at: now(),
        undone_at: None,
        previous_head: t.folder_line.context_head.clone(),
    }
}
pub fn task_accept(
    lock: &TrialLock,
    id: &str,
    generation: u64,
    step: &str,
    hash: &str,
    allow_non_green: bool,
    subset: Option<Vec<String>>,
) -> Result<Outcome> {
    let f = Folder::open(lock)?;
    let mut t = idle(&f, id, generation)?;
    ensure!(
        t.pointer.as_deref() == Some(step) && t.last_attempt.is_none(),
        "Return to the current step before accepting."
    );
    let mut b = t.pending(&f, step)?;
    ensure!(
        b.receipt.diff_sha256 == hash && b.receipt.can_accept(),
        "The displayed change does not match."
    );
    ensure!(
        b.receipt.green || allow_non_green,
        "Use Accept anyway for this result."
    );
    let journal = uuid();
    b.receipt.run_id.clone_from(&journal);
    b.task_owned = true;
    t.transaction = Some(write_intent(&t, t.step(step)?, journal.clone()));
    t.commit(&f)?;
    b.save(&f.dir)?;
    let result = engine::accept_locked(lock, &journal, allow_non_green, subset);
    let f = Folder::open(lock)?;
    reconcile(&f, &mut t)?;
    let receipt = result?;
    ensure!(
        receipt.verdict_id == VerdictId::Applied,
        "{}",
        receipt.verdict_sentence
    );
    Ok(Outcome { task: t, receipt })
}
pub fn task_undo_write(lock: &TrialLock, id: &str, generation: u64) -> Result<Task> {
    let f = Folder::open(lock)?;
    let mut t = idle(&f, id, generation)?;
    ensure!(
        t.pointer.is_none(),
        "Use /back to return to the folder first."
    );
    let w = t.last_write().context("No write to undo.")?;
    ensure!(
        applied(&f)?.as_ref() == Some(&w.journal_id)
            && folder_fingerprint(&f.root)?.digest == t.folder_line.fingerprint,
        "Folder changed since Accept. Undo refused."
    );
    engine::undo_locked(lock, Some(&w.journal_id))?;
    reconcile(&f, &mut t)?;
    Ok(t)
}
fn inspect(lock: &TrialLock) -> Result<Folder> {
    if let Some(state) = &lock.temporary_state {
        let dir = state.path().to_owned();
        Ok(Folder {
            folder: dir.join(key(&lock.root)),
            dir,
            root: lock.root.clone(),
        })
    } else {
        location(&lock.root)
    }
}
pub fn written_locked(lock: &TrialLock, t: &Task) -> Result<OutcomeView> {
    written(&inspect(lock)?, t)
}
fn written(f: &Folder, t: &Task) -> Result<OutcomeView> {
    let w = t.last_write().context("No write to review.")?;
    let mut b = Bundle::load(&f.dir, &w.journal_id)?;
    ensure!(
        b.root == f.root
            && b.phase == Phase::Applied
            && applied(f)?.as_ref() == Some(&w.journal_id),
        "Write superseded."
    );
    b.stale()?;
    Ok(OutcomeView {
        receipt: b.receipt,
        files: b.ops.into_iter().map(file).collect(),
    })
}
#[derive(Serialize)]
pub struct OutcomeView {
    pub receipt: TrialReceipt,
    pub files: Vec<StepFile>,
}
impl Task {
    fn owns_journal(&self, id: &str) -> bool {
        self.writes
            .iter()
            .chain(&self.transaction)
            .any(|w| w.journal_id == id)
    }

    fn reset_selection(&mut self) {
        self.pointer = None;
        self.redo.clear();
        self.last_attempt = None;
        self.displaced = None;
    }
}

fn step_runs(s: &Step) -> impl Iterator<Item = &String> {
    std::iter::once(&s.run_id)
        .chain(&s.checks)
        .chain(s.attempts.iter().map(|a| &a.run_id))
}

pub fn task_clear_pending(lock: &TrialLock, id: &str, generation: u64) -> Result<Task> {
    let f = Folder::open(lock)?;
    let mut t = idle(&f, id, generation)?;
    let mut keep = BTreeSet::new();
    for w in &t.writes {
        for s in t.chain(Some(&w.step_id))? {
            keep.insert(s.id.clone());
        }
    }
    let mut remove = BTreeSet::new();
    t.steps.retain(|s| {
        if keep.contains(&s.id) {
            return true;
        }
        remove.extend(step_runs(s).cloned());
        false
    });
    t.reset_selection();
    t.commit(&f)?;
    remove_results(&f, &remove, None)?;
    Ok(t)
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RefusalKind {
    DirtyWorktree,
    StandalonePending,
    UnseenPending,
    Busy,
    WorktreeLocked,
    Error,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DeleteTaskOutcome {
    Deleted {
        #[serde(rename = "worktreeRemoved")]
        worktree_removed: bool,
    },
    Refused {
        kind: RefusalKind,
        message: String,
        can_force: bool,
        reload_task: bool,
    },
}

impl DeleteTaskOutcome {
    fn refused(kind: RefusalKind, message: impl AsRef<str>, reload_task: bool) -> Self {
        Self::Refused {
            can_force: matches!(
                kind,
                RefusalKind::DirtyWorktree | RefusalKind::StandalonePending
            ),
            kind,
            message: sanitize_error(message.as_ref()),
            reload_task,
        }
    }
}

#[derive(Debug, thiserror::Error)]
enum TaskConflict {
    #[error("Task changed. Refresh before continuing.")]
    Changed,
    #[error("Finish the run or settle the change before deleting this task.")]
    Pending,
    #[error("Reopen the task to recover the interrupted operation.")]
    Interrupted,
}

pub async fn delete_task(
    root: &Path,
    id: &str,
    expected: Option<u64>,
    repo: Option<&Path>,
    force: bool,
) -> DeleteTaskOutcome {
    use DeleteTaskOutcome::*;
    let lock = match TrialLock::acquire_saved(root, "Desktop") {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            return Deleted {
                worktree_removed: repo.is_some(),
            }
        }
        Err(e) => return DeleteTaskOutcome::refused(RefusalKind::Busy, e.to_string(), false),
    };
    match delete_locked(&lock, id, expected, repo, force).await {
        Ok(outcome) => outcome,
        Err(e) => {
            let kind = match e.downcast_ref::<WorktreeRefusal>() {
                Some(WorktreeRefusal::Dirty) => RefusalKind::DirtyWorktree,
                Some(WorktreeRefusal::Locked) => RefusalKind::WorktreeLocked,
                None => RefusalKind::Error,
            };
            DeleteTaskOutcome::refused(kind, e.to_string(), false)
        }
    }
}

async fn delete_locked(
    lock: &TrialLock,
    id: &str,
    expected: Option<u64>,
    repo: Option<&Path>,
    force: bool,
) -> Result<DeleteTaskOutcome> {
    use DeleteTaskOutcome as Outcome;
    use RefusalKind::*;
    let f = Folder::locked(lock)?;
    let task = match prepare_delete(&f, id, expected) {
        Ok(t) => t,
        Err(e) => {
            let kind = match e.downcast_ref::<TaskConflict>() {
                Some(TaskConflict::Pending) => UnseenPending,
                Some(TaskConflict::Interrupted) => Busy,
                Some(TaskConflict::Changed) => Error,
                None => return Err(e),
            };
            return Ok(Outcome::refused(kind, e.to_string(), f.root.is_dir()));
        }
    };
    if let Some(repo) = repo.filter(|_| f.root.is_dir()) {
        if task_records(&f)?.iter().any(|t| !t.closed && t.id != id) {
            return Ok(Outcome::refused(
                Error,
                "Another task uses this worktree. Keep files on disk.",
                false,
            ));
        }
        if !force {
            if let Some(b) = eligible_last(&f)?.filter(|b| b.phase == Phase::Ready) {
                return Ok(Outcome::refused(StandalonePending, format!(
                    "An rw run result ({}) is waiting for review. Choose Keep files on disk to review it later, or Force remove to discard the checkout.",
                    b.receipt.run_id), false));
            }
        }
        git_service::remove_worktree(repo, &lock.root, force).await?;
    }

    commit_delete(&f, id, task)?;
    Ok(Outcome::Deleted {
        worktree_removed: repo.is_some(),
    })
}

pub fn task_delete(lock: &TrialLock, id: &str, generation: u64) -> Result<()> {
    task_delete_maybe_missing(lock, id, Some(generation))
}

pub fn task_delete_maybe_missing(lock: &TrialLock, id: &str, expected: Option<u64>) -> Result<()> {
    let f = Folder::locked(lock)?;
    commit_delete(&f, id, prepare_delete(&f, id, expected)?)
}

fn prepare_delete(f: &Folder, id: &str, expected: Option<u64>) -> Result<Option<Task>> {
    // Recovery can rewrite last.json, advance the generation or install files.
    // Read the saved index directly. Only a reload should reconcile a refusal.
    let file = path(f, id)?;
    sweep_closed_tasks(f);
    let live = f.root.is_dir();
    if live && f.folder.join("active.json").try_exists()? {
        anyhow::bail!(TaskConflict::Interrupted);
    }
    if !file.try_exists()? {
        return Ok(None);
    }
    let mut t = load_record(f, id)?;
    if t.closed {
        return Ok(Some(t));
    }
    if expected.is_some_and(|g| g != t.generation) {
        anyhow::bail!(TaskConflict::Changed);
    }
    if live && t.transaction.is_some() {
        anyhow::bail!(TaskConflict::Interrupted);
    }
    if live && expected.is_none() && (t.current().is_some() || t.displaced.is_some()) {
        anyhow::bail!(TaskConflict::Pending);
    }
    // A live run holds this lock. Record an interrupted check's run id
    // in memory so cleanup can find it without writing during preflight.
    if t.active.is_some() {
        interrupted(&mut t, "The previous session ended unexpectedly.")?;
    }
    Ok(Some(t))
}

fn commit_delete(f: &Folder, id: &str, task: Option<Task>) -> Result<()> {
    let Some(mut t) = task else {
        return unselect(f, id);
    };
    if !t.closed {
        t.closed = true;
        t.reset_selection();
        t.commit(f)?;
        cleanup_closed(f, &t);
    }
    Ok(())
}

fn unlink(p: &Path) -> Result<()> {
    match fs::remove_file(p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => Ok(result?),
    }
}

fn unselect(f: &Folder, id: &str) -> Result<()> {
    let active = f.folder.join("active_task.json");
    if active.try_exists()? && read::<String>(&active)? == id {
        unlink(&active)?;
    }
    Ok(())
}

fn remove_results(f: &Folder, runs: &BTreeSet<String>, owner: Option<&Task>) -> Result<()> {
    let last = f.folder.join("last.json");
    if last.try_exists()? {
        let id = read::<String>(&last)?;
        if runs.contains(&id) || owner.is_some_and(|t| t.owns_journal(&id)) {
            unlink(&last)?;
        }
    }
    let undo = applied(f)?;
    for id in runs {
        if !id.starts_with("task-") || undo.as_ref() == Some(id) {
            continue;
        }
        let p = engine::bundle_path(&f.dir, id)?;
        if p.try_exists()? {
            let b = Bundle::load(&f.dir, id)?;
            if b.phase == Phase::Ready && b.root == f.root {
                unlink(&p)?;
            }
        }
    }
    Ok(())
}

fn cleanup_closed(f: &Folder, t: &Task) {
    // The index is the retry record. Keep it until every owned reference is gone.
    let cleanup = || -> Result<()> {
        let runs = t.steps.iter().flat_map(step_runs).cloned().collect();
        remove_results(f, &runs, Some(t))?;
        unselect(f, &t.id)?;
        unlink(&path(f, &t.id)?)
    };
    if let Err(e) = cleanup() {
        log::warn!("Task cleanup deferred: {}", sanitize_error(&e.to_string()));
    }
}

// An empty task can be opened and deleted before trust is granted. Discover
// closed indices independently of trust.json. Only the locked, validated
// record authorizes cleanup, never the header read during discovery.
pub(super) fn sweep_saved_tasks(dir: &Path) -> Result<()> {
    #[derive(Deserialize)]
    struct Header {
        root: PathBuf,
        closed: bool,
    }
    for folder in fs::read_dir(dir)?.flatten() {
        if !folder.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let tasks = folder.path().join("tasks");
        if !tasks.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let Ok(entries) = fs::read_dir(tasks) else {
            continue;
        };
        for file in entries.flatten() {
            if file.path().extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Ok(header) = read::<Header>(&file.path()) else {
                continue;
            };
            if !header.closed || folder.path() != dir.join(key(&header.root)) {
                continue;
            }
            if let Ok(Some(lock)) = TrialLock::acquire_saved(&header.root, "recovery") {
                if lock.root == header.root {
                    if let Ok(f) = Folder::locked(&lock) {
                        sweep_closed_tasks(&f);
                    }
                }
            }
            break;
        }
    }
    Ok(())
}

fn sweep_closed_tasks(f: &Folder) {
    match task_records(f) {
        Ok(tasks) => {
            for t in tasks.iter().filter(|t| t.closed) {
                cleanup_closed(f, t);
            }
        }
        Err(e) => log::warn!(
            "Could not scan saved tasks: {}",
            sanitize_error(&e.to_string())
        ),
    }
}

pub struct Brief {
    pub text: String,
    pub omitted: usize,
}
fn instruction(s: &Step, accepted: bool) -> String {
    let mut line = format!("{}. {}", s.ordinal, s.ask);
    if accepted {
        line.push_str("  [already in the folder]");
    }
    for amendment in &s.amendments {
        line.push_str("\n   + ");
        line.push_str(amendment);
    }
    line
}
fn missing_instructions(replayed: &[String]) -> Option<String> {
    let ordinals = replayed
        .iter()
        .filter_map(|line| line.split_once('.')?.0.parse::<u64>().ok())
        .collect::<Vec<_>>();
    let (named, them) = match ordinals.as_slice() {
        [] if replayed.is_empty() => return None,
        [] => ("the earlier pending instructions".to_string(), "them"),
        [one] => (format!("instruction {one}"), "it"),
        [first, .., last] if ordinals.windows(2).all(|pair| pair[1] == pair[0] + 1) => {
            (format!("instructions {first}..{last}"), "them")
        }
        many => (
            format!(
                "instructions {}",
                many.iter()
                    .map(u64::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            "them",
        ),
    };
    Some(format!(
        "The folder changed, so the working directory does not contain {named}. Apply {them} together with the current instruction."
    ))
}
pub fn compose_task_brief(t: &Task, s: &Step) -> Result<Brief> {
    let chain = t.chain(s.parent.as_deref())?;
    let seeded = t
        .base_step(s)
        .is_some_and(|p| p.verdict_at_publish != VerdictId::NoChange);
    let mut intro = "You are continuing one task.".to_string();
    if seeded {
        intro.push_str(" The working directory already holds the result of the earlier steps.");
    }
    if t.folder_line.accepted_files_changed && t.folder_line.context_head.is_some() {
        intro.push_str(" Previously accepted files changed outside this task. Inspect their current bytes before editing. Treat accepted instructions as history, not work to repeat.");
    }
    intro.push_str("\nInstructions so far, oldest first. A later instruction overrides an earlier one where they conflict.\n");
    let mut tail = format!(
        "Current instruction:\n{}\nKeep every earlier instruction the current one does not change.",
        instruction(s, false)
    );
    // Pending steps that sat under a replayed step are gone from the working
    // directory with the folder state they were built on. Their requests are
    // listed above. Say that their results are not.
    if let Some(missing) = missing_instructions(&s.replayed) {
        tail.push('\n');
        tail.push_str(&missing);
    }
    if s.retry_of.is_some() {
        tail.push_str(
            "\nAn earlier attempt at this instruction was set aside. Do it a different way.",
        );
    }
    let entries = chain
        .iter()
        .flat_map(|prev| {
            prev.replayed
                .iter()
                .cloned()
                .chain(std::iter::once(instruction(prev, prev.epoch < s.epoch)))
        })
        .chain(s.replayed.iter().cloned())
        .collect::<Vec<_>>();
    let mut history = Vec::new();
    let mut used = intro.len() + tail.len();
    const CAP: usize = 16 * 1024;
    ensure!(
        used <= CAP,
        "Current instruction exceeds the 16 KB brief limit."
    );
    for line in entries.iter().rev() {
        if used + line.len() + 1 > CAP {
            break;
        }
        used += line.len() + 1;
        history.push(line);
    }
    let omitted = loop {
        let omitted = entries.len() - history.len();
        if omitted == 0 {
            break 0;
        }
        let msg = format!("[{omitted} earlier instructions omitted]\n");
        if used + msg.len() <= CAP {
            intro.push_str(&msg);
            break omitted;
        }
        used -= history
            .pop()
            .context("Leave room for the omission count in the 16 KB brief.")?
            .len()
            + 1;
    };
    for item in history.iter().rev() {
        intro.push_str(item);
        intro.push('\n');
    }
    intro.push_str(&tail);
    Ok(Brief {
        text: intro,
        omitted,
    })
}
fn new_step(t: &mut Task, ask: String, parent: Option<String>, retry_of: Option<String>) -> Step {
    let run_id = run_id();
    let ordinal = t.next_ordinal;
    t.next_ordinal += 1;
    Step {
        id: uuid(),
        ordinal,
        parent,
        epoch: t.folder_line.epoch,
        ask,
        amendments: vec![],
        retry_of,
        replay_of: None,
        run_id: run_id.clone(),
        bundle_id: run_id,
        diff_sha256: String::new(),
        base_fingerprint: t.folder_line.fingerprint.clone(),
        verdict_at_publish: VerdictId::RunStopped,
        touched: vec![],
        attempts: vec![],
        state: StepState::Running,
        created_at: now(),
        omitted: 0,
        checks: vec![],
        recovery_backups: vec![],
        replayed: vec![],
    }
}
fn active(t: &mut Task, s: &Step, checking: bool, run_id: String) {
    t.active = Some(ActiveRun {
        step_id: s.id.clone(),
        run_id,
        generation: t.generation + 1,
        checking,
        amendments: s.amendments.clone(),
    });
    t.last_attempt = None;
}
fn owns(t: &Task, run: &str) -> bool {
    t.active.as_ref().is_some_and(|a| {
        a.run_id == run
            && a.generation == t.generation
            && t.steps.iter().any(|s| {
                s.id == a.step_id
                    && s.epoch == t.folder_line.epoch
                    && (a.checking || s.run_id == run && s.state == StepState::Running)
            })
    })
}
fn settle(f: &Folder, id: &str, run: &str, result: Result<TrialReceipt>) -> Result<Outcome> {
    let mut t = load(f, id)?;
    ensure!(owns(&t, run), "This run was superseded.");
    let receipt = match result {
        Ok(r) => r,
        Err(e) => {
            interrupted(&mut t, &e.to_string())?;
            t.commit(f)?;
            return Err(e);
        }
    };
    let a = t.active.take().unwrap();
    ensure!(receipt.run_id == a.run_id, "Unexpected result.");
    let mut b = Bundle::load(&f.dir, run)?;
    ensure!(
        b.phase == Phase::Ready && b.root == t.root,
        "Trial did not settle."
    );
    if !matches!(
        b.receipt.verdict_id,
        VerdictId::RunStopped | VerdictId::Stale
    ) {
        b.stale()?;
    }
    let receipt = b.receipt.clone();
    let index = t.steps.iter().position(|s| s.id == a.step_id).unwrap();
    let s = &t.steps[index];
    let mut record = attempt(s, receipt.verdict_id, receipt.reason.clone(), a.checking);
    record.run_id.clone_from(&receipt.run_id);
    if a.checking {
        ensure!(
            receipt.diff_sha256 == s.diff_sha256 && t.pointer.as_ref() == Some(&s.id),
            "Step changed during check."
        );
        let step = &mut t.steps[index];
        step.attempts.push(record);
        step.checks.push(run.into());
        if receipt.can_accept() {
            step.bundle_id = run.into();
        } else {
            t.last_attempt = step.attempts.last().cloned();
        }
    } else {
        let from = t.base_step(s).map(|p| t.bundle(f, p)).transpose()?;
        let reverted = empty_step(&b) && from.as_ref().is_some_and(|p| !p.ops.is_empty());
        let identical = from
            .as_ref()
            .is_some_and(|p| p.receipt.diff_sha256 == receipt.diff_sha256);
        if (receipt.can_accept() || reverted) && !identical && b.base.digest == s.base_fingerprint {
            let touched = stats(from, b)?;
            let step = &mut t.steps[index];
            step.state = StepState::Published;
            step.verdict_at_publish = receipt.verdict_id;
            step.diff_sha256.clone_from(&receipt.diff_sha256);
            step.touched = touched;
            step.attempts.push(record);
            t.pointer = Some(step.id.clone());
            t.redo.clear();
        } else {
            if identical && receipt.verdict_id == VerdictId::NoChange {
                let parent = s.parent.clone();
                let failed = t.steps.remove(index);
                record.replayed = failed.replayed;
                let p = t
                    .steps
                    .iter_mut()
                    .find(|p| Some(&p.id) == parent.as_ref())
                    .context("Missing parent.")?;
                p.attempts.extend(failed.attempts);
                p.attempts.push(record.clone());
                t.next_ordinal -= 1;
            } else {
                let s = &mut t.steps[index];
                s.state = StepState::Failed;
                s.attempts.push(record.clone());
            }
            t.last_attempt = Some(record);
        }
    }
    t.commit(f)?;
    Ok(Outcome { task: t, receipt })
}
struct Amendment {
    generation: u64,
    step: String,
    text: String,
    reply: oneshot::Sender<Result<()>>,
}
type Inbox = HashMap<(PathBuf, String), mpsc::UnboundedSender<Amendment>>;
static STEERING: LazyLock<Mutex<Inbox>> = LazyLock::new(Default::default);
struct Owner((PathBuf, String));
impl Drop for Owner {
    fn drop(&mut self) {
        STEERING.lock().unwrap().remove(&self.0);
    }
}
pub async fn task_amend_step(
    root: &Path,
    id: &str,
    generation: u64,
    step: &str,
    text: String,
) -> Result<()> {
    let (reply, done) = oneshot::channel();
    let text = clean(&text);
    ensure!(!text.trim().is_empty(), "Empty amendment.");
    let key = (root.canonicalize()?, id.to_owned());
    let late = "Run ended. Review the new step before sending.";
    STEERING
        .lock()
        .unwrap()
        .get(&key)
        .context(late)?
        .send(Amendment {
            generation,
            step: step.into(),
            text,
            reply,
        })
        .map_err(|_| anyhow::anyhow!(late))?;
    done.await.context(late)?
}
fn supersede(f: &Folder, t: &mut Task, msg: &Amendment) -> Result<()> {
    let a = t.active.as_ref().context("No running step.")?;
    ensure!(
        msg.generation == t.generation && msg.step == a.step_id && owns(t, &a.run_id),
        "The running step changed."
    );
    let mut next = t.clone();
    let mut s = next.steps.pop().context("No running step.")?;
    let mut old = attempt(
        &s,
        VerdictId::RunStopped,
        Some("Superseded by amendment.".into()),
        false,
    );
    s.run_id = run_id();
    s.bundle_id.clone_from(&s.run_id);
    old.superseded_by = Some(s.run_id.clone());
    s.attempts.push(old);
    s.amendments.push(msg.text.clone());
    s.omitted = compose_task_brief(&next, &s)?.omitted;
    active(&mut next, &s, false, s.run_id.clone());
    next.steps.push(s);
    next.commit(f)?;
    *t = next;
    Ok(())
}
fn emitter(out: &Emit, run_id: String) -> engine::Emit {
    let out = out.clone();
    Arc::new(move |event| {
        out(TaskEvent::Progress {
            run_id: run_id.clone(),
            event,
        })
    })
}
async fn drive(
    lock: &TrialLock,
    f: &Folder,
    t: &mut Task,
    mut req: TrialRequest,
    out: Emit,
) -> Result<Outcome> {
    let (tx, mut inbox) = mpsc::unbounded_channel();
    let _owner = Owner((f.root.clone(), t.id.clone()));
    STEERING.lock().unwrap().insert(_owner.0.clone(), tx);
    loop {
        let s = t.steps.last().context("Missing step.")?;
        req.run_id.clone_from(&s.run_id);
        let run = req.run_id.clone();
        req.prompt = compose_task_brief(t, s)?.text;
        let parent = t.base_step(s);
        let seed = if let Some(p) = parent {
            let b = t.pending(f, &p.id)?;
            (!b.ops.is_empty()).then(|| p.bundle_id.clone())
        } else {
            None
        };
        ensure!(
            folder_fingerprint(&f.root)?.digest == s.base_fingerprint,
            "The folder changed. Run again."
        );
        out(TaskEvent::Started(t.active.clone().unwrap()));
        let future = engine::run_locked(
            req.clone(),
            lock,
            seed.as_deref(),
            emitter(&out, run.clone()),
        );
        tokio::pin!(future);
        loop {
            tokio::select! {
                biased;
                result = &mut future => return settle(f, &t.id, &run, result),
                Some(msg) = inbox.recv() => {
                    if let Err(err) = supersede(f, t, &msg) {
                        let _ = msg.reply.send(Err(err));
                        continue;
                    }
                    engine::cancel_trial(&run);
                    // Wait for process-group teardown and cleanup of both copies.
                    // Never import the cancelled attempt's bytes.
                    let _ = future.await;
                    Folder::open(lock)?;
                    let _ = msg.reply.send(Ok(()));
                    break;
                }
            }
        }
    }
}
pub async fn task_run_step(
    lock: &TrialLock,
    id: &str,
    generation: u64,
    req: TrialRequest,
    out: Emit,
) -> Result<Outcome> {
    start(lock, id, generation, req, None, false, out).await
}
pub async fn task_replay_step(
    lock: &TrialLock,
    id: &str,
    generation: u64,
    source: &str,
    req: TrialRequest,
    out: Emit,
) -> Result<Outcome> {
    start(lock, id, generation, req, Some(source), true, out).await
}
pub async fn task_retry_step(
    lock: &TrialLock,
    id: &str,
    generation: u64,
    source: &str,
    req: TrialRequest,
    out: Emit,
) -> Result<Outcome> {
    start(lock, id, generation, req, Some(source), false, out).await
}
async fn start(
    lock: &TrialLock,
    id: &str,
    generation: u64,
    req: TrialRequest,
    source: Option<&str>,
    replay: bool,
    out: Emit,
) -> Result<Outcome> {
    let f = Folder::open(lock)?;
    ensure!(
        req.root_path.canonicalize()? == f.root,
        "Mismatched task folder."
    );
    let mut t = idle(&f, id, generation)?;
    t.displaced = None;
    let live = folder_fingerprint(&f.root)?;
    let mut parent = t
        .pointer
        .clone()
        .or_else(|| t.folder_line.context_head.clone());
    let mut ask = clean(&req.prompt);
    let mut amendments = vec![];
    let mut replayed = vec![];
    if let Some(source) = source {
        let prior = t.step(source)?;
        if replay {
            // Keep the accepted chain as history. base_step only seeds
            // a copy from a parent in the same epoch.
            parent = t.folder_line.context_head.clone();
            let accepted = t.chain(parent.as_deref())?;
            for p in t.chain(prior.parent.as_deref())? {
                if !accepted.iter().any(|a| a.id == p.id) {
                    replayed.extend(p.replayed.iter().cloned());
                    replayed.push(instruction(p, false));
                }
            }
        } else {
            ensure!(
                prior.epoch == t.folder_line.epoch,
                "Replay from the folder instead."
            );
            parent = prior.parent.clone();
        }
        replayed.extend(prior.replayed.iter().cloned());
        ask = prior.ask.clone();
        amendments = prior.amendments.clone();
    }
    ensure!(!ask.trim().is_empty(), "Enter an instruction.");
    if live.digest != t.folder_line.fingerprint {
        ensure!(
            replay || t.pointer.is_none(),
            "The folder changed. Replay the step."
        );
        let mut accepted_files_changed = t.folder_line.accepted_files_changed;
        if let Some(head) = t.folder_line.context_head.as_deref() {
            let accepted = t.chain(Some(head))?;
            if let Some(write) = t
                .writes
                .iter()
                .rev()
                .find(|w| w.step_id == head && w.undone_at.is_none())
            {
                let journal = Bundle::load(&f.dir, &write.journal_id)?;
                let post = journal.post.context("Missing post-write fingerprint.")?;
                accepted_files_changed |= t
                    .writes
                    .iter()
                    .filter(|w| w.undone_at.is_none() && accepted.iter().any(|s| s.id == w.step_id))
                    .flat_map(|w| &w.paths)
                    .any(|path| post.entries.get(path) != live.entries.get(path));
            }
        }
        t.folder_line = FolderLine {
            epoch: t.folder_line.epoch + 1,
            fingerprint: live.digest,
            context_head: t.folder_line.context_head.clone(),
            accepted_files_changed,
            ..Default::default()
        };
        parent = t.folder_line.context_head.clone();
        t.pointer = None;
        t.redo.clear();
    }
    let source = source.map(str::to_owned);
    let (retry_of, replay_of) = if replay {
        (None, source)
    } else {
        (source, None)
    };
    let mut s = new_step(&mut t, ask, parent, retry_of);
    s.replay_of = replay_of;
    s.amendments = amendments;
    s.replayed = replayed;
    s.omitted = compose_task_brief(&t, &s)?.omitted;
    active(&mut t, &s, false, s.run_id.clone());
    t.steps.push(s);
    t.commit(&f)?;
    let result = drive(lock, &f, &mut t, req, out).await;
    if let Err(e) = &result {
        let mut latest = load(&f, id)?;
        if latest.generation == t.generation && latest.active.is_some() {
            interrupted(&mut latest, &e.to_string())?;
            latest.commit(&f)?;
        }
    }
    result
}
pub async fn task_recheck_step(
    lock: &TrialLock,
    id: &str,
    generation: u64,
    step: &str,
    mut req: TrialRequest,
    out: Emit,
) -> Result<Outcome> {
    let f = Folder::open(lock)?;
    let mut t = idle(&f, id, generation)?;
    ensure!(
        t.pointer.as_deref() == Some(step),
        "Only the current step can be rechecked."
    );
    let mut b = t.pending(&f, step)?;
    let run = run_id();
    req.run_id.clone_from(&run);
    b.receipt.run_id.clone_from(&run);
    b.save(&f.dir)?;
    let s = t.step(step)?.clone();
    active(&mut t, &s, true, run.clone());
    t.commit(&f)?;
    out(TaskEvent::Started(t.active.unwrap()));
    let result = engine::recheck_locked(req, lock, Some(&run), emitter(&out, run.clone())).await;
    settle(&f, id, &run, result)
}
pub fn resume_locked(lock: &TrialLock, id: &str) -> Result<Task> {
    let f = Folder::open(lock)?;
    let mut t = load(&f, id)?;
    reconcile(&f, &mut t)?;
    Ok(t)
}
pub fn task_result(root: &Path, id: &str, generation: u64) -> Result<Option<OutcomeView>> {
    let f = location(root)?;
    let t = load(&f, id)?;
    ensure!(
        t.generation == generation,
        "The task changed during review."
    );
    result_for_task(&f, &t)
}
fn result_for_task(f: &Folder, t: &Task) -> Result<Option<OutcomeView>> {
    if t.last_attempt.is_some() {
        // A stopped run can predate a folder edit, or have no receipt at all.
        // Check the published proposal that a continuation would actually seed.
        if let Some(s) = t.current() {
            let mut current = t.bundle(f, s)?;
            if current.stale()? {
                return Ok(Some(OutcomeView {
                    receipt: current.receipt,
                    files: vec![],
                }));
            }
        }
        return Ok(attempt_receipt(f, t)?.map(|receipt| OutcomeView {
            receipt,
            files: vec![],
        }));
    }
    if let Some(s) = t.current() {
        let mut b = t.bundle(f, s)?;
        b.stale()?;
        return Ok(Some(OutcomeView {
            receipt: b.receipt,
            files: b.ops.into_iter().map(file).collect(),
        }));
    }
    t.last_write().map(|_| written(f, t)).transpose()
}
pub fn attempt_locked(lock: &TrialLock, t: &Task) -> Result<Option<TrialReceipt>> {
    attempt_receipt(&inspect(lock)?, t)
}
fn attempt_receipt(f: &Folder, t: &Task) -> Result<Option<TrialReceipt>> {
    let Some(a) = &t.last_attempt else {
        return Ok(None);
    };
    if !engine::bundle_path(&f.dir, &a.run_id)?.try_exists()? {
        return Ok(None);
    }
    let b = Bundle::load(&f.dir, &a.run_id)?;
    ensure!(b.root == f.root, "Wrong folder.");
    Ok((b.receipt.verdict_id == a.verdict_id).then_some(b.receipt))
}

#[cfg(all(test, unix))]
#[path = "trial_task_tests.rs"]
mod tests;
