// Linux amd64, std plus the statically linked system ABI.
use std::{
    collections::HashMap,
    env, fs,
    io::{self, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    os::unix::{
        fs::MetadataExt,
        net::{UnixListener, UnixStream},
        process::{CommandExt, ExitStatusExt},
    },
    process::{self, Command},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAX: usize = 65536;
const OPEN: u8 = 1;
const DATA: u8 = 2;
const FIN: u8 = 3;
const RST: u8 = 4;

// Hold the lock over both header and payload, never over a socket operation.
fn frame(id: u32, kind: u8, bytes: &[u8]) -> io::Result<()> {
    let mut header = [0; 9];
    header[..4].copy_from_slice(&id.to_be_bytes());
    header[4] = kind;
    header[5..].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
    let mut pipe = io::stdout().lock();
    pipe.write_all(&header)?;
    pipe.write_all(bytes)?;
    pipe.flush()
}

struct Stream {
    socket: Arc<UnixStream>,
    inbox: mpsc::Sender<Vec<u8>>,
    finished: u8,
}
type Streams = Arc<Mutex<HashMap<u32, Stream>>>;

fn finish(all: &Streams, id: u32, side: u8) {
    let mut table = all.lock().unwrap();
    if let Some(stream) = table.get_mut(&id) {
        stream.finished |= side;
        if stream.finished == 3 {
            table.remove(&id);
        }
    }
}

fn reset(all: &Streams, id: u32, notify: bool) {
    let entry = all.lock().unwrap().remove(&id);
    if let Some(stream) = entry {
        let _ = stream.socket.shutdown(Shutdown::Both);
        if notify {
            let _ = frame(id, RST, &[]);
        }
    }
}

fn register(all: Streams, id: u32, sock: UnixStream) -> io::Result<()> {
    let socket = Arc::new(sock);
    let (tx, rx) = mpsc::channel();
    all.lock().unwrap().insert(
        id,
        Stream {
            socket: socket.clone(),
            inbox: tx,
            finished: 0,
        },
    );
    frame(id, OPEN, &[])?;
    // Per-stream writes prevent a slow reader from stalling the stdio demux.
    let peers = all.clone();
    let out = socket.clone();
    thread::spawn(move || {
        let mut writer = &*out;
        for bytes in rx {
            // Empty queue item denotes FIN, ordered after all pending DATA.
            if bytes.is_empty() {
                let _ = writer.shutdown(Shutdown::Write);
                finish(&peers, id, 2);
                return;
            }
            if writer.write_all(&bytes).is_err() {
                reset(&peers, id, true);
                return;
            }
        }
    });
    thread::spawn(move || {
        let mut reader = &*socket;
        let mut buf = [0; MAX];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    if all.lock().unwrap().contains_key(&id) {
                        let _ = frame(id, FIN, &[]);
                    }
                    finish(&all, id, 1);
                    return;
                }
                Ok(n) if frame(id, DATA, &buf[..n]).is_ok() => (),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => (),
                _ => {
                    reset(&all, id, true);
                    return;
                }
            }
        }
    });
    Ok(())
}

fn ready() -> io::Result<()> {
    let mut err = io::stderr().lock();
    err.write_all(b"READY\n")?;
    err.flush()
}

fn relay(path: &str) -> io::Result<()> {
    let listener = UnixListener::bind(path)?;
    let all = Streams::default();
    let peers = all.clone();
    ready()?;
    thread::spawn(move || {
        for (id, sock) in (1..=u32::MAX).zip(listener.incoming()) {
            if sock.and_then(|s| register(peers.clone(), id, s)).is_err() {
                process::exit(1);
            }
        }
    });
    let mut input = io::stdin().lock();
    let mut h = [0; 9];
    while input.read_exact(&mut h).is_ok() {
        let id = u32::from_be_bytes(h[..4].try_into().unwrap());
        let size = u32::from_be_bytes(h[5..].try_into().unwrap()) as usize;
        if size > MAX {
            break;
        }
        let mut bytes = vec![0; size];
        if input.read_exact(&mut bytes).is_err() {
            break;
        }
        match h[4] {
            OPEN => (), // Only the guest opens streams.
            DATA if size == 0 => (),
            DATA | FIN => {
                if h[4] == FIN {
                    bytes.clear();
                }
                if let Some(s) = all.lock().unwrap().get(&id) {
                    let _ = s.inbox.send(bytes);
                }
            }
            RST => reset(&all, id, false),
            _ => break,
        }
    }
    for (_, s) in all.lock().unwrap().drain() {
        let _ = s.socket.shutdown(Shutdown::Both);
    }
    fs::remove_file(path)
}

fn forward(tcp: TcpStream, uds: UnixStream) {
    thread::scope(|scope| {
        scope.spawn(|| {
            let _ = io::copy(&mut &tcp, &mut &uds);
            let _ = uds.shutdown(Shutdown::Write);
        });
        let _ = io::copy(&mut &uds, &mut &tcp);
        let _ = tcp.shutdown(Shutdown::Write);
    });
}

fn bridge(path: &str) -> io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", 18080))?;
    ready()?;
    for socket in listener.incoming() {
        let tcp = socket?;
        let path = path.to_owned();
        thread::spawn(move || {
            if let Ok(uds) = UnixStream::connect(path) {
                forward(tcp, uds);
            }
        });
    }
    Ok(())
}

extern "C" {
    fn prctl(option: i32, ...) -> i32;
    fn setsid() -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
    fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
}

fn descendants() -> io::Result<Vec<(i32, i32)>> {
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for item in fs::read_dir("/proc")?.flatten() {
        let Ok(pid) = item.file_name().to_string_lossy().parse::<i32>() else {
            continue;
        };
        let Ok(stat) = fs::read(item.path().join("stat")) else {
            continue;
        };
        // comm can contain arbitrary bytes, spaces and parentheses.
        let tail = stat.rsplit(|b| *b == b')').next().unwrap();
        if let Some(parent) = String::from_utf8_lossy(tail)
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<i32>().ok())
        {
            children.entry(parent).or_default().push(pid);
        }
    }
    let mut queue = Vec::new();
    let mut parent = process::id() as i32;
    let mut index = 0;
    loop {
        if let Some(kids) = children.remove(&parent) {
            queue.extend(kids.into_iter().map(|pid| (pid, parent)));
        }
        if index == queue.len() {
            break;
        }
        parent = queue[index].0;
        index += 1;
    }
    Ok(queue)
}

fn is_solver_runtime(pid: i32, parent: i32, solver: i32, cmd: &str) -> bool {
    if pid == solver {
        return true;
    }
    if cmd != "/opt/solver/codex" || parent != solver {
        return false;
    }
    match (
        fs::metadata(format!("/proc/{pid}/exe")),
        fs::metadata("/opt/solver/codex-code-mode-host"),
    ) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => false,
    }
}

fn terminate(queue: &[(i32, i32)]) {
    for &(pid, _) in queue {
        unsafe {
            kill(pid, 9);
        }
    }
}

fn watchdog(args: &[String]) -> io::Result<i32> {
    let (limit, args) = if args[0] == "--cmd-limit" {
        (args[1].parse::<f64>().unwrap(), &args[2..])
    } else {
        (600.0, args)
    };
    let epoch = args[0].parse::<f64>().unwrap();
    assert!(epoch.is_finite() && limit.is_finite() && limit > 0.);
    if unsafe { prctl(36, 1usize, 0usize, 0usize, 0usize) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let deadline = Instant::now()
        + Duration::from_secs_f64(
            (epoch
                - SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_secs_f64())
            .max(0.),
        );
    let mut cmd = Command::new(&args[1]);
    cmd.args(&args[2..]);
    unsafe {
        cmd.pre_exec(|| {
            if setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    let solver = child.id() as i32;
    let mut started = HashMap::new();
    let tick = Duration::from_millis(if limit < 5. { 25 } else { 200 });
    loop {
        let rc = child.try_wait()?;
        let queue = descendants()?;
        let now = Instant::now();
        started = queue
            .iter()
            .filter(|&&(p, parent)| !is_solver_runtime(p, parent, solver, &args[1]))
            .map(|&(p, _)| (p, *started.get(&p).unwrap_or(&now)))
            .collect();
        let wall = now >= deadline;
        if rc.is_some()
            || wall
            || started
                .values()
                .any(|&t| now.duration_since(t).as_secs_f64() >= limit)
        {
            terminate(&queue);
            if rc.is_none() {
                let _ = child.kill();
                child.wait()?;
            }
            // A fork racing the scan is reparented here. Reap adopted children
            // too, including when container PID 1 does not collect zombies.
            loop {
                let n = unsafe { waitpid(-1, std::ptr::null_mut(), 1) };
                if n < 0 {
                    if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    break;
                }
                if n == 0 {
                    terminate(&descendants()?);
                    thread::sleep(Duration::from_millis(5));
                }
            }
            return Ok(match rc {
                Some(s) => s.code().unwrap_or_else(|| 128 + s.signal().unwrap()),
                None if wall => 142,
                None => 124,
            });
        }
        thread::sleep(tick.min(deadline - now));
    }
}

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args[0].as_str() {
        "bridge" if args[1] == "--socket" && args.len() == 3 => bridge(&args[2]),
        "bridge" if args[1] == "--socket" && args.get(3).map(String::as_str) == Some("--relay") => {
            relay(&args[2])
        }
        "watchdog" => process::exit(watchdog(&args[1..])?),
        _ => process::exit(2),
    }
}
