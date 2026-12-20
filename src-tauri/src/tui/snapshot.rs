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
    let t = app.task();
    let o = &t.outcome;
    let (added, removed) = o.totals();
    let packed = t
        .packed
        .iter()
        .map(|f| json!({"path":f.path,"mode":f.mode}))
        .collect::<Vec<_>>();
    json!({"agent":app.agent,"agent_replayed":app.demo,"files_read":packed.len(),"packed":packed,
        "files_changed":o.files.len(),"added":added,"removed":removed,"turns":o.turns,"max_turns":app.max_turns,
        "check":{"command":t.folder.command,"executed":o.check.is_some(),"exit_code":o.check.as_ref().and_then(|v|v.code())}})
}

fn screen(app: &App) -> String {
    match app.overlay {
        Some(view) => format!("{view:?}"),
        None => format!("{:?}", app.task().phase),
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
    if app.task().phase == Phase::Ready {
        match until {
            "applied" => press(app, engine, KeyCode::Enter).await?,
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
        app.current().phase = Phase::Failed;
    }
    // Host-specific errors and diagnostics never belong in a portable frame.
    if app.task().phase == Phase::Failed {
        app.current().notice = "Sample run failed.".into();
    }
    app.current().outcome.diagnostic.clear();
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
        let root = app.task().folder.root.clone();
        let baseline = harness_service::run_verify_command(&root, "npm test", 30).await?;
        assert!(!baseline.passed && baseline.raw_output.contains("orders over $100 get 10% off"));
        drive(&mut app, &mut engine, "ready").await?;
        assert_eq!(app.task().phase, Phase::Ready, "{}", app.task().notice);
        assert_eq!(app.task().outcome.totals(), (6, 1));
        assert_eq!(
            app.task()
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
        assert_eq!(app.task().phase, Phase::Applied);
        assert!(fs::read_to_string(root.join("src/cart.js"))?.contains("discountFor(subtotal)"));
        press(&mut app, &mut engine, KeyCode::Char('c')).await?;
        assert!(app.task().outcome.passed() && app.task().outcome.rechecked);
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
        app.tasks[1].folder.branch = "wt/free-shipping".into();
        app.trees = app.tasks.iter().map(|t| t.folder.clone()).collect();
        let task = app.current();
        task.folder.command = Some("npm test".into());
        let ops = review::process_markdown_changes(
            include_str!("../../../samples/shop-app/change.md"),
            task.folder.root.to_str().unwrap(),
        )
        .await?;
        let stage = review::stage_operations(&task.folder.root, &ops).await?;
        task.outcome.files = stage
            .files()
            .map(|(p, a, b)| diff::compare(p, a, b))
            .collect();
        review::release_staged(&stage).await?;
        task.packed = serde_json::from_str::<Value>(RECORD)?["packed"]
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
        task.step = 1;
        task.elapsed = 14;
        task.outcome.turns = 1;
        Ok((engine, app))
    }

    #[tokio::test]
    async fn executed_cannot_be_forged() -> Result<()> {
        let (_engine, mut app) = fixture().await?;
        for phase in [Phase::Unchecked, Phase::Ready] {
            app.current().phase = phase;
            let frame = render(&app, &args().theme, (100, 28))?;
            assert_eq!(frame["run"]["check"]["executed"], false);
            let text = frame.to_string();
            assert!(
                !text.contains("#6fdca6")
                    && !text.contains("Check passed")
                    && !text.contains("passed your check")
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn golden_frames() -> Result<()> {
        let (_engine, mut app) = fixture().await?;
        let theme = args().theme;
        for phase in [
            Phase::Draft,
            Phase::Running,
            Phase::Ready,
            Phase::Unchecked,
            Phase::CheckFailed,
            Phase::Applied,
            Phase::Ready,
        ] {
            let diff = phase == Phase::Ready && app.task().phase == Phase::Applied;
            if diff {
                app.open(Overlay::Diff);
                app.file = 1;
            }
            let task = app.current();
            task.phase = phase;
            task.focused = phase == Phase::Draft;
            task.outcome.check = match phase {
                Phase::Ready | Phase::Applied => Some(Executed::fixture(0)),
                Phase::CheckFailed => Some(Executed::fixture(1)),
                _ => None,
            };
            if phase == Phase::Unchecked {
                task.folder.command = None;
            } else {
                task.folder.command = Some("npm test".into());
            }
            task.outcome.turns = if phase == Phase::CheckFailed { 2 } else { 1 };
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
                let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
                    "src/tui/golden/{}-{}x{}.txt",
                    screen(&app),
                    size.0,
                    size.1
                ));
                if env::var_os("RW_UPDATE_GOLDENS").is_some() {
                    fs::write(&path, &plain)?;
                }
                assert_eq!(plain, fs::read_to_string(&path)?, "{}", path.display());
            }
        }
        Ok(())
    }
}
