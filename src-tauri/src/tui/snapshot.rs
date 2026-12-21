use super::{
    app::*,
    engine::{Engine, LiveEngine},
    theme::Theme,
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
    let o = &t.outcome;
    let (added, removed) = o.totals();
    let packed = t
        .packed
        .iter()
        .map(|f| json!({"path":f.path,"mode":f.mode}))
        .collect::<Vec<_>>();
    json!({"agent":app.agent,"agent_replayed":app.demo,"files_read":packed.len(),"packed":packed,
        "files_changed":o.files.len(),"added":added,"removed":removed,"turns":o.turns,"max_turns":app.max_turns,
        "check":{"command":app.folder.command,"executed":o.check.is_some(),"exit_code":o.check.as_ref().and_then(|v|v.code())}})
}

fn screen(app: &App) -> String {
    match app.overlay {
        Some(view) => format!("{view:?}"),
        None => format!("{:?}", app.turn.phase),
    }
    .to_lowercase()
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
        "screen":screen(app),"sample":true,"color":"truecolor","background":"#111018","run":facts(app),"rows":styled,"text":lines}),
    )
}

async fn press(app: &mut App, engine: &mut LiveEngine, key: KeyCode) -> Result<()> {
    if let Some(effect) = app.key(KeyEvent::from(key)) {
        engine.execute(app, effect).await?;
    }
    while app.busy() {
        let message = engine.rx.recv().await.context("Run stopped")?;
        engine.receive(app, message).await;
    }
    Ok(())
}

async fn drive(app: &mut App, engine: &mut LiveEngine, until: &str) -> Result<()> {
    if until == "draft" {
        return Ok(());
    }
    press(app, engine, KeyCode::Enter).await?;
    if app.turn.phase == Phase::Ready {
        match until {
            "applied" | "done" => {
                press(app, engine, KeyCode::Enter).await?;
                if until == "done" {
                    press(app, engine, KeyCode::Enter).await?;
                }
            }
            "diff" => {
                press(app, engine, KeyCode::Char('d')).await?;
                press(app, engine, KeyCode::Tab).await?;
            }
            "files" => press(app, engine, KeyCode::Char('f')).await?,
            "help" => press(app, engine, KeyCode::Char('?')).await?,
            _ => (),
        }
    }
    Ok(())
}

pub async fn export(
    app: &mut App,
    engine: &mut LiveEngine,
    args: &TuiArgs,
    size: (u16, u16),
) -> Result<ExitCode> {
    if let Err(err) = drive(app, engine, &args.until).await {
        eprintln!("{err}");
        app.turn.phase = Phase::Failed;
    }
    // Host-specific errors and diagnostics never belong in a portable frame.
    if app.turn.phase == Phase::Failed {
        app.turn.notice = "Sample run failed.".into();
    }
    app.turn.outcome.diagnostic.clear();
    let frame = render(app, &args.theme, size)?;
    println!("{frame}");
    Ok(if frame["screen"] == args.until {
        ExitCode::SUCCESS
    } else {
        3.into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::{demo, diff, engine::Executed, parse};
    use repo_wizard::{
        services::{harness_service, review_service as review},
        types::{HarnessFile, HarnessFileMode},
    };
    use std::{env, fs, path::Path};

    const RECORD: &str = include_str!("../../../samples/shop-app/run.json");
    fn args() -> TuiArgs {
        parse(
            ["--demo", "--snapshot-json", "100x28"]
                .into_iter()
                .map(String::from),
            false,
        )
        .unwrap()
        .unwrap()
    }
    fn skip() -> bool {
        let missing = !demo::available("node");
        assert!(
            !missing || env::var_os("CI").is_none(),
            "node required in CI"
        );
        missing
    }
    #[tokio::test]
    async fn sample_reply_parses_and_passes() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = LiveEngine::init(&args()).await?;
        let root = app.folder.root.clone();
        let baseline = harness_service::run_verify_command(&root, "npm test", 30).await?;
        assert!(!baseline.passed && baseline.raw_output.contains("orders over $100 get 10% off"));
        drive(&mut app, &mut engine, "ready").await?;
        assert_eq!(app.turn.phase, Phase::Ready, "{}", app.turn.notice);
        assert_eq!(app.turn.outcome.totals(), (6, 1));
        assert_eq!(
            app.turn
                .outcome
                .files
                .iter()
                .map(|s| s.path.as_str())
                .collect::<Vec<_>>(),
            ["src/discounts.js", "src/cart.js"]
        );
        assert_eq!(
            facts(&app)["check"],
            json!({"command":"npm test","executed":true,"exit_code":0})
        );
        let original = || {
            for (file, text) in demo::FILES {
                assert_eq!(fs::read_to_string(root.join(file)).unwrap(), *text);
            }
        };
        original();
        press(&mut app, &mut engine, KeyCode::Enter).await?;
        assert_eq!(app.turn.phase, Phase::Applied);
        assert!(fs::read_to_string(root.join("src/cart.js"))?.contains("discountFor(subtotal)"));
        press(&mut app, &mut engine, KeyCode::Char('c')).await?;
        assert!(app.turn.outcome.passed() && app.turn.outcome.rechecked);
        press(&mut app, &mut engine, KeyCode::Char('u')).await?;
        original();
        engine.close(&mut app).await
    }
    #[tokio::test]
    async fn sample_run_record_is_current() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = LiveEngine::init(&args()).await?;
        drive(&mut app, &mut engine, "ready").await?;
        assert_eq!(facts(&app), serde_json::from_str::<Value>(RECORD)?);
        engine.close(&mut app).await
    }
    #[tokio::test]
    async fn snapshot_is_deterministic() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let mut frames = vec![];
        for _ in 0..2 {
            let args = args();
            let (mut engine, mut app) = LiveEngine::init(&args).await?;
            drive(&mut app, &mut engine, "ready").await?;
            let frame = render(&app, &args.theme, (100, 28))?;
            assert_eq!(frame["screen"], "ready");
            for path in [
                Some(env::temp_dir()),
                env::var_os("HOME").map(Into::into),
                env::var_os("PATH").map(Into::into),
            ]
            .into_iter()
            .flatten()
            {
                assert!(!frame.to_string().contains(path.to_string_lossy().as_ref()));
            }
            frames.push(frame);
            engine.close(&mut app).await?;
        }
        assert_eq!(frames[0], frames[1]);
        Ok(())
    }

    async fn fixture() -> Result<(LiveEngine, App)> {
        let (engine, mut app) = LiveEngine::init(&args()).await?;
        app.missing_node = false;
        let turn = &mut app.turn;
        app.folder.command = Some("npm test".into());
        let ops = review::process_markdown_changes(
            include_str!("../../../samples/shop-app/change.md"),
            app.folder.root.to_str().unwrap(),
        )
        .await?;
        let stage = review::stage_operations(&app.folder.root, &ops).await?;
        turn.outcome.files = stage
            .files()
            .map(|(p, a, b)| diff::compare(p, a, b))
            .collect();
        review::release_staged(&stage).await?;
        turn.packed = serde_json::from_str::<Value>(RECORD)?["packed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| HarnessFile {
                path: v["path"].as_str().unwrap().into(),
                mode: HarnessFileMode::Full,
                tokens: 0,
                score: 0.0,
            })
            .collect();
        turn.step = 1;
        turn.elapsed = 14;
        turn.outcome.turns = 1;
        Ok((engine, app))
    }

    fn earlier() -> Receipt {
        Receipt {
            title: "Free shipping over $50".into(),
            goal: String::new(),
            files: 1,
            added: 4,
            removed: 0,
            command: Some("npm test".into()),
            check: Kept::Passed,
        }
    }

    #[tokio::test]
    async fn executed_cannot_be_forged() -> Result<()> {
        let (_engine, mut app) = fixture().await?;
        app.receipts.push(earlier());
        for phase in [Phase::Unchecked, Phase::Ready] {
            app.turn.phase = phase;
            let frame = render(&app, &args().theme, (100, 28))?;
            assert_eq!(frame["run"]["check"]["executed"], false);
            let text = frame.to_string();
            assert!(
                !text.contains("#6fdca6")
                    && !text.contains("Check passed")
                    && !text.contains("passed your check")
            );
        }
        app.turn.phase = Phase::Done;
        app.turn.outcome.check = Some(Executed::fixture(0));
        let frame = render(&app, &args().theme, (100, 28))?;
        assert!(!frame.to_string().contains("#6fdca6"));
        Ok(())
    }

    #[tokio::test]
    async fn golden_frames() -> Result<()> {
        let (mut engine, mut app) = fixture().await?;
        let theme = args().theme;
        for (name, phase) in [
            ("draft", Phase::Draft),
            ("running", Phase::Running),
            ("ready", Phase::Ready),
            ("unchecked", Phase::Unchecked),
            ("checkfailed", Phase::CheckFailed),
            ("applied", Phase::Applied),
            ("diff", Phase::Ready),
            ("running-r1", Phase::Running),
            ("ready-r1", Phase::Ready),
            ("done", Phase::Applied),
            ("slash", Phase::Draft),
        ] {
            app.overlay = None;
            app.receipts.clear();
            app.turn.phase = phase;
            app.turn.outcome.check = match phase {
                Phase::Ready | Phase::Applied => Some(Executed::fixture(0)),
                Phase::CheckFailed => Some(Executed::fixture(1)),
                _ => None,
            };
            app.turn.outcome.turns = if phase == Phase::CheckFailed { 2 } else { 1 };
            match name {
                "diff" => {
                    app.open(Overlay::Diff);
                    app.file = 1;
                }
                "done" => engine.execute(&mut app, Effect::Finish).await?,
                "slash" => {
                    app.turn = Turn::new("", "/");
                }
                _ if name.ends_with("-r1") => app.receipts.push(earlier()),
                _ => (),
            }
            for size in [(100, 28), (120, 34), (80, 24), (80, 20), (60, 16)] {
                let frame = render(&app, &theme, size)?;
                let rows = frame["text"].as_array().unwrap();
                assert_eq!(rows.len(), usize::from(size.1));
                let mut plain = String::new();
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
                    plain.push_str(line.trim_end());
                    plain.push('\n');
                }
                let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join(format!("src/tui/golden/{}-{}x{}.txt", name, size.0, size.1));
                if env::var_os("RW_UPDATE_GOLDENS").is_some() {
                    fs::write(&path, &plain)?;
                }
                assert_eq!(plain, fs::read_to_string(&path)?, "{}", path.display());
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn done_keeps_one_receipt_and_undo_copy() -> Result<()> {
        if skip() {
            return Ok(());
        }
        let (mut engine, mut app) = LiveEngine::init(&args()).await?;
        drive(&mut app, &mut engine, "done").await?;
        assert_eq!(app.turn.phase, Phase::Done, "{}", app.turn.notice);
        assert_eq!(facts(&app), serde_json::from_str::<Value>(RECORD)?);
        assert_eq!(app.receipts.len(), 1);
        let receipt = &app.receipts[0];
        assert_eq!(receipt.title, demo::TITLE);
        assert_eq!(receipt.goal, demo::GOAL);
        assert_eq!(receipt.check, Kept::Passed);
        assert_eq!((receipt.files, receipt.added, receipt.removed), (2, 6, 1));
        assert!(app.turn.goal.text.is_empty() && app.turn.outcome.staged.is_some());
        assert!(fs::read_to_string(app.folder.root.join("src/cart.js"))?
            .contains("discountFor(subtotal)"));
        for (name, view) in [("/files", Overlay::Files), ("/diff", Overlay::Diff)] {
            app.paste(name);
            press(&mut app, &mut engine, KeyCode::Enter).await?;
            assert_eq!(app.overlay, Some(view));
            press(&mut app, &mut engine, KeyCode::Char('q')).await?;
        }
        app.folder.command = Some("exit 1".into());
        app.paste("/check");
        press(&mut app, &mut engine, KeyCode::Enter).await?;
        assert_eq!(app.turn.notice, "exit 1 did not pass. /shell to look.");
        assert_eq!(app.receipts[0].check, Kept::Passed);
        assert!(app.turn.outcome.passed() && !app.turn.outcome.rechecked);
        app.paste("/undo");
        press(&mut app, &mut engine, KeyCode::Enter).await?;
        assert_eq!(app.turn.phase, Phase::Draft);
        assert_eq!(app.turn.goal.text, demo::GOAL);
        assert_eq!(app.turn.goal.cursor, demo::GOAL.len());
        assert!(app.receipts.is_empty() && app.turn.outcome.staged.is_none());
        for (file, text) in demo::FILES {
            assert_eq!(fs::read_to_string(app.folder.root.join(file))?, *text);
        }
        engine.close(&mut app).await
    }

    #[tokio::test]
    async fn band_marks_the_goal() -> Result<()> {
        let (_engine, mut app) = fixture().await?;
        for (phase, band) in [(Phase::Ready, 2..3), (Phase::Draft, 24..27)] {
            app.turn.phase = phase;
            let frame = render(&app, &args().theme, (100, 28))?;
            for (y, row) in frame["rows"].as_array().unwrap().iter().enumerate().skip(1) {
                let runs = row["runs"].as_array().unwrap();
                if band.contains(&y) {
                    assert_eq!(runs[0]["x"], 0);
                    assert_eq!(runs[0]["bg"], "#7c6cf0");
                    assert_eq!(runs[1]["x"], 1);
                    assert!(runs[1..].iter().all(|run| run["bg"] == "#1b1926"));
                } else {
                    assert!(runs
                        .iter()
                        .all(|run| run["bg"] != "#1b1926" && run["bg"] != "#7c6cf0"));
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn footer_keeps_help() -> Result<()> {
        use Phase::*;
        let (_engine, mut app) = fixture().await?;
        let theme = args().theme;
        for (phase, text, overlay, busy, required) in [
            (Draft, "", None, false, "[?] Help"),
            (Draft, "edit", None, false, "[Enter] Run"),
            (Draft, "/ch", None, false, "[Enter] Run"),
            (Done, "", None, true, "[Esc] Cancel check"),
            (Running, "", None, true, "[Esc] Cancel run"),
            (Ready, "", None, false, "[?] Help"),
            (Unchecked, "", None, false, "[?] Help"),
            (CheckFailed, "", None, false, "[?] Help"),
            (Applied, "", None, false, "[?] Help"),
            (Done, "", None, false, "[?] Help"),
            (Failed, "edit", None, false, "[Enter] Run"),
            (NoChange, "edit", None, false, "[Enter] Run"),
            (Ready, "", Some(Overlay::Diff), false, "[Esc] Back"),
            (Ready, "", Some(Overlay::Files), false, "[Esc] Back"),
            (Ready, "", Some(Overlay::Help), false, "[Esc] Back"),
        ] {
            app.turn.phase = phase;
            app.turn.goal = Goal::default();
            app.turn.goal.insert(text);
            app.turn.run_id = busy.then(|| "active".into());
            app.overlay = overlay;
            for w in 60..=120 {
                let mut terminal = Terminal::new(TestBackend::new(w, 16))?;
                for notice in ["", "长".repeat(90).as_str()] {
                    app.turn.notice = notice.into();
                    terminal.draw(|f| ui::draw(f, &app, &theme))?;
                    let buf = terminal.backend().buffer();
                    // TestBackend can retain old cells under a double-width glyph.
                    let mut line = String::new();
                    let mut x = 0;
                    while x < w {
                        let symbol = buf[(x, 15)].symbol();
                        line.push_str(symbol);
                        x += symbol.width().max(1) as u16;
                    }
                    assert_eq!(line.width(), usize::from(w));
                    assert!(line.trim().width() <= usize::from(w - 2));
                    assert!(line.starts_with(' ') && line.ends_with(' '));
                    let right = &line[line.find('[').unwrap()..];
                    assert!(right.contains(required), "{line}");
                    for hint in right.trim_end().split("  ") {
                        assert!(
                            ui::hints(&app).iter().any(|(text, _)| *text == hint),
                            "{line}"
                        );
                    }
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn kept_history_is_bounded_and_ledger_is_sanitized() -> Result<()> {
        let (mut engine, mut app) = fixture().await?;
        for i in 0..51 {
            app.turn.title = format!("Turn {i}\n\x1b[31m");
            app.turn.phase = Phase::Applied;
            app.turn.outcome.check = (i != 50).then(|| Executed::fixture(1));
            engine.execute(&mut app, Effect::Finish).await?;
        }
        assert_eq!(app.receipts.len(), 50);
        assert_eq!(app.receipts[0].check, Kept::Failed);
        assert_eq!(app.receipts[49].check, Kept::NotChecked);
        app.project.push_str("\x1b]52;c;bad\x07");
        let mut ledger = vec![];
        crate::tui::ledger(&app, &args().theme, &mut ledger)?;
        let ledger = String::from_utf8(ledger)?;
        assert_eq!(ledger.lines().count(), 51);
        assert!(ledger
            .starts_with("rw tui · shop-app · main\n✗ Turn 1 · 2 files +6 -1 · npm test failed"));
        assert!(ledger.ends_with("○ Turn 50 · 2 files +6 -1 · not checked\n"));
        assert!(!ledger.contains('\x1b'));
        app.paste("/clear");
        press(&mut app, &mut engine, KeyCode::Enter).await?;
        assert!(app.receipts.is_empty());
        assert_eq!(app.turn.phase, Phase::Draft);
        assert_eq!(app.turn.notice, "Session cleared.");
        engine.close(&mut app).await
    }
}
