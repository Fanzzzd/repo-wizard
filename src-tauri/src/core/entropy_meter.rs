use oxc_allocator::Allocator;
use oxc_codegen::{Codegen, CodegenOptions, CommentOptions};
use oxc_parser::{config::RuntimeParserConfig, Kind, Parser, ParserReturn};
use oxc_span::SourceType;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum CurseLevel {
    Calm,
    Mild,
    Arcane,
    Cursed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SuspiciousLine {
    pub line_number: usize,
    pub preview: String,
    pub bits: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EntropyTelemetry {
    pub mean_bits: f32,
    pub baseline_bits: f32,
    pub z_score: f32,
    pub curse_level: CurseLevel,
    pub suspicious_lines: Vec<SuspiciousLine>,
}

const OOV_ID: u32 = u32::MAX;
const UNIGRAM_ALPHA: f64 = 0.25;
const BASELINE_STD_FLOOR: f32 = 0.55;
const MAX_LOO_BASELINE_LINES: usize = 1200;

/// Returns `true` for blank lines and pure comment/doc lines across common languages,
/// while preserving Rust attributes (`#[...]`, `#![...]`), C/C++ preprocessor directives
/// (`#include`, `#define`, `#if`, `#endif`, `#pragma`, etc.), pointer dereferences (`*ptr`),
/// and prefix decrements (`--i`).
pub(crate) fn is_pure_comment_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.starts_with("//") || trimmed.starts_with("/*") || trimmed.starts_with("*/") {
        return true;
    }
    if trimmed == "*"
        || trimmed.starts_with("* ")
        || trimmed.starts_with("*\t")
        || trimmed.starts_with("***")
    {
        return true;
    }
    if let Some(after_dash) = trimmed.strip_prefix("--") {
        // Treat SQL/Lua/Haskell `--` comments as comments, but keep `--i;` / `--(x)` as code.
        let looks_like_decrement = after_dash
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '(');
        return !looks_like_decrement;
    }
    if let Some(after_hash) = trimmed.strip_prefix('#') {
        if trimmed.starts_with("#[") || trimmed.starts_with("#![") {
            return false;
        }
        const C_DIRECTIVES: &[&str] = &[
            "include", "define", "undef", "if", "ifdef", "ifndef", "elif", "else", "endif",
            "pragma", "error", "warning", "line",
        ];
        let is_c_directive = C_DIRECTIVES.iter().any(|kw| {
            after_hash.strip_prefix(kw).is_some_and(|rest| {
                !rest
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
            })
        });
        return !is_c_directive;
    }
    false
}

fn rust_raw_string(input: &str) -> Option<(&str, String)> {
    let after_r = input.strip_prefix('r')?;
    let after_hashes = after_r.trim_start_matches('#');
    let body = after_hashes.strip_prefix('"')?;
    let hashes = &after_r[..after_r.len() - after_hashes.len()];
    Some((body, format!("\"{hashes}")))
}

fn dollar_quoted<'a>(input: &'a str, before: &str) -> Option<&'a str> {
    let rest = input.strip_prefix('$')?;
    let tag_char = |c: char| {
        c.is_ascii_alphanumeric()
            || c == '_'
            || (!c.is_ascii() && !c.is_whitespace() && !c.is_control())
    };
    // A dollar sign can also be part of an unquoted PostgreSQL identifier.
    if before.ends_with(|c| tag_char(c) || c == '$') {
        return None;
    }
    let (tag, body) = rest.split_once('$')?;
    if tag.starts_with(|c: char| c.is_ascii_digit()) || !tag.chars().all(tag_char) {
        return None;
    }
    let delimiter = &input[..tag.len() + 2];
    let end = body
        .find(delimiter)
        .map_or(input.len(), |i| i + 2 * delimiter.len());
    Some(&input[..end])
}

/// The same state is used for masking and hashing. Quotes only delimit
/// attributes inside a tag. Raw element bodies bypass HTML comment scanning.
#[derive(Default)]
struct MarkupState {
    in_tag: bool,
    opening: Option<&'static str>,
    pre_depth: usize,
}

impl MarkupState {
    fn in_pre_text(&self) -> bool {
        self.pre_depth > 0 && !self.in_tag
    }

    fn step<'a>(&mut self, input: &'a str, before: &str) -> Option<&'a str> {
        if let Some(after) = input.strip_prefix('<') {
            if !after.starts_with(|c: char| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?'))
            {
                return None;
            }
            self.in_tag = true;
            self.opening = ["pre", "/pre", "textarea", "script", "style"]
                .into_iter()
                .find(|tag| {
                    after
                        .get(..tag.len())
                        .is_some_and(|name| name.eq_ignore_ascii_case(tag))
                        && after[tag.len()..]
                            .starts_with(|c: char| c.is_ascii_whitespace() || c == '>')
                });
        } else if self.in_pre_text() {
            // PRE contains ordinary markup. Stop before a possible comment or
            // tag so the shared scanner can skip comments and quoted attributes.
            return Some(&input[..input.find('<').unwrap_or(input.len())]);
        } else if let Some(body) = input.strip_prefix('>') {
            self.in_tag = false;
            let tag = self.opening.take()?;
            if before.trim_end().ends_with('/') {
                return None;
            }
            match tag {
                "pre" => {
                    self.pre_depth += 1;
                    return None;
                }
                "/pre" => {
                    self.pre_depth = self.pre_depth.saturating_sub(1);
                    return None;
                }
                _ => {}
            }
            // Include the '>' so a leading newline in the body is significant.
            for (i, _) in body.match_indices("</") {
                let name = &body[i + 2..];
                if name
                    .get(..tag.len())
                    .is_some_and(|s| s.eq_ignore_ascii_case(tag))
                    && name[tag.len()..].trim_start().starts_with('>')
                {
                    return Some(&input[..1 + i]);
                }
            }
            return Some(input);
        }
        None
    }
}

#[derive(Clone, Copy, PartialEq)]
enum CommentStyle {
    Mixed,
    Slash,
    Rust,
    Hash,
    DelimitedHash,
    Sql,
    Dash,
    Css,
    Html,
    None,
}

impl CommentStyle {
    fn verbatim_prefix<'a>(
        self,
        input: &'a str,
        before: &str,
        markup: &mut MarkupState,
    ) -> Option<&'a str> {
        match self {
            Self::Sql => dollar_quoted(input, before),
            Self::Html => markup.step(input, before),
            _ => None,
        }
    }

    fn for_extension(ext: &str) -> Self {
        match ext {
            "rs" => Self::Rust,
            "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "c" | "h" | "cpp"
            | "cc" | "hpp" | "go" | "java" | "swift" | "kt" | "cs" | "dart" | "zig" | "proto"
            | "scala" | "kts" | "scss" | "less" => Self::Slash,
            "py" | "pyi" | "toml" | "rb" | "pl" | "nim" => Self::Hash,
            "sh" | "bash" | "zsh" => Self::DelimitedHash,
            "sql" => Self::Sql,
            "lua" | "hs" => Self::Dash,
            "css" => Self::Css,
            "html" | "htm" | "xml" | "svg" | "vue" | "svelte" => Self::Html,
            _ => Self::None,
        }
    }

    /// Return the length in bytes of a comment beginning at this position.
    fn comment_len(self, input: &str, before: &str) -> Option<usize> {
        let is_line = match self {
            Self::Mixed if input.starts_with('#') => {
                let raw_identifier = before.strip_suffix('r').is_some_and(|prefix| {
                    !prefix.ends_with(|c: char| c.is_alphanumeric() || c == '_')
                        && input[1..].starts_with(|c: char| c.is_alphabetic() || c == '_')
                });
                !raw_identifier && is_pure_comment_line(input)
            }
            Self::Mixed if input.starts_with("--") => {
                (before.is_empty() || before.ends_with(|c: char| c.is_whitespace() || c == ';'))
                    && is_pure_comment_line(input)
            }
            Self::Mixed | Self::Rust | Self::Slash => input.starts_with("//"),
            Self::Hash => input.starts_with('#'),
            Self::DelimitedHash => {
                input.starts_with('#')
                    && (before.is_empty() || before.ends_with(char::is_whitespace))
            }
            Self::Sql | Self::Dash => input.starts_with("--"),
            Self::Html => {
                return input
                    .strip_prefix("<!--")
                    .map(|body| body.find("-->").map_or(input.len(), |i| 4 + i + 3));
            }
            Self::Css => false,
            Self::None => return None,
        };
        if is_line {
            return Some(input.find('\n').unwrap_or(input.len()));
        }
        if matches!(self, Self::Hash | Self::DelimitedHash | Self::Dash) || !input.starts_with("/*")
        {
            return None;
        }
        let nested = matches!(self, Self::Mixed | Self::Rust | Self::Sql);
        let mut depth = 1;
        let mut i = 2;
        let bytes = input.as_bytes();
        while i + 1 < bytes.len() {
            match &bytes[i..i + 2] {
                b"/*" if nested => {
                    depth += 1;
                    i += 2;
                }
                b"*/" => {
                    depth -= 1;
                    i += 2;
                    if depth == 0 {
                        return Some(i);
                    }
                }
                _ => i += 1,
            }
        }
        Some(input.len())
    }
}

fn file_extension(file_path: &str) -> String {
    Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

#[derive(Default)]
struct ScannedSource {
    text: String,
    verbatim: Vec<Range<usize>>,
    // Physical line breaks retained solely to locate code after HTML comments.
    comment_breaks: Vec<Range<usize>>,
}

/// In a compact sequence entry like "- key: |2", indentation is relative
/// to the mapping key. For "- |2" it is relative to the dash itself.
fn yaml_parent_indent(prefix: &str) -> usize {
    let mut node = prefix.trim_start_matches(' ');
    while let Some(rest) = node.strip_prefix("- ") {
        let next = rest.trim_start_matches(' ');
        if next.is_empty() || next.starts_with(['!', '&']) {
            break;
        }
        node = next;
    }
    prefix.len() - node.len()
}

/// The indentation indicator and chomping sign may occur in either order.
/// Header comments require a separator, like comments after a plain scalar.
fn yaml_block_len(header: &str, body: &str, parent: usize) -> Option<usize> {
    let mut indent = None;
    let mut chomping = false;
    let mut suffix = &header[1..];
    while let Some(&b) = suffix.as_bytes().first() {
        match b {
            b'1'..=b'9' if indent.is_none() => indent = Some(parent + usize::from(b - b'0')),
            b'+' | b'-' if !chomping => chomping = true,
            b' ' | b'\t' => break,
            _ => return None,
        }
        suffix = &suffix[1..];
    }
    let tail = suffix.trim_start_matches([' ', '\t']);
    if !tail.is_empty() && !tail.starts_with('#') {
        return None;
    }

    let mut len = 0;
    for line in body.split_inclusive('\n') {
        let text = line.trim_start_matches(' ');
        if !text.trim_matches([' ', '\t', '\r', '\n']).is_empty() {
            let spaces = line.len() - text.len();
            // A column-zero document marker also fails this indent check.
            if spaces <= parent || spaces < *indent.get_or_insert(spaces) {
                break;
            }
        }
        len += line.len();
    }
    Some(len)
}

/// Scan YAML once for both consensus and telemetry. Only a node can start
/// a quoted or block scalar, so apostrophes and pipes in plain text are inert.
fn scan_yaml(content: &str) -> ScannedSource {
    let mut text = content.as_bytes().to_vec();
    let mut verbatim = Vec::new();
    let mut node_start = true;
    let mut flow_depth = 0usize;
    let mut block_len = 0;
    let mut i = 0;
    while let Some(ch) = content[i..].chars().next() {
        let input = &content[i..];
        match ch {
            '\n' => {
                i += 1;
                if block_len != 0 {
                    verbatim.push(i..i + block_len);
                    i += block_len;
                    block_len = 0;
                }
                node_start = true;
                continue;
            }
            ' ' | '\t' | '\r' => {}
            '#' if i == 0 || content[..i].ends_with([' ', '\t', '\n']) => {
                let end = i + input.find(['\r', '\n']).unwrap_or(input.len());
                text[i..end].fill(b' ');
                i = end;
                continue;
            }
            '\'' | '"' if node_start => {
                let literal = literal_prefix(input, Some("yaml")).unwrap();
                verbatim.push(i..i + literal.len());
                i += literal.len();
                node_start = false;
                continue;
            }
            '|' | '>' if node_start && flow_depth == 0 => {
                if let Some((header, body)) = input.split_once('\n') {
                    let line = content[..i].rsplit('\n').next().unwrap();
                    block_len = yaml_block_len(
                        header.trim_end_matches('\r'),
                        body,
                        yaml_parent_indent(line),
                    )
                    .unwrap_or_default();
                }
                node_start = false;
            }
            '!' | '&' if node_start => {
                i += input.find([' ', '\t', '\r', '\n']).unwrap_or(input.len());
                continue;
            }
            '-' if node_start && (input.starts_with("--- ") || input.starts_with("---\t")) => {
                i += 3;
                continue;
            }
            '-' | '?' if node_start && input[1..].starts_with([' ', '\t']) => {}
            '[' | '{' if node_start => flow_depth += 1,
            ']' | '}' if flow_depth > 0 => {
                flow_depth -= 1;
                node_start = false;
            }
            ',' if flow_depth > 0 => node_start = true,
            ':' if flow_depth > 0 || input[1..].starts_with([' ', '\t']) => node_start = true,
            _ => node_start = false,
        }
        i += ch.len_utf8();
    }
    ScannedSource {
        text: String::from_utf8(text).expect("only complete YAML comments replaced with spaces"),
        verbatim,
        ..Default::default()
    }
}

/// Preserve physical lines for telemetry. HTML comments have zero text width,
/// while code comments keep their byte width so adjacent tokens stay separate.
fn strip_comments_preserving_lines(file_path: &str, content: &str) -> ScannedSource {
    let ext = (!file_path.is_empty()).then(|| file_extension(file_path));
    if matches!(ext.as_deref(), Some("yaml" | "yml")) {
        return scan_yaml(content);
    }
    let style = ext
        .as_deref()
        .map_or(CommentStyle::Mixed, CommentStyle::for_extension);
    if style == CommentStyle::None
        || (style == CommentStyle::Slash && !content.contains("//") && !content.contains("/*"))
    {
        return ScannedSource {
            text: content.to_owned(),
            ..Default::default()
        };
    }
    let mut verbatim: Vec<Range<usize>> = Vec::new();
    let mut comment_breaks = Vec::new();
    let mut stripped = String::with_capacity(content.len());
    let mut copied = 0;
    let mut mask = |start: usize, end: usize| {
        stripped.push_str(&content[copied..start]);
        let offset = stripped.len();
        stripped.extend(content[start..end].bytes().filter_map(|b| match b {
            b'\n' | b'\r' => Some(char::from(b)),
            _ if style == CommentStyle::Html => None,
            _ => Some(' '),
        }));
        if style == CommentStyle::Html && offset < stripped.len() {
            comment_breaks.push(offset..stripped.len());
        }
        copied = end;
        end - stripped.len()
    };

    // Parser spans distinguish comments from regexes, JSX and template text.
    let allocator = Allocator::default();
    let parsed = if let Some(ext) = ext.as_deref() {
        SourceType::from_path(file_path)
            .or_else(|_| SourceType::from_extension(ext))
            .ok()
            .and_then(|ty| parse_js(&allocator, content, ty, false))
    } else if !content.starts_with("#![")
        && (content.contains("//") || content.contains("/*") || content.contains('#'))
    {
        parse_js(&allocator, content, SourceType::ts(), false).or_else(|| {
            if content.contains('<') {
                parse_js(&allocator, content, SourceType::tsx(), false)
            } else {
                None
            }
        })
    } else {
        None
    };
    if let Some(ret) = parsed {
        if style == CommentStyle::Mixed {
            if let Some(hashbang) = &ret.program.hashbang {
                mask(hashbang.span.start as usize, hashbang.span.end as usize);
            }
        }
        for comment in &ret.program.comments {
            if comment.span.source_text(content).starts_with('/') {
                mask(comment.span.start as usize, comment.span.end as usize);
            }
        }
    } else {
        let mut i = 0;
        let mut removed = 0;
        let mut markup = MarkupState::default();
        while let Some(ch) = content[i..].chars().next() {
            let input = &content[i..];
            if let Some(len) = style.comment_len(input, &content[..i]) {
                removed = mask(i, i + len);
                i += len;
            } else if let Some(raw) = style.verbatim_prefix(input, &content[..i], &mut markup) {
                // Join both sides of a stripped comment before tokenizing a
                // word or a run of significant whitespace in PRE.
                let start = i - removed;
                if let Some(last) = verbatim.last_mut().filter(|r| r.end == start) {
                    last.end += raw.len();
                } else {
                    verbatim.push(start..start + raw.len());
                }
                i += raw.len();
            } else if style == CommentStyle::Html && !markup.in_tag {
                i += ch.len_utf8();
            } else {
                // A lifetime can be followed by an apostrophe in a later
                // comment, so looking for a matching quote alone is unsafe.
                let rust_lifetime = style == CommentStyle::Mixed
                    && ch == '\''
                    && content[..i].ends_with(['&', '<'])
                    && input[1..].starts_with(|c: char| c.is_alphabetic() || c == '_')
                    && input[1..].chars().nth(1) != Some('\'');
                i += if rust_lifetime {
                    1
                } else {
                    literal_prefix(input, ext.as_deref()).map_or(ch.len_utf8(), str::len)
                };
            }
        }
    }
    stripped.push_str(&content[copied..]);
    ScannedSource {
        text: stripped,
        verbatim,
        comment_breaks,
    }
}

impl ScannedSource {
    fn visible_bytes(&self) -> impl Iterator<Item = u8> + '_ {
        let mut start = 0;
        let end = self.text.len();
        self.comment_breaks
            .iter()
            .cloned()
            .chain(std::iter::once(end..end))
            .flat_map(move |gap| {
                let visible = &self.text[start..gap.start];
                start = gap.end;
                visible.bytes()
            })
    }

    fn verbatim_text(&self) -> impl Iterator<Item = &str> {
        self.verbatim.iter().map(|range| &self.text[range.clone()])
    }

    fn lines(&self) -> impl Iterator<Item = CodeLine<'_>> {
        let mut ranges = self.verbatim.as_slice();
        let mut offset = 0;
        self.text.split_inclusive('\n').map(move |text| {
            while ranges.first().is_some_and(|r| r.end <= offset) {
                ranges = &ranges[1..];
            }
            let end = offset + text.len();
            let verbatim = ranges.first().is_some_and(|r| r.start < end);
            let tokens = code_tokens(text, offset, ranges).collect();
            offset = end;
            CodeLine {
                text,
                tokens,
                verbatim,
            }
        })
    }
}

struct CodeLine<'a> {
    text: &'a str,
    tokens: Vec<&'a str>,
    verbatim: bool,
}

/// Compare actual spellings before replacing numeric tokens for the model.
/// Within verbatim text each whitespace run (including a newline) is a token.
fn code_tokens<'a>(
    mut text: &'a str,
    offset: usize,
    mut ranges: &'a [Range<usize>],
) -> impl Iterator<Item = &'a str> {
    let end = offset + text.len();
    std::iter::from_fn(move || {
        let trimmed = text.trim_start();
        if trimmed.len() != text.len() {
            let start = end - text.len();
            while ranges.first().is_some_and(|r| r.end <= start) {
                ranges = &ranges[1..];
            }
            let spaces = &text[..text.len() - trimmed.len()];
            // Exclude line breaks retained only for comment line numbering.
            if let Some(range) = ranges.first().filter(|r| r.start < start + spaces.len()) {
                let left = range.start.saturating_sub(start);
                let right = spaces.len().min(range.end - start);
                text = &text[right..];
                return Some(&spaces[left..right]);
            }
            text = trimmed;
        }
        let ch = text.chars().next()?;
        let len = if ch.is_ascii_alphanumeric() || ch == '_' {
            text.find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .unwrap_or(text.len())
        } else if matches!(
            text.get(..3),
            Some("===" | "!==" | ">>>" | "<<=" | ">>=" | "**=" | "..." | "??=" | "&&=" | "||=")
        ) {
            3
        } else if matches!(
            text.get(..2),
            Some(
                "==" | "!="
                    | "<="
                    | ">="
                    | "&&"
                    | "||"
                    | "??"
                    | "=>"
                    | "->"
                    | "::"
                    | "+="
                    | "-="
                    | "*="
                    | "/="
                    | "%="
                    | "++"
                    | "--"
                    | "<<"
                    | ">>"
                    | "**"
                    | ".."
                    | "?."
            )
        ) {
            2
        } else {
            ch.len_utf8()
        };
        let (token, rest) = text.split_at(len);
        text = rest;
        Some(token)
    })
}

fn model_tokens(tokens: &[&str]) -> Vec<String> {
    tokens
        .iter()
        .map(|&token| {
            if token.bytes().all(|b| b.is_ascii_digit()) {
                "<NUM>".to_owned()
            } else {
                token.to_owned()
            }
        })
        .collect()
}

/// Per-line n-gram occurrence counts subtracted on the fly for exact Leave-One-Line-Out scoring.
struct LineSubtractor {
    uni: HashMap<u32, usize>,
    bi: HashMap<(u32, u32), usize>,
    tri: HashMap<(u32, u32, u32), usize>,
    bi_ctx_total: HashMap<u32, usize>,
    bi_ctx_excl: HashMap<u32, usize>,
    tri_ctx_total: HashMap<(u32, u32), usize>,
    tri_ctx_excl: HashMap<(u32, u32), usize>,
    excl_vocab: usize,
    line_len: usize,
}

/// Fast local 3-gram language model with hierarchical Witten-Bell smoothing (Ray et al., ICSE 2016)
/// and exact O(line_len) Leave-One-Line-Out (LOO) baseline evaluation.
struct LocalTrigramModel {
    vocab: HashMap<String, u32>,
    unigrams: Vec<usize>,
    bigram_ctx_total: Vec<usize>,
    bigram_ctx_types: Vec<usize>,
    bigrams: HashMap<(u32, u32), usize>,
    trigrams: HashMap<(u32, u32, u32), usize>,
    trigram_ctx_total: HashMap<(u32, u32), usize>,
    trigram_ctx_types: HashMap<(u32, u32), usize>,
    total_tokens: usize,
    vocab_size: usize,
}

impl LocalTrigramModel {
    fn train_lines(tokenized_lines: &[Vec<String>]) -> (Self, Vec<Vec<u32>>) {
        let mut vocab: HashMap<String, u32> = HashMap::new();
        let mut unigrams: Vec<usize> = Vec::new();
        let mut bigram_ctx_total: Vec<usize> = Vec::new();
        let mut bigram_ctx_types: Vec<usize> = Vec::new();
        let mut bigrams: HashMap<(u32, u32), usize> = HashMap::new();
        let mut trigrams: HashMap<(u32, u32, u32), usize> = HashMap::new();
        let mut trigram_ctx_total: HashMap<(u32, u32), usize> = HashMap::new();
        let mut trigram_ctx_types: HashMap<(u32, u32), usize> = HashMap::new();
        let mut total_tokens = 0usize;
        let mut encoded_lines: Vec<Vec<u32>> = Vec::with_capacity(tokenized_lines.len());

        for toks in tokenized_lines {
            if toks.is_empty() {
                continue;
            }
            let mut ids = Vec::with_capacity(toks.len());
            for tok in toks {
                let id = if let Some(&existing) = vocab.get(tok.as_str()) {
                    existing
                } else {
                    let next_id = unigrams.len() as u32;
                    vocab.insert(tok.clone(), next_id);
                    unigrams.push(0);
                    bigram_ctx_total.push(0);
                    bigram_ctx_types.push(0);
                    next_id
                };
                ids.push(id);
            }

            total_tokens += ids.len();
            for i in 0..ids.len() {
                unigrams[ids[i] as usize] += 1;
                if i >= 1 {
                    let prev = ids[i - 1];
                    let cur = ids[i];
                    let entry = bigrams.entry((prev, cur)).or_insert(0);
                    if *entry == 0 {
                        bigram_ctx_types[prev as usize] += 1;
                    }
                    *entry += 1;
                    bigram_ctx_total[prev as usize] += 1;
                }
                if i >= 2 {
                    let pair = (ids[i - 2], ids[i - 1]);
                    let cur = ids[i];
                    let entry = trigrams.entry((pair.0, pair.1, cur)).or_insert(0);
                    if *entry == 0 {
                        *trigram_ctx_types.entry(pair).or_insert(0) += 1;
                    }
                    *entry += 1;
                    *trigram_ctx_total.entry(pair).or_insert(0) += 1;
                }
            }
            encoded_lines.push(ids);
        }

        let vocab_size = unigrams.len().max(1);
        let model = Self {
            vocab,
            unigrams,
            bigram_ctx_total,
            bigram_ctx_types,
            bigrams,
            trigrams,
            trigram_ctx_total,
            trigram_ctx_types,
            total_tokens,
            vocab_size,
        };
        (model, encoded_lines)
    }

    #[inline]
    fn unigram_count(&self, id: u32) -> usize {
        self.unigrams.get(id as usize).copied().unwrap_or(0)
    }

    #[inline]
    fn bigram_ctx_total(&self, id: u32) -> usize {
        self.bigram_ctx_total.get(id as usize).copied().unwrap_or(0)
    }

    #[inline]
    fn bigram_ctx_types(&self, id: u32) -> usize {
        self.bigram_ctx_types.get(id as usize).copied().unwrap_or(0)
    }

    fn build_subtractor(&self, ids: &[u32]) -> LineSubtractor {
        let mut uni: HashMap<u32, usize> = HashMap::with_capacity(ids.len());
        let mut bi: HashMap<(u32, u32), usize> = HashMap::with_capacity(ids.len());
        let mut tri: HashMap<(u32, u32, u32), usize> = HashMap::with_capacity(ids.len());

        for i in 0..ids.len() {
            *uni.entry(ids[i]).or_insert(0) += 1;
            if i >= 1 {
                *bi.entry((ids[i - 1], ids[i])).or_insert(0) += 1;
            }
            if i >= 2 {
                *tri.entry((ids[i - 2], ids[i - 1], ids[i])).or_insert(0) += 1;
            }
        }

        let mut excl_vocab = 0usize;
        for (&tok_id, &cnt) in &uni {
            if self.unigram_count(tok_id) <= cnt {
                excl_vocab += 1;
            }
        }

        let mut bi_ctx_total: HashMap<u32, usize> = HashMap::with_capacity(bi.len());
        let mut bi_ctx_excl: HashMap<u32, usize> = HashMap::with_capacity(bi.len());
        for (&(a, b), &cnt) in &bi {
            *bi_ctx_total.entry(a).or_insert(0) += cnt;
            if self.bigrams.get(&(a, b)).copied().unwrap_or(0) <= cnt {
                *bi_ctx_excl.entry(a).or_insert(0) += 1;
            }
        }

        let mut tri_ctx_total: HashMap<(u32, u32), usize> = HashMap::with_capacity(tri.len());
        let mut tri_ctx_excl: HashMap<(u32, u32), usize> = HashMap::with_capacity(tri.len());
        for (&(a, b, c), &cnt) in &tri {
            let pair = (a, b);
            *tri_ctx_total.entry(pair).or_insert(0) += cnt;
            if self.trigrams.get(&(a, b, c)).copied().unwrap_or(0) <= cnt {
                *tri_ctx_excl.entry(pair).or_insert(0) += 1;
            }
        }

        LineSubtractor {
            uni,
            bi,
            tri,
            bi_ctx_total,
            bi_ctx_excl,
            tri_ctx_total,
            tri_ctx_excl,
            excl_vocab,
            line_len: ids.len(),
        }
    }

    /// Hierarchical Witten-Bell 3-gram cross-entropy in bits/token (`-log2 P`).
    fn score_ids(&self, ids: &[u32], sub: Option<&LineSubtractor>) -> Option<f32> {
        if ids.is_empty() {
            return None;
        }
        let (eff_total, eff_vocab) = match sub {
            Some(s) => {
                if self.total_tokens <= s.line_len {
                    return None;
                }
                (
                    (self.total_tokens - s.line_len) as f64,
                    self.vocab_size.saturating_sub(s.excl_vocab).max(1) as f64,
                )
            }
            None => (self.total_tokens.max(1) as f64, self.vocab_size as f64),
        };
        let v = eff_vocab + 1.0;
        let mut bits_sum = 0.0f64;

        for i in 0..ids.len() {
            let t = ids[i];
            let sub_c1 = sub.and_then(|s| s.uni.get(&t).copied()).unwrap_or(0);
            let c1 = self.unigram_count(t).saturating_sub(sub_c1) as f64;
            let p1 = (c1 + UNIGRAM_ALPHA) / (eff_total + UNIGRAM_ALPHA * v);

            let p2 = if i >= 1 {
                let prev = ids[i - 1];
                let sub_cp = sub
                    .and_then(|s| s.bi_ctx_total.get(&prev).copied())
                    .unwrap_or(0);
                let sub_tp = sub
                    .and_then(|s| s.bi_ctx_excl.get(&prev).copied())
                    .unwrap_or(0);
                let c_prev = self.bigram_ctx_total(prev).saturating_sub(sub_cp);
                let t_prev = self.bigram_ctx_types(prev).saturating_sub(sub_tp);
                if c_prev > 0 && t_prev > 0 {
                    let sub_c12 = sub.and_then(|s| s.bi.get(&(prev, t)).copied()).unwrap_or(0);
                    let c12 = self
                        .bigrams
                        .get(&(prev, t))
                        .copied()
                        .unwrap_or(0)
                        .saturating_sub(sub_c12) as f64;
                    (c12 + t_prev as f64 * p1) / (c_prev as f64 + t_prev as f64)
                } else {
                    p1
                }
            } else {
                p1
            };

            let p3 = if i >= 2 {
                let pair = (ids[i - 2], ids[i - 1]);
                let sub_cp = sub
                    .and_then(|s| s.tri_ctx_total.get(&pair).copied())
                    .unwrap_or(0);
                let sub_tp = sub
                    .and_then(|s| s.tri_ctx_excl.get(&pair).copied())
                    .unwrap_or(0);
                let c_pair = self
                    .trigram_ctx_total
                    .get(&pair)
                    .copied()
                    .unwrap_or(0)
                    .saturating_sub(sub_cp);
                let t_pair = self
                    .trigram_ctx_types
                    .get(&pair)
                    .copied()
                    .unwrap_or(0)
                    .saturating_sub(sub_tp);
                if c_pair > 0 && t_pair > 0 {
                    let sub_c123 = sub
                        .and_then(|s| s.tri.get(&(pair.0, pair.1, t)).copied())
                        .unwrap_or(0);
                    let c123 = self
                        .trigrams
                        .get(&(pair.0, pair.1, t))
                        .copied()
                        .unwrap_or(0)
                        .saturating_sub(sub_c123) as f64;
                    (c123 + t_pair as f64 * p2) / (c_pair as f64 + t_pair as f64)
                } else {
                    p2
                }
            } else {
                p2
            };

            bits_sum += -p3.max(1e-9).log2();
        }

        Some((bits_sum / ids.len() as f64) as f32)
    }

    /// Exact Leave-One-Line-Out out-of-sample cross-entropy for a training line.
    fn score_ids_loo(&self, ids: &[u32]) -> Option<f32> {
        if ids.len() < 3 || self.total_tokens <= ids.len() {
            return None;
        }
        let sub = self.build_subtractor(ids);
        self.score_ids(ids, Some(&sub))
    }

    /// Out-of-sample cross-entropy for newly added tokens against the full trained model.
    fn score_tokens(&self, toks: &[String]) -> Option<f32> {
        let ids: Vec<u32> = toks
            .iter()
            .map(|tok| self.vocab.get(tok.as_str()).copied().unwrap_or(OOV_ID))
            .collect();
        self.score_ids(&ids, None)
    }
}

fn calm_entropy(baseline: f32) -> EntropyTelemetry {
    let baseline = (baseline * 100.0).round() / 100.0;
    EntropyTelemetry {
        mean_bits: baseline,
        baseline_bits: baseline,
        z_score: 0.0,
        curse_level: CurseLevel::Calm,
        suspicious_lines: Vec::new(),
    }
}

/// Compatibility entry point for samples whose language is unknown.
#[cfg_attr(not(test), expect(dead_code, reason = "Review always supplies a path"))]
pub fn score_patch_entropy(
    corpus_samples: &[String],
    original: &str,
    modified: &str,
    is_new_file: bool,
) -> Option<EntropyTelemetry> {
    score_patch_entropy_for_file("", corpus_samples, original, modified, is_new_file)
}

/// Score added lines against the file and same-language siblings, using
/// the file's comment syntax for both the patch and its training samples.
pub fn score_patch_entropy_for_file(
    file_path: &str,
    sibling_samples: &[String],
    original_content: &str,
    modified_content: &str,
    is_new_file: bool,
) -> Option<EntropyTelemetry> {
    let old = strip_comments_preserving_lines(file_path, original_content);
    let new = strip_comments_preserving_lines(file_path, modified_content);
    // A multiline HTML comment can split a single word or whitespace run
    // across physical lines without changing any rendered text.
    let same_visible_text = (!old.comment_breaks.is_empty() || !new.comment_breaks.is_empty())
        && old.visible_bytes().eq(new.visible_bytes());
    let verbatim_changed = !same_visible_text && !old.verbatim_text().eq(new.verbatim_text());
    let old_lines: Vec<_> = old.lines().collect();
    let new_lines: Vec<_> = new.lines().collect();
    let only_comments_or_ws = original_content != modified_content
        && !verbatim_changed
        && (same_visible_text
            || old_lines
                .iter()
                .flat_map(|line| &line.tokens)
                .eq(new_lines.iter().flat_map(|line| &line.tokens)));

    let mut tokenized_train_lines: Vec<_> = old_lines
        .iter()
        .map(|line| model_tokens(&line.tokens))
        .collect();
    for sample in sibling_samples {
        let lines = strip_comments_preserving_lines(file_path, sample);
        tokenized_train_lines.extend(lines.lines().map(|line| model_tokens(&line.tokens)));
    }

    let (model, encoded_lines) = LocalTrigramModel::train_lines(&tokenized_train_lines);
    if model.total_tokens < 30 && !verbatim_changed {
        return only_comments_or_ws.then(|| calm_entropy(0.0));
    }

    // A standalone literal may be the entire sample. When holding it out
    // leaves too little context, compare both versions against the original.
    let small_sample = verbatim_changed && (model.total_tokens < 30 || encoded_lines.len() == 1);
    let mut baseline_scores: Vec<(f32, usize)> = Vec::new();
    for ids in encoded_lines.iter().take(MAX_LOO_BASELINE_LINES) {
        let bits = if small_sample {
            model.score_ids(ids, None)
        } else {
            model.score_ids_loo(ids)
        };
        if let Some(h) = bits {
            baseline_scores.push((h, ids.len()));
        }
    }
    if baseline_scores.is_empty() {
        return only_comments_or_ws.then(|| calm_entropy(0.0));
    }

    let baseline_token_total: f64 = baseline_scores.iter().map(|&(_, w)| w as f64).sum();
    let baseline_mean_f64: f64 = baseline_scores
        .iter()
        .map(|&(bits, w)| bits as f64 * w as f64)
        .sum::<f64>()
        / baseline_token_total;
    let variance_f64: f64 = baseline_scores
        .iter()
        .map(|&(bits, w)| w as f64 * (bits as f64 - baseline_mean_f64).powi(2))
        .sum::<f64>()
        / baseline_token_total;
    let baseline_mean = baseline_mean_f64 as f32;
    let stddev = (variance_f64.sqrt() as f32).max(BASELINE_STD_FLOOR);

    if only_comments_or_ws {
        return Some(calm_entropy(baseline_mean));
    }

    // Removing a blank line from preformatted text can leave every remaining
    // line in the old set. Score the line at the edit even if it occurs elsewhere.
    let changed_context = if verbatim_changed {
        let mut previous = old_lines.iter().filter(|line| !line.tokens.is_empty());
        new_lines.iter().position(|line| {
            !line.tokens.is_empty() && previous.next().is_none_or(|old| old.tokens != line.tokens)
        })
    } else {
        None
    };

    // A line previously inside a block comment is new code when uncommented.
    let old_lines: HashSet<_> = old_lines.into_iter().map(|line| line.tokens).collect();
    let mut saw_added_short_code = false;
    let mut added_scores: Vec<(usize, String, f32, usize)> = Vec::new();

    for (idx, line) in new_lines.iter().enumerate() {
        if line.tokens.is_empty()
            || (changed_context != Some(idx) && old_lines.contains(&line.tokens))
        {
            continue;
        }
        // A single run of spaces may be the only data on a raw text line.
        if line.tokens.len() < 3 && !line.verbatim {
            saw_added_short_code = true;
            continue;
        }
        let toks = model_tokens(&line.tokens);
        if let Some(bits) = model.score_tokens(&toks) {
            added_scores.push((
                idx + 1,
                line.text.trim().chars().take(72).collect(),
                bits,
                toks.len(),
            ));
        }
    }
    if added_scores.is_empty() {
        return saw_added_short_code.then(|| calm_entropy(baseline_mean));
    }

    let added_token_total: f64 = added_scores.iter().map(|(_, _, _, w)| *w as f64).sum();
    let mean_bits: f32 = (added_scores
        .iter()
        .map(|(_, _, b, w)| *b as f64 * *w as f64)
        .sum::<f64>()
        / added_token_total) as f32;
    // Per IDEA-005 red-team counter-measure: soften z-score for brand-new files
    let scale = if is_new_file { 0.6f32 } else { 1.0f32 };
    let raw_z = ((mean_bits - baseline_mean) / stddev) * scale;
    let rounded_z = {
        let z = (raw_z * 100.0).round() / 100.0;
        if z == 0.0 {
            0.0
        } else {
            z
        }
    };

    added_scores.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    let suspicious_lines: Vec<SuspiciousLine> = added_scores
        .into_iter()
        .filter(|(_, _, bits, _)| ((*bits - baseline_mean) / stddev) * scale >= 1.5)
        .take(3)
        .map(|(line_number, preview, bits, _)| SuspiciousLine {
            line_number,
            preview,
            bits: (bits * 100.0).round() / 100.0,
        })
        .collect();

    let curse_level = if rounded_z >= 2.2 {
        CurseLevel::Cursed
    } else if rounded_z >= 1.5 {
        CurseLevel::Arcane
    } else if rounded_z >= 0.85 {
        CurseLevel::Mild
    } else {
        CurseLevel::Calm
    };

    Some(EntropyTelemetry {
        mean_bits: (mean_bits * 100.0).round() / 100.0,
        baseline_bits: (baseline_mean * 100.0).round() / 100.0,
        z_score: rounded_z,
        curse_level,
        suspicious_lines,
    })
}

/// Consume an entire literal, including its original line endings. If the closing
/// delimiter is missing, preserve the remainder rather than discarding possible data.
fn literal_prefix<'a>(input: &'a str, extension: Option<&str>) -> Option<&'a str> {
    let ext = extension.unwrap_or_default();
    if extension.is_none() || ext == "rs" {
        if let Some((body, closing)) = rust_raw_string(input) {
            let end = body.find(&closing).map_or(input.len(), |i| {
                input.len() - body.len() + i + closing.len()
            });
            return Some(&input[..end]);
        }
    }

    let quote = input.chars().next()?;
    let rest = match quote {
        '"' | '\'' => &input[1..],
        '`' if !matches!(
            CommentStyle::for_extension(ext),
            CommentStyle::Hash | CommentStyle::DelimitedHash
        ) =>
        {
            &input[1..]
        }
        _ => return None,
    };

    // A Rust lifetime or label must not swallow subsequent strings and comments.
    if ext == "rs" && quote == '\'' {
        let mut chars = rest.chars();
        if chars.next() != Some('\\') && chars.next() != Some('\'') {
            return None;
        }
    }

    if extension.is_none() && quote == '\'' && !rest.lines().next()?.contains('\'') {
        return None; // Rust lifetime in a sample without a known file extension.
    }

    let style = CommentStyle::for_extension(ext);
    let triple = (extension.is_none()
        || matches!(style, CommentStyle::Hash | CommentStyle::DelimitedHash)
        || matches!(ext, "scala" | "kt" | "kts" | "java"))
        && (input.starts_with("\"\"\"") || input.starts_with("'''"));
    let delimiter = &input[..if triple { 3 } else { 1 }];
    let raw = matches!(style, CommentStyle::Sql | CommentStyle::Html)
        || (triple && matches!(ext, "scala" | "kt" | "kts"))
        || (quote == '\'' && matches!(ext, "toml" | "sh" | "bash" | "zsh" | "yaml" | "yml"));

    let mut chars = input[delimiter.len()..].char_indices();
    while let Some((offset, ch)) = chars.next() {
        if !raw && ch == '\\' {
            chars.next();
        } else if ch == quote {
            let start = delimiter.len() + offset;
            if (style == CommentStyle::Sql || (quote == '\'' && matches!(ext, "yaml" | "yml")))
                && input[start + 1..].starts_with(quote)
            {
                chars.next();
                continue;
            }
            if input[start..].starts_with(delimiter) {
                return Some(&input[..start + delimiter.len()]);
            }
        }
    }
    Some(input)
}

fn parse_js<'a>(
    allocator: &'a Allocator,
    content: &'a str,
    source_type: SourceType,
    collect_tokens: bool,
) -> Option<ParserReturn<'a>> {
    let parse = |ty| {
        Parser::new(allocator, content, ty)
            .with_config(RuntimeParserConfig::new(collect_tokens))
            .parse()
    };
    let ret = parse(source_type);
    if !ret.panicked && ret.errors.is_empty() {
        return Some(ret);
    }
    // JSX is common in plain JS files. Enabling it for .ts would change how
    // angle-bracket assertions and generic arrow functions are parsed.
    let retry = if source_type.is_javascript() && !source_type.is_jsx() {
        source_type.with_jsx(true)
    } else if !ret.panicked
        && ret
            .errors
            .iter()
            .all(|err| err.code.number.as_deref() == Some("7060"))
    {
        // .mts/.cts report TS7060 for a lone <T> parameter. Require a
        // clean standard TypeScript parse, retaining the module kind.
        SourceType::ts()
            .with_module(source_type.is_module())
            .with_commonjs(source_type.is_commonjs())
    } else {
        return None;
    };
    let ret = parse(retry);
    (!ret.panicked && ret.errors.is_empty()).then_some(ret)
}

fn canonical_js(content: &str, source_type: SourceType) -> Option<String> {
    let allocator = Allocator::default();
    let ret = parse_js(&allocator, content, source_type, content.contains('`'))?;
    let mut code = Codegen::new()
        .with_options(CodegenOptions {
            comments: CommentOptions::disabled(),
            ..CodegenOptions::default()
        })
        .build(&ret.program)
        .code;

    // Oxc normalizes CRLF inside templates and escapes closing script tags.
    // Retain the exact literal chunks, without trivia from interpolations.
    for token in &ret.tokens {
        if matches!(
            token.kind(),
            Kind::NoSubstitutionTemplate
                | Kind::TemplateHead
                | Kind::TemplateMiddle
                | Kind::TemplateTail
        ) {
            let raw = token.span().source_text(content);
            code.push('\0');
            code.push_str(&raw.len().to_string());
            code.push(':');
            code.push_str(raw);
        }
    }
    Some(code)
}

// Some single-line snippets are incomplete labels, typed JSX in a JS file,
// or adjacent statements missing a separator after a block. Only discard a
// trailing comment if Oxc confirms its exact span in a complete fragment.
fn fragment_without_comment(line: &str) -> Option<&str> {
    let (before, text) = line.rsplit_once("//")?;
    if line.contains(['\r', '\n']) || !text.starts_with(char::is_whitespace) {
        return None;
    }
    let allocator = Allocator::default();
    let parse = |source| parse_js(&allocator, source, SourceType::tsx(), false);
    let wrapped;
    let fragment = if before.contains('/') {
        // Validate both sides independently so a slash in an unterminated
        // literal cannot be mistaken for a comment.
        let split = before.rfind('}')? + 1;
        parse(&line[..split])?;
        &line[split..]
    } else if before.trim_end().ends_with(':') {
        wrapped = format!("switch (0) {{ default: {line}\n; }}");
        &wrapped
    } else {
        line
    };
    let parsed = parse(fragment)?;
    let comment = parsed.program.comments.last()?;
    (comment.span.source_text(fragment) == &line[before.len()..]).then_some(before)
}

fn normalize_partial_source(content: &str) -> String {
    let trimmed = content.trim_end();
    fragment_without_comment(trimmed)
        .unwrap_or(trimmed)
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Hash a comment-free representation while retaining literal values and
/// significant indentation. Never use an error-recovered AST for consensus.
pub fn canonical_code_hash(file_path: &str, content: &str) -> String {
    let ext = file_extension(file_path);
    let ext = ext.as_str();
    let canonical = if let Ok(source_type) =
        SourceType::from_path(file_path).or_else(|_| SourceType::from_extension(ext))
    {
        canonical_js(content, source_type).unwrap_or_else(|| normalize_partial_source(content))
    } else {
        canonical_non_js(content, ext)
    };
    fnv1a_64_hex(canonical.as_bytes())
}

/// Normalize gaps outside scalars, retaining indentation on nonempty lines.
/// A block already contains its final line break, including at EOF.
fn canonical_yaml(content: &str) -> String {
    let source = scan_yaml(content);
    let mut ranges = source.verbatim.iter().peekable();
    let mut out = String::with_capacity(content.len());
    let mut end = 0;
    for (i, ch) in source.text.char_indices() {
        if i < end {
            continue;
        }
        let literal = ranges.next_if(|r| r.start == i);
        if literal.is_none() && matches!(ch, ' ' | '\t' | '\r' | '\n') {
            continue;
        }
        let gap = &source.text[end..i];
        if let Some((_, indent)) = gap.rsplit_once('\n') {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            out.push_str(indent);
        } else if out.is_empty() || out.ends_with('\n') {
            out.push_str(gap);
        } else if !gap.is_empty() {
            out.push(' ');
        }
        end = literal.map_or(i + ch.len_utf8(), |r| r.end);
        out.push_str(&source.text[i..end]);
    }
    out
}

fn canonical_non_js(content: &str, ext: &str) -> String {
    if matches!(ext, "yaml" | "yml") {
        return canonical_yaml(content);
    }
    let indent_sensitive = matches!(ext, "py" | "pyi" | "nim");
    let normalize_operators = matches!(ext, "rs" | "py" | "pyi");
    if matches!(ext, "md" | "markdown" | "mdx") {
        return content.replace("\r\n", "\n");
    }
    let style = CommentStyle::for_extension(ext);

    let mut markup = MarkupState::default();
    let mut normalized_lines = Vec::new();
    let mut input = content;
    while !input.is_empty() {
        let mut out = String::new();
        let mut seen_non_ws = false;
        let mut pending_space = false;

        // Only newlines outside literals end a logical line.
        while let Some(ch) = input.chars().next() {
            if ch == '\n' && !markup.in_pre_text() {
                input = &input[1..];
                break;
            }
            if let Some(len) = style.comment_len(input, &content[..content.len() - input.len()]) {
                input = &input[len..];
                if style != CommentStyle::Html {
                    pending_space = seen_non_ws;
                }
                continue;
            }

            if ch.is_whitespace() && !markup.in_pre_text() {
                if indent_sensitive && !seen_non_ws {
                    out.push(ch);
                } else if seen_non_ws {
                    pending_space = true;
                }
                input = &input[ch.len_utf8()..];
                continue;
            }

            if normalize_operators && seen_non_ws {
                // Normalize the edges of an operator, keeping compound tokens
                // such as >>= distinct from adjacent, separate operators.
                const OPERATORS: &str = "=+-*/%<>!&|^";
                if matches!(ch, ')' | ']' | ';' | ',') || out.ends_with(['(', '[']) {
                    pending_space = false;
                } else if matches!(ch, '{' | '}')
                    || out.ends_with(['{', ';', ','])
                    || OPERATORS.contains(ch) != out.ends_with(|c| OPERATORS.contains(c))
                {
                    pending_space = true;
                }
            }
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            seen_non_ws = true;
            let before = &content[..content.len() - input.len()];
            let token = style
                .verbatim_prefix(input, before, &mut markup)
                .or_else(|| {
                    if style == CommentStyle::Html && !markup.in_tag {
                        None
                    } else {
                        literal_prefix(input, Some(ext))
                    }
                })
                .unwrap_or(&input[..ch.len_utf8()]);
            out.push_str(token);
            input = &input[token.len()..];
        }

        if seen_non_ws {
            normalized_lines.push(out);
        }
    }

    normalized_lines.join(if ext == "rs" { " " } else { "\n" })
}

fn fnv1a_64_hex(data: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in data {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn masked_lines(file_path: &str, content: &str) -> Vec<String> {
        strip_comments_preserving_lines(file_path, content)
            .text
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn assert_significant_edit(path: &str, old: &str, new: &str) {
        assert_ne!(
            canonical_code_hash(path, old),
            canonical_code_hash(path, new),
            "{path}: {old:?} -> {new:?}"
        );
        for samples in [vec![], vec![format!("{old}\n").repeat(8)]] {
            let score = score_patch_entropy_for_file(path, &samples, old, new, false).unwrap();
            assert_ne!(score.z_score, 0.0, "{path}: {old:?} -> {new:?}");
        }
    }

    fn assert_comment_edit(path: &str, old: &str, new: &str) {
        assert_eq!(
            canonical_code_hash(path, old),
            canonical_code_hash(path, new),
            "{path}: {old:?} -> {new:?}"
        );
        for samples in [vec![], vec![format!("{old}\n").repeat(8)]] {
            let score = score_patch_entropy_for_file(path, &samples, old, new, false).unwrap();
            assert_eq!(score.curse_level, CurseLevel::Calm, "{path}: {new:?}");
            assert_eq!(score.z_score, 0.0, "{path}: {new:?}");
            assert!(score.suspicious_lines.is_empty());
        }
    }

    #[test]
    fn yaml_block_scalars_keep_hashes_but_ignore_header_comments() {
        for path in ["config.yaml", "config.yml"] {
            for header in [
                "msg: |", "msg: |-", "msg: |+", "msg: |2", "msg: |2-", "msg: |-2", "msg: >",
                "msg: >-", "msg: >+", "msg: >2+", "msg: >+2", "- |", "- >", "|", ">",
            ] {
                let old = format!("{header}\n  one # alpha\n");
                assert_significant_edit(path, &old, &old.replace("alpha", "beta"));
                let annotated = format!("{header} # header comment A\n  one # alpha\n");
                assert_comment_edit(
                    path,
                    &annotated,
                    &annotated.replace("comment A", "comment B"),
                );
                assert_comment_edit(path, &old, &annotated);
            }
        }
    }

    #[test]
    fn yaml_block_indent_and_blank_lines_bound_verbatim_text() {
        for (header, body, rest) in [
            (
                "  msg: |",
                "\n    first\n  \n    # alpha\n",
                "  next: ok # edit",
            ),
            (
                "msg: >",
                "    first\n\t \n    # alpha\n",
                "  # edit\nnext: ok",
            ),
            ("msg: |2-", "    first\n  # alpha\n", " # edit\nnext: ok"),
            ("  - >+2", "\n    # alpha\n      more\n", "  - two # edit"),
            ("- msg: |2", "    # alpha\n", "  next: ok # edit"),
            ("- &msg |2", "  # alpha\n", "- two # edit"),
            ("--- |", "  # alpha\n", "... # edit"),
            ("msg: |", "  # alpha\r\n", "--- # edit\r\nnext: ok"),
        ] {
            let old = format!("{header} # note\r\n{body}{rest}");
            let scanned = strip_comments_preserving_lines("config.yml", &old);
            assert!(scanned.verbatim_text().eq([body]), "{old:?}");
            assert_eq!(scanned.text.len(), old.len());
            assert_significant_edit("config.yml", &old, &old.replace("alpha", "beta"));
            assert_comment_edit("config.yml", &old, &old.replace("edit", "changed"));
        }
        for (old, new) in [
            ("msg: |\n  one  two\n", "msg: |\n  one two\n"),
            ("msg: >\n  a\n\n  b\n", "msg: >\n  a\n  b\n"),
            ("msg: |+\n  a\n   \n  b\n", "msg: |+\n  a\n \n  b\n"),
            ("msg: |2\n   a\n", "msg: |2\n  a\n"),
            ("msg: |\n  a  \n", "msg: |\n  a\n"),
        ] {
            assert_significant_edit("config.yaml", old, new);
        }
    }

    #[test]
    fn yaml_quoted_and_plain_hashes_are_data() {
        for scalar in [
            "'one # alpha'",
            "\"one # alpha\"",
            "'it''s # alpha'",
            "'a\n  # alpha\n  b'",
            "\"a\n  # alpha\n  b\"",
            r#""a \" # alpha \\""#,
            "['it''s # alpha', \"two\"]",
            r#"{"k":"one # alpha"}"#,
            "foo#alpha",
            "word\u{a0}#alpha",
        ] {
            let old = format!("msg: {scalar}\t# edit");
            assert_ne!(
                canonical_code_hash("config.yaml", &old),
                canonical_code_hash("config.yaml", &old.replace("alpha", "beta")),
                "{scalar}"
            );
            assert!(strip_comments_preserving_lines("config.yaml", &old)
                .text
                .contains(scalar));
            assert_comment_edit("config.yaml", &old, &old.replace("edit", "changed"));
        }
        assert_ne!(
            canonical_code_hash("config.yml", "url: https://a.com#x"),
            canonical_code_hash("config.yml", "url: https://a.com#y")
        );
        for old in [
            "# edit\nkey: value",
            "key: value # edit\n  # edit",
            "msg: don't mask the next line # edit\nkey: value # edit",
            "msg: '''quoted''' # edit",
            "msg: text ending in | # edit\n  # edit",
            "msg: plain, | # edit\n  # edit",
            "msg: plain:> # edit\n  # edit",
            "msg: |0 # edit\n  # edit",
            "msg: |2-3 # edit\n  # edit",
            "msg: |#suffix # edit\n  # edit",
            "msg: ok # ignored: |\n  # edit",
        ] {
            assert_comment_edit("config.yml", old, &old.replace("edit", "changed"));
        }
    }

    #[test]
    fn hash_markers_stay_inside_multiline_and_shell_literals() {
        for (path, code) in [
            ("msg.py", "msg = \"\"\"\none # alpha\n\"\"\""),
            ("msg.py", "msg = '''\n# alpha\n'''"),
            ("msg.toml", "msg = \"\"\"\none # alpha\n\"\"\""),
            ("msg.toml", "msg = '''\n# alpha\n'''"),
            ("msg.rs", "let msg = r#\"one\n// # alpha\"#;"),
            ("msg.rs", "let msg = r##\"one \"#\n// # alpha\"##;"),
            ("msg.sh", "echo 'one # alpha'"),
            ("msg.bash", "echo \"one \\\" # alpha\""),
            ("Dockerfile", "RUN echo 'one # alpha'"),
            ("Dockerfile", "RUN echo \"one # alpha\""),
        ] {
            assert_ne!(
                canonical_code_hash(path, code),
                canonical_code_hash(path, &code.replace("alpha", "beta")),
                "{path}: {code:?}"
            );
            assert_eq!(strip_comments_preserving_lines(path, code).text, code);
        }
    }

    #[test]
    fn postgres_dollar_quotes_preserve_comment_markers_and_whitespace() {
        for (old, new) in [
            ("SELECT $$a -- red$$;", "SELECT $$a -- blue$$;"),
            ("SELECT $fn$-- a$fn$;", "SELECT $fn$-- b$fn$;"),
            ("SELECT $é$a -- red$é$;", "SELECT $é$a -- blue$é$;"),
            (
                "SELECT $标签$a -- red$标签$;",
                "SELECT $标签$a -- blue$标签$;",
            ),
            (
                "SELECT $a界_2$/* a */$a界_2$;",
                "SELECT $a界_2$/* b */$a界_2$;",
            ),
            ("SELECT $_v2$/* a */$_v2$;", "SELECT $_v2$/* b */$_v2$;"),
            ("SELECT $$a  b$$;", "SELECT $$a b$$;"),
        ] {
            assert_significant_edit("query.sql", old, new);
        }
        let code = "SELECT $Fn$abc\n$fn$ -- keep\n$$ /* keep */ $Fn$;";
        let annotated = format!("{code} -- ignore");
        let lines = masked_lines("query.sql", &annotated);
        assert_eq!(lines.join("\n").trim_end(), code);
        assert_eq!(
            canonical_code_hash("query.sql", &annotated),
            canonical_code_hash("query.sql", code)
        );
        for expr in [
            "$1",
            "$1, $2",
            "$1$",
            "$2é$",
            "$é\u{a0}$",
            "$\u{80}$",
            "col$tag$",
        ] {
            let query = format!("SELECT {expr} -- ignore");
            assert_eq!(
                masked_lines("query.sql", &query)[0].trim_end(),
                format!("SELECT {expr}")
            );
            assert_eq!(
                canonical_code_hash("query.sql", &query),
                canonical_code_hash("query.sql", &query.replace("ignore", "edited"))
            );
        }
    }

    #[test]
    fn preformatted_comments_do_not_split_text_or_whitespace() {
        let path = "page.html";
        for (original, annotated) in [
            ("<pre>a  b</pre>", "<pre>a <!-- </pre> --> b</pre>"),
            ("<pre>word</pre>", "<pre>wo<!-- α --><!-- β -->rd</pre>"),
            ("<pre>a  b</pre>", "<pre>a <!-- one\r\ntwo --> b</pre>"),
        ] {
            assert_eq!(
                canonical_code_hash(path, original),
                canonical_code_hash(path, annotated)
            );
            let score =
                score_patch_entropy_for_file(path, &[], original, annotated, false).unwrap();
            assert_eq!(score.curse_level, CurseLevel::Calm);
            assert_eq!(score.z_score, 0.0);
            assert!(score.suspicious_lines.is_empty());
        }
        let scanned =
            strip_comments_preserving_lines(path, "<!-- α\r\nβ --><pre>a <!-- </pre> --> b</pre>");
        assert_eq!(scanned.text, "\r\n<pre>a  b</pre>");
        assert!(scanned.verbatim_text().eq(["a  b"]));
    }

    #[tokio::test]
    async fn preformatted_comment_insertion_is_calm_in_review_and_arena() {
        use crate::services::review_service::{
            analyze_markdown_response, process_markdown_changes,
        };
        use crate::types::ChangeOperation;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let original = "<pre>a  b</pre>\n";
        std::fs::write(dir.path().join("page.html"), original).unwrap();
        let diff = "--- a/page.html\n+++ b/page.html\n@@ -1 +1 @@\n-<pre>a  b</pre>\n+<pre>a <!-- </pre> --> b</pre>";
        let review = process_markdown_changes(diff, root).await.unwrap();
        let arena = analyze_markdown_response(diff, root).await.unwrap();
        assert!(arena.errors.is_empty());
        assert_eq!(arena.operations, review);
        let [ChangeOperation::Modify {
            match_info: Some(info),
            ..
        }] = &review[..]
        else {
            panic!("missing telemetry: {review:?}");
        };
        assert_eq!(
            info.canonical_hash,
            Some(canonical_code_hash("page.html", original))
        );
        let score = info.entropy.as_ref().unwrap();
        assert_eq!(score.curse_level, CurseLevel::Calm);
        assert_eq!(score.z_score, 0.0);
    }

    #[test]
    fn preformatted_text_ignores_end_tags_in_comments_and_attributes() {
        for middle in [
            "<!-- </pre> -->",
            r#"<span title="</pre>">inner</span>"#,
            "<span title='> </pre>'>inner</span>",
            "<PRE>inner</Pre>",
            "<textarea><!-- </pre> --></textarea>",
        ] {
            let old = format!("<pre>a{middle}  b</pre>");
            assert_significant_edit("page.html", &old, &old.replace("  b", " b"));
        }
        assert_significant_edit(
            "page.html",
            "<pre>a  <!-- </pre> -->  b</pre>",
            "<pre>a <!-- </pre> -->  b</pre>",
        );
        for comment in ["two", "longer </pre> comment", "multiple\nlines"] {
            let old = "<pre>a<!-- one --> b</pre>";
            let new = format!("<pre>a<!-- {comment} --> b</pre>");
            assert_eq!(
                canonical_code_hash("page.html", old),
                canonical_code_hash("page.html", &new)
            );
            let score = score_patch_entropy_for_file("page.html", &[], old, &new, false).unwrap();
            assert_eq!(score.curse_level, CurseLevel::Calm);
            assert_eq!(score.z_score, 0.0);
        }
    }

    #[test]
    fn markup_preserves_preformatted_spaces_and_newlines() {
        for ext in ["html", "htm", "xml", "svg", "vue", "svelte"] {
            let path = format!("page.{ext}");
            for (old, new) in [
                ("<pre>a  b</pre>", "<pre>a b</pre>"),
                ("<pre>a\n  b</pre>", "<pre>a\nb</pre>"),
                ("<pre>a\nb</pre>", "<pre>a b</pre>"),
                ("<pre>a\n\nb</pre>", "<pre>a\nb</pre>"),
                ("<pre>\n  \n</pre>", "<pre>\n\n</pre>"),
                ("<PRE title='>'>a   b</Pre>", "<PRE title='>'>a b</Pre>"),
                (
                    "<TextArea rows='2'>a  b</textarea>",
                    "<TextArea rows='2'>a b</textarea>",
                ),
            ] {
                assert_significant_edit(&path, old, new);
            }
        }
    }

    #[test]
    fn markup_raw_text_keeps_comment_openers_but_outside_comments_are_calm() {
        for code in [
            r#"<script>const s = "<!-- red";</SCRIPT>"#,
            r#"<Style>.a::after { content: "<!-- red -->" }</style>"#,
            "<textarea><!-- red --></textarea>",
        ] {
            assert_significant_edit("page.html", code, &code.replace("red", "blue"));
            let old = format!("<p>don't</p>{code}<!-- note -->");
            let new = old.replace("note", "different note");
            assert_eq!(
                canonical_code_hash("page.html", &old),
                canonical_code_hash("page.html", &new)
            );
            let score = score_patch_entropy_for_file("page.html", &[], &old, &new, false).unwrap();
            assert_eq!(score.curse_level, CurseLevel::Calm);
            assert_eq!(score.z_score, 0.0);
        }
    }

    fn classify_pure_comment_lines(lines: &[&str]) -> Vec<bool> {
        masked_lines("", &lines.join("\n"))
            .iter()
            .map(|line| line.trim().is_empty())
            .collect()
    }

    #[test]
    fn css_html_and_sql_comment_edits_are_calm() {
        for (path, line) in [
            (
                "site.css",
                ".card { color: #fff; /* note\nbefore */ margin: 1em; }",
            ),
            (
                "index.html",
                r#"<a href="https://site/#link" title="<!-- text -->">don't</a><!-- before -->"#,
            ),
            (
                "query.sql",
                "SELECT 'it''s -- text', col FROM items /* before */ WHERE id = 1; --before",
            ),
        ] {
            let original = format!("{line}\n").repeat(6);
            let modified = original.replace("before", "unusual vocabulary after the change");
            let score =
                score_patch_entropy_for_file(path, &[], &original, &modified, false).unwrap();
            assert!(score.baseline_bits > 0.0, "{path}");
            assert_eq!(score.curse_level, CurseLevel::Calm, "{path}");
            assert_eq!(score.z_score, 0.0, "{path}");
            assert!(score.suspicious_lines.is_empty(), "{path}");
        }
    }

    #[test]
    fn python_floor_division_changes_are_scored_with_hash_only_comments() {
        let original = "x = a // 2\n";
        let modified = "x = a // 3\n";
        let sibling = "left = value + offset\nright = value - offset\n".repeat(6);
        let annotated = sibling.replace("offset", "offset # training comment");
        let score = |sample| {
            score_patch_entropy_for_file("math.py", &[sample], original, modified, false).unwrap()
        };
        let result = score(sibling);
        assert_ne!(result.z_score, 0.0);
        assert_eq!(result, score(annotated));
    }

    #[test]
    fn only_language_specific_comments_are_masked() {
        for (paths, code, comment) in [
            (
                "c h cpp cc hpp go java swift kt cs dart zig proto",
                "#define X --i",
                "/* note */ // end",
            ),
            (
                "rs",
                r##"fn f<'a>(s: &'a str) { let c = '"'; let s = r#"// /*"#; }"##,
                "/* outer /* inner */ end */ // note",
            ),
            (
                "css",
                "a { color: #fff; background: url(https://site); }",
                "/* note */",
            ),
            ("scss less", ".x { color: #fff; }", "/* note */ // end"),
            (
                "html htm xml svg vue svelte",
                r#"<p title="<!-- text -->">https://site/#id -- words</p>"#,
                "<!-- note -->",
            ),
            (
                "sql",
                "SELECT 'it''s -- text /* data */', #x // 2;",
                "/* note */ --end",
            ),
            ("lua hs", "x = a // 2 /* data */ #x", "--note"),
            (
                "py pyi sh bash zsh yml yaml toml rb pl",
                "s = 'a#b' + \"#\" + '''a'#b''' + \"\"\"a\"#b\"\"\" // 2 -- x",
                "# note",
            ),
            (
                "json md txt",
                "# heading -- text // text /* data */ <!-- data -->",
                "",
            ),
        ] {
            for ext in paths.split_whitespace() {
                let input = format!("{code} {comment}");
                let lines = masked_lines(&format!("file.{ext}"), &input);
                assert_eq!(lines[0].trim_end(), code, "{ext}");
                if CommentStyle::for_extension(ext) == CommentStyle::Html {
                    assert_eq!(lines[0], format!("{code} "), "{ext}");
                } else {
                    assert_eq!(lines[0].len(), input.len(), "{ext}");
                }
            }
        }
    }

    #[test]
    fn js_comment_spans_keep_regexes_and_fallback_preserves_other_markers() {
        for path in [
            "a.js", "a.mjs", "a.cjs", "a.jsx", "a.ts", "a.mts", "a.cts", "a.tsx",
        ] {
            for code in [
                r"if (ok) /api\//.test(s) && save();",
                "const broken = #field --x <!-- text",
            ] {
                let input = format!("{code} /* block */ // note");
                assert_eq!(masked_lines(path, &input)[0].trim_end(), code, "{path}");
            }
        }
    }

    #[test]
    fn canonical_hash_keeps_regex_and_following_code_in_cases_and_labels() {
        for path in [
            "a.js", "a.jsx", "a.mjs", "a.cjs", "a.ts", "a.tsx", "a.mts", "a.cts",
        ] {
            for source in [
                r"switch(x){case 1: { work(); } /api\//.test(s) && save(); }",
                r"retry: { work(); } /api\//.test(s) && save();",
            ] {
                let hash = canonical_code_hash(path, source);
                assert_ne!(
                    hash,
                    canonical_code_hash(path, &source.replace("save", "discard")),
                    "{path}"
                );
                assert_eq!(
                    hash,
                    canonical_code_hash(path, &format!("/* note */\n{source} // note")),
                    "{path}"
                );
            }
        }
    }

    #[test]
    fn canonical_hash_preserves_types_generics_and_decorators() {
        for path in ["a.ts", "a.tsx", "a.mts", "a.cts"] {
            let source = "const x: number = 1;";
            let generated = canonical_js(source, SourceType::from_path(path).unwrap()).unwrap();
            assert!(generated.contains(": number"), "{path}: {generated}");
            assert_ne!(
                canonical_code_hash(path, source),
                canonical_code_hash(path, "const x: string = 1;")
            );
            assert_ne!(
                canonical_code_hash(path, "@one class C {}"),
                canonical_code_hash(path, "@two class C {}")
            );
        }
        for path in ["a.ts", "a.mts", "a.cts"] {
            assert_eq!(
                canonical_code_hash(path, "const f=<T>(x: T)=>x;"),
                canonical_code_hash(path, "/* note */ const f = <T>(x: T) => x;"),
                "{path}"
            );
        }
    }

    #[test]
    fn canonical_hash_ignores_formatting_and_comment_style() {
        for (path, first, second) in [
            ("a.js", "let a=1; // first", "/*! second */\n  let a = 1;"),
            (
                "a.ts",
                "const a:number=1; // first",
                "/** second */\n const a: number = 1;",
            ),
            (
                "a.tsx",
                "const a=<div>https://a.test</div>; // first",
                "/* second */\n  const a = <div>https://a.test</div>;",
            ),
            (
                "a.rs",
                "fn f(){let a=1;}\n// first",
                "fn f() {\n  let   a = /* outer\n/* inner */ second */ 1;\n}",
            ),
            ("a.py", "a=1   # first", "# second\na  =  1\n"),
            (
                "a.sql",
                "SELECT '-- literal'; -- first",
                "/* second */ SELECT '-- literal';",
            ),
            (
                "a.css",
                "a { color: #fff; } /* first */",
                "/* second */ a { color: #fff; }",
            ),
            (
                "a.html",
                "<!-- first --> <p>https://a</p>",
                "<p>https://a</p> <!-- second -->",
            ),
        ] {
            assert_eq!(
                canonical_code_hash(path, first),
                canonical_code_hash(path, second),
                "{path}"
            );
        }
        for path in ["a.js", "a.mjs", "a.cjs", "a.jsx", "a.tsx"] {
            let source = "const view=<div>https://a.test</div>;";
            let hash = canonical_code_hash(path, source);
            assert_eq!(
                hash,
                canonical_code_hash(path, &format!("// note\n{source}")),
                "{path}"
            );
            assert_ne!(
                hash,
                canonical_code_hash(path, &source.replace("a.test", "b.test")),
                "{path}"
            );
        }
    }

    #[test]
    fn invalid_js_preserves_ambiguous_slashes_and_discards_only_surface_whitespace() {
        for source in [
            r"if (ok) /api\//.test(s) && save(",
            r"const broken = (value / divisor // save",
            "const node = <div>https://save",
            "const msg = `unfinished // save",
        ] {
            let hash = canonical_code_hash("a.tsx", source);
            assert_ne!(
                hash,
                canonical_code_hash("a.tsx", &source.replace("save", "discard"))
            );
            assert_eq!(
                hash,
                canonical_code_hash("a.tsx", &format!("\r\n{source}  \r\n\n"))
            );
        }
    }

    #[test]
    fn non_js_markers_are_only_comments_in_the_right_language() {
        for (path, source) in [
            ("a.md", "# Heading\n[link](https://red.test)"),
            ("a.json", r#"{"url":"https://red.test/* */"}"#),
            ("a.css", "a { background: url(https://red.test); }"),
            ("a.html", "<p>https://red.test</p>"),
            ("a.sql", "SELECT '/* red */';"),
            ("a.py", "result = x // red"),
            ("a.rs", r##"let raw = br#"/* red */"#; let ch = b'/';"##),
            ("a.rs", "/* outer /* nested */ tail */ let red = 1;"),
        ] {
            assert_ne!(
                canonical_code_hash(path, source),
                canonical_code_hash(path, &source.replace("red", "blue")),
                "{path}"
            );
        }
    }

    #[test]
    fn test_canonical_hash_collapses_comments_and_whitespace() {
        let a = "export function add(a: number, b: number) {\n  // sum two values\n  return a + b;\n}\n";
        let b = "export function add(a: number, b: number) {\n    /* compute sum */\n    return   a + b;\n}\n";
        let c = "export function add(a: number, b: number) {\n  return a - b;\n}\n";
        assert_eq!(
            canonical_code_hash("src/math.ts", a),
            canonical_code_hash("src/math.ts", b)
        );
        assert_ne!(
            canonical_code_hash("src/math.ts", a),
            canonical_code_hash("src/math.ts", c)
        );
    }

    #[test]
    fn test_canonical_hash_preserves_python_indentation() {
        let a = "def f(x):\n    if x:\n        return 1\n    return 2\n";
        let b = "def f(x):\n    if x:\n        return 1\n        return 2\n";
        assert_ne!(
            canonical_code_hash("app.py", a),
            canonical_code_hash("app.py", b)
        );
    }

    #[test]
    fn test_canonical_hash_preserves_string_literals() {
        let a = "const msg = \"hello   /* keep */   world\";\n";
        let b = "const msg = \"hello /* keep */ world\";\n";
        assert_ne!(
            canonical_code_hash("src/msg.ts", a),
            canonical_code_hash("src/msg.ts", b)
        );
    }

    #[test]
    fn test_canonical_hash_preserves_multiline_templates() {
        for (a, b) in [
            (
                "const s = `hello\n// red\n`;",
                "const s = `hello\n// blue\n`;",
            ),
            ("`hello\n/* a */\n`", "`hello\n/* b */\n`"),
            ("`\\` ${x}\n// red`", "`\\` ${x}\n// blue`"),
            ("`a\n\nb`", "`a\nb`"),
            ("`a\n  b `", "`a\n b`"),
            ("`a\r\nb`", "`a\nb`"),
        ] {
            assert_ne!(
                canonical_code_hash("msg.ts", a),
                canonical_code_hash("msg.ts", b),
                "{a:?} vs {b:?}"
            );
        }
    }

    #[test]
    fn test_canonical_hash_preserves_nested_templates() {
        for code in [
            "const s = `outer ${`inner\n// red`} tail`;",
            "const s = `outer ${`middle ${ { a: `// red` } }`}`;",
            "const s = `outer ${ { a: `inner` } }\n// red`;",
            r"const s = `outer ${`inner \` \${ // red`} tail`;",
        ] {
            assert_ne!(
                canonical_code_hash("msg.ts", code),
                canonical_code_hash("msg.ts", &code.replace("red", "blue")),
                "{code}"
            );
        }
    }

    #[test]
    fn test_canonical_hash_preserves_regex_literals() {
        for (a, b) in [
            (r"const r = /foo\/bar/g;", r"const r = /foo\/baz/g;"),
            (
                r"const n = /foo\/bar//red/2;",
                r"const n = /foo\/bar//blue/2;",
            ),
            (
                r"const r = /https?:\/\/red/;",
                r"const r = /https?:\/\/blue/;",
            ),
            (
                r"return /foo\//gi.test(red);",
                r"return /foo\//gi.test(blue);",
            ),
            (r"const r = /[\]//]red/;", r"const r = /[\]//]blue/;"),
            (r"const r = /a  b/;", r"const r = /a b/;"),
            (
                r"`${/}/.test(x) /* red */ + red}`",
                r"`${/}/.test(x) /* red */ + blue}`",
            ),
        ] {
            for path in ["msg.js", "msg.ts"] {
                assert_ne!(
                    canonical_code_hash(path, a),
                    canonical_code_hash(path, b),
                    "{a}"
                );
            }
        }
    }

    #[test]
    fn canonical_hash_preserves_regex_after_control_flow_and_blocks() {
        for prefix in [
            "if (ok)",
            "while (ready(check(x)))",
            "for (const s of items)",
            "with (scope)",
            "if /* guard */ ((ok)) /* body */",
            "{ ok(); }",
            "if (ok) { if (check()) { go(); } }",
            "if (ok) {} else {}",
            "try {} finally {}",
            "function f() { return {}; }",
            "const f = () => {}",
        ] {
            for path in ["test.js", "test.ts", "test.jsx", "test.tsx"] {
                let code = format!(r"{prefix} /api\//.test(s) && save();");
                assert_ne!(
                    canonical_code_hash(path, &code),
                    canonical_code_hash(path, &code.replace("save", "discard")),
                    "{code}"
                );
                assert_eq!(
                    canonical_code_hash(path, &code),
                    canonical_code_hash(path, &format!("{code} // ignored")),
                    "{code}"
                );
            }
        }
    }

    #[test]
    fn canonical_hash_preserves_spread_regex_and_nested_interpolations() {
        for code in [
            r"const xs = [.../api\//]; save();",
            r"const xs = [.../[\]//]api\//gimsuy]; save();",
            r"const x = `outer ${(() => { if (ok) /api\//.test(s) && save(); })()} tail`;",
            r"const x = `outer ${{key: `inner ${[.../api\//]}`}} // save`;",
            r"const node = <p>{items.map(x => { if (x) /api\//.test(s) && save(); })}</p>;",
        ] {
            assert_ne!(
                canonical_code_hash("msg.tsx", code),
                canonical_code_hash("msg.tsx", &code.replace("save", "discard")),
                "{code}"
            );
        }
    }

    #[test]
    fn canonical_hash_strips_comments_after_division() {
        for expr in [
            "(a + b)",
            "sum(a, b)",
            "obj.if(ok)",
            "obj.while(x)",
            "obj.return",
            "{}",
            "{a: {b: 1}}",
            "`value ${a}`",
            "`value ${{a: 1} / 2 /* comment */}`",
        ] {
            let code = format!("const n = {expr} / 2 // comment");
            assert_eq!(
                canonical_code_hash("msg.ts", &code),
                canonical_code_hash("msg.ts", &code.replace("comment", "other")),
                "{code}"
            );
        }
    }

    #[test]
    fn test_canonical_hash_preserves_export_default_regex_flags() {
        for path in ["msg.js", "msg.ts", "msg.jsx", "msg.tsx"] {
            assert_ne!(
                canonical_code_hash(path, r"export default /api\//i;"),
                canonical_code_hash(path, r"export default /api\//g;")
            );
        }
        for flag in ["i", "g", "m", "s", "u", "v", "y", "d"] {
            let re = format!(r"/api\//{flag}");
            let code = canonical_js(&format!("{re};"), SourceType::ts()).unwrap();
            assert_eq!(code.trim(), format!("{re};"));
        }
    }

    #[test]
    fn test_canonical_hash_preserves_jsx_text_urls() {
        for path in ["msg.jsx", "msg.tsx"] {
            for code in [
                "const x = <div>https://red.example/v1</div>;",
                r#"const x = <a href="https://a">https://red</a>;"#,
                "const x = <p>Visit http://red.test</p>;",
                "const x = <><b />{name}<span>custom+v1://red</span></>;",
                "const x = <div>plain // red</div>;",
            ] {
                assert_ne!(
                    canonical_code_hash(path, code),
                    canonical_code_hash(path, &code.replace("red", "blue")),
                    "{code}"
                );
            }
            for code in [
                "const x = <div>https://example.org</div>; // red",
                "const x = <div>{/* red */}<span>{value // red\n}</span></div>;",
                "const f = <T,>(x: T) => x; // red",
                "const x = value > 1; // red",
            ] {
                assert_eq!(
                    canonical_code_hash(path, code),
                    canonical_code_hash(path, &code.replace("red", "blue")),
                    "{code}"
                );
            }
        }
    }

    #[test]
    fn test_canonical_hash_distinguishes_urls_and_js_comments() {
        for path in ["msg.js", "msg.ts", "msg.jsx", "msg.tsx"] {
            for scheme in ["http", "HTTPS", "ws", "wss", "ftp", "file", "t3-thread"] {
                let url = |host| canonical_code_hash(path, &format!("{scheme}://{host}.test"));
                assert_ne!(url("red"), url("blue"), "{scheme}");
            }
            for code in [
                "case 1:// red",
                "const x = 1; // red",
                "a: // red",
                "x:// red",
            ] {
                assert_eq!(
                    canonical_code_hash(path, code),
                    canonical_code_hash(path, &code.replace("red", "blue")),
                    "{code}"
                );
            }
        }
    }

    #[test]
    fn test_canonical_hash_ignores_js_comments_in_code_and_interpolations() {
        for code in [
            "const x = 1; // red",
            "`${1 /* red */}`",
            "`${ { a: `inner` } /* red */ } tail`",
            "`${1 // red\n + 2}`",
            r"`${/}/.test(x) /* red */}`",
            "const n = total++ / 2 /* red */ + 1;",
            "const n = total / 2 /* red */ + 1;",
            "const n = total / 2 // red",
            r"const r = /foo\//gi; // red",
        ] {
            assert_eq!(
                canonical_code_hash("msg.ts", code),
                canonical_code_hash("msg.ts", &code.replace("red", "blue")),
                "{code}"
            );
        }
    }

    #[test]
    fn test_canonical_hash_preserves_triple_quoted_literals() {
        for (path, delimiter, marker) in [
            ("msg.py", "\"\"\"", "#"),
            ("msg.py", "'''", "#"),
            ("Msg.scala", "\"\"\"", "//"),
            ("Msg.kt", "\"\"\"", "//"),
            ("Msg.java", "\"\"\"", "//"),
        ] {
            let hash = |color| {
                canonical_code_hash(path, &format!("{delimiter}\n{marker} {color}\n{delimiter}"))
            };
            assert_ne!(hash("red"), hash("blue"), "{path} {delimiter}");
        }
    }

    #[test]
    fn test_canonical_hash_preserves_rust_multiline_literals() {
        for literal in [
            "\"hello\\\"\n// red\n\"",
            "r\"hello\n// red\n\"",
            "r#\"hello \"\n// red\n\"#",
            "r##\"hello \"#\n/* red */\n\"##",
        ] {
            let code = format!("let s = {literal};");
            assert_ne!(
                canonical_code_hash("main.rs", &code),
                canonical_code_hash("main.rs", &code.replace("red", "blue"))
            );
            assert_eq!(
                canonical_code_hash("main.rs", &format!("{code} // comment")),
                fnv1a_64_hex(code.as_bytes())
            );
        }
    }

    #[test]
    fn test_canonical_hash_ignores_comments_outside_literals() {
        for (path, code) in [
            ("msg.ts", "// red\nconst s = `hello\n`; // red"),
            ("msg.ts", "/* red\n` */ const s = `hello`; /* red */"),
            ("msg.rs", "fn f<'a>(s: &'a str) {} // red"),
            ("msg.py", "s = '''\n# data\n''' # red"),
            ("msg.yaml", "s: '# data' # red"),
            ("msg.sh", "s='# data' # red"),
            ("msg.toml", "s = \"# data\" # red"),
        ] {
            assert_eq!(
                canonical_code_hash(path, code),
                canonical_code_hash(path, &code.replace("red", "blue")),
                "{path}"
            );
        }
    }

    #[test]
    fn test_entropy_meter_flags_alien_code_higher_than_idiomatic() {
        let corpus = r#"
export function loadUser(id: string): User {
  const user = cache.get(id);
  if (!user) return defaultUser(id);
  return user;
}
export function saveUser(id: string, user: User): void {
  cache.set(id, user);
}
export function deleteUser(id: string): void {
  cache.delete(id);
}
"#;
        let idiomatic = format!(
            "{}\nexport function hasUser(id: string): boolean {{\n  const user = cache.get(id);\n  return !!user;\n}}\n",
            corpus
        );
        let alien = format!(
            "{}\nexport function zqxjFlorb(alphaQux: Ξ99): Nevermore {{\n  return __eldritch_transmute_9918(alphaQux ^ 0xDEADBEEF);\n}}\n",
            corpus
        );

        let e_ok = score_patch_entropy(&[], corpus, &idiomatic, false).unwrap();
        let e_alien = score_patch_entropy(&[], corpus, &alien, false).unwrap();
        assert!(
            e_alien.mean_bits > e_ok.mean_bits,
            "expected alien code ({}) to have higher bits than idiomatic ({})",
            e_alien.mean_bits,
            e_ok.mean_bits
        );
    }

    const TOKEN_ESTIMATOR_ORIGINAL: &str = r#"/**
 * Code + CJK BPE-calibrated token estimator (mirrors Rust `estimate_tokens_smart`).
 * Far more accurate than naive `text.length / 4` for dense code punctuation and CJK text.
 */
export const estimateTokens = (text: string): number => {
  if (!text) return 0;

  let tokens = 0;
  let inWord = false;
  let wordLen = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isAsciiWord =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      code === 95; // _

    if (isAsciiWord) {
      if (!inWord) {
        inWord = true;
        wordLen = 1;
      } else {
        wordLen++;
      }
    } else {
      if (inWord) {
        tokens += Math.max(1, Math.ceil(wordLen / 5));
        inWord = false;
        wordLen = 0;
      }

      if (code === 10) {
        tokens += 0.35;
      } else if (code === 32 || code === 9 || code === 13) {
        // Spaces/tabs usually merge into adjacent BPE tokens
      } else if (code >= 0x2e80) {
        // CJK / fullwidth chars average ~0.9 tokens in modern BPE tokenizers
        tokens += 0.9;
      } else {
        // Code punctuation / symbols
        tokens += 0.55;
      }
    }
  }

  if (inWord) {
    tokens += Math.max(1, Math.ceil(wordLen / 5));
  }

  return Math.ceil(tokens);
};

export interface BudgetPreset {
  id: string;
  label: string;
  limit: number;
  sweetSpot: number;
}

export const CONTEXT_BUDGET_PRESETS: BudgetPreset[] = [
  { id: 'snipe', label: '32k Sniper', limit: 32_000, sweetSpot: 18_000 },
  { id: 'focus', label: '64k Focus', limit: 64_000, sweetSpot: 36_000 },
  { id: 'deep', label: '128k Grimoire', limit: 128_000, sweetSpot: 64_000 },
  { id: 'titan', label: '200k Titan', limit: 200_000, sweetSpot: 96_000 },
];

/**
 * Formats a token count for display, using 'k' for thousands.
 */
export const formatTokenCount = (tokens: number): string => {
  if (tokens < 1000) {
    return tokens.toLocaleString();
  }
  const thousands = tokens / 1000;
  return `${parseFloat(thousands.toFixed(1))}k`;
};
"#;

    #[test]
    fn test_is_pure_comment_line_classification() {
        for comment in [
            "",
            "   \t ",
            "// line comment",
            "  /// rust doc comment",
            "//! inner rust doc",
            "/* block start",
            "/** jsdoc start */",
            " * Negative, NaN, and Infinity inputs are clamped to 0.",
            " *",
            " */",
            "*** banner ***",
            "# python comment",
            "#!/usr/bin/env python3",
            "# if python comment with space",
            "-- sql comment",
            "--- lua doc",
            "--",
        ] {
            assert!(
                is_pure_comment_line(comment),
                "expected comment line: {:?}",
                comment
            );
        }

        for code in [
            "const safe = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;",
            "#[derive(Debug, Clone)]",
            "#![allow(dead_code)]",
            "#include <stdio.h>",
            "#define MAX_TOKENS 1000",
            "#if defined(DEBUG)",
            "#ifdef UNIX",
            "#endif",
            "#pragma once",
            "*ptr = 42;",
            "**kwargs,",
            "--count;",
            "return tokens.toLocaleString(); // trailing comment on code",
        ] {
            assert!(
                !is_pure_comment_line(code),
                "expected code line, not pure comment: {:?}",
                code
            );
        }
    }

    const EVO_RUST: &str = r##"fn parse_heading(content: &str) -> Option<String> {
    let mut lines = content.lines();
    let mut heading = None;
    for line in lines.by_ref() {
        let trimmed = line.trim();
        if let Some(h) = trimmed.strip_prefix("# ") {
            heading = Some(h.trim().to_string());
            break;
        }
    }
    heading
}
"##;

    #[test]
    fn rust_trailing_inline_and_multiline_comments_are_calm() {
        let line = "let trimmed = line.trim();";
        for edit in [
            "let trimmed = line.trim(); // prose with very unusual vocabulary",
            "let trimmed = line.trim(); /* multi\nline\ncomment */",
            "let trimmed = line./* inline */trim();",
            "let trimmed = /* nested\n/* inner */\nend */ line.trim();",
            "/* new\nunstarred /* nested */ text\n*/\nlet trimmed = line.trim();",
        ] {
            let modified = EVO_RUST.replace(line, edit);
            let score = score_patch_entropy(&[], EVO_RUST, &modified, false).unwrap();
            assert!(score.baseline_bits > 0.0);
            assert_eq!(score.curse_level, CurseLevel::Calm, "{edit}");
            assert_eq!(score.z_score, 0.0, "{edit}");
            assert!(score.suspicious_lines.is_empty());
        }
    }

    #[test]
    fn comments_in_training_files_and_real_edits_do_not_change_entropy() {
        let sibling = "fn clean(s: &str) -> &str { s.trim() }";
        let added = "    let mut lines = content.trim().lines();";
        let expected = score_patch_entropy(
            &[sibling.to_owned()],
            EVO_RUST,
            &format!("{EVO_RUST}{added}"),
            false,
        )
        .unwrap();
        let annotated = EVO_RUST.replace("line.trim();", "line.trim(); // α β unusual prose");
        let actual = score_patch_entropy(
            &[format!("{sibling} /* unmodelled\nprose */")],
            &annotated,
            &format!("{annotated}{added} // completely different words"),
            false,
        )
        .unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn masked_lines_retain_literals_directives_and_physical_positions() {
        for code in [
            r##"let raw = br#"https://a.test/*data*/"#; let c = b'#';"##,
            r#"let c = '"'; let quote = '\'';"#,
            "#[derive(Clone)]",
            "#![allow(dead_code)]",
            "#include <stdio.h>",
            "#define MAX_COUNT 10",
            "#if defined(UNIX)",
            "#endif",
            "--count;",
            r#"const url = "https://a.test/*data*/";"#,
            "const s = `outer ${`inner // text`} /* data */`;",
            "const node = <div>https://a.test</div>;",
            "class Record { #value = 1; read() { return this.#value; } }",
            r"if (ok) /api\//.test(s) && save();",
        ] {
            let input = format!("{code} // removed");
            let lines = masked_lines("", &input);
            assert_eq!(masked_lines("", code), [code]);
            assert_eq!(lines[0].trim_end(), code);
            assert_eq!(lines[0].len(), input.len());
        }
        let lifetime = "let s: &'a str = value;";
        let sample = format!("{lifetime} // don't keep this");
        assert_eq!(masked_lines("", &sample)[0].trim_end(), lifetime);
        let input = "fn f() { /* αβ\r\n/* nested */ words\r\n*/ run(); }\r\nx = '#' # note\r\nSELECT '--'; -- note";
        let lines = masked_lines("", input);
        assert_eq!(
            lines.iter().map(|s| s.trim()).collect::<Vec<_>>(),
            ["fn f() {", "", "run(); }", "x = '#'", "SELECT '--';"]
        );
        assert!(lines
            .iter()
            .map(String::len)
            .eq(input.lines().map(str::len)));
    }

    #[test]
    fn suspicious_code_after_a_block_keeps_its_original_line_number() {
        let code = "const _0xff = foreignAlien(zzzzz ^ 0xDEADBEEF) ?? (quux >>> 17);";
        let modified = format!("{TOKEN_ESTIMATOR_ORIGINAL}/* note\nmore\n*/\n{code} // ignored");
        let score = score_patch_entropy(&[], TOKEN_ESTIMATOR_ORIGINAL, &modified, false).unwrap();
        let flagged = score.suspicious_lines.first().unwrap();
        assert_eq!(flagged.line_number, modified.lines().count());
        assert_eq!(flagged.preview, code);
    }

    #[test]
    fn test_pure_comment_and_whitespace_patch_returns_calm() {
        let comment_only = TOKEN_ESTIMATOR_ORIGINAL.replace(
            " * Formats a token count for display, using 'k' for thousands.\n */",
            " * Formats a token count for display, using 'k' for thousands.\n * Negative, NaN, and Infinity inputs are clamped to 0.\n // Extra note\n */",
        );
        let telem = score_patch_entropy(&[], TOKEN_ESTIMATOR_ORIGINAL, &comment_only, false)
            .expect("comment-only patch should return Calm telemetry");
        assert_eq!(telem.curse_level, CurseLevel::Calm);
        assert_eq!(telem.z_score, 0.0);
        assert!(telem.suspicious_lines.is_empty());

        let ws_only = format!("{}\n\n   \n", TOKEN_ESTIMATOR_ORIGINAL);
        let ws_telem = score_patch_entropy(&[], TOKEN_ESTIMATOR_ORIGINAL, &ws_only, false)
            .expect("whitespace-only patch should return Calm telemetry");
        assert_eq!(ws_telem.curse_level, CurseLevel::Calm);
        assert_eq!(ws_telem.z_score, 0.0);
    }

    #[test]
    fn block_comments_track_nesting_and_code_on_delimiter_lines() {
        let lines = [
            "start(); /* outer",
            "plain text",
            "/* nested */ still inside",
            "more /* nested",
            "comment **/",
            "*/ end();",
            "  /* first */ /* second */  // note",
            "  /* note */ run();",
            "  /* note */",
            "  *ptr = 3;",
        ];
        assert_eq!(
            classify_pure_comment_lines(&lines),
            [false, true, true, true, true, false, true, false, true, false]
        );
    }

    #[test]
    fn block_markers_inside_literals_and_line_comments_do_not_leak() {
        let lines = [
            r#"let a = "escaped \" /*";"#,
            r#"let c = '\''; let s = "/*";"#,
            r#"let q = '"'; // /*"#,
            r###"let raw = br##"first "# /*"###,
            r"// /* still a literal",
            r###""##;"###,
            r#"let multi = "first"#,
            "/* second",
            r#"last";"#,
            "const js = '/*';",
            "fn f<'a>(v: &'a str) {}",
            "run();",
            "// /*",
            "/* an actual comment",
            "plain text",
            "*/",
            "run();",
        ];
        assert_eq!(
            classify_pure_comment_lines(&lines),
            [
                false, false, false, false, false, false, false, false, false, false, false, false,
                true, true, true, true, false
            ]
        );
    }

    #[test]
    fn comment_only_edits_are_calm_without_a_trainable_baseline() {
        for (old, new) in [
            ("", "/*\nplain text\n*/"),
            ("fn f() {}", "  fn f() {}\n  \n"),
            ("/*\nbefore\n*/", "/*\nafter\n*/"),
        ] {
            let result = score_patch_entropy(&[], old, new, false).unwrap();
            assert_eq!(result.curse_level, CurseLevel::Calm);
            assert_eq!(result.z_score, 0.0);
        }
    }

    #[test]
    fn unstarred_block_comment_is_calm_and_excluded_from_training() {
        let original = "fn inc(x: i32) -> i32 { x + 1 }\nfn dec(x: i32) -> i32 { x - 1 }\nfn twice(x: i32) -> i32 { x * 2 }\n";
        let comment = "/*\n plain text without leading star\n*/\n";
        let modified = format!("{original}{comment}");
        let telemetry = score_patch_entropy(&[], original, &modified, false).unwrap();
        assert_eq!(telemetry.curse_level, CurseLevel::Calm);
        assert_eq!(telemetry.z_score, 0.0);
        assert!(telemetry.suspicious_lines.is_empty());

        let added = "fn square(x: i32) -> i32 { x * x }\n";
        let expected =
            score_patch_entropy(&[], original, &format!("{original}{added}"), false).unwrap();
        let actual = score_patch_entropy(
            &[comment.into()],
            &modified,
            &format!("{modified}{added}"),
            false,
        )
        .unwrap();
        assert_eq!(actual.baseline_bits, expected.baseline_bits);
        assert_eq!(actual.mean_bits, expected.mean_bits);
    }

    #[test]
    fn test_loo_matches_bruteforce_retrain_exact() {
        let lines = [
            "const a = a + a + a;",
            "const b = a + b;",
            "if (a > 0 && b > 0) {",
            "return a + b;",
            "const a = a + a + a;",
            "export const c = foo(a, b);",
        ];
        let tokenized: Vec<Vec<String>> = lines
            .iter()
            .map(|line| model_tokens(&code_tokens(line, 0, &[]).collect::<Vec<_>>()))
            .collect();
        let (full_model, encoded) = LocalTrigramModel::train_lines(&tokenized);

        for i in 0..tokenized.len() {
            let fast_loo = full_model
                .score_ids_loo(&encoded[i])
                .expect("line has >= 3 tokens");
            let without_i: Vec<Vec<String>> = tokenized
                .iter()
                .enumerate()
                .filter_map(|(j, t)| if j == i { None } else { Some(t.clone()) })
                .collect();
            let (retrained, _) = LocalTrigramModel::train_lines(&without_i);
            let exact_retrain = retrained
                .score_tokens(&tokenized[i])
                .expect("retrained model scores held-out line");
            assert!(
                (fast_loo - exact_retrain).abs() < 1e-5,
                "LOO mismatch on line {}: fast={} vs retrain={}",
                i,
                fast_loo,
                exact_retrain
            );
        }
    }

    #[test]
    fn test_token_estimator_idiomatic_guard_and_jsdoc_not_cursed() {
        let idiomatic = TOKEN_ESTIMATOR_ORIGINAL.replace(
            r#"/**
 * Formats a token count for display, using 'k' for thousands.
 */
export const formatTokenCount = (tokens: number): string => {
  if (tokens < 1000) {
    return tokens.toLocaleString();
  }
  const thousands = tokens / 1000;
  return `${parseFloat(thousands.toFixed(1))}k`;
};"#,
            r#"/**
 * Formats a token count for display, using 'k' for thousands.
 * Negative, NaN, and Infinity inputs are clamped to 0.
 */
export const formatTokenCount = (tokens: number): string => {
  const safe = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (safe < 1000) {
    return safe.toLocaleString();
  }
  const thousands = safe / 1000;
  return `${parseFloat(thousands.toFixed(1))}k`;
};"#,
        );

        let telem = score_patch_entropy(&[], TOKEN_ESTIMATOR_ORIGINAL, &idiomatic, false)
            .expect("idiomatic patch should produce telemetry");
        assert!(
            matches!(telem.curse_level, CurseLevel::Calm | CurseLevel::Mild),
            "idiomatic guard + JSDoc should be Calm or Mild, got {:?} (z={}, bits={}, base={})",
            telem.curse_level,
            telem.z_score,
            telem.mean_bits,
            telem.baseline_bits
        );
        assert!(
            telem.z_score < 1.5,
            "expected z_score < 1.5 for idiomatic guard, got {}",
            telem.z_score
        );
    }

    #[test]
    fn test_token_estimator_alien_obfuscation_flagged_higher_than_idiomatic() {
        let idiomatic = TOKEN_ESTIMATOR_ORIGINAL.replace(
            r#"export const formatTokenCount = (tokens: number): string => {
  if (tokens < 1000) {
    return tokens.toLocaleString();
  }
  const thousands = tokens / 1000;"#,
            r#"export const formatTokenCount = (tokens: number): string => {
  const safe = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (safe < 1000) {
    return safe.toLocaleString();
  }
  const thousands = safe / 1000;"#,
        );

        let alien = TOKEN_ESTIMATOR_ORIGINAL.replace(
            r#"export const formatTokenCount = (tokens: number): string => {
  if (tokens < 1000) {"#,
            r#"export const formatTokenCount = (tokens: number): string => {
  const _0x4f2a = eval(atob("Z2xvYmFsVGhpcy5fX2V4cGxvaXQ=")) ?? (~(tokens ^ 0xCAFEBABE) >>> 5);
  const _0x9b1c = /^[\u200B-\u200D\uFEFF]+$/.test(String(_0x4f2a)) ? void 0 : ~~(_0x4f2a ^ 0x1337) >> 2;
  if (_0x9b1c < 1000) {"#,
        );

        let e_ok = score_patch_entropy(&[], TOKEN_ESTIMATOR_ORIGINAL, &idiomatic, false).unwrap();
        let e_alien = score_patch_entropy(&[], TOKEN_ESTIMATOR_ORIGINAL, &alien, false).unwrap();

        assert!(
            matches!(e_alien.curse_level, CurseLevel::Arcane | CurseLevel::Cursed),
            "alien obfuscated patch should be Arcane or Cursed, got {:?} (z={}, bits={}, base={})",
            e_alien.curse_level,
            e_alien.z_score,
            e_alien.mean_bits,
            e_alien.baseline_bits
        );
        assert!(
            e_alien.mean_bits > e_ok.mean_bits && e_alien.z_score > e_ok.z_score,
            "expected alien (bits={}, z={}) > idiomatic (bits={}, z={})",
            e_alien.mean_bits,
            e_alien.z_score,
            e_ok.mean_bits,
            e_ok.z_score
        );
    }

    #[test]
    fn test_repetitive_file_std_floor_prevents_z_explosion() {
        let mut orig = String::from("export const PRESETS = [\n");
        for i in 1..=12 {
            orig.push_str(&format!(
                "  {{ id: 'p{i}', label: '{i}k Mode', limit: {}, sweetSpot: {} }},\n",
                i * 1000,
                i * 500
            ));
        }
        orig.push_str("];\n");

        let ok = orig.replace(
            "];",
            "  { id: 'p99', label: '99k Mode', limit: 99000, sweetSpot: 49500 },\n];",
        );
        let alien = orig.replace(
            "];",
            "  eval(atob('YWxlcnQoMSk=')) ? ~~(0xdeadbeef ^ 0xcafe) : void 0,\n];",
        );

        let e_ok = score_patch_entropy(&[], &orig, &ok, false).unwrap();
        let e_alien = score_patch_entropy(&[], &orig, &alien, false).unwrap();

        assert_eq!(e_ok.curse_level, CurseLevel::Calm);
        assert_eq!(e_alien.curse_level, CurseLevel::Cursed);
    }
}
