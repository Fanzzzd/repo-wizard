//! The pipe is owned only by the harness. EOF also fires on abrupt exit,
//! when neither a Tokio cancellation handler nor a Rust destructor can run.
#[cfg(unix)]
pub(super) struct ProcessGroup {
    pgid: i32,
    watcher: std::process::Child,
}
#[cfg(unix)]
impl ProcessGroup {
    pub fn watch(child: &tokio::process::Child) -> std::io::Result<Self> {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        let pgid = child
            .id()
            .and_then(|id| i32::try_from(id).ok())
            .filter(|id| *id > 1)
            .ok_or_else(|| std::io::Error::other("Missing child process group"))?;
        let watcher = Command::new("/bin/sh")
            .env_clear()
            .args([
                "-c",
                // Omit `--`: dash's POSIX `kill` builtin rejects `--` after `-9`.
                "read done || kill -9 -\"$1\"",
                "rw-watch",
                &pgid.to_string(),
            ])
            .process_group(0)
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .stdout(Stdio::null())
            .spawn()?;
        Ok(Self { pgid, watcher })
    }
}
#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        use std::io::Write;
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        // SAFETY: the child was spawned with process_group(0), pgid > 1.
        unsafe {
            kill(-self.pgid, 9);
        }
        if let Some(mut stdin) = self.watcher.stdin.take() {
            let _ = stdin.write_all(b"done\n");
        }
        let _ = self.watcher.wait();
    }
}
