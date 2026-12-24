use crate::types::{FileNode, IgnoreSettings};
use anyhow::{anyhow, Result};
use ignore::{DirEntry, WalkBuilder};
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::fs::{Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use tokio::fs;
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};
use uuid::Uuid;

fn normalize_path_str(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

pub async fn list_directory_recursive(
    root_path: &Path,
    settings: IgnoreSettings,
) -> Result<FileNode> {
    let root_path_owned = root_path.to_owned();
    let custom_ignore_patterns = settings.custom_ignore_patterns;
    let respect_gitignore = settings.respect_gitignore;

    tokio::task::spawn_blocking(move || {
        let root_path = &root_path_owned;

        // The walker skips what it cannot read, so a folder that is gone
        // would come back as an empty tree. It is an error instead.
        if !std::fs::metadata(root_path)?.is_dir() {
            return Err(anyhow!("{} is not a folder", root_path.display()));
        }

        let mut builder = WalkBuilder::new(root_path);
        builder.hidden(false).git_ignore(respect_gitignore);

        if !custom_ignore_patterns.is_empty() {
            builder.add_custom_ignore_patterns(&custom_ignore_patterns)?;
        }

        let walker = builder.build_parallel();

        let (tx, rx) = mpsc::channel::<DirEntry>();
        walker.run(|| {
            let tx = tx.clone();
            Box::new(move |result| {
                if let Ok(entry) = result {
                    if tx.send(entry).is_err() {
                        return ignore::WalkState::Quit;
                    }
                }
                ignore::WalkState::Continue
            })
        });
        drop(tx);
        let all_paths: Vec<DirEntry> = rx.iter().collect();

        let mut parent_map: HashMap<PathBuf, Vec<PathBuf>> = HashMap::new();
        let mut is_dir_map: HashMap<PathBuf, bool> = HashMap::new();
        is_dir_map.insert(root_path.to_path_buf(), true);

        for pm in all_paths {
            let is_dir = pm.file_type().is_some_and(|ft| ft.is_dir());
            let path = pm.into_path();
            is_dir_map.insert(path.clone(), is_dir);

            if let Some(parent) = path.parent() {
                parent_map
                    .entry(parent.to_path_buf())
                    .or_default()
                    .push(path);
            }
        }

        fn build_tree_from_map(
            path: &Path,
            parent_map: &HashMap<PathBuf, Vec<PathBuf>>,
            is_dir_map: &HashMap<PathBuf, bool>,
        ) -> FileNode {
            let is_directory = is_dir_map.get(path).cloned().unwrap_or(false);

            let children = if is_directory {
                parent_map.get(path).map(|child_paths| {
                    let mut children_nodes: Vec<FileNode> = child_paths
                        .iter()
                        .map(|child_path| build_tree_from_map(child_path, parent_map, is_dir_map))
                        .collect();

                    children_nodes.sort_by(|a, b| {
                        if a.is_directory != b.is_directory {
                            b.is_directory.cmp(&a.is_directory)
                        } else {
                            a.name.to_lowercase().cmp(&b.name.to_lowercase())
                        }
                    });

                    children_nodes
                })
            } else {
                None
            };

            FileNode {
                path: normalize_path_str(path),
                name: path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_string(),
                children,
                is_directory,
            }
        }

        let mut root_node = build_tree_from_map(root_path, &parent_map, &is_dir_map);

        root_node.name = root_path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| root_path.to_string_lossy().to_string());

        Ok(root_node)
    })
    .await?
}

pub async fn read_file_content(path: &PathBuf) -> Result<String> {
    let bytes = fs::read(path).await?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

pub async fn read_file_bytes(path: &PathBuf) -> Result<Vec<u8>> {
    fs::read(path).await.map_err(anyhow::Error::from)
}

type PathLocks = Mutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>;
static PATH_LOCKS: Lazy<PathLocks> = Lazy::new(Default::default);

async fn lock_path(path: &Path) -> Result<OwnedMutexGuard<()>> {
    // Resolve existing directories, keeping the same key before and after creation.
    let absolute = std::path::absolute(path)?;
    let mut key = absolute.clone();
    for parent in absolute.ancestors().skip(1) {
        match fs::canonicalize(parent).await {
            Ok(resolved) => {
                key = resolved;
                for component in absolute.strip_prefix(parent)?.components() {
                    if component == std::path::Component::ParentDir {
                        key.pop();
                    } else {
                        key.push(component);
                    }
                }
                break;
            }
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        }
    }

    let lock = {
        let mut locks = PATH_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        // Both waiters and active guards own a reference outside the map.
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        Arc::clone(locks.entry(key).or_default())
    };
    Ok(lock.lock_owned().await)
}

async fn mutate_file(
    path: impl Into<PathBuf>,
    operation: impl FnOnce(&Path) -> Result<()> + Send + 'static,
) -> Result<()> {
    let path = path.into();
    let guard = lock_path(&path).await?;
    tokio::task::spawn_blocking(move || {
        // Cancellation of the async caller must not unlock an in-flight write.
        let _guard = guard;
        operation(&path)
    })
    .await?
}

fn ensure_parent(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    Ok(())
}

pub async fn write_file_content(path: &PathBuf, content: &str) -> Result<()> {
    let content = content.to_owned();
    mutate_file(path, move |path| {
        ensure_parent(path)?;
        std::fs::write(path, content)?;
        Ok(())
    })
    .await
}

/// Create a new file without overwriting any existing directory entry.
pub async fn create_file_exclusive(path: &Path, content: &str) -> Result<()> {
    let content = content.to_owned();
    mutate_file(path, move |path| {
        ensure_parent(path)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|error| match error.kind() {
                ErrorKind::AlreadyExists => anyhow::Error::new(error).context(format!(
                    "Cannot create '{}': target file already exists",
                    path.display()
                )),
                _ => error.into(),
            })?;
        if let Err(error) = file
            .write_all(content.as_bytes())
            .and_then(|()| file.sync_data())
        {
            // A different file may have been renamed over the partial write.
            if let Ok(metadata) = file.metadata() {
                let _ = remove_if_unchanged(path, &metadata);
            }
            return Err(error.into());
        }
        Ok(())
    })
    .await
}

fn changed_file(path: &Path) -> anyhow::Error {
    anyhow!(
        "Cannot delete '{}': file changed since patch analysis",
        path.display()
    )
}

fn remove_if_unchanged(path: &Path, opened: &Metadata) -> Result<()> {
    let current = std::fs::symlink_metadata(path)?;
    if !current.is_file()
        || current.len() != opened.len()
        || current.modified()? != opened.modified()?
    {
        return Err(changed_file(path));
    }
    #[cfg(unix)]
    if current.dev() != opened.dev() || current.ino() != opened.ino() {
        return Err(changed_file(path));
    }
    std::fs::remove_file(path)?;
    Ok(())
}

/// Compare against the open file and recheck its directory entry just before unlinking.
pub async fn delete_file_if_matches(path: &Path, expected_content: Option<&str>) -> Result<()> {
    let expected_content = expected_content.map(str::to_owned);
    mutate_file(path, move |path| {
        let open_error = |error: std::io::Error| match error.kind() {
            ErrorKind::NotFound => anyhow::Error::new(error).context(format!(
                "Cannot delete '{}': target file does not exist",
                path.display()
            )),
            _ => error.into(),
        };
        let not_regular = || anyhow!("Cannot delete '{}': not a regular file", path.display());
        // Opening a named pipe for reading can block indefinitely.
        #[cfg(unix)]
        if !std::fs::symlink_metadata(path)
            .map_err(open_error)?
            .is_file()
        {
            return Err(not_regular());
        }
        let mut file = OpenOptions::new()
            .read(true)
            .open(path)
            .map_err(open_error)?;
        let opened = file.metadata()?;
        if !opened.is_file() {
            return Err(not_regular());
        }
        #[cfg(unix)]
        file.try_lock()?;

        if let Some(expected) = expected_content {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            let matches = std::str::from_utf8(&bytes).is_ok_and(|actual| {
                actual == expected || actual.replace("\r\n", "\n") == expected.replace("\r\n", "\n")
            });
            if !matches {
                return Err(changed_file(path));
            }
        } else {
            std::io::copy(&mut file, &mut std::io::sink())?;
        }
        remove_if_unchanged(path, &opened)
    })
    .await
}

pub async fn delete_file(path: &PathBuf) -> Result<()> {
    mutate_file(path, |path| Ok(std::fs::remove_file(path)?)).await
}

pub async fn move_file(from: &PathBuf, to: &PathBuf) -> Result<()> {
    if let Some(parent) = to.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).await?;
        }
    }
    fs::rename(from, to).await.map_err(anyhow::Error::from)
}

pub async fn is_binary(path: &Path) -> Result<bool> {
    let mut file = match fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return Ok(true),
    };
    let mut buffer = [0; 8000];
    let n = file.read(&mut buffer).await?;

    Ok(buffer[..n].contains(&0))
}

fn get_backup_root_dir() -> PathBuf {
    std::env::temp_dir().join("repo-wizard-backups")
}

fn get_backup_dir(backup_id: &str) -> PathBuf {
    get_backup_root_dir().join(backup_id)
}

pub async fn backup_files(root_path: &Path, paths: Vec<PathBuf>) -> Result<String> {
    backup_files_in(&get_backup_root_dir(), root_path, paths).await
}

async fn backup_files_in(
    backup_root: &Path,
    root_path: &Path,
    paths: Vec<PathBuf>,
) -> Result<String> {
    let backup_id = Uuid::new_v4().to_string();
    let backup_dir = backup_root.join(&backup_id);
    fs::create_dir_all(backup_root).await?;
    // Only roll back a directory created by this call.
    fs::create_dir(&backup_dir).await?;
    if let Err(err) = copy_backup_files(root_path, paths, &backup_dir).await {
        let _ = fs::remove_dir_all(&backup_dir).await;
        return Err(err);
    }
    Ok(backup_id)
}

async fn copy_backup_files(root_path: &Path, paths: Vec<PathBuf>, backup_dir: &Path) -> Result<()> {
    for path in paths {
        let full_path = root_path.join(&path);
        match fs::metadata(&full_path).await {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => {
                return Err(anyhow!(
                    "Cannot back up '{}': not a regular file",
                    full_path.display()
                ))
            }
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        }

        let backup_path = backup_dir.join(&path);
        if let Some(parent) = backup_path.parent() {
            fs::create_dir_all(parent).await?;
        }
        let content = fs::read(&full_path).await?;
        fs::write(&backup_path, &content).await?;
    }
    Ok(())
}

pub async fn revert_file_from_backup(
    root_path: &Path,
    backup_id: &str,
    relative_path: &Path,
) -> Result<()> {
    let backup_file_path = get_backup_dir(backup_id).join(relative_path);
    if !backup_file_path.exists() {
        return Err(anyhow!(
            "Backup for file {} not found in backup {}",
            relative_path.display(),
            backup_id
        ));
    }

    let dest_path = root_path.join(relative_path);
    if let Some(parent) = dest_path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).await?;
        }
    }
    fs::copy(&backup_file_path, &dest_path).await?;
    Ok(())
}

pub async fn read_file_from_backup(backup_id: &str, relative_path: &Path) -> Result<String> {
    let backup_file_path = get_backup_dir(backup_id).join(relative_path);
    fs::read_to_string(&backup_file_path)
        .await
        .map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                let message = format!(
                    "File {} not found in backup {}: {error}",
                    relative_path.display(),
                    backup_id
                );
                anyhow::Error::new(error).context(message)
            } else {
                error.into()
            }
        })
}

pub async fn delete_backup(backup_id: &str) -> Result<()> {
    let backup_root = get_backup_dir(backup_id);
    if backup_root.exists() {
        fs::remove_dir_all(backup_root).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    fn io_kind(error: &anyhow::Error) -> ErrorKind {
        error.downcast_ref::<std::io::Error>().unwrap().kind()
    }

    fn list_all() -> IgnoreSettings {
        IgnoreSettings {
            respect_gitignore: false,
            custom_ignore_patterns: String::new(),
        }
    }

    #[tokio::test]
    async fn listing_names_folders_first_and_reports_a_missing_root() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("checkout");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();

        let tree = list_directory_recursive(&root, list_all()).await.unwrap();
        assert!(tree.is_directory);
        assert_eq!(tree.name, "checkout");
        let names: Vec<_> = tree
            .children
            .unwrap()
            .into_iter()
            .map(|node| (node.name, node.is_directory))
            .collect();
        assert_eq!(
            names,
            [("src".to_owned(), true), ("a.txt".to_owned(), false)]
        );

        // An empty folder is a tree with nothing in it, not an error.
        let empty = dir.path().join("empty");
        fs::create_dir(&empty).unwrap();
        let tree = list_directory_recursive(&empty, list_all()).await.unwrap();
        assert!(tree.is_directory && tree.children.is_none());

        // A removed folder must not pass for an empty one.
        fs::remove_dir_all(&root).unwrap();
        let gone = list_directory_recursive(&root, list_all())
            .await
            .unwrap_err();
        assert_eq!(io_kind(&gone), ErrorKind::NotFound);
        // The UI recognises the system's own sentence, so nothing wraps it.
        let system = gone.downcast_ref::<std::io::Error>().unwrap();
        assert_eq!(gone.to_string(), system.to_string());

        let file = dir.path().join("file");
        fs::write(&file, "text").unwrap();
        let error = list_directory_recursive(&file, list_all())
            .await
            .unwrap_err();
        assert!(error.to_string().ends_with("is not a folder"));
    }

    #[tokio::test]
    async fn exclusive_create_makes_parents_and_preserves_existing_content() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("nested/new.txt");
        create_file_exclusive(&path, "first\r\n").await.unwrap();
        let error = create_file_exclusive(&path, "second").await.unwrap_err();
        assert_eq!(io_kind(&error), ErrorKind::AlreadyExists);
        assert_eq!(
            error.to_string(),
            format!(
                "Cannot create '{}': target file already exists",
                path.display()
            )
        );
        assert_eq!(fs::read(&path).unwrap(), b"first\r\n");
    }

    #[tokio::test]
    async fn concurrent_creators_have_exactly_one_winner() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("race.txt");
        let start = Arc::new(tokio::sync::Barrier::new(8));
        let mut tasks = Vec::new();
        for i in 0..8 {
            let path = path.clone();
            let start = Arc::clone(&start);
            tasks.push(tokio::spawn(async move {
                let content = format!("writer {i}");
                start.wait().await;
                let result = create_file_exclusive(&path, &content).await;
                (content, result)
            }));
        }
        let mut winners = Vec::new();
        for task in tasks {
            match task.await.unwrap() {
                (content, Ok(())) => winners.push(content),
                (_, Err(error)) => assert_eq!(io_kind(&error), ErrorKind::AlreadyExists),
            }
        }
        assert_eq!(winners, [fs::read_to_string(&path).unwrap()]);
    }

    #[tokio::test]
    async fn exclusive_create_rejects_a_non_directory_parent() {
        let dir = tempdir().unwrap();
        let parent = dir.path().join("file");
        fs::write(&parent, "keep").unwrap();
        let error = create_file_exclusive(&parent.join("child"), "new")
            .await
            .unwrap_err();
        assert_ne!(io_kind(&error), ErrorKind::NotFound);
        assert!(!error.to_string().contains("target file already exists"));
        assert_eq!(fs::read_to_string(&parent).unwrap(), "keep");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exclusive_create_propagates_parent_permission_errors() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("new.txt");
        let permissions = fs::metadata(dir.path()).unwrap().permissions();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        // Privileged test processes may bypass Unix permission bits.
        let can_write = File::create(dir.path().join("probe")).is_ok();
        let result = create_file_exclusive(&path, "new").await;
        fs::set_permissions(dir.path(), permissions).unwrap();
        if !can_write {
            assert_eq!(io_kind(&result.unwrap_err()), ErrorKind::PermissionDenied);
            assert!(!path.exists());
        }
    }

    #[tokio::test]
    async fn ordinary_writes_wait_for_the_same_normalized_path() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("target");
        fs::create_dir(dir.path().join("subdir")).unwrap();
        let alias = dir.path().join("subdir/../target");
        let guard = lock_path(&path).await.unwrap();
        let mut write = std::pin::pin!(write_file_content(&alias, "after"));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), &mut write)
                .await
                .is_err()
        );
        assert!(!path.exists());
        drop(guard);
        write.await.unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "after");
    }

    #[tokio::test]
    async fn delete_accepts_matching_content_and_normalizes_both_line_endings() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("target");
        for (actual, expected) in [("", ""), ("a\r\nb\n", "a\nb\r\n"), ("exact", "exact")] {
            fs::write(&path, actual).unwrap();
            delete_file_if_matches(&path, Some(expected)).await.unwrap();
            assert!(!path.exists());
        }
        fs::write(&path, [0xff]).unwrap();
        delete_file_if_matches(&path, None).await.unwrap();
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn delete_distinguishes_missing_files_from_other_failures() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("missing/target");
        let error = delete_file_if_matches(&path, Some("")).await.unwrap_err();
        assert_eq!(io_kind(&error), ErrorKind::NotFound);
        assert_eq!(
            error.to_string(),
            format!(
                "Cannot delete '{}': target file does not exist",
                path.display()
            )
        );
        let error = delete_file_if_matches(dir.path(), None).await.unwrap_err();
        assert!(!error.to_string().contains("does not exist"));
        assert!(dir.path().is_dir());
    }

    #[tokio::test]
    async fn delete_rejects_edits_and_lossy_utf8_matches() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("target");
        for (actual, expected) in [
            (b"edited".as_slice(), "before"),
            (b"line\n", "line"),
            (b"line\r", "line\n"),
            (b"\xff", "\u{fffd}"),
        ] {
            fs::write(&path, actual).unwrap();
            let error = delete_file_if_matches(&path, Some(expected))
                .await
                .unwrap_err();
            assert_eq!(
                error.to_string(),
                format!(
                    "Cannot delete '{}': file changed since patch analysis",
                    path.display()
                )
            );
            assert_eq!(fs::read(&path).unwrap(), actual);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_preserves_unreadable_files() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("unreadable");
        fs::write(&path, "keep").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        if File::open(&path).is_ok() {
            return; // Privileged process.
        }
        let error = delete_file_if_matches(&path, None).await.unwrap_err();
        assert_eq!(io_kind(&error), ErrorKind::PermissionDenied);
        assert!(path.is_file());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_rejects_symlinks_and_locked_files() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("file");
        let link = dir.path().join("link");
        fs::write(&path, "keep").unwrap();
        std::os::unix::fs::symlink(&path, &link).unwrap();
        delete_file_if_matches(&link, Some("keep"))
            .await
            .unwrap_err();
        assert!(link.is_symlink());
        let held = File::open(&path).unwrap();
        held.try_lock().unwrap();
        delete_file_if_matches(&path, Some("keep"))
            .await
            .unwrap_err();
        assert_eq!(fs::read_to_string(&path).unwrap(), "keep");
    }

    #[cfg(unix)]
    #[test]
    fn final_identity_check_rejects_a_replacement_with_same_size_and_time() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("target");
        fs::write(&path, "old").unwrap();
        let file = File::open(&path).unwrap();
        let opened = file.metadata().unwrap();
        let replacement = dir.path().join("replacement");
        fs::write(&replacement, "new").unwrap();
        File::open(&replacement)
            .unwrap()
            .set_modified(opened.modified().unwrap())
            .unwrap();
        fs::rename(&replacement, &path).unwrap();
        remove_if_unchanged(&path, &opened).unwrap_err();
        assert_eq!(fs::read_to_string(path).unwrap(), "new");
    }

    #[test]
    fn final_identity_check_rejects_in_place_edits_after_open() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("target");
        fs::write(&path, "old").unwrap();
        let file = File::open(&path).unwrap();
        let opened = file.metadata().unwrap();
        fs::write(&path, "new").unwrap();
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH)
            .unwrap();
        remove_if_unchanged(&path, &opened).unwrap_err();
        assert_eq!(fs::read_to_string(path).unwrap(), "new");
    }

    #[tokio::test]
    async fn failed_backup_removes_partial_copies_and_preserves_prior_backups() {
        let root = tempdir().unwrap();
        let backups = tempdir().unwrap();
        fs::write(root.path().join("first"), "original").unwrap();
        fs::create_dir(root.path().join("directory")).unwrap();
        let id = backup_files_in(backups.path(), root.path(), vec!["first".into()])
            .await
            .unwrap();

        let result = backup_files_in(
            backups.path(),
            root.path(),
            vec!["first".into(), "directory".into()],
        )
        .await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("not a regular file"));
        assert_eq!(fs::read_dir(backups.path()).unwrap().count(), 1);
        assert_eq!(
            fs::read(backups.path().join(id).join("first")).unwrap(),
            b"original"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unreadable_second_file_leaves_no_partial_backup() {
        let root = tempdir().unwrap();
        let backups = tempdir().unwrap();
        let second = root.path().join("second");
        fs::write(root.path().join("first"), "original").unwrap();
        fs::write(&second, "unreadable").unwrap();
        let permissions = fs::metadata(&second).unwrap().permissions();
        fs::set_permissions(&second, fs::Permissions::from_mode(0o000)).unwrap();
        if File::open(&second).is_ok() {
            fs::set_permissions(&second, permissions).unwrap();
            return; // Privileged processes can bypass Unix permission bits.
        }
        let result = backup_files_in(
            backups.path(),
            root.path(),
            vec!["first".into(), "second".into()],
        )
        .await;
        fs::set_permissions(&second, permissions).unwrap();
        assert_eq!(io_kind(&result.unwrap_err()), ErrorKind::PermissionDenied);
        assert_eq!(fs::read_dir(backups.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn backup_reads_preserve_missing_and_invalid_data_errors() {
        let dir = tempdir().unwrap();
        let invalid = Path::new("invalid");
        fs::write(dir.path().join(invalid), [0xff]).unwrap();
        let id = backup_files(dir.path(), vec![invalid.to_owned()])
            .await
            .unwrap();
        let missing = read_file_from_backup(&id, Path::new("missing"))
            .await
            .unwrap_err();
        let unreadable = read_file_from_backup(&id, invalid).await.unwrap_err();
        delete_backup(&id).await.unwrap();
        assert_eq!(io_kind(&missing), ErrorKind::NotFound);
        assert!(missing.to_string().contains("not found in backup"));
        assert_eq!(io_kind(&unreadable), ErrorKind::InvalidData);
        assert!(!unreadable.to_string().contains("not found in backup"));
    }
}
