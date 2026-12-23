use super::*;
use std::{
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
};
use VerdictId::*;

// Each test process owns its state directory and environment, including the
// subprocesses simulating abrupt exit. No tests change the runner's HOME.
fn isolated() -> Result<bool> {
    isolated_with(&[])
}
fn isolated_with(extra: &[(&str, &str)]) -> Result<bool> {
    if std::env::var_os("RW_TEST_CHILD").is_some() {
        return Ok(false);
    }
    let dir = tempfile::tempdir()?;
    let name = std::thread::current().name().unwrap().to_owned();
    let result = Command::new(std::env::current_exe()?)
        .args(["--exact", &name, "--nocapture"])
        .env("RW_TEST_CHILD", "1")
        .env("RW_STATE_DIR", dir.path().join("state"))
        .env("DEMO_VALUE", "12 passed")
        .env("RW_SECRET_NONCE", "rw-unique-value-49ac")
        .envs(extra.iter().copied())
        .output()?;
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(true)
}
fn git(root: &Path, args: &[&str]) -> Result<()> {
    let out = Command::new("git")
        .current_dir(root)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.org",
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
}
const STUB: &str = r#"import json,sys,os,time,subprocess
from pathlib import Path as P
def send(obj):
    print(json.dumps(dict(jsonrpc='2.0',**obj)),flush=True)
def request(method,params):
    send(dict(id=99,method=method,params=params))
    return json.loads(sys.stdin.readline())
def permission(path):
    params=dict(toolCall=dict(kind="edit",locations=[dict(path=str(path))]),options=[dict(kind=k+"_once",optionId=k) for k in ("allow","reject")])
    return request("session/request_permission",params)["result"]["outcome"]["optionId"]
for line in sys.stdin:
    msg=json.loads(line)
    method=msg['method']
    if method=='initialize':
        assert msg["params"]["clientCapabilities"]["fs"]["writeTextFile"]
        data=dict(protocolVersion=1)
    elif method=='session/new':
        assert os.path.samefile(msg['params']['cwd'],os.getcwd())
        data=dict(sessionId='stub')
    elif method=='session/prompt':
        task=msg["params"]["prompt"][0]["text"]
        assert "READ-ONLY STAGING" not in task
        for k in ['agent_message_chunk','agent_thought_chunk']:
            send(dict(method="session/update",params=dict(update=dict(sessionUpdate=k,content=dict(type="text",text="\x1b]52;bad\x07Passed! "+os.getenv("RW_SECRET_NONCE",""))))))
        exec(task.split('\nThe pinned check failed.')[0])
        data=dict(stopReason='end_turn')
    else:
        raise AssertionError(method)
    send(dict(id=msg['id'],result=data))
"#;
fn fixture(git_repo: bool) -> Result<tempfile::TempDir> {
    let d = tempfile::tempdir()?;
    let root = d.path();
    for name in ["a", "b", "old"] {
        fs::write(root.join(name), "original")?;
    }
    if git_repo {
        fs::write(root.join(".gitignore"), "node_modules/\n.venv/\nartifact\n")?;
        git(root, &["init", "-q"])?;
        git(root, &["add", "."])?;
        git(root, &["commit", "-qm", "initial"])?;
    }
    Ok(d)
}
fn req(root: &Path, task: &str, check: &str) -> TrialRequest {
    TrialRequest {
        root_path: root.to_owned(),
        prompt: task.into(),
        verify_cmd: (!check.is_empty()).then(|| check.into()),
        config: AcpAgentConfig {
            id: "stub".into(),
            name: "offline".into(),
            command: "python3".into(),
            args: vec!["-c".into(), STUB.into()],
            env: None,
        },
        ..Default::default()
    }
}
async fn run(request: TrialRequest) -> Result<TrialReceipt> {
    acknowledge_folder_trust(&request.root_path)?;
    run_trial(request, "test", |event| {
        let text = serde_json::to_string(&event).unwrap();
        assert!(!text.contains("rw-unique-value-49ac") && !text.contains("52;bad"));
    })
    .await
}
const EDIT: &str = "P('a').write_text('new')";
const MANY:&str="P('a').write_text('new'); P('b').write_bytes(b'\\xff'); P('old').unlink(); P('created').touch()";

#[tokio::test]
async fn clean_dirty_and_non_git_folders_remain_untouched_until_accept() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    for (repo, dirty) in [(true, false), (true, true), (false, false)] {
        let d = fixture(repo)?;
        let root = d.path();
        if dirty {
            fs::write(root.join("a"), "staged")?;
            git(root, &["add", "a"])?;
            fs::write(root.join("a"), "unstaged")?;
            fs::write(root.join("untracked"), "mine")?;
        }
        let before = diff::folder_fingerprint(root)?;
        let task = if dirty {
            format!("assert P('a').read_text()=='unstaged' and P('untracked').read_text()=='mine'\nassert subprocess.check_output(['git','show',':a'])==b'staged'\n{MANY}")
        } else {
            MANY.into()
        };
        let r = run(req(
            root,
            &task,
            "test -f created && test ! -e old && echo '1 passed'",
        ))
        .await?;
        assert_eq!(r.verdict_id, Passed, "{r:?}");
        assert_eq!(before, diff::folder_fingerprint(root)?);
        assert_eq!(r.operations.len(), 4);
        let applied = accept_trial(&r.run_id, false, None)?;
        assert!(applied.green && applied.verdict_id == Applied);
        assert_eq!(fs::read(root.join("b"))?, vec![255]);
        for op in &r.operations {
            assert_eq!(
                fs::read(root.join(&op.path))
                    .ok()
                    .map(|bytes| super::super::harness_service::sha256_hex(&bytes)),
                op.after_sha256
            );
        }
        undo_trial(&r.run_id)?;
        for op in &r.operations {
            assert_eq!(
                fs::read(root.join(&op.path))
                    .ok()
                    .map(|bytes| super::super::harness_service::sha256_hex(&bytes)),
                op.before_sha256
            );
        }
        assert_eq!(
            fs::read_to_string(root.join("a"))?,
            if dirty { "unstaged" } else { "original" }
        );
    }
    Ok(())
}

#[tokio::test]
async fn dependencies_setup_artifacts_and_git_side_effects_are_isolated() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(true)?;
    let root = d.path();
    for dep in ["node_modules/local", ".venv/lib"] {
        fs::create_dir_all(root.join(dep))?;
        fs::write(root.join(dep).join("pkg.py"), "value = 42")?;
    }
    let before = diff::folder_fingerprint(root)?;
    for (task, check, expected) in [
        (
            EDIT,
            "test -f node_modules/local/pkg.py && touch node_modules/cache",
            Passed,
        ),
        (
            EDIT,
            "PYTHONPATH=.venv/lib python3 -c 'import pkg; assert pkg.value == 42'",
            Passed,
        ),
        (
            "P('a').touch(); P('artifact').touch(); P('b').write_text('new')",
            "test -f artifact",
            CheckFailed,
        ),
        (
            r#"P("a").write_text("committed")
def git(*args):
    subprocess.check_call(["git","-c","user.name=Local","-c","user.email=local@example.org","-c","commit.gpgSign=false",*args])
git("commit","-qam","edit")
P("b").write_text("stashed")
git("stash")
git("branch","x")
P(".git/hooks").mkdir(exist_ok=True)
P(".git/hooks/pre-commit").write_text("changed")"#,
            "test \"$(cat a)\" = committed && test \"$(cat b)\" = original",
            Passed,
        ),
    ] {
        let r = run(req(root, task, check)).await?;
        assert_eq!(r.verdict_id, expected, "{r:?}");
        if expected == CheckFailed {
            assert_eq!(r.ignored_omitted, 1);
        }
        assert_eq!(diff::folder_fingerprint(root)?, before);
        assert!(!root.join("node_modules/cache").exists());
        assert!(!root.join(".git/hooks/pre-commit").exists());
    }
    let mut q = req(
        root,
        "P('package.json').write_text('{}'); P('lock').touch()",
        "test -e ready",
    );
    q.setup_command = Some("test -e package.json && test -f lock && touch ready".into());
    let r = run(q).await?;
    assert_eq!(r.verdict_id, Passed, "{r:?}");
    assert!(r.setup_command.is_some());
    assert!(!root.join("ready").exists());
    assert_eq!(diff::folder_fingerprint(root)?, before);
    Ok(())
}

#[tokio::test]
async fn agent_out_of_folder_effects_and_concurrent_edits_are_named() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(true)?;
    let root = d.path();
    let task = format!(
        "P({:?}).write_text('escaped');P({:?}).write_text('escaped');{EDIT}",
        root.join("ESCAPED.txt"),
        root.join("a")
    );
    let r = run(req(root, &task, "true")).await?;
    assert_eq!(r.verdict_id, Stale);
    assert_eq!(r.stale_paths, ["ESCAPED.txt", "a"]);
    let r = run(req(root, EDIT, "true")).await?;
    fs::write(root.join("b"), "edited")?;
    let stale = accept_trial(&r.run_id, false, None)?;
    assert_eq!(stale.verdict_id, Stale);
    assert_eq!(stale.stale_paths, ["b"]);
    let root = root.to_owned();
    let q = req(&root, EDIT, "true");
    let r = run_trial(q, "test", move |e| {
        if matches!(e, TrialEvent::Agent(AcpStreamEvent::TextDelta(_))) {
            fs::write(root.join("old"), "concurrent").unwrap()
        }
    })
    .await?;
    assert_eq!(r.verdict_id, Stale);
    assert_eq!(r.stale_paths, ["old"]);
    Ok(())
}

#[tokio::test]
async fn trust_permission_boundaries_secrets_and_refinement() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path();
    assert!(!get_folder_trust(root)?);
    let task = format!(
        r#"assert permission(P.cwd()/"a")=="allow"
assert permission({:?})=="reject"
assert permission("../escape")=="reject"
P("link").symlink_to({:?})
assert permission("link/test")=="reject"
P("link").unlink()
assert "error" in request("fs/write_text_file",dict(path={:?},content="bad"))
assert "result" in request("fs/write_text_file",dict(path="a",content="new"))"#,
        root.join("a"),
        root,
        root.join("a")
    );
    let q = req(root, &task, "echo \"$RW_SECRET_NONCE\"");
    assert!(run_trial(q.clone(), "test", |_| {}).await.is_err());
    let r = run(q).await?;
    assert!(get_folder_trust(root)?);
    assert_eq!(r.verdict_id, Passed, "{r:?}");
    assert!(!serde_json::to_string(&r)?.contains("rw-unique-value-49ac"));
    for entry in fs::read_dir(state(None)?)? {
        let path = entry?.path();
        if path.is_file() {
            assert!(!fs::read_to_string(path)?.contains("rw-unique-value-49ac"));
        }
    }
    let q = req(
        root,
        "assert P('a').read_text()=='new'; P('b').write_text('other')",
        "true",
    );
    let r = refine_trial(q, &r.run_id, "Desktop", |_| {}).await?;
    assert_eq!(r.verdict_id, Passed);
    let r = accept_trial(&r.run_id, false, Some(vec!["b".into()]))?;
    assert_eq!(r.verdict_id, Applied);
    assert!(r.partial && !r.green);
    assert_eq!(fs::read_to_string(root.join("a"))?, "original");
    assert_eq!(fs::read_to_string(root.join("b"))?, "other");
    undo_latest(root, None)?;
    assert_eq!(fs::read_to_string(root.join("b"))?, "original");
    Ok(())
}

#[tokio::test]
async fn every_outcome_is_derived_from_check_evidence() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path();
    for (task, cmd, id) in [
        (EDIT, "", NotChecked),
        (EDIT, "echo '5 deselected'", NoTestsRan),
        (EDIT, "false", CheckFailed),
        (EDIT, "rw-missing-check-007", CheckNotRun),
        ("pass", "true", NoChange),
        ("raise RuntimeError()", "true", RunStopped),
        ("P('escape').symlink_to('../outside')", "true", Refused),
    ] {
        let r = run(req(root, task, cmd)).await?;
        assert_eq!(r.verdict_id, id, "{r:?}");
        assert!(!r.green);
        assert!(accept_trial(&r.run_id, false, None).is_err());
    }
    let mut q = req(root, EDIT, "true");
    q.setup_command = Some("false".into());
    assert_eq!(run(q).await?.verdict_id, CheckNotRun);
    let mut q = req(root, "time.sleep(60)", "true");
    q.agent_timeout_secs = 1;
    assert_eq!(run(q).await?.verdict_id, RunStopped);
    let mut q = req(root, EDIT, "sleep 60");
    q.check_timeout_secs = 1;
    assert_eq!(run(q).await?.verdict_id, CheckNotRun);
    let mut q = req(
        root,
        "P('a').write_text('fixed' if P('a').read_text()=='new' else 'new')",
        "test \"$(cat a)\" = fixed",
    );
    q.max_tries = 2;
    let r = run(q).await?;
    assert_eq!((r.verdict_id, r.tries), (Passed, 2));
    fs::write(root.join("Makefile"), "test:\n\t@echo done\n")?;
    let r = run(req(root, EDIT, "")).await?;
    assert_eq!(r.verdict_id, NonTestCheck);
    assert_eq!(r.check_command.as_deref(), Some("make test"));
    fs::create_dir(root.join("tests"))?;
    fs::write(
        root.join("tests/test_math.py"),
        "def test_sum(): assert 1 + 1 == 3\n",
    )?;
    // Offline shim executes the actual function on machines without pytest.
    fs::write(
        root.join("pytest.py"),
        "import runpy\nrunpy.run_path('tests/test_math.py')['test_sum']()\n",
    )?;
    let r = run(req(root, EDIT, "")).await?;
    assert_eq!(r.check_command.as_deref(), Some("python3 -m pytest"));
    assert_eq!(r.verdict_id, CheckFailed);
    assert!(r.check_output.contains("AssertionError"));
    for task in [
        "P('tests/test_math.py').unlink()",
        "P('tests/test_math.py').rename('hidden')",
        "P('tests/test_math.py').write_text('@skip')",
    ] {
        let r = run(req(root, task, "echo '1 passing'")).await?;
        assert_eq!(r.verdict_id, PassedProtected);
        assert_eq!(r.protected_edits, ["tests/test_math.py"]);
        assert!(!r.green);
    }
    let r = run(req(root, "P('tests/test_new.py').touch()", "true")).await?;
    assert_eq!(r.verdict_id, Passed);
    Ok(())
}

#[tokio::test]
async fn readonly_target_and_second_write_failure_are_atomic() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path();
    fs::set_permissions(root.join("b"), fs::Permissions::from_mode(0o444))?;
    let r = run(req(root, &format!("P('b').chmod(0o644);{MANY}"), "true")).await?;
    let before = diff::folder_fingerprint(root)?;
    assert!(accept_trial(&r.run_id, false, None)
        .unwrap_err()
        .to_string()
        .contains("Read-only"));
    assert_eq!(before, diff::folder_fingerprint(root)?);
    fs::set_permissions(root.join("b"), fs::Permissions::from_mode(0o644))?;
    let r = run(req(root, MANY, "true")).await?;
    diff::INJECT_FAILURE.with(|switch| switch.set(true));
    assert!(accept_trial(&r.run_id, false, None)
        .unwrap_err()
        .to_string()
        .contains("Restored"));
    for name in ["a", "b", "old"] {
        assert_eq!(fs::read_to_string(root.join(name))?, "original");
    }
    assert!(!root.join("created").exists());
    Ok(())
}

#[tokio::test]
async fn read_only_trial_directories_preserve_the_verdict_and_previous_undo() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let repo = fixture(false)?;
    let root = repo.path().canonicalize()?;
    let first = run(req(&root, EDIT, "true")).await?;
    accept_trial(&first.run_id, false, None)?;
    let outside = tempfile::tempdir()?;
    let file = outside.path().join("original");
    fs::write(&file, "untouched")?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o444))?;
    let result = run(req(
        &root,
        "P('agent-ro').mkdir(); P('agent-ro/item').touch(); P('agent-ro').chmod(0o555)",
        &format!(
            "mkdir ro && touch ro/x && ln -s {file:?} ro/link && chmod 555 ro && echo '3 passed'"
        ),
    ))
    .await?;
    assert_eq!(result.verdict_id, Passed);
    assert_eq!(result.tests_run, Some(3));
    let folder = state(None)?.join(key(&root));
    assert_eq!(read::<String>(&folder.join("last.json"))?, result.run_id);
    assert!(!folder.join("active.json").exists());
    assert!(!folder.join("copies").exists());
    assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o444);
    assert_eq!(undo_latest(&root, None)?.run_id, first.run_id);
    assert_eq!(fs::read_to_string(root.join("a"))?, "original");
    Ok(())
}

#[cfg(target_os = "macos")]
#[test]
fn append_only_files_are_removed_with_the_copy() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let copies = temp.path().join("copies");
    fs::create_dir(&copies)?;
    let file = copies.join("output");
    fs::write(&file, "output")?;
    ensure!(Command::new("chflags")
        .arg("uappnd")
        .arg(&file)
        .status()?
        .success());
    remove_trial_tree(&copies)?;
    assert!(!copies.exists());
    Ok(())
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn finder_locked_check_files_are_removed_with_the_copy() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let repo = fixture(false)?;
    let root = repo.path().canonicalize()?;
    let result = run(req(
        &root,
        EDIT,
        "touch locked && chflags uchg locked && echo '1 passed'",
    ))
    .await?;
    assert_eq!(result.verdict_id, Passed);
    assert!(!state(None)?.join(key(&root)).join("copies").exists());
    Ok(())
}

#[tokio::test]
async fn recovery_leaves_a_missing_checkout_and_its_journal_alone() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let checkout = fixture(false)?;
    let root = checkout.path().canonicalize()?;
    acknowledge_folder_trust(&root)?;
    let lock = TrialLock::acquire(&root, "test")?;
    let f = Folder::open(&lock)?;
    fs::create_dir(f.copies())?;
    save(&f.active(), &"unfinished")?;
    drop(lock);
    checkout.close()?;
    recover_interrupted()?;
    assert!(!root.exists() && f.copies().is_dir());
    assert_eq!(read::<String>(&f.active())?, "unfinished");
    Ok(())
}

#[tokio::test]
async fn recovery_ignores_gaps_between_unlink_and_replacement() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let repo = fixture(false)?;
    let root = repo.path().canonicalize()?;
    let edit = "for name in ['a', 'b', 'old']: P(name).write_text('new')";
    let r = run(req(&root, edit, "true")).await?;
    let lock = TrialLock::acquire(&root, "test")?;
    let f = Folder::open(&lock)?;
    let mut b = Bundle::load(&f.dir, &r.run_id)?;
    assert_eq!(b.ops.len(), 3);
    b.phase = Phase::Applying;
    f.begin(&b)?;
    for op in &b.ops {
        fs::remove_file(root.join(&op.path))?;
    }
    fs::write(root.join("a"), "new")?;
    assert_eq!(
        diff::backup_external_edits(&root, &b.ops, &f.folder, &r.run_id)?,
        None
    );
    assert_eq!(recover_locked(&lock)?, None);
    assert!(!f.folder.join("recovery-backups").exists());
    let receipt = reclaim_locked(&lock)?.unwrap();
    assert!(receipt.recovery_backups.is_empty());
    assert!(!receipt.verdict_sentence.contains("Saved external edits"));
    for op in b.ops {
        assert_eq!(fs::read_to_string(root.join(op.path))?, "original");
    }
    Ok(())
}

async fn sweep_partial_apply(root: &Path, external_edit: bool) -> Result<Folder> {
    let edit = "for name in ['a', 'b', 'old']: P(name).write_text('new')";
    let r = run(req(root, edit, "true")).await?;
    let lock = TrialLock::acquire(root, "test")?;
    let f = Folder::open(&lock)?;
    let mut b = Bundle::load(&f.dir, &r.run_id)?;
    b.phase = Phase::Applying;
    f.begin(&b)?;
    fs::write(
        root.join("a"),
        if external_edit { "outside" } else { "new" },
    )?;
    fs::remove_file(root.join("b"))?;
    drop(lock);
    recover_interrupted()?;
    assert!(!f.active().exists());
    for name in ["a", "b", "old"] {
        assert_eq!(fs::read_to_string(root.join(name))?, "original");
    }
    Ok(f)
}

#[tokio::test]
async fn startup_preserves_the_backup_notice_for_the_next_folder_command() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let repo = fixture(false)?;
    let f = sweep_partial_apply(&repo.path().canonicalize()?, true).await?;
    recover_interrupted()?;
    let lock = TrialLock::acquire(&f.root, "test")?;
    let receipt = reclaim_locked(&lock)?.unwrap();
    let backups = f.folder.join("recovery-backups").join(receipt.run_id);
    let path = fs::read_dir(backups)?.next().unwrap()?.path();
    assert_eq!(fs::read_to_string(path.join("a"))?, "outside");
    let saved = sanitize_error(&path.to_string_lossy());
    assert_eq!(receipt.recovery_backups, [saved.clone()]);
    assert_eq!(
        recover_locked(&lock)?,
        Some(format!("Saved external edits in {saved}."))
    );
    assert_eq!(recover_locked(&lock)?, None);
    assert!(!f.folder.join("recovery-notice.json").exists());
    Ok(())
}

#[tokio::test]
async fn startup_reports_the_backup_on_the_first_empty_desktop_task() -> Result<()> {
    use crate::services::trial_task::open_or_create_task;
    if isolated()? {
        return Ok(());
    }
    let repo = fixture(false)?;
    let f = sweep_partial_apply(&repo.path().canonicalize()?, true).await?;
    assert!(!f.folder.join("active_task.json").exists());
    let opened = open_or_create_task(&f.root, None, false)?;
    assert!(opened.task.steps.is_empty());
    let payload = serde_json::to_value(&opened)?;
    assert_eq!(payload["id"], opened.task.id);
    assert!(payload["recovery_notice"]
        .as_str()
        .unwrap()
        .starts_with("Saved external edits in "));
    assert_eq!(
        open_or_create_task(&f.root, None, false)?.recovery_notice,
        None
    );
    Ok(())
}

#[tokio::test]
async fn startup_without_external_edits_leaves_no_backup_or_notice() -> Result<()> {
    use crate::services::trial_task::open_or_create_task;
    if isolated()? {
        return Ok(());
    }
    let repo = fixture(false)?;
    let f = sweep_partial_apply(&repo.path().canonicalize()?, false).await?;
    assert!(!f.folder.join("recovery-backups").exists());
    assert!(!f.folder.join("recovery-notice.json").exists());
    let lock = TrialLock::acquire(&f.root, "test")?;
    assert_eq!(recover_locked(&lock)?, None);
    drop(lock);
    assert_eq!(
        open_or_create_task(&f.root, None, false)?.recovery_notice,
        None
    );
    Ok(())
}

#[tokio::test]
async fn recovery_preserves_external_edits_during_apply_and_undo() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    for undo in [false, true] {
        let repo = fixture(false)?;
        let root = repo.path().canonicalize()?;
        let r = run(req(&root, MANY, "true")).await?;
        let lock = TrialLock::acquire(&root, "test")?;
        let f = Folder::open(&lock)?;
        if undo {
            accept_locked(&lock, &r.run_id, false, None)?;
        }
        let mut b = Bundle::load(&f.dir, &r.run_id)?;
        let mut legacy = serde_json::to_value(&b)?;
        legacy["receipt"]
            .as_object_mut()
            .unwrap()
            .remove("recovery_backups");
        legacy.as_object_mut().unwrap().remove("task_owned");
        assert!(serde_json::from_value::<Bundle>(legacy)?
            .receipt
            .recovery_backups
            .is_empty());
        b.phase = if undo {
            Phase::Undoing
        } else {
            Phase::Applying
        };
        f.begin(&b)?;
        let file = root.join("a");
        fs::write(&file, b"external\xff")?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o751))?;
        fs::remove_file(root.join("b"))?;
        std::os::unix::fs::symlink("outside", root.join("b"))?;
        let previous = f.folder.join("recovery-backups").join(&r.run_id);
        fs::create_dir_all(&previous)?;
        for dir in [&previous, previous.parent().unwrap()] {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
        fs::write(previous.join("a"), "earlier")?;
        let notice = recover_locked(&lock)?.unwrap();
        let recovered = reclaim_locked(&lock)?.unwrap();
        let [saved] = recovered.recovery_backups.as_slice() else {
            bail!("Missing recovery path")
        };
        let path = fs::read_dir(&previous)?
            .map(|entry| entry.unwrap().path())
            .find(|path| path.is_dir())
            .unwrap();
        assert_eq!(saved, &sanitize_error(&path.to_string_lossy()));
        assert_eq!(notice, format!("Saved external edits in {saved}."));
        assert!(recovered.verdict_sentence.contains(&notice));
        assert_eq!(path.metadata()?.permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::read(previous.join("a"))?, b"earlier");
        assert_eq!(fs::read(path.join("a"))?, b"external\xff");
        assert_eq!(
            path.join("a").metadata()?.permissions().mode() & 0o777,
            0o751
        );
        assert_eq!(fs::read_link(path.join("b"))?, Path::new("outside"));
        assert_eq!(fs::read_dir(path)?.count(), 2);
        assert_eq!(
            recovered.verdict_id,
            if undo { Applied } else { RunStopped }
        );
        assert_eq!(
            fs::read_to_string(file)?,
            if undo { "new" } else { "original" }
        );
        assert_eq!(root.join("created").exists(), undo);
        assert_eq!(root.join("old").exists(), !undo);
        assert!(!f.active().exists());
    }
    Ok(())
}

#[tokio::test]
async fn inaccessible_trusted_folder_does_not_block_later_cleanup() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let temp = tempfile::tempdir()?;
    let base = temp.path().canonicalize()?;
    let parent = base.join("blocked");
    let blocked = parent.join("project");
    let healthy = base.join("healthy");
    fs::create_dir_all(&blocked)?;
    fs::create_dir(&healthy)?;
    acknowledge_folder_trust(&blocked)?;
    acknowledge_folder_trust(&healthy)?;
    let lock = TrialLock::acquire(&healthy, "test")?;
    let copies = Folder::open(&lock)?.copies();
    fs::create_dir(&copies)?;
    drop(lock);
    // A looping parent makes try_exists fail even when the tests run as root.
    fs::rename(&parent, base.join("moved"))?;
    std::os::unix::fs::symlink(&parent, &parent)?;
    let cause = blocked.try_exists().unwrap_err();
    let error = recover_interrupted().unwrap_err().to_string();
    assert_eq!(error, format!("{}: {cause}", blocked.display()));
    assert!(!copies.exists());
    Ok(())
}

#[tokio::test]
async fn recovery_reports_broken_folders_and_finishes_the_other_journals() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let temp = tempfile::tempdir()?;
    let base = temp.path().canonicalize()?;
    let dir = state(None)?;
    for name in ["broken-a", "broken-b", "healthy", "leftover"] {
        let root = base.join(name);
        fs::create_dir(&root)?;
        acknowledge_folder_trust(&root)?;
        let lock = TrialLock::acquire(&root, "test")?;
        let f = Folder::open(&lock)?;
        fs::create_dir(f.copies())?;
        match name {
            "healthy" => {
                let request = req(&root, EDIT, "true");
                f.begin(&new_bundle(
                    &request,
                    &pinned_check(&request),
                    diff::folder_fingerprint(&root)?,
                    now(),
                ))?;
            }
            "leftover" => (),
            _ => save(&f.active(), &"invalid/id")?,
        }
    }
    let error = recover_interrupted().unwrap_err().to_string();
    for name in ["broken-a", "broken-b"] {
        assert!(
            error.contains(&format!("{}: Invalid trial id.", base.join(name).display())),
            "{error}"
        );
    }
    for name in ["healthy", "leftover"] {
        let folder = dir.join(key(&base.join(name)));
        assert!(!folder.join("active.json").exists());
        assert!(!folder.join("copies").exists());
    }
    let healthy = base.join("healthy");
    assert_eq!(
        reclaim_trial_state(&healthy)?.unwrap().verdict_id,
        RunStopped
    );
    assert_eq!(run(req(&healthy, EDIT, "true")).await?.verdict_id, Passed);
    Ok(())
}

#[tokio::test]
async fn killed_owner_releases_lock_and_next_start_recovers_transactions() -> Result<()> {
    if let Ok(root) = std::env::var("RW_CRASH_FIXTURE") {
        let root = Path::new(&root);
        let scenario = std::env::var("RW_CRASH_STEP")?;
        let marker = root.parent().unwrap().join("ready");
        let (task, cmd) = match scenario.as_str() {
            "agent" => (
                format!("P({marker:?}).write_text(str(os.getpid())); time.sleep(60)"),
                "true".to_owned(),
            ),
            "check" => (EDIT.to_owned(), format!("echo $$ > {marker:?}; sleep 60")),
            _ => (MANY.to_owned(), "true".to_owned()),
        };
        let r = run(req(root, &task, &cmd)).await?;
        assert_eq!(r.verdict_id, Passed);
        diff::PAUSE_AFTER_WRITE.with(|slot| slot.replace(Some(marker)));
        accept_trial(&r.run_id, false, None)?;
        panic!("unreachable")
    }
    if isolated()? {
        return Ok(());
    }
    for step in ["agent", "check", "accept"] {
        let temp = tempfile::tempdir()?;
        let d = fixture(false)?;
        let root = temp.path().join("repo");
        fs::rename(d.path(), &root)?;
        let marker = temp.path().join("ready");
        let mut child = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env("RW_CRASH_STEP", step)
            .env("RW_CRASH_FIXTURE", &root)
            .stdout(Stdio::null())
            .spawn()?;
        let start = std::time::Instant::now();
        while !marker.exists()
            && start.elapsed() < Duration::from_secs(10)
            && child.try_wait()?.is_none()
        {
            std::thread::sleep(Duration::from_millis(25));
        }
        if !marker.exists() {
            let _ = child.kill();
            bail!("Child did not reach {step}")
        }
        assert!(TrialLock::acquire(&root, "other").is_err());
        child.kill()?;
        child.wait()?;
        recover_interrupted()?;
        let r = reclaim_trial_state(&root)?.unwrap();
        assert_eq!(r.verdict_id, RunStopped);
        assert!(!state(None)?
            .join(key(&root.canonicalize()?))
            .join("copies")
            .exists());
        assert!(!root.join("created").exists());
        for name in ["a", "b", "old"] {
            assert_eq!(fs::read_to_string(root.join(name))?, "original");
        }
        if step != "accept" {
            let pid = fs::read_to_string(&marker)?;
            let alive = || {
                Command::new("kill")
                    .args(["-0", pid.trim()])
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
            };
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while alive() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(!alive(), "{step} process survived");
        }
    }
    Ok(())
}

#[tokio::test]
async fn permission_prompts_are_single_use_and_local_only() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    acknowledge_folder_trust(d.path())?;
    let mut q=req(d.path(),"assert permission('../escape')=='reject'; assert permission('a')=='reject'; assert permission('b')=='allow'; P('b').touch()","true");
    q.prompt_permissions = true;
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = count.clone();
    let r = run_trial(q, "Desktop", move |event| {
        if let TrialEvent::Permission { request_id, .. } = event {
            let n = seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            assert!(answer_trial_permission(&request_id, n == 1));
            assert!(!answer_trial_permission(&request_id, true));
        }
    })
    .await?;
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(r.verdict_id, NoChange);
    Ok(())
}

#[tokio::test]
async fn detects_submodule_pointers_and_stale_reopened_changes() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(true)?;
    let root = d.path();
    let r=run(req(root,"oid=subprocess.check_output(['git','rev-parse','HEAD']).strip().decode(); subprocess.check_call(['git','update-index','--add','--cacheinfo','160000,'+oid+',nested'])","true")).await?;
    assert_eq!(r.verdict_id, Refused);
    let r = run(req(root, EDIT, "true")).await?;
    fs::write(root.join("old"), "external")?;
    assert_eq!(get_trial(root, &r.run_id)?.verdict_id, Stale);
    let r = run(req(root, EDIT, "true")).await?;
    accept_trial(&r.run_id, false, None)?;
    fs::write(root.join("a"), "post accept")?;
    assert_eq!(get_trial(root, &r.run_id)?.verdict_id, Stale);
    assert!(undo_trial(&r.run_id).is_err());
    assert_eq!(fs::read_to_string(root.join("a"))?, "post accept");
    Ok(())
}

#[tokio::test]
async fn rechecks_use_clean_copies_and_preserve_applied_undo() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path().canonicalize()?;
    let external = tempfile::tempdir()?;
    let control = external.path().join("control");
    fs::write(&control, "echo '1 passed'")?;
    let cmd = format!("test -f setup && test -f a && . {control:?}");
    let mut request = req(&root, EDIT, &cmd);
    request.setup_command = Some("test ! -f setup && touch setup".into());
    let original = run(request.clone()).await?;
    assert_eq!(original.verdict_id, Passed);
    let lock = TrialLock::acquire(&root, "rw tui")?;
    let id = &original.run_id;
    fs::write(&control, "echo 'NO TESTS RAN'")?;
    let recheck = |mut q: TrialRequest| {
        q.run_id = Uuid::new_v4().to_string();
        recheck_locked(q, &lock, Some(id), Arc::new(|_| {}))
    };
    let r = recheck(request.clone()).await?;
    assert_eq!(r.verdict_id, NoTestsRan);
    assert!(!r.green);
    assert_eq!(r.diff_sha256, original.diff_sha256);
    assert_eq!(fs::read_to_string(root.join("a"))?, "original");
    assert!(!root.join("setup").exists());
    accept_locked(&lock, id, true, None)?;
    fs::write(&control, "echo '1 passed'")?;
    let r = recheck(request.clone()).await?;
    assert!(r.green && r.verdict_id == Applied && r.check_verdict() == Passed);
    fs::write(&control, "echo failure; exit 3")?;
    let r = recheck(request.clone()).await?;
    assert!(!r.green && r.check_verdict() == CheckFailed);
    assert_eq!(r.exit_code, Some(3));
    fs::write(&control, "sleep 30")?;
    request.run_id = Uuid::new_v4().to_string();
    let cancel = request.run_id.clone();
    let r = recheck_locked(
        request,
        &lock,
        Some(id),
        Arc::new(move |e| {
            if matches!(e,TrialEvent::Step(s) if s.starts_with("Check")) {
                assert!(cancel_trial(&cancel));
            }
        }),
    )
    .await?;
    assert!(!r.green && r.check_verdict() == RunStopped && r.exit_code.is_none());
    assert!(!root.join("setup").exists());
    assert_eq!(fs::read_to_string(root.join("a"))?, "new");
    undo_locked(&lock, Some(id))?;
    assert_eq!(fs::read_to_string(root.join("a"))?, "original");
    Ok(())
}

#[tokio::test]
async fn default_managed_worktree_can_run_accept_and_finish() -> Result<()> {
    use crate::services::git_service;
    if std::env::var_os("RW_TEST_HOME").is_none() {
        let home = tempfile::tempdir()?;
        let output = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                std::thread::current().name().unwrap(),
                "--nocapture",
            ])
            .env("RW_TEST_HOME", home.path())
            .env("HOME", home.path())
            .env_remove("RW_STATE_DIR")
            .output()?;
        assert!(
            output.status.success(),
            "{} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return Ok(());
    }
    let project = fixture(true)?;
    let tree = git_service::create_worktree(project.path(), "task", None).await?;
    let root = Path::new(&tree.path);
    assert!(tree.is_managed);
    let home = PathBuf::from(std::env::var_os("HOME").unwrap()).canonicalize()?;
    let parent = home.join(".repo-wizard");
    assert!(root.starts_with(parent.join("worktrees")));
    assert!(state(Some(&home)).is_err());
    assert!(state(Some(&parent)).is_err());
    let legacy = HashMap::from([(root.canonicalize()?, TRUST_NOTICE)]);
    save(&parent.join("trust.json"), &legacy)?;
    assert!(get_folder_trust(root)?);
    let r = run_trial(req(root, EDIT, "echo '1 passed'"), "desktop", |_| {}).await?;
    assert!(bundle_path(&parent.join("state"), &r.run_id)?.exists());
    assert!(r.green);
    assert_eq!(accept_trial(&r.run_id, false, None)?.verdict_id, Applied);
    let lock = TrialLock::acquire(root, "finish")?;
    finish_trial(&lock, &r.run_id)?;
    assert!(reclaim_locked(&lock)?.is_none());
    assert_eq!(fs::read_to_string(root.join("a"))?, "new");
    assert_eq!(fs::read_to_string(project.path().join("a"))?, "original");
    drop(lock);
    git_service::remove_worktree(project.path(), root, true).await?;
    assert_eq!(git_service::list_worktrees(project.path()).await?.len(), 1);
    Ok(())
}
#[tokio::test]
async fn probe_requires_trust_and_uses_an_empty_private_directory() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let project = fixture(false)?;
    let root = project.path();
    let log = root.join("probe-log");
    let script = r#"import sys,json,os,pathlib
p=pathlib.Path.cwd()
pathlib.Path(sys.argv[1]).write_text(str(p))
assert not list(p.iterdir()) and p.stat().st_mode & 0o777 == 0o700
for line in sys.stdin:
    msg=json.loads(line)
    if msg['method']=='session/new':
        assert os.path.samefile(msg['params']['cwd'],p)
    print(json.dumps(dict(jsonrpc='2.0',id=msg['id'],result=dict(protocolVersion=1,sessionId='ok'))),flush=True)
"#;
    let mut cfg = req(root, EDIT, "").config;
    cfg.args = vec!["-c".into(), script.into(), log.display().to_string()];
    let first = acp_service::probe_acp_agent(cfg.clone(), root).await;
    assert!(
        !log.exists(),
        "Untrusted probe launched at {}",
        fs::read_to_string(&log)?
    );
    assert!(first.is_err());
    acknowledge_folder_trust(root)?;
    let probe = acp_service::probe_acp_agent(cfg, root).await?;
    assert!(probe.ok, "{:?}", probe.error);
    let cwd = PathBuf::from(fs::read_to_string(log)?);
    assert!(!cwd.starts_with(root.canonicalize()?));
    assert!(!cwd.exists());
    Ok(())
}

#[tokio::test]
async fn probe_errors_and_model_catalogs_are_safe_to_serialize() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path();
    acknowledge_folder_trust(root)?;
    let script = r#"import sys,json,os
secret=os.environ['RW_SECRET_NONCE']
for line in sys.stdin:
    msg=json.loads(line)
    reply=dict(jsonrpc='2.0',id=msg['id'])
    if sys.argv[1]=='fail':
        reply['error']=dict(code=-1,message=secret+' svn+ssh://user:ProbePass798@host')
    else:
        reply['result']=dict(protocolVersion=1,agentInfo=dict(name=secret,version=secret),
            models=dict(currentModelId=secret,availableModels=[
                dict(modelId='ok',name=secret,description=secret),dict(modelId=secret)]))
    print(json.dumps(reply),flush=True)
"#;
    for scenario in ["fail", "ok", "missing"] {
        let mut cfg = req(root, EDIT, "").config;
        cfg.args = vec!["-c".into(), script.into(), scenario.into()];
        cfg.name = std::env::var("RW_SECRET_NONCE")?;
        if scenario == "missing" {
            cfg.command = root.join(&cfg.name).display().to_string();
        }
        let result = acp_service::probe_acp_agent(cfg, root).await?;
        let json = serde_json::to_string(&result)?;
        assert!(!json.contains("rw-unique-value-49ac") && !json.contains("ProbePass798"));
        assert_eq!(result.ok, scenario == "ok");
        if result.ok {
            assert_eq!(result.models.len(), 1);
            assert_eq!(result.models[0].name, "[redacted]");
            assert_eq!(result.models[0].description.as_deref(), Some("[redacted]"));
            assert!(result.current_model.is_none());
        } else if scenario == "fail" {
            assert!(result.error.unwrap().contains("svn+ssh://[redacted]@host"));
        }
    }
    Ok(())
}

#[tokio::test]
async fn private_paths_are_refused_and_stale_names_are_display_only() -> Result<()> {
    use crate::services::trial_task as tasks;
    if isolated()? {
        return Ok(());
    }
    let secret = std::env::var("RW_SECRET_NONCE")?;
    let d = fixture(false)?;
    let root = d.path();
    let protected = root.join(format!("test_{secret}.py"));
    fs::write(&protected, "old")?;
    for action in [
        "P(n).touch()",
        "P('a').rename(n)",
        "p.write_text('modified')",
        "p.unlink()",
        "p.rename('moved')",
    ] {
        let task = format!("n=os.environ['RW_SECRET_NONCE']; p=P('test_'+n+'.py'); {action}");
        let receipt = run(req(root, &task, "true")).await?;
        assert_eq!(receipt.verdict_id, Refused, "{receipt:?}");
        assert!(receipt.operations.is_empty() && receipt.protected_edits.is_empty());
        assert!(!serde_json::to_string(&receipt)?.contains(&secret));
        assert!(accept_trial(&receipt.run_id, true, None).is_err());
        assert!(!root.join("[redacted]").exists());
    }

    let lock = TrialLock::acquire(root, "test")?;
    let mut q = req(root, "", "true");
    q.config.args[1] = STUB.replace("exec(task.split('\\nThe pinned check failed.')[0])",
        "P('a').write_text(os.environ['RW_SECRET_NONCE']) if 'body' in task else P(os.environ['RW_SECRET_NONCE']).touch()");
    let t = tasks::open_locked(&lock, None, true)?;
    q.prompt = "file".into();
    let refused =
        tasks::task_run_step(&lock, &t.id, t.generation, q.clone(), Arc::new(|_| {})).await?;
    assert_eq!(refused.receipt.verdict_id, Refused);
    assert!(refused.task.pointer.is_none());
    q.prompt = "body".into();
    let next =
        tasks::task_run_step(&lock, &t.id, refused.task.generation, q, Arc::new(|_| {})).await?;
    fs::write(&protected, "external")?;
    let (view, delta) =
        tasks::review_locked(&lock, &next.task, next.task.pointer.as_deref().unwrap())?;
    assert_eq!(view.receipt.verdict_id, Stale);
    assert_eq!(view.stale_paths, ["[redacted]"]);
    assert_eq!(view.files[0].after.as_deref(), Some("[redacted]"));
    assert!(!serde_json::to_string(&(view, delta, next))?.contains(&secret));
    let mut dirs = vec![state(None)?];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let p = entry?.path();
            if p.is_dir() {
                dirs.push(p);
            } else if p.extension().is_some_and(|ext| ext == "json") {
                assert!(!fs::read_to_string(&p)?.contains(&secret), "{p:?}");
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn neutral_check_value_is_evidence_but_never_displayed_or_saved() -> Result<()> {
    if isolated()? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path();
    acknowledge_folder_trust(root)?;
    let q = req(root, EDIT, r#"printf "12 pa"; sleep 0.1; printf "ssed\n""#);
    let streamed = Arc::new(Mutex::new(String::new()));
    let output = streamed.clone();
    let receipt = run_trial(q, "test", move |e| {
        if let TrialEvent::Check(s) = e {
            output.lock().unwrap().push_str(&s);
        }
    })
    .await?;
    assert_eq!(receipt.tests_run, Some(12));
    assert_eq!(receipt.check_output, "[redacted]");
    assert_eq!(*streamed.lock().unwrap(), "[redacted]\n");
    let saved = fs::read_to_string(bundle_path(&state(None)?, &receipt.run_id)?)?;
    assert!(!saved.contains("12 passed"));
    Ok(())
}

#[tokio::test]
async fn tool_credentials_never_reach_events_receipts_or_state() -> Result<()> {
    const HIDDEN: [&str; 5] = [
        "IndexPass77Q",
        "NodeValueQ3344",
        "RegistryPass88Z",
        "GitValueQ8812",
        "UrlOnlyPass55",
    ];
    if isolated_with(&[
        (
            "UV_INDEX_URL",
            "https://fixture:IndexPass77Q@index.invalid/simple",
        ),
        ("NODE_FIXTURE", "NodeValueQ3344"),
        (
            "CARGO_REGISTRIES_LOCAL_INDEX",
            "sparse+https://ci:RegistryPass88Z@crates.invalid/index/",
        ),
        ("GIT_FIXTURE_VALUE", "GitValueQ8812"),
        ("GIT_AUTHOR_NAME", "j"),
        ("GIT_COMMITTER_NAME", "j"),
    ])? {
        return Ok(());
    }
    let d = fixture(false)?;
    let root = d.path();
    acknowledge_folder_trust(root)?;
    // The agent prints each value whole, cut in two and one byte at a time.
    // Agents and checks run without the harness's GIT_ variables, so that
    // value is spelled out. Neither it nor the last password, which exists
    // in no variable, appears whole in the instruction or the check command:
    // both are stored as written.
    let task = r#"def say(text):
    send(dict(method="session/update",params=dict(update=dict(sessionUpdate="agent_message_chunk",content=dict(type="text",text=text)))))
assert "GIT_FIXTURE_VALUE" not in os.environ
spelled=["GitValue"+"Q8812","https://deploy:UrlOnly"+"Pass55@host.invalid/repo.git"]
for value in [os.environ[n] for n in ("UV_INDEX_URL","NODE_FIXTURE","CARGO_REGISTRIES_LOCAL_INDEX")]+spelled:
    say("just "+value+" adjusted\n")
    say("just "+value[:9]); say(value[9:]+" adjusted\n")
    for byte in "just "+value+" adjusted\n": say(byte)
P('a').write_text('new')"#;
    let check = r#"printf 'just %s' "$UV_INDEX_URL" | cut -c1-24 | tr -d '\n'; sleep 0.05
printf '%s adjusted\n' "$UV_INDEX_URL" | cut -c20-
printf '%s|%s|GitValue' "$NODE_FIXTURE" "$CARGO_REGISTRIES_LOCAL_INDEX"; printf 'Q8812\n'
printf 'fetch https://deploy:UrlOnly'; sleep 0.05; printf 'Pass55@host.invalid/repo.git just adjusted\n'
echo '1 passed'"#;
    let seen = Arc::new(Mutex::new((String::new(), String::new(), String::new())));
    let sink = seen.clone();
    let receipt = run_trial(req(root, task, check), "test", move |event| {
        let mut seen = sink.lock().unwrap();
        seen.0.push_str(&serde_json::to_string(&event).unwrap());
        match event {
            TrialEvent::Agent(AcpStreamEvent::TextDelta(text)) => seen.1.push_str(&text),
            TrialEvent::Check(text) => seen.2.push_str(&text),
            _ => {}
        }
    })
    .await?;
    let (events, said, checked) = seen.lock().unwrap().clone();
    assert_eq!(receipt.verdict_id, Passed, "{receipt:?}\n{events}");
    assert_eq!(receipt.tests_run, Some(1));
    let saved = serde_json::to_string(&receipt)?;
    for hidden in HIDDEN {
        assert!(!events.contains(hidden), "{hidden} in events");
        assert!(!saved.contains(hidden), "{hidden} in receipt");
    }
    // A one-byte author name must not blank every "j" around the values.
    assert_eq!(said.matches("just ").count(), 15, "{said}");
    assert_eq!(said.matches(" adjusted\n").count(), 15, "{said}");
    assert_eq!(
        said.matches("just https://[redacted]@host.invalid/repo.git adjusted\n")
            .count(),
        3,
        "{said}"
    );
    for output in [&checked, &receipt.check_output] {
        assert!(
            output.contains("fetch https://[redacted]@host.invalid/repo.git just adjusted"),
            "{output}"
        );
        assert!(
            output.contains("[redacted]|[redacted]|[redacted]"),
            "{output}"
        );
        assert!(output.contains("1 passed"), "{output}");
    }
    let mut pending = vec![state(None)?];
    let mut files = 0;
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.is_dir() {
                pending.push(path);
            } else if path.is_file() {
                let text = String::from_utf8_lossy(&fs::read(&path)?).into_owned();
                for hidden in HIDDEN {
                    assert!(!text.contains(hidden), "{hidden} in {path:?}");
                }
                files += 1;
            }
        }
    }
    assert!(files > 0);
    Ok(())
}
