use crate::types::IgnoreSettings;
use anyhow::Result;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
#[cfg(target_os = "linux")]
use notify_debouncer_full::FileIdMap;
#[cfg(not(target_os = "linux"))]
use notify_debouncer_full::NoCache;
use notify_debouncer_full::{
    new_debouncer_opt,
    notify::{Config, RecommendedWatcher, RecursiveMode},
    DebounceEventResult,
};

use once_cell::sync::Lazy;
use std::{
    collections::HashMap,
    ffi::OsStr,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::Emitter;

type WatcherType = Box<dyn std::any::Any + Send + Sync>;

/// Payload of `file-change-event`. The paths are relative to the watched
/// folder and use `/`, so the app can tell its own writes from other edits.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileChange {
    root_path: String,
    paths: Vec<String>,
}

struct ActiveWatcher {
    respect_gitignore: bool,
    custom_ignore_patterns: String,
    _debouncer: WatcherType,
}

#[derive(Default)]
struct WatcherRegistry {
    next_gen: u64,
    active: HashMap<String, ActiveWatcher>,
    pending: HashMap<String, u64>,
}

static WATCHERS: Lazy<Mutex<WatcherRegistry>> = Lazy::new(Default::default);

/// The ignore files read for one batch of changes, `None` where there is none.
/// A batch must not outlive this: the files can change between two batches.
type IgnoreFiles = HashMap<PathBuf, Option<Gitignore>>;

struct WatchFilter {
    root_path: PathBuf,
    canonical_root: PathBuf,
    respect_gitignore: bool,
    custom_ignore: Option<Gitignore>,
}

impl WatchFilter {
    fn new(root_path: &Path, settings: &IgnoreSettings) -> Self {
        let canonical_root =
            std::fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());

        let custom_ignore = if settings.custom_ignore_patterns.trim().is_empty() {
            None
        } else {
            let mut builder = GitignoreBuilder::new(&canonical_root);
            for line in settings.custom_ignore_patterns.lines() {
                if let Err(err) = builder.add_line(None, line) {
                    log::error!("Failed to apply custom ignore pattern {:?}: {}", line, err);
                }
            }
            match builder.build() {
                Ok(gi) => Some(gi),
                Err(err) => {
                    log::error!("Failed to build custom ignore matcher: {}", err);
                    None
                }
            }
        };

        Self {
            root_path: root_path.to_path_buf(),
            canonical_root,
            respect_gitignore: settings.respect_gitignore,
            custom_ignore,
        }
    }

    fn relative_to_root(&self, path: &Path) -> Option<PathBuf> {
        if let Ok(rel) = path.strip_prefix(&self.canonical_root) {
            return Some(rel.to_path_buf());
        }
        if let Ok(rel) = path.strip_prefix(&self.root_path) {
            return Some(rel.to_path_buf());
        }
        if let Ok(canon) = std::fs::canonicalize(path) {
            if let Ok(rel) = canon.strip_prefix(&self.canonical_root) {
                return Some(rel.to_path_buf());
            }
        }
        None
    }

    /// The rules of an ignore file, relative to `base`.
    fn read_ignore_file(base: &Path, file: &Path) -> Option<Gitignore> {
        if !file.is_file() {
            return None;
        }
        let mut builder = GitignoreBuilder::new(base);
        if let Some(err) = builder.add(file) {
            log::warn!("Partial error reading {:?}: {}", file, err);
        }
        builder.build().ok()
    }

    fn is_ignored_by_gitignore_chain(
        &self,
        normalized_path: &Path,
        is_dir: bool,
        files: &mut IgnoreFiles,
    ) -> bool {
        let mut cursor = normalized_path.parent();
        while let Some(dir) = cursor {
            let gi_file = dir.join(".gitignore");
            let rules = files
                .entry(gi_file)
                .or_insert_with_key(|file| Self::read_ignore_file(dir, file));
            if let Some(gi) = rules {
                match gi.matched_path_or_any_parents(normalized_path, is_dir) {
                    ignore::Match::Ignore(_) => return true,
                    ignore::Match::Whitelist(_) => return false,
                    ignore::Match::None => {}
                }
            }
            if dir == self.canonical_root {
                break;
            }
            cursor = dir.parent();
        }

        let exclude_file = self
            .canonical_root
            .join(".git")
            .join("info")
            .join("exclude");
        let exclude = files
            .entry(exclude_file)
            .or_insert_with_key(|file| Self::read_ignore_file(&self.canonical_root, file));
        exclude.as_ref().is_some_and(|gi| {
            matches!(
                gi.matched_path_or_any_parents(normalized_path, is_dir),
                ignore::Match::Ignore(_)
            )
        })
    }

    fn emits_path(&self, path: &Path, files: &mut IgnoreFiles) -> bool {
        let Some(rel_path) = self.relative_to_root(path) else {
            return false;
        };
        if rel_path.as_os_str().is_empty() {
            return false;
        }

        let normalized_path = self.canonical_root.join(&rel_path);
        let is_dir = normalized_path.is_dir();

        if let Some(ref custom_ignore) = self.custom_ignore {
            match custom_ignore.matched_path_or_any_parents(&normalized_path, is_dir) {
                ignore::Match::Ignore(_) => return false,
                ignore::Match::Whitelist(_) => return true,
                ignore::Match::None => {}
            }
        }

        if self.respect_gitignore {
            // Edits to .gitignore itself should trigger refresh unless a parent dir is ignored.
            if rel_path.file_name() == Some(OsStr::new(".gitignore")) {
                if let Some(parent) = normalized_path.parent() {
                    if parent != self.canonical_root
                        && self.is_ignored_by_gitignore_chain(parent, true, files)
                    {
                        return false;
                    }
                }
                return true;
            }

            if self.is_ignored_by_gitignore_chain(&normalized_path, is_dir, files) {
                return false;
            }
        }

        true
    }

    #[cfg(test)]
    fn should_emit_path(&self, path: &Path) -> bool {
        self.emits_path(path, &mut IgnoreFiles::new())
    }

    #[cfg(test)]
    fn should_emit_paths<P: AsRef<Path>>(&self, paths: &[P]) -> bool {
        paths.iter().any(|p| self.should_emit_path(p.as_ref()))
    }

    /// The changed paths that are not ignored, relative to the root, sorted
    /// and without duplicates.
    fn changed_paths<'a>(&self, paths: impl Iterator<Item = &'a PathBuf>) -> Vec<String> {
        let mut files = IgnoreFiles::new();
        let mut changed: Vec<String> = paths
            .filter(|path| self.emits_path(path, &mut files))
            .filter_map(|path| self.relative_to_root(path))
            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
            .collect();
        changed.sort();
        changed.dedup();
        changed
    }
}

pub fn start_watching(
    app_handle: tauri::AppHandle,
    root_path: &Path,
    settings: IgnoreSettings,
) -> Result<()> {
    let path_str = root_path.to_string_lossy().to_string();

    let generation = {
        let mut registry = WATCHERS.lock().unwrap();
        if let Some(existing) = registry.active.get(&path_str) {
            if existing.respect_gitignore == settings.respect_gitignore
                && existing.custom_ignore_patterns == settings.custom_ignore_patterns
                && !registry.pending.contains_key(&path_str)
            {
                return Ok(());
            }
        }
        registry.next_gen = registry.next_gen.wrapping_add(1);
        let gen = registry.next_gen;
        registry.pending.insert(path_str.clone(), gen);
        gen
    };

    let filter = WatchFilter::new(root_path, &settings);
    let event_handler_app_handle = app_handle.clone();
    let event_handler_path_str = path_str.clone();

    let event_handler = move |result: DebounceEventResult| match result {
        Ok(events) => {
            let paths = filter.changed_paths(events.iter().flat_map(|event| event.paths.iter()));

            if !paths.is_empty() {
                let change = FileChange {
                    root_path: event_handler_path_str.clone(),
                    paths,
                };
                if let Err(e) = event_handler_app_handle.emit("file-change-event", change) {
                    log::error!("Failed to emit file-change-event: {}", e);
                }
            }
        }
        Err(errors) => {
            for error in errors {
                log::error!("File watch error: {error:?}");
            }
        }
    };

    let path_to_watch = root_path.to_path_buf();

    #[cfg(target_os = "linux")]
    let cache = FileIdMap::new();
    #[cfg(not(target_os = "linux"))]
    let cache = NoCache;

    let build_result: Result<WatcherType> = (|| {
        let mut debouncer = new_debouncer_opt::<_, RecommendedWatcher, _>(
            Duration::from_millis(300),
            None,
            event_handler,
            cache,
            Config::default(),
        )?;
        debouncer.watch(&path_to_watch, RecursiveMode::Recursive)?;
        let boxed: WatcherType = Box::new(debouncer);
        Ok(boxed)
    })();

    let debouncer = match build_result {
        Ok(debouncer) => debouncer,
        Err(err) => {
            let mut registry = WATCHERS.lock().unwrap();
            if registry.pending.get(&path_str) == Some(&generation) {
                registry.pending.remove(&path_str);
            }
            return Err(err);
        }
    };

    let (old_watcher, discarded_watcher) = {
        let mut registry = WATCHERS.lock().unwrap();
        if registry.pending.get(&path_str) == Some(&generation) {
            registry.pending.remove(&path_str);
            let old = registry.active.insert(
                path_str,
                ActiveWatcher {
                    respect_gitignore: settings.respect_gitignore,
                    custom_ignore_patterns: settings.custom_ignore_patterns,
                    _debouncer: debouncer,
                },
            );
            (old, None)
        } else {
            (None, Some(debouncer))
        }
    };

    // Drop replaced or cancelled watchers outside the global lock.
    drop(old_watcher);
    drop(discarded_watcher);

    Ok(())
}

pub fn stop_watching(root_path: &Path) {
    let key = root_path.to_string_lossy().to_string();
    let removed = {
        let mut registry = WATCHERS.lock().unwrap();
        registry.pending.remove(&key);
        registry.active.remove(&key)
    };
    drop(removed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn filter_blocks_ignored_paths_and_passes_tracked_sources() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();

        fs::create_dir_all(root.join(".git"))?;
        fs::create_dir_all(root.join("node_modules/pkg"))?;
        fs::create_dir_all(root.join("target/debug"))?;
        fs::create_dir_all(root.join("src/nested"))?;
        fs::write(root.join(".gitignore"), "*.log\nbuild/\n")?;
        fs::write(root.join("src/.gitignore"), "generated_*.rs\n")?;
        fs::write(root.join(".git/index"), "idx")?;
        fs::write(root.join("node_modules/pkg/x.js"), "module.exports = 1;")?;
        fs::write(root.join("target/debug/a"), "bin")?;
        fs::write(root.join("src/main.rs"), "fn main() {}")?;
        fs::write(root.join("src/nested/generated_foo.rs"), "// gen")?;
        fs::write(root.join("debug.log"), "log")?;

        let settings = IgnoreSettings {
            respect_gitignore: true,
            custom_ignore_patterns: ".git\nnode_modules\ntarget\n*.tmp".to_string(),
        };
        let filter = WatchFilter::new(root, &settings);

        // Ignored paths must NOT emit refresh events.
        assert!(!filter.should_emit_path(&root.join(".git/index")));
        assert!(!filter.should_emit_path(&root.join("node_modules/pkg/x.js")));
        assert!(!filter.should_emit_path(&root.join("target/debug/a")));
        assert!(!filter.should_emit_path(&root.join("scratch.tmp")));
        assert!(!filter.should_emit_path(&root.join("debug.log")));
        assert!(!filter.should_emit_path(&root.join("build/output.js")));
        assert!(!filter.should_emit_path(&root.join("src/nested/generated_foo.rs")));
        assert!(!filter.should_emit_path(root));

        // Real source files, deleted tracked files, and .gitignore edits MUST pass.
        assert!(filter.should_emit_path(&root.join("src/main.rs")));
        assert!(filter.should_emit_path(&root.join("src/deleted_file.rs")));
        assert!(filter.should_emit_path(&root.join(".gitignore")));
        assert!(filter.should_emit_path(&root.join("src/.gitignore")));

        // Rename batches: ignored->ignored blocked; ignored->tracked allowed.
        assert!(
            !filter.should_emit_paths(&[root.join("target/debug/a"), root.join("target/debug/b"),])
        );
        assert!(
            filter.should_emit_paths(&[root.join("scratch.tmp"), root.join("src/promoted.rs"),])
        );

        // Unrelated root paths are filtered out.
        let other = tempfile::tempdir()?;
        assert!(!filter.should_emit_path(&other.path().join("src/main.rs")));

        // The event names each changed path once, relative to the root.
        let batch = [
            root.join("src/main.rs"),
            root.join("debug.log"),
            root.join("src/nested/new.rs"),
            root.join("src/main.rs"),
            root.join(".git/index"),
            other.path().join("src/main.rs"),
        ];
        assert_eq!(
            filter.changed_paths(batch.iter()),
            ["src/main.rs", "src/nested/new.rs"]
        );
        assert!(filter
            .changed_paths([root.join("debug.log")].iter())
            .is_empty());
        assert_eq!(
            serde_json::to_value(FileChange {
                root_path: "/repo".into(),
                paths: vec!["src/main.rs".into()],
            })?,
            serde_json::json!({ "rootPath": "/repo", "paths": ["src/main.rs"] })
        );

        // When respect_gitignore is false, gitignored files pass while custom ignores stay blocked.
        let no_gitignore = IgnoreSettings {
            respect_gitignore: false,
            custom_ignore_patterns: ".git\n*.tmp".to_string(),
        };
        let filter_no_gi = WatchFilter::new(root, &no_gitignore);
        assert!(filter_no_gi.should_emit_path(&root.join("debug.log")));
        assert!(!filter_no_gi.should_emit_path(&root.join(".git/index")));
        assert!(!filter_no_gi.should_emit_path(&root.join("scratch.tmp")));
        Ok(())
    }
}
