mod app;
pub mod demo;
mod engine;
mod snapshot;
mod theme;
mod tty;
mod ui;

use anyhow::{bail, ensure, Result};
use app::{App, Effect};
use crossterm::{
    cursor::{Hide, Show},
    event::{
        self, DisableBracketedPaste, EnableBracketedPaste, Event, KeyEventKind,
        KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
    },
    execute,
    terminal::{self, EnterAlternateScreen, LeaveAlternateScreen},
};
use engine::LiveEngine;
use ratatui::{
    backend::{Backend, ClearType, CrosstermBackend, WindowSize},
    buffer::Cell,
    layout::{Position, Size},
    Terminal,
};
use repo_wizard::services::trial_sanitize::{sanitize_error, sanitize_redacted_plain};
use std::{
    env,
    io::{self, IsTerminal},
    path::PathBuf,
    process::ExitCode,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use theme::{Depth, Theme};
use tokio::sync::mpsc;

pub const HELP: &str = "Usage: rw tui [--repo DIR] [--agent ID|PATH] [--model ID]
       [--verify CMD | --no-verify] [--setup CMD] [--max-tries 1|2]
       [--agent-timeout S] [--check-timeout S] [--trust]
       [--new] [--goal TEXT | --goal-file PATH]
       [--color auto|truecolor|256|16|never] [--ascii] [--demo]
       [--snapshot-json WxH [--until draft|ready|steps3|applied|done|diff|files|help]]

Resume the last task (--new or --goal starts another) in --repo (default: this folder) on its current branch.
For a second session open another terminal, for example rw tui --repo ../worktree.
Use --demo for a temporary sample project with a scripted agent and real npm test.
--trust records your acknowledgment. A trial copy is not a sandbox. The agent,
setup and check run with your OS permissions and can affect other folders.
Agent and check timeouts default to 900 and 600 seconds. Default tries: 2.
Snapshots require --demo. Type /help for keys.";
const NON_TTY: &str = "rw tui needs an interactive terminal. For scripts use `rw run`.";

struct TuiArgs {
    repo: PathBuf,
    agent: Option<String>,
    model: Option<String>,
    verify: Option<String>,
    no_verify: bool,
    max_tries: usize,
    setup: Option<String>,
    agent_timeout: u64,
    check_timeout: u64,
    trust: bool,
    goal: Option<String>,
    demo: bool,
    new: bool,
    theme: Theme,
    snapshot: Option<(u16, u16)>,
    until: String,
}
fn parse(args: impl Iterator<Item = String>, tty: bool) -> Result<Option<TuiArgs>> {
    let crate::ParseOutcome::Parsed { opts, .. } = crate::parse_args_with_help(
        args,
        &[
            "--repo",
            "--agent",
            "--model",
            "--verify",
            "--no-verify",
            "--max-tries",
            "--setup",
            "--agent-timeout",
            "--check-timeout",
            "--trust",
            "--goal",
            "--goal-file",
            "--color",
            "--ascii",
            "--new",
            "--demo",
            "--snapshot-json",
            "--until",
        ],
        &["--new", "--no-verify", "--demo", "--ascii", "--trust"],
        false,
        HELP,
    )?
    else {
        return Ok(None);
    };
    let demo = opts.get("--demo").is_some();
    let snapshot = if let Some(size) = opts.get("--snapshot-json") {
        ensure!(demo, "--snapshot-json requires --demo");
        let Some((w, h)) = size.split_once('x') else {
            bail!("Expected WxH")
        };
        let (w, h) = (w.parse::<u16>()?, h.parse::<u16>()?);
        ensure!(
            w > 0 && h > 0 && u32::from(w) * u32::from(h) <= 65535,
            "Invalid snapshot dimensions"
        );
        Some((w, h))
    } else {
        ensure!(
            opts.get("--until").is_none(),
            "--until requires --snapshot-json"
        );
        ensure!(tty, "{NON_TTY}");
        None
    };
    let until = opts.get("--until").unwrap_or("ready");
    ensure!(
        matches!(
            until,
            "draft" | "steps3" | "ready" | "applied" | "done" | "diff" | "files" | "help"
        ),
        "Invalid --until"
    );
    let no_verify = opts.get("--no-verify").is_some();
    ensure!(
        !no_verify || opts.get("--verify").is_none(),
        "Choose --verify or --no-verify"
    );
    let max_tries = opts.number("--max-tries", 2)?;
    ensure!((1..=2).contains(&max_tries), "Choose --max-tries 1 or 2");
    let agent_timeout = opts.number("--agent-timeout", 900)? as u64;
    let check_timeout = opts.number("--check-timeout", 600)? as u64;
    ensure!(
        agent_timeout > 0 && check_timeout > 0,
        "Timeouts must be positive."
    );
    for option in ["--verify", "--setup", "--agent", "--model"] {
        ensure!(
            opts.get(option).is_none_or(|s| !s.trim().is_empty()),
            "Empty {option}."
        );
    }
    if no_verify {
        for option in ["--setup", "--check-timeout", "--max-tries"] {
            ensure!(
                opts.get(option).is_none(),
                "{option} requires verification."
            );
        }
    }
    if demo {
        for option in [
            "--repo",
            "--agent",
            "--model",
            "--trust",
            "--verify",
            "--no-verify",
            "--setup",
            "--goal",
            "--goal-file",
        ] {
            ensure!(
                opts.get(option).is_none(),
                "{option} does not apply to --demo."
            );
        }
    } else if opts.get("--setup").is_some() && opts.get("--verify").is_none() {
        ensure!(
            repo_wizard::services::trial_check::detect_trial_check(&opts.root()?)
                .command
                .is_some(),
            "Setup requires a check. Use --verify CMD."
        );
    }
    let goal = match (opts.get("--goal"), opts.get("--goal-file")) {
        (Some(_), Some(_)) => bail!("Choose --goal or --goal-file"),
        (_, Some(path)) => Some(std::fs::read_to_string(path)?),
        (goal, _) => goal.map(str::to_owned),
    };
    let mut depth = match opts.get("--color").unwrap_or("auto") {
        "auto" => {
            if matches!(env::var("COLORTERM").as_deref(), Ok("truecolor" | "24bit")) {
                Depth::Rgb
            } else if env::var("TERM").unwrap_or_default().contains("256color") {
                Depth::Indexed
            } else {
                Depth::Ansi
            }
        }
        "truecolor" => Depth::Rgb,
        "256" => Depth::Indexed,
        "16" => Depth::Ansi,
        "never" => Depth::Mono,
        _ => bail!("Invalid --color"),
    };
    if snapshot.is_some() && opts.get("--color").is_none() {
        depth = Depth::Rgb;
    }
    if env::var_os("NO_COLOR").is_some() {
        depth = Depth::Mono;
    }

    let ascii = opts.get("--ascii").is_some()
        || (snapshot.is_none() && env::var("RW_TUI_ASCII").as_deref() == Ok("1"));
    Ok(Some(TuiArgs {
        repo: opts.get("--repo").unwrap_or(".").into(),
        agent: opts.get("--agent").map(str::to_owned),
        model: opts.get("--model").map(str::to_owned),
        verify: opts.get("--verify").map(str::to_owned),
        no_verify,
        max_tries,
        setup: opts.get("--setup").map(str::to_owned),
        agent_timeout,
        check_timeout,
        trust: opts.get("--trust").is_some(),
        goal,
        demo,
        new: opts.get("--new").is_some(),
        theme: Theme { depth, ascii },
        snapshot,
        until: until.into(),
    }))
}

pub async fn entry(args: impl Iterator<Item = String>) -> Result<ExitCode> {
    let args = match parse(
        args,
        io::stdin().is_terminal() && io::stdout().is_terminal(),
    ) {
        Ok(Some(args)) => args,
        Ok(None) => {
            println!("{HELP}");
            return Ok(ExitCode::SUCCESS);
        }
        Err(err) => {
            eprintln!("{}", sanitize_redacted_plain(&err.to_string()));
            return Ok(2.into());
        }
    };
    // Recover this session's folder first so the sweep cannot consume its notice.
    // Other folders still need recovery if this session fails to open.
    let session = LiveEngine::init(&args);
    if args.snapshot.is_none() {
        if let Err(e) = repo_wizard::services::trial_engine::recover_interrupted() {
            eprintln!(
                "Warning: trial recovery failed for {}",
                sanitize_error(&format!("{e:#}"))
            );
        }
    }
    let (mut engine, mut app) = match session {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("{}", sanitize_error(&err.to_string()));
            return Ok(1.into());
        }
    };
    if let Some(size) = args.snapshot {
        let result = snapshot::export(&mut app, &mut engine, &args, size).await;
        engine.close(&mut app).await?;
        return result;
    }
    let ended = interactive(&mut app, &mut engine, &args.theme).await;
    // Stop the run, reclaim its copies and record the stop. This holds for a
    // quit, a signal and a terminal that went away alike.
    engine.close(&mut app).await?;
    // Nothing can be printed on a terminal that is gone, an error included.
    if matches!(ended, Ok(End::TerminalLost)) || tty::lost() {
        return Ok(tty::HANGUP.into());
    }
    ended?;
    if let Err(err) = ledger(&app, &args.theme, io::stdout().lock()) {
        if tty::lost() || tty::is_loss(&err) {
            return Ok(tty::HANGUP.into());
        }
        return Err(err.into());
    }
    Ok(ExitCode::SUCCESS)
}

fn ledger(app: &App, theme: &Theme, mut out: impl io::Write) -> io::Result<()> {
    writeln!(
        out,
        "{}",
        theme.glyphs(&format!("rw tui · {} · {}", app.project, app.folder.branch))
    )?;
    if let Some(result) = app
        .turn
        .result
        .as_ref()
        .filter(|r| r.verdict_id == repo_wizard::services::trial_check::VerdictId::RunStopped)
    {
        writeln!(out, "{}", theme.glyphs(&result.verdict_sentence))?;
    }
    for s in app
        .published()
        .rev()
        .take(50)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        writeln!(
            out,
            "{}",
            theme.glyphs(&format!("{}  {}", s.ordinal, s.ask))
        )?;
    }
    Ok(())
}

static KEYBOARD_ENHANCED: AtomicBool = AtomicBool::new(false);

struct TerminalGuard;
impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        terminal::enable_raw_mode()?;
        let guard = Self;
        execute!(
            io::stdout(),
            EnterAlternateScreen,
            Hide,
            EnableBracketedPaste
        )?;
        // The capability probe reads terminal replies. It must precede Reader::start,
        // including when re-entering the alternate screen after a shell.
        if terminal::supports_keyboard_enhancement().unwrap_or(false) {
            execute!(
                io::stdout(),
                PushKeyboardEnhancementFlags(
                    KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES
                        | KeyboardEnhancementFlags::REPORT_EVENT_TYPES
                )
            )?;
            KEYBOARD_ENHANCED.store(true, Ordering::Release);
        }
        Ok(guard)
    }
    // A terminal that hung up has no modes left to restore. Leave it alone.
    fn restore() {
        let enhanced = KEYBOARD_ENHANCED.swap(false, Ordering::AcqRel);
        if !tty::output_lost() {
            if enhanced {
                let _ = execute!(io::stdout(), PopKeyboardEnhancementFlags);
            }
            let _ = execute!(
                io::stdout(),
                DisableBracketedPaste,
                Show,
                LeaveAlternateScreen
            );
        }
        if !tty::input_lost() {
            let _ = terminal::disable_raw_mode();
        }
    }
}
impl Drop for TerminalGuard {
    fn drop(&mut self) {
        Self::restore();
    }
}

/// The crossterm backend with the screen size kept here. ratatui asks for the
/// size before every frame and crossterm answers by opening /dev/tty, which
/// blocks on macOS once the terminal has hung up. Resize events carry the
/// size, so no frame needs that call.
struct Screen {
    inner: CrosstermBackend<io::Stdout>,
    size: Size,
}
impl Screen {
    fn open() -> io::Result<Self> {
        let (width, height) = terminal::size()?;
        Ok(Self {
            inner: CrosstermBackend::new(io::stdout()),
            size: Size { width, height },
        })
    }
}
impl Backend for Screen {
    type Error = io::Error;
    fn draw<'a, I>(&mut self, content: I) -> io::Result<()>
    where
        I: Iterator<Item = (u16, u16, &'a Cell)>,
    {
        self.inner.draw(content)
    }
    fn append_lines(&mut self, n: u16) -> io::Result<()> {
        self.inner.append_lines(n)
    }
    fn hide_cursor(&mut self) -> io::Result<()> {
        self.inner.hide_cursor()
    }
    // ratatui shows the cursor again when the terminal value drops and
    // prints a failure to stderr. On a terminal that is gone stderr is that
    // same terminal, and the print would panic.
    fn show_cursor(&mut self) -> io::Result<()> {
        match self.inner.show_cursor() {
            Err(err) if tty::is_loss(&err) || tty::output_lost() => Ok(()),
            result => result,
        }
    }
    fn get_cursor_position(&mut self) -> io::Result<Position> {
        self.inner.get_cursor_position()
    }
    fn set_cursor_position<P: Into<Position>>(&mut self, position: P) -> io::Result<()> {
        self.inner.set_cursor_position(position)
    }
    fn clear(&mut self) -> io::Result<()> {
        self.inner.clear()
    }
    fn clear_region(&mut self, clear_type: ClearType) -> io::Result<()> {
        self.inner.clear_region(clear_type)
    }
    fn size(&self) -> io::Result<Size> {
        Ok(self.size)
    }
    fn window_size(&mut self) -> io::Result<WindowSize> {
        Ok(WindowSize {
            columns_rows: self.size,
            pixels: Size::default(),
        })
    }
    fn flush(&mut self) -> io::Result<()> {
        Backend::flush(&mut self.inner)
    }
}

struct Reader {
    rx: mpsc::UnboundedReceiver<io::Result<Event>>,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}
impl Reader {
    const POLL: Duration = Duration::from_millis(50);
    fn start() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let stop = Arc::new(AtomicBool::new(false));
        let paused = stop.clone();
        let handle = thread::spawn(move || {
            while !paused.load(Ordering::Acquire) {
                // crossterm retries a zero-byte read without end, so it must
                // never read a terminal that hung up. Look first, and let
                // that wait be the only one.
                let wait = match tty::wait_input(Self::POLL) {
                    Some(true) => {
                        let _ = tx.send(Err(io::ErrorKind::BrokenPipe.into()));
                        break;
                    }
                    Some(false) => Duration::ZERO,
                    None => Self::POLL,
                };
                let result = match event::poll(wait) {
                    Ok(false) => continue,
                    Ok(true) => event::read(),
                    Err(err) => Err(err),
                };
                let failed = result.is_err();
                if tx.send(result).is_err() || failed {
                    break;
                }
            }
        });
        Self {
            rx,
            stop,
            handle: Some(handle),
        }
    }
}
impl Drop for Reader {
    // A shell that takes over the terminal needs the reader gone first, and
    // a live reader ends within one poll. A reader caught inside crossterm
    // by a hangup never returns, so the wait is bounded and that thread is
    // left to end with the process.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let Some(handle) = self.handle.take() else {
            return;
        };
        let deadline = Instant::now() + Self::POLL * 10;
        while !handle.is_finished() && !tty::lost() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(2));
        }
        if handle.is_finished() {
            let _ = handle.join();
        }
    }
}

#[cfg(unix)]
async fn terminate() -> io::Result<()> {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    tokio::select! {_=term.recv()=>(),_=hup.recv()=>(),_=interrupt.recv()=>()}
    Ok(())
}
#[cfg(not(unix))]
async fn terminate() -> io::Result<()> {
    tokio::signal::ctrl_c().await
}

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        TerminalGuard::restore();
        previous(info);
    }));
}

#[derive(Debug, PartialEq, Eq)]
enum End {
    /// The user quit or a signal arrived. The terminal is still there.
    Quit,
    /// The terminal window closed or the connection dropped.
    TerminalLost,
}

async fn interactive(app: &mut App, engine: &mut LiveEngine, theme: &Theme) -> Result<End> {
    install_panic_hook();
    // Register signal handlers before enabling raw mode or probing the tty.
    let shutdown = terminate();
    tokio::pin!(shutdown);
    tokio::select! { biased; result=&mut shutdown=>{result?;return Ok(End::Quit)}, _=std::future::ready(())=>() }
    let mut hangup = tty::watch();
    // A lost terminal ends the session from wherever the loss shows first:
    // the hangup watch, the input reader, a failed draw or SIGHUP. No path
    // waits on the terminal again after that.
    let lost = |err: io::Error| -> Result<End> {
        if tty::lost() || tty::is_loss(&err) {
            Ok(End::TerminalLost)
        } else {
            Err(err.into())
        }
    };
    // A shell receives the original tty exclusively. Join the input reader
    // before restoring cooked mode and start a fresh reader on return.
    'resume: loop {
        if tty::lost() {
            return Ok(End::TerminalLost);
        }
        let guard = match TerminalGuard::enter() {
            Ok(guard) => guard,
            Err(err) => return lost(err),
        };
        let mut terminal = match Screen::open().and_then(Terminal::new) {
            Ok(terminal) => terminal,
            Err(err) => return lost(err),
        };
        let mut reader = Reader::start();
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        let mut dirty = true;
        loop {
            if dirty {
                if let Err(err) = terminal.draw(|f| ui::draw(f, app, theme)) {
                    return lost(err);
                }
                dirty = false;
            }
            tokio::select! {
                result=&mut shutdown=>{result?;return Ok(End::Quit)}
                _=hangup.recv()=>return Ok(End::TerminalLost),
                input=reader.rx.recv()=>{
                    let action=match input{
                        // The reader stopped: nothing more can come from this terminal.
                        None=>return lost(io::ErrorKind::UnexpectedEof.into()),
                        Some(Err(err))=>return lost(err),
                        Some(Ok(Event::Key(key))) if key.kind!=KeyEventKind::Release=>app.key(key),
                        Some(Ok(Event::Paste(text)))=>{app.paste(&text);None},
                        Some(Ok(Event::Resize(width,height)))=>{
                            terminal.backend_mut().size=Size{width,height};
                            (!app.busy()).then_some(Effect::Refresh)
                        },
                        Some(Ok(_))=>continue
                    };
                    dirty=true;
                    if let Some(effect)=action{
                        if let Err(err)=engine.execute(app,effect){
                            app.turn.notice=sanitize_error(&err.to_string());
                        }else if effect==Effect::Shell{
                            drop(reader);drop(terminal);drop(guard);
                            let shell=env::var_os("SHELL").unwrap_or_else(||if cfg!(windows){"cmd.exe"}else{"/bin/sh"}.into());
                            let mut command=tokio::process::Command::new(shell);
                            command.current_dir(&app.folder.root).kill_on_drop(true);
                            tokio::select!{
                                result=&mut shutdown=>{result?;return Ok(End::Quit)}
                                _=hangup.recv()=>return Ok(End::TerminalLost),
                                status=command.status()=>if let Err(err)=status{app.turn.notice=sanitize_error(&err.to_string());}
                            }
                            if let Err(e)=engine.refresh(app){app.turn.notice=sanitize_error(&e.to_string());}
                            continue 'resume
                        }
                        if app.quitting{return Ok(End::Quit)}
                    }
                }
                Some(message)=engine.rx.recv()=>{engine.receive(app,message);dirty=true;}
                _=tick.tick(),if app.busy()=>{
                    let old=app.turn.elapsed;
                    engine.tick(app);
                    dirty=old!=app.turn.elapsed;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn non_tty_guidance_and_snapshot_guard() {
        assert_eq!(
            parse(std::iter::empty(), false).err().unwrap().to_string(),
            NON_TTY
        );
        assert_eq!(
            parse(
                ["--snapshot-json", "80x20"].into_iter().map(String::from),
                false
            )
            .err()
            .unwrap()
            .to_string(),
            "--snapshot-json requires --demo"
        );
    }
    #[tokio::test]
    async fn tui_usage_exits_two() -> Result<()> {
        for args in [
            vec!["--snapshot-json", "80x20"],
            vec!["--max-turns", "2"],
            vec!["--max-tries", "3"],
            vec!["--max-tries", "0"],
            vec!["--agent-timeout", "0"],
            vec!["--check-timeout", "0"],
            vec!["--no-verify", "--setup", "false"],
            vec!["--no-verify", "--max-tries", "1"],
            vec!["--no-verify", "--check-timeout", "1"],
            vec!["--demo", "--repo", "."],
            vec!["--demo", "--agent", "x"],
            vec!["--demo", "--model", "x"],
            vec!["--until", "done"],
            vec!["--goal", "x", "--goal-file", "y"],
            vec!["--verify", "x", "--no-verify"],
        ] {
            assert!(
                parse(args.iter().copied().map(String::from), true).is_err(),
                "{args:?}"
            );
            assert_eq!(
                entry(args.into_iter().map(String::from)).await?,
                ExitCode::from(2)
            );
        }
        Ok(())
    }

    #[test]
    fn parses_pinned_trial_options() -> Result<()> {
        let args = parse(
            [
                "--trust",
                "--agent",
                "stub",
                "--model",
                "local",
                "--verify",
                "test -f data",
                "--setup",
                "touch data",
                "--agent-timeout",
                "9",
                "--check-timeout",
                "10",
                "--max-tries",
                "1",
                "--goal",
                "edit",
                "--ascii",
                "--color",
                "never",
            ]
            .into_iter()
            .map(str::to_owned),
            true,
        )?
        .unwrap();
        assert!(args.trust && args.theme.ascii && args.theme.depth == Depth::Mono);
        assert_eq!(
            (args.max_tries, args.agent_timeout, args.check_timeout),
            (1, 9, 10)
        );
        assert_eq!(args.setup.as_deref(), Some("touch data"));
        assert_eq!(args.verify.as_deref(), Some("test -f data"));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_child() -> Result<()> {
        let Ok(args) = env::var("RW_TUI_TEST_ARGS") else {
            return Ok(());
        };
        let args: Vec<String> = serde_json::from_str(&args)?;
        if args.last().is_some_and(|v| v == "--panic-test") {
            install_panic_hook();
            // Exercise the panic hook independently of the guard's destructor.
            std::mem::forget(TerminalGuard::enter()?);
            panic!("panic hook probe");
        }
        let status = entry(args.into_iter()).await?;
        ensure!(
            status == ExitCode::SUCCESS || status == ExitCode::from(tty::HANGUP),
            "TUI refused the session."
        );
        Ok(())
    }

    /// Runs one scenario of pty_tests.py against this test binary.
    #[cfg(unix)]
    fn terminal_scenario(name: &str) -> Result<()> {
        let out = std::process::Command::new("python3")
            .args([
                "-B",
                concat!(env!("CARGO_MANIFEST_DIR"), "/src/tui/pty_tests.py"),
            ])
            .arg(env::current_exe()?)
            .args(["--libtest", name])
            .output()?;
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(())
    }
    // One test per scenario: they share nothing, so they run side by side.
    #[cfg(unix)]
    #[test]
    fn terminal_sessions_restore_modes_and_recover_after_kill() -> Result<()> {
        terminal_scenario("sessions")
    }
    #[cfg(unix)]
    #[test]
    fn terminal_commands_retry_replay_and_undo() -> Result<()> {
        terminal_scenario("commands")
    }
    #[cfg(unix)]
    #[test]
    fn terminal_endings_restore_modes_and_stop_the_run() -> Result<()> {
        terminal_scenario("endings")
    }
    #[cfg(unix)]
    #[test]
    fn terminal_recovers_an_interrupted_deletion() -> Result<()> {
        terminal_scenario("deletion")
    }
    #[cfg(unix)]
    #[test]
    fn terminal_shows_protected_edits_on_small_screens() -> Result<()> {
        terminal_scenario("protected")
    }
}
