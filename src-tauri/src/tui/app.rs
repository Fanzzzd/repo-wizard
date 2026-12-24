use crossterm::event::{KeyCode as Key, KeyEvent, KeyModifiers};
use repo_wizard::services::trial_task::{FileStat, Step, StepState, Task};
use repo_wizard::services::{
    trial_check::VerdictId, trial_engine::TrialReceipt, trial_sanitize::sanitize_plain,
};
use std::path::PathBuf;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Overlay {
    Diff,
    Files,
    Help,
    History,
    Output,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Run,
    Amend,
    Retry,
    Accept(bool),
    Use(u64),
    Back,
    Redo,
    Preview(i8),
    Undo,

    Check,
    Shell,
    Cancel,
    Clear,
    Quit,
    Trust,
    Allow,
    Deny,
    Refresh,
}

pub const TRUST: &str = "Trial copy is not a sandbox. Agent, setup and check run with your OS permissions and can affect things outside this folder. Trust this folder?";

#[derive(Default)]
pub struct Goal {
    pub text: String,
    pub cursor: usize,
    pub pasted: bool,
}
impl Goal {
    pub fn insert(&mut self, text: &str) {
        let clean =
            sanitize_plain(&text.replace("\r\n", "\n").replace('\r', "\n")).replace('\t', "    ");
        self.text.insert_str(self.cursor, &clean);
        self.cursor += clean.len();
        // Combining characters or a ZWJ can join the new text to its right neighbour.
        self.cursor = self
            .text
            .grapheme_indices(true)
            .map(|(i, _)| i)
            .find(|i| *i >= self.cursor)
            .unwrap_or(self.text.len());
    }
    fn edit(&mut self, key: Key, ctrl: bool) {
        let before = &self.text[..self.cursor];
        let prev = before
            .grapheme_indices(true)
            .next_back()
            .map_or(0, |(i, _)| i);
        let start = before.rfind('\n').map_or(0, |i| i + 1);
        match (key, ctrl) {
            (Key::Left, _) => self.cursor = prev,
            (Key::Right, _) => {
                self.cursor += self.text[self.cursor..]
                    .graphemes(true)
                    .next()
                    .map_or(0, str::len)
            }
            (Key::Delete, _) | (Key::Char('d'), true) => {
                if let Some(g) = self.text[self.cursor..].graphemes(true).next() {
                    self.text.drain(self.cursor..self.cursor + g.len());
                }
            }
            (Key::Up | Key::Down, _) => {
                let column = before[start..].graphemes(true).count();
                let (offset, line) = if key == Key::Up {
                    if start == 0 {
                        return;
                    }
                    let prev = &before[..start - 1];
                    let pos = prev.rfind('\n').map_or(0, |i| i + 1);
                    (pos, &prev[pos..])
                } else {
                    let Some(next) = self.text[self.cursor..].find('\n') else {
                        return;
                    };
                    let pos = self.cursor + next + 1;
                    (pos, self.text[pos..].split('\n').next().unwrap())
                };
                self.cursor = offset
                    + line
                        .graphemes(true)
                        .take(column)
                        .map(str::len)
                        .sum::<usize>();
            }
            (Key::Home, _) => self.cursor = start,
            (Key::End, _) => {
                self.cursor += self.text[self.cursor..].split('\n').next().unwrap().len()
            }
            (Key::Backspace, _) | (Key::Char('u' | 'w'), true) => {
                let from = match key {
                    Key::Char('u') => start,
                    Key::Char('w') => before
                        .trim_end()
                        .grapheme_indices(true)
                        .rev()
                        .find(|(_, g)| g.trim().is_empty())
                        .map_or(0, |(i, g)| i + g.len()),
                    _ => prev,
                };
                self.text.drain(from..self.cursor);
                self.cursor = from;
            }
            (Key::Char('j'), true) | (Key::Char('\n'), _) => self.insert("\n"),
            (Key::Char(c), false) => self.insert(&c.to_string()),
            _ => (),
        }
    }
}

pub struct Folder {
    pub root: PathBuf,
    pub branch: String,
    pub command: Option<String>,
    pub setup: Option<String>,
    pub trusted: bool,
}

#[derive(Default)]
pub struct Turn {
    pub prompt: String,
    pub goal: Goal,
    pub result: Option<TrialReceipt>,
    pub files: Vec<FileStat>,
    pub delta: Vec<FileStat>,
    pub run_id: Option<String>,
    pub cancelling: bool,
    pub elapsed: u64,
    pub step: String,
    pub notice: String,
    pub checking: bool,
    pub amending: bool,
}
impl Turn {
    pub fn totals(&self) -> (usize, usize) {
        self.files
            .iter()
            .fold((0, 0), |(a, r), f| (a + f.added, r + f.removed))
    }
    pub fn pending(&self) -> bool {
        self.result.as_ref().is_some_and(TrialReceipt::can_accept)
    }
    pub fn applied(&self) -> bool {
        self.result
            .as_ref()
            .is_some_and(|r| r.verdict_id == VerdictId::Applied)
    }
}
pub struct App {
    pub project: String,
    pub agent: String,
    pub demo: bool,
    pub folder: Folder,
    pub turn: Turn,
    pub task: Task,
    pub preview: Option<u64>,
    pub overlay: Option<Overlay>,
    pub scroll: usize,
    pub file: usize,
    pub latest: bool,
    pub confirm: Option<(Effect, String)>,
    pub after_trust: Option<Effect>,
    pub permission: Option<(String, String)>,
    pub quit_armed: bool,
    pub quitting: bool,
}
pub const COMMANDS: &[(&str, &str)] = &[
    ("/diff", "Whole change"),
    ("/diff step", "This step (also /latest)"),
    ("/files", "List changed files"),
    ("/accept", "Write current change after confirmation"),
    ("/accept anyway", "Confirm without a passing check"),
    ("/history", "Show all steps, including branches"),
    ("/use ", "Continue from step number N"),
    ("/back", "Move back one pending step"),
    ("/redo", "Restore the last step set aside"),
    ("/retry", "Retry this instruction, replay if stale"),
    ("/output", "Show check output"),
    ("/check", "Recheck in a fresh copy"),
    ("/undo", "Undo last write (also /undo-write)"),
    ("/clear", "Discard pending proposals and branches"),
    ("/shell", "Shell in your folder"),
    ("/help", "List commands and keys"),
    ("/quit", "Quit (also /exit)"),
    ("/latest", "This step"),
    ("/undo-write", "Undo last write"),
    ("/exit", "Quit"),
];
pub const HELP: &[&str] = &[
    "Enter sends text. Ctrl+J or Shift+Enter adds a line.",
    "Up/Down preview steps. Esc returns or stops a run.",
    "Tab completes commands or opens the diff.",
    "Left/Right change file. Tab switches scope.",
    "Ctrl+C stops or clears. Ctrl+D quits. // sends a slash.",
    "Ctrl+P reviews a pending agent permission request.",
    "Sending while working restarts and may cost more.",
    "A passing check does not prove the change is right.",
];
impl App {
    pub fn busy(&self) -> bool {
        self.turn.run_id.is_some()
    }
    pub fn selected(&self) -> Option<&Step> {
        if let Some(n) = self.preview {
            return self.task.steps.iter().find(|s| s.ordinal == n);
        }
        self.task.current().or_else(|| {
            self.task
                .step(self.task.folder_line.context_head.as_deref()?)
                .ok()
        })
    }
    pub fn files(&self) -> &[FileStat] {
        if self.latest {
            &self.turn.delta
        } else {
            &self.turn.files
        }
    }
    pub fn open(&mut self, view: Overlay) {
        self.overlay = Some(view);
        self.scroll = 0;
        self.file = 0;
        self.latest = false;
    }
    pub fn paste(&mut self, text: &str) {
        self.quit_armed = false;
        if self.overlay.is_none() && self.confirm.is_none() {
            self.turn.goal.insert(text);
            self.turn.goal.pasted = true;
        }
    }
    fn overlay_key(&mut self, view: Overlay, key: Key) {
        let count = self.files().len();
        match key {
            Key::Esc => {
                self.overlay = None;
                self.scroll = 0;
            }
            Key::Down | Key::PageDown => {
                self.scroll = self
                    .scroll
                    .saturating_add(if key == Key::Down { 1 } else { 10 })
            }
            Key::Up | Key::PageUp => {
                self.scroll = self
                    .scroll
                    .saturating_sub(if key == Key::Up { 1 } else { 10 })
            }
            Key::Home => self.scroll = 0,
            Key::Tab | Key::Char('s') if view == Overlay::Diff => {
                self.latest = !self.latest;
                self.scroll = 0;
                self.file = 0;
            }
            Key::Left | Key::Right if view == Overlay::Diff && count > 0 => {
                self.file = (self.file + if key == Key::Left { count - 1 } else { 1 }) % count;
                self.scroll = 0;
            }
            _ => (),
        }
    }
    fn command(&mut self) -> Option<Effect> {
        use Effect::*;
        let name = self.turn.goal.text.clone();
        if self.turn.goal.pasted || name.contains('\n') {
            self.turn.notice = "Pasted or multiline commands cannot run. Ctrl+U clears.".into();
            return None;
        }
        let target = name
            .strip_prefix("/use ")
            .and_then(|n| n.parse::<u64>().ok());
        if target.is_none() && (!COMMANDS.iter().any(|(cmd, _)| *cmd == name) || name == "/use ") {
            self.turn.notice = format!("Unknown command {name}. Type /help.");
            return None;
        }
        self.turn.goal = Goal::default();
        match name.as_str() {
            "/diff" | "/diff step" | "/latest" | "/files" => {
                self.open(if name == "/files" {
                    Overlay::Files
                } else {
                    Overlay::Diff
                });
                self.latest = matches!(name.as_str(), "/diff step" | "/latest");
            }
            "/history" => self.open(Overlay::History),
            "/output" => self.open(Overlay::Output),
            "/help" => self.open(Overlay::Help),
            "/quit" | "/exit" => return Some(Quit),
            _ if self.busy() => self.turn.notice = "Esc stops the current run.".into(),
            _ if target.is_some() => return target.map(Use),
            _ if self.preview.is_some() => {
                self.turn.notice = "Read-only preview. Esc returns. /use N continues.".into()
            }
            "/check" => return Some(Check),
            "/retry" => return Some(Retry),
            "/shell" => return Some(Shell),
            "/back" => return Some(Back),
            "/redo" => return Some(Redo),
            "/accept" | "/accept anyway" => {
                let Some(r) = self.turn.result.as_ref().filter(|r| {
                    r.can_accept()
                        && self.task.pointer.is_some()
                        && self.task.last_attempt.is_none()
                }) else {
                    self.turn.notice = "No current proposal to accept.".into();
                    return None;
                };
                let anyway = name == "/accept anyway";
                if !r.green && !anyway {
                    self.turn.notice = "No passing check. Use /accept anyway to confirm.".into();
                    return None;
                }
                let risk = if r.green { "Accept" } else { "Accept anyway" };
                self.confirm = Some((
                    Accept(anyway),
                    format!(
                        "{risk} step {} · {} files · {} · {:.12}?",
                        self.task.current()?.ordinal,
                        r.operations.len(),
                        self.folder.root.display(),
                        r.diff_sha256
                    ),
                ));
            }
            "/undo" | "/undo-write" => {
                if self.task.pointer.is_some() {
                    self.turn.notice = "Use /back to return to the folder first.".into();
                } else if let Some(w) = self.task.last_write() {
                    self.confirm = Some((
                        Undo,
                        format!(
                            "Undo last write · {} files · {}?",
                            w.paths.len(),
                            self.folder.root.display()
                        ),
                    ));
                } else {
                    self.turn.notice = "No write to undo.".into();
                }
            }
            "/clear" => {
                self.confirm = Some((
                    Clear,
                    "Delete pending steps and branches? Undo backups stay.".into(),
                ))
            }
            _ => (),
        }
        None
    }
    pub fn key(&mut self, event: KeyEvent) -> Option<Effect> {
        use Effect::*;
        use Key::{Char, Enter, Esc, Tab};
        let key = event.code;
        let ctrl = event.modifiers.contains(KeyModifiers::CONTROL);
        let interrupt = ctrl && key == Char('c');
        if ctrl && key == Char('d') {
            return Some(Quit);
        }
        if interrupt {
            if self.busy() {
                self.quit_armed = false;
                return Some(Cancel);
            }
            if self.quit_armed {
                return Some(Quit);
            }
            self.quit_armed = true;
            self.confirm = None;
            self.overlay = None;
            self.turn.goal = Goal::default();
            self.turn.notice = "Press Ctrl+C again to quit.".into();
            return None;
        }
        self.quit_armed = false;
        if self.confirm.is_some() {
            if event.kind != crossterm::event::KeyEventKind::Press {
                return None;
            }
            let yes = key == Char('y') && event.modifiers.is_empty();
            if !yes && !matches!(key, Char('n' | 'N') | Esc | Enter) {
                return None;
            }
            let (effect, _) = self.confirm.take().unwrap();
            if yes {
                return Some(effect);
            }
            self.after_trust = None;
            return (effect == Allow).then_some(Deny);
        }
        if let Some(view) = self.overlay {
            self.overlay_key(view, key);
            return None;
        }
        self.turn.notice.clear();
        let busy = self.busy();
        let goal = &mut self.turn.goal;
        match key {
            Char('p') if ctrl => {
                if let Some((_, title)) = &self.permission {
                    self.confirm = Some((Allow, format!("Allow agent action once? {title}")));
                }
            }
            Char('u') if ctrl => *goal = Goal::default(),
            Esc if self.preview.is_some() => return Some(Preview(0)),
            Esc if busy => return Some(Cancel),
            Esc if goal.text.starts_with('/') => *goal = Goal::default(),
            Enter
                if event.modifiers.intersects(
                    KeyModifiers::SHIFT | KeyModifiers::CONTROL | KeyModifiers::ALT,
                ) =>
            {
                goal.insert("\n")
            }
            Enter if goal.text.starts_with('/') && !goal.text.starts_with("//") => {
                return self.command()
            }
            Enter if goal.text.trim().is_empty() => (),
            Enter if self.preview.is_some() => {
                self.turn.notice = "Read-only preview. Esc returns to your step.".into()
            }
            Enter => return Some(if busy { Amend } else { Run }),
            Key::Up | Key::Down if goal.text.is_empty() && !busy => {
                return Some(Preview(if key == Key::Up { -1 } else { 1 }))
            }
            Tab if goal.text.starts_with('/') => {
                if let Some((name, _)) = COMMANDS
                    .iter()
                    .find(|(name, _)| name.starts_with(&goal.text))
                {
                    goal.text = (*name).into();
                    goal.cursor = name.len();
                }
            }
            Tab => self.open(Overlay::Diff),
            _ => goal.edit(key, ctrl),
        }
        if self.turn.goal.text.is_empty() {
            self.turn.goal.pasted = false;
        }
        None
    }
    pub fn published(&self) -> impl DoubleEndedIterator<Item = &Step> {
        self.task
            .steps
            .iter()
            .filter(|s| s.state == StepState::Published)
    }
}
