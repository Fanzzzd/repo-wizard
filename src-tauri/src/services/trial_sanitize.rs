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

// Build a fresh snapshot per stream. A secret name takes precedence over a
// tooling prefix (for example, CARGO_REGISTRY_TOKEN).
fn sensitive(name: &str, value: &[u8]) -> bool {
    if value.is_empty() || name == "SSH_AUTH_SOCK" {
        return false;
    }
    if [
        "TOKEN",
        "KEY",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "NONCE",
        "CANARY",
        "CREDENTIAL",
        "AUTH",
    ]
    .iter()
    .any(|part| name.contains(part))
    {
        return true;
    }
    value.len() >= 8
        && !matches!(
            name,
            "PATH"
                | "HOME"
                | "USER"
                | "LOGNAME"
                | "SHELL"
                | "TERM"
                | "COLORTERM"
                | "TERM_PROGRAM"
                | "LANG"
                | "PWD"
                | "OLDPWD"
                | "TMPDIR"
                | "SHLVL"
                | "_"
                | "RW_STATE_DIR"
                | "DISPLAY"
        )
        && ![
            "LC_",
            "CARGO_",
            "RUSTUP_",
            "UV_",
            "GIT_",
            "NODE_",
            "PNPM_",
            "HOMEBREW_",
            "DYLD_",
            "LD_",
            "XDG_",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

pub struct Redactor {
    values: Vec<Vec<Vec<u8>>>,
    pending: Vec<u8>,
}
impl Redactor {
    pub fn inherited() -> Self {
        Self::new(std::env::vars_os())
    }
    fn new(vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>) -> Self {
        let mut values = vec![Vec::new(); 256];
        for (name, value) in vars {
            let bytes = value.as_encoded_bytes();
            if sensitive(&name.to_string_lossy().to_ascii_uppercase(), bytes) {
                values[bytes[0] as usize].push(bytes.to_vec());
            }
        }
        for group in &mut values {
            group.sort_unstable_by_key(|v| std::cmp::Reverse(v.len()));
        }
        Self {
            values,
            pending: Vec::new(),
        }
    }

    pub fn push(&mut self, data: &[u8]) -> Vec<u8> {
        self.pending.extend_from_slice(data);
        self.drain(false)
    }

    pub fn finish(&mut self) -> Vec<u8> {
        self.drain(true)
    }

    // Hold only a suffix that could still complete a value. Match bytes
    // before UTF-8 conversion, including a read split inside a code point.
    fn drain(&mut self, eof: bool) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.pending.len());
        let mut rest = self.pending.as_slice();
        'scan: while let Some(&first) = rest.first() {
            for value in &self.values[first as usize] {
                if let Some(next) = rest.strip_prefix(value.as_slice()) {
                    out.extend_from_slice(b"[redacted]");
                    rest = next;
                    continue 'scan;
                }
                if !eof && value.starts_with(rest) {
                    break 'scan;
                }
            }
            out.push(first);
            rest = &rest[1..];
        }
        self.pending.drain(..self.pending.len() - rest.len());
        out
    }
}

pub fn redact(text: &str) -> String {
    let mut stream = Redactor::inherited();
    stream.pending.extend_from_slice(text.as_bytes());
    String::from_utf8_lossy(&stream.finish()).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn neutral_environment_values_and_short_secrets_are_private() {
        let mut stream = Redactor::new([
            ("DEMO_VALUE".into(), "FixtureNonceZ91Q243".into()),
            ("CARGO_REGISTRY_TOKEN".into(), "abc".into()),
            ("PATH".into(), "/bin:/usr/bin".into()),
        ]);
        assert_eq!(
            stream.push(b"FixtureNonceZ91Q243 abc /bin:/usr/bin"),
            b"[redacted] [redacted] /bin:/usr/bin"
        );
    }

    #[test]
    fn split_nonce_never_reaches_either_chunk() {
        let value = "nonce-123456";
        for split in 1..value.len() {
            let mut stream = Redactor::new([("CUSTOM_VAR".into(), value.into())]);
            assert_eq!(
                stream.push(format!("ok {}", &value[..split]).as_bytes()),
                b"ok "
            );
            assert_eq!(stream.push(&value.as_bytes()[split..]), b"[redacted]");
            assert_eq!(stream.push(b"non"), b"");
            assert_eq!(stream.finish(), b"non");
        }
    }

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
