use crate::types::{
    ConstellationEdge, ConstellationNode, IgnoreSettings, IncantationResult, RepoConstellation,
    SkeletonResult, SummonedFile,
};
use crate::types::{HarnessFile, HarnessFileMode, HarnessPackedFile};
pub use crate::types::{HarnessPackMode, HarnessPackResult};
use anyhow::{ensure, Result};
use ignore::WalkBuilder;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_GRAPH_FILES: usize = 12_000;
const MAX_REPRO_ENRICH_BYTES: usize = 64 * 1024;

fn normalize_path_str(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn is_non_code_doc_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "md" | "mdx" | "txt" | "json"
    )
}

fn is_code_extension(ext: &str) -> bool {
    is_source_extension(ext)
        && !matches!(
            ext.to_ascii_lowercase().as_str(),
            "md" | "mdx" | "rst" | "txt" | "json" | "yaml" | "yml" | "toml"
        )
}

fn is_auxiliary_pack_path(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    let ext = Path::new(&lower)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if matches!(ext, "md" | "mdx" | "rst" | "txt" | "html" | "htm") {
        return true;
    }
    lower
        .rsplit_once('/')
        .map(|(dir, _)| dir)
        .is_some_and(|dir| {
            dir.split('/').any(|seg| {
                matches!(
                    seg,
                    "docs" | "examples" | "example" | "fixtures" | "testdata" | "__fixtures__"
                )
            })
        })
}

fn is_root_reproduce_py(rel_path: &str) -> bool {
    !rel_path.contains('/') && rel_path.eq_ignore_ascii_case("reproduce.py")
}

fn is_root_reproduction_md(rel_path: &str) -> bool {
    !rel_path.contains('/') && rel_path.eq_ignore_ascii_case("reproduction.md")
}

fn is_root_repro_file(rel_path: &str) -> bool {
    is_root_reproduce_py(rel_path) || is_root_reproduction_md(rel_path)
}

fn is_in_editable_root(rel_path: &str, editable_root: Option<&str>) -> bool {
    editable_root.is_some_and(|prefix| {
        rel_path
            .strip_prefix(prefix)
            .is_some_and(|r| r.starts_with('/'))
    })
}

fn is_source_extension(ext: &str) -> bool {
    matches!(
        ext.to_lowercase().as_str(),
        "ts" | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "rs"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "swift"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "cc"
            | "cs"
            | "rb"
            | "php"
            | "vue"
            | "svelte"
            | "css"
            | "scss"
            | "toml"
            | "json"
            | "yaml"
            | "yml"
            | "md"
            | "mdx"
    )
}

fn is_lockfile_or_generated(rel_path: &str) -> bool {
    let lower = rel_path.to_lowercase();
    lower.ends_with("lock.yaml")
        || lower.ends_with("lock.json")
        || lower.ends_with("cargo.lock")
        || lower.ends_with("yarn.lock")
        || lower.ends_with(".min.js")
        || lower.ends_with(".min.css")
        || lower.ends_with(".map")
        || lower.contains("/dist/")
        || lower.contains("/build/")
}

/// Code + CJK aware token estimator (more accurate than naive chars/4).
pub fn estimate_tokens_smart(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut tokens: f64 = 0.0;
    let mut in_word = false;
    let mut word_len = 0usize;

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            if !in_word {
                in_word = true;
                word_len = 1;
            } else {
                word_len += 1;
            }
        } else {
            if in_word {
                // Identifiers split roughly every ~5 chars in BPE (cl100k/o200k)
                tokens += ((word_len as f64) / 5.0).ceil().max(1.0);
                in_word = false;
                word_len = 0;
            }
            if ch.is_whitespace() {
                if ch == '\n' {
                    tokens += 0.35;
                }
            } else if ch as u32 >= 0x2E80 {
                // CJK / fullwidth chars average ~0.75-1.1 tokens each in modern BPE
                tokens += 0.9;
            } else {
                // Code punctuation/operators often become individual tokens or short pairs
                tokens += 0.55;
            }
        }
    }
    if in_word {
        tokens += ((word_len as f64) / 5.0).ceil().max(1.0);
    }

    tokens.ceil() as usize
}

// Keep quoted strings intact and skip comments, including in JSONC tsconfig files.
fn js_tokens(mut rest: &str) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || loop {
        rest = rest.trim_start();
        if let Some(comment) = rest.strip_prefix("//") {
            rest = comment.split_once('\n')?.1;
            continue;
        }
        if let Some(comment) = rest.strip_prefix("/*") {
            rest = comment.split_once("*/")?.1;
            continue;
        }
        let mut chars = rest.char_indices();
        let (_, first) = chars.next()?;
        let end = match first {
            '\'' | '"' | '`' => {
                let mut end = rest.len();
                while let Some((i, ch)) = chars.next() {
                    if ch == '\\' {
                        chars.next();
                    } else if ch == first {
                        end = i + 1;
                        break;
                    }
                }
                end
            }
            c if c.is_alphanumeric() || matches!(c, '_' | '$') => chars
                .find(|(_, c)| !c.is_alphanumeric() && !matches!(c, '_' | '$'))
                .map_or(rest.len(), |(i, _)| i),
            _ => first.len_utf8(),
        };
        let token = &rest[..end];
        rest = &rest[end..];
        return Some(token);
    })
}

fn extract_js_ts_imports(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    let (mut before, mut prev) = ("", "");
    for token in js_tokens(content) {
        // Static imports and re-exports end in `from "…"`, independent of
        // newlines or the shape of the preceding type/binding list.
        if matches!(prev, "from" | "import")
            || (prev == "(" && matches!(before, "import" | "require"))
        {
            if let Some(spec) = token
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .or_else(|| token.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            {
                out.push(spec.to_owned());
            }
        }
        (before, prev) = (prev, token);
    }
    out
}

struct JsAlias {
    pattern: String,
    targets: Vec<String>,
}

fn load_js_aliases(root: &Path) -> Vec<JsAlias> {
    let mut aliases = Vec::new();
    for (file, pointer) in [
        ("package.json", "/imports"),
        ("tsconfig.json", "/compilerOptions/paths"),
    ] {
        let path = root.join(file);
        if !path
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE_BYTES)
        {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(path) else {
            continue;
        };
        let mut tokens = js_tokens(&content).peekable();
        let mut json = String::new();
        while let Some(token) = tokens.next() {
            if token != "," || !matches!(tokens.peek(), Some(&"}" | &"]")) {
                json.push_str(token);
            }
        }
        let Ok(config) = serde_json::from_str::<serde_json::Value>(&json) else {
            continue;
        };
        let Some(rules) = config.pointer(pointer).and_then(|v| v.as_object()) else {
            continue;
        };
        let base = config
            .pointer("/compilerOptions/baseUrl")
            .and_then(|v| v.as_str())
            .unwrap_or(".");
        for (pattern, value) in rules {
            let values = value
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(std::slice::from_ref(value));
            let targets: Vec<_> = values
                .iter()
                .filter_map(|v| v.as_str())
                .map(|target| format!("{base}/{target}"))
                .collect();
            if !targets.is_empty() {
                aliases.push(JsAlias {
                    pattern: pattern.clone(),
                    targets,
                });
            }
        }
    }
    for (pattern, target) in [
        ("#ui/*", "src/ui/*"),
        ("#lib/*", "src/lib/*"),
        ("@/*", "src/*"),
        ("~/*", "src/*"),
    ] {
        if !aliases.iter().any(|a| a.pattern == pattern) {
            aliases.push(JsAlias {
                pattern: pattern.into(),
                targets: vec![target.into()],
            });
        }
    }
    // Exact rules precede wildcard rules, then prefer the longest matching prefix.
    aliases.sort_by_key(|a| std::cmp::Reverse(a.pattern.find('*').unwrap_or(usize::MAX)));
    aliases
}

fn resolve_js_import(
    parent: &Path,
    spec: &str,
    aliases: &[JsAlias],
    files: &HashMap<String, usize>,
) -> Option<usize> {
    let resolve = |path: &str| {
        let mut parts = Vec::new();
        for part in path.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    parts.pop()?;
                }
                _ => parts.push(part),
            }
        }
        let base = parts.join("/");
        if let Some(&index) = files.get(&base) {
            return Some(index);
        }
        for suffix in ["", "/index"] {
            for ext in [
                "ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "json", "vue", "svelte",
            ] {
                if let Some(&index) = files.get(&format!("{base}{suffix}.{ext}")) {
                    return Some(index);
                }
            }
        }
        None
    };
    if spec.starts_with("./") || spec.starts_with("../") {
        return resolve(&normalize_path_str(&parent.join(spec)));
    }
    for alias in aliases {
        let capture = match alias.pattern.split_once('*') {
            Some((prefix, suffix)) => spec
                .strip_prefix(prefix)
                .and_then(|s| s.strip_suffix(suffix)),
            None => (alias.pattern == spec).then_some(""),
        };
        if let Some(capture) = capture {
            return alias
                .targets
                .iter()
                .find_map(|target| resolve(&target.replace('*', capture)));
        }
    }
    None
}

fn extract_rust_imports(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("mod ")
            .or_else(|| trimmed.strip_prefix("pub mod "))
            .or_else(|| trimmed.strip_prefix("pub(crate) mod "))
        {
            let name = rest.trim_end_matches(';').trim();
            if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                out.push(format!("rust_mod:{}", name));
            }
        } else if let Some(rest) = trimmed
            .strip_prefix("use crate::")
            .or_else(|| trimmed.strip_prefix("pub use crate::"))
        {
            let path_part = rest.split([';', '{', ' ']).next().unwrap_or("");
            let segs: Vec<&str> = path_part.split("::").filter(|s| !s.is_empty()).collect();
            if !segs.is_empty() {
                out.push(format!("rust_crate:{}", segs.join("/")));
            }
        }
    }
    out
}

fn extract_python_imports(content: &str) -> Vec<String> {
    let mut imports = Vec::new();
    let mut lines = content.lines();
    while let Some(line) = lines.next() {
        let line = line.split('#').next().unwrap_or_default().trim();
        let (module, names) = if let Some(rest) = line.strip_prefix("from ") {
            let Some((module, names)) = rest.split_once(" import ") else {
                continue;
            };
            let module = module.trim();
            imports.push(format!("py:{module}"));
            (module, names)
        } else if let Some(names) = line.strip_prefix("import ") {
            ("", names)
        } else {
            continue;
        };
        let mut names = names.trim().to_owned();
        while (names.starts_with('(') && !names.contains(')')) || names.ends_with('\\') {
            let Some(next) = lines.next() else { break };
            names.push(' ');
            names.push_str(next.split('#').next().unwrap_or_default().trim());
        }
        for item in names.trim_matches(['(', ')']).split(',') {
            let Some(name) = item
                .trim_start_matches([' ', '\\'])
                .split_whitespace()
                .next()
            else {
                continue;
            };
            if name != "*" {
                let sep = if module.is_empty() || module.ends_with('.') {
                    ""
                } else {
                    "."
                };
                imports.push(format!("py:{module}{sep}{name}"));
            }
        }
    }
    imports.sort_unstable();
    imports.dedup();
    imports
}

// Store ambiguity explicitly. A file in another package with the same suffix
// must never win based on directory traversal order.
fn python_suffixes(paths: &HashMap<String, usize>) -> HashMap<&str, Option<usize>> {
    let mut suffixes = HashMap::new();
    for (path, &index) in paths {
        let Some(module) = path
            .strip_suffix("/__init__.py")
            .or_else(|| path.strip_suffix(".py"))
        else {
            continue;
        };
        for (slash, _) in module.match_indices('/') {
            suffixes
                .entry(&module[slash + 1..])
                .and_modify(|entry| *entry = None)
                .or_insert(Some(index));
        }
    }
    suffixes
}

fn is_keyword(ident: &str) -> bool {
    matches!(
        ident,
        "const"
            | "function"
            | "return"
            | "export"
            | "import"
            | "default"
            | "interface"
            | "type"
            | "class"
            | "async"
            | "await"
            | "struct"
            | "enum"
            | "trait"
            | "impl"
            | "self"
            | "Self"
            | "true"
            | "false"
            | "null"
            | "undefined"
            | "void"
            | "string"
            | "number"
            | "boolean"
            | "Result"
            | "Option"
            | "String"
            | "Vec"
            | "HashMap"
            | "Promise"
            | "Error"
            | "React"
            | "Props"
            | "State"
            | "from"
            | "into"
            | "clone"
            | "unwrap"
            | "match"
            | "while"
            | "index"
            | "main"
            | "test"
            | "tests"
            | "data"
            | "value"
            | "item"
            | "items"
    )
}

pub(super) fn extract_defined_symbols(content: &str, ext: &str) -> Vec<String> {
    let mut syms = HashSet::new();
    for line in content.lines() {
        let t = line.trim();
        let after_kw = match ext {
            "rs" => t
                .strip_prefix("pub async fn ")
                .or_else(|| t.strip_prefix("pub fn "))
                .or_else(|| t.strip_prefix("pub(crate) async fn "))
                .or_else(|| t.strip_prefix("pub(crate) fn "))
                .or_else(|| t.strip_prefix("pub(super) async fn "))
                .or_else(|| t.strip_prefix("pub(super) fn "))
                .or_else(|| t.strip_prefix("pub struct "))
                .or_else(|| t.strip_prefix("pub(crate) struct "))
                .or_else(|| t.strip_prefix("pub enum "))
                .or_else(|| t.strip_prefix("pub(crate) enum "))
                .or_else(|| t.strip_prefix("pub trait "))
                .or_else(|| t.strip_prefix("pub type "))
                .or_else(|| t.strip_prefix("struct "))
                .or_else(|| t.strip_prefix("enum "))
                .or_else(|| t.strip_prefix("trait "))
                .or_else(|| t.strip_prefix("type "))
                .or_else(|| t.strip_prefix("async fn "))
                .or_else(|| t.strip_prefix("fn ")),
            "py" => t
                .strip_prefix("def ")
                .or_else(|| t.strip_prefix("async def "))
                .or_else(|| t.strip_prefix("class ")),
            "go" => {
                if let Some(rest) = t.strip_prefix("func ") {
                    if let Some(after_recv) = rest.strip_prefix('(') {
                        after_recv
                            .split_once(')')
                            .map(|(_, tail)| tail.trim_start())
                    } else {
                        Some(rest)
                    }
                } else {
                    t.strip_prefix("type ")
                }
            }
            _ => t
                .strip_prefix("export async function ")
                .or_else(|| t.strip_prefix("export function "))
                .or_else(|| t.strip_prefix("export default function "))
                .or_else(|| t.strip_prefix("export const "))
                .or_else(|| t.strip_prefix("export interface "))
                .or_else(|| t.strip_prefix("export type "))
                .or_else(|| t.strip_prefix("export class "))
                .or_else(|| t.strip_prefix("interface "))
                .or_else(|| t.strip_prefix("function "))
                .or_else(|| t.strip_prefix("class ")),
        };

        if let Some(rest) = after_kw {
            let ident: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if ident.len() >= 2 && !is_keyword(&ident) {
                syms.insert(ident);
            }
        }
    }
    syms.into_iter().collect()
}

fn extract_identifiers(content: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    let mut cur = String::new();
    for ch in content.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cur.push(ch);
        } else if !cur.is_empty() {
            if cur.len() >= 4
                && cur
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && !is_keyword(&cur)
            {
                set.insert(cur.clone());
            }
            cur.clear();
        }
    }
    if cur.len() >= 4 && !is_keyword(&cur) {
        set.insert(cur);
    }
    set
}

fn resolve_import_target(
    source_rel: &str,
    spec: &str,
    rel_to_idx: &HashMap<String, usize>,
    aliases: &[JsAlias],
    suffixes: &HashMap<&str, Option<usize>>,
) -> Option<usize> {
    let parent = Path::new(source_rel).parent().unwrap_or(Path::new(""));
    let mut candidates: Vec<String> = Vec::new();

    if let Some(mod_name) = spec.strip_prefix("rust_mod:") {
        let base = if parent.as_os_str().is_empty() {
            mod_name.to_string()
        } else {
            normalize_path_str(&parent.join(mod_name))
        };
        candidates.push(format!("{}.rs", base));
        candidates.push(format!("{}/mod.rs", base));
    } else if let Some(crate_path) = spec.strip_prefix("rust_crate:") {
        // Find rust src prefix (e.g. "src-tauri/src" or "src")
        let src_prefix = if let Some(pos) = source_rel.find("/src/") {
            &source_rel[..pos + 5]
        } else if source_rel.starts_with("src/") {
            "src/"
        } else {
            ""
        };
        let segs: Vec<&str> = crate_path.split('/').collect();
        for take in (1..=segs.len()).rev() {
            let joined = segs[..take].join("/");
            candidates.push(format!("{}{}.rs", src_prefix, joined));
            candidates.push(format!("{}{}/mod.rs", src_prefix, joined));
        }
    } else if let Some(module) = spec.strip_prefix("py:") {
        let name = module.trim_start_matches('.');
        let dots = module.len() - name.len();
        let name = name.replace('.', "/");
        let lookup = |base: &str| {
            rel_to_idx
                .get(&format!("{base}.py"))
                .or_else(|| rel_to_idx.get(&format!("{base}/__init__.py")))
                .copied()
        };
        if dots > 0 {
            let base = parent.ancestors().nth(dots - 1)?;
            if name.is_empty() {
                return rel_to_idx
                    .get(&normalize_path_str(&base.join("__init__.py")))
                    .copied();
            }
            return lookup(&normalize_path_str(&base.join(name)));
        }
        return lookup(&name)
            .or_else(|| lookup(&format!("src/{name}")))
            .or_else(|| suffixes.get(name.as_str()).copied().flatten());
    } else {
        return resolve_js_import(parent, spec, aliases, rel_to_idx);
    }

    for cand in candidates {
        if let Some(&idx) = rel_to_idx.get(&cand) {
            return Some(idx);
        }
    }
    None
}

/// Structural code skeletonizer: keeps imports, type/struct/interface/trait definitions,
/// doc comments, and function/method signatures while collapsing implementation bodies.
pub fn skeletonize_content(file_path: &str, content: &str) -> SkeletonResult {
    let original_tokens = estimate_tokens_smart(content);
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let skeleton = match ext.as_str() {
        "py" => skeletonize_python(content),
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "go" | "java" | "kt" | "swift"
        | "c" | "h" | "cpp" | "hpp" | "cc" | "cs" => skeletonize_brace_lang(content, &ext),
        _ => skeletonize_head_tail(content),
    };

    let skeleton_tokens = estimate_tokens_smart(&skeleton);
    // If skeleton doesn't meaningfully save tokens, keep original
    if original_tokens == 0 || skeleton_tokens * 100 >= original_tokens * 92 {
        return SkeletonResult {
            file_path: file_path.to_string(),
            skeleton: content.to_string(),
            original_tokens,
            skeleton_tokens: original_tokens,
            savings_percent: 0.0,
        };
    }

    let savings =
        ((original_tokens.saturating_sub(skeleton_tokens)) as f32 / original_tokens as f32) * 100.0;

    SkeletonResult {
        file_path: file_path.to_string(),
        skeleton,
        original_tokens,
        skeleton_tokens,
        savings_percent: (savings * 10.0).round() / 10.0,
    }
}

fn count_brace_delta(line: &str, ext: &str, in_block_comment: &mut bool) -> i32 {
    let mut delta = 0i32;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut prev_escape = false;
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if *in_block_comment {
            if ch == '*' && i + 1 < chars.len() && chars[i + 1] == '/' {
                *in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if !in_single && !in_double && !in_backtick {
            if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
                break; // line comment
            }
            if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
                *in_block_comment = true;
                i += 2;
                continue;
            }
        }
        if prev_escape {
            prev_escape = false;
            i += 1;
            continue;
        }
        if ch == '\\' && (in_single || in_double || in_backtick) {
            prev_escape = true;
            i += 1;
            continue;
        }
        if ch == '\'' && !in_double && !in_backtick {
            if ext == "rs" && !in_single {
                // Distinguish Rust char literal ('x' / '\n') from lifetime ('a / 'static)
                let is_char_lit =
                    (i + 2 < chars.len() && chars[i + 1] != '\\' && chars[i + 2] == '\'')
                        || (i + 3 < chars.len() && chars[i + 1] == '\\' && chars[i + 3] == '\'');
                if is_char_lit {
                    in_single = true;
                }
            } else {
                in_single = !in_single;
            }
        } else if ch == '"' && !in_single && !in_backtick {
            in_double = !in_double;
        } else if ch == '`' && !in_single && !in_double && ext != "rs" {
            in_backtick = !in_backtick;
        } else if !in_single && !in_double && !in_backtick {
            if ch == '{' {
                delta += 1;
            } else if ch == '}' {
                delta -= 1;
            }
        }
        i += 1;
    }
    delta
}

fn is_structural_keep_line(trimmed: &str, ext: &str) -> bool {
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("///")
        || trimmed.starts_with("//!")
        || trimmed.starts_with("/**")
        || trimmed.starts_with("#[")
        || trimmed.starts_with("@")
        || trimmed.starts_with("import ")
        || trimmed.starts_with("use ")
        || trimmed.starts_with("mod ")
        || trimmed.starts_with("pub mod ")
        || trimmed.starts_with("pub use ")
        || trimmed.starts_with("package ")
        || trimmed.starts_with("#include")
    {
        return true;
    }
    if ext == "rs" {
        return trimmed.starts_with("pub ")
            || trimmed.starts_with("fn ")
            || trimmed.starts_with("async fn ")
            || trimmed.starts_with("struct ")
            || trimmed.starts_with("enum ")
            || trimmed.starts_with("trait ")
            || trimmed.starts_with("impl")
            || trimmed.starts_with("type ")
            || trimmed.starts_with("const ");
    }
    trimmed.starts_with("export ")
        || trimmed.starts_with("interface ")
        || trimmed.starts_with("type ")
        || trimmed.starts_with("class ")
        || trimmed.starts_with("function ")
        || trimmed.starts_with("async function ")
        || trimmed.starts_with("func ")
        || trimmed.starts_with("const ")
}

fn is_type_container_start(trimmed: &str) -> bool {
    trimmed.starts_with("export interface ")
        || trimmed.starts_with("interface ")
        || trimmed.starts_with("export type ")
        || trimmed.starts_with("type ")
        || trimmed.starts_with("pub struct ")
        || trimmed.starts_with("struct ")
        || trimmed.starts_with("pub enum ")
        || trimmed.starts_with("enum ")
        || trimmed.starts_with("pub trait ")
        || trimmed.starts_with("trait ")
        || trimmed.starts_with("impl")
        || trimmed.starts_with("export class ")
        || trimmed.starts_with("class ")
}

fn skeletonize_brace_lang(content: &str, ext: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    out.push("// [SKELETON VIEW: signatures & types preserved; bodies collapsed]".to_string());

    let mut depth: i32 = 0;
    let mut in_block_comment = false;
    let mut skip_until_depth: Option<i32> = None;
    let mut skipped_lines: usize = 0;
    let mut in_type_container_depth: Option<i32> = None;
    let mut pending_sig_lines = false;

    for line in content.lines() {
        let trimmed = line.trim();
        let delta = count_brace_delta(line, ext, &mut in_block_comment);
        let next_depth = (depth + delta).max(0);

        if let Some(target_depth) = skip_until_depth {
            skipped_lines += 1;
            if next_depth <= target_depth {
                let indent: String = line.chars().take_while(|c| c.is_whitespace()).collect();
                out.push(format!(
                    "{}  /* ... {} lines omitted ... */",
                    indent, skipped_lines
                ));
                out.push(line.to_string());
                skip_until_depth = None;
                skipped_lines = 0;
            }
            depth = next_depth;
            continue;
        }

        if let Some(container_depth) = in_type_container_depth {
            if depth <= container_depth && next_depth <= container_depth {
                in_type_container_depth = None;
            }
        }

        let inside_type = in_type_container_depth.is_some();

        if depth == 0 || (inside_type && depth <= in_type_container_depth.unwrap_or(0) + 1) {
            if is_type_container_start(trimmed) && delta > 0 {
                in_type_container_depth = Some(depth);
                out.push(line.to_string());
                pending_sig_lines = false;
            } else if inside_type {
                // Keep fields & method headers inside structs/enums/interfaces/classes/impls
                let is_method_header = trimmed.contains('(') && delta > 0;
                if is_method_header {
                    out.push(line.to_string());
                    skip_until_depth = Some(depth);
                    skipped_lines = 0;
                } else if !trimmed.is_empty() {
                    out.push(line.to_string());
                }
            } else if is_structural_keep_line(trimmed, ext) || pending_sig_lines {
                out.push(line.to_string());
                if delta > 0 {
                    // Function/const body started -> collapse body
                    skip_until_depth = Some(depth);
                    skipped_lines = 0;
                    pending_sig_lines = false;
                } else if trimmed.ends_with(';') || trimmed.ends_with('}') {
                    pending_sig_lines = false;
                } else if (trimmed.contains('(') && !trimmed.contains(')'))
                    || trimmed.ends_with("=>")
                    || trimmed.ends_with('=')
                {
                    pending_sig_lines = true;
                }
            } else if trimmed == "}" {
                out.push(line.to_string());
            }
        }

        depth = next_depth;
    }

    out.join("\n")
}

fn skeletonize_python(content: &str) -> String {
    let mut out =
        vec!["# [SKELETON VIEW: signatures & classes preserved; bodies collapsed]".to_string()];
    let mut skipping_indent: Option<usize> = None;
    let mut skipped_lines = 0usize;

    for line in content.lines() {
        let trimmed = line.trim();
        let indent = line.len() - line.trim_start().len();

        if let Some(body_owner_indent) = skipping_indent {
            if !trimmed.is_empty() && indent <= body_owner_indent {
                out.push(format!(
                    "{}    # ... {} lines omitted ...",
                    " ".repeat(body_owner_indent),
                    skipped_lines
                ));
                skipping_indent = None;
                skipped_lines = 0;
            } else {
                skipped_lines += 1;
                continue;
            }
        }

        if trimmed.starts_with("import ")
            || trimmed.starts_with("from ")
            || trimmed.starts_with("class ")
            || trimmed.starts_with('@')
        {
            out.push(line.to_string());
        } else if trimmed.starts_with("def ") || trimmed.starts_with("async def ") {
            out.push(line.to_string());
            if trimmed.ends_with(':') {
                skipping_indent = Some(indent);
                skipped_lines = 0;
            }
        } else if indent == 0 && trimmed.contains('=') && !trimmed.starts_with('#') {
            out.push(line.to_string());
        }
    }

    if let Some(body_owner_indent) = skipping_indent {
        out.push(format!(
            "{}    # ... {} lines omitted ...",
            " ".repeat(body_owner_indent),
            skipped_lines
        ));
    }

    out.join("\n")
}

fn skeletonize_head_tail(content: &str) -> String {
    let lines: Vec<&str> = content.lines().collect();
    if lines.len() <= 40 {
        return content.to_string();
    }
    let mut out: Vec<String> = Vec::new();
    out.extend(lines[..20].iter().map(|s| s.to_string()));
    out.push(format!(
        "... ({} middle lines omitted in skeleton view) ...",
        lines.len() - 32
    ));
    out.extend(lines[lines.len() - 12..].iter().map(|s| s.to_string()));
    out.join("\n")
}

pub async fn skeletonize_file(path: &Path) -> Result<SkeletonResult> {
    let path_owned = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let content = std::fs::read_to_string(&path_owned)?;
        Ok(skeletonize_content(
            &normalize_path_str(&path_owned),
            &content,
        ))
    })
    .await?
}

struct IndexedFile {
    abs_path: String,
    rel_path: String,
    ext: String,
    content: String,
    imports: Vec<String>,
    defined_symbols: Vec<String>,
    identifiers: HashSet<String>,
}

fn scan_indexed_files(
    root_path: &Path,
    settings: &IgnoreSettings,
    extract_symbols: bool,
) -> Vec<IndexedFile> {
    let mut builder = WalkBuilder::new(root_path);
    builder.hidden(false).git_ignore(settings.respect_gitignore);
    if !settings.custom_ignore_patterns.is_empty() {
        let _ = builder.add_custom_ignore_patterns(&settings.custom_ignore_patterns);
    }

    let mut files: Vec<IndexedFile> = Vec::new();
    for entry_res in builder.build() {
        if files.len() >= MAX_GRAPH_FILES {
            break;
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let p = entry.path();
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();
        if !is_source_extension(&ext) {
            continue;
        }
        let rel = p
            .strip_prefix(root_path)
            .map(normalize_path_str)
            .unwrap_or_else(|_| normalize_path_str(p));
        if is_lockfile_or_generated(&rel) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.len() > MAX_FILE_BYTES {
                continue;
            }
        }
        let content = match std::fs::read_to_string(p) {
            Ok(c) => c,
            Err(_) => continue,
        };

        let imports = match ext.as_str() {
            "rs" => extract_rust_imports(&content),
            "py" => extract_python_imports(&content),
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "vue" | "svelte" => {
                extract_js_ts_imports(&content)
            }
            _ => vec![],
        };
        let (defined_symbols, identifiers) = if extract_symbols {
            (
                extract_defined_symbols(&content, &ext),
                extract_identifiers(&content),
            )
        } else {
            (vec![], HashSet::new())
        };

        files.push(IndexedFile {
            abs_path: normalize_path_str(p),
            rel_path: rel,
            ext,
            content,
            imports,
            defined_symbols,
            identifiers,
        });
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    files
}

/// Personalized PageRank RepoMap Auto-Summon:
/// Ranks unselected repo files by structural import & symbol relevance to the selected seeds.
pub async fn summon_related_context(
    root_path: &Path,
    selected_paths: Vec<String>,
    settings: IgnoreSettings,
    limit: Option<usize>,
) -> Result<Vec<SummonedFile>> {
    if selected_paths.is_empty() {
        return Ok(vec![]);
    }

    let root_owned = root_path.to_owned();
    let limit = limit.unwrap_or(12).clamp(1, 50);

    tokio::task::spawn_blocking(move || {
        let aliases = load_js_aliases(&root_owned);
        let files = scan_indexed_files(&root_owned, &settings, true);

        let n = files.len();
        if n == 0 {
            return Ok(vec![]);
        }

        let mut rel_to_idx: HashMap<String, usize> = HashMap::with_capacity(n);
        let mut abs_to_idx: HashMap<String, usize> = HashMap::with_capacity(n);
        let mut symbol_definers: HashMap<String, Vec<usize>> = HashMap::new();

        for (idx, f) in files.iter().enumerate() {
            rel_to_idx.insert(f.rel_path.clone(), idx);
            abs_to_idx.insert(f.abs_path.clone(), idx);
            for sym in &f.defined_symbols {
                symbol_definers.entry(sym.clone()).or_default().push(idx);
            }
        }

        // Resolve seed indices
        let mut seed_indices: HashSet<usize> = HashSet::new();
        for sp in &selected_paths {
            let norm = sp.replace('\\', "/");
            if let Some(&idx) = abs_to_idx.get(&norm) {
                seed_indices.insert(idx);
            } else if let Some(rel) = Path::new(&norm)
                .strip_prefix(&root_owned)
                .ok()
                .map(normalize_path_str)
            {
                if let Some(&idx) = rel_to_idx.get(&rel) {
                    seed_indices.insert(idx);
                }
            } else if let Some(&idx) = rel_to_idx.get(&norm) {
                seed_indices.insert(idx);
            }
        }

        if seed_indices.is_empty() {
            return Ok(vec![]);
        }

        // Build weighted graph edges + human-readable reasons from seeds
        let mut adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
        let mut direct_reason: HashMap<usize, (u8, String)> = HashMap::new();

        let suffixes = python_suffixes(&rel_to_idx);
        for (u, file) in files.iter().enumerate() {
            for spec in &file.imports {
                if let Some(v) =
                    resolve_import_target(&file.rel_path, spec, &rel_to_idx, &aliases, &suffixes)
                {
                    if u != v {
                        // Forward dependency (u imports v) and reverse caller edge (v -> u)
                        adj[u].push((v, 1.0));
                        adj[v].push((u, 0.55));

                        if seed_indices.contains(&u) && !seed_indices.contains(&v) {
                            let fname = Path::new(&file.rel_path)
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or(&file.rel_path);
                            direct_reason
                                .entry(v)
                                .or_insert((1, format!("Imported by {}", fname)));
                        }
                        if seed_indices.contains(&v) && !seed_indices.contains(&u) {
                            let fname = Path::new(&files[v].rel_path)
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or(&files[v].rel_path);
                            direct_reason
                                .entry(u)
                                .or_insert((1, format!("Imports {}", fname)));
                        }
                    }
                }
            }
        }

        // Shared rare-symbol edges (max 3 definers to avoid noisy generic names)
        let mut shared_syms_with_seed: HashMap<usize, Vec<String>> = HashMap::new();
        for (sym, definers) in &symbol_definers {
            if definers.len() > 3 {
                continue;
            }
            for &def_idx in definers {
                for (u, file) in files.iter().enumerate() {
                    if u == def_idx {
                        continue;
                    }
                    if file.identifiers.contains(sym) {
                        adj[u].push((def_idx, 0.35));
                        adj[def_idx].push((u, 0.2));
                        if seed_indices.contains(&u) && !seed_indices.contains(&def_idx) {
                            shared_syms_with_seed
                                .entry(def_idx)
                                .or_default()
                                .push(sym.clone());
                        } else if seed_indices.contains(&def_idx) && !seed_indices.contains(&u) {
                            shared_syms_with_seed
                                .entry(u)
                                .or_default()
                                .push(sym.clone());
                        }
                    }
                }
            }
        }

        // Personalized PageRank (damping = 0.85, 18 iterations)
        let damping = 0.85f64;
        let seed_weight = 1.0 / (seed_indices.len() as f64);
        let mut rank = vec![0.0f64; n];
        for &s in &seed_indices {
            rank[s] = seed_weight;
        }

        let out_weight_sum: Vec<f64> = adj
            .iter()
            .map(|edges| edges.iter().map(|&(_, w)| w).sum())
            .collect();

        for _ in 0..18 {
            let mut next_rank = vec![0.0f64; n];
            let mut dangling_mass = 0.0f64;

            for u in 0..n {
                if rank[u] == 0.0 {
                    continue;
                }
                let denom = out_weight_sum[u];
                if denom <= 0.0 {
                    dangling_mass += rank[u];
                } else {
                    for &(v, w) in &adj[u] {
                        next_rank[v] += damping * rank[u] * (w / denom);
                    }
                }
            }

            let teleport_bonus = (1.0 - damping + damping * dangling_mass) * seed_weight;
            for &s in &seed_indices {
                next_rank[s] += teleport_bonus;
            }
            rank = next_rank;
        }

        // Collect & normalize non-seed scores
        let mut candidates: Vec<(usize, f64)> = (0..n)
            .filter(|idx| !seed_indices.contains(idx) && rank[*idx] > 1e-6)
            .map(|idx| (idx, rank[idx]))
            .collect();

        candidates.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        let max_score = candidates.first().map(|c| c.1).unwrap_or(1.0).max(1e-9);
        candidates.truncate(limit);

        let summoned: Vec<SummonedFile> = candidates
            .into_iter()
            .map(|(idx, score)| {
                let f = &files[idx];
                let (hop_distance, reason) = if let Some((hop, r)) = direct_reason.get(&idx) {
                    (*hop, r.clone())
                } else if let Some(syms) = shared_syms_with_seed.get(&idx) {
                    let mut uniq: Vec<String> = syms.clone();
                    uniq.sort();
                    uniq.dedup();
                    uniq.truncate(3);
                    (2, format!("Shares symbols: {}", uniq.join(", ")))
                } else {
                    (2, "2-hop graph neighbor (PageRank)".to_string())
                };

                let skel = skeletonize_content(&f.rel_path, &f.content);
                let normalized_score = ((score / max_score) * 100.0).round() as u32;

                SummonedFile {
                    path: f.abs_path.clone(),
                    relative_path: f.rel_path.clone(),
                    score: normalized_score.clamp(1, 100),
                    hop_distance,
                    reason,
                    estimated_tokens: skel.original_tokens,
                    skeleton_tokens: skel.skeleton_tokens,
                    language: f.ext.clone(),
                }
            })
            .collect();

        Ok(summoned)
    })
    .await?
}

pub(super) fn split_query_terms(prompt: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "the", "and", "for", "with", "this", "that", "from", "into", "when", "where", "make",
        "add", "fix", "use", "using", "update", "change", "please", "should", "would", "could",
        "file", "files", "code", "all", "new", "more", "some", "have", "are", "not", "but",
        "issue", "expected", "behavior", "actual", "must", "only", "there", "also",
    ];
    let mut terms = Vec::new();
    for (segment, text) in prompt.split('`').enumerate() {
        let quoted = segment % 2 == 1;
        for word in text.split(|c: char| !c.is_alphanumeric() && !"_-/.".contains(c)) {
            let word = word.trim_matches(['.', '/', '-']);
            if word.len() < 2 || word.bytes().all(|c| c.is_ascii_digit()) {
                continue;
            }
            let path = word
                .rsplit_once('.')
                .is_some_and(|(_, ext)| is_source_extension(ext));
            let camel = word
                .as_bytes()
                .windows(2)
                .any(|w| w[0].is_ascii_lowercase() && w[1].is_ascii_uppercase());
            let priority = if path {
                0
            } else if quoted || camel || word.contains(['_', '.']) {
                1
            } else if word.len() >= 6 {
                2
            } else {
                3
            };
            let lower = word.to_ascii_lowercase();
            if priority < 2 || !STOP.contains(&lower.as_str()) {
                terms.push((priority, lower));
            }
            // Keep dotted symbol parts intact before also trying their components.
            let stem = if path {
                word.rsplit_once('.').map_or(word, |(stem, _)| stem)
            } else {
                word
            };
            for component in stem.split(['.', '/', '-']) {
                if component.len() >= 2 && component != word && !STOP.contains(&component) {
                    terms.push((2, component.to_ascii_lowercase()));
                }
                let mut part = String::new();
                for c in component.chars().chain(['_']) {
                    if c == '_'
                        || (c.is_ascii_uppercase()
                            && part.ends_with(|ch: char| ch.is_ascii_lowercase()))
                    {
                        if part.len() >= 2 && !STOP.contains(&part.as_str()) {
                            terms.push((
                                if part.len() >= 6 { 3 } else { 4 },
                                part.to_ascii_lowercase(),
                            ));
                        }
                        part.clear();
                    }
                    if c != '_' {
                        part.push(c);
                    }
                }
            }
        }
    }
    // Quoted strings (error messages, reprs, option names) are precise anchors.
    for quoted in quoted_spans(prompt) {
        let lower = quoted.to_ascii_lowercase();
        if quoted.contains(' ') && (8..=80).contains(&quoted.len()) {
            terms.push((1, lower.clone()));
        }
        for word in lower.split(|c: char| !c.is_alphanumeric() && c != '_') {
            if word.len() >= 3 && !word.bytes().all(|c| c.is_ascii_digit()) && !STOP.contains(&word)
            {
                terms.push((1, word.to_owned()));
            }
        }
    }
    terms.sort_by_key(|(priority, term)| (*priority, std::cmp::Reverse(term.len())));
    let mut seen = HashSet::new();
    terms
        .into_iter()
        .map(|(_, term)| term)
        .filter(|t| seen.insert(t.clone()))
        .take(72)
        .collect()
}

/// Contents of double-quoted and single-quoted spans on one line. A single
/// quote only opens after a non-alphanumeric character, so apostrophes in
/// prose ("don't") never start a span.
fn quoted_spans(prompt: &str) -> Vec<&str> {
    let mut spans = Vec::new();
    for line in prompt.lines() {
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let quote = bytes[i];
            let opens = match quote {
                b'"' => true,
                b'\'' => i == 0 || !bytes[i - 1].is_ascii_alphanumeric(),
                _ => false,
            };
            if !opens {
                i += 1;
                continue;
            }
            let Some(len) = line[i + 1..].find(quote as char) else {
                break;
            };
            let end = i + 1 + len;
            let closes = quote == b'"'
                || bytes
                    .get(end + 1)
                    .is_none_or(|b| !b.is_ascii_alphanumeric());
            if closes && (2..=100).contains(&len) {
                spans.push(&line[i + 1..end]);
                i = end + 1;
            } else {
                i += 1;
            }
        }
    }
    spans
}

/// Quoted, backticked and path-like terms weigh more during ranking.
fn strong_query_terms(prompt: &str) -> HashSet<String> {
    let mut strong: HashSet<String> = quoted_spans(prompt)
        .into_iter()
        .chain(prompt.split('`').skip(1).step_by(2))
        .flat_map(|span| {
            let lower = span.to_ascii_lowercase();
            let mut out = vec![lower.clone()];
            out.extend(
                lower
                    .split(|c: char| !c.is_alphanumeric() && !"_./".contains(c))
                    .filter(|w| w.len() >= 3)
                    .map(str::to_owned),
            );
            out
        })
        .collect();
    for word in prompt.split(|c: char| c.is_whitespace() || "()[]{},;:'\"`".contains(c)) {
        let word = word.trim_matches(['.', '/', '-']);
        if word.contains(['/', '.']) && word.len() >= 3 {
            strong.insert(word.to_ascii_lowercase());
        }
    }
    strong
}

/// Candidate files for a dotted Python module path such as `pkg.sub.mod.Class`.
fn module_paths(term: &str) -> Vec<String> {
    if term.contains(['/', ' ']) || !term.contains('.') {
        return vec![];
    }
    let parts: Vec<_> = term.split('.').collect();
    if parts.len() < 2
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.chars().all(|c| c.is_alphanumeric() || c == '_'))
        || parts
            .last()
            .is_some_and(|ext| is_source_extension(ext) && parts.len() == 2)
    {
        return vec![];
    }
    let mut out = Vec::new();
    for k in (2..=parts.len()).rev() {
        let base = parts[..k].join("/");
        out.push(format!("{base}.py"));
        out.push(format!("{base}/__init__.py"));
    }
    out
}

fn query_sections(prompt: &str) -> Vec<Vec<String>> {
    let mut sections = Vec::new();
    let mut current = String::new();
    for line in prompt.lines().chain([""]) {
        let line = line.trim();
        let item = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let boundary = line.is_empty()
            || line.starts_with("##")
            || (item.len() < line.len() && (item.starts_with(". ") || item.starts_with(") ")));
        if boundary && !current.is_empty() {
            let terms = split_query_terms(&current);
            if !terms.is_empty() {
                sections.push(terms);
            }
            current.clear();
        }
        if !line.is_empty() {
            current.push_str(line);
            current.push('\n');
        }
    }
    sections
}

// Match whole words and identifier components. ASCII folding keeps byte
// offsets valid when checking camelCase boundaries against the original.
fn boundary_hits(original: &str, lower: &str, term: &str) -> usize {
    let bytes = original.as_bytes();
    let boundary = |i: usize| {
        i == 0
            || i == bytes.len()
            || !bytes[i - 1].is_ascii_alphanumeric()
            || !bytes[i].is_ascii_alphanumeric()
            || (bytes[i - 1].is_ascii_lowercase() && bytes[i].is_ascii_uppercase())
            || (bytes[i - 1].is_ascii_uppercase()
                && bytes[i].is_ascii_uppercase()
                && bytes.get(i + 1).is_some_and(u8::is_ascii_lowercase))
    };
    lower
        .match_indices(term)
        .filter(|(i, _)| boundary(*i) && boundary(i + term.len()))
        .take(20)
        .count()
}

struct RankedFile {
    index: usize,
    score: f64,
    explicit: bool,
    hits: Vec<String>,
}

fn is_repro_external_pkg(pkg: &str) -> bool {
    matches!(
        pkg,
        "os" | "sys"
            | "re"
            | "io"
            | "abc"
            | "csv"
            | "json"
            | "math"
            | "time"
            | "copy"
            | "enum"
            | "glob"
            | "site"
            | "typing"
            | "random"
            | "shutil"
            | "struct"
            | "ctypes"
            | "pickle"
            | "pprint"
            | "pathlib"
            | "logging"
            | "inspect"
            | "hashlib"
            | "decimal"
            | "numbers"
            | "asyncio"
            | "pytest"
            | "unittest"
            | "argparse"
            | "warnings"
            | "tempfile"
            | "datetime"
            | "platform"
            | "textwrap"
            | "functools"
            | "itertools"
            | "fractions"
            | "traceback"
            | "importlib"
            | "threading"
            | "subprocess"
            | "statistics"
            | "collections"
            | "dataclasses"
            | "concurrent"
            | "multiprocessing"
            | "numpy"
            | "np"
            | "scipy"
            | "pandas"
            | "pd"
            | "matplotlib"
            | "plt"
            | "torch"
            | "sklearn"
            | "sympy"
            | "jax"
            | "numba"
            | "h5py"
            | "yaml"
            | "toml"
            | "tqdm"
            | "requests"
            | "pil"
            | "cv2"
            | "seaborn"
            | "plotly"
            | "statsmodels"
            | "networkx"
    )
}

fn is_repro_stop_term(term: &str) -> bool {
    is_repro_external_pkg(term)
        || matches!(
            term,
            "the"
                | "and"
                | "for"
                | "with"
                | "this"
                | "that"
                | "from"
                | "into"
                | "when"
                | "where"
                | "print"
                | "range"
                | "float"
                | "assert"
                | "true"
                | "false"
                | "none"
                | "self"
                | "args"
                | "kwargs"
                | "path"
                | "file"
                | "files"
                | "open"
                | "read"
                | "write"
                | "format"
                | "result"
                | "results"
                | "output"
                | "expected"
                | "actual"
                | "error"
                | "errors"
                | "check"
                | "test"
                | "tests"
                | "main"
                | "data"
                | "value"
                | "values"
                | "item"
                | "items"
                | "array"
                | "zeros"
                | "ones"
                | "shape"
                | "dtype"
                | "linspace"
                | "arange"
                | "allclose"
                | "isclose"
                | "sqrt"
                | "mean"
                | "list"
                | "dict"
                | "tuple"
                | "type"
                | "isinstance"
                | "hasattr"
                | "getattr"
                | "setattr"
                | "enumerate"
                | "filter"
                | "sorted"
                | "reversed"
                | "round"
                | "valueerror"
                | "runtimeerror"
                | "assertionerror"
                | "exception"
                | "keyerror"
                | "typeerror"
                | "indexerror"
                | "pass"
                | "return"
                | "import"
                | "class"
                | "lambda"
                | "yield"
                | "raise"
                | "except"
                | "finally"
                | "else"
                | "elif"
                | "while"
                | "break"
                | "continue"
                | "global"
                | "nonlocal"
                | "name"
                | "init"
                | "reproduce"
                | "reproduction"
                | "python"
                | "python3"
                | "script"
                | "source"
                | "src"
                | "code"
                | "should"
                | "expected_value"
        )
}

/// Extract supplemental lower-weight query terms from depth-0 `reproduce.py`
/// and `reproduction.md` (size <= 64 KB) with zero LLM calls.
fn extract_repro_supplemental_terms(files: &[IndexedFile]) -> Vec<String> {
    let mut candidates: Vec<(u8, String)> = Vec::new();
    let push_py_imports = |content: &str, out: &mut Vec<(u8, String)>| {
        for raw in extract_python_imports(content) {
            let spec = raw
                .strip_prefix("py:")
                .unwrap_or(&raw)
                .trim_start_matches('.');
            if spec.is_empty() {
                continue;
            }
            let lower_spec = spec.to_ascii_lowercase();
            let first = lower_spec.split('.').next().unwrap_or_default();
            if is_repro_external_pkg(first) {
                continue;
            }
            if lower_spec.contains('.') {
                out.push((0, lower_spec.clone()));
            }
            for seg in lower_spec.split('.') {
                if seg.len() >= 3 && !is_repro_stop_term(seg) {
                    out.push((1, seg.to_owned()));
                }
            }
        }
    };
    for f in files {
        if f.content.len() > MAX_REPRO_ENRICH_BYTES || !is_root_repro_file(&f.rel_path) {
            continue;
        }
        if is_root_reproduce_py(&f.rel_path) {
            push_py_imports(&f.content, &mut candidates);
            for span in quoted_spans(&f.content) {
                let s = span.trim().trim_start_matches("./");
                if s.len() < 3 || s.len() > 80 || s.contains(char::is_whitespace) {
                    continue;
                }
                let lower = s.to_ascii_lowercase();
                if lower.ends_with(".py") {
                    candidates.push((0, lower));
                } else if lower.contains('.')
                    && lower
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
                {
                    let first = lower.split('.').next().unwrap_or_default();
                    if !is_repro_external_pkg(first) {
                        candidates.push((1, lower));
                    }
                }
            }
            for sym in extract_defined_symbols(&f.content, "py") {
                let lower = sym.to_ascii_lowercase();
                if lower.len() >= 3 && !is_repro_stop_term(&lower) {
                    candidates.push((2, lower));
                }
            }
            for ident in extract_identifiers(&f.content) {
                let lower = ident.to_ascii_lowercase();
                if lower.len() < 4 || is_repro_stop_term(&lower) {
                    continue;
                }
                let camel = ident
                    .as_bytes()
                    .windows(2)
                    .any(|w| w[0].is_ascii_lowercase() && w[1].is_ascii_uppercase());
                if ident.contains('_') || camel {
                    candidates.push((2, lower));
                } else if lower.len() >= 5 {
                    candidates.push((3, lower));
                }
            }
        } else if is_root_reproduction_md(&f.rel_path) {
            push_py_imports(&f.content, &mut candidates);
            for term in split_query_terms(&f.content) {
                if term.len() < 3 || term.contains(' ') || is_repro_stop_term(&term) {
                    continue;
                }
                let prio = if term.contains(['.', '/']) {
                    1
                } else if term.contains('_') || term.len() >= 6 {
                    2
                } else {
                    3
                };
                candidates.push((prio, term));
            }
        }
    }
    candidates
        .sort_by(|(pa, ta), (pb, tb)| pa.cmp(pb).then(tb.len().cmp(&ta.len())).then(ta.cmp(tb)));
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .map(|(_, term)| term)
        .filter(|t| seen.insert(t.clone()))
        .take(48)
        .collect()
}

// Score unique terms once across the corpus, even when sections overlap.
fn rank_sections(
    files: &[IndexedFile],
    sections: &[Vec<String>],
    strong: &HashSet<String>,
    supplemental: &HashSet<String>,
    editable_root: Option<&str>,
) -> Vec<Vec<RankedFile>> {
    let mut terms = Vec::new();
    let mut ids = HashMap::new();
    let mut owners: Vec<Vec<usize>> = Vec::new();
    for (section, words) in sections.iter().enumerate() {
        for word in words {
            let id = *ids.entry(word).or_insert_with(|| {
                terms.push(word.as_str());
                owners.push(Vec::new());
                terms.len() - 1
            });
            owners[id].push(section);
        }
    }
    let modules: Vec<_> = terms.iter().map(|t| module_paths(t)).collect();
    let n = files.len().max(1) as f64;
    let avg_len = (files.iter().map(|f| f.content.len()).sum::<usize>() as f64 / n).max(1.0);
    let mut df = vec![0usize; terms.len()];
    let mut matches = Vec::new();
    for (index, f) in files.iter().enumerate() {
        let lower = f.content.to_ascii_lowercase();
        let path = f.rel_path.to_ascii_lowercase();
        let symbols = extract_defined_symbols(&f.content, &f.ext);
        let is_repro = is_root_repro_file(&f.rel_path);
        let mut fields = Vec::new();
        for (t, &term) in terms.iter().enumerate() {
            if is_repro && supplemental.contains(term) {
                continue;
            }
            let suffix_of = |long: &str, short: &str| {
                long == short || long.strip_suffix(short).is_some_and(|p| p.ends_with('/'))
            };
            let explicit = suffix_of(&path, term)
                || (term.contains('/') && suffix_of(term, &path))
                || modules[t].iter().any(|m| suffix_of(&path, m));
            let path_hit = boundary_hits(&f.rel_path, &path, term) > 0;
            let symbol = symbols.iter().any(|s| s.eq_ignore_ascii_case(term));
            let body = boundary_hits(&f.content, &lower, term);
            let tf = body as f64 * 0.45 + if path_hit { 3.5 } else { 0.0 };
            if tf > 0.0 || explicit || symbol {
                df[t] += 1;
                fields.push((t, tf, explicit, symbol));
            }
        }
        if !fields.is_empty() {
            matches.push((index, fields));
        }
    }

    let mut ranked: Vec<Vec<RankedFile>> = sections.iter().map(|_| Vec::new()).collect();
    for (index, fields) in matches {
        let norm = 1.5 * (0.25 + 0.75 * files[index].content.len() as f64 / avg_len);
        for (t, tf, explicit, symbol) in fields {
            let idf = ((n + 1.0) / (df[t] as f64 + 0.5)).ln();
            let is_supp = supplemental.contains(terms[t]);
            let weight = if strong.contains(terms[t]) {
                1.5
            } else if is_supp {
                0.45
            } else {
                1.0
            };
            let explicit_bonus = if explicit {
                if is_supp {
                    4.0
                } else {
                    10.0
                }
            } else {
                0.0
            };
            let score = weight * (idf * tf * 2.5 / (tf + norm) + if symbol { 6.0 } else { 0.0 })
                + explicit_bonus;
            for &section in &owners[t] {
                let row = &mut ranked[section];
                if row.last().is_none_or(|r| r.index != index) {
                    row.push(RankedFile {
                        index,
                        score: 0.0,
                        explicit: false,
                        hits: Vec::new(),
                    });
                }
                if let Some(hit) = row.last_mut() {
                    hit.score += score;
                    hit.explicit |= explicit && !is_supp;
                    hit.hits.push(terms[t].to_owned());
                }
            }
        }
    }
    for row in &mut ranked {
        for hit in row.iter_mut() {
            let f = &files[hit.index];
            if !hit.explicit {
                if is_in_editable_root(&f.rel_path, editable_root) {
                    if is_code_extension(&f.ext) {
                        hit.score *= 1.35;
                    } else {
                        hit.score *= 1.1;
                    }
                } else if is_non_code_doc_ext(&f.ext) {
                    hit.score *= 0.55;
                }
            }
        }
        row.sort_by(|a, b| {
            b.explicit
                .cmp(&a.explicit)
                .then(b.score.total_cmp(&a.score))
        });
    }
    ranked
}

// Run personalized PageRank on the full import graph, then restrict the
// candidates to actual direct dependencies and callers of the selected files.
fn neighbors(
    files: &[IndexedFile],
    aliases: &[JsAlias],
    seed_set: &HashSet<usize>,
) -> Vec<(usize, f64, String)> {
    if seed_set.is_empty() {
        return vec![];
    }
    let n = files.len();
    let mut rel_to_idx: HashMap<String, usize> = HashMap::with_capacity(n);
    for (idx, f) in files.iter().enumerate() {
        rel_to_idx.insert(f.rel_path.clone(), idx);
    }

    let mut adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    let mut neighbor_reason: HashMap<usize, String> = HashMap::new();
    let suffixes = python_suffixes(&rel_to_idx);
    for (u, f) in files.iter().enumerate() {
        for spec in &f.imports {
            if let Some(v) =
                resolve_import_target(&f.rel_path, spec, &rel_to_idx, aliases, &suffixes)
            {
                if u != v {
                    adj[u].push((v, 1.0));
                    adj[v].push((u, 0.5));
                    if seed_set.contains(&u) && !seed_set.contains(&v) {
                        let name = Path::new(&f.rel_path)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or(&f.rel_path);
                        neighbor_reason
                            .entry(v)
                            .or_insert_with(|| format!("Imported by {}", name));
                    } else if seed_set.contains(&v) && !seed_set.contains(&u) {
                        let name = Path::new(&files[v].rel_path)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or(&files[v].rel_path);
                        neighbor_reason
                            .entry(u)
                            .or_insert_with(|| format!("Depends on {}", name));
                    }
                }
            }
        }
    }

    let damping = 0.85f64;
    let seed_w = 1.0 / seed_set.len() as f64;
    let mut rank = vec![0.0f64; n];
    for &s in seed_set {
        rank[s] = seed_w;
    }
    let out_sum: Vec<f64> = adj
        .iter()
        .map(|es| es.iter().map(|&(_, w)| w).sum())
        .collect();

    for _ in 0..14 {
        let mut next = vec![0.0f64; n];
        let mut dangling = 0.0f64;
        for u in 0..n {
            if rank[u] == 0.0 {
                continue;
            }
            if out_sum[u] <= 0.0 {
                dangling += rank[u];
            } else {
                for &(v, w) in &adj[u] {
                    next[v] += damping * rank[u] * (w / out_sum[u]);
                }
            }
        }
        let tele = (1.0 - damping + damping * dangling) * seed_w;
        for &s in seed_set {
            next[s] += tele;
        }
        rank = next;
    }

    let mut skel_cands: Vec<(usize, f64)> = (0..n)
        .filter(|idx| neighbor_reason.contains_key(idx) && rank[*idx] > 1e-6)
        .map(|idx| (idx, rank[idx]))
        .collect();
    skel_cands.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    skel_cands
        .into_iter()
        .map(|(idx, score)| (idx, score, neighbor_reason.remove(&idx).unwrap()))
        .collect()
}

pub async fn cast_incantation_context(
    root_path: &Path,
    prompt: String,
    settings: IgnoreSettings,
    max_full: Option<usize>,
    max_skeleton: Option<usize>,
) -> Result<IncantationResult> {
    let root = root_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let terms = split_query_terms(&prompt);
        let files = scan_indexed_files(&root, &settings, false);
        let ranked = rank_sections(
            &files,
            std::slice::from_ref(&terms),
            &strong_query_terms(&prompt),
            &HashSet::new(),
            None,
        )
        .pop()
        .unwrap_or_default();
        let matched_terms = terms
            .into_iter()
            .filter(|term| ranked.iter().any(|r| r.hits.contains(term)))
            .collect();
        let to_file = |index: usize, score: f64, hop_distance, reason| {
            let f = &files[index];
            let skel = skeletonize_content(&f.rel_path, &f.content);
            SummonedFile {
                path: f.abs_path.clone(),
                relative_path: f.rel_path.clone(),
                score: (score * 100.0).round().clamp(1.0, 100.0) as u32,
                hop_distance,
                reason,
                estimated_tokens: skel.original_tokens,
                skeleton_tokens: skel.skeleton_tokens,
                language: f.ext.clone(),
            }
        };
        let top = ranked.first().map_or(1.0, |r| r.score);
        let mut seeds = HashSet::new();
        let full_files = ranked
            .iter()
            .take(max_full.unwrap_or(4).clamp(1, 10))
            .map(|r| {
                seeds.insert(r.index);
                to_file(
                    r.index,
                    r.score / top,
                    0,
                    format!("Prompt match: {}", r.hits[..r.hits.len().min(3)].join(", ")),
                )
            })
            .collect();
        let other = neighbors(&files, &load_js_aliases(&root), &seeds);
        let top = other.first().map_or(1.0, |r| r.1);
        let skeleton_files = other
            .into_iter()
            .take(max_skeleton.unwrap_or(4).min(10))
            .map(|(idx, score, reason)| to_file(idx, score / top, 1, reason))
            .collect();
        Ok(IncantationResult {
            full_files,
            skeleton_files,
            matched_terms,
        })
    })
    .await?
}

/// Return contiguous, unnumbered source lines. Focus positions are one-based.
/// Omission comments are the only synthetic lines in the result.
pub fn extract_focused_excerpt(
    path: &str,
    content: &str,
    focus_lines: &[usize],
    query_terms: &[String],
    max_tokens: usize,
) -> String {
    focused_excerpt(path, content, focus_lines, query_terms, max_tokens, false)
}

/// Like `extract_focused_excerpt`, but each kept range starts with an exact
/// one-based header (`# --- lines 210-310 ---`). Code lines stay unnumbered.
pub fn extract_numbered_excerpt(
    path: &str,
    content: &str,
    focus_lines: &[usize],
    query_terms: &[String],
    max_tokens: usize,
) -> String {
    focused_excerpt(path, content, focus_lines, query_terms, max_tokens, true)
}

fn focused_excerpt(
    path: &str,
    content: &str,
    focus_lines: &[usize],
    query_terms: &[String],
    max_tokens: usize,
    numbered: bool,
) -> String {
    if estimate_tokens_smart(content) <= max_tokens {
        return content.to_owned();
    }
    let lines: Vec<_> = content.split_inclusive('\n').collect();
    let n = lines.len();
    let terms: Vec<_> = query_terms
        .iter()
        .filter(|t| !t.is_empty())
        .map(|t| t.to_ascii_lowercase())
        .collect();
    let mut costs = vec![0usize];
    let mut hits = vec![0usize; n];
    let mut header = None;
    for (i, line) in lines.iter().enumerate() {
        costs.push(costs[i] + estimate_tokens_smart(line));
        let trimmed = line.trim_start().trim_start_matches("pub ");
        let declaration = [
            "def ",
            "async def ",
            "class ",
            "fn ",
            "async fn ",
            "struct ",
            "impl ",
            "function ",
        ]
        .iter()
        .any(|prefix| trimmed.starts_with(prefix));
        if declaration {
            header = Some(i);
        }
        let lower = line.to_ascii_lowercase();
        let score: usize = terms
            .iter()
            .filter(|t| boundary_hits(line, &lower, t) != 0)
            .map(|t| t.len().min(40))
            .sum();
        if score > 0 {
            hits[i] += if declaration { score * 4 } else { score };
            if let Some(h) = header {
                if h < i && i - h < 200 {
                    hits[h] += 1;
                }
            }
        }
    }
    const FOCUS: usize = 1_000_000;
    for &number in focus_lines {
        if (1..=n).contains(&number) && hits[number - 1] < FOCUS {
            hits[number - 1] += FOCUS;
        }
    }
    // Merge before ranking. Keep the strongest hit as a center in case a
    // dense group would exceed the entire available context.
    struct Window {
        start: usize,
        end: usize,
        anchor: usize,
        weight: usize,
    }
    let mut windows: Vec<Window> = Vec::new();
    for (i, &weight) in hits.iter().enumerate().filter(|(_, w)| **w > 0) {
        let (before, after) = if max_tokens >= 4000 {
            (80, 120)
        } else if weight >= FOCUS {
            (60, 60)
        } else {
            (35, 60)
        };
        let start = i.saturating_sub(before);
        let end = n.min(i + after + 1);
        if let Some(last) = windows.last_mut().filter(|w| w.end >= start) {
            last.start = last.start.min(start);
            last.end = end;
            last.weight += weight;
            if weight > hits[last.anchor] {
                last.anchor = i;
            }
        } else {
            windows.push(Window {
                start,
                end,
                anchor: i,
                weight,
            });
        }
    }
    let density = |w: &Window| w.weight as f64 / (w.end - w.start) as f64;
    windows.sort_by(|a, b| {
        (hits[b.anchor] >= FOCUS)
            .cmp(&(hits[a.anchor] >= FOCUS))
            .then(density(b).total_cmp(&density(a)))
    });

    let comment = if path.ends_with(".py") { "#" } else { "//" };
    let gap = |start, end| format!("{comment} ... [lines {start}-{end} omitted] ...\n");
    let header = |start, end| format!("{comment} --- lines {start}-{end} ---\n");
    let header_cost = if numbered {
        estimate_tokens_smart(&header(n, n))
    } else {
        0
    };
    let overhead = estimate_tokens_smart(&gap(n, n)) + header_cost;
    let mut remaining = max_tokens.saturating_sub(overhead);
    let mut focus_windows = windows.iter().filter(|w| hits[w.anchor] >= FOCUS).count();
    let mut ranges = Vec::new();
    let mut head = n.min(45);
    // Reserve space for the cited implementation even with a very small budget.
    let head_limit = if windows.is_empty() {
        remaining
    } else {
        remaining * 2 / 3
    }
    .saturating_sub(header_cost);
    while head > 0 && costs[head] > head_limit {
        head -= 1;
    }
    if head > 0 {
        ranges.push((0, head));
        remaining -= costs[head] + header_cost;
    }
    if windows.is_empty() && n > head {
        windows.push(Window {
            start: head,
            end: n,
            anchor: head,
            weight: 0,
        });
    }
    for w in windows {
        if remaining <= overhead || w.end <= head {
            continue;
        }
        let mut start = w.start.max(head);
        let mut end = w.end;
        // Reserve a share for other traceback locations before spending the
        // remainder on ordinary query matches.
        let cap = if hits[w.anchor] >= FOCUS {
            let share = remaining / focus_windows.max(1);
            focus_windows = focus_windows.saturating_sub(1);
            share.saturating_sub(overhead)
        } else {
            remaining - overhead
        };
        // Trim from the farthest edge, never cutting through a source line.
        while start < end && costs[end] - costs[start] > cap {
            if w.anchor.saturating_sub(start) > end.saturating_sub(w.anchor + 1) {
                start += 1;
            } else {
                end -= 1;
            }
        }
        if start < end {
            remaining -= costs[end] - costs[start] + overhead;
            ranges.push((start, end));
        }
    }
    ranges.sort_unstable();
    let mut out = String::new();
    let mut cursor = 0;
    for (start, end) in ranges {
        if start > cursor {
            out.push_str(&gap(cursor + 1, start));
        }
        if numbered {
            out.push_str(&header(start + 1, end));
        }
        for line in &lines[start..end] {
            out.push_str(line);
        }
        cursor = end;
    }
    if cursor > 0 && cursor < n {
        out.push_str(&gap(cursor + 1, n));
    }
    out
}

pub(super) fn is_test_path(path: &str) -> bool {
    let stem = Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    path.split('/').any(|p| {
        matches!(
            p,
            "test" | "tests" | "__tests__" | "fixtures" | "spec" | "testing"
        ) || p.starts_with("tests_")
    }) || stem.starts_with("test_")
        || stem.ends_with("_test")
        || stem.ends_with("_tests")
        || stem.ends_with(".test")
        || stem.ends_with(".spec")
}

fn sibling_test(files: &[IndexedFile], index: usize) -> Option<usize> {
    let source = Path::new(&files[index].rel_path);
    let stem = source.file_stem()?.to_str()?;
    let names = [
        format!("{stem}.test"),
        format!("{stem}.spec"),
        format!("test_{stem}"),
        format!("{stem}_test"),
        format!("{stem}_tests"),
    ];
    files
        .iter()
        .enumerate()
        .filter_map(|(i, f)| {
            let path = Path::new(&f.rel_path);
            let name = path.file_stem()?.to_str()?;
            let same_dir = path.parent() == source.parent();
            let tests_dir = path
                .parent()?
                .components()
                .any(|c| matches!(c.as_os_str().to_str(), Some("tests" | "__tests__" | "test")));
            let matches = names.iter().any(|s| s == name) || (name == stem && tests_dir);
            (i != index && f.ext == files[index].ext && matches && (same_dir || tests_dir))
                .then_some((!same_dir, i))
        })
        .min()
        .map(|(_, i)| i)
}

fn source_candidates(
    files: &[IndexedFile],
    prompt: &str,
    adaptive: bool,
    supplemental_terms: &[String],
    editable_root: Option<&str>,
) -> (Vec<RankedFile>, usize, Vec<RankedFile>) {
    let mut query_secs = query_sections(prompt);
    let primary_terms: HashSet<String> = query_secs.iter().flatten().cloned().collect();
    let extra: Vec<String> = supplemental_terms
        .iter()
        .filter(|t| !primary_terms.contains(*t))
        .cloned()
        .collect();
    let supplemental_set: HashSet<String> = extra.iter().cloned().collect();
    if !extra.is_empty() {
        if query_secs.is_empty() {
            query_secs.push(extra);
        } else {
            for sec in &mut query_secs {
                sec.extend(extra.iter().cloned());
            }
        }
    }
    let mut sections = rank_sections(
        files,
        &query_secs,
        &strong_query_terms(prompt),
        &supplemental_set,
        editable_root,
    );
    let mut tests = Vec::new();
    for row in &mut sections {
        let mut sources = Vec::new();
        for hit in row.drain(..) {
            if is_test_path(&files[hit.index].rel_path) {
                tests.push(hit);
            } else {
                sources.push(hit);
            }
        }
        // Anchor adaptive pruning on actual code files so a large matching doc
        // (e.g. paper.md) cannot prune out target source modules.
        let top = sources
            .iter()
            .find(|hit| {
                let f = &files[hit.index];
                is_code_extension(&f.ext) && !is_root_repro_file(&f.rel_path)
            })
            .or_else(|| sources.first())
            .map_or(0., |hit| hit.score);
        sources.retain(|hit| !adaptive || hit.explicit || hit.score >= 0.22 * top);
        *row = sources;
    }
    let mut queues: Vec<_> = sections.into_iter().map(Vec::into_iter).collect();
    let mut positions: HashMap<usize, usize> = HashMap::new();
    let mut sources: Vec<RankedFile> = Vec::new();
    let mut first_round = 0;
    loop {
        let before = sources.len();
        for queue in &mut queues {
            for hit in queue.by_ref() {
                if let Some(&position) = positions.get(&hit.index) {
                    // Two issues can point to different methods of one huge file.
                    let selected = &mut sources[position];
                    selected.explicit |= hit.explicit;
                    for term in hit.hits {
                        if !selected.hits.contains(&term) {
                            selected.hits.push(term);
                        }
                    }
                    continue;
                }
                positions.insert(hit.index, sources.len());
                sources.push(hit);
                break;
            }
        }
        if before == 0 {
            first_round = sources.len();
        }
        if before == sources.len() {
            break;
        }
    }
    tests.sort_by(|a, b| {
        b.explicit
            .cmp(&a.explicit)
            .then(b.score.total_cmp(&a.score))
    });
    (sources, first_round, tests)
}

pub fn pack_harness_context(
    root_path: &Path,
    prompt: &str,
    settings: IgnoreSettings,
    token_budget: usize,
    mode: HarnessPackMode,
) -> Result<HarnessPackResult> {
    pack_with_limits(
        root_path,
        prompt,
        settings,
        token_budget,
        mode,
        None,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pack_with_limits(
    root: &Path,
    prompt: &str,
    settings: IgnoreSettings,
    token_budget: usize,
    mode: HarnessPackMode,
    max_full: Option<usize>,
    max_skeleton: Option<usize>,
    editable_root: Option<&str>,
) -> Result<HarnessPackResult> {
    ensure!(
        root.is_dir(),
        "Workspace is not a directory: {}",
        root.display()
    );
    let editable_root = crate::types::normalize_editable_root(editable_root);
    let editable_root_ref = editable_root.as_deref();
    let files = scan_indexed_files(root, &settings, false);
    let sizes: Vec<_> = files
        .iter()
        .map(|f| estimate_tokens_smart(&f.content))
        .collect();
    let mut packed = HarnessPackResult {
        naive_full_tokens: sizes.iter().sum(),
        ..Default::default()
    };
    let mut remaining = token_budget;
    let mut seeds = HashSet::new();
    let mut full = Vec::new();
    let mut skeletons = Vec::new();
    if mode == HarnessPackMode::NaiveFull {
        let terms = split_query_terms(prompt);
        if packed.naive_full_tokens <= token_budget.saturating_mul(2) {
            remaining = packed.naive_full_tokens;
        }
        let mut candidates = Vec::new();
        for (i, f) in files.iter().enumerate() {
            let body = f.content.to_ascii_lowercase();
            let path = f.rel_path.to_ascii_lowercase();
            let score: usize = terms
                .iter()
                .map(|t| body.matches(t).count() + path.matches(t).count())
                .sum();
            candidates.push((i, score));
        }
        candidates.sort_by_key(|(_, score)| std::cmp::Reverse(*score));
        for (i, score) in candidates {
            if packed.files.len() >= max_full.unwrap_or(usize::MAX) {
                break;
            }
            if sizes[i] <= remaining {
                remaining -= sizes[i];
                packed.files.push(HarnessPackedFile {
                    info: HarnessFile {
                        path: files[i].rel_path.clone(),
                        mode: HarnessFileMode::Full,
                        tokens: sizes[i],
                        score: score as f64,
                    },
                    content: files[i].content.clone(),
                });
            }
        }
    } else {
        let supplemental_terms = extract_repro_supplemental_terms(&files);
        let (mut sources, first_round, tests) = source_candidates(
            &files,
            prompt,
            max_full.is_none(),
            &supplemental_terms,
            editable_root_ref,
        );
        // Prefer actual source code files (especially inside editable_root when set)
        // ahead of non-code docs/data unless explicitly named in the prompt.
        sources.sort_by_key(|hit| {
            let f = &files[hit.index];
            if hit.explicit {
                0u8
            } else if is_in_editable_root(&f.rel_path, editable_root_ref)
                && is_code_extension(&f.ext)
            {
                1u8
            } else if is_code_extension(&f.ext) && !is_root_repro_file(&f.rel_path) {
                2u8
            } else if !is_non_code_doc_ext(&f.ext) && !is_root_repro_file(&f.rel_path) {
                3u8
            } else {
                4u8
            }
        });
        let limit = max_full.unwrap_or(10);
        let first_round = first_round.min(limit);
        let skeleton_limit = max_skeleton.unwrap_or(8);
        let mut reserved = HashSet::new();
        let mut reserved_savings = 0;
        let mut siblings = Vec::new();
        // One giant file must not starve the other candidates, especially
        // when a composite task names several components.
        // Small budgets keep the legacy 2400-token excerpt floor.
        let file_cap = (token_budget * 40 / 100)
            .min(3200)
            .max(token_budget.min(2400));
        // Cap non-code .md/.txt/.json files so giant docs (e.g. paper.md) never
        // starve editable source code out of Turn-0.
        let non_code_cap = (token_budget * 18 / 100).min(1800);
        let repro_py_cap = 1500.min(file_cap);
        let repro_md_cap = 1200.min(non_code_cap);
        let mut root_repro_indices: Vec<(usize, usize)> = Vec::new();
        for (idx, f) in files.iter().enumerate() {
            if is_root_reproduce_py(&f.rel_path) {
                root_repro_indices.push((idx, repro_py_cap));
            }
        }
        for (idx, f) in files.iter().enumerate() {
            if is_root_reproduction_md(&f.rel_path) {
                root_repro_indices.push((idx, repro_md_cap));
            }
        }
        let repro_reserve = if !root_repro_indices.is_empty()
            && token_budget >= 600
            && max_full.is_none_or(|m| m > 1)
        {
            let want: usize = root_repro_indices
                .iter()
                .map(|&(idx, cap)| sizes[idx].min(cap))
                .sum();
            want.min(token_budget * 25 / 100)
        } else {
            0
        };
        remaining = remaining.saturating_sub(repro_reserve);
        let mut add_file = |hit: &RankedFile, cap: usize, test: bool| {
            let i = hit.index;
            let f = &files[i];
            let is_non_code = is_non_code_doc_ext(&f.ext);
            let is_repro_py = is_root_reproduce_py(&f.rel_path);
            let is_repro_md = is_root_reproduction_md(&f.rel_path);
            let max_file_cap = if test {
                1200
            } else if is_repro_md {
                repro_md_cap
            } else if is_non_code {
                non_code_cap
            } else if is_repro_py {
                repro_py_cap
            } else {
                file_cap
            };
            let effective_cap = cap.min(max_file_cap);
            if effective_cap == 0 {
                return 0;
            }
            let threshold = if test {
                1200
            } else if is_non_code || is_repro_py {
                max_file_cap
            } else {
                2800.min(file_cap)
            };
            let (mode, content) = if sizes[i] > threshold.min(effective_cap) {
                let excerpt = extract_numbered_excerpt(
                    &f.rel_path,
                    &f.content,
                    &[],
                    &hit.hits,
                    effective_cap,
                );
                (HarnessFileMode::Excerpt, excerpt)
            } else {
                (HarnessFileMode::Full, f.content.clone())
            };
            let tokens = estimate_tokens_smart(&content);
            if tokens == 0 || tokens > effective_cap || !seeds.insert(i) {
                return 0;
            }
            packed.skeleton_tokens_saved += sizes[i].saturating_sub(tokens);
            full.push(HarnessPackedFile {
                info: HarnessFile {
                    path: f.rel_path.clone(),
                    mode,
                    tokens,
                    score: hit.score,
                },
                content,
            });
            tokens
        };
        let mut source_count = 0;
        for (rank, hit) in sources.into_iter().enumerate() {
            if source_count >= limit || remaining == 0 {
                break;
            }
            let i = hit.index;
            if repro_reserve > 0 && !hit.explicit && is_root_repro_file(&files[i].rel_path) {
                continue;
            }
            // Split tight budgets among first picks so a long first issue
            // cannot starve the other sections of editable source.
            let cap = remaining / first_round.saturating_sub(rank).max(1);
            if sizes[i] > cap
                && sizes[i] <= 2800
                && !is_non_code_doc_ext(&files[i].ext)
                && (cap < 128 || rank >= first_round)
            {
                if (rank < first_round || hit.explicit) && skeletons.len() < skeleton_limit {
                    let f = &files[i];
                    let skel = skeletonize_content(&f.rel_path, &f.content);
                    let tokens = skel.skeleton_tokens;
                    if tokens > 0 && tokens <= cap {
                        remaining -= tokens;
                        reserved.insert(i);
                        reserved_savings += sizes[i].saturating_sub(tokens);
                        skeletons.push(HarnessPackedFile {
                            info: HarnessFile {
                                path: f.rel_path.clone(),
                                mode: HarnessFileMode::Skeleton,
                                tokens,
                                score: hit.score,
                            },
                            content: skel.skeleton,
                        });
                    }
                }
                continue;
            }
            let spent = add_file(&hit, cap, false);
            if spent == 0 {
                continue;
            }
            source_count += 1;
            remaining -= spent;
            if let Some(test) = sibling_test(&files, i) {
                siblings.push(RankedFile {
                    index: test,
                    score: hit.score * 0.95,
                    explicit: false,
                    hits: hit.hits,
                });
            }
        }
        remaining += repro_reserve;
        if !root_repro_indices.is_empty() && remaining > 0 {
            let prompt_terms = split_query_terms(prompt);
            for (idx, cap) in root_repro_indices {
                if remaining == 0 {
                    break;
                }
                if max_full.is_some_and(|m| source_count >= m) {
                    break;
                }
                let repro_hit = RankedFile {
                    index: idx,
                    score: 0.5,
                    explicit: false,
                    hits: prompt_terms.clone(),
                };
                let spent = add_file(&repro_hit, remaining.min(cap), false);
                if spent != 0 {
                    source_count += 1;
                    remaining -= spent;
                }
            }
        }
        let test_limit = max_full.map_or(2, |n| n.saturating_sub(source_count).min(2));
        let mut test_count = 0;
        for hit in siblings.into_iter().chain(tests) {
            if test_count >= test_limit || remaining == 0 {
                break;
            }
            let spent = add_file(&hit, remaining, true);
            if spent != 0 {
                test_count += 1;
                remaining -= spent;
            }
        }
        packed.skeleton_tokens_saved += reserved_savings;
        if skeletons.len() < skeleton_limit && remaining > 0 {
            for (i, score, _) in neighbors(&files, &load_js_aliases(root), &seeds) {
                if skeletons.len() >= skeleton_limit {
                    break;
                }
                let f = &files[i];
                if is_test_path(&f.rel_path) || reserved.contains(&i) {
                    continue;
                }
                let skel = skeletonize_content(&f.rel_path, &f.content);
                let tokens = skel.skeleton_tokens;
                if tokens == 0 || tokens > remaining {
                    continue;
                }
                remaining -= tokens;
                packed.skeleton_tokens_saved += sizes[i].saturating_sub(tokens);
                skeletons.push(HarnessPackedFile {
                    info: HarnessFile {
                        path: f.rel_path.clone(),
                        mode: HarnessFileMode::Skeleton,
                        tokens,
                        score,
                    },
                    content: skel.skeleton,
                });
            }
        }
        // U-order: ranks 1, 3, ... | dependency skeletons | ..., 4, 2.
        let mut end = Vec::new();
        for (i, f) in full.into_iter().enumerate() {
            if i % 2 == 0 {
                packed.files.push(f);
            } else {
                end.push(f);
            }
        }
        packed.files.extend(skeletons);
        packed.files.extend(end.into_iter().rev());
    }
    packed.packed_tokens = packed.files.iter().map(|f| f.info.tokens).sum();
    Ok(packed)
}

fn is_generic_ambiguous_basename(file_name_lower: &str) -> bool {
    matches!(
        file_name_lower,
        "example.py"
            | "utils.py"
            | "helpers.py"
            | "common.py"
            | "index.js"
            | "index.ts"
            | "main.py"
            | "__init__.py"
            | "mod.rs"
    )
}

fn path_to_dotted_module(rel_lower: &str) -> Option<String> {
    let stripped = if let Some(s) = rel_lower
        .strip_suffix("/__init__.py")
        .or_else(|| rel_lower.strip_suffix("/mod.rs"))
        .or_else(|| rel_lower.strip_suffix("/index.ts"))
        .or_else(|| rel_lower.strip_suffix("/index.tsx"))
        .or_else(|| rel_lower.strip_suffix("/index.js"))
        .or_else(|| rel_lower.strip_suffix("/index.jsx"))
    {
        s
    } else {
        let (stem, ext) = rel_lower.rsplit_once('.')?;
        if !is_code_extension(ext) {
            return None;
        }
        stem
    };
    if stripped.is_empty() {
        return None;
    }
    Some(stripped.replace('/', "."))
}

struct PromptPathHints {
    /// Exact ancestor directory paths (e.g. `src`, `src/fastmcp`, `dbt/adapters`).
    ancestors: HashSet<String>,
    /// Directory suffixes that can match under `src/` or package roots (e.g. `dbt/adapters`).
    dir_suffixes: HashSet<String>,
    /// Explicit relative paths mentioned in the prompt (lowercased).
    explicit_paths: HashSet<String>,
    /// Explicit relative paths preserving original case for case-sensitive filesystems.
    explicit_paths_raw: Vec<String>,
    /// Dotted module suffixes (lowercased, >= 2 segments, e.g. `fastmcp.tools.tool_transform`).
    dotted_modules: HashSet<String>,
    /// Explicitly requested hidden paths and their ancestor directories (lowercased).
    requested_hidden: HashSet<String>,
    /// Prompt identifier terms (`len >= 5`) for single-pass declaration matching.
    ident_terms: HashSet<String>,
}

fn extract_prompt_path_hints(prompt: &str, all_terms: &[String]) -> PromptPathHints {
    let mut hints = PromptPathHints {
        ancestors: HashSet::new(),
        dir_suffixes: HashSet::new(),
        explicit_paths: HashSet::new(),
        explicit_paths_raw: Vec::new(),
        dotted_modules: HashSet::new(),
        requested_hidden: HashSet::new(),
        ident_terms: HashSet::new(),
    };

    for t in all_terms {
        if t.len() >= 5 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            hints.ident_terms.insert(t.clone());
        }
    }

    let add_path_prefixes = |raw: &str,
                             ancestors: &mut HashSet<String>,
                             suffixes: &mut HashSet<String>,
                             requested_hidden: &mut HashSet<String>| {
        let clean = raw.trim_start_matches("./").trim_matches('/');
        if clean.is_empty() {
            return;
        }
        let segs: Vec<&str> = clean.split('/').filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            return;
        }
        let has_hidden = segs.iter().any(|s| s.starts_with('.'));
        // Add prefix directories (excluding the final file segment if it looks like a file,
        // and including all prefixes when it could be a directory path).
        let is_file_leaf = segs
            .last()
            .is_some_and(|leaf| leaf.contains('.') && !leaf.starts_with('.'));
        let dir_count = if is_file_leaf {
            segs.len().saturating_sub(1)
        } else {
            segs.len()
        };
        let mut prefix = String::new();
        for (i, seg) in segs.iter().take(dir_count).enumerate() {
            if i > 0 {
                prefix.push('/');
            }
            prefix.push_str(seg);
            ancestors.insert(prefix.clone());
            suffixes.insert(prefix.clone());
            if has_hidden {
                requested_hidden.insert(prefix.clone());
            }
        }
        if has_hidden {
            requested_hidden.insert(clean.to_owned());
        }
        // For deep or absolute-style paths (e.g. `/workspace/src/pkg/mod.py`), also register
        // trailing directory sub-chains so nested directories match via suffix.
        for start in 1..dir_count {
            let sub = segs[start..dir_count].join("/");
            if !sub.is_empty() {
                suffixes.insert(sub);
            }
        }
    };

    for raw_tok in prompt.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '`' | '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';'
            )
    }) {
        let trimmed = raw_tok.trim_matches(|c: char| matches!(c, ':' | '!' | '?' | '*'));
        if trimmed.len() < 2 {
            continue;
        }
        // Strip trailing `:line` or `:line:col` suffixes (e.g. `src/foo.py:42:5`).
        let core = trimmed
            .split_once(':')
            .map_or(trimmed, |(before, after)| {
                if after
                    .split(':')
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
                {
                    before
                } else {
                    trimmed
                }
            })
            .trim_end_matches('.');
        if core.len() < 2 {
            continue;
        }
        let lower = core.replace('\\', "/").to_ascii_lowercase();

        // Collect raw identifier tokens (`len >= 5`) for declaration symbol matching.
        for ident in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
            if ident.len() >= 5 && !ident.bytes().all(|b| b.is_ascii_digit()) {
                hints.ident_terms.insert(ident.to_owned());
            }
        }

        // Explicit hidden file/dir at root (e.g. `.gitignore`, `.github/workflows/ci.yml`).
        if lower.starts_with('.') && lower.len() >= 2 && lower.as_bytes()[1].is_ascii_alphanumeric()
        {
            hints.requested_hidden.insert(lower.clone());
        }

        if lower.contains('/') {
            let norm = lower.trim_start_matches("./").trim_start_matches('/');
            let norm_raw = core
                .replace('\\', "/")
                .trim_start_matches("./")
                .trim_start_matches('/')
                .to_owned();
            if !norm.is_empty() && !norm.contains("://") {
                if hints.explicit_paths.insert(norm.to_owned()) {
                    hints.explicit_paths_raw.push(norm_raw);
                }
                add_path_prefixes(
                    norm,
                    &mut hints.ancestors,
                    &mut hints.dir_suffixes,
                    &mut hints.requested_hidden,
                );
            }
        } else if lower.contains('.') && !lower.starts_with('.') {
            let parts: Vec<&str> = lower.split('.').collect();
            let valid_mod = parts.len() >= 2
                && parts.iter().all(|p| {
                    !p.is_empty()
                        && (p.as_bytes()[0].is_ascii_alphabetic() || p.as_bytes()[0] == b'_')
                        && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                });
            let last_is_ext = parts.last().is_some_and(|ext| {
                is_source_extension(ext)
                    || matches!(
                        *ext,
                        "txt"
                            | "sh"
                            | "bash"
                            | "lock"
                            | "cfg"
                            | "ini"
                            | "xml"
                            | "html"
                            | "htm"
                            | "csv"
                            | "log"
                            | "rst"
                    )
            });
            if valid_mod && !last_is_ext {
                hints.dotted_modules.insert(lower.clone());
                // Also register parent prefixes (e.g. `pyiceberg.expressions.and` -> `pyiceberg.expressions`)
                // and corresponding directory path prefixes (`dbt`, `dbt/adapters`, `dbt/adapters/databricks`).
                let mut dot_prefix = String::new();
                let mut slash_prefix = String::new();
                for (i, seg) in parts.iter().enumerate() {
                    if i > 0 {
                        dot_prefix.push('.');
                        slash_prefix.push('/');
                    }
                    dot_prefix.push_str(seg);
                    slash_prefix.push_str(seg);
                    if i >= 1 {
                        hints.dotted_modules.insert(dot_prefix.clone());
                    }
                    hints.ancestors.insert(slash_prefix.clone());
                    hints.dir_suffixes.insert(slash_prefix.clone());
                }
            }
        }
    }

    hints
}

fn read_regular_file_capped(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return None;
    }
    std::fs::read_to_string(path)
        .ok()
        .filter(|s| !s.contains('\0'))
}

fn infer_primary_source_roots(root: &Path) -> HashSet<String> {
    use std::fs;
    let mut roots: HashSet<String> = ["src", "lib", "pkg", "packages", "crates", "internal", "cmd"]
        .into_iter()
        .map(str::to_owned)
        .collect();

    let mut manifest_names: HashSet<String> = HashSet::new();
    let add_name = |raw: &str, out: &mut HashSet<String>| {
        let cleaned = raw
            .trim()
            .trim_matches(['"', '\'', '/', '.'])
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if !cleaned.is_empty() {
            out.insert(cleaned.clone());
            out.insert(cleaned.replace('-', "_"));
        }
        let first_seg = raw
            .trim()
            .trim_matches(['"', '\''])
            .trim_start_matches("./")
            .split('/')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if !first_seg.is_empty() && !first_seg.contains('*') {
            out.insert(first_seg.clone());
            out.insert(first_seg.replace('-', "_"));
        }
    };

    for manifest in ["pyproject.toml", "Cargo.toml"] {
        let path = root.join(manifest);
        if let Some(text) = read_regular_file_capped(&path, 64 * 1024) {
            for line in text.lines() {
                let t = line.trim();
                if let Some((_, rhs)) = t.split_once('=') {
                    let key = t.split('=').next().unwrap_or("").trim();
                    if matches!(key, "name" | "packages" | "members" | "where") {
                        for quoted in quoted_spans(rhs) {
                            add_name(quoted, &mut manifest_names);
                        }
                    }
                }
            }
        }
    }
    let pkg_json = root.join("package.json");
    if let Some(text) = read_regular_file_capped(&pkg_json, 64 * 1024) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(name) = val.get("name").and_then(|v| v.as_str()) {
                add_name(name, &mut manifest_names);
            }
            if let Some(main) = val.get("main").and_then(|v| v.as_str()) {
                add_name(main, &mut manifest_names);
            }
            if let Some(ws) = val.get("workspaces").and_then(|v| v.as_array()) {
                for item in ws.iter().filter_map(|v| v.as_str()) {
                    add_name(item, &mut manifest_names);
                }
            }
        }
    }

    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let entry_path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if !meta.file_type().is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let lower = name.to_ascii_lowercase();
            if lower.starts_with('.')
                || matches!(
                    lower.as_str(),
                    "tests"
                        | "test"
                        | "spec"
                        | "specs"
                        | "docs"
                        | "doc"
                        | "examples"
                        | "example"
                        | "fixtures"
                        | "testdata"
                        | "__fixtures__"
                        | "benchmarks"
                        | "benchmark"
                        | "node_modules"
                        | "__pycache__"
                        | "target"
                )
            {
                continue;
            }
            let has_init = fs::symlink_metadata(entry_path.join("__init__.py"))
                .is_ok_and(|m| m.file_type().is_file());
            if has_init || manifest_names.contains(&lower) {
                roots.insert(lower);
            }
        }
    }
    roots
}

fn classify_dir_tier(
    rel: &str,
    hints: &PromptPathHints,
    primary_source_roots: &HashSet<String>,
) -> usize {
    let lower = rel.to_ascii_lowercase();
    if hints.ancestors.contains(&lower)
        || hints.requested_hidden.contains(&lower)
        || hints
            .dir_suffixes
            .iter()
            .any(|suf| lower == *suf || lower.ends_with(&format!("/{suf}")))
    {
        return 0;
    }
    if lower.split('/').any(|seg| {
        seg.starts_with('.')
            || matches!(
                seg,
                "docs"
                    | "doc"
                    | "examples"
                    | "example"
                    | "fixtures"
                    | "testdata"
                    | "__fixtures__"
                    | "benchmarks"
                    | "benchmark"
            )
    }) {
        return 3;
    }
    if lower
        .split('/')
        .any(|seg| matches!(seg, "tests" | "test" | "spec" | "specs" | "__tests__"))
    {
        return 2;
    }
    let top = lower.split('/').next().unwrap_or("");
    if primary_source_roots.contains(top) {
        return 1;
    }
    2
}

fn is_test_dir_rel(rel: &str) -> bool {
    let last = rel.rsplit('/').next().unwrap_or(rel).to_ascii_lowercase();
    matches!(
        last.as_str(),
        "tests" | "test" | "spec" | "specs" | "__tests__"
    )
}

/// Verify `rel` stays strictly inside `canon_root` with no symlinks or excluded directories
/// along the path, returning `(full_path, symlink_metadata, depth)` if it exists as a regular
/// file or real directory (rejecting FIFOs, sockets, device nodes, and symlinks).
fn safe_probe_workspace_path(
    root: &Path,
    canon_root: &Path,
    rel: &str,
    max_depth: usize,
) -> Option<(PathBuf, std::fs::Metadata, usize)> {
    use std::fs;
    if rel.is_empty() || rel.contains('\\') || rel.contains('\0') {
        return None;
    }
    let segs: Vec<&str> = rel.split('/').collect();
    if segs.is_empty() || segs.len() > max_depth {
        return None;
    }
    let mut cur = root.to_owned();
    for (idx, seg) in segs.iter().enumerate() {
        if seg.is_empty()
            || matches!(
                *seg,
                "." | ".." | ".git" | "node_modules" | "__pycache__" | "target" | ".venv"
            )
        {
            return None;
        }
        cur.push(seg);
        let meta = fs::symlink_metadata(&cur).ok()?;
        let is_last = idx + 1 == segs.len();
        if !is_last {
            if !meta.file_type().is_dir() {
                return None;
            }
        } else {
            let ft = meta.file_type();
            if !ft.is_file() && !ft.is_dir() {
                return None;
            }
            let parent = cur.parent()?;
            let canon_parent = fs::canonicalize(parent).ok()?;
            if !canon_parent.starts_with(canon_root) {
                return None;
            }
            return Some((cur, meta, segs.len()));
        }
    }
    None
}

/// A depth-bounded, source-prioritized snapshot for containers with no VCS or known project layout.
/// Bound discovery separately so a long listing or dot-tree cannot crowd out deep source files.
pub(super) fn pack_terminal_workspace(
    root: &Path,
    prompt: &str,
    budget: usize,
) -> (String, HarnessPackResult) {
    use std::{
        collections::{BTreeSet, VecDeque},
        fs,
    };
    const MAX_BYTES: u64 = 50 * 1024;
    const MAX_SOURCE_BYTES: u64 = 160 * 1024;
    const MAX_SCAN_DEPTH: usize = 6;
    const MAX_SCAN_ENTRIES: usize = 512;
    const TIER2_RESERVE_ENTRIES: usize = 128;
    const MAX_TIER0_PROBES: usize = 32;
    const MAX_LISTING_ENTRIES: usize = 60;
    const LARGE_REPO_LISTING_ENTRIES: usize = 45;
    const LARGE_REPO_LISTING_MAX_TOKENS: usize = 380;
    const BUILD_FILES: &[&str] = &[
        "Makefile",
        "CMakeLists.txt",
        "pyproject.toml",
        "setup.py",
        "Cargo.toml",
        "package.json",
        "Dockerfile",
        "go.mod",
        "requirements.txt",
    ];
    struct TerminalCandidate {
        exact_tier: u8,
        score: usize,
        path: String,
        content: String,
        tokens: usize,
        named: bool,
        named_bonus: usize,
        decl_hits: usize,
        build: bool,
        is_doc: bool,
        is_aux: bool,
        is_code: bool,
        hits: usize,
    }
    struct ScannedListingEntry {
        rel: String,
        line: String,
        is_dir: bool,
        depth: usize,
        is_hidden: bool,
        requested_hidden: bool,
    }
    struct PendingDir {
        path: PathBuf,
        depth: usize,
        entries: Option<Vec<PathBuf>>,
        next_idx: usize,
    }

    let all_terms = split_query_terms(prompt);
    let hints = extract_prompt_path_hints(prompt, &all_terms);
    let primary_source_roots = infer_primary_source_roots(root);
    let mut terms = all_terms;
    terms.truncate(24);

    let mut scanned_entries: Vec<ScannedListingEntry> = Vec::new();
    let mut candidates = Vec::new();
    let mut visited_rel: HashSet<String> = HashSet::new();
    let mut queued_dirs: HashSet<PathBuf> = HashSet::new();
    let mut queues: [VecDeque<PendingDir>; 4] = Default::default();
    let mut scanned = 0usize;
    let mut bytes_left: u64 = 4 * 1024 * 1024;

    let enqueue_dir = |tier: usize,
                       path: PathBuf,
                       depth: usize,
                       queues: &mut [VecDeque<PendingDir>; 4],
                       queued_dirs: &mut HashSet<PathBuf>| {
        if depth <= MAX_SCAN_DEPTH && queued_dirs.insert(path.clone()) {
            queues[tier].push_back(PendingDir {
                path,
                depth,
                entries: None,
                next_idx: 0,
            });
        }
    };

    let ingest_file = |path: &Path,
                       rel: String,
                       depth: usize,
                       bytes: u64,
                       is_hidden: bool,
                       requested_hidden: bool,
                       bytes_left: &mut u64,
                       scanned_entries: &mut Vec<ScannedListingEntry>,
                       candidates: &mut Vec<TerminalCandidate>| {
        let lower = rel.to_ascii_lowercase();
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        let ext_lower = ext.to_ascii_lowercase();
        let is_doc = matches!(ext_lower.as_str(), "md" | "mdx" | "rst" | "txt");
        let is_code_ext = (is_source_extension(ext)
            && !is_doc
            && !matches!(ext_lower.as_str(), "json" | "yaml" | "yml" | "toml"))
            || matches!(ext_lower.as_str(), "sh" | "bash" | "pl" | "sql" | "cmake");
        let file_name_lower = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let exact_rel_path = terms.contains(&lower) || hints.explicit_paths.contains(&lower);
        let suffix_path_match = !exact_rel_path
            && (terms
                .iter()
                .any(|t| t.contains('/') && lower.ends_with(&format!("/{t}")))
                || hints
                    .explicit_paths
                    .iter()
                    .any(|p| p.contains('/') && lower.ends_with(&format!("/{p}"))));
        let dotted_module_match = !exact_rel_path
            && !suffix_path_match
            && !hints.dotted_modules.is_empty()
            && path_to_dotted_module(&lower).is_some_and(|mod_path| {
                hints
                    .dotted_modules
                    .iter()
                    .any(|m| mod_path == *m || mod_path.ends_with(&format!(".{m}")))
            });
        let exact_filename_match = !exact_rel_path
            && !suffix_path_match
            && !dotted_module_match
            && terms
                .iter()
                .any(|t| !t.contains('/') && file_name_lower == *t);
        let substring_filename_match = !exact_rel_path
            && !suffix_path_match
            && !dotted_module_match
            && !exact_filename_match
            && terms
                .iter()
                .any(|t| !t.contains('/') && t.len() >= 3 && file_name_lower.contains(t));
        let generic_basename = is_generic_ambiguous_basename(&file_name_lower);
        let exact_tier: u8 = if exact_rel_path {
            2
        } else if suffix_path_match {
            1
        } else {
            0
        };
        let named_bonus: usize = if exact_rel_path {
            300
        } else if suffix_path_match {
            250
        } else if dotted_module_match {
            220
        } else if exact_filename_match {
            if generic_basename {
                30
            } else {
                200
            }
        } else if substring_filename_match {
            if generic_basename {
                15
            } else {
                100
            }
        } else {
            0
        };
        let named = named_bonus > 0;
        let build = BUILD_FILES.contains(&rel.as_str());
        let read_cap = if named || is_code_ext {
            MAX_SOURCE_BYTES
        } else {
            MAX_BYTES
        };
        let text = if bytes <= read_cap && bytes <= *bytes_left {
            *bytes_left -= bytes;
            fs::read_to_string(path).ok().filter(|s| !s.contains('\0'))
        } else {
            None
        };
        let lines_suffix = text
            .as_ref()
            .map(|s| format!(", {} lines", s.lines().count()))
            .unwrap_or_default();
        scanned_entries.push(ScannedListingEntry {
            rel: rel.clone(),
            line: format!("{rel} ({bytes} B{lines_suffix})"),
            is_dir: false,
            depth,
            is_hidden,
            requested_hidden,
        });
        if let Some(content) = text.filter(|s| !s.is_empty() && !is_lockfile_or_generated(&rel)) {
            let source = is_source_extension(ext)
                || matches!(ext_lower.as_str(), "sh" | "bash" | "pl" | "sql" | "cmake")
                || content.starts_with("#!");
            if (source || named || build) && (!is_hidden || requested_hidden) {
                let body = content.to_ascii_lowercase();
                let hits = terms.iter().filter(|t| body.contains(t.as_str())).count();
                let is_code = is_code_ext || content.starts_with("#!");
                // Single-pass declaration symbol hits (computed ONCE per candidate code file).
                let decl_hits = if is_code && !hints.ident_terms.is_empty() {
                    let mut matched = HashSet::new();
                    for sym in extract_defined_symbols(&content, &ext_lower) {
                        let sym_lower = sym.to_ascii_lowercase();
                        if sym_lower.len() >= 5 && hints.ident_terms.contains(&sym_lower) {
                            matched.insert(sym_lower);
                        }
                    }
                    matched.len()
                } else {
                    0
                };
                let decl_bonus = decl_hits.min(2) * 110;
                if bytes <= MAX_BYTES || named || decl_hits > 0 || hits > 0 {
                    let score = named_bonus
                        + decl_bonus
                        + 60 * usize::from(build)
                        + hits * 2
                        + 4usize.saturating_sub(depth);
                    let tokens = estimate_tokens_smart(&content);
                    let is_aux = is_auxiliary_pack_path(&rel);
                    candidates.push(TerminalCandidate {
                        exact_tier,
                        score,
                        path: rel,
                        content,
                        tokens,
                        named,
                        named_bonus,
                        decl_hits,
                        build,
                        is_doc,
                        is_aux,
                        is_code,
                        hits,
                    });
                }
            }
        }
    };

    // Pre-probe explicit Tier-0 prompt paths and dotted-module targets BEFORE scanning root,
    // so a 512+ entry root directory can never starve explicitly referenced deep targets.
    if let Ok(canon_root) = fs::canonicalize(root) {
        let mut probe_candidates: BTreeSet<String> = BTreeSet::new();
        let mut sorted_roots: Vec<&str> = primary_source_roots.iter().map(String::as_str).collect();
        sorted_roots.sort_unstable();
        for p in &hints.explicit_paths_raw {
            probe_candidates.insert(p.clone());
        }
        for p in &hints.explicit_paths {
            probe_candidates.insert(p.clone());
        }
        for h in &hints.requested_hidden {
            probe_candidates.insert(h.clone());
        }
        for m in &hints.dotted_modules {
            let slash = m.replace('.', "/");
            for suffix in [
                ".py",
                "/__init__.py",
                ".rs",
                "/mod.rs",
                ".ts",
                "/index.ts",
                ".js",
                "/index.js",
            ] {
                probe_candidates.insert(format!("{slash}{suffix}"));
            }
            probe_candidates.insert(slash.clone());
            for src_root in &sorted_roots {
                if !slash.starts_with(&format!("{src_root}/")) && slash != *src_root {
                    probe_candidates.insert(format!("{src_root}/{slash}.py"));
                    probe_candidates.insert(format!("{src_root}/{slash}/__init__.py"));
                    probe_candidates.insert(format!("{src_root}/{slash}"));
                }
            }
        }
        for anc in &hints.ancestors {
            probe_candidates.insert(anc.clone());
        }
        let mut probed_hits = 0usize;
        for cand_rel in probe_candidates {
            if probed_hits >= MAX_TIER0_PROBES || scanned >= MAX_SCAN_ENTRIES {
                break;
            }
            let Some((full_path, meta, depth)) =
                safe_probe_workspace_path(root, &canon_root, &cand_rel, MAX_SCAN_DEPTH)
            else {
                continue;
            };
            let rel = normalize_path_str(full_path.strip_prefix(root).expect("probed entry"));
            let lower = rel.to_ascii_lowercase();
            let is_hidden = lower.split('/').any(|p| p.starts_with('.'));
            let requested_hidden = is_hidden
                && (hints.requested_hidden.contains(&lower)
                    || hints.requested_hidden.iter().any(|r| {
                        lower.starts_with(&format!("{r}/")) || r.starts_with(&format!("{lower}/"))
                    }));
            if meta.file_type().is_file() {
                if visited_rel.insert(lower.clone()) {
                    probed_hits += 1;
                    scanned += 1;
                    ingest_file(
                        &full_path,
                        rel,
                        depth,
                        meta.len(),
                        is_hidden,
                        requested_hidden,
                        &mut bytes_left,
                        &mut scanned_entries,
                        &mut candidates,
                    );
                    if depth > 1 && depth <= MAX_SCAN_DEPTH {
                        if let Some(parent) = full_path.parent() {
                            if parent != root {
                                enqueue_dir(
                                    0,
                                    parent.to_owned(),
                                    depth,
                                    &mut queues,
                                    &mut queued_dirs,
                                );
                            }
                        }
                    }
                }
            } else if meta.file_type().is_dir() {
                probed_hits += 1;
                if visited_rel.insert(lower) {
                    scanned += 1;
                    scanned_entries.push(ScannedListingEntry {
                        rel: rel.clone(),
                        line: format!("{rel}/"),
                        is_dir: true,
                        depth,
                        is_hidden,
                        requested_hidden,
                    });
                }
                if depth < MAX_SCAN_DEPTH {
                    enqueue_dir(0, full_path, depth + 1, &mut queues, &mut queued_dirs);
                }
            }
        }
    }

    // Queue root at depth 1 in Tier 1 so direct Tier-0 probed dirs run first, then root
    // discovers top-level src/ and tests/ before generic files consume the budget.
    enqueue_dir(1, root.to_owned(), 1, &mut queues, &mut queued_dirs);

    loop {
        if scanned >= MAX_SCAN_ENTRIES {
            break;
        }
        let next_item: Option<(usize, PendingDir)> = if let Some(d) = queues[0].pop_front() {
            Some((0, d))
        } else if !queues[1].is_empty()
            && (queues[2].is_empty() || scanned < MAX_SCAN_ENTRIES - TIER2_RESERVE_ENTRIES)
        {
            queues[1].pop_front().map(|d| (1, d))
        } else if let Some(d) = queues[2].pop_front() {
            Some((2, d))
        } else if let Some(d) = queues[1].pop_front() {
            Some((1, d))
        } else {
            queues[3].pop_front().map(|d| (3, d))
        };
        let Some((current_tier, mut pending)) = next_item else {
            break;
        };
        let entries = match pending.entries.take() {
            Some(existing) => existing,
            None => {
                let Ok(rd) = fs::read_dir(&pending.path) else {
                    continue;
                };
                let mut list: Vec<PathBuf> = rd
                    .flatten()
                    .filter(|e| {
                        !matches!(
                            e.file_name().to_str(),
                            Some(".git" | "node_modules" | "__pycache__" | "target" | ".venv")
                        )
                    })
                    .map(|e| e.path())
                    .collect();
                let is_root = pending.depth == 1;
                list.sort_by_cached_key(|p| {
                    let name = p.file_name().unwrap_or_default().to_os_string();
                    let name_str = name.to_str().unwrap_or("");
                    let lower = name_str.to_ascii_lowercase();
                    let is_hidden = lower.starts_with('.');
                    let req_hidden = is_hidden && hints.requested_hidden.contains(&lower);
                    let is_dir = fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_dir());
                    let rank: u8 = if req_hidden
                        || hints.ancestors.contains(&lower)
                        || hints.dir_suffixes.contains(&lower)
                    {
                        0
                    } else if BUILD_FILES.contains(&name_str)
                        || terms.iter().any(|t| lower.contains(t.as_str()))
                        || primary_source_roots.contains(&lower)
                        || (is_root && is_dir && !is_hidden)
                    {
                        1
                    } else if is_hidden {
                        3
                    } else {
                        2
                    };
                    (rank, name)
                });
                list
            }
        };

        let mut paused = false;
        while pending.next_idx < entries.len() {
            if scanned >= MAX_SCAN_ENTRIES {
                break;
            }
            // Enforce the Tier-2 (`tests/`) 128-entry reserve INSIDE the entry loop so a single
            // huge Tier-1 directory (e.g. 450 files in `src/`) pauses at 384 while Tier-2 dirs wait,
            // and resumes only if Tier-2 drains before 512.
            if current_tier == 1
                && !queues[2].is_empty()
                && scanned >= MAX_SCAN_ENTRIES - TIER2_RESERVE_ENTRIES
            {
                paused = true;
                break;
            }
            let path = entries[pending.next_idx].clone();
            pending.next_idx += 1;
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let rel = normalize_path_str(path.strip_prefix(root).expect("workspace entry"));
            let lower = rel.to_ascii_lowercase();
            if !visited_rel.insert(lower.clone()) {
                continue;
            }
            let is_hidden = lower.split('/').any(|p| p.starts_with('.'));
            let requested_hidden = is_hidden
                && (hints.requested_hidden.contains(&lower)
                    || hints.requested_hidden.iter().any(|r| {
                        lower.starts_with(&format!("{r}/")) || r.starts_with(&format!("{lower}/"))
                    }));
            scanned += 1;
            let ft = meta.file_type();
            if ft.is_dir() {
                scanned_entries.push(ScannedListingEntry {
                    rel: rel.clone(),
                    line: format!("{rel}/"),
                    is_dir: true,
                    depth: pending.depth,
                    is_hidden,
                    requested_hidden,
                });
                if pending.depth < MAX_SCAN_DEPTH {
                    let tier = classify_dir_tier(&rel, &hints, &primary_source_roots);
                    enqueue_dir(tier, path, pending.depth + 1, &mut queues, &mut queued_dirs);
                }
            } else if ft.is_file() {
                ingest_file(
                    &path,
                    rel,
                    pending.depth,
                    meta.len(),
                    is_hidden,
                    requested_hidden,
                    &mut bytes_left,
                    &mut scanned_entries,
                    &mut candidates,
                );
            } else {
                scanned_entries.push(ScannedListingEntry {
                    rel: rel.clone(),
                    line: format!("{rel} (link or special file)"),
                    is_dir: false,
                    depth: pending.depth,
                    is_hidden,
                    requested_hidden,
                });
            }
        }
        if paused && pending.next_idx < entries.len() {
            pending.entries = Some(entries);
            queues[current_tier].push_front(pending);
        }
    }
    let total_candidate_tokens: usize = candidates.iter().map(|c| c.tokens).sum();
    let large_repo = scanned > 40 && total_candidate_tokens > budget.saturating_mul(3);
    if large_repo {
        for cand in &mut candidates {
            if cand.is_aux && cand.named_bonus < 200 {
                cand.score = cand.score.saturating_sub(40);
            }
        }
    }
    candidates.sort_unstable_by(|a, b| {
        b.exact_tier
            .cmp(&a.exact_tier)
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| a.path.cmp(&b.path))
    });
    let effective_budget = if large_repo {
        budget.min(1_200)
    } else {
        budget
    };
    let max_files = if large_repo { 3 } else { usize::MAX };
    let is_prod_code = |c: &TerminalCandidate| {
        !c.is_aux
            && !c.build
            && c.is_code
            && c.score > 0
            && (c.named || c.decl_hits > 0 || c.hits > 0)
    };
    let mut remaining_prods = if large_repo {
        candidates.iter().filter(|c| is_prod_code(c)).count()
    } else {
        0
    };
    let prod_reserve_tokens = if remaining_prods > 0 {
        candidates
            .iter()
            .filter(|c| is_prod_code(c))
            .map(|c| c.tokens.min(400))
            .max()
            .unwrap_or(0)
            .min(effective_budget / 2)
    } else {
        0
    };
    let mut packed_manifests = 0usize;
    let mut packed_prod_code = false;
    let mut packed = HarnessPackResult::default();
    for cand in candidates {
        if packed.files.len() >= max_files {
            break;
        }
        let remaining = effective_budget.saturating_sub(packed.packed_tokens);
        if remaining == 0 {
            break;
        }
        let is_prod = is_prod_code(&cand);
        if is_prod {
            remaining_prods = remaining_prods.saturating_sub(1);
        }
        let hold_for_prod = large_repo && !packed_prod_code && remaining_prods > 0 && !is_prod;
        if hold_for_prod && packed.files.len() + 1 == max_files {
            continue;
        }
        let has_signal = cand.named || cand.decl_hits > 0 || cand.hits >= 2;
        if large_repo {
            if cand.is_doc && !cand.named {
                continue;
            }
            if !has_signal && (!is_prod || packed_prod_code) {
                if !(cand.build && packed_manifests == 0) {
                    continue;
                }
            } else if cand.build && !cand.named && packed_manifests >= 1 {
                continue;
            }
        }
        let mut file_cap = if large_repo { 600 } else { 3_000 };
        if cand.build {
            file_cap = file_cap.min(if large_repo && !cand.named { 300 } else { 400 });
        } else if cand.is_doc {
            file_cap = file_cap.min(400);
        }
        let available = if hold_for_prod {
            let headroom = remaining.saturating_sub(prod_reserve_tokens);
            if headroom == 0 {
                continue;
            }
            headroom
        } else {
            remaining
        };
        let limit = available.min(file_cap);
        let full = cand.tokens;
        packed.naive_full_tokens += full;
        let (mode, content) = if full <= limit {
            (HarnessFileMode::Full, cand.content)
        } else {
            (
                HarnessFileMode::Excerpt,
                extract_numbered_excerpt(&cand.path, &cand.content, &[], &terms, limit),
            )
        };
        let tokens = estimate_tokens_smart(&content);
        if tokens == 0 || tokens > limit {
            continue;
        }
        if cand.build {
            packed_manifests += 1;
        }
        if is_prod {
            packed_prod_code = true;
        }
        packed.packed_tokens += tokens;
        packed.files.push(HarnessPackedFile {
            info: HarnessFile {
                path: cand.path,
                mode,
                tokens,
                score: cand.score as f64,
            },
            content,
        });
    }

    // Build bounded workspace listing: keep visible top-level roots, explicitly requested
    // hidden paths, parent directories of packed files, and one nearby test directory;
    // collapse unrequested dot-subtrees and enforce BOTH entry cap AND token cap (<= 380).
    let listing_cap = if large_repo {
        LARGE_REPO_LISTING_ENTRIES
    } else {
        MAX_LISTING_ENTRIES
    };
    let mut ordered_lines: Vec<String> = Vec::with_capacity(listing_cap);
    let mut seen_rel: HashSet<String> = HashSet::new();
    let entry_by_rel: HashMap<&str, &ScannedListingEntry> = scanned_entries
        .iter()
        .map(|e| (e.rel.as_str(), e))
        .collect();
    let mut push_entry = |rel: &str, line: String| {
        if seen_rel.insert(rel.to_owned()) {
            ordered_lines.push(line);
        }
    };

    // 1. Visible top-level roots.
    for e in &scanned_entries {
        if e.depth == 1 && !e.is_hidden {
            push_entry(&e.rel, e.line.clone());
        }
    }
    // 2. Explicitly requested hidden paths (and their ancestor directories).
    for e in &scanned_entries {
        if e.requested_hidden {
            push_entry(&e.rel, e.line.clone());
        }
    }
    // 3. Parent directories of packed files (plus the packed files themselves).
    let mut packed_parents: Vec<String> = Vec::new();
    for file in &packed.files {
        let mut cur = file.info.path.as_str();
        let mut ancestors = Vec::new();
        while let Some((parent, _)) = cur.rsplit_once('/') {
            ancestors.push(parent.to_owned());
            cur = parent;
        }
        ancestors.reverse();
        for anc in ancestors {
            packed_parents.push(anc.clone());
            if let Some(entry) = entry_by_rel.get(anc.as_str()) {
                push_entry(&entry.rel, entry.line.clone());
            } else {
                push_entry(&anc, format!("{anc}/"));
            }
        }
        if let Some(entry) = entry_by_rel.get(file.info.path.as_str()) {
            push_entry(&entry.rel, entry.line.clone());
        }
    }
    // 4. One nearby test directory (preferring one close to packed files).
    let nearby_test = scanned_entries
        .iter()
        .filter(|e| e.is_dir && !e.is_hidden && is_test_dir_rel(&e.rel))
        .min_by_key(|e| {
            let shares_root = packed_parents.iter().any(|p| {
                let p_top = p.split('/').next().unwrap_or("");
                let e_top = e.rel.split('/').next().unwrap_or("");
                !p_top.is_empty() && p_top == e_top
            });
            (!shares_root, e.depth, e.rel.as_str())
        });
    if let Some(test_dir) = nearby_test {
        push_entry(&test_dir.rel, test_dir.line.clone());
    }
    // 5. Remaining visible (non-hidden) scanned entries.
    let mut collapsed_dot_roots: Vec<String> = Vec::new();
    let mut collapsed_hidden_count = 0usize;
    for e in &scanned_entries {
        if e.is_hidden && !e.requested_hidden {
            collapsed_hidden_count += 1;
            if e.depth == 1 && e.is_dir {
                collapsed_dot_roots.push(e.rel.clone());
            }
            continue;
        }
        push_entry(&e.rel, e.line.clone());
    }
    // 6. Represent unrequested top-level dot-directories as single collapsed entries if room permits.
    for dot_root in collapsed_dot_roots {
        push_entry(&dot_root, format!("{dot_root}/ (collapsed)"));
    }

    let mut listing = String::new();
    let mut emitted = 0usize;
    let mut truncated = collapsed_hidden_count > 0;
    for line in &ordered_lines {
        if emitted >= listing_cap {
            truncated = true;
            break;
        }
        if large_repo {
            let mut probe = String::with_capacity(listing.len() + line.len() + 24);
            probe.push_str(&listing);
            probe.push_str(line);
            probe.push('\n');
            probe.push_str("[listing truncated]\n");
            if estimate_tokens_smart(&probe) > LARGE_REPO_LISTING_MAX_TOKENS {
                truncated = true;
                break;
            }
        }
        listing.push_str(line);
        listing.push('\n');
        emitted += 1;
    }
    if scanned == 0 {
        listing.push_str("(empty)\n");
    } else if scanned > emitted || truncated {
        listing.push_str("[listing truncated]\n");
    }
    (listing, packed)
}

/// Deterministic repository summary shared by every Turn-0 prompt.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RepoOverview {
    /// Sorted top-level entries: `dir/ (N files)` or a file name.
    pub top_level: Vec<String>,
    /// Up to five likely unit test files, best first.
    pub unit_tests: Vec<String>,
    /// Root-level reference docs/scripts/specs with line counts: `(rel_path, lines)`.
    pub root_references: Vec<(String, usize)>,
    pub has_python: bool,
}

fn root_reference_priority(rel: &str) -> Option<u8> {
    if rel.contains('/') {
        return None;
    }
    let lower = rel.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "agents.md"
            | "contributing.md"
            | "code_of_conduct.md"
            | "security.md"
            | "license.md"
            | "changelog.md"
            | "setup.py"
            | "conftest.py"
            | "__init__.py"
    ) {
        return None;
    }
    match lower.as_str() {
        "reproduce.py" => Some(0),
        "reproduction.md" => Some(1),
        "paper.md" => Some(2),
        "materials.json" => Some(3),
        _ if lower.ends_with(".md") => Some(4),
        _ if lower.ends_with(".py") => Some(5),
        _ => None,
    }
}

fn is_unit_test_candidate(rel: &str) -> bool {
    let parts: Vec<_> = rel.split('/').collect();
    let name = parts.last().copied().unwrap_or_default();
    let ext = Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    let in_test_dir = parts[..parts.len().saturating_sub(1)]
        .iter()
        .any(|p| p.starts_with("test"));
    is_source_extension(ext)
        && (is_test_path(rel) || in_test_dir)
        && !matches!(name, "conftest.py" | "__init__.py")
        && !parts.iter().any(|p| {
            let p = p.to_ascii_lowercase();
            p.starts_with("integration")
                || p == "e2e"
                || p.starts_with("benchmark")
                || p == "fixtures"
        })
}

pub fn repo_overview(
    root: &Path,
    prompt: &str,
    packed_paths: &[String],
    settings: &IgnoreSettings,
) -> RepoOverview {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .git_ignore(settings.respect_gitignore)
        .sort_by_file_path(|a, b| a.cmp(b));
    if !settings.custom_ignore_patterns.is_empty() {
        let _ = builder.add_custom_ignore_patterns(&settings.custom_ignore_patterns);
    }
    let mut dirs: std::collections::BTreeMap<String, usize> = Default::default();
    let mut top_files = Vec::new();
    let mut tests = Vec::new();
    let mut has_python = false;
    for entry in builder.build().flatten().take(60_000) {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let rel = normalize_path_str(rel);
        has_python |= rel.ends_with(".py");
        match rel.split_once('/') {
            Some((dir, _)) => *dirs.entry(dir.to_owned()).or_default() += 1,
            None => top_files.push(rel.clone()),
        }
        if is_unit_test_candidate(&rel) {
            tests.push(rel);
        }
    }
    let mut root_refs: Vec<(u8, String, usize)> = top_files
        .iter()
        .filter_map(|rel| {
            let prio = root_reference_priority(rel)?;
            let full = root.join(rel);
            let meta = std::fs::metadata(&full).ok()?;
            if meta.len() > MAX_FILE_BYTES {
                return None;
            }
            let lines = std::fs::read_to_string(&full).ok()?.lines().count();
            Some((prio, rel.clone(), lines))
        })
        .collect();
    root_refs.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    root_refs.truncate(12);
    let root_references = root_refs
        .into_iter()
        .map(|(_, rel, lines)| (rel, lines))
        .collect();

    let mut top_level: Vec<_> = dirs
        .into_iter()
        .map(|(dir, n)| format!("{dir}/ ({n} files)"))
        .collect();
    top_level.extend(top_files);
    top_level.truncate(40);

    let stems: Vec<String> = packed_paths
        .iter()
        .filter(|p| !is_test_path(p))
        .filter_map(|p| {
            let path = Path::new(p);
            let stem = path.file_stem()?.to_str()?;
            let stem = if stem == "__init__" {
                path.parent()?.file_name()?.to_str()?
            } else {
                stem
            };
            (stem.len() >= 3).then(|| stem.to_ascii_lowercase())
        })
        .collect();
    let terms: Vec<_> = split_query_terms(prompt)
        .into_iter()
        .filter(|t| t.len() >= 4 && !t.contains(' '))
        .take(24)
        .collect();
    let mut scored: Vec<(std::cmp::Reverse<usize>, String)> = tests
        .into_iter()
        .filter_map(|rel| {
            let lower = rel.to_ascii_lowercase();
            let stem = Path::new(&lower).file_stem()?.to_str()?.to_owned();
            let base = stem
                .strip_prefix("test_")
                .or_else(|| stem.strip_suffix("_test"))
                .or_else(|| stem.strip_suffix("_tests"))
                .or_else(|| stem.strip_suffix(".test"))
                .or_else(|| stem.strip_suffix(".spec"))
                .unwrap_or(&stem);
            let mut score = 0;
            if packed_paths.contains(&rel) {
                score += 120;
            }
            for s in &stems {
                if base == s {
                    score += 100;
                } else if lower.contains(s.as_str()) {
                    score += 25;
                }
            }
            score += 10 * terms.iter().filter(|t| lower.contains(t.as_str())).count();
            if score > 0 {
                if let Ok(content) = std::fs::read_to_string(root.join(&rel)) {
                    let content = content.to_ascii_lowercase();
                    score += 8 * stems
                        .iter()
                        .filter(|s| content.contains(s.as_str()))
                        .count();
                    score += 3 * terms
                        .iter()
                        .filter(|t| content.contains(t.as_str()))
                        .count();
                }
            }
            (score > 0).then_some((std::cmp::Reverse(score), rel))
        })
        .collect();
    scored.sort();
    RepoOverview {
        top_level,
        unit_tests: scored.into_iter().take(5).map(|(_, rel)| rel).collect(),
        root_references,
        has_python,
    }
}

fn constellation_group_for_path(rel_path: &str) -> String {
    let segs: Vec<&str> = rel_path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() <= 1 {
        return "root".to_string();
    }
    let dirs = &segs[..segs.len() - 1];
    match dirs.len() {
        0 => "root".to_string(),
        1 => dirs[0].to_string(),
        _ => format!("{}/{}", dirs[0], dirs[1]),
    }
}

fn constellation_node_radius(tokens: usize) -> f32 {
    (4.5 + (tokens as f32).sqrt() * 0.19).clamp(5.0, 18.0)
}

/// Interactive Repo Constellation Graph:
/// Computes file dependency nodes, edges, fan-in blast radius, radial cluster coordinates,
/// and live Repo Vibe telemetry (most haunted hub, biggest token whale, lonely hermits).
pub async fn get_repo_constellation(
    root_path: &Path,
    settings: IgnoreSettings,
    max_nodes: Option<usize>,
) -> Result<RepoConstellation> {
    let root_owned = root_path.to_owned();
    let max_nodes = max_nodes.unwrap_or(85).clamp(10, 180);

    tokio::task::spawn_blocking(move || {
        let aliases = load_js_aliases(&root_owned);
        let files = scan_indexed_files(&root_owned, &settings, false);

        let n = files.len();
        let mut rel_to_idx: HashMap<String, usize> = HashMap::with_capacity(n);
        for (idx, f) in files.iter().enumerate() {
            rel_to_idx.insert(f.rel_path.clone(), idx);
        }

        let mut raw_edges: Vec<(usize, usize)> = Vec::new();
        let mut fan_in = vec![0usize; n];
        let mut fan_out = vec![0usize; n];

        let suffixes = python_suffixes(&rel_to_idx);
        for (u, f) in files.iter().enumerate() {
            let mut seen_targets = HashSet::new();
            for spec in &f.imports {
                if let Some(v) =
                    resolve_import_target(&f.rel_path, spec, &rel_to_idx, &aliases, &suffixes)
                {
                    if u != v && seen_targets.insert(v) {
                        raw_edges.push((u, v));
                        fan_out[u] += 1;
                        fan_in[v] += 1;
                    }
                }
            }
        }

        let tokens_vec: Vec<usize> = files
            .iter()
            .map(|f| estimate_tokens_smart(&f.content))
            .collect();
        let total_tokens: usize = tokens_vec.iter().sum();

        let mut most_haunted_hub: Option<String> = None;
        let mut most_haunted_fan_in = 0usize;
        let mut biggest_whale: Option<String> = None;
        let mut biggest_whale_tokens = 0usize;
        let mut hermit_count = 0usize;

        for i in 0..n {
            if fan_in[i] > most_haunted_fan_in {
                most_haunted_fan_in = fan_in[i];
                most_haunted_hub = Some(files[i].rel_path.clone());
            }
            if tokens_vec[i] > biggest_whale_tokens {
                biggest_whale_tokens = tokens_vec[i];
                biggest_whale = Some(files[i].rel_path.clone());
            }
            if fan_in[i] == 0 && fan_out[i] == 0 {
                hermit_count += 1;
            }
        }

        // Rank files by architectural gravity (connectivity + size) and take top `max_nodes`
        let mut indices: Vec<usize> = (0..n).collect();
        indices.sort_by(|&a, &b| {
            let ga = (fan_in[a] * 3 + fan_out[a]) * 1000 + tokens_vec[a].min(999);
            let gb = (fan_in[b] * 3 + fan_out[b]) * 1000 + tokens_vec[b].min(999);
            gb.cmp(&ga)
                .then_with(|| files[a].rel_path.cmp(&files[b].rel_path))
        });
        indices.truncate(max_nodes);
        let kept_set: HashSet<usize> = indices.iter().copied().collect();

        // Assign deterministic radial sector coordinates grouped by parent directory (up to 2 directory segments)
        let mut groups: Vec<String> = indices
            .iter()
            .map(|&i| constellation_group_for_path(&files[i].rel_path))
            .collect();
        groups.sort();
        groups.dedup();

        let mut group_member_counts: HashMap<String, usize> = HashMap::new();
        let mut group_member_cursor: HashMap<String, usize> = HashMap::new();
        for &i in &indices {
            let grp = constellation_group_for_path(&files[i].rel_path);
            *group_member_counts.entry(grp).or_insert(0) += 1;
        }

        // Allocate angular sector spans proportional to each group's node count
        let mut group_angles: HashMap<String, (f32, f32)> = HashMap::with_capacity(groups.len());
        let total_weight: f32 = groups
            .iter()
            .map(|g| (*group_member_counts.get(g).unwrap_or(&1) as f32) + 0.5)
            .sum::<f32>()
            .max(1.0);
        let mut angle_cursor = 0.0f32;
        for g in &groups {
            let w = (*group_member_counts.get(g).unwrap_or(&1) as f32) + 0.5;
            let span = std::f32::consts::TAU * (w / total_weight);
            group_angles.insert(g.clone(), (angle_cursor, span));
            angle_cursor += span;
        }

        let max_fan_in = most_haunted_fan_in.max(1) as f32;
        let cx = 500.0f32;
        let cy = 320.0f32;
        let min_x = 64.0f32;
        let max_x = 936.0f32;
        let min_y = 52.0f32;
        let max_y = 588.0f32;

        let mut nodes: Vec<ConstellationNode> = Vec::with_capacity(indices.len());
        let mut anchor_angles: Vec<f32> = Vec::with_capacity(indices.len());
        let mut node_radii: Vec<f32> = Vec::with_capacity(indices.len());

        for &i in &indices {
            let f = &files[i];
            let grp = constellation_group_for_path(&f.rel_path);
            let member_pos = {
                let c = group_member_cursor.entry(grp.clone()).or_insert(0);
                let v = *c;
                *c += 1;
                v
            };
            let member_total = (*group_member_counts.get(&grp).unwrap_or(&1)).max(1) as f32;

            let (sector_start, sector_span) = group_angles
                .get(&grp)
                .copied()
                .unwrap_or((0.0, std::f32::consts::TAU));
            let local_frac = (member_pos as f32 + 0.5) / member_total;
            let angle = sector_start + local_frac * sector_span * 0.88;

            // High fan-in hubs orbit near the inner core; leaves sit on outer rings
            let gravity = (fan_in[i] as f32 / max_fan_in).sqrt();
            let ring_jitter = ((member_pos % 3) as f32) * 34.0;
            let radius = (245.0 - gravity * 155.0 + ring_jitter).clamp(48.0, 285.0);

            let x = (cx + radius * angle.cos() * 1.45).clamp(min_x, max_x);
            let y = (cy + radius * angle.sin() * 0.96).clamp(min_y, max_y);

            let archetype = if fan_in[i] >= 5 {
                "Load-Bearing Pillar".to_string()
            } else if tokens_vec[i] >= 2500 {
                "Token Whale".to_string()
            } else if fan_out[i] >= 6 {
                "Orchestrator Weaver".to_string()
            } else if fan_in[i] == 0 && fan_out[i] == 0 {
                "Lonely Hermit".to_string()
            } else {
                "Workhorse Star".to_string()
            };

            let name = Path::new(&f.rel_path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&f.rel_path)
                .to_string();

            anchor_angles.push(angle);
            node_radii.push(constellation_node_radius(tokens_vec[i]));

            nodes.push(ConstellationNode {
                id: f.rel_path.clone(),
                path: f.abs_path.clone(),
                relative_path: f.rel_path.clone(),
                name,
                group: grp,
                language: f.ext.clone(),
                tokens: tokens_vec[i],
                fan_in: fan_in[i],
                fan_out: fan_out[i],
                x,
                y,
                archetype,
            });
        }

        // Deterministic 28-iteration collision-repulsion relaxation with gentle sector-angle spring
        let node_count = nodes.len();
        for iter in 0..28 {
            if iter < 24 {
                let spring = 0.035 * (1.0 - (iter as f32 / 24.0));
                for k in 0..node_count {
                    let ex = (nodes[k].x - cx) / 1.45;
                    let ey = (nodes[k].y - cy) / 0.96;
                    let cur_r = (ex * ex + ey * ey).sqrt().clamp(48.0, 290.0);
                    let ideal_x = (cx + cur_r * anchor_angles[k].cos() * 1.45).clamp(min_x, max_x);
                    let ideal_y = (cy + cur_r * anchor_angles[k].sin() * 0.96).clamp(min_y, max_y);
                    nodes[k].x = (nodes[k].x + (ideal_x - nodes[k].x) * spring).clamp(min_x, max_x);
                    nodes[k].y = (nodes[k].y + (ideal_y - nodes[k].y) * spring).clamp(min_y, max_y);
                }
            }

            for a in 0..node_count {
                for b in (a + 1)..node_count {
                    let dx = nodes[b].x - nodes[a].x;
                    let dy = nodes[b].y - nodes[a].y;
                    let dist_sq = dx * dx + dy * dy;
                    let min_dist = node_radii[a] + node_radii[b] + 24.0;
                    if dist_sq < min_dist * min_dist {
                        let (nx, ny, dist) = if dist_sq > 1e-4 {
                            let d = dist_sq.sqrt();
                            (dx / d, dy / d, d)
                        } else {
                            let fallback_angle =
                                ((a * 7 + b * 13 + 1) as f32) * 0.618_034 * std::f32::consts::TAU;
                            (fallback_angle.cos(), fallback_angle.sin(), 0.0)
                        };
                        let push = (min_dist - dist) * 0.55;
                        nodes[a].x = (nodes[a].x - nx * push).clamp(min_x, max_x);
                        nodes[a].y = (nodes[a].y - ny * push).clamp(min_y, max_y);
                        nodes[b].x = (nodes[b].x + nx * push).clamp(min_x, max_x);
                        nodes[b].y = (nodes[b].y + ny * push).clamp(min_y, max_y);
                    }
                }
            }
        }

        for node in &mut nodes {
            node.x = (node.x * 10.0).round() / 10.0;
            node.y = (node.y * 10.0).round() / 10.0;
        }

        let edges: Vec<ConstellationEdge> = raw_edges
            .iter()
            .filter(|(u, v)| kept_set.contains(u) && kept_set.contains(v))
            .map(|&(u, v)| ConstellationEdge {
                source: files[u].rel_path.clone(),
                target: files[v].rel_path.clone(),
                weight: 1.0,
            })
            .collect();

        Ok(RepoConstellation {
            nodes,
            edges,
            total_files: n,
            total_edges: raw_edges.len(),
            total_tokens,
            most_haunted_hub,
            most_haunted_fan_in,
            biggest_whale,
            biggest_whale_tokens,
            hermit_count,
        })
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_imports_resolve_packages_and_unique_nested_roots() {
        let paths = [
            "src/pkg/__init__.py",
            "src/pkg/submod.py",
            "src/pkg/sub/foo.py",
            "src/pkg/utils.py",
            "vendor/lib/deep/module/__init__.py",
            "one/ambiguous.py",
            "two/ambiguous.py",
            "src/pkg/sub/sibling.py",
            "utils.py",
        ];
        let files = paths
            .iter()
            .enumerate()
            .map(|(i, path)| (path.to_string(), i))
            .collect();
        let suffixes = python_suffixes(&files);
        let specs = extract_python_imports("from pkg import (\n submod as sub,\n)\nfrom .foo import bar\nfrom ..utils import baz\nimport deep.module, ambiguous\nfrom . import sibling");
        for (spec, expected) in [
            ("pkg", Some(0)),
            ("pkg.submod", Some(1)),
            (".foo", Some(2)),
            ("..utils", Some(3)),
            ("deep.module", Some(4)),
            ("ambiguous", None),
            (".sibling", Some(7)),
        ] {
            let spec = format!("py:{spec}");
            assert!(specs.contains(&spec), "{spec}");
            assert_eq!(
                resolve_import_target("src/pkg/sub/main.py", &spec, &files, &[], &suffixes),
                expected
            );
        }
    }

    #[test]
    fn composite_sections_share_slots_and_disfavor_test_suites() -> Result<()> {
        let dir = tempfile::tempdir()?;
        for (name, symbol) in [
            ("one", "alpha_widget"),
            ("other", "alpha_widget"),
            ("two", "beta_widget"),
            ("three", "gamma_widget"),
        ] {
            std::fs::write(
                dir.path().join(format!("{name}.py")),
                format!("def {symbol}():\n    return 0\n"),
            )?;
            std::fs::write(
                dir.path().join(format!("test_{name}.py")),
                format!("assert {symbol}() == 1\n").repeat(500),
            )?;
        }
        let prompt = "## Repair alpha_widget\n\n1. Adjust beta_widget\n2. Adjust gamma_widget";
        let pack = pack_with_limits(
            dir.path(),
            prompt,
            IgnoreSettings::default(),
            5000,
            HarnessPackMode::AutoCast,
            Some(3),
            Some(0),
            None,
        )?;
        assert_eq!(pack.files.len(), 3);
        for id in ["alpha", "beta", "gamma"] {
            assert!(pack
                .files
                .iter()
                .any(|f| f.content.contains(id) && !is_test_path(&f.info.path)));
        }
        let auto = pack_harness_context(
            dir.path(),
            prompt,
            IgnoreSettings::default(),
            5000,
            HarnessPackMode::AutoCast,
        )?;
        let tests: Vec<_> = auto
            .files
            .iter()
            .filter(|f| is_test_path(&f.info.path))
            .collect();
        assert_eq!(tests.len(), 2);
        assert!(tests
            .iter()
            .all(|f| f.info.mode == HarnessFileMode::Excerpt && f.info.tokens <= 1200));
        assert!(auto.skeleton_tokens_saved > 0);
        Ok(())
    }

    #[test]
    fn late_symbols_survive_term_limit_and_share_an_editable_file() -> Result<()> {
        let noise = (0..110).map(|n| format!("word{n} ")).collect::<String>();
        let words = split_query_terms(&format!(
            "{noise} src/domain.py ClockWidget pkg.Ticker.tick register_alarm `id`"
        ));
        assert_eq!(words.len(), 72);
        for term in [
            "src/domain.py",
            "clockwidget",
            "pkg.ticker.tick",
            "register_alarm",
            "id",
        ] {
            assert!(words.iter().any(|s| s == term));
        }
        let dir = tempfile::tempdir()?;
        let body = "filler_value = value * 2\n".repeat(250);
        let source =
            format!("{body}def register_alarm(): pass\n{body}def reset_clock(): pass\n{body}");
        std::fs::write(dir.path().join("domain.py"), &source)?;
        let pack = pack_harness_context(
            dir.path(),
            "1. register_alarm\n2. reset_clock",
            IgnoreSettings::default(),
            2400,
            HarnessPackMode::AutoCast,
        )?;
        assert_eq!(pack.files.len(), 1);
        assert_eq!(pack.files[0].info.mode, HarnessFileMode::Excerpt);
        assert!(pack.files[0].content.contains("def register_alarm()"));
        assert!(pack.files[0].content.contains("def reset_clock()"));
        assert_eq!(
            pack.skeleton_tokens_saved,
            estimate_tokens_smart(&source) - pack.packed_tokens
        );
        Ok(())
    }

    #[test]
    fn excerpts_preserve_exact_verbatim_lines_and_omission_bounds() {
        let lines: Vec<_> = (1..=600)
            .map(|i| format!("    item_{i} = {i} + offset  \r\n"))
            .collect();
        let source = lines.concat();
        let excerpt =
            extract_focused_excerpt("src/a.py", &source, &[410], &["item_155".into()], 2400);
        assert_eq!(excerpt, format!("{}# ... [lines 46-119 omitted] ...\n{}# ... [lines 216-349 omitted] ...\n{}# ... [lines 471-600 omitted] ...\n",
            lines[..45].concat(), lines[119..215].concat(), lines[349..470].concat()));
        assert!(estimate_tokens_smart(&excerpt) <= 2400);
        let dense = extract_focused_excerpt("a.rs", &source, &[563], &["item".into()], 750);
        assert!(dense.contains(&lines[562]) && dense.contains("// ... [lines"));
        assert!(estimate_tokens_smart(&dense) <= 750);
    }

    #[test]
    fn multiline_imports_and_builtin_aliases_resolve() {
        let content = r#"
            // import './commented';
            /* export { X } from './ignored'; */
            const sample = "import('./example')";
            import {
                M,
                type AppModel,
            } from '../types';
            import type {
                Button
            } from '#ui/button';
            export {
                X
            } from './domain';
            export * from '#lib/cn';
            const lazy = import(
                /* chunk */ '@/lazy'
            );
            require("./legacy");
            import './style.css';
        "#;
        let specs = extract_js_ts_imports(content);
        assert_eq!(
            specs,
            [
                "../types",
                "#ui/button",
                "./domain",
                "#lib/cn",
                "@/lazy",
                "./legacy",
                "./style.css"
            ]
        );
        let paths = [
            "src/app/types.ts",
            "src/ui/button.ts",
            "src/app/state/domain/index.ts",
            "src/lib/cn.ts",
            "src/lazy.tsx",
            "src/app/state/legacy.js",
            "src/app/state/style.css",
        ];
        let files: HashMap<_, _> = paths
            .iter()
            .enumerate()
            .map(|(i, path)| (path.to_string(), i))
            .collect();
        let dir = tempfile::tempdir().unwrap();
        let aliases = load_js_aliases(dir.path());
        for (i, spec) in specs.iter().enumerate() {
            assert_eq!(
                resolve_import_target(
                    "src/app/state/store.ts",
                    spec,
                    &files,
                    &aliases,
                    &python_suffixes(&files)
                ),
                Some(i),
                "{spec}"
            );
        }
    }

    #[test]
    fn package_and_tsconfig_aliases_respect_overrides_and_target_order() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r##"{
            "imports": { "#ui/*": "./widgets/*.ts", "#exact": "./widgets/button.ts" }
        }"##,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("tsconfig.json"),
            r#"{
            // Paths are relative to baseUrl.
            "compilerOptions": {
                "baseUrl": "./client",
                "paths": { /* fallback */ "app/*": ["missing/*", "features/*"], },
            },
        }"#,
        )
        .unwrap();
        let aliases = load_js_aliases(dir.path());
        let files = HashMap::from([
            ("src/ui/button.ts".into(), 0),
            ("widgets/button.ts".into(), 1),
            ("client/features/menu/index.jsx".into(), 2),
            ("client/features/menu/item.js".into(), 3),
        ]);
        for (spec, expected) in [
            ("#ui/button", 1),
            ("#exact", 1),
            ("app/menu", 2),
            ("app/menu/item", 3),
        ] {
            assert_eq!(
                resolve_import_target(
                    "src/index.ts",
                    spec,
                    &files,
                    &aliases,
                    &python_suffixes(&files)
                ),
                Some(expected),
                "{spec}"
            );
        }
        assert_eq!(
            resolve_import_target(
                "src/index.ts",
                "ui/button",
                &files,
                &aliases,
                &python_suffixes(&files)
            ),
            None
        );
    }

    #[test]
    fn quoted_strings_and_module_paths_boost_retrieval() -> Result<()> {
        let terms = split_query_terms(
            "Raise \"Invalid value for timeout\" when 'max_retries' is negative; don't crash",
        );
        for term in [
            "invalid value for timeout",
            "max_retries",
            "timeout",
            "invalid",
        ] {
            assert!(terms.iter().any(|t| t == term), "{term}: {terms:?}");
        }
        assert!(!terms.iter().any(|t| t.contains("t crash")));
        assert_eq!(
            quoted_spans("it's 'ab' and \"b c\" x'y' 'z'"),
            ["ab", "b c"]
        );
        assert_eq!(
            module_paths("pkg.sub.mod.Klass"),
            [
                "pkg/sub/mod/Klass.py",
                "pkg/sub/mod/Klass/__init__.py",
                "pkg/sub/mod.py",
                "pkg/sub/mod/__init__.py",
                "pkg/sub.py",
                "pkg/sub/__init__.py"
            ]
        );
        assert!(module_paths("calc.py").is_empty() && module_paths("a/b.c").is_empty());

        let dir = tempfile::tempdir()?;
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/pkg/sub"))?;
        std::fs::write(root.join("src/pkg/sub/mod.py"), "class Thing:\n    pass\n")?;
        // Noise mentions every query word many times but is not the module.
        std::fs::write(
            root.join("noise.py"),
            "# pkg sub mod thing helper error message\n".repeat(30),
        )?;
        std::fs::write(
            root.join("errors.py"),
            format!(
                "{}raise ValueError(\"Invalid value for timeout\")\n",
                "x = 1\n".repeat(50)
            ),
        )?;
        let pack = pack_with_limits(
            root,
            "Calling pkg.sub.mod.Thing fails with \"Invalid value for timeout\"",
            IgnoreSettings::default(),
            4000,
            HarnessPackMode::AutoCast,
            Some(2),
            Some(0),
            None,
        )?;
        let paths: Vec<_> = pack.files.iter().map(|f| f.info.path.as_str()).collect();
        assert!(paths.contains(&"src/pkg/sub/mod.py"), "{paths:?}");
        assert!(paths.contains(&"errors.py"), "{paths:?}");
        Ok(())
    }

    #[test]
    fn numbered_excerpts_label_exact_ranges_and_pack_caps_giant_files() -> Result<()> {
        let lines: Vec<_> = (1..=600)
            .map(|i| format!("    item_{i} = {i} + offset\n"))
            .collect();
        let source = lines.concat();
        let excerpt =
            extract_numbered_excerpt("src/a.py", &source, &[410], &["item_155".into()], 2400);
        assert!(excerpt.starts_with("# --- lines 1-"), "{excerpt}");
        assert!(estimate_tokens_smart(&excerpt) <= 2400);
        let mut kept = 0;
        let mut rows = excerpt.lines().peekable();
        while let Some(row) = rows.next() {
            if let Some(range) = row
                .strip_prefix("# --- lines ")
                .and_then(|r| r.strip_suffix(" ---"))
            {
                let (a, b) = range.split_once('-').unwrap();
                let (a, b): (usize, usize) = (a.parse()?, b.parse()?);
                for expected in &lines[a - 1..b] {
                    assert_eq!(Some(expected.trim_end_matches('\n')), rows.next());
                }
                kept += b + 1 - a;
            } else {
                assert!(
                    row.starts_with("# ... [lines ") && row.ends_with(" omitted] ..."),
                    "{row}"
                );
            }
        }
        assert!(kept > 200 && excerpt.contains(&lines[409]) && excerpt.contains(&lines[154]));
        // Without headers the legacy format is unchanged.
        assert!(!extract_focused_excerpt("src/a.py", &source, &[410], &[], 2400).contains("---"));

        let dir = tempfile::tempdir()?;
        let giant: String = (0..4000)
            .map(|i| format!("def widget_{i}(value):\n    return value * {i}\n"))
            .collect();
        std::fs::write(dir.path().join("giant.py"), giant)?;
        std::fs::write(
            dir.path().join("other.py"),
            "def widget_helper():\n    return 1\n",
        )?;
        let pack = pack_harness_context(
            dir.path(),
            "widget_17 and widget_helper",
            IgnoreSettings::default(),
            12_000,
            HarnessPackMode::AutoCast,
        )?;
        let giant = pack
            .files
            .iter()
            .find(|f| f.info.path == "giant.py")
            .unwrap();
        assert_eq!(giant.info.mode, HarnessFileMode::Excerpt);
        assert!(giant.info.tokens <= 3200 && giant.content.contains("# --- lines "));
        assert!(pack.files.iter().any(|f| f.info.path == "other.py"));
        Ok(())
    }

    #[test]
    fn repo_overview_prefers_related_unit_tests() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for (path, body) in [
            ("pkg/canvas.py", "def draw(): pass"),
            ("pkg/other.py", "def other(): pass"),
            ("t/unit/test_canvas.py", "from pkg.canvas import draw"),
            (
                "t/integration/test_canvas.py",
                "from pkg.canvas import draw",
            ),
            ("tests/e2e/test_canvas_flow.py", "draw"),
            ("tests/benchmarks/test_canvas_speed.py", "draw"),
            ("tests/fixtures/canvas_data.py", "draw"),
            ("tests/conftest.py", "canvas"),
            ("tests/__init__.py", ""),
            ("tests/test_draw_helpers.py", "from pkg.canvas import draw"),
            ("tests/test_unrelated.py", "assert True"),
            ("setup.py", ""),
            (".hidden/x.py", ""),
        ] {
            std::fs::create_dir_all(root.join(path).parent().unwrap())?;
            std::fs::write(root.join(path), body)?;
        }
        let overview = repo_overview(
            root,
            "Fix draw in canvas rendering",
            &["pkg/canvas.py".into()],
            &IgnoreSettings::default(),
        );
        assert_eq!(
            overview.unit_tests,
            ["t/unit/test_canvas.py", "tests/test_draw_helpers.py"]
        );
        assert!(overview.has_python);
        assert_eq!(
            overview.top_level,
            [
                "pkg/ (2 files)",
                "t/ (2 files)",
                "tests/ (7 files)",
                "setup.py"
            ]
        );
        Ok(())
    }

    #[test]
    fn query_priority_preserves_order_and_identifier_boundaries() {
        let terms = split_query_terms("verify validator unquote verify aa ab ac ad ae af ag ah ai aj ak al am an ao ap aq ar as at au av aw ax ay az src/zeta.ts. alpha.rs");
        assert_eq!(
            &terms[..5],
            &["src/zeta.ts", "alpha.rs", "validator", "unquote", "verify"]
        );
        assert!(terms.len() > 24 && terms.len() <= 72);
        assert_eq!(terms.iter().filter(|s| *s == "verify").count(), 1);
        for (body, count) in [("void width identity", 0), ("id user_id userId ID", 4)] {
            assert_eq!(boundary_hits(body, &body.to_ascii_lowercase(), "id"), count);
        }
    }

    #[test]
    fn test_context_graph_skeletonizer_ts_compression() {
        let sample = r#"import { useState } from 'react';
import type { ReviewChange } from '../types';

export interface SpellConfig {
  power: number;
  name: string;
}

export function castBigSpell(config: SpellConfig, items: ReviewChange[]): number {
  let acc = 0;
  for (const item of items) {
    if (item.status === 'pending') {
      acc += config.power * 2;
    } else if (item.status === 'applied') {
      acc += config.power;
    }
    const bonus = Math.sqrt(acc + 10);
    acc += Math.round(bonus);
    if (acc > 9000) {
      console.log('over 9000');
      acc = 9000;
    }
  }
  return acc;
}
"#;
        let res = skeletonize_content("src/spell.ts", sample);
        assert!(res.skeleton.contains("export interface SpellConfig"));
        assert!(res.skeleton.contains("export function castBigSpell"));
        assert!(res.skeleton.contains("omitted"));
        assert!(
            res.savings_percent >= 35.0,
            "expected >=35% savings, got {}",
            res.savings_percent
        );
    }

    #[test]
    fn test_context_graph_skeletonizer_rust_compression() {
        let sample = r#"use std::collections::HashMap;

pub struct ManaPool {
    pub current: u32,
    pub max: u32,
}

pub fn recharge_mana(pool: &mut ManaPool, ticks: u32) -> u32 {
    let mut gained = 0;
    for t in 0..ticks {
        let step = if t % 2 == 0 { 5 } else { 3 };
        if pool.current + step <= pool.max {
            pool.current += step;
            gained += step;
        } else {
            gained += pool.max - pool.current;
            pool.current = pool.max;
            break;
        }
    }
    gained
}
"#;
        let res = skeletonize_content("src/mana.rs", sample);
        assert!(res.skeleton.contains("pub struct ManaPool"));
        assert!(res.skeleton.contains("pub fn recharge_mana"));
        assert!(
            res.savings_percent >= 30.0,
            "expected >=30% savings, got {}",
            res.savings_percent
        );
    }

    #[tokio::test]
    async fn test_context_graph_summon_on_repo_wizard() {
        // Run directly against the repo-wizard workspace itself!
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir.parent().unwrap();
        let seed = repo_root.join("src/components/prompt/PromptComposer.tsx");
        if seed.exists() {
            let settings = IgnoreSettings {
                respect_gitignore: true,
                custom_ignore_patterns: ".git".into(),
            };
            let summoned = summon_related_context(
                repo_root,
                vec![seed.to_string_lossy().to_string()],
                settings,
                Some(8),
            )
            .await
            .unwrap();
            assert!(
                !summoned.is_empty(),
                "should summon dependencies of PromptComposer.tsx"
            );
            // Should surface direct imports like usePromptGenerator.ts or composerStore.ts or types/index.ts
            let rels: Vec<&str> = summoned.iter().map(|s| s.relative_path.as_str()).collect();
            assert!(
                rels.iter().any(|r| r.contains("composerStore")
                    || r.contains("usePromptGenerator")
                    || r.contains("MetaPromptSelector")
                    || r.contains("types/index")),
                "expected direct imports in top-8 summoned files, got: {:?}",
                rels
            );
        }
    }

    #[tokio::test]
    async fn test_cast_incantation_and_constellation_on_repo_wizard() {
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir.parent().unwrap();
        let settings = IgnoreSettings {
            respect_gitignore: true,
            custom_ignore_patterns: ".git".into(),
        };

        let inc = cast_incantation_context(
            repo_root,
            "fuzzy patch confidence match strategy".into(),
            settings.clone(),
            Some(4),
            Some(3),
        )
        .await
        .unwrap();
        assert!(
            !inc.full_files.is_empty(),
            "incantation should pick full files"
        );
        assert!(
            inc.full_files
                .iter()
                .any(|f| f.relative_path.contains("patch_engine")),
            "expected patch_engine.rs in full hits, got {:?}",
            inc.full_files
                .iter()
                .map(|f| &f.relative_path)
                .collect::<Vec<_>>()
        );

        let constellation = get_repo_constellation(repo_root, settings, Some(60))
            .await
            .unwrap();
        assert!(constellation.nodes.len() >= 10);
        assert!(constellation.total_edges > 0);
        assert!(constellation.most_haunted_hub.is_some());

        for (path, minimum) in [("src/app/types.ts", 18), ("src/lib/cn.ts", 1)] {
            let node = constellation
                .nodes
                .iter()
                .find(|node| node.relative_path == path)
                .unwrap_or_else(|| panic!("missing hub {path}"));
            println!("{path}: {} incoming imports", node.fan_in);
            assert!(
                node.fan_in >= minimum,
                "{path}: only {} incoming imports",
                node.fan_in
            );
        }

        // Group naming uses directory segments only (never filename sectors).
        assert_eq!(
            constellation_group_for_path("src/components/Header.tsx"),
            "src/components"
        );
        assert_eq!(constellation_group_for_path("src/App.tsx"), "src");
        assert_eq!(
            constellation_group_for_path("src-tauri/src/lib.rs"),
            "src-tauri/src"
        );
        assert_eq!(constellation_group_for_path("index.html"), "root");

        for node in &constellation.nodes {
            assert!(
                node.x >= 64.0 && node.x <= 936.0 && node.y >= 52.0 && node.y <= 588.0,
                "node {} out of bounds: ({}, {})",
                node.relative_path,
                node.x,
                node.y
            );
            assert!(
                !node.group.ends_with(".tsx")
                    && !node.group.ends_with(".ts")
                    && !node.group.ends_with(".rs"),
                "sector group should not include filename: {} -> {}",
                node.relative_path,
                node.group
            );
        }

        // Verify collision-repulsion relaxation preserves minimum spacing across nodes.
        for a in 0..constellation.nodes.len() {
            for b in (a + 1)..constellation.nodes.len() {
                let na = &constellation.nodes[a];
                let nb = &constellation.nodes[b];
                let dist = ((nb.x - na.x).powi(2) + (nb.y - na.y).powi(2)).sqrt();
                let min_dist = constellation_node_radius(na.tokens)
                    + constellation_node_radius(nb.tokens)
                    + 24.0;
                assert!(
                    dist + 1.0 >= min_dist,
                    "nodes {} and {} overlap: dist={:.1} < min_dist={:.1}",
                    na.relative_path,
                    nb.relative_path,
                    dist,
                    min_dist
                );
            }
        }
    }

    #[test]
    fn root_repro_enriches_abstract_queries_and_caps_giant_paper_md() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        std::fs::create_dir_all(root.join("source"))?;
        std::fs::write(
            root.join("source/rotor_calc.py"),
            r#"def compute_blade_thrust(omega, pitch, density=1.225):
    tip_speed = omega * 2.5
    return 0.5 * density * tip_speed * pitch

def integrate_wake_velocity(profile):
    return sum(profile) / max(len(profile), 1)
"#,
        )?;
        std::fs::write(
            root.join("source/unrelated.py"),
            "def parse_cli_flags(argv):\n    return list(argv)\n".repeat(12),
        )?;
        std::fs::write(
            root.join("reproduce.py"),
            r#"from source.rotor_calc import compute_blade_thrust, integrate_wake_velocity

def main():
    thrust = compute_blade_thrust(12.0, 0.15)
    wake = integrate_wake_velocity([1.0, 2.0, 3.0])
    print(f"thrust={thrust:.4f} wake={wake:.4f}")

if __name__ == "__main__":
    main()
"#,
        )?;
        std::fs::write(
            root.join("reproduction.md"),
            "# Reproduction\nRun `python3 reproduce.py` to check `compute_blade_thrust`.\n",
        )?;
        std::fs::write(
            root.join("MATERIALS.json"),
            "{\n  \"paper\": \"paper.md\",\n  \"source\": \"source\"\n}\n",
        )?;
        let paper: String = (0..650)
            .map(|i| {
                format!(
                    "## Section {i}: Steady-State Vortex Convergence\n\
                     Aerodynamic divergence and momentum balance mismatch occur when \
                     numerical relaxation exceeds stability limits in section {i}.\n"
                )
            })
            .collect();
        assert!(
            estimate_tokens_smart(&paper) > 10_000,
            "paper.md must exceed 10,000 tokens for starvation test"
        );
        std::fs::write(root.join("paper.md"), &paper)?;

        // Abstract prompt does NOT mention `rotor_calc`, `compute_blade_thrust`, or `source/`.
        let abstract_prompt = "Resolve the steady-state vortex convergence and aerodynamic divergence discrepancy in the momentum balance calculation.";
        let budget = 12_000;
        let pack = pack_harness_context(
            root,
            abstract_prompt,
            IgnoreSettings::default(),
            budget,
            HarnessPackMode::AutoCast,
        )?;
        assert!(pack.packed_tokens <= budget);
        let paths: Vec<_> = pack.files.iter().map(|f| f.info.path.as_str()).collect();
        assert!(
            paths.contains(&"source/rotor_calc.py"),
            "reproduce.py enrichment must locate source/rotor_calc.py: {paths:?}"
        );
        assert!(
            paths.contains(&"reproduce.py"),
            "small root reproduce.py must be included in Turn-0: {paths:?}"
        );
        assert!(
            paths.contains(&"reproduction.md"),
            "small root reproduction.md must be included in Turn-0: {paths:?}"
        );
        if let Some(paper_packed) = pack.files.iter().find(|f| f.info.path == "paper.md") {
            assert_eq!(paper_packed.info.mode, HarnessFileMode::Excerpt);
            assert!(
                paper_packed.info.tokens <= (budget * 18 / 100).min(1800),
                "paper.md exceeded non-code cap: {}",
                paper_packed.info.tokens
            );
        }

        // Editable-root packing also prioritizes source/rotor_calc.py and keeps paper.md capped.
        let scoped = pack_with_limits(
            root,
            abstract_prompt,
            IgnoreSettings::default(),
            budget,
            HarnessPackMode::AutoCast,
            None,
            None,
            Some("source"),
        )?;
        assert_eq!(scoped.files[0].info.path, "source/rotor_calc.py");

        // Repo overview always lists root reference files with exact line counts.
        let overview = repo_overview(root, abstract_prompt, &[], &IgnoreSettings::default());
        assert_eq!(
            overview.root_references,
            vec![
                ("reproduce.py".to_owned(), 9),
                ("reproduction.md".to_owned(), 2),
                ("paper.md".to_owned(), 1300),
                ("MATERIALS.json".to_owned(), 4),
            ]
        );
        Ok(())
    }

    #[test]
    fn pack_terminal_workspace_adapts_to_large_repos_and_preserves_small_workspaces() -> Result<()>
    {
        // 1. Large repository (>40 scanned entries, candidate tokens > 3 * budget).
        let large_dir = tempfile::tempdir()?;
        let large_root = large_dir.path();
        std::fs::create_dir_all(large_root.join("pkg"))?;
        let readme = (0..180)
            .map(|i| {
                format!(
                    "## Guide {i}\nReactive pipeline expression standardization docs section {i}.\n"
                )
            })
            .collect::<String>();
        std::fs::write(large_root.join("README.md"), &readme)?;
        let pyproject = (0..140)
            .map(|i| format!("dep_{i} = \"1.{i}.0\" # build dependency config entry\n"))
            .collect::<String>();
        std::fs::write(large_root.join("pyproject.toml"), &pyproject)?;

        // >50 KB named target source file (~65 KB) must NOT be skipped.
        let mut reactive = String::new();
        for i in 0..850 {
            reactive.push_str(&format!(
                "def filler_helper_{i}(value):\n    return value + {i} # padding line for large source file\n"
            ));
        }
        reactive.push_str(
            "def resolve_reactive_expr(expr, fallback):\n    return expr.standardize(fallback)\n",
        );
        assert!(reactive.len() > 55 * 1024 && reactive.len() < 150 * 1024);
        std::fs::write(large_root.join("pkg/reactive.py"), &reactive)?;

        // Second relevant source file (hits >= 2, not named).
        std::fs::write(
            large_root.join("pkg/binder.py"),
            "def bind_node(expr, fallback):\n    return expr.standardize(fallback)\n",
        )?;

        // 60 unrelated filler source files pushing scanned > 60 and total_candidate_tokens >> 3 * 4800.
        let filler = (0..40)
            .map(|i| format!("def unrelated_fn_{i}(alpha, beta):\n    return alpha * beta + {i}\n"))
            .collect::<String>();
        for i in 0..60 {
            std::fs::write(large_root.join(format!("pkg/mod_{i:02}.py")), &filler)?;
        }

        let prompt = "Fix resolve_reactive_expr in pkg/reactive.py so standardize handles fallback";
        let (listing, packed) = pack_terminal_workspace(large_root, prompt, 4_800);
        assert!(listing.lines().count() <= 46, "{listing}");
        assert!(
            estimate_tokens_smart(&listing) <= 380,
            "large repo listing exceeded 380 tokens: {}",
            estimate_tokens_smart(&listing)
        );
        assert!(listing.ends_with("[listing truncated]\n"));
        assert!(
            packed.packed_tokens <= 1_200,
            "large repo packed {} tokens > 1200",
            packed.packed_tokens
        );
        assert!(
            packed.files.len() <= 3,
            "large repo packed {} files > 3",
            packed.files.len()
        );
        let paths: Vec<_> = packed.files.iter().map(|f| f.info.path.as_str()).collect();
        assert!(
            !paths.contains(&"README.md"),
            "README.md bloat must be skipped on large repos: {paths:?}"
        );
        assert!(
            paths.iter().all(|p| !p.starts_with("pkg/mod_")),
            "low-score filler files must not pad Turn 0: {paths:?}"
        );
        let target = packed
            .files
            .iter()
            .find(|f| f.info.path == "pkg/reactive.py")
            .unwrap_or_else(|| panic!(">50 KB named target missing: {paths:?}"));
        assert_eq!(target.info.mode, HarnessFileMode::Excerpt);
        assert!(
            target.info.tokens <= 600,
            "target tokens={}",
            target.info.tokens
        );
        assert!(target.content.contains("resolve_reactive_expr"));
        if let Some(manifest) = packed
            .files
            .iter()
            .find(|f| f.info.path == "pyproject.toml")
        {
            assert!(
                manifest.info.tokens <= 400,
                "manifest tokens={} > 400",
                manifest.info.tokens
            );
        }

        // 2. Small 4-file workspace still packs full source files while capping manifests/README <= 400.
        let small_dir = tempfile::tempdir()?;
        let small_root = small_dir.path();
        std::fs::write(
            small_root.join("app.py"),
            "def solve(x):\n    return x * 2\n",
        )?;
        std::fs::write(
            small_root.join("util.py"),
            "def helper(y):\n    return y + 1\n",
        )?;
        std::fs::write(small_root.join("pyproject.toml"), &pyproject)?;
        std::fs::write(small_root.join("README.md"), &readme)?;

        let (_, small_packed) = pack_terminal_workspace(small_root, "Fix solve in app.py", 4_800);
        for name in ["app.py", "util.py"] {
            let file = small_packed
                .files
                .iter()
                .find(|f| f.info.path == name)
                .unwrap_or_else(|| panic!("small workspace missing {name}"));
            assert_eq!(file.info.mode, HarnessFileMode::Full);
        }
        for capped in ["pyproject.toml", "README.md"] {
            if let Some(file) = small_packed.files.iter().find(|f| f.info.path == capped) {
                assert!(
                    file.info.tokens <= 400,
                    "small workspace {capped} exceeded 400 tok: {}",
                    file.info.tokens
                );
            }
        }
        Ok(())
    }

    #[test]
    fn pack_terminal_workspace_prioritizes_exact_path_and_filename_over_substrings() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        std::fs::create_dir_all(root.join("src"))?;
        // Four shallow substring matches at depth 1 (even with query hits) must never starve src/real.py.
        for i in 1..=4 {
            std::fs::write(
                root.join(format!("a{i}_real.py")),
                format!("def real_stub_{i}():\n    return 'real_{i}'\n"),
            )?;
        }
        std::fs::write(
            root.join("src/real.py"),
            "def real_impl():\n    return 42\n",
        )?;
        // Push into large_repo mode (max_files = 4) where shallow substring collisions would starve depth-2 target.
        let filler = (0..40)
            .map(|i| format!("def filler_{i}(x):\n    return x + {i}\n"))
            .collect::<String>();
        for i in 0..45 {
            std::fs::write(root.join(format!("src/extra_{i:02}.py")), &filler)?;
        }

        // Exact relative path match (+300) beats root basename `real.py` and substring matches (+100).
        std::fs::write(root.join("real.py"), "def root_shadow():\n    return 0\n")?;
        let (_, packed_path) = pack_terminal_workspace(root, "Fix src/real.py", 4_800);
        assert_eq!(
            packed_path.files.first().map(|f| f.info.path.as_str()),
            Some("src/real.py"),
            "src/real.py must be ranked first ahead of root real.py and substrings: {:?}",
            packed_path
                .files
                .iter()
                .map(|f| (&f.info.path, f.info.score))
                .collect::<Vec<_>>()
        );
        assert!(packed_path.files[0].info.score >= 300.0);

        // Remove root shadow so exact filename match (+200) tests src/real.py vs shallower a1_real.py..a4_real.py.
        std::fs::remove_file(root.join("real.py"))?;

        // Exact filename match (+200) also beats shallower substring matches (+100).
        let (_, packed_name) = pack_terminal_workspace(root, "Fix real.py", 4_800);
        assert_eq!(
            packed_name.files.first().map(|f| f.info.path.as_str()),
            Some("src/real.py"),
            "exact filename src/real.py must beat a1_real.py..a4_real.py: {:?}",
            packed_name
                .files
                .iter()
                .map(|f| (&f.info.path, f.info.score))
                .collect::<Vec<_>>()
        );
        assert!(packed_name.files[0].info.score >= 200.0);
        Ok(())
    }

    #[test]
    fn pack_terminal_workspace_caps_named_docs_at_400_tokens() -> Result<()> {
        let design = (0..120)
            .map(|i| {
                format!(
                    "## Architecture Section {i}\nDetailed design specification for subsystem {i} covering invariants and interfaces.\n"
                )
            })
            .collect::<String>();
        assert!(
            estimate_tokens_smart(&design) > 600,
            "design.md fixture must exceed 600 tokens"
        );

        // 1. Small workspace with explicitly named doc.
        let small = tempfile::tempdir()?;
        std::fs::write(small.path().join("design.md"), &design)?;
        std::fs::write(small.path().join("app.py"), "def run():\n    return 1\n")?;
        let (_, small_packed) = pack_terminal_workspace(small.path(), "Inspect design.md", 4_800);
        let doc = small_packed
            .files
            .iter()
            .find(|f| f.info.path == "design.md")
            .expect("named design.md should be packed in small workspace");
        assert_eq!(doc.info.mode, HarnessFileMode::Excerpt);
        assert!(
            doc.info.tokens <= 400,
            "named design.md exceeded 400-token doc cap in small workspace: {}",
            doc.info.tokens
        );

        // 2. Large repository with explicitly named doc.
        let large = tempfile::tempdir()?;
        std::fs::create_dir_all(large.path().join("pkg"))?;
        std::fs::write(large.path().join("design.md"), &design)?;
        let filler = (0..40)
            .map(|i| format!("def mod_fn_{i}(v):\n    return v + {i}\n"))
            .collect::<String>();
        for i in 0..45 {
            std::fs::write(large.path().join(format!("pkg/m_{i:02}.py")), &filler)?;
        }
        let (_, large_packed) = pack_terminal_workspace(large.path(), "Inspect design.md", 4_800);
        let large_doc = large_packed
            .files
            .iter()
            .find(|f| f.info.path == "design.md")
            .expect("named design.md should be packed in large workspace");
        assert_eq!(large_doc.info.mode, HarnessFileMode::Excerpt);
        assert!(
            large_doc.info.tokens <= 400,
            "named design.md exceeded 400-token doc cap in large repo: {}",
            large_doc.info.tokens
        );
        Ok(())
    }

    #[test]
    fn pack_terminal_workspace_caps_mdx_and_prefers_prod_code_over_aux_in_large_repo() -> Result<()>
    {
        assert!(is_auxiliary_pack_path("docs/guide.mdx"));
        assert!(is_auxiliary_pack_path("docs/snippet.ts"));
        assert!(is_auxiliary_pack_path("examples/demo.py"));
        assert!(is_auxiliary_pack_path("example/run.js"));
        assert!(is_auxiliary_pack_path("tests/fixtures/widget.html"));
        assert!(is_auxiliary_pack_path("testdata/input.go"));
        assert!(is_auxiliary_pack_path("src/__fixtures__/mock.ts"));
        assert!(is_auxiliary_pack_path("index.htm"));
        assert!(!is_auxiliary_pack_path("src/widget.ts"));
        assert!(!is_auxiliary_pack_path("src/docs_renderer.ts"));

        let guide_mdx = (0..120)
            .map(|i| {
                format!(
                    "## MDX Section {i}\nDocumentation for widget rendering pipeline step {i} and options.\n"
                )
            })
            .collect::<String>();
        assert!(estimate_tokens_smart(&guide_mdx) > 600);

        // 1. Small workspace caps named .mdx at 400 tokens.
        let small = tempfile::tempdir()?;
        std::fs::write(small.path().join("guide.mdx"), &guide_mdx)?;
        std::fs::write(small.path().join("app.ts"), "export const run = () => 1;\n")?;
        let (_, small_packed) = pack_terminal_workspace(small.path(), "Inspect guide.mdx", 4_800);
        let mdx = small_packed
            .files
            .iter()
            .find(|f| f.info.path == "guide.mdx")
            .expect("named guide.mdx should be packed in small workspace");
        assert_eq!(mdx.info.mode, HarnessFileMode::Excerpt);
        assert!(
            mdx.info.tokens <= 400,
            "named guide.mdx exceeded 400-token cap: {}",
            mdx.info.tokens
        );

        // 2. Large repo: substring-matched production source beats HTML fixtures and MDX docs (-40 penalty).
        let large = tempfile::tempdir()?;
        let root = large.path();
        std::fs::create_dir_all(root.join("src"))?;
        std::fs::create_dir_all(root.join("docs"))?;
        std::fs::create_dir_all(root.join("fixtures"))?;
        std::fs::create_dir_all(root.join("examples"))?;
        std::fs::write(
            root.join("fixtures/widget_case.html"),
            "<html><body>widget render fixture test case</body></html>\n",
        )?;
        std::fs::write(root.join("docs/widget_guide.mdx"), &guide_mdx)?;
        std::fs::write(
            root.join("examples/widget_demo.ts"),
            "export function demoWidget() { return 'widget demo'; }\n",
        )?;
        std::fs::write(
            root.join("src/widget_core.ts"),
            "export function renderWidget(v: string) { return v.trim(); }\n",
        )?;
        let filler = (0..40)
            .map(|i| format!("export function unrelated_{i}(x: number) {{ return x + {i}; }}\n"))
            .collect::<String>();
        for i in 0..45 {
            std::fs::write(root.join(format!("src/mod_{i:02}.ts")), &filler)?;
        }

        let (_, packed) = pack_terminal_workspace(root, "Fix widget rendering bug", 4_800);
        let paths: Vec<_> = packed.files.iter().map(|f| f.info.path.as_str()).collect();
        assert_eq!(
            paths.first().copied(),
            Some("src/widget_core.ts"),
            "production source must beat HTML fixture and MDX doc: {paths:?}"
        );
        if let Some(doc) = packed
            .files
            .iter()
            .find(|f| f.info.path == "docs/widget_guide.mdx")
        {
            assert!(
                doc.info.tokens <= 400,
                "mdx exceeded 400 cap: {}",
                doc.info.tokens
            );
        }

        // 3. Large repo: even when 3 auxiliary files match the query by filename and production
        //    code only matches by body content, at least 1 of the 3 slots goes to production code.
        std::fs::remove_file(root.join("src/widget_core.ts"))?;
        std::fs::write(
            root.join("src/engine.ts"),
            "export function runRender(widget: string) { return renderWidget(widget); }\n",
        )?;
        let (_, packed_fallback) = pack_terminal_workspace(root, "Fix widget rendering bug", 4_800);
        let fb_paths: Vec<_> = packed_fallback
            .files
            .iter()
            .map(|f| f.info.path.as_str())
            .collect();
        assert!(
            fb_paths.len() <= 3 && fb_paths.contains(&"src/engine.ts"),
            "large_repo must reserve at least 1 of 3 slots for production code: {fb_paths:?}"
        );

        // 4. Exact-path (+300) auxiliary file still ranks first while production code still gets a slot.
        let (_, packed_exact) = pack_terminal_workspace(
            root,
            "Fix fixtures/widget_case.html rendering for widget",
            4_800,
        );
        let exact_paths: Vec<_> = packed_exact
            .files
            .iter()
            .map(|f| f.info.path.as_str())
            .collect();
        assert_eq!(
            exact_paths.first().copied(),
            Some("fixtures/widget_case.html"),
            "exact-path +300 priority must be preserved: {exact_paths:?}"
        );
        assert!(
            exact_paths.contains(&"src/engine.ts"),
            "production code must still receive a slot alongside exact-path aux file: {exact_paths:?}"
        );

        // 5. Large repo: if first production candidate is an un-excerptable 5000-char single line,
        //    the reserved production slot falls through to the next viable production candidate.
        std::fs::remove_file(root.join("src/engine.ts"))?;
        std::fs::write(
            root.join("src/widget.py"),
            format!("widget = \"{}\"\n", "a".repeat(5_000)),
        )?;
        std::fs::write(
            root.join("src/answer.py"),
            "def fix_widget():\n    return 42\n",
        )?;
        let (_, packed_fallthrough) =
            pack_terminal_workspace(root, "Fix widget rendering bug", 4_800);
        let ft_paths: Vec<_> = packed_fallthrough
            .files
            .iter()
            .map(|f| f.info.path.as_str())
            .collect();
        assert!(
            ft_paths.contains(&"src/answer.py"),
            "empty-excerpt first prod candidate must fall through to src/answer.py: {ft_paths:?}"
        );
        Ok(())
    }

    #[test]
    fn v12_pillar3_depth6_tiered_traversal_module_symbol_ranking_and_listing_collapse() -> Result<()>
    {
        // 1. Depth-6 reachability, unsigned underflow guard at depths 5/6, Tier-3 dot/docs
        //    deprioritization, generic basename discounting, dotted-module & declaration ranking,
        //    and <= 380 token listing cap with dot-subtree collapse.
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        std::fs::create_dir_all(root.join(".github/workflows"))?;
        std::fs::create_dir_all(root.join(".claude/commands"))?;
        std::fs::create_dir_all(root.join("docs/guides"))?;
        std::fs::create_dir_all(root.join("contrib"))?;
        std::fs::create_dir_all(root.join("src/fastmcp/tools/deep/sub"))?;
        std::fs::create_dir_all(root.join("tests"))?;

        // 40 noisy dot-files and 30 docs files that would drown FIFO depth-3 traversal.
        for i in 0..25 {
            std::fs::write(
                root.join(format!(".github/workflows/ci_check_{i:02}.yml")),
                format!("name: ci_{i}\non: [push]\n"),
            )?;
        }
        for i in 0..15 {
            std::fs::write(
                root.join(format!(".claude/commands/cmd_{i:02}.md")),
                format!("# command {i}\n"),
            )?;
        }
        for i in 0..30 {
            std::fs::write(
                root.join(format!("docs/guides/guide_{i:02}.md")),
                format!("# Guide {i}\nfastmcp tool_transform documentation section {i}.\n")
                    .repeat(8),
            )?;
        }
        // Ambiguous generic basename that appears in user tracebacks.
        std::fs::write(
            root.join("contrib/example.py"),
            "def run_demo():\n    return 'example'\n",
        )?;
        // Depth-5 and depth-6 zero-signal files to verify unsigned underflow guard (`4usize.saturating_sub(depth)`).
        std::fs::write(root.join("src/fastmcp/tools/deep/zero_d5.py"), "x = 1\n")?;
        std::fs::write(
            root.join("src/fastmcp/tools/deep/sub/zero_d6.py"),
            "y = 2\n",
        )?;
        // Real target at depth 4 (`src/fastmcp/tools/tool_transform.py`) matching dotted module & symbol.
        std::fs::write(
            root.join("src/fastmcp/tools/tool_transform.py"),
            "class ToolTransformConfig:\n    pass\n\ndef apply_tool_transform(payload):\n    return payload\n",
        )?;
        // Depth-6 real target matching symbol declaration (`len >= 5`).
        std::fs::write(
            root.join("src/fastmcp/tools/deep/sub/schema_adapter.py"),
            "def normalize_schema_envelope(spec):\n    return spec\n",
        )?;
        std::fs::write(
            root.join("tests/test_tools.py"),
            "def test_smoke():\n    assert True\n",
        )?;
        // Filler in src/ to push into large_repo mode (> 40 scanned, candidate tokens > 3 * budget).
        let filler = (0..45)
            .map(|i| format!("def filler_unit_{i}(a, b):\n    return a + b + {i}\n"))
            .collect::<String>();
        for i in 0..45 {
            std::fs::write(root.join(format!("src/fastmcp/mod_{i:02}.py")), &filler)?;
        }

        let prompt = "Traceback in /tmp/example.py calling fastmcp.tools.tool_transform: \
                      apply_tool_transform and normalize_schema_envelope fail on nested schema";
        let (listing, packed) = pack_terminal_workspace(root, prompt, 4_800);

        assert!(
            packed.packed_tokens <= 1_200,
            "packed_tokens={}",
            packed.packed_tokens
        );
        assert!(packed.files.len() <= 3, "files={}", packed.files.len());
        let paths: Vec<_> = packed.files.iter().map(|f| f.info.path.as_str()).collect();
        assert_eq!(
            paths.first().copied(),
            Some("src/fastmcp/tools/tool_transform.py"),
            "dotted-module + declaration target must beat generic contrib/example.py: {paths:?}"
        );
        assert!(
            paths.contains(&"src/fastmcp/tools/deep/sub/schema_adapter.py"),
            "depth-6 declaration-matched source must be reachable and ranked: {paths:?}"
        );
        assert!(
            !paths.contains(&"contrib/example.py"),
            "discounted generic basename contrib/example.py must not crowd out src/ targets: {paths:?}"
        );
        // Listing checks: <= 380 tokens, no unrequested nested dot-files, parents & tests surfaced.
        let listing_tokens = estimate_tokens_smart(&listing);
        assert!(
            listing_tokens <= 380,
            "large-repo listing exceeded 380 est tokens ({listing_tokens}):\n{listing}"
        );
        assert!(
            !listing.contains(".github/workflows/ci_check_"),
            "unrequested dot-subtree noise leaked into listing:\n{listing}"
        );
        assert!(
            !listing.contains(".claude/commands/"),
            "unrequested .claude subtree leaked into listing:\n{listing}"
        );
        assert!(
            listing.contains("src/fastmcp/tools/") && listing.contains("tests/"),
            "listing must surface packed parent dir and nearby test dir:\n{listing}"
        );

        // Explicitly requested hidden path IS surfaced in listing and Tier 0.
        let (hidden_listing, _) = pack_terminal_workspace(
            root,
            "Inspect .github/workflows/ci_check_00.yml for failing CI step",
            4_800,
        );
        assert!(
            hidden_listing.contains(".github/workflows/ci_check_00.yml"),
            "explicitly requested hidden path missing from listing:\n{hidden_listing}"
        );

        // 2. Exact relative path (+300) and path suffix (+250) strictly dominate dotted-module + decl hits.
        let (_, exact_packed) = pack_terminal_workspace(
            root,
            "Update contrib/example.py even though fastmcp.tools.tool_transform defines apply_tool_transform and ToolTransformConfig",
            4_800,
        );
        assert_eq!(
            exact_packed.files.first().map(|f| f.info.path.as_str()),
            Some("contrib/example.py"),
            "exact relative path (+300) must strictly dominate dotted-module + decl hits"
        );

        // 3. Tier 0 dotted-module ancestor priority + Tier 2 bounded reserve when Tier 1 is huge (>400 entries).
        let huge = tempfile::tempdir()?;
        let hroot = huge.path();
        std::fs::create_dir_all(hroot.join("src/bulk"))?;
        std::fs::create_dir_all(hroot.join("dbt/adapters/databricks"))?;
        std::fs::create_dir_all(hroot.join("tests"))?;
        for i in 0..460 {
            std::fs::write(
                hroot.join(format!("src/bulk/b_{i:03}.py")),
                format!("VAL_{i} = {i}\n"),
            )?;
        }
        std::fs::write(
            hroot.join("dbt/adapters/databricks/connections.py"),
            "def open_databricks_cursor():\n    return None\n",
        )?;
        std::fs::write(
            hroot.join("tests/test_databricks.py"),
            "def test_open_databricks_cursor():\n    assert True\n",
        )?;
        let (hlisting, hpacked) = pack_terminal_workspace(
            hroot,
            "Fix open_databricks_cursor in dbt.adapters.databricks.connections",
            4_800,
        );
        let hpaths: Vec<_> = hpacked.files.iter().map(|f| f.info.path.as_str()).collect();
        assert_eq!(
            hpaths.first().copied(),
            Some("dbt/adapters/databricks/connections.py"),
            "Tier-0 dotted-module ancestor must reach dbt/adapters/databricks ahead of 460 src/ files: {hpaths:?}"
        );
        assert!(
            hlisting.contains("tests/"),
            "Tier-2 bounded reserve must keep tests/ visible even with 460 Tier-1 files:\n{hlisting}"
        );
        Ok(())
    }

    #[test]
    fn v12_review_p1_2_no_traversal_starvation_on_large_root_or_large_src() -> Result<()> {
        // (a) 520 root files + prompt naming `pkg/deep/target.py` -> MUST reach and pack `pkg/deep/target.py`.
        let root_flood = tempfile::tempdir()?;
        let r = root_flood.path();
        for i in 0..520 {
            std::fs::write(r.join(format!("root_{i:03}.txt")), format!("noise {i}\n"))?;
        }
        std::fs::create_dir_all(r.join("pkg/deep"))?;
        std::fs::write(
            r.join("pkg/deep/target.py"),
            "def solve_deep_target(x):\n    return x + 42\n",
        )?;
        let (_, packed_a) =
            pack_terminal_workspace(r, "Fix solve_deep_target in pkg/deep/target.py", 4_800);
        let paths_a: Vec<_> = packed_a
            .files
            .iter()
            .map(|f| f.info.path.as_str())
            .collect();
        assert_eq!(
            paths_a.first().copied(),
            Some("pkg/deep/target.py"),
            "520 root files must not starve Tier-0 prompt path pkg/deep/target.py: {paths_a:?}"
        );

        // (b) 450 files in `src/` + `tests/test_target.py` -> Tier-2 reserve MUST still scan `tests/test_target.py`
        //     within the 512-entry cap even without naming `tests/test_target.py` as an explicit Tier-0 path.
        let src_flood = tempfile::tempdir()?;
        let s = src_flood.path();
        std::fs::create_dir_all(s.join("src"))?;
        std::fs::create_dir_all(s.join("tests"))?;
        for i in 0..450 {
            std::fs::write(
                s.join(format!("src/mod_{i:03}.py")),
                format!("def filler_src_{i}(v):\n    return v + {i}\n").repeat(6),
            )?;
        }
        std::fs::write(
            s.join("tests/test_target.py"),
            "def verify_unique_sentinel_behavior():\n    assert 1 + 1 == 2\n",
        )?;
        let (_, packed_b) = pack_terminal_workspace(
            s,
            "Investigate verify_unique_sentinel_behavior regression",
            4_800,
        );
        let paths_b: Vec<_> = packed_b
            .files
            .iter()
            .map(|f| f.info.path.as_str())
            .collect();
        assert!(
            paths_b.contains(&"tests/test_target.py"),
            "450 files in src/ must not starve tests/test_target.py within 512-entry cap: {paths_b:?}"
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn v12_review_p1_3_fifo_manifest_never_hangs_turn0() -> Result<()> {
        use std::process::Command;
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir()?;
        let root = dir.path();
        std::fs::create_dir_all(root.join("src"))?;
        std::fs::write(root.join("src/lib.rs"), "pub fn answer() -> i32 { 42 }\n")?;

        // Create FIFOs named `Cargo.toml` and `src/pipe.rs` (unopened FIFOs block indefinitely on read!).
        for fifo in [root.join("Cargo.toml"), root.join("src/pipe.rs")] {
            let status = Command::new("mkfifo").arg(&fifo).status()?;
            assert!(status.success(), "mkfifo failed for {}", fifo.display());
        }

        let started = Instant::now();
        let (listing, packed) = pack_terminal_workspace(root, "Fix answer in src/lib.rs", 4_800);
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(1),
            "pack_terminal_workspace took too long with FIFO manifest: {elapsed:?}"
        );
        assert!(
            packed.files.iter().any(|f| f.info.path == "src/lib.rs"),
            "src/lib.rs should still be packed alongside FIFO manifest: {:?}",
            packed
                .files
                .iter()
                .map(|f| &f.info.path)
                .collect::<Vec<_>>()
        );
        assert!(
            listing.contains("Cargo.toml (link or special file)"),
            "FIFO should be reported as special file without blocking:\n{listing}"
        );
        Ok(())
    }
}
