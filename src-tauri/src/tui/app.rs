use super::{diff::FileStat, engine::Executed, theme::sanitize};
use crossterm::event::{KeyCode as Key, KeyEvent, KeyModifiers};
use repo_wizard::{
    services::review_service::StagedChange,
    types::{HarnessFile, HarnessStreamEvent as Stream},
};
use std::path::PathBuf;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Draft,
    Running,
    Ready,
    Unchecked,
    CheckFailed,
    Applied,
    Done,
    Failed,
    NoChange,
}
impl Phase {
    pub fn label(self) -> &'static str {
        match self {
            Self::Draft => "Draft",
            Self::Running => "Working",
            Self::Ready => "Ready",
            Self::Unchecked => "Unchecked",
            Self::CheckFailed => "Check failed",
            Self::Applied => "Applied",
            Self::Done => "Done",
            Self::Failed => "Failed",
            Self::NoChange => "No change",
        }
    }
    pub fn idle(self) -> bool {
        matches!(
            self,
            Self::Draft | Self::Done | Self::Failed | Self::NoChange
        )
    }
    pub fn pending(self) -> bool {
        matches!(self, Self::Ready | Self::Unchecked | Self::CheckFailed)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Overlay {
    Diff,
    Files,
    Help,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Run,
    Accept,
    Discard,
    Undo,
    Finish,
    Check,
    Shell,
    Cancel,
    Clear,
    Quit,
}

pub const QUIT_DURING_RECHECK: &str =
    "Cancel the check, keep the change, and remove the undo copy?";

#[derive(Default)]
pub struct Goal {
    pub text: String,
    pub cursor: usize,
}
impl Goal {
    pub fn insert(&mut self, text: &str) {
        let clean = text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .split('\n')
            .map(sanitize)
            .collect::<Vec<_>>()
            .join("\n");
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
}

#[derive(Default)]
pub struct Outcome {
    pub files: Vec<FileStat>,
    pub staged: Option<StagedChange>,
    pub check: Option<Executed>,
    pub turns: usize,
    pub diagnostic: String,
    pub rechecked: bool,
}
impl Outcome {
    pub fn totals(&self) -> (usize, usize) {
        self.files
            .iter()
            .fold((0, 0), |(a, r), f| (a + f.added, r + f.removed))
    }
    pub fn passed(&self) -> bool {
        self.check.as_ref().is_some_and(Executed::passed)
    }
    pub fn verdict(&self) -> Phase {
        if self.files.is_empty() {
            Phase::NoChange
        } else if self.passed() {
            Phase::Ready
        } else if self.check.is_some() {
            Phase::CheckFailed
        } else {
            Phase::Unchecked
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Kept {
    Passed,
    Failed,
    NotChecked,
}

pub struct Receipt {
    pub title: String,
    pub goal: String,
    pub files: usize,
    pub added: usize,
    pub removed: usize,
    pub command: Option<String>,
    pub check: Kept,
}

pub struct Turn {
    pub title: String,
    pub goal: Goal,
    pub phase: Phase,
    pub packed: Vec<HarnessFile>,
    pub outcome: Outcome,
    pub run_id: Option<String>,
    pub cancelling: bool,
    pub elapsed: u64,
    pub step: usize,
    pub attempt: usize,
    pub notice: String,
}
impl Turn {
    pub fn new(title: &str, text: &str) -> Self {
        let mut goal = Goal::default();
        goal.insert(text);
        Self {
            title: title.into(),
            goal,
            phase: Phase::Draft,
            packed: vec![],
            outcome: Outcome::default(),
            run_id: None,
            cancelling: false,
            elapsed: 0,
            step: 0,
            attempt: 1,
            notice: String::new(),
        }
    }
    pub fn name(&self) -> &str {
        if self.title.is_empty() {
            self.goal
                .text
                .lines()
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or("Untitled")
        } else {
            &self.title
        }
    }
    pub fn progress(&mut self, event: Stream) {
        match event {
            Stream::Packed { files, .. } => self.packed = files,
            Stream::Prompting { turn, .. }
            | Stream::Repairing { turn, .. }
            | Stream::Applying { turn } => {
                self.step = 1;
                self.attempt = turn;
            }
            Stream::Verifying { .. } => self.step = 2,
            Stream::Done { .. } | Stream::Failed(_) => self.step = 3,
            _ => (),
        }
    }
}

pub struct App {
    pub project: String,
    pub agent: String,
    pub demo: bool,
    pub missing_node: bool,
    pub max_turns: usize,
    pub folder: Folder,
    pub turn: Turn,
    pub receipts: Vec<Receipt>,
    pub overlay: Option<Overlay>,
    pub scroll: usize,
    pub file: usize,
    pub confirm: Option<(Effect, &'static str)>,
    pub quit_armed: bool,
    pub quitting: bool,
}

fn cycle(index: usize, len: usize, back: bool) -> usize {
    if len == 0 {
        return 0;
    }
    (index + if back { len - 1 } else { 1 }) % len
}

const COMMANDS: &[(&str, &str)] = &[
    ("/diff", "Show the last change"),
    ("/files", "List files read and changed"),
    ("/check", "Run the check now"),
    ("/undo", "Put back the last kept change"),
    ("/clear", "Clear this session"),
    ("/shell", "Open your shell in this folder"),
    ("/help", "List every key"),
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
    fn disarm(&mut self) {
        if std::mem::take(&mut self.quit_armed) {
            self.turn.notice.clear();
        }
    }
    pub fn paste(&mut self, text: &str) {
        self.disarm();
        if self.turn.phase.idle() && self.overlay.is_none() && self.confirm.is_none() {
            self.turn.goal.insert(text);
        }
    }
    fn ask(&mut self, e: Effect, question: &'static str) -> Option<Effect> {
        self.confirm = Some((e, question));
        None
    }
    fn quit(&mut self) -> Option<Effect> {
        if self.turn.phase == Phase::Applied && self.busy() {
            self.ask(Effect::Quit, QUIT_DURING_RECHECK)
        } else if self.busy() {
            self.ask(Effect::Quit, "Cancel the run and quit?")
        } else if self.turn.phase == Phase::Applied {
            self.ask(Effect::Quit, "Keep the change and remove the undo copy?")
        } else if self.turn.phase.pending() {
            self.ask(Effect::Quit, "Discard this change and quit?")
        } else {
            Some(Effect::Quit)
        }
    }
    fn overlay_key(&mut self, overlay: Overlay, key: Key) {
        let len = match overlay {
            Overlay::Diff => self
                .turn
                .outcome
                .files
                .get(self.file)
                .map_or(0, |f| f.rows.len()),
            Overlay::Files => self.turn.packed.len() + self.turn.outcome.files.len() + 3,
            Overlay::Help => HELP.len(),
        };
        match key {
            Key::Esc | Key::Char('q') => self.overlay = None,
            Key::Char('j') | Key::Down => {
                self.scroll = (self.scroll + 1).min(len.saturating_sub(1))
            }
            Key::Char('k') | Key::Up => self.scroll = self.scroll.saturating_sub(1),
            Key::Tab | Key::BackTab if overlay == Overlay::Diff => {
                self.file = cycle(
                    self.file,
                    self.turn.outcome.files.len(),
                    key == Key::BackTab,
                );
                self.scroll = 0;
            }
            Key::Char('?') => self.open(Overlay::Help),
            _ => (),
        }
    }
    fn command(&mut self) -> Option<Effect> {
        use Effect::*;
        let input = std::mem::take(&mut self.turn.goal).text;
        let name = commands(&input)
            .next()
            .map_or(input.as_str(), |(name, _)| name);
        match name {
            "/diff" if self.turn.outcome.files.is_empty() => {
                self.turn.notice = "No change to show yet.".into()
            }
            "/diff" => self.open(Overlay::Diff),
            "/files" if self.turn.packed.is_empty() && self.turn.outcome.files.is_empty() => {
                self.turn.notice = "No files to show yet.".into()
            }
            "/files" => self.open(Overlay::Files),
            "/check" if self.folder.command.is_none() => {
                self.turn.notice = "No check command. Start with --verify CMD.".into()
            }
            "/check" => return Some(Check),
            "/undo" if self.turn.phase == Phase::Done && self.turn.outcome.staged.is_some() => {
                return Some(Undo)
            }
            "/undo" => self.turn.notice = "Nothing to undo.".into(),
            "/clear" => return Some(Clear),
            "/shell" => return Some(Shell),
            "/help" => self.open(Overlay::Help),
            "/quit" | "/exit" => return self.quit(),
            _ => self.turn.notice = format!("Unknown command {name}. Type /help."),
        }
        None
    }
    fn prompt(&mut self, event: KeyEvent) -> Option<Effect> {
        use Key::{Char, Enter, Esc, Tab};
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
                goal.text.replace_range(goal.cursor - 1..goal.cursor, "\n");
            }
            Enter => return (!goal.text.trim().is_empty()).then_some(Effect::Run),
            Char('?') if goal.text.is_empty() => self.open(Overlay::Help),
            Tab => {
                let completion = commands(&goal.text).next();
                if let Some((name, _)) = completion {
                    goal.text = name.into();
                    goal.cursor = name.len();
                }
            }
            Esc if goal.text.starts_with('/') => *goal = Goal::default(),
            key => goal.edit(key, event.modifiers.contains(KeyModifiers::CONTROL)),
        }
        None
    }
    pub fn key(&mut self, event: KeyEvent) -> Option<Effect> {
        use Effect::*;
        use Key::{Char, Enter, Esc};
        use Phase::*;
        if self.quitting {
            return None;
        }
        let key = event.code;
        let ctrl = event.modifiers.contains(KeyModifiers::CONTROL);
        let interrupt = ctrl && key == Char('c');
        if !interrupt {
            self.disarm();
        }
        if let Some((effect, _)) = self.confirm.take() {
            return matches!(key, Char('y' | 'Y') | Enter).then_some(effect);
        }
        let phase = self.turn.phase;
        if interrupt {
            if self.busy() {
                return self.ask(Cancel, "Cancel this run?");
            }
            if !phase.idle() || self.quit_armed {
                return self.quit();
            }
            if self.turn.goal.text.is_empty() {
                self.quit_armed = true;
                self.turn.notice = "Press Ctrl+C again to quit.".into();
            } else {
                self.turn.goal = Goal::default();
            }
            return None;
        }
        if ctrl && key == Char('d') {
            if phase.idle() && !self.turn.goal.text.is_empty() {
                self.turn.goal.edit(key, true);
                return None;
            }
            return self.quit();
        }
        if let Some(view) = self.overlay {
            self.overlay_key(view, key);
            return None;
        }
        if key == Esc && self.busy() {
            return self.ask(Cancel, "Cancel this run?");
        }
        if phase.idle() {
            return self.prompt(event);
        }
        match key {
            Char('q') => self.quit(),
            Char('?') => {
                self.open(Overlay::Help);
                None
            }
            _ if self.busy() || phase == Running => None,
            Char('r') if matches!(phase, CheckFailed | Unchecked) => Some(Run),
            Char('f') => {
                self.open(Overlay::Files);
                None
            }
            Char('d') if !self.turn.outcome.files.is_empty() => {
                self.open(Overlay::Diff);
                None
            }
            Char('t') => Some(Shell),
            Enter if phase == Ready && self.turn.outcome.passed() => Some(Accept),
            Char('a') if matches!(phase, Unchecked | CheckFailed) => {
                self.ask(Accept, "Accept without a passing check?")
            }
            Char('u') if phase.pending() => self.ask(Discard, "Discard this change?"),
            Char('u') if phase == Applied => Some(Undo),
            Enter if phase == Applied => Some(Finish),
            Char('c') if phase == Applied => Some(Check),
            _ => None,
        }
    }
}

pub const HELP: &[&str] = &[
    "Prompt   Enter Run   Ctrl+J or Shift+Enter New line",
    "         Ctrl+C Clear, twice to quit   Ctrl+D Quit",
    "         Left/Right  Home/End  Ctrl+U Clear  Ctrl+W Word",
    "Slash    /diff  /files  /check  /undo",
    "         /clear  /shell  /help  /quit",
    "Run      Esc or Ctrl+C Cancel",
    "Ready    Enter Accept   u Discard   d Diff   f Files",
    "Failed or unchecked   a Accept anyway   r Run again",
    "Applied  u Undo   Enter Done   c Check again",
    "Result   t Shell   ? Help   q Quit",
    "Diff     Tab/Shift+Tab Change file   j/k Scroll",
    "Views    j/k Scroll   Esc or q Back",
    "",
    "One terminal is one session, in one folder and branch.",
    "For another, open a terminal: rw tui --repo DIR.",
    "",
    "A passing check means your check passed.",
    "It does not prove the change is right.",
];
#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::engine::Executed;
    use Key::{BackTab, Char, Enter, Esc, Tab};
    use Phase::*;

    fn state(phase: Phase) -> App {
        let folder = Folder {
            root: ".".into(),
            branch: "main".into(),
            command: Some("test".into()),
        };
        let mut turn = Turn::new("Example", "edit");
        turn.phase = phase;
        if phase == Running {
            turn.run_id = Some("run".into());
        }
        if phase == Ready {
            turn.outcome.check = Some(Executed::fixture(0));
        }
        if phase.pending() || phase == Applied {
            turn.outcome.files = vec![
                FileStat {
                    rows: vec![(' ', "a".into()), ('+', "b".into())],
                    ..Default::default()
                },
                FileStat::default(),
            ];
        }
        App {
            project: "test".into(),
            agent: "agent".into(),
            demo: false,
            missing_node: false,
            max_turns: 2,
            turn,
            folder,
            receipts: vec![],
            quit_armed: false,
            overlay: None,
            scroll: 0,
            file: 0,
            confirm: None,
            quitting: false,
        }
    }

    #[test]
    fn phase_key_table() {
        use Effect::*;
        for (phase, key, action, confirm) in [
            (Running, '!', Cancel, true),
            (Running, 'q', Quit, true),
            (Ready, '\r', Accept, false),
            (Ready, 'u', Discard, true),
            (Unchecked, 'a', Accept, true),
            (Unchecked, 'u', Discard, true),
            (Unchecked, 'r', Run, false),
            (CheckFailed, 'a', Accept, true),
            (CheckFailed, 'u', Discard, true),
            (CheckFailed, 'r', Run, false),
            (Applied, 'u', Undo, false),
            (Applied, '\r', Finish, false),
            (Applied, 'c', Check, false),
            (Applied, 'q', Quit, true),
        ] {
            let mut app = state(phase);
            let key = match key {
                '\r' => Enter,
                '!' => Esc,
                c => Char(c),
            };
            let mut result = app.key(key.into());
            if confirm {
                assert_eq!(result, None);
                assert_eq!(app.confirm.unwrap().0, action);
                result = app.key(Char('y').into());
            }
            assert_eq!(result, Some(action), "{phase:?} {key:?}");
        }
        for phase in [Unchecked, CheckFailed, Running] {
            assert_eq!(state(phase).key(Enter.into()), None);
        }
        for phase in [Running, Ready, Unchecked, CheckFailed, Applied] {
            let mut app = state(phase);
            for key in [Char('n'), Tab, BackTab, Char('j'), Char('k'), Char('e')] {
                assert_eq!(app.key(key.into()), None);
                assert_eq!(app.turn.phase, phase);
                assert!(app.overlay.is_none() && app.confirm.is_none());
            }
            app.paste("ignored");
            assert_eq!(app.turn.goal.text, "edit");
            for view in [Overlay::Help, Overlay::Diff, Overlay::Files] {
                app.open(view);
                assert_eq!(app.key(Char('q').into()), None);
                assert_eq!(app.overlay, None);
            }
        }
    }

    #[test]
    fn overlays_scroll_cycle_and_return() {
        for phase in [Running, Ready, Unchecked, CheckFailed, Applied] {
            for (key, view) in [
                ('?', Overlay::Help),
                ('f', Overlay::Files),
                ('d', Overlay::Diff),
            ] {
                if phase == Running && key != '?' {
                    continue;
                }
                let mut app = state(phase);
                app.key(Char(key).into());
                assert_eq!(app.overlay, Some(view));
                app.key(Char('j').into());
                assert_eq!(app.scroll, 1);
                app.key(Char('k').into());
                assert_eq!(app.scroll, 0);
                if view == Overlay::Diff {
                    app.key(Tab.into());
                    assert_eq!(app.file, 1);
                    app.key(BackTab.into());
                    assert_eq!(app.file, 0);
                }
                app.key(Esc.into());
                assert!(app.overlay.is_none());
                assert_eq!(app.turn.phase, phase);
            }
        }
    }

    #[test]
    fn focused_goal_edits_graphemes_and_paste_is_inert() {
        let mut app = state(Draft);
        app.key(Char('e').into());
        let ctrl = |c| KeyEvent::new(Char(c), KeyModifiers::CONTROL);
        app.key(ctrl('u'));
        app.paste("你好👩‍💻e\u{301}");
        app.key(Key::Left.into());
        app.key(Key::Backspace.into());
        app.key(Key::Right.into());
        assert_eq!(app.turn.goal.text, "你好e\u{301}");
        app.key(Key::Home.into());
        app.key(Char('a').into());
        app.key(Key::End.into());
        app.key(ctrl('j'));
        app.paste("q\none two");
        app.key(ctrl('w'));
        assert_eq!(app.turn.goal.text, "a你好e\u{301}\nq\none ");
        assert_eq!(app.key(Enter.into()), Some(Effect::Run));
        assert_eq!(app.turn.phase, Draft);
        app.key(Esc.into());

        assert_eq!(app.turn.goal.text, "a你好e\u{301}\nq\none ");
    }

    fn ctrl(c: char) -> KeyEvent {
        KeyEvent::new(Char(c), KeyModifiers::CONTROL)
    }

    #[test]
    fn prompt_runs_goals_and_commands() {
        use Effect::*;
        for phase in [Draft, Failed, NoChange, Done] {
            let mut app = state(phase);
            app.key(Char('?').into());
            app.key(Char('q').into());
            assert_eq!(app.turn.goal.text, "edit?q");
            assert_eq!(app.key(Enter.into()), Some(Run));
            app.key(ctrl('c'));
            assert_eq!(app.key(Enter.into()), None);
            app.key(Char('?').into());
            assert_eq!(app.overlay, Some(Overlay::Help));
            app.key(Esc.into());
            for (name, effect) in [
                ("/quit", Quit),
                ("/exit", Quit),
                ("/shell", Shell),
                ("/clear", Clear),
                ("/ch", Check),
            ] {
                app.paste(name);
                assert_eq!(app.key(Enter.into()), Some(effect));
                assert!(app.turn.goal.text.is_empty());
            }
            app.paste("/he");
            app.key(Enter.into());
            assert_eq!(app.overlay, Some(Overlay::Help));
            app.key(Char('q').into());
            for (name, notice) in [
                ("/nope", "Unknown command /nope. Type /help."),
                ("/diff", "No change to show yet."),
                ("/files", "No files to show yet."),
                ("/undo", "Nothing to undo."),
                ("/check", "No check command. Start with --verify CMD."),
            ] {
                app.folder.command = None;
                app.paste(name);
                assert_eq!(app.key(Enter.into()), None);
                assert_eq!(app.turn.notice, notice);
            }
            app.paste("/un");
            app.key(Tab.into());
            assert_eq!(app.turn.goal.text, "/undo");
            app.key(Esc.into());
            assert!(app.turn.goal.text.is_empty());
            app.paste("a\\");
            assert_eq!(app.key(Enter.into()), None);
            for modifier in [
                KeyModifiers::SHIFT,
                KeyModifiers::ALT,
                KeyModifiers::CONTROL,
            ] {
                assert_eq!(app.key(KeyEvent::new(Enter, modifier)), None);
            }
            app.key(ctrl('j'));
            assert_eq!(app.turn.goal.text, "a\n\n\n\n\n");
        }
    }

    #[test]
    fn ctrl_c_and_ctrl_d() {
        use Effect::*;
        for phase in [Draft, Failed, NoChange, Done] {
            let mut app = state(phase);
            app.paste("👩‍💻a");
            app.key(Key::Left.into());
            app.key(Key::Left.into());
            assert_eq!(app.key(ctrl('d')), None);
            assert_eq!(app.turn.goal.text, "edita");
            app.key(Key::Delete.into());
            assert_eq!(app.turn.goal.text, "edit");
            assert_eq!(app.key(ctrl('c')), None);
            assert!(app.turn.goal.text.is_empty() && !app.quit_armed);
            assert_eq!(app.key(ctrl('c')), None);
            assert!(app.quit_armed);
            assert_eq!(app.turn.notice, "Press Ctrl+C again to quit.");
            app.key(Esc.into());
            assert!(!app.quit_armed);
            assert_eq!(app.key(ctrl('c')), None);
            assert_eq!(app.key(ctrl('c')), Some(Quit));
            assert_eq!(app.key(ctrl('d')), Some(Quit));
        }
        for phase in [Ready, Unchecked, CheckFailed, Applied] {
            let mut app = state(phase);
            for key in [ctrl('c'), ctrl('d')] {
                assert_eq!(app.key(key), None);
                assert_eq!(app.confirm.unwrap().0, Quit);
                assert_eq!(app.key(Char('n').into()), None);
            }
        }
        for phase in [Running, Draft, Applied] {
            let mut app = state(phase);
            app.turn.run_id = Some("busy".into());
            for key in [Esc.into(), ctrl('c')] {
                assert_eq!(app.key(key), None);
                assert_eq!(app.confirm, Some((Cancel, "Cancel this run?")));
                assert_eq!(app.key(Enter.into()), Some(Cancel));
            }
            if phase != Applied {
                app.turn.goal = Goal::default();
                app.key(ctrl('d'));
                assert_eq!(app.confirm, Some((Quit, "Cancel the run and quit?")));
            }
        }
    }

    #[test]
    fn quitting_during_recheck_confirms_keep_and_loss_of_undo() {
        let mut app = state(Applied);
        assert_eq!(app.key(Char('c').into()), Some(Effect::Check));
        app.turn.run_id = Some("recheck".into());
        for key in [Char('q').into(), ctrl('d')] {
            assert_eq!(app.key(key), None);
            assert_eq!(
                app.confirm,
                Some((
                    Effect::Quit,
                    "Cancel the check, keep the change, and remove the undo copy?"
                ))
            );
            assert_eq!(app.key(Char('n').into()), None);
            assert!(app.busy() && app.turn.phase == Applied);
        }
        app.key(Char('q').into());
        assert_eq!(app.key(Char('y').into()), Some(Effect::Quit));
    }
}
