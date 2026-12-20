//! Interactive login shells, one independently cancellable slot per session id.
use anyhow::{anyhow, bail, ensure, Context, Result};
use portable_pty::{
    ChildKiller, CommandBuilder, MasterPty, NativePtySystem, PtyPair, PtySize, PtySystem,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env,
    io::{Read, Write},
    path::PathBuf,
    sync::{Arc, Condvar, LazyLock, Mutex},
    thread,
};
use tauri::ipc::Channel;

const MAX_SESSIONS: usize = 6;
const HIGH_WATER: u64 = 512 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyStart {
    pub session_id: String,
    pub cwd: PathBuf,
    pub rows: u16,
    pub cols: u16,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum PtyEvent {
    Data(Vec<u8>),
    Exit { code: Option<i32> },
    Error(String),
}

// A missing key is an empty slot. An old worker may finish after its key
// has been killed and reused, so it can only clear its own generation.
enum SlotState<T> {
    Starting { generation: u64 },
    Active { generation: u64, session: T },
}
struct Registry<T> {
    next: u64,
    slots: HashMap<String, SlotState<T>>,
}
impl<T> Registry<T> {
    fn new() -> Self {
        Self {
            next: 0,
            slots: HashMap::new(),
        }
    }
    fn reserve(&mut self, id: &str) -> Result<u64> {
        ensure!(!id.is_empty(), "Missing PTY session id");
        ensure!(!self.slots.contains_key(id), "PTY session already running");
        ensure!(self.slots.len() < MAX_SESSIONS, "PTY session limit reached");
        self.next = self.next.wrapping_add(1);
        self.slots.insert(
            id.into(),
            SlotState::Starting {
                generation: self.next,
            },
        );
        Ok(self.next)
    }
    fn activate(&mut self, id: &str, generation: u64, session: T) -> Result<(), T> {
        match self.slots.get_mut(id) {
            Some(slot) if matches!(&*slot, SlotState::Starting { generation: g } if *g == generation) =>
            {
                *slot = SlotState::Active {
                    generation,
                    session,
                };
                Ok(())
            }
            _ => Err(session),
        }
    }
    fn active(&self, id: &str) -> Option<&T> {
        match self.slots.get(id) {
            Some(SlotState::Active { session, .. }) => Some(session),
            _ => None,
        }
    }
    fn remove(&mut self, id: &str, expected: Option<u64>) -> Option<T> {
        let generation = match self.slots.get(id)? {
            SlotState::Starting { generation } | SlotState::Active { generation, .. } => {
                *generation
            }
        };
        if expected.is_some_and(|g| g != generation) {
            return None;
        }
        match self.slots.remove(id)? {
            SlotState::Active { session, .. } => Some(session),
            SlotState::Starting { .. } => None,
        }
    }
    /// Frees every slot whose id starts with `prefix` and returns the running
    /// sessions. A shell that is still starting finds its slot gone and stops.
    fn take_prefix(&mut self, prefix: &str) -> Vec<T> {
        let ids: Vec<String> = self
            .slots
            .keys()
            .filter(|id| id.starts_with(prefix))
            .cloned()
            .collect();
        ids.into_iter()
            .filter_map(|id| match self.slots.remove(&id)? {
                SlotState::Active { session, .. } => Some(session),
                SlotState::Starting { .. } => None,
            })
            .collect()
    }
}

#[derive(Default)]
struct FlowState {
    unacked: u64,
    stopped: bool,
}
#[derive(Default)]
struct Flow {
    state: Mutex<FlowState>,
    ready: Condvar,
}
impl Flow {
    fn wait(&self) -> bool {
        let state = self.state.lock().unwrap();
        let state = self
            .ready
            .wait_while(state, |s| !s.stopped && s.unacked > HIGH_WATER)
            .unwrap();
        !state.stopped
    }
    fn charge(&self, n: usize) -> bool {
        let mut state = self.state.lock().unwrap();
        state.unacked += n as u64;
        !state.stopped
    }
    fn ack(&self, n: u64) {
        let mut state = self.state.lock().unwrap();
        state.unacked = state.unacked.saturating_sub(n);
        if state.unacked <= HIGH_WATER {
            self.ready.notify_one();
        }
    }
    fn stop(&self) {
        self.state.lock().unwrap().stopped = true;
        self.ready.notify_all();
    }
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    flow: Arc<Flow>,
}
impl Session {
    fn stop(mut self) -> Result<()> {
        self.flow.stop();
        self.killer.kill()?;
        Ok(())
    }
}
static SESSIONS: LazyLock<Mutex<Registry<Session>>> = LazyLock::new(|| Mutex::new(Registry::new()));

fn size(rows: u16, cols: u16) -> Result<PtySize> {
    ensure!(rows > 0 && cols > 0, "PTY size must be positive");
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn login_shell(start: &PtyStart) -> CommandBuilder {
    #[cfg(unix)]
    let mut cmd = {
        let default = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/bash"
        };
        let shell = env::var_os("SHELL")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default.into());
        let mut cmd = CommandBuilder::new(shell);
        cmd.arg("-l");
        cmd
    };
    #[cfg(not(unix))]
    let mut cmd = CommandBuilder::new("cmd.exe");
    cmd.cwd(&start.cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "RepoWizard");
    if env::var_os("LANG").is_none() && env::var_os("LC_ALL").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    cmd
}

pub async fn start_pty_session(start: PtyStart, on_event: Channel<PtyEvent>) -> Result<()> {
    let command = login_shell(&start);
    start_shell(start, command, on_event).await
}

async fn start_shell(
    start: PtyStart,
    command: CommandBuilder,
    on_event: Channel<PtyEvent>,
) -> Result<()> {
    let dimensions = size(start.rows, start.cols)?;
    ensure!(start.cwd.is_dir(), "Expected a working directory");
    let id = start.session_id;
    let generation = SESSIONS.lock().unwrap().reserve(&id)?;
    // The blocking task owns the reservation through activation, even when
    // the caller stops awaiting its response during startup.
    tokio::task::spawn_blocking(move || {
        let result = spawn(&id, generation, dimensions, command, on_event);
        if result.is_err() {
            SESSIONS.lock().unwrap().remove(&id, Some(generation));
        }
        result
    })
    .await?
}

fn spawn(
    id: &str,
    generation: u64,
    dimensions: PtySize,
    command: CommandBuilder,
    on_event: Channel<PtyEvent>,
) -> Result<()> {
    let PtyPair { master, slave } = NativePtySystem::default().openpty(dimensions)?;
    let mut reader = master.try_clone_reader()?;
    let writer = master.take_writer()?;
    let mut child = slave.spawn_command(command)?;
    drop(slave);
    let flow = Arc::new(Flow::default());
    let session = Session {
        master,
        writer: Arc::new(Mutex::new(writer)),
        killer: child.clone_killer(),
        flow: flow.clone(),
    };
    let activated = SESSIONS.lock().unwrap().activate(id, generation, session);
    if let Err(stale) = activated {
        drop(stale);
        let _ = child.kill();
        let _ = child.wait();
        bail!("PTY session cancelled during startup");
    }

    let key = id.to_owned();
    let channel = on_event.clone();
    let read_flow = flow.clone();
    let (finished, drained) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let mut buf = [0; 16 * 1024];
        while read_flow.wait() {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    // Charge before dispatch, as a synchronous receiver can
                    // acknowledge bytes before send returns.
                    if !read_flow.charge(n) {
                        break;
                    }
                    if channel.send(PtyEvent::Data(buf[..n].to_vec())).is_err() {
                        let session = SESSIONS.lock().unwrap().remove(&key, Some(generation));
                        if let Some(session) = session {
                            let _ = session.stop();
                        }
                        break;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    let _ = channel.send(PtyEvent::Error(err.to_string()));
                    break;
                }
            }
        }
        let _ = finished.send(());
    });
    let key = id.to_owned();
    thread::spawn(move || {
        let code = match child.wait() {
            Ok(status) if status.signal().is_none() => i32::try_from(status.exit_code()).ok(),
            Ok(_) => None,
            Err(err) => {
                let _ = on_event.send(PtyEvent::Error(err.to_string()));
                None
            }
        };
        // Deliver the last output before Exit. A descendant may still have
        // the slave open or the webview may have gone away without an ack.
        let _ = drained.recv_timeout(std::time::Duration::from_millis(500));
        flow.stop();
        SESSIONS.lock().unwrap().remove(&key, Some(generation));
        let _ = on_event.send(PtyEvent::Exit { code });
    });
    Ok(())
}

pub fn write_to_pty(session_id: &str, data: &[u8]) -> Result<()> {
    // Never hold the global registry while a shell is blocked on input.
    let writer = SESSIONS
        .lock()
        .unwrap()
        .active(session_id)
        .context("No running PTY session")?
        .writer
        .clone();
    let mut writer = writer.lock().map_err(|_| anyhow!("PTY writer stopped"))?;
    writer.write_all(data)?;
    writer.flush()?;
    Ok(())
}
pub fn resize_pty(session_id: &str, rows: u16, cols: u16) -> Result<()> {
    SESSIONS
        .lock()
        .unwrap()
        .active(session_id)
        .context("No running PTY session")?
        .master
        .resize(size(rows, cols)?)
}
pub fn ack_pty(session_id: &str, bytes: u64) {
    if let Some(session) = SESSIONS.lock().unwrap().active(session_id) {
        session.flow.ack(bytes);
    }
}
pub fn kill_pty(session_id: &str) -> Result<()> {
    let session = SESSIONS.lock().unwrap().remove(session_id, None);
    if let Some(session) = session {
        session.stop()?;
    }
    Ok(())
}
/// Ends the shells of one owner, for example `shell:<window label>:`. Other
/// owners keep theirs. An empty prefix matches nothing.
pub fn kill_pty_prefix(prefix: &str) {
    if prefix.is_empty() {
        return;
    }
    // Stop the shells outside the registry lock.
    let sessions = SESSIONS.lock().unwrap().take_prefix(prefix);
    for session in sessions {
        let _ = session.stop();
    }
}
pub fn kill_all_pty() {
    let slots = std::mem::take(&mut SESSIONS.lock().unwrap().slots);
    for slot in slots.into_values() {
        if let SlotState::Active { session, .. } = slot {
            let _ = session.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_guard_prevents_stale_exit_from_clearing_replacement_session() -> Result<()> {
        let mut reg = Registry::new();
        let first = reg.reserve("key")?;
        reg.activate("key", first, 1).unwrap();
        assert!(reg.reserve("key").is_err());
        assert_eq!(reg.remove("key", None), Some(1));
        let second = reg.reserve("key")?;
        reg.activate("key", second, 2).unwrap();
        assert_eq!(reg.remove("key", Some(first)), None);
        assert_eq!(reg.active("key"), Some(&2));
        assert_eq!(reg.remove("key", Some(second)), Some(2));
        Ok(())
    }

    #[test]
    fn concurrent_reserve_is_rejected_and_startup_failure_frees_slot() -> Result<()> {
        let mut reg = Registry::new();
        let first = reg.reserve("key")?;
        assert!(reg.reserve("key").is_err());
        reg.remove("key", Some(first));
        let cancelled = reg.reserve("key")?;
        reg.remove("key", None);
        let next = reg.reserve("key")?;
        assert_eq!(reg.activate("key", cancelled, 10), Err(10));
        reg.activate("key", next, 11).unwrap();
        for id in 1..MAX_SESSIONS {
            reg.reserve(&id.to_string())?;
        }
        assert!(reg.reserve("extra").is_err());
        reg.remove("key", None);
        reg.reserve("extra")?;
        Ok(())
    }

    #[test]
    fn take_prefix_frees_only_matching_slots() -> Result<()> {
        let mut reg = Registry::new();
        for (id, session) in [
            ("shell:main:/repo", 1),
            ("shell:main:/other", 2),
            ("shell:main-2:/repo", 3),
        ] {
            let generation = reg.reserve(id)?;
            reg.activate(id, generation, session).unwrap();
        }
        let starting = reg.reserve("shell:main:/starting")?;
        let mut taken = reg.take_prefix("shell:main:");
        taken.sort();
        assert_eq!(taken, vec![1, 2]);
        // A window whose label only starts the same keeps its shell.
        assert_eq!(reg.active("shell:main-2:/repo"), Some(&3));
        assert_eq!(reg.slots.len(), 1);
        // The shell that was starting cannot take its slot back.
        assert_eq!(reg.activate("shell:main:/starting", starting, 4), Err(4));
        assert!(reg.take_prefix("shell:none:").is_empty());
        Ok(())
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::{
            ffi::OsStr,
            sync::mpsc::{self, Receiver},
            time::Duration,
        };
        use tauri::ipc::InvokeResponseBody;

        // kill_all_pty operates on every real shell in this process.
        static REAL_SHELLS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                kill_all_pty();
            }
        }

        fn start(id: &str) -> PtyStart {
            PtyStart {
                session_id: id.into(),
                cwd: std::env::temp_dir(),
                rows: 29,
                cols: 101,
            }
        }
        #[test]
        fn login_shell_sets_terminal_environment() {
            let cmd = login_shell(&start("key"));
            assert_eq!(cmd.get_argv()[1], "-l");
            for (key, value) in [
                ("TERM", "xterm-256color"),
                ("COLORTERM", "truecolor"),
                ("TERM_PROGRAM", "RepoWizard"),
            ] {
                assert_eq!(cmd.get_env(key), Some(OsStr::new(value)));
            }
        }

        async fn shell(id: &str) -> Result<Receiver<PtyEvent>> {
            let (tx, rx) = mpsc::channel();
            let channel = Channel::new(move |body| {
                let InvokeResponseBody::Json(text) = body else {
                    panic!("Expected JSON event")
                };
                let _ = tx.send(serde_json::from_str(&text).unwrap());
                Ok(())
            });
            // Keep interactive tests independent of user login scripts.
            let spec = start(id);
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.env_remove("ENV");
            cmd.cwd(&spec.cwd);
            cmd.arg("-i");
            start_shell(spec, cmd, channel).await?;
            Ok(rx)
        }

        fn next(rx: &Receiver<PtyEvent>) -> PtyEvent {
            rx.recv_timeout(Duration::from_secs(5))
                .expect("missing PTY event")
        }
        fn until_exit(rx: &Receiver<PtyEvent>) -> (Option<i32>, Vec<u8>) {
            let mut output = Vec::new();
            loop {
                match next(rx) {
                    PtyEvent::Data(bytes) => output.extend(bytes),
                    PtyEvent::Exit { code } => return (code, output),
                    PtyEvent::Error(err) => panic!("{err}"),
                }
            }
        }

        #[tokio::test]
        async fn two_keyed_sessions_killing_one_leaves_other_alive() -> Result<()> {
            let _lock = REAL_SHELLS.lock().await;
            let _cleanup = Cleanup;
            let a = shell("a").await?;
            let b = shell("b").await?;
            assert!(shell("b").await.is_err());
            kill_pty("a")?;
            assert!(write_to_pty("a", b"x").is_err());
            write_to_pty("b", b"printf 'still-%s\\n' alive; exit 0\n")?;
            let (code, output) = until_exit(&b);
            assert_eq!(code, Some(0));
            assert!(String::from_utf8_lossy(&output).contains("still-alive"));
            until_exit(&a);
            Ok(())
        }

        #[tokio::test]
        async fn killing_one_window_prefix_leaves_the_other_window_alive() -> Result<()> {
            let _lock = REAL_SHELLS.lock().await;
            let _cleanup = Cleanup;
            // Two windows opened the same folder.
            let first = shell("shell:main:/repo").await?;
            let second = shell("shell:main-2:/repo").await?;
            kill_pty_prefix("");
            kill_pty_prefix("shell:main:");
            assert!(write_to_pty("shell:main:/repo", b"x").is_err());
            until_exit(&first);
            write_to_pty(
                "shell:main-2:/repo",
                b"printf 'still-%s\\n' alive; exit 0\n",
            )?;
            let (code, output) = until_exit(&second);
            assert_eq!(code, Some(0));
            assert!(String::from_utf8_lossy(&output).contains("still-alive"));
            // The freed id can start again.
            let again = shell("shell:main:/repo").await?;
            kill_pty("shell:main:/repo")?;
            until_exit(&again);
            Ok(())
        }

        #[tokio::test]
        async fn initial_size_resize_binary_output_and_exit_code() -> Result<()> {
            let _lock = REAL_SHELLS.lock().await;
            let _cleanup = Cleanup;
            let rx = shell("size").await?;
            write_to_pty("size", b"stty size\n")?;
            let mut output = vec![];
            while !String::from_utf8_lossy(&output).contains("29 101") {
                let PtyEvent::Data(bytes) = next(&rx) else {
                    panic!("shell stopped")
                };
                output.extend(bytes);
            }
            resize_pty("size", 35, 111)?;
            write_to_pty("size", b"stty size; printf '\\377'; exit 7\n")?;
            let (code, output) = until_exit(&rx);
            assert_eq!(code, Some(7));
            assert!(output.contains(&255));
            assert!(String::from_utf8_lossy(&output).contains("35 111"));
            assert!(write_to_pty("size", b"x").is_err());
            Ok(())
        }

        #[tokio::test]
        async fn flow_control_pauses_and_resumes_on_byte_ack() -> Result<()> {
            let _lock = REAL_SHELLS.lock().await;
            let _cleanup = Cleanup;
            let rx = shell("flow").await?;
            write_to_pty("flow", b"head -c 800000 /dev/zero\n")?;
            let mut total = 0;
            let mut zeros = 0;
            while total <= HIGH_WATER {
                let PtyEvent::Data(bytes) = next(&rx) else {
                    panic!("shell stopped")
                };
                total += bytes.len() as u64;
                zeros += bytes.iter().filter(|b| **b == 0).count();
            }
            ack_pty("other", total);
            assert!(matches!(
                rx.recv_timeout(Duration::from_millis(150)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ));
            ack_pty("flow", total);
            while zeros < 800000 {
                let PtyEvent::Data(bytes) = next(&rx) else {
                    panic!("shell stopped")
                };
                zeros += bytes.iter().filter(|b| **b == 0).count();
                ack_pty("flow", bytes.len() as u64);
            }
            assert_eq!(zeros, 800000);
            write_to_pty("flow", b"exit\n")?;
            until_exit(&rx);
            Ok(())
        }

        #[tokio::test]
        async fn kill_all_pty_clears_starting_and_active_slots() -> Result<()> {
            let _lock = REAL_SHELLS.lock().await;
            let _cleanup = Cleanup;
            let a = shell("a").await?;
            let b = shell("b").await?;
            SESSIONS.lock().unwrap().reserve("pending")?;
            kill_all_pty();
            assert!(SESSIONS.lock().unwrap().slots.is_empty());
            until_exit(&a);
            until_exit(&b);
            Ok(())
        }
    }
}
