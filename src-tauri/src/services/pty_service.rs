use crate::types::CommandStreamEvent;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use portable_pty::{ChildKiller, CommandBuilder, NativePtySystem, PtyPair, PtySize, PtySystem};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;
use tauri::ipc::Channel;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, Duration};

const PTY_WRITE_QUEUE_CAPACITY: usize = 64;

struct WriteRequest {
    bytes: Vec<u8>,
    reply: oneshot::Sender<Result<()>>,
}

struct PtySession {
    master: Box<dyn portable_pty::MasterPty + Send>,
    write_tx: mpsc::Sender<WriteRequest>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

enum SlotState<T> {
    Empty,
    Starting { generation: u64 },
    Active { generation: u64, session: T },
}

struct PtyRegistry<T> {
    next_gen: u64,
    slot: SlotState<T>,
}

impl<T> PtyRegistry<T> {
    const fn new() -> Self {
        Self {
            next_gen: 0,
            slot: SlotState::Empty,
        }
    }

    fn reserve(&mut self) -> Result<u64> {
        match self.slot {
            SlotState::Empty => {
                self.next_gen = self.next_gen.wrapping_add(1);
                let generation = self.next_gen;
                self.slot = SlotState::Starting { generation };
                Ok(generation)
            }
            SlotState::Starting { .. } | SlotState::Active { .. } => {
                Err(anyhow!("A PTY session is already running."))
            }
        }
    }

    fn activate(&mut self, generation: u64, session: T) -> std::result::Result<(), T> {
        match self.slot {
            SlotState::Starting { generation: g } if g == generation => {
                self.slot = SlotState::Active {
                    generation,
                    session,
                };
                Ok(())
            }
            _ => Err(session),
        }
    }

    fn clear_if_generation(&mut self, generation: u64) -> Option<T> {
        let matches = match &self.slot {
            SlotState::Starting { generation: g } | SlotState::Active { generation: g, .. } => {
                *g == generation
            }
            SlotState::Empty => false,
        };
        if !matches {
            return None;
        }
        match std::mem::replace(&mut self.slot, SlotState::Empty) {
            SlotState::Active { session, .. } => Some(session),
            SlotState::Starting { .. } | SlotState::Empty => None,
        }
    }

    fn clear_any(&mut self) -> Option<T> {
        match std::mem::replace(&mut self.slot, SlotState::Empty) {
            SlotState::Active { session, .. } => Some(session),
            SlotState::Starting { .. } | SlotState::Empty => None,
        }
    }

    fn active(&self) -> Option<&T> {
        match &self.slot {
            SlotState::Active { session, .. } => Some(session),
            SlotState::Starting { .. } | SlotState::Empty => None,
        }
    }
}

static PTY_REGISTRY: Lazy<Mutex<PtyRegistry<PtySession>>> =
    Lazy::new(|| Mutex::new(PtyRegistry::new()));

fn spawn_writer_worker<W: Write + Send + 'static>(mut writer: W) -> mpsc::Sender<WriteRequest> {
    let (tx, mut rx) = mpsc::channel::<WriteRequest>(PTY_WRITE_QUEUE_CAPACITY);
    tokio::task::spawn_blocking(move || {
        while let Some(req) = rx.blocking_recv() {
            let res = writer
                .write_all(&req.bytes)
                .map_err(|e| anyhow!("Failed to write to PTY: {}", e))
                .and_then(|()| {
                    writer
                        .flush()
                        .map_err(|e| anyhow!("Failed to flush PTY: {}", e))
                });
            let _ = req.reply.send(res);
        }
    });
    tx
}

async fn send_bytes_to_writer(tx: &mpsc::Sender<WriteRequest>, bytes: Vec<u8>) -> Result<()> {
    let (reply_tx, reply_rx) = oneshot::channel();
    tx.send(WriteRequest {
        bytes,
        reply: reply_tx,
    })
    .await
    .map_err(|_| anyhow!("PTY writer closed"))?;
    reply_rx
        .await
        .map_err(|_| anyhow!("PTY writer terminated before acknowledging write"))?
}

fn teardown_session(mut session: PtySession) {
    let _ = session.killer.kill();
    drop(session);
}

fn clear_pty_if_generation(generation: u64) {
    let removed = PTY_REGISTRY.lock().unwrap().clear_if_generation(generation);
    if let Some(session) = removed {
        drop(session);
    }
}

pub async fn write_to_pty(text: String) -> Result<()> {
    let write_tx = {
        let registry = PTY_REGISTRY.lock().unwrap();
        registry.active().map(|session| session.write_tx.clone())
    };
    if let Some(tx) = write_tx {
        send_bytes_to_writer(&tx, text.into_bytes()).await?;
    }
    Ok(())
}

pub fn kill_pty() -> Result<()> {
    let removed = PTY_REGISTRY.lock().unwrap().clear_any();
    if let Some(session) = removed {
        teardown_session(session);
    }
    Ok(())
}

pub fn resize_pty(rows: u16, cols: u16) -> Result<()> {
    let registry = PTY_REGISTRY.lock().unwrap();
    if let Some(session) = registry.active() {
        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| anyhow!("Failed to resize PTY: {}", e))
    } else {
        Ok(())
    }
}

pub async fn start_pty_session(
    cwd: &Path,
    command: Option<String>,
    on_event: Channel<CommandStreamEvent>,
) -> Result<()> {
    let generation = PTY_REGISTRY.lock().unwrap().reserve()?;
    let cwd_owned = cwd.to_path_buf();

    let spawn_result = tokio::task::spawn_blocking(move || {
        let pty_system = NativePtySystem::default();
        let pair = pty_system.openpty(PtySize::default())?;

        let mut cmd = if cfg!(target_os = "windows") {
            CommandBuilder::new("cmd.exe")
        } else {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "sh".to_string());
            CommandBuilder::new(shell)
        };
        cmd.cwd(cwd_owned);
        cmd.env("TERM", "xterm-256color");

        let PtyPair { master, slave } = pair;
        let child = slave.spawn_command(cmd)?;
        let killer = child.clone_killer();
        let reader = master.try_clone_reader()?;
        let writer = master.take_writer()?;
        drop(slave);
        Ok::<_, anyhow::Error>((master, writer, reader, child, killer))
    })
    .await;

    let (master, writer, mut reader, mut child, killer) = match spawn_result {
        Ok(Ok(parts)) => parts,
        Ok(Err(err)) => {
            clear_pty_if_generation(generation);
            return Err(err);
        }
        Err(join_err) => {
            clear_pty_if_generation(generation);
            return Err(anyhow!("Failed to spawn PTY session task: {}", join_err));
        }
    };

    let write_tx = spawn_writer_worker(writer);
    let initial_write_tx = write_tx.clone();
    let session = PtySession {
        master,
        write_tx,
        killer,
    };

    let activation = PTY_REGISTRY.lock().unwrap().activate(generation, session);
    if let Err(stale_session) = activation {
        teardown_session(stale_session);
        tokio::task::spawn_blocking(move || {
            let _ = child.wait();
        });
        return Err(anyhow!("PTY session was cancelled during startup."));
    }

    let reader_channel = on_event.clone();
    tokio::task::spawn_blocking(move || {
        let mut buffer = [0; 2048];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    if reader_channel
                        .send(CommandStreamEvent::Stdout(buffer[..n].to_vec()))
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let finish_channel = on_event;
    tokio::task::spawn_blocking(move || {
        let _ = child.wait();
        clear_pty_if_generation(generation);
        let _ = finish_channel.send(CommandStreamEvent::Finish(
            "Shell session ended.".to_string(),
        ));
    });

    if let Some(command_to_run) = command {
        sleep(Duration::from_millis(100)).await;
        let still_active = {
            let registry = PTY_REGISTRY.lock().unwrap();
            matches!(
                registry.slot,
                SlotState::Active { generation: g, .. } if g == generation
            )
        };
        if still_active {
            if let Err(err) = send_bytes_to_writer(
                &initial_write_tx,
                format!("{command_to_run}\n").into_bytes(),
            )
            .await
            {
                clear_pty_if_generation(generation);
                return Err(err);
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn generation_guard_prevents_stale_exit_from_clearing_replacement_session() -> Result<()> {
        let mut reg: PtyRegistry<&'static str> = PtyRegistry::new();

        let gen1 = reg.reserve()?;
        assert!(reg.activate(gen1, "session-1").is_ok());
        assert_eq!(reg.active(), Some(&"session-1"));

        // Kill session 1 and immediately start session 2.
        let killed = reg.clear_any();
        assert_eq!(killed, Some("session-1"));

        let gen2 = reg.reserve()?;
        assert_ne!(gen1, gen2);
        assert!(reg.activate(gen2, "session-2").is_ok());

        // Late waiter from session 1 must NOT clear session 2.
        assert_eq!(reg.clear_if_generation(gen1), None);
        assert_eq!(reg.active(), Some(&"session-2"));

        // Matching generation 2 clears cleanly.
        assert_eq!(reg.clear_if_generation(gen2), Some("session-2"));
        assert_eq!(reg.active(), None);
        Ok(())
    }

    #[test]
    fn concurrent_reserve_is_rejected_and_startup_failure_frees_slot() -> Result<()> {
        let mut reg: PtyRegistry<u32> = PtyRegistry::new();
        let gen1 = reg.reserve()?;
        assert!(reg.reserve().is_err());

        // Cleanup after launch failure frees the slot.
        assert_eq!(reg.clear_if_generation(gen1), None);
        let gen2 = reg.reserve()?;
        assert!(gen2 > gen1);

        // Kill during startup causes stale activation to fail and return the session.
        assert_eq!(reg.clear_any(), None);
        assert_eq!(reg.activate(gen2, 42), Err(42));
        assert_eq!(reg.active(), None);
        Ok(())
    }

    #[tokio::test]
    async fn offloaded_writer_writes_and_flushes_asynchronously() -> Result<()> {
        struct RecordingWriter(Arc<Mutex<Vec<u8>>>);
        impl Write for RecordingWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let buf = Arc::new(Mutex::new(Vec::new()));
        let tx = spawn_writer_worker(RecordingWriter(Arc::clone(&buf)));
        send_bytes_to_writer(&tx, b"echo hi\n".to_vec()).await?;
        assert_eq!(&*buf.lock().unwrap(), b"echo hi\n");
        drop(tx);
        Ok(())
    }
}
