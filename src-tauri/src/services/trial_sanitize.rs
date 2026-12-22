//! Every untrusted byte that reaches a screen, a receipt, a log or persisted
//! state crosses this module. It does two independent jobs.
//!
//! Cleaning removes terminal control strings. Only numeric SGR sequences may
//! reach the check terminal. Plain output is suitable for text nodes, never
//! for interpolation into HTML or Markdown.
//!
//! Redaction removes inherited environment values and URL credentials:
//! 1. A variable whose name has a secret segment is private at any useful
//!    length.
//! 2. Every other variable of 8 bytes or more is private unless its exact
//!    name is on the structural list below. A listed name loses the exemption
//!    when its value carries URL credentials.
//! 3. `scheme://user:pass@host` is masked wherever it appears, whether or not
//!    it came from the environment.
//!
//! Streams are matched as bytes, so a value split across reads, or inside a
//! UTF-8 code point, never reaches either side of the split.
//!
//! The refusal for a path that holds a private value is written here. It
//! names the variable, never the value, and a one-shot pass leaves its fixed
//! words alone.
use std::{collections::VecDeque, ffi::OsString, ops::Range, sync::Arc};

pub fn sanitize_plain(text: &str) -> String {
    clean(text, false)
}
pub fn sanitize_check_sgr(text: &str) -> String {
    clean(text, true)
}
pub fn sanitize_filename(text: &str) -> String {
    sanitize_plain(text).replace(['\n', '\t'], " ")
}
/// Multi-line text from a process or an error: private values out, then inert.
pub fn sanitize_redacted_plain(text: &str) -> String {
    Secrets::inherited().inert(text, sanitize_plain)
}
/// One line for a notice, a reason or stderr: private values out, then inert,
/// with no line breaks or tabs.
pub fn sanitize_error(text: &str) -> String {
    Secrets::inherited().inert(text, sanitize_filename)
}

fn clean(text: &str, color: bool) -> String {
    let mut out = String::with_capacity(text.len());
    Cleaner::default().feed(text, color, &mut out);
    out
}

#[derive(Default)]
enum Cleaner {
    #[default]
    Text,
    Escape,
    Csi(Option<String>),
    ControlString {
        escape: bool,
    },
}

impl Cleaner {
    fn feed(&mut self, text: &str, color: bool, out: &mut String) {
        for c in text.chars() {
            match self {
                Self::Text => {
                    if c == '\x1b' {
                        *self = Self::Escape;
                    } else if matches!(c, '\n' | '\t')
                        || !(c.is_control()
                            || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}' | '\u{061c}'))
                    {
                        out.push(c);
                    }
                }
                Self::Escape => {
                    *self = match c {
                        '[' => Self::Csi(color.then(String::new)),
                        ']' | 'P' | '_' | '^' | 'X' => Self::ControlString { escape: false },
                        _ => Self::Text,
                    }
                }
                Self::Csi(params) => {
                    if ('@'..='~').contains(&c) {
                        if let ('m', Some(p)) = (c, params) {
                            out.push_str("\x1b[");
                            out.push_str(p);
                            out.push('m');
                        }
                        *self = Self::Text;
                    } else if let Some(p) = params {
                        if p.len() < 128 && matches!(c, '0'..='9' | ';' | ':') {
                            p.push(c);
                        } else {
                            *params = None;
                        }
                    }
                }
                Self::ControlString { escape } => {
                    if matches!(c, '\x07' | '\u{9c}') || (*escape && c == '\\') {
                        *self = Self::Text;
                    } else {
                        *escape = c == '\x1b';
                    }
                }
            }
        }
    }
}

const MARK: &[u8] = b"[redacted]";

/// Refusals for a path that holds a private value. The harness writes these
/// words, so they disclose nothing: a short value such as `on` must not
/// rewrite them. The variable name that follows the first one is filtered
/// like any other text.
const VALUE_IN_PATH: &str =
    "Cannot import a path that contains the value of the environment variable ";
const CREDENTIALS_IN_PATH: &str = "Cannot import a path that contains URL credentials.";
const HARNESS_PROSE: [&str; 2] = [VALUE_IN_PATH, CREDENTIALS_IN_PATH];

/// Where the harness's own sentences sit in `input`.
fn harness_prose(input: &[u8]) -> Vec<Range<usize>> {
    let mut spans = Vec::new();
    for (at, _) in input.iter().enumerate().filter(|(_, b)| **b == b'C') {
        if let Some(prose) = HARNESS_PROSE
            .iter()
            .find(|p| input[at..].starts_with(p.as_bytes()))
        {
            spans.push(at..at + prose.len());
        }
    }
    spans
}

/// Whole `_` or `-` delimited name segments that mark a credential.
const SECRET_SEGMENTS: [&str; 16] = [
    "TOKEN",
    "KEY",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "NONCE",
    "CANARY",
    "CREDENTIAL",
    "CREDENTIALS",
    "AUTH",
    "AUTHORIZATION",
    "APIKEY",
    "PRIVATE",
    "COOKIE",
    "SESSION",
    "BEARER",
];
/// Compound segments such as PGPASSWORD or AUTHTOKEN. None of these endings
/// occurs in an ordinary word, unlike KEY or AUTH.
const SECRET_ENDINGS: [&str; 5] = ["PASSWORD", "PASSWD", "TOKEN", "SECRET", "APIKEY"];
/// These exact names describe settings or sessions. Long values still
/// follow the default rule, even for flags and Git identity variables.
const NOT_SECRET: [&str; 7] = [
    "SSH_AUTH_SOCK",
    "DESKTOP_SESSION",
    "ZELLIJ_SESSION_NAME",
    "XDG_SESSION_ID",
    "XDG_SESSION_TYPE",
    "XDG_SESSION_CLASS",
    "NPM_CONFIG_ALWAYS_AUTH",
];
/// Shell, locale and directory or path-list names. Their values appear in
/// ordinary output and name no credential. Exact names only, never a prefix.
const STRUCTURAL: [&str; 52] = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TERM",
    "COLORTERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_COLLATE",
    "LC_MESSAGES",
    "LC_MONETARY",
    "LC_NUMERIC",
    "LC_TIME",
    "PWD",
    "OLDPWD",
    "TMPDIR",
    "SHLVL",
    "_",
    "DISPLAY",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "TZ",
    "RW_STATE_DIR",
    "CARGO_HOME",
    "CARGO_TARGET_DIR",
    "RUSTUP_HOME",
    "UV_CACHE_DIR",
    "UV_PYTHON_INSTALL_DIR",
    "HOMEBREW_PREFIX",
    "HOMEBREW_CELLAR",
    "HOMEBREW_REPOSITORY",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "DYLD_LIBRARY_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "LD_LIBRARY_PATH",
    "NODE_PATH",
    "MANPATH",
    "INFOPATH",
    "GOPATH",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "NVM_DIR",
    "PNPM_HOME",
];

fn secret_name(name: &str) -> bool {
    if NOT_SECRET.contains(&name) {
        return false;
    }
    name.split(['_', '-']).any(|segment| {
        SECRET_SEGMENTS.contains(&segment) || SECRET_ENDINGS.iter().any(|e| segment.ends_with(e))
    })
}

/// One-byte values would rewrite unrelated text throughout the UI.
fn sensitive(name: &str, value: &[u8]) -> bool {
    if value.is_empty() {
        return false;
    }
    if has_userinfo(value) {
        return true;
    }
    if secret_name(name) {
        return value.len() > 1;
    }
    value.len() >= 8 && !STRUCTURAL.contains(&name)
}

/// The longest authority held back while a stream waits for its end.
const AUTHORITY_LIMIT: usize = 4096;
const SCHEME_END: &[u8] = b"://";
const RELATIVE_AUTHORITY: &[u8] = b"//";

// RFC 3986: an authority ends at `/`, `?` or `#`. The other bytes here are
// never valid inside one, so text after a bare URL is not mistaken for it.
fn ends_authority(b: u8) -> bool {
    b <= b' '
        || b == 0x7f
        || matches!(
            b,
            b'/' | b'?' | b'#' | b'"' | b'<' | b'>' | b'\\' | b'^' | b'`' | b'{' | b'|' | b'}'
        )
}

enum Userinfo {
    /// Not a URL with credentials.
    Absent,
    /// The stream may still complete `://` or the authority.
    Pending,
    /// Keep the delimiter, then mask up to the last '@' in the authority.
    Through { delimiter: usize, end: usize },
}

// A password may hold an unencoded `@`, so the userinfo runs to the last one.
fn userinfo(rest: &[u8], eof: bool) -> Userinfo {
    let delimiter = if rest.first() == Some(&b'/') {
        RELATIVE_AUTHORITY
    } else {
        SCHEME_END
    };
    if rest.len() < delimiter.len() {
        return if !eof && delimiter.starts_with(rest) {
            Userinfo::Pending
        } else {
            Userinfo::Absent
        };
    }
    let Some(after) = rest.strip_prefix(delimiter) else {
        return Userinfo::Absent;
    };
    let window = &after[..after.len().min(AUTHORITY_LIMIT)];
    let end = window.iter().position(|b| ends_authority(*b));
    if end.is_none() && !eof && after.len() < AUTHORITY_LIMIT {
        return Userinfo::Pending;
    }
    match window[..end.unwrap_or(window.len())]
        .iter()
        .rposition(|b| *b == b'@')
    {
        // For // without a scheme, require a password separator so that
        // paths such as //team@host/share stay readable.
        Some(at) if at > 0 && (delimiter == SCHEME_END || window[..at].contains(&b':')) => {
            Userinfo::Through {
                delimiter: delimiter.len(),
                end: delimiter.len() + at,
            }
        }
        _ => Userinfo::Absent,
    }
}

fn has_userinfo(value: &[u8]) -> bool {
    (0..value.len()).any(|i| matches!(userinfo(&value[i..], true), Userinfo::Through { .. }))
}

/// Private values grouped by first byte, longest first. Each keeps the name
/// of one variable that holds it, so a refusal can say which one matched.
struct Secrets(Vec<Vec<(Vec<u8>, String)>>);
impl Secrets {
    fn inherited() -> Self {
        Self::new(std::env::vars_os())
    }
    fn new(vars: impl IntoIterator<Item = (OsString, OsString)>) -> Self {
        let mut values = vec![Vec::new(); 256];
        for (name, value) in vars {
            let bytes = value.as_encoded_bytes();
            let name = name.to_string_lossy();
            if sensitive(&name.to_ascii_uppercase(), bytes) {
                values[bytes[0] as usize].push((bytes.to_vec(), name.into_owned()));
            }
        }
        for group in &mut values {
            // Two variables with one value report the same name on every run.
            group.sort_unstable_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.cmp(b)));
            group.dedup_by(|later, kept| later.0 == kept.0);
        }
        Self(values)
    }

    /// The variable whose value starts `rest`, longest value first.
    fn holder(&self, rest: &[u8]) -> Option<&str> {
        self.0[*rest.first()? as usize]
            .iter()
            .find(|(value, _)| rest.starts_with(value))
            .map(|(_, name)| name.as_str())
    }

    // Returns the safe output and how much input it consumed. Unless `eof`,
    // a suffix that could still complete a value or a URL authority stays.
    // A value that lies wholly inside a `public` span is left as written.
    fn scan(
        &self,
        input: &[u8],
        eof: bool,
        colors: &mut VecDeque<(usize, String)>,
        public: &[Range<usize>],
    ) -> (Vec<u8>, usize) {
        let mut out = Vec::with_capacity(input.len());
        let mut at = 0;
        'scan: loop {
            // Keep colors at their original visible offset. A color inside
            // a masked value moves past the replacement as a unit.
            while colors.front().is_some_and(|(offset, _)| *offset <= at) {
                out.extend_from_slice(colors.pop_front().unwrap().1.as_bytes());
            }
            let Some(&first) = input.get(at) else { break };
            let rest = &input[at..];
            for (value, _) in &self.0[first as usize] {
                if rest.starts_with(value) {
                    let end = at + value.len();
                    if public.iter().any(|p| p.start <= at && end <= p.end) {
                        continue;
                    }
                    out.extend_from_slice(MARK);
                    at += value.len();
                    continue 'scan;
                }
                if !eof && value.starts_with(rest) {
                    break 'scan;
                }
            }
            if matches!(first, b':' | b'/') {
                match userinfo(rest, eof) {
                    Userinfo::Pending => break 'scan,
                    Userinfo::Through { delimiter, end } => {
                        out.extend_from_slice(&rest[..delimiter]);
                        out.extend_from_slice(MARK);
                        at += end;
                        continue 'scan;
                    }
                    Userinfo::Absent => (),
                }
            }
            out.push(first);
            at += 1;
        }
        for (offset, _) in colors {
            *offset -= at;
        }
        (out, at)
    }

    fn pass(&self, text: &str, public: &[Range<usize>]) -> String {
        let bytes = text.as_bytes();
        String::from_utf8_lossy(&self.scan(bytes, true, &mut VecDeque::new(), public).0)
            .into_owned()
    }

    /// A whole message, which may quote a refusal the harness wrote.
    fn message(&self, text: &str) -> String {
        self.pass(text, &harness_prose(text.as_bytes()))
    }

    // A control string can sit inside a value and hide it from the first
    // pass. Removing it must not put the value back together.
    fn inert(&self, text: &str, clean: fn(&str) -> String) -> String {
        self.message(&clean(&self.message(text)))
    }
}

/// Redacts a byte stream read in arbitrary chunks. Build one per stream.
pub struct Redactor {
    secrets: Arc<Secrets>,
    pending: Vec<u8>,
    colors: VecDeque<(usize, String)>,
}
impl Redactor {
    pub fn inherited() -> Self {
        Self::new(std::env::vars_os())
    }
    pub fn new(vars: impl IntoIterator<Item = (OsString, OsString)>) -> Self {
        Self {
            secrets: Arc::new(Secrets::new(vars)),
            pending: Vec::new(),
            colors: VecDeque::new(),
        }
    }

    pub fn contains_sensitive(&self, bytes: &[u8]) -> bool {
        has_userinfo(bytes) || self.holder(bytes).is_some()
    }

    /// The first variable whose value occurs in `bytes`.
    fn holder(&self, bytes: &[u8]) -> Option<&str> {
        (0..bytes.len()).find_map(|at| self.secrets.holder(&bytes[at..]))
    }

    pub fn push(&mut self, data: &[u8]) -> Vec<u8> {
        self.pending.extend_from_slice(data);
        self.drain(false)
    }

    pub fn finish(&mut self) -> Vec<u8> {
        self.drain(true)
    }

    fn drain(&mut self, eof: bool) -> Vec<u8> {
        let (out, used) = self.secrets.scan(&self.pending, eof, &mut self.colors, &[]);
        self.pending.drain(..used);
        out
    }
}

pub fn contains_sensitive_value(text: &str) -> bool {
    Redactor::inherited().sensitive_name(text)
}

impl Redactor {
    pub(super) fn sensitive_name(&self, text: &str) -> bool {
        self.contains_sensitive(text.as_bytes())
            || (text.chars().any(|c| c.is_control() || !c.is_ascii())
                && self.contains_sensitive(sanitize_filename(text).as_bytes()))
    }

    /// One line for a reason: private values out, then inert.
    pub(super) fn error(&self, text: &str) -> String {
        self.secrets.inert(text, sanitize_filename)
    }

    /// Why a change may not carry this path, or `None` when it may. The
    /// sentence names the variable whose value the path holds, never the value.
    pub(super) fn import_refusal(&self, path: &str) -> Option<String> {
        if !self.sensitive_name(path) {
            return None;
        }
        let visible = sanitize_filename(path);
        let holder = [path, visible.as_str()]
            .iter()
            .find_map(|text| self.holder(text.as_bytes()));
        Some(match holder {
            Some(name) => format!("{VALUE_IN_PATH}{}.", self.error(name)),
            None => CREDENTIALS_IN_PATH.into(),
        })
    }
}

/// Match raw values before decoding, then match visible text independently.
/// Only complete numeric SGR is reinserted, after the visible matcher has
/// decided which bytes are safe to publish.
pub struct SanitizingStream {
    raw: Redactor,
    visible: Redactor,
    cleaner: Cleaner,
    utf8: Vec<u8>,
    color: bool,
}

impl SanitizingStream {
    pub fn plain() -> Self {
        Self::new(Redactor::inherited(), false)
    }

    pub fn check() -> Self {
        Self::new(Redactor::inherited(), true)
    }

    fn new(raw: Redactor, color: bool) -> Self {
        let visible = Redactor {
            secrets: raw.secrets.clone(),
            pending: Vec::new(),
            colors: VecDeque::new(),
        };
        Self {
            raw,
            visible,
            cleaner: Cleaner::default(),
            utf8: Vec::new(),
            color,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<u8> {
        let raw = self.raw.push(bytes);
        self.normalize(raw, false)
    }

    pub fn finish(&mut self) -> Vec<u8> {
        let raw = self.raw.finish();
        self.normalize(raw, true)
    }

    fn normalize(&mut self, raw: Vec<u8>, eof: bool) -> Vec<u8> {
        self.utf8.extend(raw);
        let mut clean = String::with_capacity(self.utf8.len());
        let mut used = 0;
        for chunk in self.utf8.utf8_chunks() {
            self.cleaner.feed(chunk.valid(), self.color, &mut clean);
            used += chunk.valid().len();
            if !chunk.invalid().is_empty() {
                if !eof
                    && std::str::from_utf8(&self.utf8[used..])
                        .unwrap_err()
                        .error_len()
                        .is_none()
                {
                    break;
                }
                self.cleaner.feed("\u{fffd}", self.color, &mut clean);
                used += chunk.invalid().len();
            }
        }
        self.utf8.drain(..used);
        let mut parts = clean.split('\x1b');
        self.visible
            .pending
            .extend_from_slice(parts.next().unwrap().as_bytes());
        for part in parts {
            // The cleaner emits ESC only as part of a complete SGR.
            let (params, text) = part.split_once('m').unwrap();
            if self.visible.colors.len() < 256 {
                self.visible
                    .colors
                    .push_back((self.visible.pending.len(), format!("\x1b{params}m")));
            }
            self.visible.pending.extend_from_slice(text.as_bytes());
        }
        self.visible.drain(eof)
    }
}

pub fn redact(text: &str) -> String {
    sanitize_redacted_plain(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    const INDEX: &str = "https://fixture:Pw0rdZ77Q@index.invalid/simple";

    fn vars(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs.iter().map(|(n, v)| (n.into(), v.into())).collect()
    }
    fn once(pairs: &[(&str, &str)], text: &str) -> String {
        Secrets::new(vars(pairs)).pass(text, &[])
    }
    // Every way to cut `text` into chunks of `size` bytes, plus one cut at
    // every offset, must give the one-shot result.
    fn streamed(pairs: &[(&str, &str)], text: &str) -> String {
        let whole = once(pairs, text);
        let bytes = text.as_bytes();
        let mut cuts: Vec<Vec<&[u8]>> = (1..=bytes.len().max(1))
            .map(|size| bytes.chunks(size).collect())
            .collect();
        cuts.extend((1..bytes.len()).map(|at| vec![&bytes[..at], &bytes[at..]]));
        for chunks in cuts {
            let mut stream = Redactor::new(vars(pairs));
            let mut out = Vec::new();
            for chunk in &chunks {
                out.extend(stream.push(chunk));
            }
            out.extend(stream.finish());
            assert_eq!(
                String::from_utf8_lossy(&out),
                whole,
                "chunk sizes {:?}",
                chunks.iter().map(|c| c.len()).collect::<Vec<_>>()
            );
        }
        whole
    }

    #[test]
    fn neutral_environment_values_and_short_secrets_are_private() {
        let mut stream = Redactor::new(vars(&[
            ("DEMO_VALUE", "FixtureNonceZ91Q243"),
            ("CARGO_REGISTRY_TOKEN", "abc"),
            ("PATH", "/bin:/usr/bin"),
        ]));
        assert_eq!(
            stream.push(b"FixtureNonceZ91Q243 abc /bin:/usr/bin"),
            b"[redacted] [redacted] /bin:/usr/bin"
        );
    }

    #[test]
    fn split_nonce_never_reaches_either_chunk() {
        let value = "nonce-123456";
        for split in 1..value.len() {
            let mut stream = Redactor::new(vars(&[("CUSTOM_VAR", value)]));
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
    fn tooling_prefixes_no_longer_exempt_a_value() {
        let env = [
            ("UV_INDEX_URL", INDEX),
            ("UV_EXTRA_INDEX_URL", "https://mirror.invalid/simple"),
            ("NODE_FIXTURE", "NodeNonceQ3344ZZ"),
            (
                "CARGO_REGISTRIES_PRIVATE_INDEX",
                "sparse+https://ci:CargoPw99x@crates.invalid/index/",
            ),
            ("GIT_FIXTURE_VALUE", "GitNonceQ8812ZZ"),
            ("PNPM_FIXTURE", "PnpmNonce5566"),
            ("HOMEBREW_FIXTURE", "BrewNonce7788"),
            ("RUSTUP_FIXTURE", "RustupNonce11"),
            ("XDG_FIXTURE", "XdgNonce992211"),
            ("LC_FIXTURE", "LcNonce44556677"),
            ("DYLD_FIXTURE", "DyldNonce1234"),
            ("LD_FIXTURE", "LdNonce12345678"),
        ];
        let text = env.map(|(_, v)| v).join("|");
        let out = streamed(&env, &text);
        assert_eq!(out, ["[redacted]"; 12].join("|"));
    }

    #[test]
    fn only_exact_structural_names_stay_readable() {
        let env = [
            ("PATH", "/opt/tools/bin:/usr/bin"),
            ("CARGO_HOME", "/home/dev/.cargo"),
            ("UV_CACHE_DIR", "/home/dev/.cache/uv"),
            ("NODE_PATH", "/opt/node/lib/node_modules"),
            ("LC_ALL", "en_US.UTF-8"),
            ("XDG_CONFIG_HOME", "/home/dev/.config"),
            // The same prefixes without an exact listing.
            ("CARGO_HOME_MIRROR", "/home/dev/.mirror"),
            ("LC_PRIVATE_NOTE", "x"),
        ];
        let text = "/opt/tools/bin:/usr/bin /home/dev/.cargo /home/dev/.cache/uv \
                    /opt/node/lib/node_modules en_US.UTF-8 /home/dev/.config /home/dev/.mirror x";
        assert_eq!(
            streamed(&env, text),
            "/opt/tools/bin:/usr/bin /home/dev/.cargo /home/dev/.cache/uv \
             /opt/node/lib/node_modules en_US.UTF-8 /home/dev/.config [redacted] x"
        );
        // A listed name is private once its value carries URL credentials.
        assert_eq!(
            streamed(&[("CARGO_HOME", "ftp://u:p@h/c")], "home ftp://u:p@h/c"),
            "home [redacted]"
        );
    }

    #[test]
    fn secret_names_match_whole_segments() {
        for name in [
            "API_TOKEN",
            "my-key",
            "AWS_SECRET_ACCESS_KEY",
            "DB_PASSWORD",
            "PGPASSWORD",
            "NPM_AUTHTOKEN",
            "HTTP_AUTH",
            "X_APIKEY",
            "APP_PRIVATE_PEM",
            "SITE_COOKIE",
            "AWS_SESSION_TOKEN",
            "LOGIN_SESSION",
            "BEARER",
            "TEST_NONCE",
            "DEPLOY_CANARY",
            "GCP_CREDENTIALS",
        ] {
            assert!(secret_name(&name.to_ascii_uppercase()), "{name}");
            assert_eq!(once(&[(name, "abc")], "abc"), "[redacted]", "{name}");
        }
        for name in [
            "SSH_AUTH_SOCK",
            "GIT_AUTHOR_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_NAME",
            "GIT_COMMITTER_EMAIL",
            "AUTHOR",
            "MONKEY_NAME",
            "KEYBOARD_LAYOUT",
            "XDG_SESSION_ID",
            "XDG_SESSION_TYPE",
            "DESKTOP_SESSION",
        ] {
            assert!(!secret_name(name), "{name}");
        }
    }

    #[test]
    fn short_identity_and_flag_values_leave_words_intact() {
        let env = [
            ("GIT_AUTHOR_NAME", "j"),
            ("GIT_AUTHOR_EMAIL", "j@x"),
            ("GIT_COMMITTER_NAME", "j"),
            ("GIT_COMMITTER_EMAIL", "j@x"),
            ("XDG_SESSION_ID", "1"),
            ("XDG_SESSION_TYPE", "tty"),
            ("NPM_CONFIG_ALWAYS_AUTH", "false"),
            ("FEATURE_KEY", "1"),
        ];
        let text = "jobs adjusted 1 object, j@x wrote: tty false positives fixed, 1 passed";
        assert_eq!(streamed(&env, text), text);
        // A long identity is an ordinary long value.
        assert_eq!(
            once(
                &[("GIT_AUTHOR_NAME", "Fixture Person")],
                "by Fixture Person"
            ),
            "by [redacted]"
        );
    }

    #[test]
    fn url_credentials_are_masked_without_an_environment_variable() {
        for (text, expected) in [
            (
                "fetch https://fixture:Pw0rdZ77Q@index.invalid/simple ok",
                "fetch https://[redacted]@index.invalid/simple ok",
            ),
            (
                "sparse+https://ci:CargoPw99x@crates.invalid/index/",
                "sparse+https://[redacted]@crates.invalid/index/",
            ),
            (
                "git clone https://ghp_OnlyAToken@github.invalid/o/r.git",
                "git clone https://[redacted]@github.invalid/o/r.git",
            ),
            (
                "postgres://app:p@ss:w0rd@db.invalid:5432/main",
                "postgres://[redacted]@db.invalid:5432/main",
            ),
            ("end https://u:p@h", "end https://[redacted]@h"),
            (
                "//a:Purple8961@local.invalid/p",
                "//[redacted]@local.invalid/p",
            ),
            (
                "two http://a:b@c/ and ssh://d:e@f:22/x",
                "two http://[redacted]@c/ and ssh://[redacted]@f:22/x",
            ),
        ] {
            assert_eq!(streamed(&[], text), expected);
        }
        // No credentials: nothing changes, including an address later on.
        for text in [
            "see https://example.invalid/docs?mail=a@b.invalid and https://example.invalid",
            "{\"url\":\"https://example.invalid\",\"mail\":\"a@b.invalid\"}",
            "git@github.invalid:owner/repo.git",
            "//team@host/share",
            "expected `::`, found `://`",
            "http://[::1]:8080/path",
            "://@host a://",
        ] {
            assert_eq!(streamed(&[], text), text);
        }
    }

    #[test]
    fn index_url_variants_never_show_the_password() {
        let env = [
            ("UV_INDEX_URL", INDEX),
            ("NODE_FIXTURE", "NodeNonceQ3344ZZ"),
        ];
        // Verbatim, with another path, and with only the password starred out
        // by a tool: the value rule or the URL rule covers each one.
        let text = format!(
            "{INDEX}|https://fixture:Pw0rdZ77Q@index.invalid/other|\
             https://fixture:Pw0rdZ77Q@index.invalid|NodeNonceQ3344ZZ"
        );
        let out = streamed(&env, &text);
        assert_eq!(
            out,
            "[redacted]|https://[redacted]@index.invalid/other|\
             https://[redacted]@index.invalid|[redacted]"
        );
        assert!(!out.contains("Pw0rdZ77Q") && !out.contains("fixture:"));
    }

    #[test]
    fn a_long_authority_is_released_at_the_limit() {
        let host = "h".repeat(AUTHORITY_LIMIT + 9);
        let text = format!("x://{host}");
        let mut stream = Redactor::new(vars(&[]));
        // Without an end in sight the stream waits, up to the limit.
        assert_eq!(stream.push(b"x://hhhh"), b"x");
        let rest = stream.push(&text.as_bytes()[8..]);
        assert_eq!(rest.len() + 1, text.len());
        assert_eq!(stream.finish(), b"");
    }

    #[test]
    fn credentials_are_private_even_when_the_value_looks_like_a_flag() {
        for (name, value) in [
            ("PGPASSWORD", "false"),
            ("PGPASSWORD", "on"),
            ("AUTHORIZATION", "abc123"),
            ("HTTP_AUTH", "no"),
            ("ACCESS_TOKEN", "true"),
            ("GIT_AUTHOR_TOKEN", "off"),
            ("NODE_FIXTURE", "abcdefgh"),
        ] {
            let env = [(name, value)];
            assert_eq!(streamed(&env, value), "[redacted]");
            assert!(Redactor::new(vars(&env)).sensitive_name(&format!("tests/{value}.py")));
        }
        for name in ["AUTHOR", "MONKEY", "NODE_FIXTURE", "NPM_CONFIG_ALWAYS_AUTH"] {
            assert_eq!(once(&[(name, "abcdefg")], "abcdefg"), "abcdefg");
        }
    }

    #[test]
    fn colors_inside_private_values_never_reassemble_them_across_reads() {
        let value = "AmberMaple519";
        let env = [("NODE_FIXTURE", value)];
        for color in [false, true] {
            for i in 0..=value.len() {
                let input = format!("中{}\x1b[31m{}\x1b[0m!", &value[..i], &value[i..]);
                let bytes = input.as_bytes();
                for cut in 0..=bytes.len() {
                    let mut stream = SanitizingStream::new(Redactor::new(vars(&env)), color);
                    let mut output = stream.push(&bytes[..cut]);
                    output.extend(stream.push(&bytes[cut..]));
                    output.extend(stream.finish());
                    let text = String::from_utf8(output).unwrap();
                    assert_eq!(sanitize_plain(&text), "中[redacted]!");
                    assert_eq!(text.contains("\x1b[31m"), color);
                    assert_eq!(text.contains("\x1b[0m"), color);
                }
            }
            let mut stream = SanitizingStream::new(Redactor::new(vars(&env)), color);
            let mut output = Vec::new();
            for byte in "Amber\x1b]52;x\x1b\\Maple\u{202e}519 svn+ssh://u:p\x1b[0mw@host".bytes() {
                output.extend(stream.push(&[byte]));
            }
            output.extend(stream.finish());
            assert_eq!(
                sanitize_plain(&String::from_utf8(output).unwrap()),
                "[redacted] svn+ssh://[redacted]@host"
            );
        }
    }

    #[test]
    fn a_refusal_names_the_variable_and_keeps_its_own_words() {
        const VALUE: &str =
            "Cannot import a path that contains the value of the environment variable ";
        let refusal =
            |pairs: &[(&str, &str)], path: &str| Redactor::new(vars(pairs)).import_refusal(path);
        // `on` occurs in "contains" and "environment". Neither is rewritten.
        for (name, value, path) in [
            ("PGPASSWORD", "on", "config.json"),
            ("HTTP_AUTH", "no", "notes.md"),
            ("ACCESS_TOKEN", "true", "src/true.rs"),
            ("RAILS_ENV", "development", "config/development.rb"),
            ("NODE_FIXTURE", "abcdefgh", "tests/abcd\u{202e}efgh.py"),
        ] {
            let env = [(name, value)];
            let reason = refusal(&env, path).unwrap();
            assert_eq!(reason, format!("{VALUE}{name}."));
            let secrets = Secrets::new(vars(&env));
            let wrapped = format!("An internal error occurred: {reason}\nnext");
            assert_eq!(secrets.inert(&wrapped, sanitize_plain), wrapped);
            assert_eq!(secrets.inert(&reason, sanitize_filename), reason);
        }
        assert_eq!(refusal(&[("PGPASSWORD", "on")], "src/main.rs"), None);
        assert_eq!(
            refusal(&[], "//user:pw@host/x").as_deref(),
            Some("Cannot import a path that contains URL credentials.")
        );
        // Variables that share a value report one name, the same on every run.
        let shared = [("ZED_TOKEN", "shared"), ("ACCESS_TOKEN", "shared")];
        assert_eq!(
            refusal(&shared, "shared.txt").unwrap(),
            format!("{VALUE}ACCESS_TOKEN.")
        );
        // A name is environment text too. One that holds a private value is masked.
        let nested = [
            ("FixtureNonceZ91Q243_TOKEN", "zz"),
            ("DEMO_VALUE", "FixtureNonceZ91Q243"),
        ];
        assert_eq!(
            refusal(&nested, "buzz.txt").unwrap(),
            format!("{VALUE}[redacted]_TOKEN.")
        );
        // Only the fixed words are exempt. The same word from a process is
        // masked, and so is a value that runs past the end of the sentence.
        let on = [("PGPASSWORD", "on")];
        assert_eq!(streamed(&on, "it contains"), "it c[redacted]tains");
        assert_eq!(
            Secrets::new(vars(&on)).inert("it contains", sanitize_plain),
            "it c[redacted]tains"
        );
        let straddling = [("DEMO_TOKEN", "variable Nonce91")];
        assert_eq!(
            Secrets::new(vars(&straddling)).inert(&format!("{VALUE}Nonce91"), sanitize_plain),
            "Cannot import a path that contains the value of the environment [redacted]"
        );
    }

    #[test]
    fn errors_are_redacted_before_and_after_control_removal() {
        let secrets = Secrets::new(vars(&[("DEMO_VALUE", "FixtureNonceZ91Q243")]));
        assert_eq!(
            secrets.inert(
                "Cannot read FixtureNonceZ91Q243\n\tat https://u:pw@h/x\x1b[2J",
                sanitize_filename
            ),
            "Cannot read [redacted]  at https://[redacted]@h/x"
        );
        assert_eq!(
            secrets.inert("Fixture\x1b[0mNonceZ91Q243\nnext", sanitize_plain),
            "[redacted]\nnext"
        );
        // The public helpers read the live environment and keep their shape.
        assert_eq!(sanitize_error("a\n\tb\x1b]0;t\x07"), "a  b");
        assert_eq!(sanitize_redacted_plain("a\n\tb\x1b]0;t\x07"), "a\n\tb");
        assert_eq!(
            sanitize_error("push to https://u:pw@h/r.git failed"),
            "push to https://[redacted]@h/r.git failed"
        );
        assert_eq!(redact("https://u:pw@h"), "https://[redacted]@h");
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
