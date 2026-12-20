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
    pub fn pending(self) -> bool {
        matches!(self, Self::Ready | Self::Unchecked | Self::CheckFailed)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Overlay {
    Diff,
    Files,
    Help,
    Worktrees,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Run,
    Preview,
    Accept,
    Discard,
    Undo,
    Finish,
    Check,
    Shell,
    Cancel,
    Quit,
}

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

#[derive(Clone)]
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

pub struct Task {
    pub folder: Folder,
    pub title: String,
    pub goal: Goal,
    pub phase: Phase,
    pub focused: bool,
    pub packed: Vec<HarnessFile>,
    pub outcome: Outcome,
    pub run_id: Option<String>,
    pub cancelling: bool,
    pub elapsed: u64,
    pub step: usize,
    pub turn: usize,
    pub notice: String,
}
impl Task {
    pub fn new(folder: Folder, title: &str, text: &str) -> Self {
        let mut goal = Goal::default();
        goal.insert(text);
        Self {
            folder,
            title: title.into(),
            goal,
            phase: Phase::Draft,
            focused: true,
            packed: vec![],
            outcome: Outcome::default(),
            run_id: None,
            cancelling: false,
            elapsed: 0,
            step: 0,
            turn: 1,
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
                .unwrap_or("New task")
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
                self.turn = turn;
            }
            Stream::Verifying { command, .. } => {
                self.step = 2;
                self.folder.command = Some(command);
            }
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
    pub tasks: Vec<Task>,
    pub index: usize,
    pub trees: Vec<Folder>,
    pub overlay: Option<Overlay>,
    pub scroll: usize,
    pub file: usize,
    pub confirm: Option<(Effect, &'static str)>,
    pub quitting: bool,
}

fn cycle(index: usize, len: usize, back: bool) -> usize {
    if len == 0 {
        return 0;
    }
    (index + if back { len - 1 } else { 1 }) % len
}

impl App {
    pub fn task(&self) -> &Task {
        &self.tasks[self.index]
    }
    pub fn current(&mut self) -> &mut Task {
        &mut self.tasks[self.index]
    }
    pub fn busy(&self) -> bool {
        self.tasks.iter().any(|t| t.run_id.is_some())
    }
    pub fn folder_busy(&self) -> bool {
        self.tasks
            .iter()
            .any(|t| t.run_id.is_some() && t.folder.root == self.task().folder.root)
    }
    pub fn open(&mut self, overlay: Overlay) {
        self.scroll = 0;
        self.file = 0;
        self.overlay = Some(overlay);
    }
    fn new_task(&mut self, folder: Folder) {
        self.index = self.tasks.len();
        self.tasks.push(Task::new(folder, "", ""));
    }
    pub fn paste(&mut self, text: &str) {
        if self.task().focused && self.overlay.is_none() && self.confirm.is_none() {
            self.current().goal.insert(text);
        }
    }
    fn ask(&mut self, e: Effect, question: &'static str) -> Option<Effect> {
        self.confirm = Some((e, question));
        None
    }
    fn quit(&mut self) -> Option<Effect> {
        if self.tasks.iter().any(|t| t.phase == Phase::Applied) {
            self.ask(Effect::Quit, "Keep the change and remove the undo copy?")
        } else if self.busy() {
            self.ask(Effect::Quit, "Cancel active runs and quit?")
        } else if self
            .tasks
            .iter()
            .any(|t| t.phase.pending() || (t.phase == Phase::Draft && !t.goal.text.is_empty()))
        {
            self.ask(Effect::Quit, "Discard unsaved tasks and quit?")
        } else {
            Some(Effect::Quit)
        }
    }
    fn overlay_key(&mut self, overlay: Overlay, key: Key) {
        let len = match overlay {
            Overlay::Diff => self
                .task()
                .outcome
                .files
                .get(self.file)
                .map_or(0, |f| f.rows.len()),
            Overlay::Files => self.task().packed.len() + self.task().outcome.files.len() + 3,
            Overlay::Help => HELP.len(),
            Overlay::Worktrees => self.trees.len(),
        };
        match key {
            Key::Esc => self.overlay = None,
            Key::Char('j') | Key::Down => {
                self.scroll = (self.scroll + 1).min(len.saturating_sub(1))
            }
            Key::Char('k') | Key::Up => self.scroll = self.scroll.saturating_sub(1),
            Key::Tab | Key::BackTab if overlay == Overlay::Diff => {
                self.file = cycle(
                    self.file,
                    self.task().outcome.files.len(),
                    key == Key::BackTab,
                );
                self.scroll = 0;
            }
            Key::Enter if overlay == Overlay::Worktrees => {
                self.new_task(self.trees[self.scroll].clone());
                self.overlay = None;
            }
            Key::Char('?') => self.open(Overlay::Help),
            _ => (),
        }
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
        if let Some((effect, _)) = self.confirm.take() {
            return matches!(key, Char('y' | 'Y') | Enter).then_some(effect);
        }
        if ctrl && key == Char('c') {
            return if self.task().run_id.is_some() {
                self.ask(Cancel, "Cancel this run?")
            } else {
                self.quit()
            };
        }
        if let Some(view) = self.overlay {
            self.overlay_key(view, key);
            return None;
        }
        let phase = self.task().phase;
        if self.task().focused {
            match (key, ctrl) {
                (Esc, _) => self.current().focused = false,
                (Enter, false) => return Some(Run),
                (Enter, true) => self.current().goal.insert("\n"),
                (Char('?'), false) => self.open(Overlay::Help),
                _ => self.current().goal.edit(key, ctrl),
            }
            return None;
        }
        match key {
            Char('q') => self.quit(),
            Char('?') => {
                self.open(Overlay::Help);
                None
            }
            Key::Tab | Key::BackTab | Char('j' | 'k') => {
                self.index = cycle(
                    self.index,
                    self.tasks.len(),
                    matches!(key, Key::BackTab | Char('k')),
                );
                None
            }
            Char('n') => {
                if self.trees.len() > 1 {
                    self.open(Overlay::Worktrees)
                } else {
                    self.new_task(self.task().folder.clone())
                }
                None
            }
            Esc if self.task().run_id.is_some() => self.ask(Cancel, "Cancel this run?"),
            _ if self.task().run_id.is_some() => None,
            Char('r') if matches!(phase, Draft | Failed | NoChange | CheckFailed | Unchecked) => {
                Some(Run)
            }
            Char('e') | Enter if matches!(phase, Failed | NoChange | Draft) => {
                self.current().phase = Draft;
                self.current().focused = true;
                None
            }
            Char('f') => {
                self.open(Overlay::Files);
                (phase == Draft).then_some(Preview)
            }
            Char('d') if !self.task().outcome.files.is_empty() => {
                self.open(Overlay::Diff);
                None
            }
            Char('t') => Some(Shell),
            Enter if phase == Ready && self.task().outcome.passed() => Some(Accept),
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
    "Goal    Enter Run   Ctrl+J New line   Esc Commands",
    "        Left/Right   Home/End   Ctrl+U Clear   Ctrl+W Word",
    "Draft   r Run   e Edit goal   f Preview files",
    "Tasks   n New   Tab/j Next   Shift+Tab/k Previous",
    "Run     Esc Cancel   Ctrl+C Cancel or quit",
    "Ready   Enter Accept   u Discard   d Diff   f Files",
    "Failed or unchecked   a Accept anyway   r Run again",
    "Applied   u Undo   Enter Done   c Check again",
    "Diff    Tab/Shift+Tab Change file   j/k Scroll",
    "Views   j/k Scroll   Esc Back   t Shell   ? Help   q Quit",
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
        let mut task = Task::new(folder.clone(), "Example", "edit");
        task.phase = phase;
        task.focused = false;
        if phase == Running {
            task.run_id = Some("run".into());
        }
        if phase == Ready {
            task.outcome.check = Some(Executed::fixture(0));
        }
        if phase.pending() || phase == Applied {
            task.outcome.files = vec![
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
            tasks: vec![task, Task::new(folder, "Second", "")],
            index: 0,
            trees: vec![],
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
            (Draft, 'r', Run, false),
            (Draft, 'f', Preview, false),
            (Draft, 't', Shell, false),
            (Draft, 'q', Quit, true),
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
            (Done, 'q', Quit, false),
            (Failed, 'r', Run, false),
            (NoChange, 'r', Run, false),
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
        for phase in [Unchecked, CheckFailed, Running, Done] {
            assert_eq!(state(phase).key(Enter.into()), None);
        }
        for phase in [
            Draft,
            Running,
            Ready,
            Unchecked,
            CheckFailed,
            Applied,
            Done,
            Failed,
            NoChange,
        ] {
            let mut app = state(phase);
            app.key(Char('n').into());
            assert_eq!(app.tasks.len(), 3);
            assert!(app.task().focused);
            app.key(Esc.into());
            for (key, index) in [(Tab, 0), (BackTab, 2), (Char('j'), 0), (Char('k'), 2)] {
                app.key(key.into());
                assert_eq!(app.index, index);
            }
        }
    }

    #[test]
    fn overlays_scroll_cycle_and_return() {
        for phase in [Draft, Running, Ready, Unchecked, CheckFailed, Applied] {
            for (key, view) in [
                ('?', Overlay::Help),
                ('f', Overlay::Files),
                ('d', Overlay::Diff),
            ] {
                if phase == Running && key != '?' || phase == Draft && key == 'd' {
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
                assert_eq!(app.task().phase, phase);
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
        assert_eq!(app.task().goal.text, "你好e\u{301}");
        app.key(Key::Home.into());
        app.key(Char('a').into());
        app.key(Key::End.into());
        app.key(ctrl('j'));
        app.paste("q\none two");
        app.key(ctrl('w'));
        assert_eq!(app.task().goal.text, "a你好e\u{301}\nq\none ");
        assert_eq!(app.key(Enter.into()), Some(Effect::Run));
        assert_eq!(app.task().phase, Draft);
        app.key(Esc.into());
        assert!(!app.task().focused);
    }

    #[test]
    fn same_folder_blocks_tasks_and_new_tasks_can_select_worktrees() {
        let mut app = state(Running);
        app.trees = vec![
            app.task().folder.clone(),
            Folder {
                root: "other".into(),
                branch: "other".into(),
                command: None,
            },
        ];
        app.key(Char('n').into());
        assert_eq!(app.overlay, Some(Overlay::Worktrees));
        app.key(Char('j').into());
        app.key(Enter.into());
        assert!(!app.folder_busy());
        app.key(Esc.into());
        app.key(BackTab.into());
        assert!(app.folder_busy());
    }
}
