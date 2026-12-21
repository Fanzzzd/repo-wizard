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
use repo_wizard::services::{
    trial_check::VerdictId, trial_engine::TrialReceipt, trial_sanitize::sanitize_filename,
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
                let files = &app.turn.files;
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
        let w = self.w - 2;
        let y = self.h - 1;
        if let Some((effect, question)) = &app.confirm {
            let lines = wrap_words(&self.theme.glyphs(question), w - 4);
            let count = lines.len().min(usize::from(self.h - 5)) as u16;
            self.background(0, y - count - 2, self.w, count + 3, Raised);
            for (i, line) in lines.iter().take(count.into()).enumerate() {
                self.bold(3, y - count - 1 + i as u16, w - 4, line, Text);
            }
            self.bold(
                3,
                y - 1,
                w - 4,
                if *effect == Effect::Allow {
                    "[y] Allow once   [n/Enter] Deny"
                } else {
                    "[y/n]   Enter confirms   Esc cancels"
                },
                Violet,
            );
            return;
        }
        let hints = hints(app);
        let right = self.w - 1 - hints.len() as u16;
        self.text(right, y, hints.len() as u16, hints, Label);
        let t = &app.turn;
        if !t.notice.is_empty() {
            self.text(
                1,
                y - 1,
                w,
                &clip(&self.theme.glyphs(&t.notice), w.into()),
                Amber,
            );
        } else if app.demo && right > 36 {
            self.text(1, y, right - 2, "Scripted agent. Real check.", Muted);
        }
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

    fn prompt(&mut self, goal: &Goal, refine: bool) -> u16 {
        let mut text = goal.text.clone();
        text.insert(goal.cursor, '█');
        let lines = wrap(&text, self.w - 6);
        let cursor = lines.iter().position(|s| s.contains('█')).unwrap_or(0);
        let offset = cursor.saturating_sub(3);
        let visible = &lines[offset..lines.len().min(offset + 4)];
        let top = self.h - 3 - visible.len() as u16;
        self.band(top, visible, 1);
        if goal.text.is_empty() {
            self.text(
                6,
                top + 1,
                self.w - 8,
                if refine {
                    "Describe the follow-up..."
                } else {
                    "Describe the change..."
                },
                Muted,
            );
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

    fn draft(&mut self, app: &App, top: u16, end: u16) {
        let mut info = vec![if app.agent.is_empty() {
            "No agent found. Run `rw doctor`.".into()
        } else {
            format!(
                "{} edits a private copy. Accept writes the change.",
                app.agent
            )
        }];
        if let Some(setup) = &app.folder.setup {
            info.push(format!("Setup   {setup}"))
        }
        info.push(format!(
            "Check   {}",
            app.folder.command.as_deref().unwrap_or("off")
        ));
        let mut y = top;
        for line in info {
            for part in wrap_words(&self.theme.glyphs(&line), self.w - 4) {
                if y >= end {
                    return;
                }
                self.text(2, y, self.w - 4, &part, Label);
                y += 1;
            }
        }
    }
    fn running(&mut self, app: &App, top: u16) {
        let turn = &app.turn;
        let w = self.w - 4;
        self.panel(2, top, w, 7, "Working");
        let step = if turn.cancelling {
            "Stopping and removing copies."
        } else {
            &turn.step
        };
        self.bold(5, top + 1, w - 14, step, Violet);
        self.text(
            self.w - 11,
            top + 1,
            8,
            &format!("{}:{:02}", turn.elapsed / 60, turn.elapsed % 60),
            Label,
        );
        self.text(
            5,
            top + 3,
            w - 6,
            &format!("Check   {}", app.folder.command.as_deref().unwrap_or("off")),
            Label,
        );
        for (i, line) in wrap_words(&self.theme.glyphs(&turn.activity), w - 6)
            .iter()
            .take(2)
            .enumerate()
        {
            self.text(5, top + 4 + i as u16, w - 6, line, Muted);
        }
    }
    fn outcome(&mut self, app: &App, r: &TrialReceipt, top: u16) {
        let t = &app.turn;
        let id = r.verdict_id;
        let passed = green(r);
        let role = if passed {
            Emerald
        } else if matches!(
            r.check_verdict(),
            VerdictId::CheckFailed | VerdictId::RunStopped | VerdictId::Refused
        ) {
            Rose
        } else {
            Amber
        };
        let mark = if passed { "✓" } else { "○" };
        let mut title = if id == VerdictId::Applied {
            "Applied"
        } else {
            "Review"
        };
        if passed && !t.applied() {
            title = "Ready"
        }
        let w = self.w - 4;
        let width = w - 8;
        let compact = self.h < 21;
        let max = self.h - top - 2;
        let mut rows = Vec::new();
        let mut add = |text: &str, color: Role| {
            rows.extend(
                wrap_words(&self.theme.glyphs(text), width)
                    .into_iter()
                    .map(|line| (line, color)),
            );
        };
        add(&r.verdict_sentence, Text);
        if let Some(setup) = r
            .setup_command
            .as_ref()
            .filter(|_| t.pending() || t.applied())
        {
            add(&format!("After Accept run {setup}"), Amber);
        }
        if t.applied() && !passed {
            add(&r.check_sentence(), Label);
        }
        if !compact {
            add("", Label);
        }
        let (added, removed) = t.totals();
        let count = r.operations.len();
        let stats = format!(
            "{count} {}  +{added} -{removed}",
            if count == 1 { "file" } else { "files" }
        );
        let evidence = if let Some(n) = r.tests_run {
            format!("{n} {}", if n == 1 { "test" } else { "tests" })
        } else {
            r.evidence_class.label().into()
        };
        let exit = r
            .exit_code
            .map_or(String::new(), |n| format!(" · exit {n}"));
        if !r.check_output.is_empty()
            && matches!(
                r.check_verdict(),
                VerdictId::CheckFailed | VerdictId::CheckNotRun
            )
        {
            for line in r
                .check_output
                .lines()
                .filter(|l| !l.trim().is_empty())
                .take(2)
            {
                add(&clip(&self.theme.glyphs(line), width.into()), Rose);
            }
        }
        if compact {
            add(&format!("{stats}  ·  {evidence}{exit}"), Label);
        } else {
            add(&format!("Changed   {stats}"), Label);
            add(
                &format!(
                    "Check     {}  ·  {evidence}{exit}",
                    r.check_command.as_deref().unwrap_or("off")
                ),
                Label,
            );
            if r.tries > 0 {
                add(&format!("Tries     {} of {}", r.tries, r.max_tries), Label);
            }
        }
        if r.ignored_omitted > 0 {
            add(
                &format!("Ignored entries omitted: {}", r.ignored_omitted),
                Amber,
            );
        }
        if t.pending() {
            add("Accept writes the change to your folder.", Muted);
        }
        let keys = if t.applied() {
            "[u] Undo    [Enter] Done"
        } else if passed && t.pending() {
            "[Enter] Accept   [e] Refine   [u] Discard"
        } else if t.pending() {
            "[a] Accept anyway   [e] Refine   [u] Discard"
        } else {
            "[Enter] New goal"
        };
        let h = max.min((rows.len().min(100) as u16 + if compact { 3 } else { 6 }).max(6));
        self.panel(2, top, w, h, title);
        let pad = u16::from(!compact && h > 8);
        let available = (h - 3 - 2 * pad) as usize;
        let scroll = app.scroll.min(rows.len().saturating_sub(available));
        let y = top + 1 + pad;
        self.bold(4, y, 1, mark, role);
        for (i, (line, color)) in rows.iter().skip(scroll).take(available).enumerate() {
            if matches!(color, Text) {
                self.bold(6, y + i as u16, width, line, *color);
            } else {
                self.text(6, y + i as u16, width, line, *color);
            }
        }
        if rows.len() > available {
            self.text(self.w - 21, top, 17, " Up/Down scroll ", Muted);
        }
        self.bold(4, top + h - 2 - pad, w - 4, keys, Text);
        if t.applied() {
            for (i, file) in t
                .files
                .iter()
                .take(self.h.saturating_sub(top + h + 3).into())
                .enumerate()
            {
                self.text(
                    3,
                    top + h + 1 + i as u16,
                    w - 2,
                    &format!("{}   {}", file.path, file.stats()),
                    Label,
                );
            }
        }
    }
    fn overlay(&mut self, app: &App, view: Overlay) {
        let files = &app.turn.files;
        let height = usize::from(self.h - 3);
        if view == Overlay::Diff {
            for (i, (sign, line)) in files[app.file]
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
                        Text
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
        let lines: Vec<String> = if view == Overlay::Help {
            COMMANDS
                .iter()
                .map(|(name, desc)| format!("{name:<9}{desc}"))
                .chain(HELP.iter().map(|s| s.to_string()))
                .collect()
        } else {
            files
                .iter()
                .map(|f| format!("{:<8} {}   {}", f.kind, f.path, f.stats()))
                .collect()
        };
        let start = app.scroll.min(lines.len().saturating_sub(height));
        for (i, line) in lines.iter().skip(start).take(height).enumerate() {
            self.text(2, 2 + i as u16, self.w - 4, line, Text);
        }
    }
}

fn green(r: &TrialReceipt) -> bool {
    r.green && !r.partial && r.check_verdict() == VerdictId::Passed && r.exit_code == Some(0)
}
fn label(id: VerdictId) -> &'static str {
    use VerdictId::*;
    match id {
        Passed => "Check passed",
        PassedProtected => "Protected edits",
        NoTestsRan => "No tests ran",
        NonTestCheck => "Non-test check",
        NotChecked => "Not checked",
        CheckFailed => "Check failed",
        CheckNotRun => "Check not run",
        Stale => "Stale",
        NoChange => "No change",
        RunStopped => "Run stopped",
        Refused => "Refused",
        Applied => "Applied",
    }
}
pub(super) fn hints(app: &App) -> &'static str {
    let t = &app.turn;
    match app.overlay {
        Some(Overlay::Diff) => "[Tab] File  [j/k] Scroll  [f] Files  [Esc] Back",
        Some(Overlay::Files) => "[j/k] Scroll  [d] Diff  [Esc] Back",
        Some(Overlay::Help) => "[j/k] Scroll  [Esc] Back",
        None if app.busy() => "[Esc] Cancel   [q] Quit",
        None if !t.editing() && (t.pending() || t.applied()) => {
            "[d] Diff [f] Files [c] Check [t] Shell [?] Help [q] Quit"
        }
        None if !t.editing() && !t.files.is_empty() => {
            "[d] Diff  [f] Files  [t] Shell  [?] Help  [q] Quit"
        }
        None if !t.editing() => "[t] Shell  [?] Help  [q] Quit",
        None if t.goal.text.starts_with('/') => "[Enter] Run  [Tab] Complete  [Esc] Close",
        None if t.pending() => "[Enter] Refine  [Ctrl+J] New line  [Esc] Back",
        None if t.goal.text.is_empty() => "[/] Commands   /help   [Ctrl+D] Quit",
        None => "[Enter] Run  [Ctrl+J] New line  [Ctrl+C] Clear",
    }
}

pub fn receipt_parts(item: &Receipt, wide: bool) -> (&'static str, String) {
    let (mark, word) = if item.undone {
        ("○", "undone".into())
    } else if item.verdict == VerdictId::Passed {
        ("✓", "passed".into())
    } else {
        ("○", label(item.verdict).to_lowercase())
    };
    let prefix = match &item.command {
        Some(cmd) if wide && !item.undone => format!("{} ", clip(&sanitize_filename(cmd), 18)),
        _ => String::new(),
    };
    let plural = if item.files == 1 { "" } else { "s" };
    (
        mark,
        format!(
            " · {} file{plural} +{} -{} · {prefix}{word}",
            item.files, item.added, item.removed
        ),
    )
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
    c.top(app);
    let t = &app.turn;
    if let Some(view) = app.overlay {
        c.overlay(app, view);
    } else if !app.busy() && t.editing() {
        let end = c.prompt(&t.goal, t.pending());
        let y = c.receipts(&app.receipts, end, 4);
        if t.pending() {
            c.bold(2, y, w - 4, "Refine the staged change", Violet);
        }
        c.draft(app, y + u16::from(t.pending()), end);
        c.slash(&t.goal.text, end);
    } else {
        let mut lines = wrap(&t.prompt, w - 6);
        lines.truncate(if h < 21 { 1 } else { 2 });
        let y = c.receipts(
            &app.receipts,
            h - 2,
            if app.busy() || h < 21 { 10 } else { 14 },
        );
        c.band(y, &lines, 0);
        let top = y + lines.len() as u16 + 1;
        if app.busy() {
            c.running(app, top);
        } else if let Some(r) = &t.result {
            let role = if green(r) { Emerald } else { Amber };
            let text = if t.applied() {
                format!("Applied   ·   {}", label(r.check_verdict()))
            } else {
                label(r.verdict_id).into()
            };
            let end = c.bold(2, top, w - 4, &text, role);
            if !r.operations.is_empty() {
                c.text(
                    end,
                    top,
                    w.saturating_sub(end + 2),
                    &format!("   ·   diff {:.12}", r.diff_sha256),
                    Muted,
                );
            }
            c.outcome(app, r, top + if h < 21 { 1 } else { 2 });
        }
    }
    c.footer(app);
}
