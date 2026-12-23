//! Folder ownership is tied to an open descriptor. Never unlink lock files.
use super::harness_service::sha256_hex;
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(super) fn key(root: &Path) -> String {
    sha256_hex(root.as_os_str().as_encoded_bytes())
}

#[cfg(unix)]
fn uid() -> u32 {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: geteuid has no preconditions.
    unsafe { geteuid() }
}

pub(super) fn private_dir(dir: &Path) -> Result<PathBuf> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    if let Err(e) = builder.create(dir) {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(e.into());
        }
    }
    let meta = dir.symlink_metadata()?;
    ensure!(meta.is_dir(), "State directory must not be a symlink");
    #[cfg(unix)]
    ensure!(
        meta.uid() == uid() && meta.mode() & 0o7777 == 0o700,
        "Expected private directory owned by this user (0700): {}",
        dir.display()
    );
    Ok(dir.canonicalize()?)
}

pub(super) fn private_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        let no_follow = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos" | "ios" | "freebsd" | "openbsd" | "netbsd" | "dragonfly", _) => 0x100,
            ("linux" | "android", "arm" | "aarch64" | "powerpc" | "powerpc64" | "m68k") => 0x8000,
            ("linux" | "android" | "solaris" | "illumos", _) => 0x20000,
            _ => anyhow::bail!("Cannot safely open lock files on this system."),
        };
        options.mode(0o600).custom_flags(no_follow);
    }
    let f = options.create(true).read(true).write(true).open(path)?;
    let meta = f.metadata()?;
    ensure!(meta.is_file(), "Invalid lock file");
    #[cfg(unix)]
    ensure!(
        meta.uid() == uid() && meta.mode() & 0o7777 == 0o600 && meta.nlink() == 1,
        "Unsafe lock file"
    );
    Ok(f)
}

#[derive(Serialize, Deserialize)]
struct Holder {
    pid: u32,
    surface: String,
    started_at: u64,
}
pub use TrialLock as FolderLock;

#[derive(Debug)]
pub struct TrialLock {
    file: File,
    pub(super) root: PathBuf,
    pub(super) temporary_state: Option<tempfile::TempDir>,
}

impl TrialLock {
    pub fn acquire(root: &Path, surface: &str) -> Result<Self> {
        let root = root.canonicalize()?;
        ensure!(root.is_dir(), "Expected a folder");
        Self::acquire_resolved(root, surface)
    }

    /// Lock saved task state even after the checkout has been removed.
    pub fn acquire_saved(root: &Path, surface: &str) -> Result<Option<Self>> {
        if let Ok(path) = root.canonicalize() {
            if path.is_dir() {
                return Self::acquire_resolved(path, surface).map(Some);
            }
        }
        ensure!(
            root.is_absolute() && !root.components().any(|c| c == Component::ParentDir),
            "Invalid saved folder path."
        );
        // Resolve aliases such as /tmp on macOS before hashing the missing path.
        let mut ancestor = root;
        let mut tail = Vec::new();
        while !ancestor.try_exists()? || !ancestor.is_dir() {
            tail.push(ancestor.file_name().context("Invalid saved folder path.")?);
            ancestor = ancestor.parent().context("Invalid saved folder path.")?;
        }
        let mut resolved = ancestor.canonicalize()?;
        resolved.extend(tail.into_iter().rev());
        let state = super::trial_engine::state_location()?.join(key(&resolved));
        if !state.try_exists()? {
            return Ok(None);
        }
        Self::acquire_resolved(resolved, surface).map(Some)
    }

    fn acquire_resolved(root: PathBuf, surface: &str) -> Result<Self> {
        #[cfg(unix)]
        let dir = PathBuf::from(format!("/tmp/repo-wizard-locks-{}", uid()));
        #[cfg(not(unix))]
        let dir = std::env::temp_dir().join("repo-wizard-locks");
        ensure!(
            !dir.canonicalize()
                .unwrap_or_else(|_| dir.clone())
                .starts_with(&root),
            "Lock directory inside workspace"
        );
        let path = private_dir(&dir)?.join(key(&root));
        let mut file = private_file(&path)?;
        match file.try_lock() {
            Ok(()) => (),
            Err(fs::TryLockError::WouldBlock) => {
                let mut buf = String::new();
                file.take(2048).read_to_string(&mut buf)?;
                let holder: Holder = serde_json::from_str(&buf)
                    .context("Another Repo Wizard session is starting in this folder.")?;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    format!(
                        "Another Repo Wizard session ({}, pid {}) is running in this folder.",
                        holder.surface, holder.pid
                    ),
                )
                .into());
            }
            Err(fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        let bytes = serde_json::to_vec(&Holder {
            pid: std::process::id(),
            surface: surface.into(),
            started_at: now(),
        })?;
        file.write_all(&bytes)?;
        file.set_len(bytes.len() as u64)?;
        Ok(Self {
            file,
            root,
            temporary_state: None,
        })
    }
}

impl Drop for TrialLock {
    fn drop(&mut self) {
        // A concurrent fork may still hold a duplicate until exec.
        let _ = self.file.unlock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cross_surface_contention_names_owner() -> Result<()> {
        let d = tempfile::tempdir()?;
        let lock = TrialLock::acquire(d.path(), "Desktop")?;
        for name in ["rw run", "rw tui"] {
            let err = TrialLock::acquire(&d.path().join("."), name).unwrap_err();
            assert!(err
                .to_string()
                .contains(&format!("Desktop, pid {}", std::process::id())));
        }
        drop(lock);
        TrialLock::acquire(d.path(), "rw run")?;
        Ok(())
    }
}
