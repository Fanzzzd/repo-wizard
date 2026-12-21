use super::diff::FileStat;
use crossterm::event::{KeyCode as Key, KeyEvent, KeyModifiers};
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Run,
    Refine,
    Accept,
    Discard,
    Undo,
    Finish,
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

pub const TRUST: &str = "Trial copy is not a sandbox. Agent and check run with your OS permissions and can affect things outside this folder. Trust this folder?";

#[derive(Default)]
pub struct Goal {
    pub text: String,
    pub cursor: usize,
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

pub struct Receipt {
    pub title: String,
    pub files: usize,
    pub added: usize,
    pub removed: usize,
    pub command: Option<String>,
    pub verdict: VerdictId,
    pub undone: bool,
}

#[derive(Default)]
pub struct Turn {
    pub title: String,
    pub prompt: String,
    pub goal: Goal,
    pub composing: bool,
    pub result: Option<TrialReceipt>,
    pub files: Vec<FileStat>,
    pub done: bool,
    pub run_id: Option<String>,
    pub cancelling: bool,
    pub elapsed: u64,
    pub step: String,
    pub activity: String,
    pub notice: String,
}

impl Turn {
    pub fn totals(&self) -> (usize, usize) {
        self.files
            .iter()
            .fold((0, 0), |(a, r), f| (a + f.added, r + f.removed))
    }
    pub fn reviewing(&self) -> bool {
        self.result.is_some() && !self.done
    }
    pub fn editing(&self) -> bool {
        !self.reviewing() || self.composing
    }
    pub fn pending(&self) -> bool {
        self.reviewing() && self.result.as_ref().is_some_and(TrialReceipt::can_accept)
    }
    pub fn applied(&self) -> bool {
        self.result
            .as_ref()
            .is_some_and(|r| r.verdict_id == VerdictId::Applied)
    }
    pub fn name(&self) -> &str {
        if !self.title.is_empty() {
            &self.title
        } else {
            self.prompt.lines().next().unwrap_or("Trial")
        }
    }
}
pub struct App {
    pub project: String,
    pub agent: String,
    pub demo: bool,
    pub folder: Folder,
    pub turn: Turn,
    pub receipts: Vec<Receipt>,
    pub overlay: Option<Overlay>,
    pub scroll: usize,
    pub file: usize,
    pub confirm: Option<(Effect, String)>,
    pub after_trust: Option<Effect>,
    pub permission: Option<String>,
    pub quit_armed: bool,
    pub quitting: bool,
}

pub const COMMANDS: &[(&str, &str)] = &[
    ("/diff", "Show the last change"),
    ("/files", "List changed files"),
    ("/check", "Run the check in a fresh copy"),
    ("/undo", "Restore files from the last Accept"),
    ("/clear", "Clear this session"),
    ("/shell", "Open your shell in this folder"),
    ("/help", "List commands and keys"),
    ("/quit", "Quit"),
];
pub fn commands(prefix: &str) -> impl Iterator<Item = (&'static str, &'static str)> + '_ {
    COMMANDS
        .iter()
        .copied()
        .filter(move |(name, _)| prefix.starts_with('/') && name.starts_with(prefix))
}

impl App {
    pub fn busy(&self) -> bool {
        self.turn.run_id.is_some()
    }
    pub fn open(&mut self, overlay: Overlay) {
        self.scroll = 0;
        self.file = 0;
        self.overlay = Some(overlay);
    }
    pub fn paste(&mut self, text: &str) {
        self.quit_armed = false;
        if !self.busy()
            && self.overlay.is_none()
            && self.confirm.is_none()
            && (self.turn.editing() || !self.turn.applied() || text.starts_with('/'))
        {
            self.turn.composing = self.turn.reviewing();
            self.turn.goal.insert(text);
        }
    }
    fn ask(&mut self, effect: Effect, question: &str) -> Option<Effect> {
        self.confirm = Some((effect, question.into()));
        None
    }
    fn overlay_key(&mut self, overlay: Overlay, key: Key) -> Option<Effect> {
        let count = self.turn.files.len();
        let len = match overlay {
            Overlay::Diff => self.turn.files[self.file].rows.len(),
            Overlay::Files => count + 1,
            Overlay::Help => HELP.len() + COMMANDS.len(),
        };
        match key {
            Key::Esc | Key::Char('q') => {
                self.overlay = None;
                self.scroll = 0;
                return Some(Effect::Refresh);
            }
            Key::Char('j') | Key::Down => {
                self.scroll = (self.scroll + 1).min(len.saturating_sub(1))
            }
            Key::Char('k') | Key::Up => self.scroll = self.scroll.saturating_sub(1),
            Key::Tab | Key::BackTab if overlay == Overlay::Diff => {
                self.file = (self.file + if key == Key::BackTab { count - 1 } else { 1 }) % count;
                self.scroll = 0;
            }
            Key::Char('f') if count > 0 => self.open(Overlay::Files),
            Key::Char('d') if count > 0 => self.open(Overlay::Diff),
            Key::Char('?') => self.open(Overlay::Help),
            _ => (),
        }
        None
    }
    fn command(&mut self) -> Option<Effect> {
        use Effect::*;
        let name = self.turn.goal.text.trim();
        if !COMMANDS.iter().any(|(cmd, _)| *cmd == name) {
            self.turn.notice = format!("Unknown command {name}. Type /help.");
            return None;
        }
        let name = name.to_owned();
        self.turn.goal = Goal::default();
        self.turn.composing = false;
        match name.as_str() {
            "/diff" | "/files" if self.turn.files.is_empty() => {
                self.turn.notice = "No change to show yet.".into()
            }
            "/diff" => self.open(Overlay::Diff),
            "/files" => self.open(Overlay::Files),
            "/check" => return Some(Check),
            "/undo" if self.turn.applied() => return Some(Undo),
            "/undo" => self.turn.notice = "Nothing to undo.".into(),
            "/clear" if self.turn.pending() => {
                return self.ask(Clear, "Discard this change and clear the session?")
            }
            "/clear" => return Some(Clear),
            "/shell" => return Some(Shell),
            "/help" => self.open(Overlay::Help),
            "/quit" => return Some(Quit),
            _ => unreachable!(),
        }
        None
    }
    fn prompt(&mut self, event: KeyEvent) -> Option<Effect> {
        use Key::{Enter, Esc, Tab};
        let goal = &mut self.turn.goal;
        match event.code {
            Enter
                if event.modifiers.intersects(
                    KeyModifiers::SHIFT | KeyModifiers::CONTROL | KeyModifiers::ALT,
                ) =>
            {
                goal.insert("\n")
            }
            Enter if goal.text.starts_with('/') => return self.command(),
            Enter if goal.text[..goal.cursor].ends_with('\\') => {
                goal.text.replace_range(goal.cursor - 1..goal.cursor, "\n")
            }
            Enter if !goal.text.trim().is_empty() => {
                return Some(if self.turn.pending() {
                    Effect::Refine
                } else {
                    Effect::Run
                })
            }
            Tab => {
                let completion = commands(&goal.text).next();
                if let Some((name, _)) = completion {
                    goal.text = name.into();
                    goal.cursor = name.len();
                }
            }
            Esc if self.turn.composing || goal.text.starts_with('/') => {
                *goal = Goal::default();
                self.turn.composing = false;
                if self.turn.reviewing() {
                    return Some(Effect::Refresh);
                }
            }
            key => goal.edit(key, event.modifiers.contains(KeyModifiers::CONTROL)),
        }
        None
    }
    pub fn key(&mut self, event: KeyEvent) -> Option<Effect> {
        use Effect::*;
        use Key::{Char, Enter, Esc};
        let key = event.code;
        let ctrl = event.modifiers.contains(KeyModifiers::CONTROL);
        let interrupt = ctrl && key == Char('c');
        if ctrl && key == Char('d') || interrupt && self.quit_armed {
            return Some(Quit);
        }
        self.quit_armed = interrupt;
        if interrupt || (key == Esc && self.busy()) {
            self.confirm = None;
            if self.busy() {
                return Some(Cancel);
            }
            self.turn.goal = Goal::default();
            self.turn.composing = false;
            self.turn.notice = "Press Ctrl+C again to quit.".into();
            return None;
        }
        if let Some((effect, _)) = &self.confirm {
            let yes = matches!(key, Char('y' | 'Y')) || (key == Enter && *effect != Allow);
            if !yes && !matches!(key, Char('n' | 'N') | Esc | Enter) {
                return None;
            }
            let (effect, _) = self.confirm.take().unwrap();
            if yes {
                return Some(effect);
            }
            if effect == Allow {
                return Some(Deny);
            }
            self.after_trust = None;
            return None;
        }
        if self.busy() {
            return (key == Char('q')).then_some(Quit);
        }
        self.turn.notice.clear();
        if let Some(view) = self.overlay {
            if key != Enter || view == Overlay::Help || !self.turn.reviewing() {
                return self.overlay_key(view, key);
            }
            self.overlay = None;
            self.scroll = 0;
        }
        if self.turn.editing() {
            return self.prompt(event);
        }
        let pending = self.turn.pending();
        let applied = self.turn.applied();
        match key {
            Char('q') => Some(Quit),
            Char('?') => {
                self.open(Overlay::Help);
                None
            }
            Char('f' | 'd') if !self.turn.files.is_empty() => {
                self.open(if key == Char('d') {
                    Overlay::Diff
                } else {
                    Overlay::Files
                });
                None
            }
            Char('t') => Some(Shell),
            Char('c') if applied || pending => Some(Check),
            Char('u') if applied => Some(Undo),
            Enter if applied => Some(Finish),
            Enter if pending && self.turn.result.as_ref()?.green => Some(Accept),
            Char('a') if pending && !self.turn.result.as_ref()?.green => {
                self.ask(Accept, "Accept without a passing check?")
            }
            Char('u') if pending => self.ask(Discard, "Discard this change?"),
            Enter if !pending => Some(Discard),
            Char('e') if !applied => {
                self.turn.composing = true;
                None
            }
            Key::Down => {
                self.scroll = self.scroll.saturating_add(1);
                None
            }
            Key::Up => {
                self.scroll = self.scroll.saturating_sub(1);
                None
            }
            Char(c) if !ctrl && (!applied || c == '/') => {
                self.turn.composing = true;
                self.prompt(event)
            }
            _ => None,
        }
    }
}

pub const HELP: &[&str] = &[
    "Prompt   Enter Run   Ctrl+J or Shift+Enter New line",
    "         Ctrl+C Clear, twice to quit   Ctrl+D Quit",
    "         Left/Right  Home/End  Ctrl+U Clear  Ctrl+W Word",
    "Run      Esc or Ctrl+C Cancel",
    "Result   Enter Accept when passed   a Accept anyway",
    "         e Refine   u Discard   d Diff   f Files",
    "         t Shell   c Check again   ? Help   q Quit",
    "Applied  u Undo   Enter Done",
    "Diff     Tab/Shift+Tab Change file",
    "Views    j/k Scroll   Esc or q Back",
    "A passing check does not prove the change is right.",
];
