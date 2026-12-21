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
        let mut clean = sanitize(s);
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

// Strip CSI, OSC, DCS and other control strings (including their 8-bit forms).
pub fn sanitize(s: &str) -> String {
    let mut chars = s.chars().peekable();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        let code = match c {
            '\x1b' => chars.next(),
            '\u{9b}' => Some('['),
            '\u{9d}' => Some(']'),
            '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => Some('P'),
            _ => {
                if !c.is_control() {
                    out.push(c);
                }
                continue;
            }
        };
        match code {
            Some('[') => {
                chars.by_ref().find(|c| ('@'..='~').contains(c));
            }
            Some(']' | 'P' | '^' | '_' | 'X') => {
                while let Some(ch) = chars.next() {
                    if matches!(ch, '\x07' | '\u{9c}')
                        || (ch == '\x1b' && chars.next_if_eq(&'\\').is_some())
                    {
                        break;
                    }
                }
            }
            Some(' '..='/') => {
                chars.by_ref().find(|c| ('0'..='~').contains(c));
            }
            _ => (),
        }
    }
    out
}

#[test]
fn sanitize_external_strings() {
    assert_eq!(
        sanitize("a\x1b[31mb\x1b[0m\x1b]52;c;bad\x07c\u{9b}1m\u{9d}bad\x1b\\\n\r\t\x00\x7f\u{84}"),
        "abc"
    );
}
