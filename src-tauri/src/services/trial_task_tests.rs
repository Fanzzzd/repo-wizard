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
    assert_eq!(step.retry_of, second.pointer);
    assert_eq!(step.replayed, ["1. first"]);
    assert!(step.parent.is_none());
    let (whole, _) = review_locked(&lock, &replay.task, &step.id)?;
    assert_eq!(whole.files.len(), 1);
    assert_eq!(whole.files[0].after.as_deref(), Some("original!"));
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
    task_delete(&lock, &imported.id, imported.generation)?;
    assert_eq!(
        serde_json::to_vec(&r)?,
        serde_json::to_vec(&Bundle::load(&f.dir, &r.run_id)?.receipt)?
    );
    Ok(())
}
