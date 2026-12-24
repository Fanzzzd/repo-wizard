use ratatui::style::{Color, Modifier, Style};

#[derive(Clone, Copy, PartialEq)]
pub enum Depth {
    Rgb,
    Indexed,
    Ansi,
    Mono,
}

#[derive(Clone, Copy)]
pub enum Role {
    Base,
    Raised,
    #[allow(dead_code)] // Preserve the palette order.
    Inset,
    Text,
    Label,
    Muted,
    Faint,
    #[allow(dead_code)]
    Line,
    Violet,
    Focus,
    Emerald,
    Amber,
    Rose,
    Add,
    Remove,
}
use Role::*;

const PALETTE: [(u32, u8, Color); 15] = [
    (0x111018, 233, Color::Reset),
    (0x1b1926, 234, Color::Reset),
    (0x0b0a11, 232, Color::Reset),
    (0xecebf5, 255, Color::White),
    (0xb7b4cc, 146, Color::Gray),
    (0x8f8ca8, 103, Color::Gray),
    (0x66637f, 60, Color::DarkGray),
    (0x34314a, 237, Color::DarkGray),
    (0xb9a7ff, 147, Color::LightMagenta),
    (0x7c6cf0, 99, Color::Magenta),
    (0x6fdca6, 79, Color::LightGreen),
    (0xf2c46d, 221, Color::Yellow),
    (0xff9a98, 210, Color::LightRed),
    (0x132a20, 234, Color::Reset),
    (0x2e171c, 234, Color::Reset),
];

pub struct Theme {
    pub depth: Depth,
    pub ascii: bool,
}
impl Theme {
    pub fn color(&self, role: Role) -> Color {
        let (rgb, index, ansi) = PALETTE[role as usize];
        match self.depth {
            Depth::Rgb => Color::Rgb((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8),
            Depth::Indexed => Color::Indexed(index),
            Depth::Ansi => ansi,
            Depth::Mono => Color::Reset,
        }
    }
    pub fn style(&self, role: Role) -> Style {
        let style = Style::new().fg(self.color(role));
        if self.depth == Depth::Mono {
            match role {
                Muted | Faint | Line => style.add_modifier(Modifier::DIM),
                Emerald | Amber | Rose | Violet | Focus => style.add_modifier(Modifier::BOLD),
                _ => style,
            }
        } else {
            style
        }
    }
    pub fn glyphs(&self, s: &str) -> String {
        let mut clean = repo_wizard::services::trial_sanitize::sanitize_filename(s);
        if self.ascii {
            for (from, to) in [
                ('✓', "v"),
                ('●', "*"),
                ('○', "o"),
                ('✗', "x"),
                ('›', ">"),
                ('▸', ">"),
                ('·', "."),
                ('…', "..."),
                ('█', "_"),
                ('─', "-"),
                ('═', "="),
                ('│', "|"),
                ('╭', "+"),
                ('╮', "+"),
                ('╰', "+"),
                ('╯', "+"),
            ] {
                clean = clean.replace(from, to);
            }
        }
        clean
    }
}
