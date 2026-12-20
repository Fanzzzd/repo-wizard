use super::{
    app::*,
    theme::{
        Depth,
        Role::{self, *},
        Theme,
    },
};
use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Modifier, Style},
    Frame,
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

struct Canvas<'a> {
    buf: &'a mut Buffer,
    theme: &'a Theme,
    w: u16,
    h: u16,
}
impl Canvas<'_> {
    fn put(&mut self, x: u16, y: u16, width: u16, text: &str, style: Style) -> u16 {
        if x >= self.w || y >= self.h {
            return x;
        }
        let safe = self.theme.glyphs(text);
        self.buf
            .set_stringn(x, y, safe, usize::from(width.min(self.w - x)), style)
            .0
    }
    fn text(&mut self, x: u16, y: u16, width: u16, s: &str, role: Role) -> u16 {
        self.put(x, y, width, s, self.theme.style(role))
    }
    fn bold(&mut self, x: u16, y: u16, width: u16, s: &str, role: Role) -> u16 {
        self.put(
            x,
            y,
            width,
            s,
            self.theme.style(role).add_modifier(Modifier::BOLD),
        )
    }
    fn background(&mut self, x: u16, y: u16, w: u16, h: u16, role: Role) {
        self.buf.set_style(
            Rect::new(x, y, w, h),
            Style::new().bg(self.theme.color(role)),
        );
    }
    fn panel(&mut self, x: u16, y: u16, w: u16, h: u16, title: &str, focused: bool) {
        let role = if focused { Focus } else { Faint };
        let rule = "─".repeat((w - 2).into());
        self.text(x, y, w, &format!("╭{rule}╮"), role);
        self.text(x, y + h - 1, w, &format!("╰{rule}╯"), role);
        for i in 1..h - 1 {
            self.text(x, y + i, 1, "│", role);
            self.text(x + w - 1, y + i, 1, "│", role);
        }
        if !title.is_empty() {
            self.bold(x + 2, y, w - 4, &format!(" {title} "), Label);
        }
    }
    fn top(&mut self, app: &App, rail: u16) {
        let task = app.task();
        let wide = rail > 0;
        let chip = if app.demo && wide {
            format!("SAMPLE · {}", app.agent)
        } else if app.demo {
            "SAMPLE".into()
        } else {
            app.agent.clone()
        };
        let cw = UnicodeWidthStr::width(chip.as_str()).min(usize::from(self.w / 3)) as u16;
        let end = self.w - 1 - cw;
        self.background(end, 0, cw, 1, Raised);
        self.bold(end, 0, cw, &chip, Label);
        self.bold(1, 0, 3, "[*]", Violet);
        let prefix = if wide { "Repo Wizard   " } else { "" };
        let bar = match app.overlay {
            Some(Overlay::Diff) => {
                let files = &task.outcome.files;
                let file = &files[app.file];
                format!(
                    "Diff {}/{}   {}   {}",
                    app.file + 1,
                    files.len(),
                    file.path,
                    file.stats()
                )
            }
            Some(view) => format!("{view:?}"),
            None => {
                let mut bar = format!("{} · {}", app.project, task.folder.branch);
                if !wide {
                    bar += &format!("   {}/{}", app.index + 1, app.tasks.len());
                    if self.w >= 72 {
                        bar += &format!(" {}", task.name());
                    }
                }
                bar
            }
        };
        self.text(5, 0, end - 6, &format!("{prefix}{bar}"), Text);
    }

    fn rail(&mut self, app: &App, w: u16) {
        self.bold(1, 2, w - 2, "TASKS", Muted);
        for y in 2..=self.h - 4 {
            self.text(w, y, 1, "│", Line);
        }
        let visible = usize::from((self.h - 5) / 3);
        let offset = (app.index + 1).saturating_sub(visible);
        let mut y = 4;
        for (i, t) in app.tasks.iter().enumerate().skip(offset).take(visible) {
            if i == app.index {
                self.background(0, y, w, 2, Raised);
                self.bold(1, y, 1, "▸", Violet);
                self.bold(3, y, w - 4, t.name(), Text);
            } else {
                self.text(3, y, w - 4, t.name(), Label);
            }
            self.text(
                3,
                y + 1,
                w - 4,
                &format!("{} · {}", t.folder.branch, t.phase.label()),
                Muted,
            );
            y += 3;
        }
        if !app.trees.is_empty() && y + 1 < self.h - 3 {
            self.bold(1, y, w - 2, "WORKTREES", Muted);
            for tree in &app.trees {
                y += 1;
                if y >= self.h - 2 {
                    break;
                }
                self.text(3, y, w - 4, &tree.branch, Muted);
            }
        }
    }

    fn footer(&mut self, app: &App, keys: &str, status: &str) {
        let notice = &app.task().notice;
        let sample = if self.w >= 96 {
            "Sample project in a temp folder. The agent step replays a prepared change. No AI call."
        } else {
            "Sample project. Prepared change, no AI call."
        };
        let line = if !status.is_empty() {
            status
        } else if !notice.is_empty() {
            notice.as_str()
        } else if app.missing_node {
            "No check will run: node is not installed."
        } else if app.demo {
            sample
        } else {
            app.task().phase.label()
        };
        self.text(1, self.h - 2, self.w - 2, line, Muted);
        if let Some((_, question)) = app.confirm {
            self.bold(
                1,
                self.h - 1,
                self.w - 2,
                &format!("{question} [y/n]"),
                Violet,
            );
        } else {
            self.text(1, self.h - 1, self.w - 2, keys, Label);
        }
    }

    fn draft(&mut self, app: &App, x: u16, w: u16) {
        let task = app.task();
        self.background(x + 1, 4, w - 2, 4, Inset);
        self.panel(x, 3, w, 6, "", task.focused);
        let mut text = task.goal.text.clone();
        if task.focused {
            text.insert(task.goal.cursor, '█');
        }
        let lines = wrap(&text, w - 4);
        let offset = lines
            .iter()
            .position(|s| s.contains('█'))
            .unwrap_or(0)
            .saturating_sub(3);
        for (i, line) in lines.iter().skip(offset).take(4).enumerate() {
            self.text(x + 2, 4 + i as u16, w - 4, line, Text);
        }
        if task.goal.text.is_empty() {
            self.text(
                x + 4,
                4,
                w - 6,
                "Describe the change in plain words.",
                Muted,
            );
        }
        let plan = if app.agent.is_empty() {
            "No agent found. Run `rw doctor`.".into()
        } else if let Some(command) = &task.folder.command {
            format!(
                "{} reads the repo, makes the change, runs {command}.",
                app.agent
            )
        } else {
            format!(
                "{} reads the repo and makes the change. No check will run.",
                app.agent
            )
        };
        for (i, line) in wrap(&plan, w).iter().take(2).enumerate() {
            self.text(x, 10 + i as u16, w, line, Label);
        }
        self.text(x, 12, w, "○ Read   ○ Edit   ○ Check   ○ Result", Muted);
        self.footer(
            app,
            if self.w < 72 && task.focused {
                "[Enter] Run  [Ctrl+J] New line  [Esc] Commands  [?] Help"
            } else if self.w < 72 {
                "[r] Run [e] Edit [f] Files [n] New [t] Shell [?] Help"
            } else if task.focused {
                "[Enter] Run   [Ctrl+J] New line   [Esc] Commands   [?] Help"
            } else {
                "[r] Run  [e] Edit  [f] Files  [n] New  [t] Shell  [?] Help  [q] Quit"
            },
            "",
        );
    }

    fn running(&mut self, app: &App, x: u16, w: u16) {
        let t = app.task();
        let h = if self.h >= 18 { 8 } else { 6 };
        self.panel(x, 5, w, h, "Working", false);
        let what = if t.turn == 1 {
            "writing the change"
        } else {
            "fixing what the check found"
        };
        let details = [
            if t.packed.is_empty() {
                String::new()
            } else {
                format!("{} files", t.packed.len())
            },
            format!("{what} · try {} of {}", t.turn, app.max_turns),
            t.folder
                .command
                .clone()
                .unwrap_or_else(|| "No check".into()),
            String::new(),
        ];
        for (i, label) in ["Read", "Edit", "Check", "Result"].iter().enumerate() {
            let y = 5 + (h - 4) / 2 + i as u16;
            let (glyph, role) = if i < t.step {
                ("✓", Label)
            } else if i == t.step {
                ("●", Violet)
            } else {
                ("○", Muted)
            };
            self.bold(x + 3, y, 10, &format!("{glyph} {label}"), role);
            self.text(
                x + 14,
                y,
                w - 24,
                &details[i],
                if i == t.step { Text } else { Label },
            );
            if i == t.step {
                self.text(
                    x + w - 7,
                    y,
                    6,
                    &format!("{}:{:02}", t.elapsed / 60, t.elapsed % 60),
                    Label,
                );
            }
        }
        let note = if w >= 63 {
            "The change is tried in your folder for the check, then put back."
        } else {
            "The check tries the edit here, then restores files."
        };
        self.text(x, 6 + h, w, note, Muted);
        self.footer(
            app,
            "[Esc] Cancel run   [n] New task   [?] Help   [q] Quit",
            "",
        );
    }
    fn outcome(&mut self, app: &App, x: u16, w: u16) {
        let task = app.task();
        let phase = task.phase;
        let o = &task.outcome;
        let wide = self.w >= 96;
        let compact = self.w < 72 || self.h < 19;
        let large = wide && self.h >= 23;
        let applied = matches!(phase, Phase::Applied | Phase::Done);
        let count = o.files.len();
        let (added, removed) = o.totals();
        let stale = o.check.as_ref().is_some_and(|v| v.stale());
        let (sign, word, role) = if o.passed() {
            ("✓", "passed", Emerald)
        } else if stale {
            ("○", "stale", Amber)
        } else if o.check.is_some() {
            ("✗", "failed", Rose)
        } else {
            ("○", "not run", Amber)
        };
        let units = if wide { " files" } else { "" };
        let mut col = self.text(
            x,
            5,
            w,
            &format!(
                "✓ Read {}{units}   ✓ Edit {count}{units}   ",
                task.packed.len()
            ),
            Label,
        );
        col = self.bold(
            col,
            5,
            (x + w).saturating_sub(col),
            &format!("{sign} Check {word}"),
            role,
        );
        let marker = if applied { "✓" } else { "●" };
        self.bold(
            col,
            5,
            (x + w).saturating_sub(col),
            &format!("   {marker} {}", phase.label()),
            if applied { Label } else { Violet },
        );
        let h = if compact {
            6
        } else if large {
            if applied {
                12
            } else {
                13
            }
        } else {
            10
        };
        self.panel(x, 7, w, h, phase.label(), false);
        let (title, note, keys) = match phase {
            Phase::Applied | Phase::Done => (
                format!("{count} files written to {}.", task.folder.branch),
                if phase == Phase::Done {
                    "Undo copy removed."
                } else if compact {
                    "Undo puts your files back. Done removes Undo."
                } else {
                    "Try it. Undo puts your files back exactly as they were."
                },
                if phase == Phase::Done {
                    "[n] New task"
                } else if task.run_id.is_some() {
                    "[Esc] Cancel check"
                } else {
                    "[u] Undo    [Enter] Done"
                },
            ),
            Phase::Ready if o.passed() => (
                "The change passed your check.".into(),
                if wide {
                    "Your files are unchanged. Accept writes the change."
                } else {
                    "Files unchanged. Accept writes the change."
                },
                "[Enter] Accept    [u] Discard",
            ),
            Phase::CheckFailed => (
                format!(
                    "The check still fails after {} {}.",
                    o.turns,
                    if o.turns == 1 { "try" } else { "tries" }
                ),
                "Review the diff before accepting.",
                "[d] Diff  [r] Run again  [a] Accept  [u] Discard",
            ),
            _ => (
                if stale {
                    "Files changed since the check."
                } else {
                    "Ready, not checked."
                }
                .into(),
                if stale {
                    "Run again to check the change."
                } else {
                    "No check ran for this change."
                },
                "[d] Diff  [r] Run again  [a] Accept  [u] Discard",
            ),
        };
        let y = if compact { 8 } else { 9 };
        self.bold(x + 3, y, 1, sign, role);
        self.bold(x + 5, y, w - 7, &title, Text);
        let command = task.folder.command.as_deref().unwrap_or("-");
        let tries = format!("Tries     {} of {}", o.turns, app.max_turns);
        let suffix = if applied && !o.rechecked && o.passed() && large {
            " before applying"
        } else {
            ""
        };
        let check = format!("Check     {command}   {word}{suffix}");
        if compact {
            self.text(
                x + 5,
                9,
                w - 7,
                &format!("{count} files  +{added} -{removed}   {command}  {word}"),
                Label,
            );
        } else {
            let changed = format!("Changed   {count} files   +{added} -{removed}");
            let facts = if applied {
                vec![&check, &tries]
            } else if large {
                vec![&changed, &check, &tries]
            } else {
                vec![&changed, &check]
            };
            for (i, fact) in facts.iter().enumerate() {
                self.text(x + 5, 11 + i as u16, w - 7, fact, Label);
            }
        }
        let action = 7 + h - if large { 3 } else { 2 };
        self.text(
            x + 3,
            action - if large { 2 } else { 1 },
            w - 5,
            note,
            Label,
        );
        self.bold(x + 3, action, w - 5, keys, Text);
        let extra = 7 + h + 2;
        if applied && extra + 1 < self.h - 2 {
            self.bold(x, extra, w, "CHANGED", Muted);
            for (i, file) in o.files.iter().take((self.h - 3 - extra).into()).enumerate() {
                self.text(x, extra + i as u16 + 1, 27, &file.path, Label);
                self.text(x + 28, extra + i as u16 + 1, w - 28, &file.stats(), Text);
            }
        }
        if phase == Phase::CheckFailed {
            for (i, line) in o
                .diagnostic
                .lines()
                .take(8.min(self.h.saturating_sub(extra + 2) as usize))
                .enumerate()
            {
                self.text(x, extra + i as u16, w, line, Label);
            }
        }
        let footer = if !wide && phase == Phase::Applied {
            "[c] Check  [d] Diff  [f] Files  [n] New  [?] Help [q] Quit"
        } else if wide && phase == Phase::Applied {
            "[c] Check again   [d] Diff   [f] Files   [n] New task   [t] Shell   [?] Help   [q] Quit"
        } else if wide {
            "[d] Diff   [f] Files   [n] New task   [t] Shell   [?] Help   [q] Quit"
        } else if self.w >= 72 {
            "[d] Diff  [f] Files  [Tab] Tasks  [n] New  [?] Help  [q] Quit"
        } else {
            "[d] Diff  [f] Files  [n] New  [?] Help  [q] Quit"
        };
        self.footer(app, footer, "");
    }
    fn overlay(&mut self, app: &App, view: Overlay) {
        let t = app.task();
        let height = usize::from(self.h - 4);
        if view == Overlay::Diff {
            for (i, (sign, line)) in t.outcome.files[app.file]
                .rows
                .iter()
                .skip(app.scroll)
                .take(height)
                .enumerate()
            {
                let y = 2 + i as u16;
                let role = match sign {
                    '+' => {
                        self.background(0, y, self.w, 1, Add);
                        Emerald
                    }
                    '-' => {
                        self.background(0, y, self.w, 1, Remove);
                        Rose
                    }
                    _ => Text,
                };
                self.text(1, y, self.w - 2, line, role);
            }
            self.footer(
                app,
                if self.w < 80 {
                    "[j/k] Scroll  [Tab/Shift+Tab] File  [Esc] Back  [?] Help"
                } else {
                    "[j/k] Scroll   [Tab] Next file   [Shift+Tab] Previous   [Esc] Back   [?] Help"
                },
                if t.phase.pending() {
                    "Not written yet. Accept from the result card."
                } else {
                    "Written to your folder."
                },
            );
            return;
        }
        let lines: Vec<String> = match view {
            Overlay::Help => HELP.iter().map(|s| s.to_string()).collect(),
            Overlay::Worktrees => app
                .trees
                .iter()
                .enumerate()
                .map(|(i, f)| format!("{} {}", if i == app.scroll { "▸" } else { " " }, f.branch))
                .collect(),
            _ => {
                let mut lines = vec!["Read by the harness".into()];
                lines.extend(
                    t.packed
                        .iter()
                        .map(|f| format!("  {}   {:?}", f.path, f.mode)),
                );
                lines.extend(["".into(), "Changed".into()]);
                lines.extend(
                    t.outcome
                        .files
                        .iter()
                        .map(|f| format!("  {}   {}", f.path, f.stats())),
                );
                lines
            }
        };
        let start = app.scroll.min(lines.len().saturating_sub(height));
        for (i, line) in lines.iter().skip(start).take(height).enumerate() {
            self.text(
                2,
                2 + i as u16,
                self.w - 4,
                line,
                if line.starts_with('▸') {
                    Violet
                } else {
                    Text
                },
            );
        }
        self.footer(
            app,
            if view == Overlay::Worktrees {
                "[j/k] Folder   [Enter] New task   [Esc] Back"
            } else {
                "[j/k] Scroll   [Esc] Back"
            },
            "",
        );
    }
}

fn wrap(text: &str, width: u16) -> Vec<String> {
    let mut lines = Vec::new();
    let mut line = String::new();
    let mut used = 0;
    for g in text.graphemes(true) {
        let w = g.width();
        if g == "\n" || used + w > usize::from(width) {
            lines.push(std::mem::take(&mut line));
            used = 0;
            if g == "\n" {
                continue;
            }
        }
        line.push_str(g);
        used += w;
    }
    lines.push(line);
    lines
}

pub fn draw(frame: &mut Frame, app: &App, theme: &Theme) {
    let Rect {
        width: w,
        height: h,
        ..
    } = frame.area();
    let mut c = Canvas {
        buf: frame.buffer_mut(),
        theme,
        w,
        h,
    };
    if theme.depth == Depth::Rgb {
        c.background(0, 0, w, h, Base);
    }
    if w < 60 || h < 16 {
        c.text(0, 0, w, "Resize to at least 60 x 16.", Label);
        return;
    }
    let rail = match w {
        120.. => 34,
        96.. => 30,
        _ => 0,
    };
    c.top(app, rail);
    if let Some(view) = app.overlay {
        c.overlay(app, view);
        return;
    }
    if rail > 0 {
        c.rail(app, rail);
    }
    let x = if rail > 0 { rail + 3 } else { 2 };
    let width = w - x - 2;
    let task = app.task();
    c.bold(x, 2, width, "GOAL", Muted);
    if task.phase == Phase::Draft {
        c.draft(app, x, width);
        return;
    }
    for (i, line) in wrap(&task.goal.text, width).iter().take(2).enumerate() {
        c.text(x, 3 + i as u16, width, line, Text);
    }
    match task.phase {
        Phase::Running => c.running(app, x, width),
        Phase::Failed | Phase::NoChange => {
            c.panel(x, 6, width, 6, task.phase.label(), false);
            let message = if task.phase == Phase::Failed {
                format!(
                    "The run stopped: {}",
                    task.notice.lines().next().unwrap_or_default()
                )
            } else {
                "No change was made.".into()
            };
            c.bold(x + 2, 8, width - 4, &message, Text);
            c.footer(
                app,
                "[e] Edit goal  [r] Run again  [n] New  [?] Help  [q] Quit",
                "",
            );
        }
        _ => c.outcome(app, x, width),
    }
}
