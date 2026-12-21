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
    fn panel(&mut self, x: u16, y: u16, w: u16, h: u16, title: &str) {
        let role = Faint;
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
    fn top(&mut self, app: &App) {
        let chip = if app.demo && self.w >= 72 {
            format!("SAMPLE · {}", app.agent)
        } else if app.demo {
            "SAMPLE".into()
        } else {
            app.agent.clone()
        };
        let chip = self.theme.glyphs(&chip);
        let cw = chip.width().min(usize::from(self.w / 3)) as u16;
        let end = self.w - 1 - cw;
        self.background(end, 0, cw, 1, Raised);
        self.bold(end, 0, cw, &chip, Label);
        self.bold(1, 0, 3, "[*]", Violet);
        let prefix = if self.w >= 96 { "Repo Wizard   " } else { "" };
        let bar = match app.overlay {
            Some(Overlay::Diff) => {
                let files = &app.turn.outcome.files;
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
            None => format!("{} · {}", app.project, app.folder.branch),
        };
        let mut left = self.theme.glyphs(&format!("{prefix}{bar}"));
        let title_width = left.width();
        if self.w >= 72 && app.overlay.is_none() {
            if let Some(cmd) = &app.folder.command {
                left += &format!("   check {}", clip(&self.theme.glyphs(cmd), 28));
            } else {
                left += "   no check";
            }
        }
        let left = clip(&left, usize::from(end - 6));
        self.text(5, 0, end - 6, &left, Text);
        if title_width < left.width() {
            self.buf.set_style(
                Rect::new(
                    5 + title_width as u16,
                    0,
                    (left.width() - title_width) as u16,
                    1,
                ),
                self.theme.style(Muted),
            );
        }
    }

    fn footer(&mut self, app: &App) {
        let available = self.w - 2;
        let y = self.h - 1;
        if let Some((_, question)) = app.confirm {
            let question = match question {
                QUIT_DURING_RECHECK if question.width() + 6 > usize::from(available) => {
                    "Cancel check, keep change, remove undo copy?"
                }
                _ => question,
            };
            self.bold(1, y, available, &format!("{question} [y/n]"), Violet);
            return;
        }
        let turn = &app.turn;
        let status = if app.overlay == Some(Overlay::Diff) {
            if turn.phase.pending() {
                "Not written yet."
            } else {
                "Written to your folder."
            }
        } else if !turn.notice.is_empty() {
            &turn.notice
        } else if app.missing_node {
            "No check will run: node is not installed."
        } else if app.demo && self.w >= 96 {
            "Sample project. Prepared change, no AI call."
        } else if app.demo {
            "Sample: prepared change, no AI call."
        } else if turn.phase.idle() {
            ""
        } else {
            turn.phase.label()
        };
        let hints = hints(app);
        let least = hints.iter().find(|(_, keep)| *keep == 1).unwrap().0;
        let left = clip(
            &self.theme.glyphs(status),
            usize::from(available) - least.len() - 2,
        );
        let budget = usize::from(available) - left.width() - if left.is_empty() { 0 } else { 2 };
        let mut keep = hints.len();
        let right = loop {
            let text = hints
                .iter()
                .filter(|(_, k)| *k <= keep)
                .map(|(s, _)| *s)
                .collect::<Vec<_>>()
                .join("  ");
            if text.len() <= budget {
                break text;
            }
            keep -= 1;
        };
        let width = right.len() as u16;
        self.text(1, y, available.saturating_sub(width + 2), &left, Muted);
        self.text(self.w - 1 - width, y, width, &right, Label);
    }

    fn band(&mut self, top: u16, lines: &[String], pad: u16) {
        let h = lines.len() as u16 + 2 * pad;
        self.background(0, top, self.w, h, Raised);
        if matches!(self.theme.depth, Depth::Rgb | Depth::Indexed) {
            self.background(0, top, 1, h, Focus);
        }
        self.bold(2, top + pad, 1, "›", Violet);
        for (i, line) in lines.iter().enumerate() {
            self.text(4, top + pad + i as u16, self.w - 6, line, Text);
        }
    }

    fn prompt(&mut self, goal: &Goal) -> u16 {
        let mut text = goal.text.clone();
        text.insert(goal.cursor, '█');
        let lines = wrap(&text, self.w - 6);
        let cursor = lines.iter().position(|s| s.contains('█')).unwrap_or(0);
        let offset = cursor.saturating_sub(3);
        let visible = &lines[offset..lines.len().min(offset + 4)];
        let top = self.h - 3 - visible.len() as u16;
        self.band(top, visible, 1);
        if goal.text.is_empty() {
            self.text(6, top + 1, self.w - 8, "Describe the change...", Muted);
        }
        top
    }

    fn slash(&mut self, prefix: &str, end: u16) {
        let list = commands(prefix).collect::<Vec<_>>();
        let top = end - list.len() as u16;
        for (i, (name, description)) in list.iter().enumerate() {
            let y = top + i as u16;
            self.text(0, y, self.w, &" ".repeat(self.w.into()), Text);
            if i == 0 {
                self.bold(4, y, 8, name, Violet);
            } else {
                self.text(4, y, 8, name, Label);
            }
            self.text(12, y, self.w - 14, description, Muted);
        }
    }

    fn receipts(&mut self, items: &[Receipt], end: u16, turn_rows: u16) -> u16 {
        let spare = end.saturating_sub(2 + turn_rows);
        if items.is_empty() || spare < 2 {
            return 2;
        }
        let shown = items.len().min(usize::from(spare - 1));
        let hidden = items.len() - shown;
        let w = self.w - 4;
        for (i, item) in items[hidden..].iter().enumerate() {
            let y = 2 + i as u16;
            if i == 0 && hidden > 0 && shown >= 2 {
                self.text(2, y, w, &format!("… {} earlier turns", hidden + 1), Muted);
                continue;
            }
            let (mark, tail) = receipt_parts(item, self.w >= 72);
            let tail = self.theme.glyphs(&tail);
            let space = usize::from(w).saturating_sub(2 + tail.width());
            let title = clip(&self.theme.glyphs(&item.title), space);
            let x = self.text(
                2,
                y,
                w - tail.width().min(w.into()) as u16,
                &format!("{mark} {title}"),
                Label,
            );
            self.text(x, y, self.w - 2 - x, &tail, Muted);
        }
        3 + shown as u16
    }

    fn draft(&mut self, app: &App, x: u16, w: u16) {
        let plan = if app.agent.is_empty() {
            "No agent found. Run `rw doctor`.".into()
        } else if let Some(command) = &app.folder.command {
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

        let mut y = 2;
        for line in wrap(&plan, w).iter().take(2) {
            self.text(x, y, w, line, Label);
            y += 1;
        }
        self.text(
            x,
            y + u16::from(self.h >= 20),
            w,
            "○ Read   ○ Edit   ○ Check   ○ Result",
            Muted,
        );
    }
    fn running(&mut self, app: &App, x: u16, top: u16, w: u16, h: u16) {
        let t = &app.turn;
        self.panel(x, top, w, h, "Working");
        let what = if t.attempt == 1 {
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
            format!("{what} · try {} of {}", t.attempt, app.max_turns),
            app.folder
                .command
                .clone()
                .unwrap_or_else(|| "No check".into()),
            String::new(),
        ];
        for (i, label) in ["Read", "Edit", "Check", "Result"].iter().enumerate() {
            let y = top + (h - 4) / 2 + i as u16;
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
        self.text(x, top + 1 + h, w, note, Muted);
    }
    fn outcome(&mut self, app: &App, x: u16, top: u16, w: u16, h: u16) {
        let turn = &app.turn;
        let phase = turn.phase;
        let o = &turn.outcome;
        let wide = self.w >= 96;
        let compact = self.w < 72 || self.h < 19;
        let large = wide && self.h >= 23;
        let applied = phase == Phase::Applied;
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
            top - 2,
            w,
            &format!(
                "✓ Read {}{units}   ✓ Edit {count}{units}   ",
                turn.packed.len()
            ),
            Label,
        );
        col = self.bold(
            col,
            top - 2,
            (x + w).saturating_sub(col),
            &format!("{sign} Check {word}"),
            role,
        );
        let marker = if applied { "✓" } else { "●" };
        self.bold(
            col,
            top - 2,
            (x + w).saturating_sub(col),
            &format!("   {marker} {}", phase.label()),
            if applied { Label } else { Violet },
        );
        self.panel(x, top, w, h, phase.label());
        let (title, note, keys) = match phase {
            Phase::Applied => (
                format!("{count} files written to {}.", app.folder.branch),
                if compact {
                    "Undo puts your files back. Done keeps the change."
                } else {
                    "Try it. Undo puts your files back exactly as they were."
                },
                if turn.run_id.is_some() {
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
        let y = top + if compact { 1 } else { 2 };
        self.bold(x + 3, y, 1, sign, role);
        self.bold(x + 5, y, w - 7, &title, Text);
        let command = if o.check.is_some() {
            app.folder.command.as_deref().unwrap_or("-")
        } else {
            "-"
        };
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
                top + 2,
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
                self.text(x + 5, top + 4 + i as u16, w - 7, fact, Label);
            }
        }
        let action = top + h - if large { 3 } else { 2 };
        self.text(
            x + 3,
            action - if large { 2 } else { 1 },
            w - 5,
            note,
            Label,
        );
        self.bold(x + 3, action, w - 5, keys, Text);
        let extra = top + h + 2;
        if applied && extra + 1 < self.h - 1 {
            self.bold(x, extra, w, "CHANGED", Muted);
            for (i, file) in o.files.iter().take((self.h - 2 - extra).into()).enumerate() {
                self.text(x, extra + i as u16 + 1, 27, &file.path, Label);
                self.text(x + 28, extra + i as u16 + 1, w - 28, &file.stats(), Text);
            }
        }
        if phase == Phase::CheckFailed {
            for (i, line) in o
                .diagnostic
                .lines()
                .take(8.min(self.h.saturating_sub(extra + 1) as usize))
                .enumerate()
            {
                self.text(x, extra + i as u16, w, line, Label);
            }
        }
    }
    fn overlay(&mut self, app: &App, view: Overlay) {
        let t = &app.turn;
        let height = usize::from(self.h - 3);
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
            return;
        }
        let lines: Vec<String> = match view {
            Overlay::Help => HELP.iter().map(|s| s.to_string()).collect(),
            Overlay::Diff => unreachable!(),
            Overlay::Files => {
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
            self.text(2, 2 + i as u16, self.w - 4, line, Text);
        }
    }
}

pub(super) fn hints(app: &App) -> &'static [(&'static str, usize)] {
    let goal = &app.turn.goal.text;
    match app.overlay {
        Some(Overlay::Diff) => &[
            ("[j/k] Scroll", 2),
            ("[Tab] File", 3),
            ("[Esc] Back", 1),
            ("[?] Help", 4),
        ],
        Some(Overlay::Files | Overlay::Help) => &[("[j/k] Scroll", 2), ("[Esc] Back", 1)],
        None if app.turn.phase == Phase::Running => {
            &[("[Esc] Cancel run", 1), ("[?] Help", 2), ("[q] Quit", 3)]
        }
        None if app.turn.phase == Phase::Applied => &[
            ("[c] Check", 2),
            ("[d] Diff", 3),
            ("[f] Files", 4),
            ("[t] Shell", 6),
            ("[?] Help", 1),
            ("[q] Quit", 5),
        ],
        None if app.turn.phase.pending() => &[
            ("[d] Diff", 2),
            ("[f] Files", 3),
            ("[t] Shell", 5),
            ("[?] Help", 1),
            ("[q] Quit", 4),
        ],
        None if app.busy() => &[("[Esc] Cancel check", 1)],
        None if goal.is_empty() => &[("[/] Commands", 2), ("[?] Help", 1), ("[Ctrl+D] Quit", 3)],
        None if goal.starts_with('/') => &[
            ("[Enter] Run", 1),
            ("[Tab] Complete", 2),
            ("[Esc] Close", 3),
        ],
        None => &[
            ("[Enter] Run", 1),
            ("[Ctrl+J] New line", 2),
            ("[Ctrl+C] Clear", 3),
        ],
    }
}

pub fn receipt_parts(item: &Receipt, wide: bool) -> (&'static str, String) {
    let (mark, word) = match item.check {
        Kept::Passed => ("✓", "passed"),
        Kept::Failed => ("✗", "failed"),
        Kept::NotChecked => ("○", "not checked"),
    };
    let phrase = match &item.command {
        Some(cmd) if wide && item.check != Kept::NotChecked => {
            format!("{} {word}", clip(&super::theme::sanitize(cmd), 24))
        }
        _ => word.into(),
    };
    let plural = if item.files == 1 { "" } else { "s" };
    let removed = if item.removed == 0 {
        String::new()
    } else {
        format!(" -{}", item.removed)
    };
    (
        mark,
        format!(
            " · {} file{plural} +{}{removed} · {phrase}",
            item.files, item.added
        ),
    )
}

fn clip(text: &str, width: usize) -> String {
    if width == 0 {
        return String::new();
    }
    if text.width() <= width {
        return text.into();
    }
    let mut result = String::new();
    let mut used = 0;
    for g in text.graphemes(true) {
        used += g.width();
        if used >= width {
            break;
        }
        result.push_str(g);
    }
    result.push('…');
    result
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
    c.top(app);
    let x = 2;
    let width = w - 4;
    let turn = &app.turn;
    let phase = turn.phase;
    if let Some(view) = app.overlay {
        c.overlay(app, view);
    } else if phase.idle() {
        let end = c.prompt(&turn.goal);
        let stopped = matches!(phase, Phase::Failed | Phase::NoChange);
        let y = c.receipts(&app.receipts, end, if stopped { 3 } else { 0 });
        if stopped {
            c.panel(x, y, width, 3, phase.label());
            let message = if phase == Phase::Failed {
                format!(
                    "The run stopped: {}",
                    turn.notice.lines().next().unwrap_or_default()
                )
            } else {
                "No change was made.".into()
            };
            c.bold(x + 2, y + 1, width - 4, &message, Text);
        } else if phase == Phase::Draft
            && app.receipts.is_empty()
            && commands(&turn.goal.text).next().is_none()
        {
            c.draft(app, x, width);
        }
        c.slash(&turn.goal.text, end);
    } else {
        let mut lines = wrap(&turn.goal.text, w - 6);
        if lines.len() > 2 {
            lines.truncate(2);
            lines[1] = clip(&format!("{}…", lines[1]), (w - 6).into());
        }
        let g = lines.len() as u16;
        let panel_height = if phase == Phase::Running {
            if h >= 18 {
                8
            } else {
                6
            }
        } else if w < 72 || h < 19 {
            6
        } else if w >= 96 && h >= 23 {
            if phase == Phase::Applied {
                12
            } else {
                13
            }
        } else {
            10
        };
        let y = c.receipts(&app.receipts, h - 1, g + 3 + panel_height);
        c.band(y, &lines, 0);
        if phase == Phase::Running {
            c.running(app, x, y + g + 1, width, panel_height);
        } else {
            c.outcome(app, x, y + g + 3, width, panel_height);
        }
    }
    c.footer(app);
}
