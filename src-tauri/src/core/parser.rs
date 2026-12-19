use crate::core::patch_engine::{DeletionPreimage, EofMarkers, SearchReplaceHunk};
use anyhow::{bail, ensure, Context, Result};
use nom::{
    branch::alt, bytes::complete::tag_no_case, character::complete::space1, combinator::rest,
    IResult, Parser,
};

#[derive(Debug, PartialEq)]
pub enum IntermediateOperation {
    Modify {
        file_path: String,
        hunks: Vec<SearchReplaceHunk>,
        is_new_file: bool,
    },
    Rewrite {
        file_path: String,
        content: String,
        is_new_file: bool,
        require_absent: bool,
    },
    Delete {
        file_path: String,
        expected_preimage: Option<DeletionPreimage>,
    },
    Move {
        from_path: String,
        to_path: String,
    },
}

fn parse_command_line(input: &str) -> IResult<&str, (&str, &str)> {
    let trimmed = input.trim_start_matches(['#', ' ', '*']);
    let mut block_command = alt((
        tag_no_case("CREATE"),
        tag_no_case("REWRITE"),
        tag_no_case("MODIFY"),
    ));
    // A dash may be a unified diff deletion marker. Never execute a
    // standalone operation from a bullet, even with Markdown decoration.
    let (rest_input, command) = if let Some(item) = trimmed.strip_prefix("- ") {
        block_command.parse(item.trim_start_matches(['#', ' ', '*']))?
    } else {
        alt((block_command, tag_no_case("DELETE"), tag_no_case("MOVE"))).parse(trimmed)?
    };
    let (rest_input, _) = space1(rest_input)?;
    let (rest_input, args) = rest(rest_input)?;
    Ok((rest_input, (command, args)))
}

const SEARCH: &str = "<<<<<<< SEARCH";
const REPLACE: &str = ">>>>>>> REPLACE";

fn is_search_replace_marker(line: &str) -> bool {
    let line = line.trim_start();
    line.starts_with(SEARCH) || line.starts_with(REPLACE)
}

// Consume every marker. A malformed later block invalidates the whole response.
fn parse_search_replace(content: &str, path: &str) -> Result<IntermediateOperation> {
    enum Section<'a> {
        Outside,
        Search(usize),
        Replacement { search: &'a str, start: usize },
    }

    let mut hunks = Vec::new();
    let mut section = Section::Outside;
    let mut offset = 0;
    for line in content.split_inclusive('\n') {
        let next = offset + line.len();
        section = match (section, line.trim()) {
            (Section::Outside, SEARCH) => Section::Search(next),
            (Section::Search(start), "=======") => {
                let search = &content[start..offset];
                Section::Replacement {
                    search: search.strip_suffix('\n').unwrap_or(search),
                    start: next,
                }
            }
            (Section::Replacement { search, start }, REPLACE) => {
                // Keep the line ending to distinguish a blank replacement from deletion.
                hunks.push(SearchReplaceHunk::from_blocks(
                    search,
                    &content[start..offset],
                ));
                Section::Outside
            }
            (Section::Replacement { .. }, "=======") => {
                bail!("Invalid SEARCH/REPLACE block for '{path}': repeated separator")
            }
            (_, marker) if is_search_replace_marker(marker) => {
                bail!(
                    "Invalid SEARCH/REPLACE block for '{path}': unexpected '{}'",
                    line.trim()
                )
            }
            (state, _) => state,
        };
        offset = next;
    }
    ensure!(
        matches!(section, Section::Outside) && !hunks.is_empty(),
        "Incomplete SEARCH/REPLACE block for '{path}'"
    );
    Ok(IntermediateOperation::Modify {
        file_path: sanitize_path(path),
        is_new_file: hunks[0].search.trim().is_empty(),
        hunks,
    })
}

fn sanitize_path(path: &str) -> String {
    let cleaned = path
        .trim()
        .trim_matches(|c| c == '`' || c == '\'' || c == '"' || c == '*' || c == ':')
        .trim();
    let cleaned = cleaned.strip_prefix("./").unwrap_or(cleaned);
    cleaned.to_string()
}

fn strip_diff_prefix(raw: &str) -> String {
    let first_token = raw.split('\t').next().unwrap_or(raw).trim();
    let cleaned = sanitize_path(first_token);
    if cleaned == "/dev/null" {
        return cleaned;
    }
    if let Some(rest) = cleaned.strip_prefix("a/") {
        return rest.to_string();
    }
    if let Some(rest) = cleaned.strip_prefix("b/") {
        return rest.to_string();
    }
    cleaned
}

struct HunkRange {
    old_start: usize,
    old_rem: usize,
    new_rem: usize,
}

impl HunkRange {
    fn complete(&self) -> bool {
        self.old_rem == 0 && self.new_rem == 0
    }

    fn consume(&mut self, prefix: char) -> Result<()> {
        if prefix != '+' {
            self.old_rem = self.old_rem.checked_sub(1).context("too many old lines")?;
        }
        if prefix != '-' {
            self.new_rem = self.new_rem.checked_sub(1).context("too many new lines")?;
        }
        Ok(())
    }
}

fn parse_range(part: &str, sign: char) -> Result<(usize, usize)> {
    let part = part.strip_prefix(sign).context("missing range sign")?;
    let (start, count) = part.split_once(',').unwrap_or((part, "1"));
    ensure!(
        start
            .bytes()
            .chain(count.bytes())
            .all(|b| b.is_ascii_digit()),
        "invalid range"
    );
    Ok((start.parse()?, count.parse()?))
}

fn parse_hunk_header(header: &str) -> Result<Option<HunkRange>> {
    let body = header[2..].trim_start();
    // Unnumbered @@ and @@ description @@ hunks have no counts to enforce.
    if !body.starts_with(['-', '+']) {
        return Ok(None);
    }
    let (ranges, _) = body.split_once("@@").context("missing closing @@")?;
    let mut parts = ranges.split_whitespace();
    let (old_start, old_rem) = parse_range(parts.next().context("missing old range")?, '-')?;
    let (_, new_rem) = parse_range(parts.next().context("missing new range")?, '+')?;
    ensure!(parts.next().is_none(), "unexpected range in hunk header");
    Ok(Some(HunkRange {
        old_start,
        old_rem,
        new_rem,
    }))
}

fn is_hunk_header(line: &str) -> bool {
    line.starts_with("@@ ") || line.trim_end() == "@@"
}

fn is_file_header(lines: &[&str]) -> bool {
    matches!(lines, [old, new, ..] if old.starts_with("--- ") && new.starts_with("+++ "))
}

fn is_git_metadata(line: &str) -> bool {
    [
        "index ",
        "deleted file mode ",
        "new file mode ",
        "old mode ",
        "new mode ",
        "similarity index ",
        "dissimilarity index ",
        "rename from ",
        "rename to ",
        "copy from ",
        "copy to ",
    ]
    .iter()
    .any(|prefix| {
        line.strip_prefix(prefix)
            .is_some_and(|value| !value.trim().is_empty())
    })
}

fn is_diff_continuation(line: &str) -> bool {
    line.starts_with(['+', '-'])
        || line.starts_with("@@")
        || line.starts_with("diff --git ")
        || line == r"\ No newline at end of file"
}

fn check_diff_indentation(line: &str) -> Result<()> {
    let trimmed = line.trim_start();
    ensure!(
        trimmed.len() == line.len() || !is_diff_continuation(trimmed),
        "Inconsistently indented unified diff at '{line}'"
    );
    Ok(())
}

// In an unnumbered hunk a --- / +++ pair alone can still be source text.
// A following hunk header or an explicit Git path pair disambiguates it.
fn starts_next_file(lines: &[&str]) -> bool {
    let [old, new, ..] = lines else {
        return false;
    };
    is_file_header(lines)
        && (lines.get(2).is_some_and(|body| is_hunk_header(body))
            || strip_diff_prefix(&old[4..]) == "/dev/null"
            || strip_diff_prefix(&new[4..]) == "/dev/null"
            || (lines.len() > 2 && old.starts_with("--- a/") && new.starts_with("+++ b/")))
}

// Without an @@ header, a leading space can introduce context only if
// the context is followed by an actual change in the same hunk.
fn starts_bare_context(mut lines: &[&str]) -> bool {
    while let [line, rest @ ..] = lines {
        if !line.starts_with(' ') && !line.is_empty() {
            return line.starts_with(['-', '+']) && !starts_next_file(lines);
        }
        lines = rest;
    }
    false
}

fn looks_like_unified_diff(text: &str) -> bool {
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        if let Some(old) = line.strip_prefix("--- ") {
            if let Some(new) = lines.next_if(|next| next.starts_with("+++ ")) {
                // An empty file creation or deletion may have no hunks at all.
                return strip_diff_prefix(old) == "/dev/null"
                    || strip_diff_prefix(&new[4..]) == "/dev/null"
                    || lines.any(|body| is_hunk_header(body) || body.starts_with(['-', '+']));
            }
        }
    }
    false
}

fn parse_diff_block(diff_text: &str) -> Result<Vec<IntermediateOperation>> {
    let lines: Vec<&str> = diff_text.lines().collect();
    let mut ops = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        // A fenced diff may include a preamble or Markdown indentation too.
        let consumed = parse_raw_diff(&lines[i..], DiffContext::Block, &mut ops)?;
        ensure!(
            consumed > 0 || !is_search_replace_marker(lines[i]),
            "Unexpected SEARCH/REPLACE marker in diff"
        );
        i += consumed.max(1);
    }
    Ok(ops)
}

#[derive(PartialEq)]
enum DiffContext {
    Block,
    Markdown,
}

/// Strip only the Markdown indentation, retaining the hunk's own context
/// marker and any whitespace belonging to the preimage.
fn parse_raw_diff(
    lines: &[&str],
    context: DiffContext,
    ops: &mut Vec<IntermediateOperation>,
) -> Result<usize> {
    let first = lines[0].trim_start();
    let file_pair = first.starts_with("--- ")
        && lines
            .get(1)
            .is_some_and(|line| line.trim_start().starts_with("+++ "));
    if !file_pair && !first.starts_with("diff --git ") {
        return Ok(0);
    }

    let indent = &lines[0][..lines[0].len() - first.len()];
    if indent.is_empty() {
        ensure!(
            !file_pair || is_file_header(lines),
            "Inconsistent unified diff indentation"
        );
        // Pass the whole suffix, including any wrongly indented continuations.
        return parse_unified_diff(lines, context, ops);
    }

    // Whitespace after the exact Markdown prefix belongs to the diff. In
    // particular, a space can be a context marker followed by source spaces.
    let block: Vec<_> = lines
        .iter()
        .map_while(|line| line.strip_prefix(indent))
        .collect();
    let before = ops.len();
    let consumed = parse_unified_diff(&block, context, ops)?;
    ensure!(
        ops.len() > before,
        "Incomplete or inconsistently indented unified diff"
    );
    // A short separator or metadata line must not hide the hunk belonging
    // to a seemingly header-only creation/deletion.
    if let Some(next) = lines[consumed..]
        .iter()
        .map(|line| line.trim_start())
        .find(|line| {
            !line.is_empty()
                && !is_git_metadata(line)
                && !line.starts_with("Binary files ")
                && line.trim_end() != "GIT binary patch"
        })
    {
        if is_diff_continuation(next) {
            bail!("Inconsistent unified diff indentation at '{next}'");
        }
    }
    Ok(consumed)
}

/// Consume a contiguous diff and return the number of lines owned by it.
/// Only the hunk parser knows when a command-looking line is still source data.
fn parse_unified_diff(
    lines: &[&str],
    context: DiffContext,
    ops: &mut Vec<IntermediateOperation>,
) -> Result<usize> {
    let mut i = 0;
    while i < lines.len() {
        if lines[i].starts_with("diff --git ") {
            i += 1;
            while lines
                .get(i)
                .is_some_and(|line| line.trim().is_empty() || is_git_metadata(line))
            {
                i += 1;
            }
            if let Some(line) = lines.get(i) {
                check_diff_indentation(line)?;
            }
            continue;
        }
        // Look for `--- <old>` followed by `+++ <new>`
        if is_file_header(&lines[i..]) {
            let old_path = strip_diff_prefix(&lines[i][4..]);
            let new_path = strip_diff_prefix(&lines[i + 1][4..]);
            i += 2;

            let is_delete = new_path == "/dev/null" && old_path != "/dev/null";
            let is_new = old_path == "/dev/null" && new_path != "/dev/null";
            let target_path = if is_delete { old_path } else { new_path };

            let mut hunks: Vec<SearchReplaceHunk> = Vec::new();
            let mut file_lines = Vec::new();
            let mut eof = EofMarkers::default();

            let mut first_hunk = true;
            while i < lines.len() {
                let line = lines[i];
                if line.starts_with("diff --git ") || is_file_header(&lines[i..]) {
                    break;
                }
                // Blank separators between headers and hunks are not Markdown boundaries.
                if line.trim().is_empty() || (first_hunk && is_git_metadata(line)) {
                    i += 1;
                    continue;
                }
                let bare_context = first_hunk
                    && !is_new
                    && !is_delete
                    && line.strip_prefix(' ').is_some_and(is_diff_continuation)
                    && starts_bare_context(&lines[i..]);
                if !bare_context {
                    check_diff_indentation(line)?;
                }
                let mut range = if is_hunk_header(line) {
                    i += 1;
                    parse_hunk_header(line).with_context(|| {
                        format!("Invalid unified diff header for '{target_path}': {line}")
                    })?
                } else if first_hunk && line.starts_with([' ', '-', '+']) {
                    // A bare hunk can also start immediately after the file headers.
                    None
                } else if !first_hunk
                    && context == DiffContext::Markdown
                    && (line.trim_start().starts_with("```")
                        || (!line.starts_with([' ', '-', '+']) && parse_command_line(line).is_ok()))
                {
                    break;
                } else {
                    bail!("Malformed unified diff for '{target_path}' at '{line}'");
                };
                ensure!(
                    eof == EofMarkers::default(),
                    "Unexpected hunk after end-of-file marker for '{target_path}'"
                );
                first_hunk = false;
                if let Some(r) = &range {
                    ensure!(
                        !is_delete || r.new_rem == 0,
                        "Invalid deletion hunk for '{target_path}': expected zero new lines"
                    );
                    ensure!(
                        !is_new || r.old_rem == 0,
                        "Invalid creation hunk for '{target_path}': expected zero old lines"
                    );
                }
                let line_hint = range.as_ref().map(|r| r.old_start);
                let mut previous_prefix = None;
                let mut search_lines = Vec::new();
                let mut replace_lines = Vec::new();
                let mut context_lines = Vec::new();
                let mismatch =
                    || format!("Unified diff hunk count mismatch for '{target_path}' at {line}");

                while let Some(&hl) = lines.get(i) {
                    if hl == r"\ No newline at end of file" {
                        // The marker describes only the immediately preceding
                        // data line. Context belongs to both sides.
                        let prefix = previous_prefix.take().with_context(|| {
                            format!("Invalid end-of-file marker for '{target_path}'")
                        })?;
                        eof.old_no_newline |= prefix != '+';
                        eof.new_no_newline |= prefix != '-';
                        i += 1;
                        continue;
                    }

                    // Only unnumbered hunks need to disambiguate a --- / +++
                    // pair. Counted hunks own exactly their declared lines.
                    if range.as_ref().is_some_and(HunkRange::complete)
                        || (range.is_none() && starts_next_file(&lines[i..]))
                    {
                        break;
                    }
                    // Inside the hunk a space always marks context, even if the
                    // source starts with a diff marker. Some generators omit it
                    // on blank context lines.
                    let (prefix, rest) = match hl.chars().next() {
                        Some(c @ (' ' | '-' | '+')) => (c, &hl[1..]),
                        None if !is_new
                            && !is_delete
                            && !range.as_ref().is_some_and(HunkRange::complete) =>
                        {
                            (' ', "")
                        }
                        _ => break,
                    };
                    ensure!(
                        !is_delete || prefix == '-',
                        "Invalid deletion hunk for '{target_path}': only '-' lines are allowed"
                    );
                    ensure!(
                        !is_new || prefix == '+',
                        "Invalid creation hunk for '{target_path}': only '+' lines are allowed"
                    );
                    if let Some(r) = &mut range {
                        r.consume(prefix).with_context(mismatch)?;
                    }
                    ensure!(
                        (prefix == '+' || !eof.old_no_newline)
                            && (prefix == '-' || !eof.new_no_newline),
                        "Unexpected data after end-of-file marker for '{target_path}'"
                    );
                    // An empty line is represented by its terminator. There
                    // is no unterminated empty line in a Git preimage.
                    previous_prefix = (!rest.is_empty()).then_some(prefix);
                    if is_delete || is_new {
                        file_lines.push(rest.to_owned());
                        i += 1;
                        continue;
                    }
                    if prefix == ' ' {
                        context_lines.push((search_lines.len(), replace_lines.len()));
                    }
                    if prefix != '+' {
                        search_lines.push(rest);
                    }
                    if prefix != '-' {
                        replace_lines.push(rest.to_owned());
                    }
                    i += 1;
                }
                if let Some(r) = range {
                    if !r.complete() {
                        bail!(
                            "{} (missing {} old and {} new lines)",
                            mismatch(),
                            r.old_rem,
                            r.new_rem
                        );
                    }
                }
                if !search_lines.is_empty() || !replace_lines.is_empty() {
                    hunks.push(SearchReplaceHunk::from_unified(
                        &search_lines,
                        replace_lines,
                        line_hint,
                        context_lines,
                        eof,
                    ));
                }
            }

            // Only creation and deletion can legitimately be header-only.
            ensure!(
                is_new || is_delete || !first_hunk,
                "Malformed unified diff for '{target_path}': missing hunk"
            );
            if !target_path.is_empty() && target_path != "/dev/null" {
                if is_delete {
                    let allow_empty_only = file_lines.is_empty();
                    ops.push(IntermediateOperation::Delete {
                        file_path: target_path,
                        expected_preimage: Some(DeletionPreimage {
                            lines: file_lines,
                            no_trailing_newline: allow_empty_only || eof.old_no_newline,
                            allow_empty_only,
                        }),
                    });
                } else if is_new {
                    let mut content = file_lines.join("\n");
                    if !eof.new_no_newline && !file_lines.is_empty() {
                        content.push('\n');
                    }
                    ops.push(IntermediateOperation::Rewrite {
                        file_path: target_path,
                        content,
                        is_new_file: true,
                        require_absent: true,
                    });
                } else if !hunks.is_empty() {
                    ops.push(IntermediateOperation::Modify {
                        file_path: target_path,
                        hunks,
                        is_new_file: false,
                    });
                }
            }
        } else {
            break;
        }
    }

    Ok(i)
}

fn looks_like_file_path_hint(line: &str) -> Option<String> {
    let trimmed = line
        .trim()
        .trim_start_matches(['#', ' ', '-', '*'])
        .trim_matches(|c| c == '`' || c == '*' || c == ':')
        .trim();
    if trimmed.is_empty() || trimmed.contains(' ') || trimmed.len() > 200 {
        return None;
    }
    // Must look like a file path with extension (e.g. src/app.ts, Cargo.toml)
    if trimmed.contains('.') && !trimmed.starts_with("http://") && !trimmed.starts_with("https://")
    {
        let candidate = sanitize_path(trimmed);
        if !candidate.is_empty() && !candidate.starts_with('.') {
            return Some(candidate);
        }
    }
    None
}

struct MarkdownParser<'a> {
    markdown: &'a str,
}

impl<'a> MarkdownParser<'a> {
    fn new(markdown: &'a str) -> Self {
        Self { markdown }
    }

    fn run(self) -> Result<Vec<IntermediateOperation>> {
        let mut operations = self.parse_command_blocks()?;

        // Fallback: if no fenced/command operations were found, check if the raw text is a unified diff
        if operations.is_empty() && looks_like_unified_diff(self.markdown) {
            operations = parse_diff_block(self.markdown)?;
        }

        Ok(operations)
    }

    fn parse_command_blocks(&self) -> Result<Vec<IntermediateOperation>> {
        let mut operations = Vec::new();
        let mut last_command: Option<(String, String)> = None;
        let mut last_path_hint: Option<String> = None;
        let mut fence_start = 0;
        let mut current_fence_lang = String::new();
        let mut fence_nesting = 0;

        let lines: Vec<&str> = self.markdown.lines().collect();
        let mut i = 0;
        while i < lines.len() {
            let line = lines[i];
            if fence_nesting == 0 {
                let consumed = parse_raw_diff(&lines[i..], DiffContext::Markdown, &mut operations)?;
                if consumed > 0 {
                    i += consumed;
                    last_command = None;
                    last_path_hint = None;
                    continue;
                }
            }
            i += 1;
            let trimmed_line = line.trim();
            let is_fence = trimmed_line.starts_with("```");

            if fence_nesting > 0 {
                if is_fence {
                    let lang = trimmed_line.strip_prefix("```").unwrap_or("").trim();
                    if lang.is_empty() {
                        fence_nesting -= 1;
                    } else {
                        fence_nesting += 1;
                    }
                }

                if fence_nesting == 0 {
                    let content = lines[fence_start..i - 1].join("\n");
                    let has_markers = content.lines().any(is_search_replace_marker);
                    let command = last_command.take();
                    let hint = last_path_hint.take();
                    if let Some((cmd, args)) = command.as_ref().filter(|(cmd, _)| cmd != "MODIFY") {
                        ensure!(
                            !has_markers,
                            "Unexpected SEARCH/REPLACE marker in {cmd} block"
                        );
                        if let Some(op) = self.process_command_block(cmd, args, &content) {
                            operations.push(op);
                        }
                    } else if looks_like_unified_diff(&content)
                        || (!has_markers
                            && (command.is_some()
                                || current_fence_lang.eq_ignore_ascii_case("diff")
                                || current_fence_lang.eq_ignore_ascii_case("patch")))
                    {
                        operations.extend(parse_diff_block(&content)?);
                    } else if has_markers {
                        let path = command
                            .map(|(_, args)| args)
                            .or(hint)
                            .context("SEARCH/REPLACE block without a target path")?;
                        operations.push(parse_search_replace(&content, &path)?);
                    }
                    current_fence_lang.clear();
                }
            } else if is_fence {
                current_fence_lang = trimmed_line
                    .strip_prefix("```")
                    .unwrap_or("")
                    .trim()
                    .to_string();
                fence_start = i;
                fence_nesting = 1;
            } else if is_search_replace_marker(line) {
                bail!("Unexpected SEARCH/REPLACE marker outside a fenced edit");
            } else if let Ok((_, (command, args))) = parse_command_line(line) {
                let command = command.to_uppercase();
                let args = args.trim().to_string();
                last_path_hint = None;

                if command == "DELETE" || command == "MOVE" {
                    if let Some(op) = self.process_command_block(&command, &args, "") {
                        operations.push(op);
                    }
                } else {
                    last_command = Some((command, args));
                }
            } else if let Some(path_hint) = looks_like_file_path_hint(line) {
                last_path_hint = Some(path_hint);
            } else if !trimmed_line.is_empty() {
                // Keep path hint only across blank lines directly above a fence
                last_path_hint = None;
            }
        }
        ensure!(
            fence_nesting == 0
                || !lines[fence_start..]
                    .iter()
                    .any(|line| is_search_replace_marker(line)),
            "Unclosed SEARCH/REPLACE fence"
        );
        Ok(operations)
    }

    fn process_command_block(
        &self,
        command: &str,
        args: &str,
        content: &str,
    ) -> Option<IntermediateOperation> {
        match command {
            "DELETE" => Some(IntermediateOperation::Delete {
                file_path: sanitize_path(args),
                expected_preimage: None,
            }),
            "MOVE" => {
                // UTF-8 safe ASCII case-insensitive search for last " to " on original byte boundaries
                let bytes = args.as_bytes();
                let mut to_index = None;
                if bytes.len() >= 4 {
                    for idx in (0..=bytes.len() - 4).rev() {
                        if bytes[idx] == b' '
                            && bytes[idx + 1].eq_ignore_ascii_case(&b't')
                            && bytes[idx + 2].eq_ignore_ascii_case(&b'o')
                            && bytes[idx + 3] == b' '
                            && args.is_char_boundary(idx)
                            && args.is_char_boundary(idx + 4)
                        {
                            to_index = Some(idx);
                            break;
                        }
                    }
                }
                if let Some(idx) = to_index {
                    let from_path = sanitize_path(&args[..idx]);
                    let to_path = sanitize_path(&args[idx + 4..]);
                    if !from_path.is_empty() && !to_path.is_empty() {
                        return Some(IntermediateOperation::Move { from_path, to_path });
                    }
                }
                None
            }
            "CREATE" | "REWRITE" => Some(IntermediateOperation::Rewrite {
                file_path: sanitize_path(args),
                content: content.to_string(),
                is_new_file: command == "CREATE",
                require_absent: false,
            }),
            _ => None,
        }
    }
}

pub(crate) fn parse(markdown: &str) -> Result<Vec<IntermediateOperation>> {
    MarkdownParser::new(markdown).run()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dash_bullets_cannot_introduce_standalone_commands() {
        for command in ["DELETE y", "MOVE a TO b", "delete y", "**MoVe a TO b**"] {
            for prefix in ["  - ", "- ", "-", "  -   ### "] {
                let line = format!("{prefix}{command}");
                assert!(parse_command_line(&line).is_err(), "{line}");
                assert!(parse(&line).unwrap().is_empty(), "{line}");
            }
        }
        for command in ["CREATE x", "REWRITE x", "MODIFY x"] {
            assert!(parse_command_line(&format!("-{command}")).is_err());
            assert!(parse_command_line(&format!("- {command}")).is_ok());
        }
    }

    #[test]
    fn indented_raw_deletion_after_a_fence_keeps_its_target_and_preimage() {
        for indent in ["  ", "\t", " \t "] {
            for git in ["", "diff --git a/x b/x\ndeleted file mode 100644\n"] {
                let diff = format!("{git}--- a/x\n+++ /dev/null\n@@ -1,1 +0,0 @@\n- DELETE y");
                let mut markdown = "```txt\nnote\n```\n".to_owned();
                for line in diff.lines() {
                    markdown.push_str(&format!("{indent}{line}\n"));
                }
                let ops = parse(&markdown).unwrap();
                let [IntermediateOperation::Delete {
                    file_path,
                    expected_preimage: Some(preimage),
                }] = &ops[..]
                else {
                    panic!("unexpected operations: {ops:?}");
                };
                assert_eq!(file_path, "x");
                assert!(preimage.matches(" DELETE y\n"));
                assert!(!preimage.matches("stale\n"));
            }
        }
    }

    #[test]
    fn inconsistent_indentation_never_splits_a_raw_diff_into_commands() {
        for diff in [
            "  --- a/x\n +++ /dev/null\n  @@ -1 +0,0 @@\n  - DELETE y",
            "--- a/x\n  +++ /dev/null\n  @@ -1 +0,0 @@\n  - DELETE y",
            "  --- a/x\n  +++ /dev/null\n@@ -1 +0,0 @@\n- DELETE y",
            "  --- a/x\n  +++ /dev/null\n  @@ -1 +0,0 @@\n - DELETE y",
            "  --- a/x\n  +++ /dev/null\n  @@ -1 +0,0 @@\n  -old\n   DELETE y",
            "  --- a/x\n  +++ /dev/null\n  @@ -1 +0,0 @@\n  -old\n \\ No newline at end of file",
            "  diff --git a/x b/x\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n- DELETE y",
        ] {
            assert!(parse(diff).is_err(), "{diff}");
        }
    }

    #[tokio::test]
    async fn indented_hunks_cannot_become_empty_creations_or_deletions() {
        use crate::services::review_service::{
            analyze_markdown_response, process_markdown_changes,
        };

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let empty = dir.path().join("empty.txt");
        std::fs::write(&empty, "").unwrap();
        for indent in ["\t", "  "] {
            for (headers, hunk, change) in [
                ("--- /dev/null\n+++ b/new.txt", "@@ -0,0 +1,1 @@", "+hello"),
                (
                    "--- a/empty.txt\n+++ /dev/null",
                    "@@ -1,1 +0,0 @@",
                    "-secret",
                ),
            ] {
                let diff = format!("{headers}\n{indent}{hunk}\n{indent}{change}");
                for md in [diff.clone(), format!("```diff\n{diff}\n```")] {
                    let error = parse(&md).unwrap_err().to_string();
                    assert!(error.contains("indented unified diff"), "{md}: {error}");
                    assert!(process_markdown_changes(&md, root).await.is_err());
                    let arena = analyze_markdown_response(&md, root).await.unwrap();
                    assert!(arena.operations.is_empty());
                    assert_eq!(arena.avg_confidence, 0.0);
                    assert_eq!(arena.errors, [error]);
                    assert_eq!(std::fs::read_to_string(&empty).unwrap(), "");
                    assert!(!dir.path().join("new.txt").exists());
                }
            }
        }
    }

    #[test]
    fn unconsumed_diff_lines_are_errors_before_and_after_counted_hunks() {
        for prefix in ["", "@@ -1 +1 @@\n-old\n+new\n"] {
            for bad_line in [
                "\t@@ -2 +2 @@",
                "  @@",
                "  @@ -1 +1 @@\n-old\n+new",
                "\t+extra",
                "  -extra",
                "  diff --git a/y b/y",
                "\t--- a/y",
                "  +++ b/y",
                "unknown data",
            ] {
                for gap in ["", " \n\t\n\n"] {
                    let diff = format!("--- a/x\n+++ b/x\n{prefix}{gap}{bad_line}");
                    for md in [diff.clone(), format!("```patch\n{diff}\n```")] {
                        assert!(parse(&md).is_err(), "{md}");
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn short_blank_separators_cannot_hide_indented_file_changes() {
        use crate::services::review_service::{
            analyze_markdown_response, process_markdown_changes,
        };

        for (old, new, hunk, original) in [
            ("a/x", "/dev/null", "@@ -1 +0,0 @@\n  -secret", Some("")),
            ("/dev/null", "b/x", "@@ -0,0 +1 @@\n  +hello", None),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_str().unwrap();
            let path = dir.path().join("x");
            if let Some(content) = original {
                std::fs::write(&path, content).unwrap();
            }
            for separator in [" ", "\t", "", "\n \n\t"] {
                let diff = format!("  --- {old}\n  +++ {new}\n{separator}\n  {hunk}");
                for md in [diff.clone(), format!("```diff\n{diff}\n```")] {
                    let error = parse(&md).unwrap_err().to_string();
                    assert!(process_markdown_changes(&md, root).await.is_err());
                    let arena = analyze_markdown_response(&md, root).await.unwrap();
                    assert_eq!(arena.errors, [error]);
                    assert!(arena.operations.is_empty());
                    assert_eq!(arena.avg_confidence, 0.0);
                    assert_eq!(std::fs::read_to_string(&path).ok().as_deref(), original);
                }
            }
        }
    }

    #[test]
    fn outdenting_preserves_the_entire_context_after_the_markdown_prefix() {
        for indent in ["  ", "\t", "\t "] {
            for whitespace in ["", " ", "  ", "\t", "  \t "] {
                let md = format!(
                    "{indent}--- a/x\n{indent}+++ b/x\n{indent}@@ -1,2 +1,2 @@\n{indent} {whitespace}\n{indent}-old\n{indent}+new"
                );
                let operations = parse(&md).unwrap();
                let [IntermediateOperation::Modify { hunks, .. }] = &operations[..] else {
                    panic!("{operations:?}");
                };
                assert_eq!(hunks[0].search, format!("{whitespace}\nold"));
                assert_eq!(hunks[0].replace_lines, [whitespace, "new"]);
            }
        }
    }

    #[tokio::test]
    async fn metadata_cannot_hide_hunks_after_short_separators() {
        use crate::services::review_service::{
            analyze_markdown_response, process_markdown_changes,
        };

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        std::fs::write(dir.path().join("empty"), "").unwrap();
        for metadata in [
            "index 0000000..1234567",
            "new file mode 100644",
            "deleted file mode 100644",
            "old mode 100644",
            "new mode 100755",
            "similarity index 90%",
            "dissimilarity index 10%",
            "rename from x",
            "rename to y",
            "copy from x",
            "copy to y",
            "Binary files a/x and b/y differ",
            "GIT binary patch",
            "GIT binary patch  ",
            "index 0000000..1234567\n\n   new file mode 100644\n \n\tcopy from x\n  copy to y",
        ] {
            for (old, new, hunk) in [
                ("a/empty", "/dev/null", "@@ -1 +0,0 @@\n  -secret"),
                ("/dev/null", "b/y", "@@ -0,0 +1 @@\n  +hello"),
            ] {
                for gap in [" ", "\n \n\t", "  \n \n  "] {
                    let diff =
                        format!("  --- {old}\n  +++ {new}\n{gap}\n  {metadata}\n  \n  {hunk}");
                    for md in [format!("```diff\n{diff}\n```"), diff] {
                        let error = process_markdown_changes(&md, root).await.unwrap_err();
                        assert!(error.to_string().contains("indentation"), "{md}: {error}");
                        let arena = analyze_markdown_response(&md, root).await.unwrap();
                        assert_eq!(arena.errors, [error.to_string()]);
                        assert!(arena.operations.is_empty());
                        assert_eq!(arena.avg_confidence, 0.0);
                    }
                }
            }
        }
        let valid = "  --- /dev/null\n  +++ b/y\n  \n  new file mode 100644\n  index 0000000..1234567\n  @@ -0,0 +1 @@\n  +hello";
        let ops = process_markdown_changes(valid, root).await.unwrap();
        assert!(
            matches!(&ops[..], [crate::types::ChangeOperation::Rewrite { content, .. }] if content == "hello\n")
        );
        let arena = analyze_markdown_response(valid, root).await.unwrap();
        assert_eq!(arena.operations, ops);
        assert_eq!(arena.avg_confidence, 1.0);
        assert!(arena.errors.is_empty());
    }

    #[test]
    fn eof_markers_must_follow_data_and_end_their_side() {
        let marker = r"\ No newline at end of file";
        for body in [
            format!("@@ -1 +1 @@\n{marker}\n-old\n+new"),
            format!("@@ -1 +1 @@\n-old\n{marker}\n{marker}\n+new"),
            format!("@@ -1 +1 @@\n-old\n+new\n{marker}\n{marker}"),
            format!("@@ -1 +1 @@\n-old\n+\n{marker}"),
            format!("@@ -1 +1 @@\n-\n{marker}\n+new"),
            format!("@@ -1,2 +1 @@\n-old\n{marker}\n-more\n+new"),
            format!("@@ -1 +1,2 @@\n-old\n+new\n{marker}\n+more"),
            format!("@@ -1,2 +1,2 @@\n context\n{marker}\n-old\n+new"),
            format!("@@ -1 +1 @@\n-old\n+new\n{marker}\n@@ -2 +2 @@\n-a\n+b"),
        ] {
            let diff = format!("--- a/x\n+++ b/x\n{body}");
            assert!(parse(&diff).is_err(), "{diff}");
        }
    }

    #[test]
    fn marker_matching_is_line_scoped_and_accepts_multiple_complete_edits() {
        let md = concat!(
            "Title\n=======\nMODIFY x\n```js\n",
            "<<<<<<< SEARCH\nconst mark = '=======';\n=======\nconst mark = '>>>>>>> REPLACE';\n>>>>>>> REPLACE\n",
            "<<<<<<< SEARCH\nsecond\n=======\nlast\n>>>>>>> REPLACE\n```"
        );
        let ops = parse(&md.replace('\n', "\r\n")).unwrap();
        let [IntermediateOperation::Modify { hunks, .. }] = &ops[..] else {
            panic!("{ops:?}");
        };
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0].search, "const mark = '=======';");
        assert_eq!(hunks[0].replace_lines, ["const mark = '>>>>>>> REPLACE';"]);
        assert_eq!(hunks[1].search, "second");
        assert_eq!(hunks[1].replace_lines, ["last"]);
    }

    #[test]
    fn diff_markers_in_context_apply_exactly() {
        use crate::core::patch_engine::{apply_hunks, MatchStrategy};

        for source in ["- first", "++i;", "-- sql comment", "@@ marker"] {
            for header in ["@@ -1,2 +1,2 @@\n", "@@\n", ""] {
                let diff = format!("--- a/x\n+++ b/x\n{header} {source}\n-old\n+new");
                let indented = format!("  {}", diff.replace('\n', "\n  "));
                for md in [
                    diff.clone(),
                    format!("```diff\n{diff}\n```"),
                    format!("```diff\n{indented}\n```"),
                    indented,
                ] {
                    let ops = parse(&md).unwrap();
                    let [IntermediateOperation::Modify {
                        hunks, file_path, ..
                    }] = &ops[..]
                    else {
                        panic!("unexpected operations: {ops:?}");
                    };
                    let applied =
                        apply_hunks(&format!("{source}\nold\n"), hunks, file_path).unwrap();
                    assert_eq!(applied.content, format!("{source}\nnew\n"));
                    assert_eq!(applied.telemetry.strategy, MatchStrategy::UnifiedDiff);
                    assert_eq!(applied.telemetry.confidence, 1.0);
                }
            }
        }
    }

    #[test]
    fn git_metadata_is_allowed_only_before_the_first_hunk() {
        let headers = "--- /dev/null\n+++ b/x";
        let metadata = "new file mode 100644\nindex 0000000..1234567";
        let body = "@@ -0,0 +1 @@\n+hello";
        let expected = parse(&format!("{headers}\n{body}")).unwrap();
        let diff = format!("{headers}\n\n{metadata}\n{body}");
        assert_eq!(parse(&diff).unwrap(), expected);
        assert_eq!(parse_diff_block(&diff).unwrap(), expected);
        assert!(parse(&format!("{headers}\n{body}\n{metadata}")).is_err());
    }

    #[test]
    fn indented_diff_preserves_context_and_following_plain_commands() {
        let markdown = concat!(
            "  --- a/x\n  +++ b/x\n  @@ -1,2 +1,2 @@\n",
            "   DELETE y\n  -  old\n  +  new\n",
            "MOVE a TO b\n",
        );
        let ops = parse(markdown).unwrap();
        let [IntermediateOperation::Modify { hunks, .. }, IntermediateOperation::Move { from_path, to_path }] =
            &ops[..]
        else {
            panic!("unexpected operations: {ops:?}");
        };
        assert_eq!(hunks[0].search, "DELETE y\n  old");
        assert_eq!(hunks[0].replace_lines, ["DELETE y", "  new"]);
        assert_eq!(from_path, "a");
        assert_eq!(to_path, "b");
    }

    #[test]
    fn raw_diff_owns_its_hunks_and_leaves_following_markdown_intact() {
        let markdown = concat!(
            "```txt\nnote\n```\n",
            "diff --git a/x b/x\ndeleted file mode 100644\nindex e4567..00000\n",
            "--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n- DELETE y\n",
            "\n@@ -2 +0,0 @@\n- MOVE a TO b\n\\ No newline at end of file\n",
            "--- a/doc\n+++ b/doc\n@@ -1,3 +1,3 @@\n ```\n DELETE hidden\n-old\n+new\n",
            "MOVE before TO after\n",
            "And one more file\nREWRITE z\n```txt\nhello\n```",
        );
        let ops = parse(markdown).unwrap();
        let [IntermediateOperation::Delete {
            file_path,
            expected_preimage: Some(preimage),
        }, IntermediateOperation::Modify { file_path: doc, .. }, IntermediateOperation::Move { from_path, to_path }, IntermediateOperation::Rewrite {
            file_path: z,
            content,
            ..
        }] = &ops[..]
        else {
            panic!("unexpected operations: {ops:?}");
        };
        assert_eq!(file_path, "x");
        assert!(preimage.matches(" DELETE y\n MOVE a TO b"));
        assert_eq!(doc, "doc");
        assert_eq!(from_path, "before");
        assert_eq!(to_path, "after");
        assert_eq!(z, "z");
        assert_eq!(content, "hello");
    }

    #[test]
    fn counted_hunk_consumes_header_like_lines_before_switching_files() {
        let diff = r"--- a/query.sql
+++ b/query.sql
@@ -1,2 +1,2 @@ optional section
-SELECT foo
--- old comment
+++ new value
+SELECT bar
--- a/other.sql
+++ b/other.sql
@@ -1 +1 @@
-old
\ No newline at end of file
+new
\ No newline at end of file";
        let ops = parse(diff).unwrap();
        let [IntermediateOperation::Modify {
            file_path, hunks, ..
        }, IntermediateOperation::Modify {
            file_path: other, ..
        }] = &ops[..]
        else {
            panic!("unexpected operations: {ops:?}");
        };
        assert_eq!(file_path, "query.sql");
        assert_eq!(other, "other.sql");
        let applied = crate::core::patch_engine::apply_hunks(
            "SELECT foo\n-- old comment\n",
            hunks,
            file_path,
        )
        .unwrap();
        assert_eq!(applied.content, "++ new value\nSELECT bar\n");
        assert_eq!(applied.telemetry.confidence, 1.0);
    }

    #[test]
    fn counted_hunk_rejects_truncation_and_overruns_in_all_formats() {
        for body in [
            "@@ -1,2 +1,2 @@\n-old\n+new",
            "@@ -1 +1 @@\n-old",
            "@@ -1 +1 @@\n-old\n+new\n+extra",
            "@@ -1 +1 @@\n-old\n+new\n--- extra\n+++ extra",
            "@@ -1 +1,2 @@\n-old\n-extra\n+new\n+added",
            "@@ -1,0 +1 @@\n context",
            "@@ -1 +1,2 @@\n-old\n+new\n@@ -2 +2 @@\n-a\n+b",
            "@@ -1 +1,2 @@\n-old\n+new\ndiff --git a/x b/x",
            "@@ -1,two +1 @@\n-old\n+new",
        ] {
            let diff = format!("--- a/x\n+++ b/x\n{body}");
            for md in [
                diff.clone(),
                format!("```diff\n{diff}\n```"),
                format!("MODIFY x\n```patch\n{diff}\n```"),
            ] {
                assert!(parse(&md).is_err(), "{md}");
            }
        }
    }

    #[test]
    fn creation_and_deletion_hunks_reject_context_and_opposite_side_lines() {
        for (headers, kind, invalid_bodies) in [
            (
                "--- a/x\n+++ /dev/null",
                "deletion",
                [
                    "@@ -1 +1 @@\n-old\n+new",
                    "@@ -1 +0,0 @@\n old",
                    "@@\n-old\n+new",
                    " old",
                ],
            ),
            (
                "--- /dev/null\n+++ b/x",
                "creation",
                [
                    "@@ -1 +1 @@\n-old\n+new",
                    "@@ -0,0 +1 @@\n new",
                    "@@\n+new\n-old",
                    " new",
                ],
            ),
        ] {
            for body in invalid_bodies {
                let diff = format!("{headers}\n{body}");
                let err = parse(&diff).unwrap_err();
                assert!(err.to_string().contains(kind), "{diff}: {err}");
            }
        }
    }

    #[test]
    fn deletion_preimage_distinguishes_multiple_hunks_empty_files_and_directives() {
        let diff = "--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n@@ -2,2 +0,0 @@\n-\n-two\n\\ No newline at end of file\n--- a/empty\n+++ /dev/null";
        assert_eq!(
            parse(diff).unwrap(),
            [
                IntermediateOperation::Delete {
                    file_path: "x".into(),
                    expected_preimage: Some(DeletionPreimage {
                        lines: vec!["one".into(), "".into(), "two".into()],
                        no_trailing_newline: true,
                        allow_empty_only: false,
                    }),
                },
                IntermediateOperation::Delete {
                    file_path: "empty".into(),
                    expected_preimage: Some(DeletionPreimage {
                        lines: vec![],
                        no_trailing_newline: true,
                        allow_empty_only: true,
                    }),
                },
            ]
        );
        assert_eq!(
            parse("DELETE x").unwrap(),
            [IntermediateOperation::Delete {
                file_path: "x".into(),
                expected_preimage: None,
            }]
        );
    }

    #[test]
    fn explicit_create_and_rewrite_keep_their_original_preconditions() {
        for command in ["CREATE", "REWRITE"] {
            let markdown = format!("{command} x\n```\nnew\n```");
            assert_eq!(
                parse(&markdown).unwrap(),
                [IntermediateOperation::Rewrite {
                    file_path: "x".into(),
                    content: "new".into(),
                    is_new_file: command == "CREATE",
                    require_absent: false,
                }]
            );
        }
    }

    #[test]
    fn numbered_new_file_respects_zero_range_and_final_newline_marker() {
        let diff =
            "--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+++ content\n\\ No newline at end of file";
        assert_eq!(
            parse(diff).unwrap(),
            [IntermediateOperation::Rewrite {
                file_path: "x".into(),
                content: "++ content".into(),
                is_new_file: true,
                require_absent: true,
            }]
        );
    }

    #[test]
    fn unnumbered_hunks_allow_sql_removals() {
        for header in ["@@\n", "@@ ... @@\n", ""] {
            let diff =
                format!("--- a/x\n+++ b/x\n{header}-SELECT foo\n--- old comment\n+++ new value\n+SELECT bar");
            let ops = parse(&diff).unwrap();
            let [IntermediateOperation::Modify { hunks, .. }] = &ops[..] else {
                panic!("unexpected operations: {ops:?}");
            };
            assert_eq!(hunks[0].search, "SELECT foo\n-- old comment");
            assert_eq!(hunks[0].replace_lines, ["++ new value", "SELECT bar"]);
        }
    }

    #[test]
    fn test_parser_and_patch_unified_diff() {
        let md = r#"Here is the fix:
```diff
--- a/src/hello.ts
+++ b/src/hello.ts
@@ -1,3 +1,3 @@
 export function hello() {
-  return 'world';
+  return 'wizard';
 }
```
"#;
        let ops = parse(md).unwrap();
        assert_eq!(ops.len(), 1);
        match &ops[0] {
            IntermediateOperation::Modify {
                file_path, hunks, ..
            } => {
                assert_eq!(file_path, "src/hello.ts");
                assert_eq!(hunks.len(), 1);
                assert_eq!(hunks[0].line_hint, Some(1));
                assert_eq!(
                    hunks[0].unified_context.as_deref(),
                    Some(&[(0, 0), (2, 2)][..])
                );
                assert!(hunks[0].search.contains("return 'world';"));
                assert_eq!(hunks[0].replace_lines[1], "  return 'wizard';");
            }
            other => panic!("expected Modify, got {:?}", other),
        }
    }

    #[test]
    fn test_parser_and_patch_multiple_modify_blocks_same_file() {
        let md = concat!(
            "MODIFY src/app.ts\n```ts\n",
            "<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE\n",
            "```\n\n",
            "MODIFY src/app.ts\n```ts\n",
            "<<<<<<< SEARCH\nconst b = 10;\n=======\nconst b = 20;\n>>>>>>> REPLACE\n",
            "```\n",
        );
        let ops = parse(md).unwrap();
        assert_eq!(ops.len(), 2);
    }

    #[test]
    fn test_parser_and_patch_headerless_udiff_h() {
        let md = r#"```diff
--- a/src/spell.rs
+++ b/src/spell.rs
@@
 fn mana() -> u32 {
-    10
+    42
 }
```
"#;
        let ops = parse(md).unwrap();
        assert_eq!(ops.len(), 1);
        match &ops[0] {
            IntermediateOperation::Modify {
                file_path, hunks, ..
            } => {
                assert_eq!(file_path, "src/spell.rs");
                assert_eq!(hunks.len(), 1);
                assert_eq!(hunks[0].line_hint, None);
                assert!(hunks[0].unified_context.is_some());
                assert_eq!(hunks[0].replace_lines[1], "    42");
            }
            other => panic!("expected Modify, got {:?}", other),
        }
    }

    #[test]
    fn test_parser_and_patch_aider_path_heading() {
        let md = concat!(
            "### `src/magic.ts`\n```ts\n",
            "<<<<<<< SEARCH\nexport const level = 1;\n",
            "=======\nexport const level = 99;\n>>>>>>> REPLACE\n",
            "```\n",
        );
        let ops = parse(md).unwrap();
        assert_eq!(ops.len(), 1);
        match &ops[0] {
            IntermediateOperation::Modify { file_path, .. } => {
                assert_eq!(file_path, "src/magic.ts");
            }
            other => panic!("expected Modify, got {:?}", other),
        }
    }
}
