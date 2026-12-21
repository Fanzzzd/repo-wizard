//! Only numeric SGR sequences may reach the check terminal. Plain output is
//! suitable for text nodes, never for interpolation into HTML or Markdown.
pub fn sanitize_plain(text: &str) -> String {
    clean(text, false)
}
pub fn sanitize_check_sgr(text: &str) -> String {
    clean(text, true)
}
pub fn sanitize_filename(text: &str) -> String {
    sanitize_plain(text).replace(['\n', '\t'], " ")
}

fn clean(text: &str, color: bool) -> String {
    let mut chars = text.chars().peekable();
    let mut out = String::with_capacity(text.len());
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.next() {
                Some('[') => {
                    let mut params = String::new();
                    for p in chars.by_ref() {
                        if ('@'..='~').contains(&p) {
                            if color
                                && p == 'm'
                                && params
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || matches!(b, b';' | b':'))
                            {
                                out.push_str("\x1b[");
                                out.push_str(&params);
                                out.push('m');
                            }
                            break;
                        }
                        params.push(p);
                    }
                }
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    while let Some(p) = chars.next() {
                        if matches!(p, '\x07' | '\u{9c}')
                            || (p == '\x1b' && chars.next_if_eq(&'\\').is_some())
                        {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if matches!(c, '\n' | '\t')
            || !(c.is_control()
                || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}' | '\u{061c}'))
        {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn terminal_control_strings_and_bidi_are_inert() {
        for seq in [
            "[2J",
            "[3;4H",
            "[?1049h",
            "[?1049l",
            "]0;X\x07",
            "]2;X\x1b\\",
            "]8;;url\x07",
            "]52;c;X\x07",
            "PX\x1b\\",
            "_X\x1b\\",
            "^X\x1b\\",
            "XX\x1b\\",
        ] {
            let text = format!("a\x1b{seq}b");
            for f in [sanitize_plain, sanitize_filename, sanitize_check_sgr] {
                assert_eq!(f(&text), "ab");
            }
        }
        let controls: String = ('\u{80}'..='\u{9f}').collect();
        assert_eq!(
            sanitize_filename(&(controls + "\x07\x08\r\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}")),
            ""
        );
        let text = "<script><img onerror>![label](link)";
        assert_eq!(sanitize_plain(text), text);
        assert_eq!(sanitize_plain("\x1b[31mred\x1b[0m"), "red");
        assert_eq!(
            sanitize_check_sgr("\x1b[31mred\x1b[0m"),
            "\x1b[31mred\x1b[0m"
        );
    }
}
