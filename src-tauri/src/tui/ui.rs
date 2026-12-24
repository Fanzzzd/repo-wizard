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
use repo_wizard::services::{trial_check::VerdictId, trial_sanitize::sanitize_plain};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

fn file_count(n: usize) -> String {
    format!("{n} {}", if n == 1 { "file" } else { "files" })
}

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

    fn top(&mut self, app: &App) {
        let cmd = app.folder.command.as_deref().unwrap_or("no check");
        let project = format!("{} · {} · {cmd}", app.project, app.folder.branch);
        let n = app.selected().map_or(0, |s| s.ordinal);
        let total = app.published().next_back().map_or(0, |s| s.ordinal);
        let status = if app.preview.is_some() {
            "preview"
        } else if app.task.pointer.is_some() {
            "not in your folder"
        } else {
            "in your folder"
        };
        let mut right = if n == 0 && total > 0 {
            format!("{total} in history · /history")
        } else if total > 0 {
            format!("step {n} of {total} · {status}")
        } else {
            String::new()
        };
        if app.demo {
            let tag = if self.w >= 90 || total == 0 {
                "SAMPLE · sample-agent"
            } else {
                "SAMPLE"
            };
            right = format!("{tag}   {right}");
        }
        let w = self.w - 4;
        if project.width() + right.width() + 2 > w as usize && self.w < 80 && n > 0 {
            right = if app.demo {
                format!("SAMPLE · step {n} of {total}")
            } else {
                format!("step {n} of {total}")
            };
        }
        let len = (right.width() as u16).min(w - 2);
        let room = w - len - 1;
        let project = clip(&project, room.into());
        self.text(2, 0, room, &project, Label);
        self.bold(2, 0, room.min(app.project.width() as u16), &project, Text);
        // Only the sample marker is accented. Step and folder status read as facts.
        let x = self.w - 2 - len;
        self.text(x, 0, len, &right, Label);
        if app.demo {
            self.text(x, 0, len.min(6), "SAMPLE", Violet);
        }
    }
    fn ladder(&mut self, app: &App) -> u16 {
        let t = &app.task;
        let compact = self.h < 21;
        let mut y = if compact { 1 } else { 2 };
        let head = app.selected().map(|s| s.id.as_str());
        let chain = t.chain(head).unwrap_or_default();
        let limit = if compact {
            1
        } else if self.h < 28 {
            3
        } else {
            6
        };
        let steps = &chain[chain.len().saturating_sub(limit)..];
        let mut line = false;
        for s in steps {
            if !line && s.epoch == t.folder_line.epoch {
                self.boundary(app, y);
                line = true;
                y += 1;
            }
            let (a, r) = s
                .touched
                .iter()
                .fold((0, 0), |(a, r), f| (a + f.added, r + f.removed));
            let stats = format!("+{a} -{r}");
            let active = head == Some(&s.id);
            if active && self.theme.depth == Depth::Rgb {
                self.background(1, y, self.w - 2, 1, Raised);
            }
            let id = if active && app.task.last_attempt.is_none() {
                app.turn
                    .result
                    .as_ref()
                    .map_or(s.verdict_at_publish, |r| r.check_verdict())
            } else {
                s.verdict_at_publish
            };
            let mark = match id {
                VerdictId::Passed => "✓",
                VerdictId::CheckFailed => "✗",
                _ => "○",
            };
            let label = format!(
                "{} {:>2} {mark}  ",
                if active { "▸" } else { " " },
                s.ordinal
            );
            let x = self.bold(1, y, 12, &label, if active { Violet } else { Muted });
            let end = self.w - 2 - stats.len() as u16;
            let ask = std::iter::once(&s.ask)
                .chain(&s.amendments)
                .cloned()
                .collect::<Vec<_>>()
                .join(" + ");
            self.text(
                x,
                y,
                end - x - 1,
                &clip(&self.theme.glyphs(&ask), (end - x - 1).into()),
                if active { Text } else { Label },
            );
            self.text(
                end,
                y,
                self.w - end,
                &stats,
                if active { Violet } else { Muted },
            );
            y += 1;
        }
        if !line {
            self.boundary(app, y);
            y += 1;
        }
        y + u16::from(!compact)
    }
    fn boundary(&mut self, app: &App, y: u16) {
        let line = &app.task.folder_line;
        let detail = if let Some(w) = app.task.last_write() {
            let time = w.at / 60000;
            format!(
                "{} · {:02}:{:02} UTC · /undo",
                file_count(line.file_count),
                (time / 60) % 24,
                time % 60
            )
        } else if app.preview.is_some() || app.task.last_attempt.is_some() {
            "folder version".into()
        } else if app.task.pointer.is_some() {
            format!("{} pending", file_count(app.turn.files.len()))
        } else {
            "0 files pending".into()
        };
        let title = format!("══ in your folder · {detail} ");
        let x = self.text(2, y, self.w - 4, &title, Muted);
        self.text(
            x,
            y,
            self.w - x - 2,
            &"═".repeat((self.w - x - 2).into()),
            Faint,
        );
    }
    fn sheet(&mut self, app: &App, mut y: u16, end: u16) {
        let t = &app.turn;
        let w = self.w - 4;
        let compact = self.h < 21;
        if app.busy() {
            let status = if t.cancelling {
                "Stopping"
            } else if t.amending {
                "Restarting"
            } else {
                "Working"
            };
            let parent = app.task.current().map_or(String::new(), |s| {
                format!(" · step {} · still current", s.ordinal)
            });
            self.bold(
                2,
                y,
                w,
                &format!("{status} {}s{parent} · {}", t.elapsed, t.step),
                Violet,
            );
            y += 1;
            if !t.prompt.is_empty() {
                self.text(2, y, w, &format!("Requested  {}", t.prompt), Label);
                y += 1;
            }
            if !compact {
                y += 1;
            }
        }
        let Some(r) = &t.result else {
            if !app.busy() {
                self.bold(2, y, w, "Describe the change", Text);
                self.text(
                    2,
                    y + 1,
                    w,
                    &format!(
                        "Agent    {}",
                        if app.agent.is_empty() {
                            "No agent found. Run rw doctor."
                        } else {
                            &app.agent
                        }
                    ),
                    Label,
                );
                self.text(
                    2,
                    y + 2,
                    w,
                    &format!(
                        "Check    {}",
                        app.folder.command.as_deref().unwrap_or("No check selected")
                    ),
                    Label,
                );
                if let Some(setup) = &app.folder.setup {
                    self.text(2, y + 3, w, &format!("Setup    {setup}"), Label);
                }
                if app.demo {
                    self.text(
                        2,
                        y + 4,
                        w,
                        "Scripted edits in a temporary folder · real npm test",
                        Violet,
                    );
                }
            }
            return;
        };
        if y >= end {
            if matches!(app.confirm, Some((Effect::Accept(_), _))) {
                self.bold(
                    2,
                    self.h - 1,
                    w,
                    "Esc then /output for the full verdict",
                    Amber,
                );
            }
            return;
        }
        let passed = r.green && r.check_verdict() == VerdictId::Passed;
        let color = if passed { Emerald } else { Amber };
        let sentence = if passed {
            format!("✓ {}", r.verdict_sentence)
        } else {
            r.verdict_sentence.clone()
        };
        let sentence = self.theme.glyphs(&sentence);
        let available = usize::from(end - y);
        let lines = wrap_words(&sentence, w - 9);
        let (x, lines) = if lines.len() <= available {
            self.bold(2, y, 9, "Check", Label);
            (11, lines)
        } else {
            (2, wrap(&format!("Check    {sentence}"), w))
        };
        for line in &lines {
            if y == end - 1 && lines.len() > available {
                let hint = if app.confirm.is_some() {
                    "… Esc then /output for the full verdict"
                } else {
                    "… /output for the full verdict"
                };
                self.bold(2, y, w, hint, Amber);
                return;
            }
            self.bold(x, y, self.w - x - 2, line, color);
            y += 1;
        }
        if y >= end {
            return;
        }
        let cmd = r.check_command.as_deref().unwrap_or("No check");
        let mut evidence = vec![];
        if let Some(n) = r.tests_run {
            evidence.push(format!("{n} {}", if n == 1 { "test" } else { "tests" }));
        }
        if let Some(n) = r.exit_code {
            evidence.push(format!("exit {n}"));
        }
        if r.tries > 0 {
            evidence.push(format!("try {} of {}", r.tries, r.max_tries));
        }
        let details = if evidence.is_empty() {
            String::new()
        } else {
            format!(" · {}", evidence.join(" · "))
        };
        let width = (usize::from(w) - 9).saturating_sub(details.width());
        self.text(
            11,
            y,
            w - 9,
            &format!("{}{details}", clip(cmd, width)),
            Label,
        );
        y += 1;
        if r.verdict_id == VerdictId::CheckFailed && y < end {
            for line in sanitize_plain(&r.check_output)
                .lines()
                .filter(|s| !s.trim().is_empty())
                .take(2)
            {
                if y >= end {
                    break;
                }
                self.text(11, y, w - 9, line, Rose);
                y += 1;
            }
        }
        if let Some(setup) = &r.setup_command {
            if y < end {
                self.text(11, y, w - 9, &format!("After Accept: {setup}"), Label);
                y += 1;
            }
        }
        if app.task.last_attempt.is_some() && app.preview.is_none() && y < end {
            if let Some(s) = app.task.current() {
                self.text(
                    2,
                    y,
                    w,
                    &format!(
                        "Step {} still current · /use {} to return",
                        s.ordinal, s.ordinal
                    ),
                    Label,
                );
            }
            return;
        }
        if !compact {
            y += 1;
        }
        if y >= end {
            return;
        }
        let (a, d) = t.totals();
        let (da, dd) = t
            .delta
            .iter()
            .fold((0, 0), |(a, r), f| (a + f.added, r + f.removed));
        let total = format!("{} · +{a} -{d}", file_count(t.files.len()));
        let (summary, scope) = if t.applied() {
            (format!("{total} written · 0 pending"), String::new())
        } else if r.verdict_id == VerdictId::NoChange {
            ("Back to folder · 0 pending files".into(), String::new())
        } else {
            (
                total,
                format!(" · this step {} · +{da} -{dd}", file_count(t.delta.len())),
            )
        };
        self.bold(2, y, 9, "Changed", Label);
        // The whole change leads; the latest step's share follows in a quieter tone.
        let x = self.bold(11, y, w - 9, &summary, Text);
        self.text(x, y, (w + 2).saturating_sub(x), &scope, Label);
        y += 1 + u16::from(!compact);
        let chain = app
            .task
            .chain(app.selected().map(|s| s.id.as_str()))
            .unwrap_or_default();
        let count = t.files.len();
        let space = end.saturating_sub(y) as usize;
        let limit = space.saturating_sub(usize::from(count > space)).min(8);
        for file in t.files.iter().take(limit) {
            let delta = t.delta.iter().find(|d| d.path == file.path);
            let mark = match delta.map(|f| f.kind.as_str()) {
                Some("create") => "+",
                Some("delete") => "-",
                Some(_) => "~",
                None => " ",
            };
            let steps = chain
                .iter()
                .filter(|s| s.touched.iter().any(|p| p.path == file.path))
                .map(|s| s.ordinal.to_string())
                .collect::<Vec<_>>();
            let noun = if steps.len() == 1 { "step" } else { "steps" };
            let x = if compact { 3 } else { 11 };
            let width = (self.w / 3).min(40);
            self.text(x, y, 2, mark, Violet);
            let ink = if delta.is_some() { Text } else { Label };
            self.text(x + 2, y, width, &clip(&file.path, width.into()), ink);
            self.text(x + width + 3, y, 11, &file.stats(), Label);
            if !steps.is_empty() {
                self.text(
                    x + width + 14,
                    y,
                    w,
                    &format!("{noun} {}", steps.join(" ")),
                    Muted,
                );
            }
            y += 1;
        }
        if count > limit && y < end {
            self.text(11, y, w, &format!("{} more · /files", count - limit), Muted);
        }
    }
    fn prompt(&mut self, app: &App) -> u16 {
        let t = &app.turn;
        let mut text = t.goal.text.clone();
        text.insert(t.goal.cursor, '█');
        let lines = wrap(&text, self.w - 6);
        let cursor = lines.iter().position(|s| s.contains('█')).unwrap_or(0);
        let max = if self.h >= 24 { 4 } else { 2 };
        let offset = cursor.saturating_sub(max - 1);
        let visible = &lines[offset..lines.len().min(offset + max)];
        let top = self.h - 3 - visible.len() as u16;
        self.background(1, top - 1, self.w - 2, visible.len() as u16 + 2, Raised);
        self.bold(2, top, 2, "›", Focus);
        for (i, line) in visible.iter().enumerate() {
            self.text(4, top + i as u16, self.w - 6, line, Text);
        }
        let mut tone = Label;
        let mut note_x = 2;
        let note = if !t.notice.is_empty() {
            tone = Amber;
            t.notice.clone()
        } else if app.permission.is_some() {
            tone = Amber;
            "Agent requests permission · Ctrl+P review".into()
        } else if let Some(n) = app.preview {
            format!("Preview step {n} · read only · Esc return · /use {n}")
        } else if app.busy() {
            "Sending restarts from the parent and may cost more.".into()
        } else if t.goal.text.starts_with('/') {
            "Tab complete · Enter command · Esc cancel".into()
        } else if !t.goal.text.is_empty() && app.task.pointer.is_some() {
            tone = Amber;
            "Send or clear your draft first.".into()
        } else if t.pending() {
            let (cmd, ink) = if t.result.as_ref().unwrap().green {
                ("/accept", Violet)
            } else {
                ("/accept anyway", Amber)
            };
            note_x = self.bold(2, top - 2, self.w - 4, cmd, ink);
            format!(" writes {} to {}.", file_count(t.files.len()), app.project)
        } else if t.applied() {
            "Type the next change · /undo restores the last write".into()
        } else if t
            .result
            .as_ref()
            .is_some_and(|r| r.verdict_id == VerdictId::Stale)
        {
            "Use /retry to run again from the current folder.".into()
        } else {
            "Enter an instruction · /help for commands".into()
        };
        let width = self.w - note_x - 2;
        let mut end = top - 2;
        if t.notice.is_empty() {
            self.text(note_x, end, width, &note, tone);
        } else {
            let rows = wrap(&note, width);
            let count = rows.len().min(usize::from(end - 2));
            end -= count as u16 - 1;
            for (i, row) in rows.iter().take(count).enumerate() {
                self.text(note_x, end + i as u16, width, row, tone);
            }
        }
        if app.demo
            && t.goal.text.is_empty()
            && !app.busy()
            && app.preview.is_none()
            && (t.pending() || t.applied())
        {
            if let Some(goal) = app
                .selected()
                .and_then(|s| super::demo::GOALS.iter().position(|g| *g == s.ask))
                .and_then(|n| super::demo::GOALS.get(n + 1))
            {
                self.text(2, self.h - 2, self.w - 4, &format!("Next: {goal}"), Label);
            }
        }
        self.key_hints(app);
        end
    }
    fn key_hints(&mut self, app: &App) {
        let mut x = 2;
        let y = self.h - 1;
        for hint in hints(app).split(" · ") {
            if x > 2 {
                x = self.text(x, y, 3, " · ", Faint);
            }
            let (key, action) = hint.split_at(hint.find(' ').unwrap_or(hint.len()));
            x = self.text(x, y, self.w - x, key, Label);
            x = self.text(x, y, self.w - x, action, Muted);
        }
    }
    fn overlay(&mut self, app: &App, view: Overlay) {
        let w = self.w - 4;
        let mut rows = vec![];
        let mut title = format!("{view:?}");
        match view {
            Overlay::Diff => {
                let files = app.files();
                let scope = if app.latest {
                    "This step"
                } else {
                    "Whole change"
                };
                title = format!(
                    "Diff {}/{} · {scope}",
                    (app.file + 1).min(files.len()),
                    files.len()
                );
                if let Some(f) = files.get(app.file) {
                    rows.push((' ', format!("{}  {}", f.path, f.stats())));
                    rows.extend(f.rows.iter().cloned());
                }
            }
            Overlay::Help => {
                rows.extend(
                    COMMANDS
                        .iter()
                        .map(|(n, desc)| (' ', format!("{n:<16}{desc}"))),
                );
                rows.extend(HELP.iter().map(|s| (' ', s.to_string())));
            }
            Overlay::History => {
                rows.extend(
                    app.task
                        .steps
                        .iter()
                        .rev()
                        .map(|s| (' ', format!("{}  {:?}  {}", s.ordinal, s.state, s.ask))),
                );
            }
            Overlay::Output => {
                if let Some(r) = &app.turn.result {
                    rows.push((' ', r.verdict_sentence.clone()));
                    if let Some(cmd) = &r.check_command {
                        rows.push((' ', cmd.clone()));
                    }
                    if let Some(cmd) = &r.setup_command {
                        rows.push((' ', format!("Setup: {cmd}")));
                    }
                    rows.extend(
                        sanitize_plain(&r.check_output)
                            .lines()
                            .map(|s| (' ', s.into())),
                    );
                }
            }
            Overlay::Files => rows.extend(
                app.files()
                    .iter()
                    .map(|f| (' ', format!("{:<8} {}   {}", f.kind, f.path, f.stats()))),
            ),
        }
        if rows.is_empty() {
            rows.push((' ', "Nothing to show.".into()));
        }
        let rows = rows
            .into_iter()
            .flat_map(|(sign, s)| wrap(&s, w).into_iter().map(move |l| (sign, l)))
            .collect::<Vec<_>>();
        self.bold(2, 0, w, &title, Violet);
        let height = (self.h - 4) as usize;
        let start = app.scroll.min(rows.len().saturating_sub(height));
        for (i, (sign, line)) in rows.iter().skip(start).take(height).enumerate() {
            let y = 2 + i as u16;
            if *sign == '+' || *sign == '-' {
                self.background(0, y, self.w, 1, if *sign == '+' { Add } else { Remove });
            }
            self.text(2, y, w, line, if *sign == '-' { Rose } else { Text });
        }
        self.key_hints(app);
    }
}
pub(super) fn hints(app: &App) -> &'static str {
    match app.overlay {
        Some(Overlay::Diff) => "Left/Right file · Tab scope · Up/Down scroll · Esc back",
        Some(_) => "Up/Down scroll · PgUp/PgDn page · Esc back",
        None if app.busy() => "Enter stop & retry · Esc stop · Ctrl+J newline · /help",
        None if app.preview.is_some() => "Up/Down steps · Tab diff · Esc return · /help",
        None if app.turn.goal.text.is_empty() => "Enter send · Up steps · Tab diff · /back · /help",
        None => "Enter send · Ctrl+J newline · Ctrl+U clear · /help",
    }
}
fn wrap_words(text: &str, width: u16) -> Vec<String> {
    let mut rows = vec![];
    let mut rest = text;
    while !rest.is_empty() {
        let mut used = 0;
        let mut space = None;
        let mut end = 0;
        for (i, g) in rest.grapheme_indices(true) {
            used += g.width();
            if g == " " && i > 0 {
                space = Some(i)
            }
            if used > usize::from(width) {
                break;
            }
            end = i + g.len();
        }
        if end == rest.len() || end == 0 {
            break;
        }
        let split = space.unwrap_or(end);
        rows.push(rest[..split].to_string());
        rest = rest[split..].strip_prefix(' ').unwrap_or(&rest[split..]);
    }
    rows.push(rest.into());
    rows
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

    if let Some(view) = app.overlay {
        c.overlay(app, view);
        return;
    }
    c.top(app);
    let y = c.ladder(app);
    let end = if let Some((_, question)) = &app.confirm {
        let rows = wrap_words(&theme.glyphs(question), w - 4);
        let top = h.saturating_sub(rows.len() as u16 + 3).max(2);
        c.background(1, top - 1, w - 2, h - top + 1, Raised);
        for (i, row) in rows.iter().take((h - top - 2) as usize).enumerate() {
            c.text(2, top + i as u16, w - 4, row, Text);
        }
        c.bold(
            2,
            h - 2,
            w - 4,
            "[y/N]  y confirm · Enter, n or Esc cancel",
            Amber,
        );
        top - 1
    } else {
        c.prompt(app)
    };
    c.sheet(app, y, end);
}
