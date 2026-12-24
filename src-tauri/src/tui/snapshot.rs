use super::{
    app::*,
    demo,
    engine::LiveEngine,
    theme::{Depth, Theme},
    ui, TuiArgs,
};
use anyhow::{Context, Result};
use crossterm::event::{KeyCode, KeyEvent};
use ratatui::{
    backend::TestBackend,
    style::{Color, Modifier},
    Terminal,
};
use serde_json::{json, Value};
use std::process::ExitCode;
use unicode_width::UnicodeWidthStr;

fn color(c: Color) -> Option<String> {
    if let Color::Rgb(r, g, b) = c {
        Some(format!("#{r:02x}{g:02x}{b:02x}"))
    } else {
        None
    }
}

fn facts(app: &App) -> Value {
    let t = &app.turn;
    let r = t.result.as_ref();
    let (added, removed) = t.totals();
    let packed = if r.is_some_and(|r| !r.operations.is_empty()) {
        demo::EDIT_FILES
            .iter()
            .map(|p| json!({"path":p,"mode":"full"}))
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let exit = r.and_then(|r| r.exit_code);
    json!({"agent":app.agent,"agent_replayed":app.demo,"files_read":packed.len(),"packed":packed,
        "files_changed":t.files.len(),"added":added,"removed":removed,"turns":r.map_or(0,|r|r.tries),"max_turns":r.map(|r|r.max_tries),
        "check":{"command":app.folder.command,"executed":exit.is_some(),"exit_code":exit},
        "verdict_id":r.map(|r|r.check_verdict()), "tests_run":r.and_then(|r|r.tests_run),
        "diff_sha256":r.map(|r|&r.diff_sha256),"operations":r.map(|r|&r.operations),
        "protected_edits":r.map(|r|&r.protected_edits),
        "evidence_class":r.map(|r|r.evidence_class),"check_source":r.map(|r|&r.check_source),
        "env":r.map(|r|r.env), "setup_command":r.and_then(|r|r.setup_command.as_ref())})
}

fn screen(app: &App) -> String {
    if let Some(view) = app.overlay {
        return format!("{view:?}").to_lowercase();
    }
    if app.busy() {
        return "running".into();
    }
    let t = &app.turn;
    if t.applied() {
        "applied"
    } else if let Some(r) = &t.result {
        if r.green {
            "ready"
        } else {
            "result"
        }
    } else {
        "draft"
    }
    .into()
}

fn render(app: &App, theme: &Theme, (cols, rows): (u16, u16)) -> Result<Value> {
    let mut terminal = Terminal::new(TestBackend::new(cols, rows))?;
    terminal.draw(|f| ui::draw(f, app, theme))?;
    let buffer = terminal.backend().buffer();
    let mut lines = vec![];
    let mut styled = vec![];
    for y in 0..rows {
        let mut runs = vec![];
        let mut line = String::new();
        let mut x = 0;
        while x < cols {
            let start = x;
            let cell = &buffer[(x, y)];
            let mut text = String::new();
            while x < cols && buffer[(x, y)].style() == cell.style() {
                let symbol = buffer[(x, y)].symbol();
                text.push_str(symbol);
                x += symbol.width().max(1) as u16;
            }
            line.push_str(&text);
            let modifier = cell.modifier;
            runs.push(json!({"x":start,"text":text,"fg":color(cell.fg),"bg":color(cell.bg).filter(|s|s!="#111018"),
                "bold":modifier.contains(Modifier::BOLD),"dim":modifier.contains(Modifier::DIM),
                "reverse":modifier.contains(Modifier::REVERSED),"underline":modifier.contains(Modifier::UNDERLINED)}));
        }
        lines.push(line);
        styled.push(json!({"y":y,"runs":runs}));
    }
    Ok(
        json!({"schema":"rw.tui.snapshot/1","rw_version":env!("CARGO_PKG_VERSION"),"size":{"cols":cols,"rows":rows},
        "screen":screen(app),"sample":true,"color":match theme.depth {Depth::Rgb=>"truecolor",Depth::Indexed=>"256",Depth::Ansi=>"16",Depth::Mono=>"never"},"background":"#111018","run":facts(app),"rows":styled,"text":lines}),
    )
}

async fn press(app: &mut App, engine: &mut LiveEngine, key: KeyCode) -> Result<()> {
    if let Some(effect) = app.key(KeyEvent::from(key)) {
        engine.execute(app, effect)?;
    }
    while app.busy() {
        let message = engine.rx.recv().await.context("Run stopped")?;
        engine.receive(app, message);
    }
    Ok(())
}

async fn command(app: &mut App, engine: &mut LiveEngine, cmd: &str) -> Result<()> {
    app.turn.goal.insert(cmd);
    press(app, engine, KeyCode::Enter).await
}
async fn drive(app: &mut App, engine: &mut LiveEngine, until: &str) -> Result<Vec<Value>> {
    let mut records = vec![];
    if until == "draft" {
        return Ok(records);
    }
    let count = if matches!(until, "steps3" | "diff" | "files" | "applied" | "done") {
        3
    } else {
        1
    };
    for (i, goal) in demo::GOALS.iter().take(count).enumerate() {
        if i > 0 {
            app.turn.goal.insert(goal);
        }
        press(app, engine, KeyCode::Enter).await?;
        if screen(app) != "ready" {
            return Ok(records);
        }
        let (view, delta) = repo_wizard::services::trial_task::review_locked(
            engine.lock(),
            &app.task,
            &app.task.current().context("Missing sample step.")?.id,
        )?;
        records.push(json!({"ask":goal,"run":facts(app),"receipt":view.receipt,"files":view.files,"delta":delta}));
    }
    match until {
        "applied" | "done" => {
            command(app, engine, "/accept").await?;
            press(app, engine, KeyCode::Char('y')).await?;
        }
        "diff" => command(app, engine, "/diff").await?,
        "files" => command(app, engine, "/files").await?,
        "help" => command(app, engine, "/help").await?,
        _ => (),
    }
    Ok(records)
}
pub async fn export(
    app: &mut App,
    engine: &mut LiveEngine,
    args: &TuiArgs,
    size: (u16, u16),
) -> Result<ExitCode> {
    let records = drive(app, engine, &args.until).await?;
    let mut frame = render(app, &args.theme, size)?;
    if records.len() == 3 {
        if args.until == "steps3" {
            frame["screen"] = json!("steps3");
        }
        frame["steps"] = json!(records);
    }
    println!("{frame}");
    Ok(
        if frame["screen"] == args.until || args.until == "done" && app.turn.applied() {
            ExitCode::SUCCESS
        } else {
            3.into()
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::parse;
    use crossterm::event::{KeyCode::*, KeyModifiers};
    use repo_wizard::services::{
        trial_check::{
            verdict_sentence, CheckClass, VerdictContext,
            VerdictId::{self, *},
        },
        trial_engine::TrialReceipt,
        trial_lock::FolderLock,
    };
    use std::{env, fs, path::Path, process::Command};

    const RECORD: &str = include_str!("../../../samples/shop-app/run.json");
    const SIZES: [(u16, u16); 5] = [(60, 16), (80, 20), (80, 24), (100, 28), (120, 34)];
    fn sample() -> Result<(LiveEngine, App)> {
        let args = parse(["--demo"].into_iter().map(String::from), true)?.unwrap();
        LiveEngine::init(&args)
    }
    fn theme() -> Theme {
        Theme {
            depth: Depth::Rgb,
            ascii: false,
        }
    }
    fn skip() -> bool {
        let absent = !demo::available("node") || !demo::available("npm");
        assert!(
            !absent || env::var_os("CI").is_none(),
            "node and npm required in CI"
        );
        absent
    }
    async fn ready() -> Result<(LiveEngine, App)> {
        let (mut engine, mut app) = sample()?;
        drive(&mut app, &mut engine, "ready").await?;
        assert_eq!(
            screen(&app),
            "ready",
            "{} {:?}",
            app.turn.notice,
            app.turn.result
        );
        Ok((engine, app))
    }
    fn original(app: &App) -> Result<()> {
        for (path, text) in demo::FILES {
            assert_eq!(fs::read_to_string(app.folder.root.join(path))?, *text);
        }
        Ok(())
    }
    fn text(frame: &Value) -> String {
        frame["text"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().trim_end().to_owned() + "\n")
            .collect()
    }
    #[tokio::test]
    async fn sample_checks_in_a_copy_and_applies_and_restores_both_files() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = ready().await?;
        assert_eq!(facts(&app), serde_json::from_str::<Value>(RECORD)?);
        original(&app)?;
        let baseline = Command::new("npm")
            .arg("test")
            .current_dir(&app.folder.root)
            .output()?;
        assert!(!baseline.status.success());
        assert!(String::from_utf8_lossy(&baseline.stdout).contains("orders over $100 get 10% off"));
        press(&mut app, &mut engine, Tab).await?;
        assert_eq!(app.overlay, Some(Overlay::Diff));
        press(&mut app, &mut engine, Esc).await?;
        command(&mut app, &mut engine, "/check").await?;
        assert_eq!(facts(&app), serde_json::from_str::<Value>(RECORD)?);
        assert_eq!(app.task.steps.len(), 1);
        command(&mut app, &mut engine, "/accept").await?;
        press(&mut app, &mut engine, Char('y')).await?;
        assert!(app.turn.applied());
        for file in demo::EDIT_FILES {
            assert!(
                fs::read_to_string(app.folder.root.join(file))?.contains("discountFor(subtotal)")
            );
        }
        command(&mut app, &mut engine, "/undo").await?;
        press(&mut app, &mut engine, Char('y')).await?;
        original(&app)?;
        assert!(app.task.writes[0].undone_at.is_some());
        engine.close(&mut app).await
    }
    #[tokio::test]
    async fn real_three_step_sample_branches_and_rejects_drift() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = sample()?;
        let steps = drive(&mut app, &mut engine, "steps3").await?;
        assert_eq!(steps.len(), 3, "{}", app.turn.notice);
        let recording: Value =
            serde_json::from_str(include_str!("../../../samples/shop-app/demo_task.json"))?;
        for (i, step) in steps.iter().enumerate() {
            assert_eq!(recording["steps"][i]["run"], step["run"]);
            assert_eq!(recording["steps"][i]["ask"], step["ask"]);
            assert_eq!(recording["steps"][i]["files"], step["files"]);
            assert_eq!(recording["steps"][i]["delta"], step["delta"]);
            let r = &step["receipt"];
            assert_eq!(r["tests_run"], 5 + i * 2);
            assert_eq!(r["verdict_id"], "passed");
            assert_eq!(r["protected_edits"], json!([]));
            assert_eq!(r["operations"].as_array().unwrap().len(), 2 + i);
            assert_eq!(step["delta"].as_array().unwrap().len(), 2);
            assert_eq!(r["check_command"], "npm test");
        }
        original(&app)?;
        for size in SIZES {
            let frame = render(&app, &theme(), size)?;
            assert_eq!(frame["color"], "truecolor");
            assert!(text(&frame).contains("The check passed in a fresh copy."));
        }
        for name in ["/back", "/redo", "/use 2"] {
            command(&mut app, &mut engine, name).await?;
        }
        app.turn.goal.insert(demo::GOALS[2]);
        press(&mut app, &mut engine, Enter).await?;
        assert_eq!(app.task.current().unwrap().ordinal, 4);
        assert!(app.task.redo.is_empty());
        command(&mut app, &mut engine, "/accept").await?;
        fs::write(app.folder.root.join("drift.txt"), "outside")?;
        assert!(press(&mut app, &mut engine, Char('y')).await.is_err());
        assert_eq!(app.turn.result.as_ref().unwrap().verdict_id, Stale);
        original(&app)?;
        engine.close(&mut app).await
    }
    #[tokio::test]
    async fn confirmation_needs_a_fresh_key_and_paste_never_executes() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = ready().await?;
        for paste in ["/accept\ny\n", "/accept"] {
            app.paste(paste);
            press(&mut app, &mut engine, Enter).await?;
            assert!(app.confirm.is_none());
            assert_eq!(app.turn.goal.text, paste);
            app.turn.goal = Goal::default();
        }
        for key in [Enter, Char('n'), Esc] {
            command(&mut app, &mut engine, "/accept").await?;
            let mut repeat = KeyEvent::from(Char('y'));
            repeat.kind = crossterm::event::KeyEventKind::Repeat;
            assert_eq!(app.key(repeat), None);
            app.paste("y");
            assert!(app.confirm.is_some());
            press(&mut app, &mut engine, key).await?;
            assert!(app.confirm.is_none());
            original(&app)?;
        }
        Ok(())
    }
    #[test]
    fn prompt_accepts_shortcuts_as_text_and_preserves_unknown_commands() -> Result<()> {
        let (_engine, mut app) = sample()?;
        app.turn = Turn::default();
        for c in "dfuqatcey?".chars() {
            assert_eq!(app.key(Char(c).into()), None);
        }
        assert_eq!(
            app.key(KeyEvent::new(Char('j'), KeyModifiers::CONTROL)),
            None
        );
        assert_eq!(app.key(KeyEvent::new(Enter, KeyModifiers::SHIFT)), None);
        app.paste("q\n/quit");
        assert_eq!(app.turn.goal.text, "dfuqatcey?\n\nq\n/quit");
        assert_eq!(app.key(Enter.into()), Some(Effect::Run));
        app.turn = Turn::default();
        for c in "/foo".chars() {
            app.key(Char(c).into());
        }
        assert_eq!(app.key(Enter.into()), None);
        assert_eq!(app.turn.notice, "Unknown command /foo. Type /help.");
        assert_eq!(app.turn.goal.text, "/foo");
        app.key(Esc.into());
        for c in "/sh".chars() {
            app.key(Char(c).into());
        }
        app.key(Tab.into());
        assert_eq!(app.key(Enter.into()), Some(Effect::Shell));
        Ok(())
    }
    #[test]
    fn cursor_tracks_graphemes_and_small_screens_show_only_resize_notice() -> Result<()> {
        let (_engine, mut app) = sample()?;
        app.turn = Turn::default();
        app.paste("你好👩‍💻e\u{301}");
        app.key(Left.into());
        let frame = render(&app, &theme(), (60, 16))?;
        let line = frame["text"][12].as_str().unwrap();
        assert_eq!(line.split_once('█').unwrap().0.width(), 10, "{line}");
        app.key(Backspace.into());
        assert_eq!(app.turn.goal.text, "你好e\u{301}");
        for size in [(59, 16), (80, 15)] {
            let frame = render(&app, &theme(), size)?;
            assert_eq!(text(&frame).trim(), "Resize to at least 60 x 16.");
        }
        Ok(())
    }
    #[test]
    fn session_owns_the_folder_even_at_the_prompt() -> Result<()> {
        let (engine, app) = sample()?;
        for surface in ["Desktop", "rw run", "rw tui"] {
            let err = FolderLock::acquire(&app.folder.root, surface).unwrap_err();
            assert!(err.to_string().contains("rw tui, pid"));
        }
        drop(engine);
        Ok(())
    }
    fn set_verdict(r: &mut TrialReceipt, id: VerdictId) {
        r.verdict_id = id;
        r.green = matches!(id, Passed | Applied);
        r.prior_verdict = (id == Applied).then_some(Passed);
        r.protected_edits = if id == PassedProtected {
            vec!["tests/auth.js".into()]
        } else {
            vec![]
        };
        r.stale_paths = if id == Stale {
            vec!["src/cart.js".into()]
        } else {
            vec![]
        };
        r.evidence_class = if id == NonTestCheck {
            CheckClass::TypeCheck
        } else {
            CheckClass::Tests
        };
        r.reason = match id {
            Refused => Some("Unsafe symlink.".into()),
            RunStopped => Some("Cancelled.".into()),
            CheckNotRun => Some("Setup failed.".into()),
            _ => None,
        };
        r.refused_reason = if id == Refused {
            r.reason.clone()
        } else {
            None
        };
        if id == CheckFailed {
            r.check_output = "Assertion failed.\nExpected 1200.".into();
            r.exit_code = Some(1);
        }
        if id == NotChecked {
            r.check_command = None;
            r.exit_code = None;
            r.tests_run = None;
            r.evidence_class = CheckClass::None;
        }
        r.verdict_sentence = verdict_sentence(
            id,
            VerdictContext {
                reason: r.reason.as_deref().unwrap_or_default(),
                protected: &r.protected_edits,
                stale: &r.stale_paths,
                count: r.operations.len(),
                class: r.evidence_class,
                partial: false,
            },
        );
    }
    #[tokio::test]
    async fn protected_paths_fit_the_smallest_sheet_and_longer_lists_point_to_output() -> Result<()>
    {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = ready().await?;
        let paths = [
            "checkout", "coupons", "currency", "discount", "payment", "receipts", "returns",
            "shipping",
        ]
        .map(|name| format!("tests/test_{name}_integration.py"));
        let r = app.turn.result.as_mut().unwrap();
        set_verdict(r, PassedProtected);
        r.protected_edits = paths.to_vec();
        r.verdict_sentence = verdict_sentence(
            PassedProtected,
            VerdictContext {
                protected: &r.protected_edits,
                ..Default::default()
            },
        );
        let sentence = r.verdict_sentence.clone();
        let sheet = text(&render(&app, &theme(), (60, 16))?);
        let flat = sheet.split_whitespace().collect::<String>();
        for path in &paths {
            assert!(flat.contains(path), "{sheet}");
        }
        assert!(flat.contains(&sentence.replace(' ', "")), "{sheet}");
        assert!(sheet.contains("/accept anyway"), "{sheet}");

        let r = app.turn.result.as_mut().unwrap();
        r.protected_edits
            .push(format!("tests/{}_last.py", "界".repeat(80)));
        r.verdict_sentence = verdict_sentence(
            PassedProtected,
            VerdictContext {
                protected: &r.protected_edits,
                ..Default::default()
            },
        );
        let sheet = text(&render(&app, &theme(), (60, 16))?);
        assert!(
            sheet.contains("/output for the full verdict") && sheet.contains("/accept anyway"),
            "{sheet}"
        );
        command(&mut app, &mut engine, "/accept anyway").await?;
        let confirm = text(&render(&app, &theme(), (60, 16))?);
        assert!(
            confirm.contains("Esc then /output") && confirm.contains("y confirm"),
            "{confirm}"
        );
        press(&mut app, &mut engine, Enter).await?;
        assert!(app.confirm.is_none());
        command(&mut app, &mut engine, "/output").await?;
        let output = text(&render(&app, &theme(), (60, 16))?);
        assert!(
            output
                .split_whitespace()
                .collect::<String>()
                .contains("_last.py."),
            "{output}"
        );
        Ok(())
    }
    #[tokio::test]
    async fn all_verdict_sentences_and_actions_fit_without_false_green() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (_engine, mut app) = ready().await?;
        let base = app.turn.result.clone().unwrap();
        for id in [
            Passed,
            PassedProtected,
            NoTestsRan,
            NonTestCheck,
            NotChecked,
            CheckFailed,
            CheckNotRun,
            Stale,
            NoChange,
            RunStopped,
            Refused,
            Applied,
        ] {
            let mut r = base.clone();
            set_verdict(&mut r, id);
            let sentence = r.verdict_sentence.clone();
            app.turn.result = Some(r);
            for size in SIZES {
                let frame = render(&app, &theme(), size)?;
                let plain = text(&frame);
                let flat = plain
                    .replace('│', " ")
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                assert!(flat.contains(&sentence), "{id:?} {size:?}\n{plain}");
                assert_eq!(
                    frame.to_string().contains("#6fdca6"),
                    matches!(id, Passed | Applied),
                    "{id:?}"
                );
                assert!(plain.contains(ui::hints(&app)));
                assert_eq!(plain.contains("/accept"), app.turn.pending());
                if id == Refused {
                    assert!(!plain.contains("Accept"));
                }
            }
        }
        let r = app.turn.result.as_mut().unwrap();
        r.green = false;
        r.prior_verdict = Some(NoTestsRan);
        assert!(!render(&app, &theme(), (60, 16))?
            .to_string()
            .contains("#6fdca6"));
        Ok(())
    }
    #[tokio::test]
    async fn inert_output_and_bounded_history() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (_engine, mut app) = ready().await?;
        let bad = "a\x1b]52;c;danger\x07\x1b[2J\u{202e}b";
        app.project = bad.into();
        let mut step = app.task.steps[0].clone();
        step.ask = bad.into();
        app.task.steps = vec![step; 51];
        let mut out = vec![];
        crate::tui::ledger(&app, &theme(), &mut out)?;
        let safe = String::from_utf8(out)?;
        assert_eq!(safe.lines().count(), 51);
        assert!(!safe.contains(['\x1b', '\u{202e}']) && !safe.contains("danger"));
        Ok(())
    }
    #[tokio::test]
    async fn golden_frames() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = sample()?;
        let empty = app.task.clone();
        drive(&mut app, &mut engine, "steps3").await?;
        let full = app.task.clone();
        let base = app.turn.result.clone().unwrap();
        for name in [
            "draft",
            "running",
            "unchecked",
            "checkfailed",
            "diff",
            "preview",
            "steps3",
            "ready",
            "slash",
            "applied",
        ] {
            app.overlay = None;
            app.task = full.clone();
            app.preview = None;
            app.turn.run_id = None;
            app.turn.result = Some(base.clone());
            app.turn.goal = Goal::default();
            match name {
                "draft" | "slash" => {
                    app.task = empty.clone();
                    app.turn.result = None;
                    app.turn
                        .goal
                        .insert(if name == "slash" { "/" } else { demo::GOAL });
                }
                "running" => {
                    app.turn.run_id = Some("active".into());
                    app.turn.elapsed = 14;
                    app.turn.step = "Agent attempt 1.".into();
                    app.turn.prompt = "Update the cart".into();
                }
                "unchecked" => set_verdict(app.turn.result.as_mut().unwrap(), NotChecked),
                "checkfailed" => set_verdict(app.turn.result.as_mut().unwrap(), CheckFailed),
                "ready" => {
                    engine.execute(&mut app, Effect::Preview(-1))?;
                    engine.execute(&mut app, Effect::Preview(-1))?;
                    app.task.steps.truncate(1);
                    app.task.pointer = Some(app.task.steps[0].id.clone());
                    app.preview = None;
                }
                "applied" => {
                    engine.execute(&mut app, Effect::Preview(0))?;
                    command(&mut app, &mut engine, "/accept").await?;
                    press(&mut app, &mut engine, Char('y')).await?;
                    app.task.writes.last_mut().unwrap().at = 0;
                }
                "diff" => {
                    app.open(Overlay::Diff);
                    app.file = 1;
                }
                "preview" => engine.execute(&mut app, Effect::Preview(-1))?,
                "steps3" => engine.execute(&mut app, Effect::Preview(0))?,
                _ => (),
            }
            for size in SIZES {
                let frame = render(&app, &theme(), size)?;
                let rows = frame["text"].as_array().unwrap();
                assert_eq!(rows.len(), usize::from(size.1));
                for (i, row) in rows.iter().enumerate() {
                    let line = row.as_str().unwrap();
                    assert_eq!(line.width(), usize::from(size.0));
                    assert_eq!(
                        line,
                        frame["rows"][i]["runs"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|span| span["text"].as_str().unwrap())
                            .collect::<String>()
                    );
                }
                let plain = text(&frame);
                let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join(format!("src/tui/golden/{}-{}x{}.txt", name, size.0, size.1));
                if env::var_os("RW_UPDATE_GOLDENS").is_some() {
                    fs::write(&path, &plain)?;
                }
                assert_eq!(plain, fs::read_to_string(&path)?, "{}", path.display());
            }
            app.turn.notice.clear();
        }
        Ok(())
    }
}
