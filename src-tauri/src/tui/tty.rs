//! Terminal loss. When a terminal window closes or an SSH session drops, the
//! pty master goes away. From then on a read returns zero bytes, a write
//! fails, and on macOS opening /dev/tty blocks. crossterm retries the empty
//! read without end and opens /dev/tty to measure the screen, so the session
//! has to notice the hangup itself and keep the dead terminal away from
//! crossterm.
use std::{io, thread, time::Duration};
use tokio::sync::mpsc;

/// Exit status after a hangup, as a shell reports SIGHUP.
pub const HANGUP: u8 = 129;
/// How often the watch looks, and how long a clean shutdown may take before
/// the process ends anyway. Together they stay under five seconds.
const WATCH: Duration = Duration::from_millis(200);
const GRACE: Duration = Duration::from_secs(4);

#[cfg(unix)]
mod sys {
    use std::ffi::c_int;

    #[repr(C)]
    struct PollFd {
        fd: c_int,
        events: i16,
        revents: i16,
    }
    #[cfg(any(
        target_os = "linux",
        target_os = "android",
        target_os = "solaris",
        target_os = "illumos"
    ))]
    type Count = std::ffi::c_ulong;
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "solaris",
        target_os = "illumos"
    )))]
    type Count = std::ffi::c_uint;

    pub const IN: i16 = 0x1;
    pub const OUT: i16 = 0x4;
    const ERR: i16 = 0x8;
    const HUP: i16 = 0x10;
    const NVAL: i16 = 0x20;

    unsafe extern "C" {
        fn poll(fds: *mut PollFd, count: Count, timeout_ms: c_int) -> c_int;
    }

    /// True once the descriptor reports a hangup, an error or that it is
    /// closed. macOS reports a hangup only for a direction that was asked
    /// for, so `events` is never 0. A wait cut short by a signal is looked at
    /// again without waiting, so "not hung" is always a real answer.
    pub fn hung(fd: c_int, events: i16, timeout_ms: c_int) -> bool {
        for wait in [timeout_ms, 0, 0] {
            let mut entry = PollFd {
                fd,
                events,
                revents: 0,
            };
            // SAFETY: `entry` is one valid pollfd for the duration of the call.
            if unsafe { poll(&mut entry, 1, wait) } >= 0 {
                return entry.revents & (HUP | ERR | NVAL) != 0;
            }
        }
        false
    }
}

/// Waits for input on stdin and says whether the terminal behind it went
/// away. After `Some(false)` a read cannot meet a hung-up terminal. `None`
/// where there is no probe: the caller does the waiting.
#[cfg(unix)]
pub fn wait_input(timeout: Duration) -> Option<bool> {
    Some(sys::hung(0, sys::IN, timeout.as_millis() as i32))
}
#[cfg(not(unix))]
pub fn wait_input(_: Duration) -> Option<bool> {
    None
}

#[cfg(unix)]
pub fn input_lost() -> bool {
    sys::hung(0, sys::IN, 0)
}
#[cfg(unix)]
pub fn output_lost() -> bool {
    sys::hung(1, sys::OUT, 0)
}
#[cfg(not(unix))]
pub fn input_lost() -> bool {
    false
}
#[cfg(not(unix))]
pub fn output_lost() -> bool {
    false
}
pub fn lost() -> bool {
    input_lost() || output_lost()
}

/// A failed read or write that means the terminal is gone: a closed pipe, or
/// EIO or ENXIO from a pty whose master closed.
pub fn is_loss(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof | io::ErrorKind::WriteZero
    ) || (cfg!(unix) && matches!(err.raw_os_error(), Some(5 | 6)))
}

/// Reports a hangup once, from a thread that touches nothing but `poll`. The
/// main loop may be inside a terminal call when the terminal goes, so after
/// the report the watch gives the session a bounded time to stop its run and
/// then ends the process. The folder lock goes with the process, and a run
/// that was cut short is recovered by the next session, as after a crash.
pub fn watch() -> mpsc::UnboundedReceiver<()> {
    let (tx, rx) = mpsc::unbounded_channel();
    thread::spawn(move || {
        while !tx.is_closed() {
            if lost() {
                let _ = tx.send(());
                thread::sleep(GRACE);
                std::process::exit(HANGUP.into());
            }
            thread::sleep(WATCH);
        }
    });
    rx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_pipes_and_dead_ptys_count_as_terminal_loss() {
        assert!(is_loss(&io::ErrorKind::BrokenPipe.into()));
        assert!(is_loss(&io::ErrorKind::UnexpectedEof.into()));
        #[cfg(unix)]
        for code in [5, 6] {
            assert!(is_loss(&io::Error::from_raw_os_error(code)));
        }
        assert!(!is_loss(&io::ErrorKind::PermissionDenied.into()));
        assert!(!is_loss(&io::ErrorKind::Interrupted.into()));
    }

    #[cfg(unix)]
    #[test]
    fn a_closed_pipe_end_reports_a_hangup_and_an_open_one_does_not() -> io::Result<()> {
        use std::os::fd::AsRawFd;
        let (read, write) = io::pipe()?;
        assert!(!sys::hung(read.as_raw_fd(), sys::IN, 0));
        assert!(!sys::hung(write.as_raw_fd(), sys::OUT, 0));
        drop(write);
        assert!(sys::hung(read.as_raw_fd(), sys::IN, 50));
        Ok(())
    }
}
