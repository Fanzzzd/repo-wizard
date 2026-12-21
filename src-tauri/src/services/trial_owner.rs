//! Work belongs to the surface that started it. A Desktop window can be
//! destroyed while its run is still working. Nothing would then be left to
//! stop that run or to show it, and it would keep the folder locked. Every
//! command that starts work therefore holds a claim for its window:
//! destroying the window stops the claimed work, and app exit waits for the
//! claims to be dropped so no step stays recorded as running.
use super::{check_service, trial_engine, trial_task as task};
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Work {
    /// A run or a recheck that holds the folder lock.
    Trial,
    /// A check of the folder itself.
    Check,
}
impl Work {
    fn stop(self, id: &str) {
        match self {
            Work::Trial => {
                trial_engine::cancel_trial(id);
            }
            Work::Check => check_service::cancel_check(id),
        }
    }
}

struct Entry {
    owner: String,
    work: Option<(Work, String)>,
    stopped: bool,
}
#[derive(Default)]
struct Claims {
    next: u64,
    held: HashMap<u64, Entry>,
}
static CLAIMS: LazyLock<(Mutex<Claims>, Condvar)> = LazyLock::new(Default::default);

/// Held by a command for as long as its work can still change state.
pub struct Claim(u64);

pub fn claim(owner: &str) -> Claim {
    let mut claims = CLAIMS.0.lock().unwrap();
    claims.next += 1;
    let id = claims.next;
    claims.held.insert(
        id,
        Entry {
            owner: owner.to_owned(),
            work: None,
            stopped: false,
        },
    );
    Claim(id)
}

/// Records the work a claim covers. Returns true when the owner is already
/// gone, after asking that work to stop.
fn at(claim: u64, work: Work, id: &str) -> bool {
    {
        let mut claims = CLAIMS.0.lock().unwrap();
        let Some(entry) = claims.held.get_mut(&claim) else {
            return false;
        };
        if !matches!(&entry.work, Some((kind, known)) if *kind == work && known == id) {
            entry.work = Some((work, id.to_owned()));
        }
        if !entry.stopped {
            return false;
        }
    }
    work.stop(id);
    true
}

impl Claim {
    /// Call when the work starts and again whenever it reports progress. A
    /// run that had not registered when its owner left cannot be stopped at
    /// that moment, so the next report stops it.
    pub fn at(&self, work: Work, id: &str) -> bool {
        at(self.0, work, id)
    }
    /// Passes events on while keeping one piece of work covered.
    pub fn cover<E>(
        &self,
        work: Work,
        id: &str,
        out: impl Fn(E) + Send + Sync + 'static,
    ) -> impl Fn(E) + Send + Sync + 'static {
        let (claim, id) = (self.0, id.to_owned());
        at(claim, work, &id);
        move |event| {
            at(claim, work, &id);
            out(event);
        }
    }
    /// Passes task events on while following the run each one names. A step
    /// can start further runs when it is steered, and each is covered.
    pub fn follow(&self, out: impl Fn(task::TaskEvent) + Send + Sync + 'static) -> task::Emit {
        let claim = self.0;
        Arc::new(move |event| {
            let run = match &event {
                task::TaskEvent::Started(active) => &active.run_id,
                task::TaskEvent::Progress { run_id, .. } => run_id,
            };
            at(claim, Work::Trial, run);
            out(event);
        })
    }
}
impl Drop for Claim {
    fn drop(&mut self) {
        CLAIMS.0.lock().unwrap().held.remove(&self.0);
        CLAIMS.1.notify_all();
    }
}

fn stop(which: impl Fn(&Entry) -> bool) {
    let work: Vec<_> = {
        let mut claims = CLAIMS.0.lock().unwrap();
        claims
            .held
            .values_mut()
            .filter(|entry| which(entry))
            .filter_map(|entry| {
                entry.stopped = true;
                entry.work.clone()
            })
            .collect()
    };
    for (work, id) in work {
        work.stop(&id);
    }
}

/// Stops the work of an owner that no longer exists.
pub fn release(owner: &str) {
    stop(|entry| entry.owner == owner);
}

/// Stops all claimed work and waits until every claim is dropped. Returns
/// false when the limit passes first; crash recovery then settles the rest
/// on the next start.
pub fn settle(limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        stop(|_| true);
        let claims = CLAIMS.0.lock().unwrap();
        if claims.held.is_empty() {
            return true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        let pause = left.min(Duration::from_millis(50));
        drop(CLAIMS.1.wait_timeout(claims, pause).unwrap());
    }
}
