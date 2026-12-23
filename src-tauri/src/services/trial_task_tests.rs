use super::*;
use crate::types::AcpAgentConfig;
use std::os::unix::fs::PermissionsExt;
use VerdictId::*;

fn fixture() -> Result<(tempfile::TempDir, TrialLock, Task)> {
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("item");
    fs::write(&file, "original")?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640))?;
    let lock = engine::temporary_session(temp.path(), "test")?;
    let task = open_locked(&lock, None, false)?;
    Ok((temp, lock, task))
}
fn request(t: &Task, ask: &str) -> TrialRequest {
    const STUB: &str = r#"import sys,json
from pathlib import Path
for line in sys.stdin:
    msg=json.loads(line)
    if msg["method"]=="initialize":
        result=dict(protocolVersion=1)
    elif msg["method"]=="session/new":
        result=dict(sessionId="local")
    else:
        text=msg["params"]["prompt"][0]["text"]
        if len(sys.argv)>1:
            with open(sys.argv[1],"a") as log: print(json.dumps(text),file=log)
        ask=text.split("Current instruction:\n")[-1].splitlines()[0].split(". ",1)[1]
        f=Path("item")
        if ask=="first":
            f.write_text("changed")
            f.chmod(0o755)
            Path("extra").write_text("second")
        if ask=="revert":
            assert f.read_text()=="changed"
            f.write_text("original")
            f.chmod(0o640)
        if ask=="erase": Path("extra").unlink()
        if ask=="append": f.write_text(f.read_text()+"!")
        if ask=="wait":
            f.write_text("half done")
            __import__("time").sleep(60)
        result=dict(stopReason="end_turn")
    print(json.dumps(dict(jsonrpc="2.0",id=msg["id"],result=result)),flush=True)
"#;
    TrialRequest {
        root_path: t.root.clone(),
        prompt: ask.into(),
        verify_cmd: Some("echo '1 passed'".into()),
        config: AcpAgentConfig {
            id: "local".into(),
            command: "python3".into(),
            args: vec!["-c".into(), STUB.into()],
            ..Default::default()
        },
        ..Default::default()
    }
}
async fn run(lock: &TrialLock, t: &Task, ask: &str) -> Result<Outcome> {
    task_run_step(lock, &t.id, t.generation, request(t, ask), Arc::new(|_| {})).await
}
fn accept(lock: &TrialLock, t: &Task) -> Result<Outcome> {
    let s = t.current().unwrap();
    task_accept(
        lock,
        &t.id,
        t.generation,
        &s.id,
        &s.diff_sha256,
        false,
        None,
    )
}
#[tokio::test]
async fn seeded_unchanged_skips_check_and_reverting_a_path_is_visible() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let first = run(&lock, &t, "first").await?.task;
    let mut req = request(&first, "unchanged");
    req.verify_cmd = Some("exit 42".into());
    let same = task_run_step(&lock, &first.id, first.generation, req, Arc::new(|_| {})).await?;
    assert_eq!(same.receipt.verdict_id, NoChange);
    assert!(same.receipt.exit_code.is_none() && same.receipt.check_output.is_empty());
    assert_eq!(same.task.steps.len(), 1);
    assert_eq!(same.task.current().unwrap().attempts.len(), 2);
    assert_eq!(same.task.pointer, first.pointer);
    assert!(accept(&lock, &same.task).is_err());
    let next = run(&lock, &same.task, "revert").await?.task;
    let id = next.current().unwrap();
    assert_eq!(id.ordinal, 2);
    let (whole, delta) = review_locked(&lock, &next, &id.id)?;
    assert_eq!(whole.files.len(), 1);
    assert_eq!(whole.files[0].stat.path, "extra");
    assert_eq!(delta.len(), 1);
    assert_eq!(delta[0].stat.path, "item");
    assert_eq!(delta[0].before.as_deref(), Some("changed"));
    assert_eq!(delta[0].after.as_deref(), Some("original"));
    assert_eq!(delta[0].operation.mode_after, Some(0o640));
    let erased = run(&lock, &next, "erase").await?;
    assert_eq!(erased.receipt.verdict_id, NoChange);
    assert!(erased.receipt.operations.is_empty());
    assert_ne!(erased.task.pointer, next.pointer);
    assert_eq!(erased.task.current().unwrap().touched[0].kind, "delete");
    assert!(accept(&lock, &erased.task).is_err());
    let new = run(&lock, &erased.task, "append").await?;
    assert_eq!(new.receipt.operations.len(), 1);
    Ok(())
}
#[tokio::test]
async fn compare_and_write_rejects_interleaved_snapshots_and_checks_written_hashes() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let first = run(&lock, &t, "first").await?.task;
    let second = run(&lock, &first, "append").await?.task;
    let back = use_step(&lock, &t.id, second.generation, first.pointer.as_deref())?;
    let branch = run(&lock, &back, "revert").await?.task;
    assert!(branch.redo.is_empty());
    let folder = folder_fingerprint(&t.root)?;
    let snapshots = [&first, &second, &back, &branch];
    for generation in snapshots.map(|s| s.generation) {
        for step in snapshots.map(|s| s.current().unwrap()) {
            for hash in snapshots.map(|s| &s.current().unwrap().diff_sha256) {
                if generation == branch.generation
                    && step.id == branch.current().unwrap().id
                    && hash == &step.diff_sha256
                {
                    continue;
                }
                assert!(task_accept(&lock, &t.id, generation, &step.id, hash, true, None).is_err());
                assert_eq!(folder_fingerprint(&t.root)?, folder);
            }
        }
    }
    let rendered = review_locked(&lock, &branch, branch.pointer.as_ref().unwrap())?.0;
    let applied = accept(&lock, &branch)?;
    for op in rendered.receipt.operations {
        let content = fs::read(t.root.join(op.path))?;
        assert_eq!(
            op.after_sha256,
            Some(super::super::harness_service::sha256_hex(&content))
        );
    }
    assert!(applied.task.pointer.is_none());
    assert!(accept(&lock, &branch).is_err());
    let more = run(&lock, &applied.task, "append").await?;
    assert_eq!(more.receipt.operations.len(), 1);
    assert_eq!(more.task.current().unwrap().parent, branch.pointer);
    let twice = accept(&lock, &more.task)?.task;
    let restored = task_undo_write(&lock, &t.id, twice.generation)?;
    assert_eq!(fs::read_to_string(t.root.join("extra"))?, "second");
    assert_eq!(fs::read_to_string(t.root.join("item"))?, "original");
    assert_eq!(restored.folder_line.context_head, branch.pointer);
    assert!(use_step(&lock, &t.id, restored.generation, branch.pointer.as_deref()).is_err());
    Ok(())
}
#[tokio::test]
async fn partial_write_preserves_full_proposal_and_undo_after_clear() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let proposal = run(&lock, &t, "first").await?.task;
    let step = proposal.current().unwrap();
    let f = Folder::open(&lock)?;
    let path = engine::bundle_path(&f.dir, &step.bundle_id)?;
    let bytes = fs::read(&path)?;
    let applied = task_accept(
        &lock,
        &t.id,
        proposal.generation,
        &step.id,
        &step.diff_sha256,
        true,
        Some(vec!["item".into()]),
    )?;
    assert!(!applied.receipt.green && applied.receipt.partial);
    assert_eq!(
        applied.receipt.verdict_sentence,
        "Applied 1 file without checking this subset. Undo is available."
    );
    assert!(applied.task.folder_line.context_head.is_none());
    assert_eq!(applied.task.last_write().unwrap().paths, ["item"]);
    assert!(!t.root.join("extra").exists());
    let snapshot = view(&f, &applied.task, &step.id)?;
    assert!(!snapshot.usable && snapshot.receipt.green);
    assert_eq!(snapshot.files.len(), 2);
    assert_eq!(bytes, fs::read(path)?);
    let next = run(&lock, &applied.task, "append").await?.task;
    assert!(next.current().unwrap().parent.is_none());
    let cleared = task_clear_pending(&lock, &t.id, next.generation)?;
    assert!(cleared.last_write().is_some());
    task_undo_write(&lock, &t.id, cleared.generation)?;
    assert_eq!(
        fs::metadata(t.root.join("item"))?.permissions().mode() & 0o777,
        0o640
    );
    Ok(())
}
#[test]
fn briefs_follow_only_the_chosen_chain_and_drop_whole_asks() -> Result<()> {
    let (_temp, _lock, mut t) = fixture()?;
    let mut first = new_step(&mut t, "one".into(), None, None);
    first.state = StepState::Published;
    t.steps.push(first.clone());
    t.folder_line.epoch = 1;
    let mut sibling = new_step(&mut t, "discarded".into(), None, None);
    sibling.state = StepState::Published;
    t.steps.push(sibling);
    let mut second = new_step(&mut t, "two".into(), Some(first.id), None);
    second.amendments.push("more".into());
    second.state = StepState::Published;
    t.steps.push(second.clone());
    let last = new_step(&mut t, "three".into(), Some(second.id), Some("old".into()));
    let brief = compose_task_brief(&t, &last)?;
    assert_eq!(brief.text,"You are continuing one task. The working directory already holds the result of the earlier steps.\nInstructions so far, oldest first. A later instruction overrides an earlier one where they conflict.\n1. one  [already in the folder]\n3. two\n   + more\nCurrent instruction:\n4. three\nKeep every earlier instruction the current one does not change.\nAn earlier attempt at this instruction was set aside. Do it a different way.");
    t.steps[0].ask = "界".repeat(5500);
    let short = compose_task_brief(&t, &last)?;
    assert_eq!(short.omitted, 1);
    assert!(
        short.text.len() <= 16384
            && short
                .text
                .contains("[1 earlier instructions omitted]\n3. two")
            && !short.text.contains('界')
    );
    Ok(())
}
#[tokio::test]
async fn index_recovery_at_run_settle_apply_and_undo_boundaries_is_idempotent() -> Result<()> {
    for point in 0..5 {
        let (_temp, lock, t) = fixture()?;
        let f = Folder::open(&lock)?;
        let first = run(&lock, &t, "first").await?.task;
        let mut pending = first.clone();
        let s = first.current().unwrap();
        if point <= 1 {
            let new = new_step(&mut pending, "append".into(), Some(s.id.clone()), None);
            active(&mut pending, &new, false, new.run_id.clone());
            pending.steps.push(new.clone());
            pending.commit(&f)?;
            if point == 1 {
                let mut req = request(&pending, "1. append");
                req.run_id = new.run_id;
                engine::run_locked(req, &lock, Some(&s.run_id), Arc::new(|_| {})).await?;
            }
        } else {
            let mut b = first.bundle(&f, s)?;
            let journal = uuid();
            b.receipt.run_id.clone_from(&journal);
            pending.transaction = Some(write_intent(&pending, s, journal.clone()));
            pending.commit(&f)?;
            if point >= 3 {
                b.save(&f.dir)?;
                engine::accept_locked(&lock, &journal, false, None)?;
                if point == 4 {
                    engine::undo_locked(&lock, Some(&journal))?;
                }
            }
        }
        let recovered = open_locked(&lock, None, false)?;
        let reopened = open_locked(&lock, None, false)?;
        assert_eq!(recovered.generation, reopened.generation);
        assert!(recovered.active.is_none() && recovered.transaction.is_none());
        if point <= 1 {
            assert_eq!(
                recovered.last_attempt.as_ref().unwrap().verdict_id,
                RunStopped
            );
        }
        if point <= 2 {
            assert_eq!(recovered.pointer, first.pointer);
        }
        if point == 3 {
            assert_eq!(recovered.folder_line.context_head, first.pointer);
            assert!(recovered.last_write().is_some());
        }
        if point == 4 {
            assert!(recovered.writes[0].undone_at.is_some());
            assert!(recovered.pointer.is_none());
        }
    }
    Ok(())
}
#[tokio::test]
async fn late_superseded_result_cannot_publish_or_move_pointer() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let f = Folder::open(&lock)?;
    let first = run(&lock, &t, "first").await?;
    let mut running = first.task;
    let step = new_step(&mut running, "append".into(), t.pointer, None);
    active(&mut running, &step, false, step.run_id.clone());
    running.steps.push(step.clone());
    running.commit(&f)?;
    let msg = Amendment {
        generation: running.generation,
        step: step.id,
        text: "change it".into(),
        reply: oneshot::channel().0,
    };
    supersede(&f, &mut running, &msg)?;
    assert!(settle(&f, &running.id, &step.run_id, Ok(first.receipt)).is_err());
    let actual = load(&f, &running.id)?;
    assert_eq!(actual.pointer, running.pointer);
    assert_eq!(
        actual.steps[1].attempts[0].superseded_by,
        Some(actual.active.unwrap().run_id)
    );
    Ok(())
}

#[tokio::test]
async fn managed_deletion_preserves_history_on_refusal_and_retries_after_git() -> Result<()> {
    use std::process::Command;
    use DeleteTaskOutcome::{Deleted, Refused};
    use RefusalKind::*;
    // HOME controls the managed checkout namespace. Isolate it from other tests.
    if std::env::var_os("RW_DELETION_TEST").is_none() {
        let home = tempfile::tempdir()?;
        let status = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env("RW_DELETION_TEST", "1")
            .env("HOME", home.path())
            .env_remove("RW_STATE_DIR")
            .status()?;
        ensure!(status.success());
        return Ok(());
    }
    let temp = tempfile::tempdir()?;
    let repo = temp.path();
    let git = |args: &[&str]| -> Result<()> {
        let mut cmd = Command::new("git");
        diff::clear_git_env(&mut cmd);
        let out = cmd
            .current_dir(repo)
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=test@example.org",
                "-c",
                "commit.gpgSign=false",
            ])
            .args(args)
            .output()?;
        ensure!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(())
    };
    git(&["init", "-q"])?;
    fs::write(repo.join("item"), "original")?;
    git(&["add", "item"])?;
    git(&["commit", "-qm", "initial"])?;
    for case in ["dirty", "standalone", "imported", "retry", "sweep"] {
        let tree = git_service::create_worktree(repo, case, None).await?;
        let root = Path::new(&tree.path);
        if case != "sweep" {
            engine::acknowledge_folder_trust(root)?;
        }
        let lock = TrialLock::acquire(root, "rw tui")?;
        let mut t = open_locked(&lock, None, false)?;
        let f = Folder::open(&lock)?;
        if case == "sweep" {
            let sibling = open_locked(&lock, None, true)?;
            assert!(matches!(
                delete_locked(&lock, &t.id, None, Some(repo), true).await?,
                Refused {
                    kind: Error,
                    can_force: false,
                    ..
                }
            ));
            assert!(root.is_dir() && load(&f, &t.id).is_ok());
            task_delete(&lock, &sibling.id, sibling.generation)?;
            t.closed = true;
            t.commit(&f)?;
            drop(lock);
            assert!(list_tasks(root)?.is_empty());
            git(&["worktree", "remove", &tree.path])?;
            engine::recover_interrupted()?;
            assert!(!path(&f, &t.id)?.exists());
            continue;
        }
        assert!(matches!(
            delete_task(root, &t.id, None, Some(repo), true).await,
            Refused { kind: Busy, .. }
        ));
        if case == "dirty" || case == "retry" {
            let first = run(&lock, &t, "append").await?.task;
            t = accept(&lock, &first)?.task;
            let journal = applied(&f)?.unwrap();
            let files = [
                path(&f, &t.id)?,
                f.folder.join("active_task.json"),
                f.folder.join("last.json"),
                f.folder.join("applied.json"),
                engine::bundle_path(&f.dir, &journal)?,
                engine::bundle_path(&f.dir, &first.steps[0].run_id)?,
            ];
            let snapshot = || {
                files
                    .iter()
                    .map(fs::read)
                    .collect::<std::io::Result<Vec<_>>>()
            };
            let before = snapshot()?;
            drop(lock);
            if case == "retry" {
                git(&["-C", &tree.path, "commit", "-qam", "save"])?;
                // Git refuses removal even after a clean status when the
                // checkout has submodule metadata.
                let modules = repo.join(".git/worktrees/retry/modules");
                fs::create_dir(&modules)?;
                assert!(git_service::worktree_is_clean(root).await?);
                assert!(matches!(
                    delete_task(root, &t.id, Some(t.generation), Some(repo), false).await,
                    Refused {
                        kind: Error,
                        can_force: false,
                        ..
                    }
                ));
                assert!(root.is_dir());
                assert_eq!(snapshot()?, before);
                fs::remove_dir(modules)?;
            } else {
                assert!(matches!(
                    delete_task(root, &t.id, Some(t.generation), Some(repo), false).await,
                    Refused {
                        kind: DirtyWorktree,
                        can_force: true,
                        ..
                    }
                ));
                git(&["worktree", "lock", &tree.path])?;
                assert!(matches!(
                    delete_task(root, &t.id, None, Some(repo), true).await,
                    Refused {
                        kind: WorktreeLocked,
                        can_force: false,
                        ..
                    }
                ));
                git(&["worktree", "unlock", &tree.path])?;
                assert_eq!(snapshot()?, before);
                let lock = TrialLock::acquire(root, "rw tui")?;
                let reopened = open_locked(&lock, None, false)?;
                assert_eq!(reopened.last_write().unwrap().journal_id, journal);
                let follow = run(&lock, &reopened, "append").await?.task;
                assert_eq!(follow.current().unwrap().ordinal, 2);
                let cleared = task_clear_pending(&lock, &t.id, follow.generation)?;
                let undone = task_undo_write(&lock, &t.id, cleared.generation)?;
                assert_eq!(fs::read_to_string(root.join("item"))?, "original");
                fs::write(root.join("dirty"), "untracked")?;
                t = undone;
            }
        } else {
            if case == "standalone" || case == "imported" {
                let r = engine::run_locked(request(&t, "1. append"), &lock, None, Arc::new(|_| {}))
                    .await?;
                if case == "imported" {
                    task_delete_maybe_missing(&lock, &t.id, None)?;
                    t = open_locked(&lock, None, false)?;
                    assert_eq!(t.current().unwrap().diff_sha256, r.diff_sha256);
                } else {
                    assert!(matches!(
                        delete_locked(&lock, &t.id, Some(t.generation), Some(repo), false).await?,
                        Refused {
                            kind: StandalonePending,
                            ..
                        }
                    ));
                }
            }
            drop(lock);
        }
        let file = path(&f, &t.id)?;
        let expected = Some(t.generation);
        if case == "retry" {
            let dir = file.parent().unwrap();
            fs::set_permissions(dir, fs::Permissions::from_mode(0o500))?;
            let outcome = delete_task(root, &t.id, expected, Some(repo), false).await;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
            // A privileged process can still write to a read-only directory.
            if matches!(outcome, Deleted { .. })
                && Command::new("id").arg("-u").output()?.stdout == b"0\n"
            {
                continue;
            }
            assert!(matches!(outcome, Refused { kind: Error, .. }));
            assert!(!root.exists() && file.exists() && !load(&f, &t.id)?.closed);
        }
        let force = matches!(case, "dirty" | "standalone");
        let outcome = delete_task(root, &t.id, expected, Some(repo), force).await;
        assert!(
            matches!(
                outcome,
                Deleted {
                    worktree_removed: true
                }
            ),
            "{outcome:?}"
        );
        assert!(!root.exists() && !file.exists());
    }
    Ok(())
}

#[tokio::test]
async fn external_undo_keeps_an_unread_step_visible_across_reconciliation() -> Result<()> {
    for reload in [false, true] {
        let (_temp, lock, t) = fixture()?;
        let first = run(&lock, &t, "append").await?.task;
        let written = accept(&lock, &first)?.task;
        let pending = run(&lock, &written, "append").await?.task;
        let f = Folder::open(&lock)?;
        engine::undo_locked(&lock, None)?;
        let file = path(&f, &t.id)?;
        let check = || async {
            let saved = fs::read(&file)?;
            for repo in [None, Some(t.root.as_path())] {
                assert!(matches!(
                    delete_locked(&lock, &t.id, None, repo, true).await?,
                    DeleteTaskOutcome::Refused {
                        kind: RefusalKind::UnseenPending,
                        can_force: false,
                        reload_task: true,
                        ..
                    }
                ));
                assert_eq!(fs::read(&file)?, saved);
            }
            Ok::<_, anyhow::Error>(())
        };
        check().await?;
        let generation = if reload {
            let reopened = open_locked(&lock, None, false)?;
            assert_eq!(reopened.displaced, pending.pointer);
            assert!(reopened.pointer.is_none() && reopened.generation > pending.generation);
            check().await?;
            reopened.generation
        } else {
            pending.generation
        };
        task_delete_maybe_missing(&lock, &t.id, Some(generation))?;
        assert!(open_locked(&lock, None, false)?.steps.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn missing_checkout_skips_undo_reconciliation_and_file_recovery() -> Result<()> {
    for phase in [None, Some(Phase::Applying), Some(Phase::Undoing)] {
        for loaded in [false, true] {
            let (temp, lock, t) = fixture()?;
            let first = run(&lock, &t, "append").await?.task;
            let written = accept(&lock, &first)?.task;
            let f = Folder::open(&lock)?;
            let id = engine::undo_locked(&lock, None)?.run_id;
            let active = f.folder.join("active.json");
            if let Some(phase) = &phase {
                let mut b = Bundle::load(&f.dir, &id)?;
                b.phase = if *phase == Phase::Applying {
                    Phase::Applying
                } else {
                    Phase::Undoing
                };
                b.save(&f.dir)?;
                save(&active, &id)?;
            }
            let journal = engine::bundle_path(&f.dir, &id)?;
            let before = fs::read(&journal)?;
            temp.close()?;
            task_delete_maybe_missing(&lock, &t.id, loaded.then_some(written.generation))?;
            assert!(!lock.root.exists() && !path(&f, &t.id)?.exists());
            assert!(!engine::bundle_path(&f.dir, &first.steps[0].run_id)?.exists());
            assert_eq!(fs::read(journal)?, before);
            if phase.is_some() {
                assert_eq!(read::<String>(&active)?, id);
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn keep_preserves_a_standalone_result_until_the_next_task_imports_it() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let f = Folder::open(&lock)?;
    let result = engine::run_locked(request(&t, "1. first"), &lock, None, Arc::new(|_| {})).await?;
    let last = f.folder.join("last.json");
    let bundle = engine::bundle_path(&f.dir, &result.run_id)?;
    let bytes = fs::read(&bundle)?;
    for expected in [Some(t.generation), None] {
        let outcome = delete_locked(&lock, &t.id, expected, Some(&t.root), false).await?;
        assert!(matches!(outcome, DeleteTaskOutcome::Refused {
            kind: RefusalKind::StandalonePending, message, can_force: true, reload_task: false
        } if message.contains(&result.run_id) && message.contains("Keep files") && message.contains("Force remove")));
        assert_eq!(load(&f, &t.id)?.generation, t.generation);
    }
    task_delete_maybe_missing(&lock, &t.id, None)?;
    assert_eq!(read::<String>(&last)?, result.run_id);
    let imported = open_locked(&lock, None, false)?;
    assert_eq!(read::<String>(&last)?, imported.current().unwrap().run_id);
    assert!(eligible_last(&f)?.is_none());
    task_delete(&lock, &imported.id, imported.generation)?;
    assert!(!last.exists());
    assert_eq!(fs::read(bundle)?, bytes);
    Ok(())
}

#[tokio::test]
async fn interrupted_undo_cannot_reimport_a_deleted_write() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let proposal = run(&lock, &t, "append").await?.task;
    let written = accept(&lock, &proposal)?.task;
    let f = Folder::open(&lock)?;
    let id = applied(&f)?.unwrap();
    let mut b = Bundle::load(&f.dir, &id)?;
    assert!(b.task_owned);
    b.task_owned = false;
    b.save(&f.dir)?;
    assert!(eligible_last(&f)?.is_none());
    b.task_owned = true;
    b.save(&f.dir)?;
    task_delete_maybe_missing(&lock, &t.id, Some(written.generation))?;
    b.phase = Phase::Undoing;
    b.save(&f.dir)?;
    save(&f.folder.join("active.json"), &id)?;
    let new = open_locked(&lock, None, false)?;
    assert_eq!(read::<String>(&f.folder.join("last.json"))?, id);
    assert!(new.steps.is_empty() && new.writes.is_empty());
    assert_eq!(engine::undo_locked(&lock, None)?.run_id, id);
    assert_eq!(fs::read_to_string(t.root.join("item"))?, "original");
    Ok(())
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn cleanup_retries_each_unlink_without_losing_undo_or_a_sibling() -> Result<()> {
    use std::process::Command;
    for stage in 0..4 {
        let (_temp, lock, t) = fixture()?;
        let first = run(&lock, &t, "append").await?.task;
        let mut written = accept(&lock, &first)?.task;
        let f = Folder::open(&lock)?;
        let id = applied(&f)?.unwrap();
        let undo = engine::bundle_path(&f.dir, &id)?;
        let bytes = fs::read(&undo)?;
        let last = f.folder.join("last.json");
        let ready = engine::bundle_path(&f.dir, &first.steps[0].run_id)?;
        let active = f.folder.join("active_task.json");
        let file = path(&f, &t.id)?;
        // For the final unlink the index must already be closed before it is frozen.
        if stage == 3 {
            written.closed = true;
            written.commit(&f)?;
        }
        let blocked = [&last, &ready, &active, &file][stage];
        let flag = |mode: &str| -> Result<()> {
            ensure!(Command::new("chflags")
                .arg(mode)
                .arg(blocked)
                .status()?
                .success());
            Ok(())
        };
        flag("uchg")?;
        let result = task_delete_maybe_missing(&lock, &t.id, None);
        flag("nouchg")?;
        result?;
        let closed = load_record(&f, &t.id)?;
        assert!(closed.closed && closed.pointer.is_none() && closed.redo.is_empty());
        assert!(load(&f, &t.id).is_err());
        assert_eq!(last.exists(), stage == 0);
        assert_eq!(ready.exists(), stage <= 1);
        assert_eq!(active.exists(), stage <= 2);
        if stage % 2 == 0 {
            task_delete_maybe_missing(&lock, &t.id, None)?;
        }
        let sibling = open_locked(&lock, None, false)?;
        assert!(sibling.steps.is_empty() && sibling.id != t.id);
        assert!(!file.exists() && !last.exists() && !ready.exists());
        let next = run(&lock, &sibling, "append").await?.task;
        save(&file, &closed)?;
        task_delete_maybe_missing(&lock, &t.id, None)?;
        let next_id = &next.current().unwrap().run_id;
        assert_eq!(read::<String>(&last)?, *next_id);
        assert_eq!(read::<String>(&active)?, next.id);
        assert!(engine::bundle_path(&f.dir, next_id)?.exists());
        assert_eq!(applied(&f)?.as_ref(), Some(&id));
        assert_eq!(fs::read(&undo)?, bytes);
        engine::undo_locked(&lock, None)?;
    }
    Ok(())
}

#[tokio::test]
async fn replay_starts_clean_after_undo_and_keeps_current_instruction_verbatim() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let first = run(&lock, &t, "first").await?.task;
    let second = run(&lock, &first, "append").await?.task;
    let accepted = accept(&lock, &second)?.task;
    let undone = task_undo_write(&lock, &t.id, accepted.generation)?;
    let replay = task_replay_step(
        &lock,
        &t.id,
        undone.generation,
        second.pointer.as_ref().unwrap(),
        request(&t, "ignored"),
        Arc::new(|_| {}),
    )
    .await?;
    let step = replay.task.current().unwrap();
    assert_eq!(step.ask, "append");
    assert_eq!(step.replay_of, second.pointer);
    assert!(step.retry_of.is_none());
    assert_eq!(step.replayed, ["1. first"]);
    assert!(step.parent.is_none());
    let (whole, _) = review_locked(&lock, &replay.task, &step.id)?;
    assert_eq!(whole.files.len(), 1);
    assert_eq!(whole.files[0].after.as_deref(), Some("original!"));
    Ok(())
}
#[tokio::test]
async fn replay_after_a_write_keeps_accepted_history_out_of_pending_work() -> Result<()> {
    for changed in ["other", "item"] {
        let (_temp, lock, t) = fixture()?;
        let first = run(&lock, &t, "append").await?.task;
        let written = accept(&lock, &first)?.task;
        let second = run(&lock, &written, "append").await?.task;
        let third = run(&lock, &second, "append").await?.task;
        fs::write(t.root.join(changed), "external")?;
        let outcome = task_replay_step(
            &lock,
            &t.id,
            third.generation,
            third.pointer.as_deref().unwrap(),
            request(&t, "append"),
            Arc::new(|_| {}),
        )
        .await?;
        let replay = &outcome.task;
        let step = replay.current().unwrap();
        assert_eq!(step.parent, first.pointer);
        assert!(replay.base_step(step).is_none());
        assert_eq!(step.replayed, ["2. append"]);
        let brief = compose_task_brief(replay, step)?.text;
        assert!(brief.contains("1. append  [already in the folder]"));
        assert!(brief.contains("does not contain instruction 2."));
        assert_eq!(
            brief.contains("Inspect their current bytes"),
            changed == "item"
        );
        let (view, _) = review_locked(&lock, replay, &step.id)?;
        assert_eq!(
            view.files[0].after.as_deref(),
            Some(if changed == "item" {
                "external!"
            } else {
                "original!!"
            })
        );
    }
    Ok(())
}

#[tokio::test]
async fn an_accept_after_an_outside_edit_settles_the_changed_files_note() -> Result<()> {
    const NOTE: &str = "Previously accepted files changed outside this task";
    let (_temp, lock, t) = fixture()?;
    let replay = |t: Task| {
        let lock = &lock;
        async move {
            let source = t.pointer.clone().context("No pending step.")?;
            let req = request(&t, "append");
            let done =
                task_replay_step(lock, &t.id, t.generation, &source, req, Arc::new(|_| {})).await?;
            Ok::<_, anyhow::Error>(done.task)
        }
    };
    let brief =
        |t: &Task| Ok::<_, anyhow::Error>(compose_task_brief(t, t.current().unwrap())?.text);
    let first = run(&lock, &t, "append").await?.task;
    let written = accept(&lock, &first)?.task;
    let second = run(&lock, &written, "append").await?.task;
    // Something else edits a file this task already wrote.
    fs::write(t.root.join("item"), "external")?;
    let replayed = replay(second).await?;
    assert!(replayed.folder_line.accepted_files_changed);
    assert!(brief(&replayed)?.contains(NOTE));
    // The replayed step was built on those bytes. Accepting it settles them.
    let settled = accept(&lock, &replayed)?.task;
    assert_eq!(fs::read_to_string(t.root.join("item"))?, "external!");
    assert!(!settled.folder_line.accepted_files_changed);
    let next = run(&lock, &settled, "append").await?.task;
    let text = brief(&next)?;
    assert!(!text.contains(NOTE), "{text}");
    assert!(text.contains("[already in the folder]"));
    // A later outside edit to an accepted file is reported again.
    fs::write(t.root.join("item"), "again")?;
    let again = replay(next).await?;
    assert!(again.folder_line.accepted_files_changed);
    assert!(brief(&again)?.contains(NOTE));
    Ok(())
}

#[test]
fn replayed_instructions_are_named_by_ordinal() {
    let named = |lines: &[&str]| {
        missing_instructions(&lines.iter().map(|l| l.to_string()).collect::<Vec<_>>())
    };
    assert_eq!(named(&[]), None);
    assert_eq!(
        named(&["1. one"]).unwrap(),
        "The folder changed, so the working directory does not contain instruction 1. Apply it together with the current instruction."
    );
    assert_eq!(
        named(&["2. two\n   + more", "3. three", "4. four"]).unwrap(),
        "The folder changed, so the working directory does not contain instructions 2..4. Apply them together with the current instruction."
    );
    assert_eq!(
        named(&["1. one", "3. three"]).unwrap(),
        "The folder changed, so the working directory does not contain instructions 1, 3. Apply them together with the current instruction."
    );
}
#[tokio::test]
async fn unchanged_retries_and_replays_keep_their_source_and_parent() -> Result<()> {
    for replay in [false, true] {
        let (_temp, lock, t) = fixture()?;
        let first = run(&lock, &t, "first").await?.task;
        let second = run(&lock, &first, "append").await?.task;
        let source = second.pointer.as_deref().unwrap();
        let mut unchanged = request(&t, "unused");
        unchanged.config.args[1] =
            unchanged.config.args[1].replace("if ask==\"append\"", "if False");
        let result = start(
            &lock,
            &t.id,
            second.generation,
            unchanged,
            Some(source),
            replay,
            Arc::new(|_| {}),
        )
        .await?;
        assert_eq!(result.receipt.verdict_id, NoChange);
        let task = result.task;
        let attempt = task.last_attempt.as_ref().unwrap();
        assert!(attempt.check_of.is_none());
        if replay {
            assert_eq!(attempt.replay_of, second.pointer);
            assert!(attempt.parent.is_none() && attempt.retry_of.is_none());
        } else {
            assert_eq!(task.steps.len(), 2);
            assert_eq!(attempt.parent, first.pointer);
            assert_eq!(attempt.retry_of, second.pointer);
            assert!(attempt.replay_of.is_none());
        }
        let mut legacy = serde_json::to_value(&task)?;
        for key in [
            "check_of",
            "retry_of",
            "replay_of",
            "parent",
            "replayed",
            "omitted",
        ] {
            legacy["last_attempt"].as_object_mut().unwrap().remove(key);
        }
        let old = serde_json::from_value::<Task>(legacy)?
            .last_attempt
            .unwrap();
        assert!(old.check_of.is_none() && old.retry_of.is_none() && old.replay_of.is_none());
        assert_eq!(old.ask, "append");
    }
    Ok(())
}

#[tokio::test]
async fn timed_out_recheck_can_run_again_without_replacing_the_proposal() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let control = tempfile::NamedTempFile::new()?;
    fs::write(control.path(), "echo '1 passed'")?;
    let mut req = request(&t, "first");
    req.verify_cmd = Some(format!(". {:?}", control.path()));
    req.check_timeout_secs = 1;
    let first = task_run_step(&lock, &t.id, t.generation, req.clone(), Arc::new(|_| {}))
        .await?
        .task;
    fs::write(control.path(), "sleep 10")?;
    let s = first.current().unwrap();
    let stopped =
        task_recheck_step(&lock, &t.id, first.generation, &s.id, req, Arc::new(|_| {})).await?;
    assert_eq!(stopped.receipt.verdict_id, RunStopped);
    assert_eq!(stopped.task.current().unwrap().bundle_id, s.bundle_id);
    assert_eq!(stopped.task.last_attempt.unwrap().check_of, first.pointer);
    Ok(())
}

#[tokio::test]
async fn reopened_task_keeps_the_backup_notice_after_a_rolled_back_write() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let mut task = run(&lock, &t, "first").await?.task;
    let f = Folder::open(&lock)?;
    let s = task.current().unwrap();
    let mut journal = task.bundle(&f, s)?;
    journal.receipt.run_id = uuid();
    journal.phase = Phase::Applying;
    task.transaction = Some(write_intent(&task, s, journal.receipt.run_id.clone()));
    task.commit(&f)?;
    journal.save(&f.dir)?;
    save(&f.folder.join("active.json"), &journal.receipt.run_id)?;
    fs::write(t.root.join("item"), "outside")?;
    let recovered = resume_locked(&lock, &t.id)?;
    let receipt = result_for_task(&f, &recovered)?.unwrap().receipt;
    let backups = f
        .folder
        .join("recovery-backups")
        .join(journal.receipt.run_id);
    let path = fs::read_dir(backups)?.next().unwrap()?.path();
    let saved = sanitize_error(&path.to_string_lossy());
    assert!(receipt
        .verdict_sentence
        .contains(&format!("Saved external edits in {saved}.")));
    assert_eq!(receipt.recovery_backups, [saved]);
    assert_eq!(fs::read_to_string(path.join("item"))?, "outside");
    Ok(())
}

#[tokio::test]
async fn interrupted_check_keeps_the_published_step_as_its_source() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    let mut task = run(&lock, &t, "first").await?.task;
    let s = task.current().unwrap().clone();
    let f = Folder::open(&lock)?;
    active(&mut task, &s, true, run_id());
    task.commit(&f)?;
    let recovered = resume_locked(&lock, &t.id)?;
    assert_eq!(recovered.last_attempt.unwrap().check_of, task.pointer);
    assert_eq!(recovered.pointer, task.pointer);
    let checked = task_recheck_step(
        &lock,
        &t.id,
        recovered.generation,
        &s.id,
        request(&t, "unused"),
        Arc::new(|_| {}),
    )
    .await?;
    assert_eq!(
        checked
            .task
            .current()
            .unwrap()
            .attempts
            .last()
            .unwrap()
            .check_of,
        task.pointer
    );
    assert!(checked.task.last_attempt.is_none());
    Ok(())
}

#[tokio::test]
async fn editing_the_folder_after_a_stopped_run_offers_a_clean_replay() -> Result<()> {
    for retry in [false, true] {
        let (_temp, lock, t) = fixture()?;
        let first = run(&lock, &t, "first").await?.task;
        let source = first.pointer.as_deref().unwrap();
        let mut stop = request(&t, "append");
        stop.config.args[1] = "raise SystemExit(1)".into();
        let stopped = start(
            &lock,
            &t.id,
            first.generation,
            stop,
            retry.then_some(source),
            false,
            Arc::new(|_| {}),
        )
        .await?
        .task;
        let f = Folder::open(&lock)?;
        assert_eq!(
            result_for_task(&f, &stopped)?.unwrap().receipt.verdict_id,
            RunStopped
        );
        fs::write(t.root.join("external"), "keep")?;
        let view = result_for_task(&f, &stopped)?.unwrap();
        assert_eq!(view.receipt.verdict_id, Stale);
        assert_eq!(view.receipt.stale_paths, ["external"]);
        let replay = task_replay_step(
            &lock,
            &t.id,
            stopped.generation,
            source,
            request(&t, ""),
            Arc::new(|_| {}),
        )
        .await?
        .task;
        assert_eq!(replay.current().unwrap().replay_of, first.pointer);
        assert!(replay.last_attempt.is_none());
        accept(&lock, &replay)?;
        assert_eq!(fs::read_to_string(t.root.join("external"))?, "keep");
    }
    Ok(())
}

#[tokio::test]
async fn stopped_retries_and_replays_can_repeat_the_original_source() -> Result<()> {
    for replay in [false, true] {
        let (_temp, lock, t) = fixture()?;
        let first = run(&lock, &t, "first").await?.task;
        let second = run(&lock, &first, "append").await?.task;
        let mut stop = request(&t, "unused");
        stop.config.args[1] = "raise SystemExit(1)".into();
        let second_id = second.pointer.as_deref().unwrap();
        let mut failed = task_retry_step(
            &lock,
            &t.id,
            second.generation,
            second_id,
            stop.clone(),
            Arc::new(|_| {}),
        )
        .await?
        .task;
        assert_eq!(failed.last_attempt.as_ref().unwrap().verdict_id, RunStopped);
        let mut source = second_id.to_owned();
        if replay {
            let fourth = run(&lock, &failed, "append").await?.task;
            source = fourth.pointer.unwrap();
            fs::write(t.root.join("external"), "changed")?;
            failed = task_replay_step(
                &lock,
                &t.id,
                fourth.generation,
                &source,
                stop,
                Arc::new(|_| {}),
            )
            .await?
            .task;
            assert_eq!(failed.last_attempt.as_ref().unwrap().verdict_id, RunStopped);
        }
        let previous = failed.steps.last().unwrap();
        assert_eq!(previous.ordinal, if replay { 5 } else { 3 });
        let result = start(
            &lock,
            &t.id,
            failed.generation,
            request(&t, "unused"),
            Some(&source),
            replay,
            Arc::new(|_| {}),
        )
        .await?
        .task;
        let current = result.current().unwrap();
        assert_eq!(current.ordinal, previous.ordinal + 1);
        assert_eq!(current.parent, previous.parent);
        let brief = compose_task_brief(&result, current)?.text;
        if replay {
            assert_eq!(current.replay_of.as_ref(), Some(&source));
            assert_eq!(current.replayed, ["1. first", "2. append"]);
            assert!(brief.contains("does not contain instructions 1..2"));
        } else {
            assert_eq!(current.retry_of.as_ref(), Some(&source));
            assert_eq!(current.parent, first.pointer);
            assert!(brief.contains("Do it a different way."));
        }
    }
    Ok(())
}

// The agent's own log of what it was sent, so the text is the delivered brief.
#[tokio::test]
async fn stale_replay_names_what_the_copy_lacks_and_only_a_retry_asks_for_another_way() -> Result<()>
{
    const INTRO: &str = "You are continuing one task.\nInstructions so far, oldest first. A later instruction overrides an earlier one where they conflict.\n";
    const KEEP: &str = "\nKeep every earlier instruction the current one does not change.";
    const MISSING: &str = "\nThe folder changed, so the working directory does not contain instructions 1..2. Apply them together with the current instruction.";
    const SET_ASIDE: &str =
        "\nAn earlier attempt at this instruction was set aside. Do it a different way.";
    let (_temp, lock, t) = fixture()?;
    let sent = tempfile::NamedTempFile::new()?;
    let logged = |t: &Task| {
        let mut req = request(t, "append");
        req.config
            .args
            .push(sent.path().to_string_lossy().into_owned());
        req
    };
    let delivered = || -> Result<String> {
        let log = fs::read_to_string(sent.path())?;
        Ok(serde_json::from_str(
            log.lines().last().context("No brief was sent.")?,
        )?)
    };
    let first = run(&lock, &t, "first").await?.task;
    let second = run(&lock, &first, "append").await?.task;
    let third = run(&lock, &second, "append").await?.task;
    assert_eq!(third.current().unwrap().ordinal, 3);

    // Three steps are pending when something else edits the folder.
    fs::write(t.root.join("outside"), "external")?;
    let source = third.pointer.clone().unwrap();
    let replay = task_replay_step(
        &lock,
        &t.id,
        third.generation,
        &source,
        logged(&third),
        Arc::new(|_| {}),
    )
    .await?;
    let step = replay.task.current().unwrap().clone();
    assert_eq!(step.replay_of.as_ref(), Some(&source));
    assert!(step.retry_of.is_none() && step.parent.is_none());
    assert_eq!(step.replayed, ["1. first", "2. append"]);
    let replay_brief =
        format!("{INTRO}1. first\n2. append\nCurrent instruction:\n4. append{KEEP}{MISSING}");
    assert_eq!(delivered()?, replay_brief);
    assert_eq!(compose_task_brief(&replay.task, &step)?.text, replay_brief);
    assert!(!serde_json::to_string(&step)?.contains("\"retry_of\":\""));

    // Trying the replayed step again is a retry of it. The copy still lacks
    // the earlier pending work, and now another approach is wanted.
    let retry = task_retry_step(
        &lock,
        &t.id,
        replay.task.generation,
        &step.id,
        logged(&replay.task),
        Arc::new(|_| {}),
    )
    .await?;
    let again = retry.task.current().unwrap();
    assert_eq!(again.retry_of.as_ref(), Some(&step.id));
    assert!(again.replay_of.is_none());
    assert_eq!(
        delivered()?,
        format!(
            "{INTRO}1. first\n2. append\nCurrent instruction:\n5. append{KEEP}{MISSING}{SET_ASIDE}"
        )
    );

    // A retry with nothing replayed says only that.
    let (_other, lock, t) = fixture()?;
    let first = run(&lock, &t, "append").await?.task;
    let source = first.pointer.clone().unwrap();
    let retry = task_retry_step(
        &lock,
        &t.id,
        first.generation,
        &source,
        logged(&first),
        Arc::new(|_| {}),
    )
    .await?;
    let again = retry.task.current().unwrap();
    assert_eq!(again.retry_of.as_ref(), Some(&source));
    assert!(again.replay_of.is_none() && again.replayed.is_empty());
    assert_eq!(
        delivered()?,
        format!("{INTRO}Current instruction:\n2. append{KEEP}{SET_ASIDE}")
    );
    // A step stored before replays had their own field still loads.
    let mut legacy = serde_json::to_value(again)?;
    legacy.as_object_mut().unwrap().remove("replay_of");
    assert!(serde_json::from_value::<Step>(legacy)?.replay_of.is_none());
    Ok(())
}
// The claim registry is process-wide, so this one test owns every claim.
#[tokio::test]
async fn a_closed_window_stops_its_run_and_exit_waits_for_the_rest() -> Result<()> {
    use super::super::trial_owner::{claim, release, settle, Work};
    use std::time::{Duration, Instant};
    let (_temp, lock, t) = fixture()?;
    let copies = Folder::open(&lock)?.folder.join("copies");

    // The window goes away the moment its run is announced, before the
    // engine can be told to stop it. The run's next report stops it.
    let window = claim("window");
    let other = claim("other");
    assert!(!other.at(Work::Check, "elsewhere"));
    let out = window.follow(|event| {
        if matches!(event, TaskEvent::Started(_)) {
            release("window");
        }
    });
    let began = Instant::now();
    let first = task_run_step(&lock, &t.id, t.generation, request(&t, "wait"), out).await?;
    assert!(began.elapsed() < Duration::from_secs(5));
    assert_eq!(first.receipt.verdict_id, RunStopped);
    assert!(first.task.active.is_none() && !copies.exists());
    assert_eq!(fs::read_to_string(t.root.join("item"))?, "original");
    assert!(window.at(Work::Trial, "a-later-run"));
    assert!(!other.at(Work::Check, "elsewhere"));
    // The same label opened again is not held to the earlier window's end.
    assert!(!claim("window").at(Work::Trial, "another-run"));
    drop(window);

    // Exit gives up after its limit while a claim is still held.
    let began = Instant::now();
    assert!(!tokio::task::spawn_blocking(|| settle(Duration::from_millis(120))).await?);
    assert!(began.elapsed() >= Duration::from_millis(120));
    assert!(other.at(Work::Check, "elsewhere"));
    drop(other);

    // Exit stops a run in progress and returns once it has settled.
    let run = async {
        let window = claim("window");
        let out = window.follow(|_| {});
        task_run_step(
            &lock,
            &t.id,
            first.task.generation,
            request(&t, "wait"),
            out,
        )
        .await
    };
    let exit = async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        let began = Instant::now();
        let settled = tokio::task::spawn_blocking(|| settle(Duration::from_secs(5))).await;
        (settled, began.elapsed())
    };
    let (second, (settled, took)) = tokio::join!(run, exit);
    assert!(settled? && took < Duration::from_secs(4));
    let second = second?;
    assert_eq!(second.receipt.verdict_id, RunStopped);
    assert!(second.task.active.is_none() && !copies.exists());
    assert_eq!(fs::read_to_string(t.root.join("item"))?, "original");
    assert!(settle(Duration::ZERO));
    Ok(())
}
#[tokio::test]
async fn deleting_a_removed_worktree_task_survives_fresh_and_exact_restores() -> Result<()> {
    use std::{os::unix::fs::symlink, process::Command};
    // Exercise the persistent store without changing the test runner's environment.
    if std::env::var_os("RW_TEST_CHILD").is_none() {
        let dir = tempfile::tempdir()?;
        let status = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env("RW_TEST_CHILD", "1")
            .env("RW_STATE_DIR", dir.path().join("state"))
            .status()?;
        ensure!(status.success(), "Worktree restore failed.");
        return Ok(());
    }
    for preserve in [false, true] {
        let temp = tempfile::tempdir()?;
        let repo = temp.path().join("repo");
        fs::create_dir(&repo)?;
        let git = |args: &[&str]| -> Result<()> {
            let mut cmd = Command::new("git");
            diff::clear_git_env(&mut cmd);
            let out = cmd
                .current_dir(&repo)
                .args([
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=test@example.org",
                    "-c",
                    "commit.gpgSign=false",
                    "-c",
                    "core.hooksPath=/dev/null",
                ])
                .args(args)
                .output()?;
            ensure!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            Ok(())
        };
        git(&["init", "-q"])?;
        fs::write(repo.join("item"), "original")?;
        git(&["add", "item"])?;
        git(&["commit", "-qm", "initial"])?;
        let root = temp.path().join("real/nested/topic");
        let checkout = root.to_str().unwrap();
        let alias = temp.path().join("alias/nested/topic");
        symlink(temp.path().join("real"), temp.path().join("alias"))?;
        let add = ["worktree", "add", "--detach", checkout];
        git(&add)?;
        engine::acknowledge_folder_trust(&root)?;
        let lock = TrialLock::acquire(&root, "rw tui")?;
        let t = open_locked(&lock, None, false)?;
        let first = run(&lock, &t, "append").await?.task;
        let written = accept(&lock, &first)?.task;
        let pending = run(&lock, &written, "append").await?.task;
        let f = Folder::open(&lock)?;
        let journal = applied(&f)?.unwrap();
        let undo = engine::bundle_path(&f.dir, &journal)?;
        let original = fs::read(&undo)?;
        let active = f.folder.join("active_task.json");
        let last = f.folder.join("last.json");
        let run_id = &pending.current().unwrap().run_id;
        assert_eq!(read::<String>(&active)?, t.id);
        assert_eq!(read::<String>(&last)?, *run_id);
        assert_eq!(Bundle::load(&f.dir, run_id)?.phase, Phase::Ready);
        let item = root.join("item");
        let modified = item.metadata()?.modified()?;
        let saved = temp.path().join("saved");
        fs::copy(&item, &saved)?;
        git(&["worktree", "remove", "--force", checkout])?;
        fs::remove_dir(root.parent().unwrap())?;
        let busy = TrialLock::acquire_saved(&alias, "Desktop").unwrap_err();
        assert!(busy.to_string().contains("rw tui, pid"));
        drop(lock);

        let lock = TrialLock::acquire_saved(&alias, "Desktop")?.unwrap();
        assert_eq!(lock.root, t.root);
        assert!(task_delete_maybe_missing(&lock, &t.id, Some(first.generation)).is_err());
        assert_eq!(load(&f, &t.id)?.generation, pending.generation);
        let expected = (!preserve).then_some(pending.generation);
        task_delete_maybe_missing(&lock, &t.id, expected)?;
        assert!(!root.exists() && !active.exists() && !last.exists());
        assert!(!path(&f, &t.id)?.exists());
        for step in &pending.steps {
            assert!(!engine::bundle_path(&f.dir, &step.run_id)?.exists());
        }
        assert_eq!(applied(&f)?.as_ref(), Some(&journal));
        assert_eq!(fs::read(&undo)?, original);
        drop(lock);

        git(&add)?;
        if preserve {
            fs::copy(&saved, &item)?;
            fs::File::options()
                .write(true)
                .open(&item)?
                .set_modified(modified)?;
        }
        assert_eq!(
            folder_fingerprint(&root)?.digest == pending.folder_line.fingerprint,
            preserve
        );
        let lock = TrialLock::acquire(&root, "rw tui")?;
        let new = open_locked(&lock, None, false)?;
        assert_ne!(new.id, t.id);
        assert!(new.steps.is_empty() && new.pointer.is_none());
        assert!(task_result(&root, &new.id, new.generation)?.is_none());
        assert_eq!(read::<String>(&active)?, new.id);
    }
    Ok(())
}

#[test]
fn deletion_checks_the_saved_folder_and_generation_before_recovery() -> Result<()> {
    let (temp, lock, mut t) = fixture()?;
    let f = Folder::open(&lock)?;
    let step = new_step(&mut t, "append".into(), None, None);
    active(&mut t, &step, false, step.run_id.clone());
    t.steps.push(step);
    t.commit(&f)?;
    temp.close()?;

    let file = path(&f, &t.id)?;
    let mut foreign = t.clone();
    foreign.root.push("other");
    save(&file, &foreign)?;
    assert!(task_delete_maybe_missing(&lock, &t.id, None).is_err());
    assert!(file.exists());
    save(&file, &t)?;
    task_delete_maybe_missing(&lock, &t.id, Some(t.generation))?;
    assert!(!file.exists());
    Ok(())
}

#[tokio::test]
async fn deleting_an_unread_task_waits_for_a_change_its_folder_still_holds() -> Result<()> {
    const REFUSAL: &str = "Finish the run or settle the change before deleting this task.";
    let (temp, lock, t) = fixture()?;
    let f = Folder::open(&lock)?;
    let file = path(&f, &t.id)?;
    let active = f.folder.join("active_task.json");

    // A step no client has read waits in a folder that is still in place.
    let pending = run(&lock, &t, "append").await?.task;
    let step = engine::bundle_path(&f.dir, &pending.current().unwrap().run_id)?;
    for _ in 0..2 {
        let refused = task_delete_maybe_missing(&lock, &t.id, None).unwrap_err();
        assert_eq!(refused.to_string(), REFUSAL);
        assert!(file.exists() && step.exists());
        assert_eq!(read::<String>(&active)?, t.id);
        let kept = load(&f, &t.id)?;
        assert_eq!(kept.generation, pending.generation);
        assert_eq!(kept.pointer, pending.pointer);
    }
    assert_eq!(fs::read_to_string(temp.path().join("item"))?, "original");

    // Once the step is written nothing waits. The task goes, its undo stays.
    let written = accept(&lock, &pending)?.task;
    assert!(written.current().is_none() && written.steps.len() == 1);
    let journal = applied(&f)?.unwrap();
    let undo = engine::bundle_path(&f.dir, &journal)?;
    let original = fs::read(&undo)?;
    task_delete_maybe_missing(&lock, &t.id, None)?;
    assert!(!file.exists() && !active.exists() && !step.exists());
    assert_eq!(applied(&f)?.as_ref(), Some(&journal));
    assert_eq!(fs::read(&undo)?, original);
    assert_eq!(fs::read_to_string(temp.path().join("item"))?, "original!");
    // Asked again, the engine has nothing left to delete and says so quietly.
    task_delete_maybe_missing(&lock, &t.id, None)?;
    // The folder's next task starts empty: it does not pick the write back up.
    let fresh = open_locked(&lock, None, false)?;
    assert_ne!(fresh.id, t.id);
    assert!(fresh.steps.is_empty() && fresh.writes.is_empty() && fresh.pointer.is_none());
    assert_eq!(read::<String>(&active)?, fresh.id);
    assert!(!f.folder.join("last.json").exists());
    // Undo finds the write through the folder, with no task to name it.
    assert_eq!(fs::read(&undo)?, original);
    engine::undo_locked(&lock, None)?;
    assert_eq!(fs::read_to_string(temp.path().join("item"))?, "original");
    assert!(applied(&f)?.is_none());

    // A change has nowhere to be written once its folder is gone.
    let next = open_locked(&lock, None, true)?;
    let waiting = run(&lock, &next, "append").await?.task;
    let step = engine::bundle_path(&f.dir, &waiting.current().unwrap().run_id)?;
    let file = path(&f, &next.id)?;
    assert!(task_delete_maybe_missing(&lock, &next.id, None).is_err());
    assert!(file.exists() && step.exists());
    temp.close()?;
    assert!(!lock.root.exists());
    task_delete_maybe_missing(&lock, &next.id, None)?;
    assert!(!file.exists() && !active.exists() && !step.exists());
    Ok(())
}

#[test]
fn deleting_a_missing_task_only_unselects_that_task() -> Result<()> {
    let (temp, lock, t) = fixture()?;
    let f = Folder::open(&lock)?;
    let active = f.folder.join("active_task.json");
    let other = uuid();
    task_delete_maybe_missing(&lock, &other, None)?;
    assert_eq!(read::<String>(&active)?, t.id);
    assert!(task_delete_maybe_missing(&lock, "../invalid", None).is_err());
    fs::remove_file(path(&f, &t.id)?)?;
    task_delete_maybe_missing(&lock, &t.id, Some(t.generation))?;
    assert!(!active.exists());
    task_delete_maybe_missing(&lock, &t.id, None)?;
    let gone = temp.path().join("removed");
    assert!(TrialLock::acquire_saved(&gone, "Desktop")?.is_none());
    assert!(TrialLock::acquire_saved(&gone.join("../other"), "Desktop").is_err());
    assert!(TrialLock::acquire_saved(Path::new(&uuid()), "Desktop").is_err());
    Ok(())
}

#[tokio::test]
async fn import_preserves_the_original_receipt_and_does_not_share_ownership() -> Result<()> {
    let (_temp, lock, t) = fixture()?;
    task_delete(&lock, &t.id, t.generation)?;
    let r = engine::run_locked(request(&t, "1. first"), &lock, None, Arc::new(|_| {})).await?;
    let f = Folder::open(&lock)?;
    let stored = Bundle::load(&f.dir, &r.run_id)?;
    assert_eq!(
        serde_json::to_vec(&r)?,
        serde_json::to_vec(&stored.receipt)?
    );
    let imported = open_locked(&lock, None, false)?;
    let step = imported.current().unwrap();
    assert_eq!(step.diff_sha256, r.diff_sha256);
    assert_ne!(step.bundle_id, r.run_id);
    let other = open_locked(&lock, None, true)?;
    assert!(other.steps.is_empty());
    assert!(task_accept(
        &lock,
        &other.id,
        other.generation,
        &step.id,
        &step.diff_sha256,
        true,
        None
    )
    .is_err());
    task_delete_maybe_missing(&lock, &imported.id, Some(imported.generation))?;
    assert_eq!(
        serde_json::to_vec(&r)?,
        serde_json::to_vec(&Bundle::load(&f.dir, &r.run_id)?.receipt)?
    );
    Ok(())
}
