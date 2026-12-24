//! All surfaces enter through this lifecycle. The durable bundle contains the
//! receipt and both sides of every operation. An active pointer is published
//! before work begins and removed only after a terminal state is durable.
use super::{
    acp_service,
    check_service::{self, CheckEvent, CheckRequest},
    trial_check::{self, CheckClass, DetectedCheck, VerdictContext, VerdictId},
    trial_diff::{self as diff, ChangeOp, EnvMode, Fingerprint, Operation, MAX_IMPORT_FILE_BYTES},
    trial_lock::{key, now, private_dir, private_file, TrialLock},
    trial_sanitize::{sanitize_error, sanitize_redacted_plain},
};
use crate::types::{AcpAgentConfig, AcpStreamEvent};
use anyhow::{bail, ensure, Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::sync::Notify;
use uuid::Uuid;

pub const TRUST_NOTICE:&str="A trial copy is not a sandbox. Agent, setup and check commands run with your OS permissions. They can affect things outside this folder. Undo cannot reverse those effects.";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrialRequest {
    pub run_id: String,
    pub root_path: PathBuf,
    pub config: AcpAgentConfig,
    pub prompt: String,
    pub model_id: Option<String>,
    pub verify_cmd: Option<String>,
    pub setup_command: Option<String>,
    pub auto_verify: bool,
    pub prompt_permissions: bool,
    pub max_tries: usize,
    pub agent_timeout_secs: u64,
    pub check_timeout_secs: u64,
}
fn default_agent_timeout() -> u64 {
    900
}
fn default_check_timeout() -> u64 {
    600
}
impl Default for TrialRequest {
    fn default() -> Self {
        Self {
            run_id: Uuid::new_v4().to_string(),
            root_path: Default::default(),
            config: Default::default(),
            prompt: String::new(),
            model_id: None,
            verify_cmd: None,
            setup_command: None,
            auto_verify: true,
            prompt_permissions: false,
            max_tries: 1,
            agent_timeout_secs: default_agent_timeout(),
            check_timeout_secs: default_check_timeout(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum TrialEvent {
    Pinned(DetectedCheck),
    Agent(AcpStreamEvent),
    Permission { request_id: String, title: String },
    Check(String),
    Step(String),
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyStatus {
    #[default]
    NotApplied,
    Applied,
    Refused,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrialReceipt {
    pub schema: String,
    pub run_id: String,
    pub verdict_id: VerdictId,
    pub verdict_sentence: String,
    pub base_commit: Option<String>,
    pub base_fingerprint: String,
    pub diff_sha256: String,
    pub operations: Vec<Operation>,
    pub check_command: Option<String>,
    pub check_source: String,
    pub evidence_class: CheckClass,
    pub exit_code: Option<i32>,
    pub tests_run: Option<u64>,
    pub setup_command: Option<String>,
    pub protected_edits: Vec<String>,
    pub tries: usize,
    pub max_tries: usize,
    #[serde(default = "default_agent_timeout")]
    pub agent_timeout_secs: u64,
    #[serde(default = "default_check_timeout")]
    pub check_timeout_secs: u64,
    pub agent_id: String,
    pub env: EnvMode,
    pub stale_paths: Vec<String>,
    pub ignored_omitted: usize,
    pub refused_reason: Option<String>,
    pub partial: bool,
    pub started_at: u64,
    pub finished_at: u64,
    pub rw_version: String,
    pub prior_verdict: Option<VerdictId>,
    pub reason: Option<String>,
    #[serde(default)]
    pub check_ran: bool,
    pub check_output: String,
    pub green: bool,
    #[serde(default)]
    pub apply_status: ApplyStatus,
    pub apply_error: Option<String>,
    #[serde(default)]
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recovery_backups: Vec<String>,
}
fn backup_notice(path: &str) -> String {
    format!("Saved external edits in {path}.")
}

impl TrialReceipt {
    pub(super) fn set(&mut self, id: VerdictId, reason: &str) {
        self.verdict_id = id;
        self.reason = (!reason.is_empty()).then(|| sanitize_error(reason));
        self.green = !self.partial && trial_check::is_green(self.check_verdict());
        self.refresh_sentence();
        self.finished_at = now();
    }
    pub(super) fn refresh_sentence(&mut self) {
        self.verdict_sentence = self.sentence(self.verdict_id);
        for path in &self.recovery_backups {
            self.verdict_sentence.push(' ');
            self.verdict_sentence.push_str(&backup_notice(path));
        }
    }
    pub fn check_verdict(&self) -> VerdictId {
        if self.verdict_id == VerdictId::Applied {
            if self.partial {
                VerdictId::NotChecked
            } else {
                self.prior_verdict.unwrap_or(VerdictId::NotChecked)
            }
        } else {
            self.verdict_id
        }
    }
    pub fn check_sentence(&self) -> String {
        self.sentence(self.check_verdict())
    }
    fn sentence(&self, id: VerdictId) -> String {
        trial_check::verdict_sentence(
            id,
            VerdictContext {
                reason: self.reason.as_deref().unwrap_or_default(),
                protected: &self.protected_edits,
                stale: &self.stale_paths,
                count: self.operations.len(),
                class: self.evidence_class,
                partial: self.partial,
            },
        )
    }
    pub fn can_accept(&self) -> bool {
        use VerdictId::*;
        !self.operations.is_empty()
            && matches!(
                self.verdict_id,
                Passed
                    | PassedProtected
                    | NoTestsRan
                    | NonTestCheck
                    | NotChecked
                    | CheckFailed
                    | CheckNotRun
            )
    }
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Phase {
    Running,
    Rechecking,
    Ready,
    Applying,
    Applied,
    Undoing,
    Undone,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Bundle {
    #[serde(default)]
    pub(super) task_owned: bool,
    pub(super) phase: Phase,
    pub(super) root: PathBuf,
    pub(super) base: Fingerprint,
    pub(super) ops: Vec<ChangeOp>,
    pub(super) receipt: TrialReceipt,
    pub(super) created_dirs: Vec<String>,
    pub(super) post: Option<Fingerprint>,
}

pub(super) fn read<T: DeserializeOwned>(path: &Path) -> Result<T> {
    ensure!(path.symlink_metadata()?.is_file(), "Invalid trial state.");
    Ok(serde_json::from_reader(std::io::BufReader::new(
        fs::File::open(path)?,
    ))?)
}
pub(super) fn save(path: &Path, data: &impl Serialize) -> Result<()> {
    let parent = path.parent().context("Missing state directory")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut out = std::io::BufWriter::new(tmp.as_file_mut());
        serde_json::to_writer(&mut out, data)?;
        out.flush()?;
    }
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}
pub(super) fn state_location() -> Result<PathBuf> {
    let Some(dir) = std::env::var_os("RW_STATE_DIR") else {
        let home = std::env::var_os("HOME").context("Set RW_STATE_DIR to a private directory.")?;
        return Ok(PathBuf::from(home)
            .canonicalize()?
            .join(".repo-wizard/state"));
    };
    let dir = std::path::absolute(dir)?;
    let parent = dir
        .parent()
        .context("Invalid state location")?
        .canonicalize()?;
    Ok(parent.join(dir.file_name().context("Invalid state location")?))
}
fn state(root: Option<&Path>) -> Result<PathBuf> {
    let target = state_location()?;
    if let Some(root) = root {
        ensure!(
            !target.starts_with(root) && !root.starts_with(&target),
            "Choose an RW_STATE_DIR outside this folder."
        );
    }
    if std::env::var_os("RW_STATE_DIR").is_some() {
        return private_dir(&target);
    }
    let parent = target.parent().context("Invalid state location")?;
    fs::create_dir_all(parent)?;
    ensure!(
        parent.symlink_metadata()?.is_dir(),
        "State parent must not be a symlink."
    );
    let dir = private_dir(&target)?;
    migrate_state(parent, &dir)?;
    Ok(dir)
}

// Publish trust last so an interrupted move can resume. Worktrees, CLI shims
// and other files in the shared parent stay where they are.
fn migrate_state(old: &Path, dir: &Path) -> Result<()> {
    let trust = dir.join("trust.json");
    let legacy = old.join("trust.json");
    if trust.try_exists()? || !legacy.try_exists()? {
        return Ok(());
    }
    let lock = private_file(&dir.join("trust.lock"))?;
    lock.lock()?;
    if trust.try_exists()? {
        return Ok(());
    }
    let folders: HashMap<PathBuf, String> = read(&legacy)?;
    let journals: BTreeSet<_> = folders.keys().map(|root| key(root)).collect();
    for entry in fs::read_dir(old)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let kind = entry.file_type()?;
        if (kind.is_dir() && journals.contains(name))
            || (kind.is_file() && name.starts_with("trial-") && name.ends_with(".json"))
        {
            let target = dir.join(name);
            ensure!(!target.try_exists()?, "Conflicting trial state: {name}");
            fs::rename(entry.path(), target)?;
        }
    }
    save(&trust, &folders)
}

fn trust(root: &Path, ack: bool) -> Result<bool> {
    let root = root.canonicalize()?;
    ensure!(root.is_dir(), "Expected a folder.");
    let dir = state(Some(&root))?;
    trust_at(&dir, root, ack)
}
pub(super) fn trusted_state(root: &Path) -> Result<PathBuf> {
    let root = root.canonicalize()?;
    ensure!(root.is_dir(), "Expected a folder.");
    let dir = state(Some(&root))?;
    ensure!(
        trust_at(&dir, root, false)?,
        "Trust required. {TRUST_NOTICE}"
    );
    Ok(dir)
}
fn trust_at(dir: &Path, root: PathBuf, ack: bool) -> Result<bool> {
    let lock = private_file(&dir.join("trust.lock"))?;
    lock.lock()?;
    let path = dir.join("trust.json");
    let mut folders: HashMap<PathBuf, String> = if path.try_exists()? {
        read(&path)?
    } else {
        Default::default()
    };
    if ack {
        folders.insert(root.clone(), TRUST_NOTICE.into());
        save(&path, &folders)?;
    }
    Ok(folders.get(&root).is_some_and(|s| s == TRUST_NOTICE))
}
pub fn acknowledge_folder_trust(root: &Path) -> Result<()> {
    trust(root, true).map(|_| ())
}
pub fn get_folder_trust(root: &Path) -> Result<bool> {
    trust(root, false)
}

pub(super) fn bundle_path(dir: &Path, id: &str) -> Result<PathBuf> {
    ensure!(
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
        "Invalid trial id."
    );
    Ok(dir.join(format!("trial-{id}.json")))
}
impl Bundle {
    pub(super) fn validate(&self) -> Result<()> {
        diff::validate_import_paths(&self.ops)?;
        ensure!(
            self.receipt.base_fingerprint == self.base.digest
                && self.receipt.diff_sha256 == diff::diff_hash(&self.ops)
                && self.receipt.operations
                    == self.ops.iter().map(ChangeOp::operation).collect::<Vec<_>>(),
            "The stored change does not match its receipt."
        );
        Ok(())
    }
    pub(super) fn save(&self, dir: &Path) -> Result<()> {
        save(&bundle_path(dir, &self.receipt.run_id)?, self)
    }
    pub(super) fn load(dir: &Path, id: &str) -> Result<Self> {
        let mut b: Self = read(&bundle_path(dir, id)?)?;
        if b.phase == Phase::Applied {
            b.receipt.applied = true;
            b.receipt.apply_status = ApplyStatus::Applied;
        }
        ensure!(b.receipt.run_id == id, "Mismatched trial id.");
        b.validate()?;
        Ok(b)
    }
    pub(super) fn stale(&mut self) -> Result<bool> {
        let fp = diff::folder_fingerprint(&self.root)?;
        let expected = self.post.as_ref().unwrap_or(&self.base);
        if expected == &fp {
            return Ok(false);
        }
        self.receipt.stale_paths = expected.changed_paths(&fp);
        self.receipt.set(VerdictId::Stale, "");
        Ok(true)
    }
    fn capture(&mut self, change: diff::CapturedChange) {
        let r = &mut self.receipt;
        r.ignored_omitted = change.ignored_omitted_count;
        r.refused_reason = change.refused_reason;
        r.diff_sha256 = change.diff_sha256;
        r.operations = change.ops.iter().map(ChangeOp::operation).collect();
        r.protected_edits = change
            .ops
            .iter()
            .filter(|op| {
                trial_check::protected_path(
                    &op.path,
                    op.before.as_ref().map(|f| f.bytes.as_slice()),
                    op.after.as_ref().map(|f| f.bytes.as_slice()),
                    r.check_command.as_deref().unwrap_or(""),
                )
            })
            .map(|op| op.path.clone())
            .collect();
        self.ops = change.ops;
    }
}
// A check can leave read-only build directories or Finder-locked files.
// Repair only private copies, never the targets of links in them.
fn repair_trial_tree(path: &Path) {
    let Ok(meta) = path.symlink_metadata() else {
        return;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if !meta.is_dir() && meta.nlink() > 1 {
            return;
        }
        #[cfg(target_os = "macos")]
        {
            use std::{ffi::CString, os::macos::fs::MetadataExt};
            const UF_IMMUTABLE: u32 = 0x2;
            const UF_APPEND: u32 = 0x4;
            const BLOCKING_FLAGS: u32 = UF_IMMUTABLE | UF_APPEND;
            unsafe extern "C" {
                fn lchflags(path: *const std::ffi::c_char, flags: u32) -> i32;
            }
            let flags = meta.st_flags();
            if flags & BLOCKING_FLAGS != 0 {
                if let Ok(name) = CString::new(path.as_os_str().as_encoded_bytes()) {
                    // SAFETY: name is NUL-terminated and live for the call. lchflags
                    // leaves symlink targets alone. The removal retry checks success.
                    unsafe { lchflags(name.as_ptr(), flags & !BLOCKING_FLAGS) };
                }
            }
        }
        if meta.is_dir() || meta.is_file() {
            let mode = meta.mode() | if meta.is_dir() { 0o700 } else { 0o600 };
            if mode != meta.mode() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
            }
        }
    }
    if meta.is_dir() {
        if let Ok(children) = fs::read_dir(path) {
            for child in children.flatten() {
                repair_trial_tree(&child.path());
            }
        }
    }
}

pub(super) fn remove_trial_tree(path: &Path) -> std::io::Result<()> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => {
            repair_trial_tree(path);
            fs::remove_dir_all(path)
        }
    }
}

pub(super) struct Folder {
    pub(super) dir: PathBuf,
    pub(super) folder: PathBuf,
    pub(super) root: PathBuf,
}
impl Folder {
    // Deletion also needs a validated state directory when the checkout is gone.
    pub(super) fn locked(lock: &TrialLock) -> Result<Self> {
        let root = lock.root.clone();
        let dir = match &lock.temporary_state {
            Some(temp) => private_dir(temp.path())?,
            None => state(Some(&root))?,
        };
        let folder = private_dir(&dir.join(key(&root)))?;
        Ok(Self { dir, folder, root })
    }
    pub(super) fn open(lock: &TrialLock) -> Result<Self> {
        let f = Self::locked(lock)?;
        f.recover()?;
        Ok(f)
    }
    fn active(&self) -> PathBuf {
        self.folder.join("active.json")
    }
    fn copies(&self) -> PathBuf {
        self.folder.join("copies")
    }
    fn begin(&self, b: &Bundle) -> Result<()> {
        if b.phase == Phase::Running {
            b.save(&self.dir)?;
            save(&self.active(), &b.receipt.run_id)
        } else {
            save(&self.active(), &b.receipt.run_id)?;
            b.save(&self.dir)
        }
    }
    fn settle(&self, b: &Bundle) -> Result<()> {
        b.save(&self.dir)?;
        if b.phase == Phase::Applied {
            save(&self.folder.join("applied.json"), &b.receipt.run_id)?;
        }
        if b.phase == Phase::Undone {
            let applied = self.folder.join("applied.json");
            if applied.try_exists()? && read::<String>(&applied)? == b.receipt.run_id {
                fs::remove_file(applied)?;
            }
        }
        save(&self.folder.join("last.json"), &b.receipt.run_id)?;
        if self.active().try_exists()? {
            fs::remove_file(self.active())?;
        }
        self.cleanup_copies();
        Ok(())
    }
    fn cleanup_copies(&self) {
        // A leftover copy is safe to retry on the next open under the folder lock.
        if let Err(e) = remove_trial_tree(&self.copies()) {
            log::warn!(
                "Trial cleanup deferred: {}",
                sanitize_error(&format!("{}: {e}", self.root.display()))
            );
        }
    }
    fn recovery_notice(&self) -> Result<Option<String>> {
        let path = self.folder.join("recovery-notice.json");
        path.try_exists()?.then(|| read(&path)).transpose()
    }
    // Only the client opening this folder consumes the notice, under its lock.
    pub(super) fn take_recovery_notice(&self) -> Result<Option<String>> {
        let notice = self.recovery_notice()?;
        if notice.is_some() {
            fs::remove_file(self.folder.join("recovery-notice.json"))?;
        }
        Ok(notice)
    }
    fn recover(&self) -> Result<()> {
        if self.active().try_exists()? {
            let id: String = read(&self.active())?;
            let mut b = Bundle::load(&self.dir, &id)?;
            ensure!(b.root == self.root, "Mismatched trial folder.");
            match b.phase {
                Phase::Rechecking if b.post.is_some() => {
                    b.phase = Phase::Applied;
                    b.receipt.prior_verdict = Some(VerdictId::RunStopped);
                    b.receipt
                        .set(VerdictId::Applied, "The previous check was interrupted.");
                }
                Phase::Running | Phase::Rechecking => {
                    b.receipt.set(
                        VerdictId::RunStopped,
                        "The previous session ended unexpectedly.",
                    );
                    b.phase = Phase::Ready;
                }
                Phase::Applying | Phase::Undoing => {
                    let restore = b.phase == Phase::Applying;
                    if let Some(path) =
                        diff::backup_external_edits(&b.root, &b.ops, &self.folder, &id)?
                    {
                        let path = sanitize_error(&path.to_string_lossy());
                        let mut notice = self.recovery_notice()?.unwrap_or_default();
                        if !notice.is_empty() {
                            notice.push(' ');
                        }
                        notice.push_str(&backup_notice(&path));
                        save(&self.folder.join("recovery-notice.json"), &notice)?;
                        b.receipt.recovery_backups.push(path);
                        // Keep the location even if the restore itself is interrupted.
                        b.save(&self.dir)?;
                    }
                    diff::install(&b.root, &b.ops, restore, &b.created_dirs)
                        .context("Could not restore the interrupted file transaction")?;
                    if restore {
                        b.phase = Phase::Ready;
                        b.receipt
                            .set(VerdictId::RunStopped, "Interrupted apply was rolled back.");
                    } else {
                        b.phase = Phase::Applied;
                        b.post = Some(diff::folder_fingerprint(&b.root)?);
                        b.receipt.refresh_sentence();
                    }
                }
                _ => (),
            }
            self.settle(&b)?;
        } else {
            self.cleanup_copies();
        }
        Ok(())
    }
}

/// Surface a rollback before the next command can replace the last receipt.
pub fn recover_locked(lock: &TrialLock) -> Result<Option<String>> {
    let f = Folder::locked(lock)?;
    if f.active().try_exists()? {
        f.recover()?;
    }
    f.take_recovery_notice()
}

/// Recover unfinished journals and deletions without disturbing a live owner.
pub fn recover_interrupted() -> Result<()> {
    let location = state_location()?;
    if !location.try_exists()?
        && (std::env::var_os("RW_STATE_DIR").is_some()
            || !location.with_file_name("trust.json").try_exists()?)
    {
        return Ok(());
    }
    let dir = state(None)?;
    super::trial_task::sweep_saved_tasks(&dir)?;
    let trust_file = dir.join("trust.json");
    if !trust_file.try_exists()? {
        return Ok(());
    }
    let folders: std::collections::BTreeMap<PathBuf, String> = read(&trust_file)?;
    let mut failures = Vec::new();
    for root in folders.keys() {
        let recover = || -> Result<()> {
            if !root.try_exists()? {
                return Ok(());
            }
            let folder = dir.join(key(root));
            if !folder.join("active.json").try_exists()? && !folder.join("copies").try_exists()? {
                return Ok(());
            }
            let lock = match TrialLock::acquire(root, "recovery") {
                Err(e)
                    if e.downcast_ref::<std::io::Error>()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::WouldBlock) =>
                {
                    return Ok(())
                }
                other => other?,
            };
            ensure!(&lock.root == root, "The interrupted folder has moved.");
            Folder::open(&lock)?;
            Ok(())
        };
        if let Err(e) = recover() {
            failures.push(format!("{}: {e:#}", root.display()));
        }
    }
    ensure!(failures.is_empty(), "{}", failures.join("; "));
    Ok(())
}

/// Keep sample receipts and trust records scoped to the temporary project.
pub fn temporary_session(root: &Path, surface: &str) -> Result<TrialLock> {
    let mut lock = TrialLock::acquire(root, surface)?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let temp = builder.prefix("rw-sample-").tempdir()?;
    let dir = private_dir(temp.path())?;
    ensure!(
        !dir.starts_with(&lock.root),
        "State must be outside the sample."
    );
    trust_at(&dir, lock.root.clone(), true)?;
    lock.temporary_state = Some(temp);
    Ok(lock)
}

pub fn reclaim_trial_state(root: &Path) -> Result<Option<TrialReceipt>> {
    let lock = TrialLock::acquire(root, "recovery")?;
    reclaim_locked(&lock)
}
pub fn reclaim_locked(lock: &TrialLock) -> Result<Option<TrialReceipt>> {
    let f = Folder::open(lock)?;
    let last = f.folder.join("last.json");
    if !last.try_exists()? {
        return Ok(None);
    }
    let id: String = read(&last)?;
    let b = refresh(&f, &id)?;
    Ok((b.phase != Phase::Undone).then_some(b.receipt))
}
fn refresh(f: &Folder, id: &str) -> Result<Bundle> {
    let mut b = Bundle::load(&f.dir, id)?;
    ensure!(b.root == f.root, "Trial belongs to a different folder.");
    if matches!(b.phase, Phase::Ready | Phase::Applied)
        && !matches!(
            b.receipt.verdict_id,
            VerdictId::RunStopped | VerdictId::Stale
        )
        && b.stale()?
        && !id.starts_with("task-")
    {
        b.save(&f.dir)?;
    }
    Ok(b)
}
pub fn get_trial(root: &Path, id: &str) -> Result<TrialReceipt> {
    let lock = TrialLock::acquire(root, "review")?;
    get_locked(&lock, id)
}
pub fn get_locked(lock: &TrialLock, id: &str) -> Result<TrialReceipt> {
    let b = refresh(&Folder::open(lock)?, id)?;
    ensure!(b.phase != Phase::Undone, "This trial has been undone.");
    Ok(b.receipt)
}
#[derive(Serialize)]
pub struct TrialFile {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
}
pub fn trial_files(root: &Path, id: &str) -> Result<Vec<TrialFile>> {
    let lock = TrialLock::acquire(root, "review")?;
    Ok(review_locked(&lock, id)?.1)
}
pub fn review_locked(lock: &TrialLock, id: &str) -> Result<(TrialReceipt, Vec<TrialFile>)> {
    let b = refresh(&Folder::open(lock)?, id)?;
    let text = |img: Option<diff::FileImage>| {
        img.map(|img| match std::str::from_utf8(&img.bytes) {
            Ok(s) if !s.contains('\0') => sanitize_redacted_plain(s),
            _ => format!("[binary, {} bytes]", img.bytes.len()),
        })
    };
    let files = b
        .ops
        .into_iter()
        .map(|op| TrialFile {
            path: sanitize_error(&op.path),
            before: text(op.before),
            after: text(op.after),
        })
        .collect();
    Ok((b.receipt, files))
}

// Dismiss the review without forgetting an applied trial's undo journal.
pub fn finish_trial(lock: &TrialLock, id: &str) -> Result<()> {
    dismiss(lock, id, Phase::Applied)
}
pub fn discard_trial(lock: &TrialLock, id: &str) -> Result<()> {
    dismiss(lock, id, Phase::Ready)
}
fn dismiss(lock: &TrialLock, id: &str, phase: Phase) -> Result<()> {
    ensure!(
        !id.starts_with("task-"),
        "Use task history to clear this step."
    );
    let f = Folder::open(lock)?;
    let b = Bundle::load(&f.dir, id)?;
    ensure!(
        b.root == f.root && b.phase == phase,
        "Cannot dismiss this trial."
    );
    let last = f.folder.join("last.json");
    if last.try_exists()? && read::<String>(&last)? == id {
        fs::remove_file(last)?;
    }
    if phase == Phase::Ready {
        fs::remove_file(bundle_path(&f.dir, id)?)?;
    }
    Ok(())
}

type Answers = HashMap<String, tokio::sync::oneshot::Sender<bool>>;
static PERMISSIONS: LazyLock<Mutex<Answers>> = LazyLock::new(Default::default);
struct Pending(String);
impl Drop for Pending {
    fn drop(&mut self) {
        PERMISSIONS.lock().unwrap().remove(&self.0);
    }
}
pub fn answer_trial_permission(request_id: &str, allow: bool) -> bool {
    PERMISSIONS
        .lock()
        .unwrap()
        .remove(request_id)
        .is_some_and(|reply| reply.send(allow).is_ok())
}
fn permission_prompt(emit: Emit) -> acp_service::PermissionPrompt {
    Arc::new(move |title| {
        let emit = emit.clone();
        Box::pin(async move {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let pending = Pending(Uuid::new_v4().to_string());
            PERMISSIONS.lock().unwrap().insert(pending.0.clone(), tx);
            emit(TrialEvent::Permission {
                request_id: pending.0.clone(),
                title: sanitize_error(&title),
            });
            rx.await.unwrap_or(false)
        })
    })
}

static RUNS: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> = LazyLock::new(Default::default);
struct Registration(String);
impl Drop for Registration {
    fn drop(&mut self) {
        RUNS.lock().unwrap().remove(&self.0);
    }
}
pub fn cancel_trial(id: &str) -> bool {
    let runs = RUNS.lock().unwrap();
    if let Some(stop) = runs.get(id) {
        stop.notify_one();
        return true;
    }
    false
}
pub fn stop_all_trials() {
    for stop in RUNS.lock().unwrap().values() {
        stop.notify_one();
    }
}

pub fn pinned_check(req: &TrialRequest) -> DetectedCheck {
    if !req.auto_verify {
        DetectedCheck::default()
    } else if let Some(cmd) = &req.verify_cmd {
        DetectedCheck {
            command: Some(cmd.clone()),
            class: CheckClass::ExitCodeOnly,
        }
    } else {
        trial_check::detect_check(&req.root_path)
    }
}

pub(super) type Emit = Arc<dyn Fn(TrialEvent) + Send + Sync>;
pub async fn run_trial(
    req: TrialRequest,
    surface: &str,
    on_event: impl Fn(TrialEvent) + Send + Sync + 'static,
) -> Result<TrialReceipt> {
    start(req, surface, None, Arc::new(on_event)).await
}
pub async fn refine_trial(
    req: TrialRequest,
    prior: &str,
    surface: &str,
    on_event: impl Fn(TrialEvent) + Send + Sync + 'static,
) -> Result<TrialReceipt> {
    start(req, surface, Some(prior), Arc::new(on_event)).await
}
async fn start(
    req: TrialRequest,
    surface: &str,
    prior: Option<&str>,
    emit: Emit,
) -> Result<TrialReceipt> {
    let lock = TrialLock::acquire(&req.root_path, surface)?;
    run_locked(req, &lock, prior, emit).await
}
pub async fn run_locked(
    mut req: TrialRequest,
    lock: &TrialLock,
    prior: Option<&str>,
    emit: Emit,
) -> Result<TrialReceipt> {
    ensure!(
        req.root_path.canonicalize()? == lock.root,
        "Mismatched folder lock."
    );
    req.root_path = lock.root.clone();
    let f = Folder::open(lock)?;
    ensure!(
        trust_at(&f.dir, f.root.clone(), false)?,
        "Trust required. {TRUST_NOTICE}"
    );
    ensure!(
        req.max_tries > 0 && req.agent_timeout_secs > 0 && req.check_timeout_secs > 0,
        "Limits must be positive."
    );
    ensure!(!req.prompt.trim().is_empty(), "Empty task.");
    let path = bundle_path(&f.dir, &req.run_id)?;
    ensure!(!path.try_exists()?, "Trial id already in use.");
    let (_registration, stop) = register(&req.run_id)?;
    let started_at = now();
    let base = diff::folder_fingerprint(&f.root)?;
    let check = pinned_check(&req);
    ensure!(
        req.setup_command.is_none() || check.command.is_some(),
        "Setup requires a check."
    );
    let mut seed = Vec::new();
    if let Some(id) = prior {
        let previous = Bundle::load(&f.dir, id)?;
        ensure!(
            previous.root == f.root
                && previous.phase == Phase::Ready
                && previous.receipt.can_accept()
                && previous.base == base,
            "Cannot refine an applied or stale change."
        );
        seed = previous.ops;
    }
    let mut b = new_bundle(&req, &check, base, started_at);
    f.begin(&b)?;
    emit(TrialEvent::Pinned(DetectedCheck {
        command: b.receipt.check_command.clone(),
        class: check.class,
    }));
    let result = tokio::select! {
        biased;
        _=stop.notified()=>Ok((VerdictId::RunStopped,"Cancelled.".into())),
        result=attempts(&req,&f,&mut b,seed,&check,&emit)=>result,
    };
    let (id, reason) = result.unwrap_or_else(|_| {
        (
            VerdictId::RunStopped,
            "Could not prepare or finish the trial copy.".into(),
        )
    });
    b.receipt.set(id, &reason);
    if b.stale().is_err() {
        b.receipt
            .set(VerdictId::RunStopped, "Could not recheck the folder.");
    }
    b.phase = Phase::Ready;
    f.settle(&b)?;
    Ok(b.receipt)
}

fn register(id: &str) -> Result<(Registration, Arc<Notify>)> {
    let stop = Arc::new(Notify::new());
    {
        let mut runs = RUNS.lock().unwrap();
        ensure!(!runs.contains_key(id), "Trial already running.");
        runs.insert(id.to_owned(), stop.clone());
    }
    Ok((Registration(id.to_owned()), stop))
}

fn new_bundle(
    req: &TrialRequest,
    check: &DetectedCheck,
    base: Fingerprint,
    started_at: u64,
) -> Bundle {
    let receipt = TrialReceipt {
        schema: "rw.trial.receipt/1".into(),
        run_id: req.run_id.clone(),
        verdict_id: VerdictId::RunStopped,
        verdict_sentence: String::new(),
        base_commit: diff::base_commit(&req.root_path),
        base_fingerprint: base.digest.clone(),
        diff_sha256: diff::diff_hash(&[]),
        operations: vec![],
        check_command: check.command.as_deref().map(sanitize_redacted_plain),
        check_source: if check.command.is_none() {
            "none"
        } else if req.verify_cmd.is_some() {
            "pinned"
        } else {
            "detected"
        }
        .into(),
        evidence_class: check.class,
        exit_code: None,
        tests_run: None,
        setup_command: req.setup_command.as_deref().map(sanitize_redacted_plain),
        protected_edits: vec![],
        tries: 0,
        max_tries: req.max_tries,
        agent_timeout_secs: req.agent_timeout_secs,
        check_timeout_secs: req.check_timeout_secs,
        agent_id: sanitize_error(&req.config.id),
        env: EnvMode::Copied,
        stale_paths: vec![],
        ignored_omitted: 0,
        refused_reason: None,
        partial: false,
        started_at,
        finished_at: started_at,
        rw_version: option_env!("REPO_WIZARD_RELEASE_TAG")
            .filter(|s| !s.is_empty())
            .unwrap_or(env!("CARGO_PKG_VERSION"))
            .into(),
        prior_verdict: None,
        reason: None,
        check_ran: false,
        check_output: String::new(),
        green: false,
        apply_status: ApplyStatus::NotApplied,
        apply_error: None,
        applied: false,
        recovery_backups: vec![],
    };
    Bundle {
        task_owned: req.run_id.starts_with("task-"),
        phase: Phase::Running,
        root: req.root_path.clone(),
        base,
        ops: vec![],
        receipt,
        created_dirs: vec![],
        post: None,
    }
}

async fn attempts(
    req: &TrialRequest,
    f: &Folder,
    b: &mut Bundle,
    mut seed: Vec<ChangeOp>,
    check: &DetectedCheck,
    emit: &Emit,
) -> Result<(VerdictId, String)> {
    use VerdictId::*;
    let copies = private_dir(&f.copies())?;
    let parent_hash = (!seed.is_empty()).then(|| diff::diff_hash(&seed));
    let mut prompt = req.prompt.clone();
    for turn in 1..=req.max_tries {
        if b.stale()? {
            return Ok((Stale, String::new()));
        }
        b.receipt.tries = turn;
        b.receipt.tests_run = None;
        b.receipt.exit_code = None;
        b.receipt.check_ran = false;
        b.receipt.check_output.clear();
        emit(TrialEvent::Step("Preparing a private copy.".into()));
        let agent = copies.join(format!("agent-{}", Uuid::new_v4()));
        if let Err(e) = diff::create_trial_copy(&b.root, &agent, true) {
            let reason = sanitize_error(&e.to_string());
            b.receipt.refused_reason = Some(reason.clone());
            return Ok((Refused, reason));
        }
        if !seed.is_empty() {
            diff::install(&agent, &seed, false, &[])?;
        }
        emit(TrialEvent::Step(format!("Agent attempt {turn}.")));
        let run = acp_service::run_trial_agent(
            req.run_id.clone(),
            req.config.clone(),
            &agent,
            prompt.clone(),
            req.model_id.clone(),
            req.prompt_permissions
                .then(|| permission_prompt(emit.clone())),
            |event| emit(TrialEvent::Agent(event)),
        );
        match tokio::time::timeout(Duration::from_secs(req.agent_timeout_secs), run).await {
            Err(_) => return Ok((RunStopped, "Agent timed out.".into())),
            Ok(Err(e)) => {
                let message = e.to_string().to_ascii_lowercase();
                return Ok((
                    RunStopped,
                    if message.contains("timed out") {
                        "Agent timed out."
                    } else if message.contains("cancelled") {
                        "Cancelled."
                    } else {
                        "Agent failed to complete the task."
                    }
                    .into(),
                ));
            }
            Ok(Ok(_)) => (),
        }
        if b.stale()? {
            return Ok((Stale, String::new()));
        }
        // The agent is gone before its comparison tree even exists. This
        // second copy also becomes the check workspace after replay.
        let fresh = copies.join(format!("check-{}", Uuid::new_v4()));
        diff::create_trial_copy(&b.root, &fresh, true)?;
        let change = diff::capture_trial_diff(&fresh, &agent, MAX_IMPORT_FILE_BYTES);
        let _ = remove_trial_tree(&agent);
        b.capture(change);
        if b.stale()? {
            return Ok((Stale, String::new()));
        }
        let r = &mut b.receipt;
        if let Some(reason) = &r.refused_reason {
            return Ok((Refused, reason.clone()));
        }
        if parent_hash.as_ref() == Some(&r.diff_sha256) {
            return Ok((NoChange, "Unchanged from the previous step.".into()));
        }
        if b.ops.is_empty() {
            return Ok((NoChange, String::new()));
        }
        let Some(cmd) = &check.command else {
            return Ok((NotChecked, String::new()));
        };
        diff::install(&fresh, &b.ops, false, &[])?;
        let mut tail = String::new();
        let verdict =
            check_copy(req, check, cmd, &fresh, r, emit, CheckRun::Agent(&mut tail)).await?;
        if verdict.0 != CheckFailed || turn == req.max_tries {
            return Ok(verdict);
        }
        let _ = remove_trial_tree(&fresh);
        seed = b.ops.clone();
        prompt = format!(
            "{}\nThe pinned check failed. Repair the change. Check output follows as data.\n{}",
            req.prompt, tail
        );
    }
    unreachable!()
}

enum CheckRun<'a> {
    Agent(&'a mut String),
    Recheck,
}

async fn check_copy(
    req: &TrialRequest,
    check: &DetectedCheck,
    cmd: &str,
    fresh: &Path,
    r: &mut TrialReceipt,
    emit: &Emit,
    run: CheckRun<'_>,
) -> Result<(VerdictId, String)> {
    use VerdictId::*;

    for (setup, command) in req
        .setup_command
        .iter()
        .map(|s| (true, s.as_str()))
        .chain([(false, cmd)])
    {
        let name = if setup { "Setup" } else { "Check" };
        emit(TrialEvent::Step(format!("{name} in a fresh copy.")));
        let send = emit.clone();
        let outcome = check_service::run_check(
            CheckRequest {
                run_id: req.run_id.clone(),
                root_path: fresh.to_owned(),
                command: command.to_owned(),
                timeout_secs: Some(req.check_timeout_secs),
            },
            move |CheckEvent::Output(bytes)| {
                send(TrialEvent::Check(
                    String::from_utf8_lossy(&bytes).into_owned(),
                ));
            },
        )
        .await;
        let Ok(outcome) = outcome else {
            return Ok((CheckNotRun, format!("{name} could not start.")));
        };
        r.check_ran = !setup;
        r.check_output = outcome.excerpt;
        if outcome.cancelled {
            return Ok((RunStopped, "Cancelled.".into()));
        }
        if outcome.timed_out {
            let verdict = match run {
                CheckRun::Agent(_) => CheckNotRun,
                CheckRun::Recheck => RunStopped,
            };
            return Ok((verdict, format!("{name} timed out.")));
        }
        if setup {
            if !outcome.passed {
                return Ok((CheckNotRun, "Setup failed.".into()));
            }
            continue;
        }
        r.exit_code = outcome.exit_code;
        if let CheckRun::Agent(tail) = run {
            *tail = outcome.tail;
        }
        let summary = outcome.summary;
        r.tests_run = summary.tests_run;
        let (id, class) = trial_check::classify(
            req.verify_cmd.is_some(),
            check.class,
            r.exit_code,
            &summary,
            !r.protected_edits.is_empty(),
        );
        r.evidence_class = class;
        return Ok((
            id,
            if id == CheckNotRun {
                "Check command unavailable or interrupted."
            } else {
                ""
            }
            .into(),
        ));
    }

    unreachable!()
}

/// Recheck the same bytes without launching an agent. Journal the in-flight
/// check so a crash clears the old mark without losing the applied files' undo.
pub async fn recheck_locked(
    req: TrialRequest,
    lock: &TrialLock,
    id: Option<&str>,
    emit: Emit,
) -> Result<TrialReceipt> {
    use VerdictId::*;
    let f = Folder::open(lock)?;
    ensure!(
        req.root_path == f.root && trust_at(&f.dir, f.root.clone(), false)?,
        "Trust required. {TRUST_NOTICE}"
    );
    let check = pinned_check(&req);
    let cmd = check.command.as_deref().context("No check command.")?;
    let mut b = if let Some(id) = id {
        let b = refresh(&f, id)?;
        if b.receipt.verdict_id == Stale {
            return Ok(b.receipt);
        }
        ensure!(
            b.receipt.can_accept()
                || b.phase == Phase::Applied
                || b.receipt.tries == 0 && b.receipt.agent_id.is_empty(),
            "Cannot recheck this result."
        );
        ensure!(
            b.receipt.check_command == Some(sanitize_redacted_plain(cmd))
                && b.receipt.setup_command
                    == req.setup_command.as_deref().map(sanitize_redacted_plain)
                && (b.receipt.check_source == "pinned") == req.verify_cmd.is_some(),
            "Check settings changed. Start a new trial."
        );
        b
    } else {
        ensure!(
            !bundle_path(&f.dir, &req.run_id)?.try_exists()?,
            "Trial id already in use."
        );
        let mut b = new_bundle(&req, &check, diff::folder_fingerprint(&f.root)?, now());
        b.receipt.agent_id.clear();
        b
    };
    let (_registration, stop) = register(&req.run_id)?;
    let applied = b.phase == Phase::Applied;
    if id.is_some() {
        b.phase = Phase::Rechecking;
    }
    let r = &mut b.receipt;
    r.exit_code = None;
    r.tests_run = None;
    r.evidence_class = check.class;
    r.check_timeout_secs = req.check_timeout_secs;
    r.check_ran = false;
    r.check_output.clear();
    r.set(RunStopped, "Check interrupted.");
    f.begin(&b)?;
    emit(TrialEvent::Pinned(DetectedCheck {
        command: b.receipt.check_command.clone(),
        class: check.class,
    }));
    let r = &mut b.receipt;
    let run = async {
        let fresh = private_dir(&f.copies())?.join(format!("check-{}", Uuid::new_v4()));
        diff::create_trial_copy(&f.root, &fresh, true)?;
        if !applied {
            diff::install(&fresh, &b.ops, false, &[])?;
        }
        check_copy(&req, &check, cmd, &fresh, r, &emit, CheckRun::Recheck).await
    };
    let (verdict, reason) = tokio::select! {
        biased;
        _=stop.notified() => (RunStopped, "Cancelled.".into()),
        result=run => result.unwrap_or((CheckNotRun, "Could not prepare the check copy.".into())),
    };
    if applied {
        b.phase = Phase::Applied;
        r.prior_verdict = Some(verdict);
        r.set(Applied, &reason);
    } else {
        b.phase = Phase::Ready;
        r.set(verdict, &reason);
    }
    b.stale()?;
    f.settle(&b)?;
    Ok(b.receipt)
}

/// A non-interactive apply finishes the run. Keep the original check facts
/// even when a failed write required journal recovery.
pub fn apply_run_locked(
    lock: &TrialLock,
    mut receipt: TrialReceipt,
    allow_non_green: bool,
) -> Result<TrialReceipt> {
    let error = match accept_locked(lock, &receipt.run_id, allow_non_green, None) {
        Ok(r) if r.verdict_id == VerdictId::Stale => {
            receipt.stale_paths = r.stale_paths;
            receipt.set(VerdictId::Stale, "");
            receipt.verdict_sentence.clone()
        }
        Ok(r) => return Ok(r),
        Err(e) => {
            let reason = sanitize_error(&e.to_string());
            receipt.prior_verdict = Some(receipt.verdict_id);
            receipt.refused_reason = Some(reason.clone());
            receipt.set(VerdictId::Refused, &reason);
            reason
        }
    };
    let f = Folder::open(lock)?;
    let mut b = Bundle::load(&f.dir, &receipt.run_id)?;
    ensure!(
        b.root == f.root && b.phase == Phase::Ready,
        "Cannot record apply refusal. {error}"
    );
    receipt.apply_error = Some(error);
    receipt.apply_status = ApplyStatus::Refused;
    receipt.recovery_backups = b.receipt.recovery_backups;
    receipt.refresh_sentence();
    b.receipt = receipt;
    b.save(&f.dir)?;
    Ok(b.receipt)
}

pub fn accept_trial(
    id: &str,
    allow_non_green: bool,
    subset_paths: Option<Vec<String>>,
) -> Result<TrialReceipt> {
    let root = Bundle::load(&state(None)?, id)?.root;
    let lock = TrialLock::acquire(&root, "Accept")?;
    accept_locked(&lock, id, allow_non_green, subset_paths)
}
pub fn accept_locked(
    lock: &TrialLock,
    id: &str,
    allow_non_green: bool,
    subset_paths: Option<Vec<String>>,
) -> Result<TrialReceipt> {
    let f = Folder::open(lock)?;
    ensure!(
        !id.starts_with("task-"),
        "Accept this step through its task."
    );
    let mut b = refresh(&f, id)?;
    if b.receipt.verdict_id == VerdictId::Stale {
        return Ok(b.receipt);
    }
    ensure!(
        b.phase == Phase::Ready && b.receipt.can_accept(),
        "This change cannot be applied."
    );
    ensure!(
        b.receipt.green || allow_non_green,
        "This result needs explicit approval."
    );
    if let Some(paths) = subset_paths {
        let paths: BTreeSet<_> = paths.into_iter().collect();
        ensure!(
            !paths.is_empty() && paths.iter().all(|p| b.ops.iter().any(|op| &op.path == p)),
            "Unknown or empty selection."
        );
        b.receipt.partial = paths.len() != b.ops.len();
        b.ops.retain(|op| paths.contains(&op.path));
        b.receipt.operations.retain(|op| paths.contains(&op.path));
        b.receipt.diff_sha256 = diff::diff_hash(&b.ops);
        if b.receipt.partial {
            b.receipt.evidence_class = CheckClass::None;
            b.receipt.exit_code = None;
            b.receipt.tests_run = None;
            b.receipt.check_ran = false;
            b.receipt.check_output.clear();
            b.receipt.protected_edits.retain(|p| paths.contains(p));
        }
    }
    b.receipt.prior_verdict = Some(b.receipt.verdict_id);
    b.created_dirs = diff::missing_parents(&f.root, &b.ops)?;
    transact(&f, &mut b, false)?;
    Ok(b.receipt)
}
#[derive(Debug, Serialize)]
pub struct UndoResult {
    pub run_id: String,
    pub restored_files: usize,
}

pub fn trial_root(id: &str) -> Result<PathBuf> {
    Ok(Bundle::load(&state(None)?, id)?.root)
}
pub fn undo_trial(id: &str) -> Result<UndoResult> {
    undo_latest(&trial_root(id)?, Some(id))
}
pub fn undo_latest(root: &Path, id: Option<&str>) -> Result<UndoResult> {
    let lock = TrialLock::acquire(root, "Undo")?;
    undo_locked(&lock, id)
}
pub fn undo_locked(lock: &TrialLock, id: Option<&str>) -> Result<UndoResult> {
    let f = Folder::open(lock)?;
    let id = match id {
        Some(id) => id.to_owned(),
        None => read(&f.folder.join("applied.json")).context("No applied trial in this folder.")?,
    };
    let mut b = Bundle::load(&f.dir, &id)?;
    ensure!(
        b.root == f.root && b.phase == Phase::Applied,
        "No applied trial in this folder."
    );
    ensure!(
        b.post.as_ref() == Some(&diff::folder_fingerprint(&f.root)?),
        "Folder changed since Accept. Undo refused."
    );
    transact(&f, &mut b, true)?;
    Ok(UndoResult {
        run_id: id,
        restored_files: b.ops.len(),
    })
}
fn transact(f: &Folder, b: &mut Bundle, undo: bool) -> Result<()> {
    diff::preflight(&f.root, &b.ops, undo)?;
    b.phase = if undo {
        Phase::Undoing
    } else {
        Phase::Applying
    };
    f.begin(b)?;
    let result = (|| -> Result<()> {
        diff::install(&f.root, &b.ops, undo, &b.created_dirs)?;
        if undo {
            b.phase = Phase::Undone;
        } else {
            b.post = Some(diff::folder_fingerprint(&f.root)?);
            b.phase = Phase::Applied;
            let reason = b.receipt.reason.take().unwrap_or_default();
            b.receipt.applied = true;
            b.receipt.apply_status = ApplyStatus::Applied;
            b.receipt.set(VerdictId::Applied, &reason);
        }
        b.save(&f.dir)
    })();
    if let Err(error) = result {
        f.recover()
            .context("Rollback incomplete. Restart to recover.")?;
        bail!("Write failed. Restored the previous files. {error}")
    }
    f.settle(b)
}

#[cfg(all(test, unix))]
#[path = "trial_tests.rs"]
mod tests;
