//! Independent working copies and a content-addressed, byte-preserving change.
//! Renames are represented by a delete/create pair, including on case-folding filesystems.
use super::{
    harness_service::sha256_hex,
    trial_lock::private_dir,
    trial_sanitize::{sanitize_error, Redactor},
};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{ErrorKind, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::UNIX_EPOCH,
};

pub const MAX_IMPORT_FILE_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EnvMode {
    Copied,
    Shared,
}

fn git(root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(root);
    clear_git_env(&mut cmd);
    cmd.args([
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
    ]);
    cmd
}
pub(super) fn clear_git_env(cmd: &mut Command) {
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
}

fn output(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let result = git(root).args(args).output()?;
    ensure!(
        result.status.success(),
        "Could not inspect Git {}.",
        args[0]
    );
    Ok(result.stdout)
}
pub fn base_commit(root: &Path) -> Option<String> {
    if !root.join(".git").exists() {
        return None;
    }
    output(root, &["rev-parse", "--verify", "HEAD"])
        .ok()
        .map(|b| String::from_utf8_lossy(&b).trim().into())
}
fn paths(bytes: &[u8]) -> Result<BTreeSet<String>> {
    bytes
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| Ok(std::str::from_utf8(p)?.to_owned()))
        .collect()
}
fn git_files(root: &Path) -> Result<BTreeSet<String>> {
    paths(&output(
        root,
        &["ls-files", "-co", "--exclude-standard", "-z"],
    )?)
}
fn valid_name(part: &str) -> bool {
    !part
        .trim_end_matches([' ', '.'])
        .eq_ignore_ascii_case(".git")
        && !part.eq_ignore_ascii_case("git~1")
        && !part.contains(['\\', '\0'])
}
fn validate(path: &str) -> Result<()> {
    ensure!(
        !path.is_empty()
            && path
                .split('/')
                .all(|s| !matches!(s, "" | "." | "..") && valid_name(s))
            && Path::new(path)
                .components()
                .all(|c| matches!(c, Component::Normal(_))),
        "Unsafe path {}",
        sanitize_error(path)
    );
    Ok(())
}
// Never traverse a symlink when reading a tracked path, including a staged
// directory replaced by a link. Missing ancestors mean the file is absent.
fn existing(root: &Path, path: &str) -> Result<Option<fs::Metadata>> {
    validate(path)?;
    let mut current = root.to_owned();
    let mut parts = path.split('/').peekable();
    while let Some(piece) = parts.next() {
        current.push(piece);
        match current.symlink_metadata() {
            Ok(m) if parts.peek().is_none() => return Ok(Some(m)),
            Ok(m) if !m.is_dir() => return Ok(None),
            Ok(_) => (),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(None)
}
fn walk(root: &Path) -> Result<BTreeSet<String>> {
    ensure!(
        root.symlink_metadata()?.is_dir(),
        "Trial folder was replaced."
    );
    let mut todo = vec![root.to_owned()];
    let mut files = BTreeSet::new();
    while let Some(dir) = todo.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("Unsupported file name."))?;
            if name.eq_ignore_ascii_case(".git") {
                ensure!(dir == root, "Nested repositories are not supported.");
                continue;
            }
            let path = entry.path();
            if entry.file_type()?.is_dir() {
                todo.push(path)
            } else {
                files.insert(
                    path.strip_prefix(root)?
                        .to_str()
                        .context("Unsupported path")?
                        .to_owned(),
                );
            }
        }
    }
    Ok(files)
}
fn contents(path: &Path, meta: &fs::Metadata) -> Result<Vec<u8>> {
    if meta.is_symlink() {
        return Ok(fs::read_link(path)?.as_os_str().as_encoded_bytes().to_vec());
    }
    ensure!(meta.is_file(), "Special files cannot be imported.");
    Ok(fs::read(path)?)
}
fn mode(meta: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        meta.permissions().mode() & 0o7777
    }
    #[cfg(not(unix))]
    {
        if meta.permissions().readonly() {
            0o444
        } else {
            0o644
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fingerprint {
    pub digest: String,
    pub entries: BTreeMap<String, String>,
}
/// Git state that is part of a folder but is not a file in it. Each row is the
/// query whose answer is fingerprinted and the words a notice uses for it.
const GIT_STATE: [(&[&str], &str); 4] = [
    (&["for-each-ref"], "branches or tags"),
    (&["stash", "list"], "stashes"),
    (&["config", "--local", "--list"], "Git settings"),
    (&["worktree", "list", "--porcelain"], "worktrees"),
];
/// The fingerprint entry of one Git query. Stored fingerprints hold this key.
fn git_state_key(args: &[&str]) -> String {
    format!(".git/{}", args[0])
}
impl Fingerprint {
    /// What differs, as names for a notice: file paths, and plain words for
    /// Git state such as a new branch, which has no path to review.
    pub fn changed_paths(&self, other: &Self) -> Vec<String> {
        self.entries
            .keys()
            .chain(other.entries.keys())
            .filter(|p| self.entries.get(*p) != other.entries.get(*p))
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|path| {
                let state = GIT_STATE
                    .iter()
                    .find(|(args, _)| git_state_key(args) == path);
                if let Some((_, words)) = state {
                    (*words).into()
                } else if path.starts_with('\0') {
                    "[redacted]".into()
                } else {
                    sanitize_error(&path)
                }
            })
            .collect()
    }
}
pub fn folder_fingerprint(root: &Path) -> Result<Fingerprint> {
    let mut entries = BTreeMap::new();
    let files = if root.join(".git").try_exists()? {
        for (args, _) in GIT_STATE {
            entries.insert(git_state_key(args), sha256_hex(&output(root, args)?));
        }
        git_files(root)?
    } else {
        walk(root)?
    };
    let redactor = Redactor::inherited();
    for file in files {
        let digest = match existing(root, &file)? {
            None => "absent".into(),
            Some(m) => {
                let kind = if m.is_symlink() {
                    "link"
                } else if m.is_dir() {
                    "directory"
                } else {
                    "file"
                };
                let hash = if m.is_dir() {
                    String::new()
                } else {
                    sha256_hex(&contents(&root.join(&file), &m)?)
                };
                let modified = m
                    .modified()?
                    .duration_since(UNIX_EPOCH)
                    .map(|t| t.as_nanos() as i128)
                    .unwrap_or_else(|e| -(e.duration().as_nanos() as i128));
                format!("{kind} {} {modified} {hash}", mode(&m))
            }
        };
        // A fingerprint is persisted even for an untouched base file.
        // NUL cannot occur in a real path. Keep distinct private names
        // comparable without turning their display labels into file paths.
        let key = if redactor.sensitive_name(&file) {
            format!("\0{}", sha256_hex(file.as_bytes()))
        } else {
            file
        };
        entries.insert(key, digest);
    }
    Ok(Fingerprint {
        digest: sha256_hex(&serde_json::to_vec(&entries)?),
        entries,
    })
}

fn copy_tree(src: &Path, dest: &Path) -> Result<()> {
    fs::create_dir_all(dest.parent().context("Missing parent")?)?;
    let mut cp = Command::new("cp");
    #[cfg(target_os = "macos")]
    cp.arg("-cR");
    #[cfg(target_os = "linux")]
    cp.args(["--reflink=auto", "-R"]);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    cp.arg("-R");
    let status = cp
        .arg("-p")
        .arg(src)
        .arg(dest)
        .stderr(Stdio::null())
        .status()?;
    if !status.success() {
        super::trial_engine::remove_trial_tree(dest)?;
        ensure!(
            Command::new("cp")
                .arg("-R")
                .arg(src)
                .arg(dest)
                .stderr(Stdio::null())
                .status()?
                .success(),
            "Could not copy dependencies."
        );
    }
    Ok(())
}
#[cfg(test)]
fn duplicate(base: &Path, dest: &Path) -> Result<()> {
    ensure!(!dest.try_exists()?, "Trial directory already exists.");
    copy_tree(base, dest)
}

/// False when the object files alone are not the whole repository: some are
/// borrowed from another one, or were left on the server by a partial clone.
/// Also false when Git cannot tell.
fn owns_its_objects(root: &Path) -> bool {
    let Ok(alternates) = output(
        root,
        &["rev-parse", "--git-path", "objects/info/alternates"],
    ) else {
        return false;
    };
    let Ok(alternates) = std::str::from_utf8(&alternates) else {
        return false;
    };
    // Git names a partial clone with one of these keys, depending on its
    // version. It reports an error when neither is set.
    let partial = git(root)
        .args(["config", "--get-regexp"])
        .arg(r"^(remote\..*\.promisor|extensions\.partialclone)$")
        .output();
    partial.is_ok_and(|found| found.stdout.is_empty())
        && matches!(
            root.join(alternates.trim_end_matches('\n')).try_exists(),
            Ok(false)
        )
}
fn copy_index(root: &Path, dest: &Path) -> Result<()> {
    // Copying the object files takes the time of a file copy. A transport clone
    // packs the whole history again, which takes seconds on a large one. Either
    // way the copy has no linked worktree, hooks, alternates, or hard links.
    let clone = |transport: &[&str]| -> Result<bool> {
        Ok(git(root)
            .args(["clone", "--quiet", "--no-checkout", "--no-hardlinks"])
            .args(transport)
            .arg("--")
            .arg(root)
            .arg(dest)
            .stderr(Stdio::null())
            .status()?
            .success())
    };
    ensure!(
        (owns_its_objects(root) && clone(&[])?) || clone(&["--no-local"])?,
        "Could not make a private Git repository."
    );
    output(dest, &["remote", "remove", "origin"])?;
    if let Some(commit) = base_commit(root) {
        output(dest, &["update-ref", "HEAD", &commit])?;
        output(dest, &["read-tree", "HEAD"])?;
    }
    let staged = output(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--cached",
            "--binary",
            "--full-index",
            "--no-renames",
            "--",
        ],
    )?;
    if !staged.is_empty() {
        let mut child = git(dest)
            .args(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"])
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        child.stdin.take().unwrap().write_all(&staged)?;
        ensure!(
            child.wait()?.success(),
            "Could not reproduce staged changes."
        );
    }
    Ok(())
}
fn dependency(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | ".venv"
            | "venv"
            | "target"
            | ".next"
            | "dist"
            | "build"
            | "vendor"
            | ".gradle"
            | ".yarn"
            | ".pnpm-store"
            | ".tox"
            | ".mypy_cache"
            | "__pypackages__"
            | ".cargo"
    )
}
pub fn create_trial_copy(root: &Path, dest: &Path, include_ignored_deps: bool) -> Result<EnvMode> {
    let root = &root.canonicalize()?;
    ensure!(
        !dest.try_exists()?
            && !dest
                .parent()
                .context("Missing trial parent")?
                .canonicalize()?
                .starts_with(root),
        "Trial copies must be outside the folder."
    );
    private_dir(dest)?;
    let is_git = root.join(".git").try_exists()?;
    let files = if is_git {
        ensure!(
            !output(root, &["ls-files", "--stage", "-z"])?
                .split(|b| *b == 0)
                .any(|line| line.starts_with(b"160000 ")),
            "Submodules are not supported."
        );
        copy_index(root, dest)?;
        git_files(root)?
    } else {
        walk(root)?
    };
    for name in files {
        let Some(meta) = existing(root, &name)? else {
            continue;
        };
        if meta.is_dir() {
            ensure!(
                !root.join(&name).join(".git").exists(),
                "Nested repository."
            );
            continue;
        }
        let path = dest.join(&name);
        fs::create_dir_all(path.parent().unwrap())?;
        if meta.is_symlink() {
            let target = fs::read_link(root.join(&name))?;
            safe_link(root, &name, &target)?;
            link(&target, &path)?;
        } else {
            ensure!(meta.is_file(), "Unsupported special file.");
            fs::copy(root.join(name), path)?;
        }
    }
    if is_git && include_ignored_deps {
        let ignored = paths(&output(
            root,
            &["ls-files", "-oi", "--exclude-standard", "--directory", "-z"],
        )?)?;
        for item in ignored {
            let Some(dir) = item.strip_suffix('/') else {
                continue;
            };
            if dir.rsplit('/').next().is_some_and(dependency)
                && existing(root, dir)?.is_some_and(|m| m.is_dir())
                && !dest.join(dir).exists()
            {
                copy_tree(&root.join(dir), &dest.join(dir))?;
            }
        }
    }
    Ok(EnvMode::Copied)
}
#[cfg(unix)]
fn link(target: &Path, path: &Path) -> Result<()> {
    Ok(std::os::unix::fs::symlink(target, path)?)
}
#[cfg(not(unix))]
fn link(_target: &Path, _path: &Path) -> Result<()> {
    bail!("Symlinks require Unix.")
}

fn safe_link(root: &Path, name: &str, target: &Path) -> Result<()> {
    ensure!(
        target.is_relative(),
        "Absolute symlink at {}.",
        sanitize_error(name)
    );
    let mut rel = PathBuf::from(name);
    rel.pop();
    for piece in target.components() {
        match piece {
            Component::ParentDir if rel.pop() => (),
            Component::CurDir => (),
            Component::Normal(s) if s.to_str().is_some_and(valid_name) => {
                rel.push(s);
                if let Ok(meta) = root.join(&rel).symlink_metadata() {
                    ensure!(
                        !meta.is_symlink(),
                        "Symlink chain at {}.",
                        sanitize_error(name)
                    );
                }
            }
            _ => bail!("Symlink escapes the folder at {}.", sanitize_error(name)),
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileImage {
    pub bytes: Vec<u8>,
    pub mode: u32,
    pub symlink: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChangeOp {
    pub path: String,
    pub before: Option<FileImage>,
    pub after: Option<FileImage>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Operation {
    pub path: String,
    pub kind: String,
    pub before_sha256: Option<String>,
    pub after_sha256: Option<String>,
    pub mode_before: Option<u32>,
    pub mode_after: Option<u32>,
    pub symlink_before: bool,
    pub symlink_after: bool,
}
impl ChangeOp {
    pub fn operation(&self) -> Operation {
        let (a, b) = (self.before.as_ref(), self.after.as_ref());
        let kind = match (a, b) {
            (None, _) => "create",
            (_, None) => "delete",
            (Some(x), Some(y)) if x.bytes == y.bytes && x.symlink == y.symlink => "mode",
            _ => "modify",
        };
        Operation {
            path: self.path.clone(),
            kind: kind.into(),
            before_sha256: a.map(|f| sha256_hex(&f.bytes)),
            after_sha256: b.map(|f| sha256_hex(&f.bytes)),
            mode_before: a.map(|f| f.mode),
            mode_after: b.map(|f| f.mode),
            symlink_before: a.is_some_and(|f| f.symlink),
            symlink_after: b.is_some_and(|f| f.symlink),
        }
    }
}
pub fn diff_hash(ops: &[ChangeOp]) -> String {
    let mut operations: Vec<_> = ops.iter().map(ChangeOp::operation).collect();
    operations.sort_by(|a, b| a.path.cmp(&b.path));
    sha256_hex(&serde_json::to_vec(&operations).expect("operation serialization"))
}
#[derive(Debug, Default)]
pub struct CapturedChange {
    pub ops: Vec<ChangeOp>,
    pub diff_sha256: String,
    pub ignored_omitted_count: usize,
    pub refused_reason: Option<String>,
}
fn read_image(root: &Path, name: &str, cap: u64) -> Result<Option<FileImage>> {
    let Some(m) = existing(root, name)? else {
        return Ok(None);
    };
    if m.is_dir() {
        return Ok(None);
    }
    ensure!(
        m.len() <= cap,
        "{} exceeds the {} byte import limit.",
        sanitize_error(name),
        cap
    );
    Ok(Some(FileImage {
        bytes: contents(&root.join(name), &m)?,
        mode: mode(&m),
        symlink: m.is_symlink(),
    }))
}

fn ignored_changed(a: &Path, b: &Path) -> Result<bool> {
    let (left, right) = (a.symlink_metadata()?, b.symlink_metadata()?);
    if left.file_type() != right.file_type()
        || left.len() != right.len()
        || mode(&left) != mode(&right)
    {
        return Ok(true);
    }
    // Comparing metadata first avoids reading the entire dependency tree.
    if left.modified()? == right.modified()? {
        return Ok(false);
    }
    Ok(contents(a, &left)? != contents(b, &right)?)
}

/// Refuses a path that holds a private value. The reason names the variable.
fn importable(redactor: &Redactor, path: &str) -> Result<()> {
    match redactor.import_refusal(path) {
        Some(reason) => bail!(reason),
        None => Ok(()),
    }
}

pub(super) fn validate_import_paths(ops: &[ChangeOp]) -> Result<()> {
    let redactor = Redactor::inherited();
    ops.iter()
        .try_for_each(|op| importable(&redactor, &op.path))
}

fn capture(base: &Path, agent: &Path, cap: u64, redactor: &Redactor) -> Result<CapturedChange> {
    let old = walk(base)?;
    let new = walk(agent)?;
    let mut change = CapturedChange::default();
    let git_repo = base.join(".git").is_dir();
    let visible = if git_repo {
        git_files(base)?
    } else {
        old.clone()
    };
    // The agent may have committed its edits or changed its own Git config.
    // Use the pristine index and never run Git against its metadata.
    let additions = if git_repo {
        let index = agent.join(".git/index");
        if agent
            .join(".git")
            .symlink_metadata()
            .is_ok_and(|m| m.is_dir())
            && index.symlink_metadata().is_ok_and(|m| m.is_file())
        {
            let entries = git(base)
                .env("GIT_INDEX_FILE", &index)
                .args(["ls-files", "--stage", "-z"])
                .output()?;
            ensure!(
                entries.status.success()
                    && !entries
                        .stdout
                        .split(|b| *b == 0)
                        .any(|row| row.starts_with(b"160000 ")),
                "Submodules or unreadable indexes cannot be imported."
            );
        }
        let out = git(base)
            .arg("--git-dir")
            .arg(base.join(".git"))
            .arg("--work-tree")
            .arg(agent)
            .current_dir(agent)
            .args([
                "-c",
                "core.ignorecase=false",
                "ls-files",
                "-o",
                "--exclude-standard",
                "-z",
            ])
            .output()?;
        ensure!(out.status.success(), "Could not enumerate changes.");
        paths(&out.stdout)?
    } else {
        new.clone()
    };
    for path in old.union(&new) {
        if !visible.contains(path) && (!additions.contains(path) || old.contains(path)) {
            if !old.contains(path)
                || !new.contains(path)
                || ignored_changed(&base.join(path), &agent.join(path))?
            {
                change.ignored_omitted_count += 1;
            }
            continue;
        }
        if !old.contains(path) || !new.contains(path) {
            importable(redactor, path)?;
        }
        validate(path)?;
        let a = if old.contains(path) {
            read_image(base, path, u64::MAX)?
        } else {
            None
        };
        let mut b = if new.contains(path) {
            read_image(agent, path, if a.is_some() { u64::MAX } else { cap })?
        } else {
            None
        };
        if a == b {
            continue;
        }
        importable(redactor, path)?;
        if let Some(image) = &mut b {
            ensure!(
                image.bytes.len() as u64 <= cap,
                "{} exceeds the {} byte import limit.",
                sanitize_error(path),
                cap
            );
            if image.symlink {
                let target = Path::new(std::str::from_utf8(&image.bytes)?);
                if target.is_absolute() {
                    let agent = agent.canonicalize()?;
                    let inside = target
                        .strip_prefix(&agent)
                        .context("Symlink escapes the trial folder.")?;
                    let mut relative = PathBuf::new();
                    for _ in Path::new(path).components().skip(1) {
                        relative.push("..");
                    }
                    relative.push(inside);
                    image.bytes = relative.as_os_str().as_encoded_bytes().to_vec();
                }
                let target = Path::new(std::str::from_utf8(&image.bytes)?);
                safe_link(agent, path, target)?;
                safe_link(base, path, target)?;
            }
        }
        change.ops.push(ChangeOp {
            path: path.clone(),
            before: a,
            after: b,
        });
    }
    change.diff_sha256 = diff_hash(&change.ops);
    Ok(change)
}
pub fn capture_trial_diff(base: &Path, agent: &Path, max_file_bytes: u64) -> CapturedChange {
    captured(base, agent, max_file_bytes, &Redactor::inherited())
}
/// The change, or the reason it is refused, as one line that is safe to show.
fn captured(base: &Path, agent: &Path, cap: u64, redactor: &Redactor) -> CapturedChange {
    capture(base, agent, cap, redactor).unwrap_or_else(|err| CapturedChange {
        refused_reason: Some(redactor.error(&err.to_string())),
        diff_sha256: diff_hash(&[]),
        ..Default::default()
    })
}

pub(super) fn preflight(root: &Path, ops: &[ChangeOp], reverse: bool) -> Result<()> {
    let mut removed = BTreeSet::new();
    for op in ops {
        validate(&op.path)?;
        let (from, to) = op.images(reverse);
        let mut parent = Path::new(&op.path).parent().unwrap();
        let meta = loop {
            if parent.as_os_str().is_empty() {
                break root.symlink_metadata()?;
            }
            if let Some(m) = existing(root, parent.to_str().unwrap())? {
                if m.is_dir() {
                    break m;
                }
            }
            parent = parent.parent().context("Invalid file parent")?;
        };
        ensure!(
            mode(&meta) & 0o222 != 0,
            "Read-only parent for {}.",
            sanitize_error(&op.path)
        );
        if let Some(img) = to {
            if img.symlink {
                safe_link(root, &op.path, Path::new(std::str::from_utf8(&img.bytes)?))?;
            }
        }
        if let Some(img) = from {
            ensure!(
                read_image(root, &op.path, u64::MAX)?.as_ref() == Some(img),
                "Changed file {}.",
                sanitize_error(&op.path)
            );
            ensure!(
                reverse || img.symlink || img.mode & 0o222 != 0,
                "Read-only target {}.",
                sanitize_error(&op.path)
            );
            removed.insert(
                root.join(&op.path)
                    .canonicalize()
                    .unwrap_or_else(|_| root.join(&op.path)),
            );
        }
    }
    for op in ops {
        let (from, to) = op.images(reverse);
        if from.is_some() || to.is_none() {
            continue;
        }
        let path = root.join(&op.path);
        if let Some(meta) = existing(root, &op.path)? {
            if meta.is_dir() {
                ensure!(
                    ops.iter()
                        .any(|o| o.path.starts_with(&format!("{}/", op.path))
                            && o.images(reverse).0.is_some()),
                    "Directory already exists at {}.",
                    op.path
                );
                for file in walk(&path)? {
                    ensure!(
                        removed.contains(&path.join(file).canonicalize()?),
                        "Directory contains unrelated files."
                    );
                }
            } else {
                ensure!(
                    !meta.is_symlink() && removed.contains(&path.canonicalize()?),
                    "Target already exists at {}.",
                    sanitize_error(&op.path)
                );
            }
        }
        let mut parent = Path::new(&op.path).parent();
        while let Some(p) = parent.filter(|p| !p.as_os_str().is_empty()) {
            if existing(root, p.to_str().unwrap())?.is_some_and(|m| !m.is_dir()) {
                ensure!(
                    ops.iter()
                        .any(|o| Path::new(&o.path) == p && o.images(reverse).0.is_some()),
                    "Parent is not a directory."
                );
            }
            parent = p.parent();
        }
    }
    Ok(())
}
impl ChangeOp {
    fn images(&self, reverse: bool) -> (Option<&FileImage>, Option<&FileImage>) {
        if reverse {
            (self.after.as_ref(), self.before.as_ref())
        } else {
            (self.before.as_ref(), self.after.as_ref())
        }
    }
}
pub(super) fn missing_parents(root: &Path, ops: &[ChangeOp]) -> Result<Vec<String>> {
    let mut dirs = BTreeSet::new();
    for op in ops {
        for p in Path::new(&op.path)
            .ancestors()
            .skip(1)
            .filter(|p| !p.as_os_str().is_empty())
        {
            let name = p.to_str().unwrap();
            if existing(root, name)?.is_none_or(|m| !m.is_dir()) {
                dirs.insert(name.to_owned());
            }
        }
    }
    Ok(dirs.into_iter().rev().collect())
}

// An interrupted install can leave either image, or a gap between unlink and
// create. Preserve anything else before unlinking even the first target.
pub(super) fn backup_external_edits(
    root: &Path,
    ops: &[ChangeOp],
    folder: &Path,
    run: &str,
) -> Result<Option<PathBuf>> {
    let mut backup = None;
    let mut missing = Vec::new();
    for op in ops {
        let Some(meta) = existing(root, &op.path)?.filter(|m| !m.is_dir()) else {
            // A deletion and the gap in an interrupted replacement look alike.
            // Only record gaps alongside files we actually save.
            if op.before.is_some() && op.after.is_some() {
                missing.push(&op.path);
            }
            continue;
        };
        // Avoid reading a potentially large replacement into memory.
        if meta.is_symlink() || meta.len() <= MAX_IMPORT_FILE_BYTES {
            let current = read_image(root, &op.path, u64::MAX)?;
            if current == op.before || current == op.after {
                continue;
            }
        }
        if backup.is_none() {
            let base = private_dir(&folder.join("recovery-backups"))?;
            let dir = private_dir(&base.join(run))?;
            backup = Some(private_dir(&dir.join(uuid::Uuid::new_v4().to_string()))?);
        }
        let dir = backup.as_ref().unwrap();
        let target = dir.join(&op.path);
        let mut parent = dir.clone();
        for part in Path::new(&op.path).parent().unwrap().components() {
            parent = private_dir(&parent.join(part))?;
        }
        let source = root.join(&op.path);
        if meta.is_symlink() {
            link(&fs::read_link(source)?, &target)?;
        } else {
            ensure!(meta.is_file(), "Cannot back up a special file.");
            let mut file = fs::File::create_new(target)?;
            std::io::copy(&mut fs::File::open(source)?, &mut file)?;
            file.set_permissions(meta.permissions())?;
            file.sync_all()?;
        }
        #[cfg(unix)]
        fs::File::open(parent)?.sync_all()?;
    }
    if let Some(dir) = &backup {
        if !missing.is_empty() {
            let file =
                fs::File::create_new(dir.join(format!("missing-{}.json", uuid::Uuid::new_v4())))?;
            serde_json::to_writer(&file, &missing)?;
            file.sync_all()?;
        }
        #[cfg(unix)]
        fs::File::open(dir)?.sync_all()?;
    }
    Ok(backup)
}

#[cfg(test)]
thread_local! {
    pub(super) static INJECT_FAILURE:std::cell::Cell<bool>=const{std::cell::Cell::new(false)};
    pub(super) static PAUSE_AFTER_WRITE:std::cell::RefCell<Option<PathBuf>>=const{std::cell::RefCell::new(None)};
}

// Idempotent for replay from the write-ahead journal. Unlink leaves first so
// a path may switch type, or just spelling, without following a link.
pub(super) fn install(
    root: &Path,
    ops: &[ChangeOp],
    reverse: bool,
    created_dirs: &[String],
) -> Result<()> {
    ensure!(
        root.symlink_metadata()?.is_dir(),
        "Invalid destination folder."
    );
    for op in ops {
        if existing(root, &op.path)?.is_some_and(|m| !m.is_dir()) {
            fs::remove_file(root.join(&op.path))?;
        }
    }
    if reverse {
        for dir in created_dirs {
            if existing(root, dir)?.is_some_and(|m| m.is_dir()) {
                match fs::remove_dir(root.join(dir)) {
                    Ok(()) => (),
                    Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => (),
                    Err(e) => return Err(e.into()),
                }
            }
        }
    }
    for op in ops {
        let Some(img) = op.images(reverse).1 else {
            continue;
        };
        let path = root.join(&op.path);
        if existing(root, &op.path)?.is_some_and(|m| m.is_dir()) {
            let mut dirs = BTreeSet::new();
            for child in ops {
                for p in Path::new(&child.path)
                    .ancestors()
                    .skip(1)
                    .filter(|p| p.starts_with(&op.path))
                {
                    dirs.insert(p);
                }
            }
            for p in dirs.into_iter().rev() {
                if existing(root, p.to_str().unwrap())?.is_some_and(|m| m.is_dir()) {
                    fs::remove_dir(root.join(p))?;
                }
            }
        }
        let mut parent = root.to_owned();
        for part in Path::new(&op.path).parent().unwrap().components() {
            parent.push(part);
            match fs::create_dir(&parent) {
                Ok(()) => (),
                Err(e)
                    if e.kind() == ErrorKind::AlreadyExists
                        && parent.symlink_metadata()?.is_dir() => {}
                Err(e) => return Err(e.into()),
            }
        }
        if img.symlink {
            let target = Path::new(std::str::from_utf8(&img.bytes)?);
            safe_link(root, &op.path, target)?;
            link(target, &path)?;
        } else {
            let mut file = fs::File::create_new(path)?;
            file.write_all(&img.bytes)?;
            #[cfg(unix)]
            file.set_permissions(fs::Permissions::from_mode(img.mode))?;
            file.sync_all()?;
            #[cfg(test)]
            {
                if INJECT_FAILURE.with(|switch| switch.replace(false)) {
                    bail!("Injected write failure");
                }
                if let Some(marker) = PAUSE_AFTER_WRITE.with(|slot| slot.take()) {
                    fs::write(marker, "ready")?;
                    std::thread::sleep(std::time::Duration::from_secs(60));
                }
            }
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn write(root: &Path, name: &str, data: &[u8]) -> Result<()> {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, data)?;
        Ok(())
    }
    #[test]
    fn byte_for_byte_import_and_undo_across_file_types() -> Result<()> {
        let d = tempfile::tempdir()?;
        let base = d.path().join("base");
        for name in [
            "edit",
            "delete",
            "rename",
            "case",
            "script",
            "becomes-dir",
            "becomes-file/sub/file",
        ] {
            write(&base, name, b"old")?;
        }
        let agent = d.path().join("agent");
        duplicate(&base, &agent)?;
        for name in ["delete", "becomes-dir"] {
            fs::remove_file(agent.join(name))?;
        }
        fs::remove_dir_all(agent.join("becomes-file"))?;
        fs::rename(agent.join("rename"), agent.join("renamed"))?;
        fs::rename(agent.join("case"), agent.join("CASE"))?;
        fs::set_permissions(agent.join("script"), fs::Permissions::from_mode(0o755))?;
        for (name, data) in [
            ("edit", &b"new"[..]),
            ("created", b"text"),
            ("binary", b"\x00\x01"),
            ("empty", b""),
            ("crlf", b"a\r\nb\r\n"),
            ("no-final-newline", b"xyz"),
            ("nonutf8", b"\xff\xfe"),
            ("has spaces", b"s"),
            ("λ-土豆", b"u"),
            ("-leading", b"-"),
            ("becomes-dir/a", b"a"),
            ("becomes-file", b"file"),
        ] {
            write(&agent, name, data)?;
        }
        link(Path::new("edit"), &agent.join("link"))?;
        let captured = capture_trial_diff(&base, &agent, MAX_IMPORT_FILE_BYTES);
        assert_eq!(captured.refused_reason, None);
        let mut ops = captured.ops;
        assert_eq!(ops.len(), 21);
        ops.reverse();
        assert_eq!(captured.diff_sha256, diff_hash(&ops));
        let dest = d.path().join("dest");
        duplicate(&base, &dest)?;
        let dirs = missing_parents(&dest, &ops)?;
        for (reverse, expected) in [(false, &agent), (true, &base)] {
            preflight(&dest, &ops, reverse)?;
            install(&dest, &ops, reverse, &dirs)?;
            assert_eq!(walk(&dest)?, walk(expected)?);
            for name in walk(expected)? {
                assert_eq!(
                    read_image(&dest, &name, 1024)?,
                    read_image(expected, &name, 1024)?,
                    "{name}"
                );
            }
        }
        Ok(())
    }
    #[test]
    fn refuses_unsafe_links_nested_repositories_and_large_files() -> Result<()> {
        let d = tempfile::tempdir()?;
        let base = d.path().join("base");
        fs::create_dir(&base)?;
        let a = d.path().join("agent");
        fs::create_dir(&a)?;
        write(&a, ".git/hooks/pre-commit", b"never")?;
        let capture = || capture_trial_diff(&base, &a, 8);
        assert!(capture().ops.is_empty());
        for target in ["../outside", "/tmp", "foo/../../escape", ".git/config"] {
            link(Path::new(target), &a.join("link"))?;
            assert!(capture().refused_reason.is_some());
            fs::remove_file(a.join("link"))?;
        }
        write(&a, "nested/.git", b"gitdir")?;
        assert!(capture().refused_reason.is_some());
        fs::remove_dir_all(a.join("nested"))?;
        write(&a, "large", b"123456789")?;
        assert!(capture().refused_reason.unwrap().contains("8 byte"));
        Ok(())
    }
    #[test]
    fn a_path_holding_a_private_value_is_refused_by_variable_name() -> Result<()> {
        let d = tempfile::tempdir()?;
        let (base, agent) = (d.path().join("base"), d.path().join("agent"));
        write(&base, "kept", b"old")?;
        let env = |pairs: &[(&str, &str)]| {
            Redactor::new(
                pairs
                    .iter()
                    .map(|(name, value)| (name.into(), value.into())),
            )
        };
        let reason = |file: &str, pairs: &[(&str, &str)]| -> Result<Option<String>> {
            fs::remove_dir_all(&agent).ok();
            duplicate(&base, &agent)?;
            write(&agent, file, b"{}")?;
            let change = captured(&base, &agent, MAX_IMPORT_FILE_BYTES, &env(pairs));
            assert_eq!(change.ops.is_empty(), change.refused_reason.is_some());
            Ok(change.refused_reason)
        };
        // A short value must neither rewrite the sentence nor appear as the cause.
        assert_eq!(
            reason("config.json", &[("PGPASSWORD", "on")])?.as_deref(),
            Some("Cannot import a path that contains the value of the environment variable PGPASSWORD.")
        );
        let named = reason("config/development.rb", &[("RAILS_ENV", "development")])?.unwrap();
        assert_eq!(
            named,
            "Cannot import a path that contains the value of the environment variable RAILS_ENV."
        );
        assert!(!named.contains("development") && !named.contains("[redacted]"));
        // The sentence survives the passes a reason crosses on its way to a
        // receipt, an error and a terminal.
        let secrets = env(&[("PGPASSWORD", "on"), ("RAILS_ENV", "development")]);
        let sentence = format!("Cannot import this change. {named}");
        assert_eq!(secrets.error(&secrets.error(&sentence)), sentence);
        // The same files import once nothing private matches their names.
        assert_eq!(reason("config.json", &[("PGPASSWORD", "x")])?, None);
        assert_eq!(reason("config.json", &[])?, None);
        Ok(())
    }
    #[test]
    fn a_private_repository_keeps_its_history_without_the_original() -> Result<()> {
        use std::os::unix::fs::MetadataExt;
        let d = tempfile::tempdir()?;
        let run = |root: &Path, args: &[&str]| -> Result<()> {
            let done = git(root)
                .args(["-c", "user.name=Fixture", "-c", "user.email=f@example.org"])
                .args(["-c", "commit.gpgSign=false"])
                .args(args)
                .output()?;
            ensure!(done.status.success(), "git {args:?} failed");
            Ok(())
        };
        let source = d.path().join("source");
        write(&source, "a", b"first")?;
        run(&source, &["init", "-q"])?;
        run(&source, &["add", "."])?;
        run(&source, &["commit", "-qm", "first"])?;
        write(&source, "a", b"second")?;
        run(&source, &["commit", "-qam", "second"])?;
        write(&source, ".git/hooks/post-checkout", b"never")?;
        // One that borrows every object, and a linked worktree.
        run(d.path(), &["clone", "-q", "--shared", "source", "borrowed"])?;
        run(&source, &["worktree", "add", "-q", "../linked"])?;
        let roots = ["source", "borrowed", "linked"];
        for name in roots {
            let root = d.path().join(name);
            assert_eq!(owns_its_objects(&root), name != "borrowed", "{name}");
            create_trial_copy(&root, &d.path().join(format!("{name}-copy")), false)?;
        }
        for (key, value) in [
            ("remote.origin.promisor", "true"),
            ("extensions.partialClone", "origin"),
        ] {
            run(&source, &["config", key, value])?;
            assert!(!owns_its_objects(&source), "{key}");
            run(&source, &["config", "--unset", key])?;
        }
        assert!(!owns_its_objects(&d.path().join("missing")));
        for name in roots {
            fs::remove_dir_all(d.path().join(name))?;
        }
        for name in roots {
            let copy = d.path().join(format!("{name}-copy"));
            assert_eq!(output(&copy, &["log", "--format=%s"])?, b"second\nfirst\n");
            output(&copy, &["fsck", "--strict"])?;
            assert!(output(&copy, &["status", "--porcelain"])?.is_empty());
            assert!(output(&copy, &["remote"])?.is_empty());
            assert!(!copy.join(".git/hooks/post-checkout").exists());
            assert!(!copy.join(".git/objects/info/alternates").exists());
            let mut todo = vec![copy.join(".git/objects")];
            while let Some(dir) = todo.pop() {
                for entry in fs::read_dir(dir)? {
                    let entry = entry?;
                    if entry.file_type()?.is_dir() {
                        todo.push(entry.path());
                    } else {
                        assert_eq!(entry.metadata()?.nlink(), 1, "{:?}", entry.path());
                    }
                }
            }
        }
        Ok(())
    }
    #[test]
    fn git_state_changes_are_named_in_words_not_as_paths() -> Result<()> {
        let d = tempfile::tempdir()?;
        let root = d.path().join("repo");
        write(&root, "a", b"original")?;
        let run = |args: &[&str]| -> Result<()> {
            let done = git(&root)
                .args(["-c", "user.name=Fixture", "-c", "user.email=f@example.org"])
                .args(["-c", "commit.gpgSign=false"])
                .args(args)
                .output()?;
            ensure!(done.status.success(), "git {args:?} failed");
            Ok(())
        };
        run(&["init", "-q"])?;
        run(&["add", "."])?;
        run(&["commit", "-qm", "initial"])?;
        let base = folder_fingerprint(&root)?;
        run(&["branch", "feature"])?;
        let branched = folder_fingerprint(&root)?;
        assert_ne!(base, branched);
        assert_eq!(base.changed_paths(&branched), ["branches or tags"]);
        assert_eq!(
            super::super::trial_check::verdict_sentence(
                super::super::trial_check::VerdictId::Stale,
                super::super::trial_check::VerdictContext {
                    stale: &base.changed_paths(&branched),
                    ..Default::default()
                }
            ),
            "The folder changed. Review branches or tags and run again."
        );
        run(&["config", "--local", "fixture.flag", "1"])?;
        let side = d.path().join("side");
        run(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "side",
            &side.to_string_lossy(),
        ])?;
        write(&root, "a", b"edited")?;
        run(&["stash", "-q"])?;
        write(&root, "a", b"edited again")?;
        write(&root, "b", b"new")?;
        let names = base.changed_paths(&folder_fingerprint(&root)?);
        assert_eq!(
            names,
            [
                "Git settings",
                "branches or tags",
                "stashes",
                "worktrees",
                "a",
                "b"
            ]
        );
        // The keys stored with earlier results are unchanged.
        assert!(base.entries.contains_key(".git/for-each-ref"));
        Ok(())
    }
}
