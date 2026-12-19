//! Headless entry point for the shared staged harness and its offline/live evaluations.
use anyhow::{bail, ensure, Context, Result};
use repo_wizard::{
    services::{
        acp_service::discover_acp_agents,
        context_graph_service::pack_harness_context,
        harness_service::{
            hybrid_tool_schema_sha256, hybrid_tool_schemas_json, oneshot_edit_rules,
            run_harness_loop, run_verify_command, DEFAULT_TERMINAL_TOOL_CALLS,
            DEFAULT_TERMINAL_TURNS, HYBRID_SYSTEM_PROMPT, MAX_HYBRID_TOOL_CALLS, MAX_HYBRID_TURNS,
            TERMINAL_SYSTEM_PROMPT,
        },
        review_service::process_markdown_changes,
    },
    types::*,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    time::Instant,
};

const HELP: &str = "rw pack <prompt> [--repo DIR] [--budget 12000] [--mode auto|naive]
rw run (<prompt> | - | --prompt-file PATH|-) [--repo DIR] [--verify CMD | --no-verify] [--dry-run] [--max-turns 2]
                [--agent opencode | --responses-url http://HOST:PORT/PATH] [--model ID]
                [--reasoning-effort LEVEL] [--result-json PATH] [--budget 12000]
                [--mode auto|naive] [--max-full N] [--max-skeleton N] [--editable-root DIR] [--keep-failed]
                [--hybrid [--max-turns 12] [--max-tool-calls 24]] [--terminal-mode] [--dump-prompts DIR]
                --terminal-mode implies --hybrid and allows absolute paths and Git workflows
                in a trusted container (defaults to 24 turns and 48 calls).
                Direct HTTP broker requests use OPENAI_API_KEY when set.
                --hybrid: shared Turn-0 pack plus inspect/edit/verify tools (Responses broker only);
                edits are kept unless --dry-run. --dump-prompts writes the frozen prompts and
                tool schemas (and exits when no prompt is given).
rw bench micro [--repo DIR] [--out JSON]
rw bench e2e --suite FILE.jsonl [--modes naive-full,rw-oneshot,rw-loop]
             [--agent opencode] [--model ID] [--budget 12000] [--limit N] [--task ID] [--concurrency 4] [--out JSON]";

struct Options(BTreeMap<String, String>);

impl Options {
    fn parse(args: impl Iterator<Item = String>, allowed: &[&str]) -> Result<Self> {
        let mut args = args.peekable();
        let mut values = BTreeMap::new();
        while let Some(key) = args.next() {
            ensure!(
                allowed.contains(&key.as_str()),
                "Unknown option {key}\n{HELP}"
            );
            let value = if matches!(
                key.as_str(),
                "--dry-run" | "--no-verify" | "--hybrid" | "--terminal-mode" | "--keep-failed"
            ) {
                String::new()
            } else {
                args.next()
                    .filter(|s| !s.starts_with("--") && !s.is_empty())
                    .with_context(|| format!("Expected a value for {key}"))?
            };
            ensure!(
                values.insert(key.clone(), value).is_none(),
                "Duplicate option {key}"
            );
        }
        Ok(Self(values))
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).map(String::as_str)
    }
    fn number(&self, key: &str, default: usize) -> Result<usize> {
        self.get(key).map_or(Ok(default), |s| {
            s.parse()
                .with_context(|| format!("Invalid number for {key}"))
        })
    }
    fn optional_number(&self, key: &str) -> Result<Option<usize>> {
        self.get(key).map(|_| self.number(key, 0)).transpose()
    }
    fn root(&self) -> Result<PathBuf> {
        let root = Path::new(self.get("--repo").unwrap_or(".")).canonicalize()?;
        ensure!(root.is_dir(), "Expected a repository directory");
        Ok(root)
    }
    fn mode(&self) -> Result<HarnessPackMode> {
        match self.get("--mode").unwrap_or("auto") {
            "auto" => Ok(HarnessPackMode::AutoCast),
            "naive" => Ok(HarnessPackMode::NaiveFull),
            other => bail!("Invalid mode {other}. Use auto or naive."),
        }
    }
    fn request(&self, root: &Path, prompt: String) -> Result<HarnessRunRequest> {
        ensure!(
            self.get("--verify").is_none() || self.get("--no-verify").is_none(),
            "--verify and --no-verify are mutually exclusive"
        );
        let responses_url = self.get("--responses-url").map(str::to_owned);
        let terminal_mode = self.get("--terminal-mode").is_some();
        let hybrid = terminal_mode || self.get("--hybrid").is_some();
        ensure!(
            !hybrid || responses_url.is_some(),
            "--hybrid requires --responses-url"
        );
        ensure!(
            hybrid || self.get("--max-tool-calls").is_none(),
            "--max-tool-calls requires --hybrid"
        );
        let max_turns = if terminal_mode {
            let turns = self.number("--max-turns", DEFAULT_TERMINAL_TURNS)?;
            ensure!(turns > 0, "--max-turns must be positive");
            turns
        } else if hybrid {
            let turns = self.number("--max-turns", MAX_HYBRID_TURNS)?;
            ensure!(
                (1..=MAX_HYBRID_TURNS).contains(&turns),
                "--max-turns must be 1-{MAX_HYBRID_TURNS} with --hybrid"
            );
            turns
        } else {
            self.number("--max-turns", 2)?
        };
        let max_tool_calls = self.optional_number("--max-tool-calls")?;
        if terminal_mode {
            ensure!(
                max_tool_calls != Some(0),
                "--max-tool-calls must be positive"
            );
        } else {
            ensure!(
                max_tool_calls.is_none_or(|n| (1..=MAX_HYBRID_TOOL_CALLS).contains(&n)),
                "--max-tool-calls must be 1-{MAX_HYBRID_TOOL_CALLS}"
            );
        }
        let config = if responses_url.is_some() {
            ensure!(
                self.get("--agent").is_none(),
                "Choose --agent or --responses-url"
            );
            ensure!(
                self.get("--model").is_some(),
                "--responses-url requires --model"
            );
            AcpAgentConfig::default()
        } else {
            ensure!(
                self.get("--reasoning-effort").is_none(),
                "--reasoning-effort requires --responses-url"
            );
            agent_config(self.get("--agent").unwrap_or("opencode"))?
        };
        let editable_root = normalize_editable_root(self.get("--editable-root"));
        if let Some(ref prefix) = editable_root {
            ensure!(
                !prefix.contains(['\0', '\n', '\r'])
                    && prefix.split('/').all(|s| {
                        !s.is_empty() && !matches!(s, "." | "..") && !s.eq_ignore_ascii_case(".git")
                    }),
                "Invalid --editable-root {prefix:?}"
            );
        }
        Ok(HarnessRunRequest {
            run_id: String::new(),
            root_path: root.to_string_lossy().into_owned(),
            prompt,
            config,
            api_key: responses_url
                .as_ref()
                .and_then(|_| env::var("OPENAI_API_KEY").ok()),
            responses_url,
            reasoning_effort: self.get("--reasoning-effort").map(str::to_owned),
            extra_headers: None,
            model_id: self.get("--model").map(str::to_owned),
            settings: IgnoreSettings::default(),
            pack_mode: self.mode()?,
            token_budget: Some(self.number("--budget", DEFAULT_TOKEN_BUDGET)?),
            max_turns: Some(max_turns),
            max_full: self.optional_number("--max-full")?,
            max_skeleton: self.optional_number("--max-skeleton")?,
            verify_cmd: self.get("--verify").map(str::to_owned),
            verify_timeout_secs: None,
            auto_verify: self.get("--no-verify").is_none(),
            keep_changes: self.get("--dry-run").is_none(),
            keep_failed: self.get("--keep-failed").is_some(),
            hybrid,
            terminal_mode,
            max_tool_calls: hybrid.then(|| {
                max_tool_calls.unwrap_or(if terminal_mode {
                    DEFAULT_TERMINAL_TOOL_CALLS
                } else {
                    MAX_HYBRID_TOOL_CALLS
                })
            }),
            editable_root,
        })
    }

    fn report(&self, report: &Value) -> Result<()> {
        if let Some(name) = self.get("--out").or_else(|| self.get("--result-json")) {
            let path = Path::new(name);
            if let Some(dir) = report_parent(path) {
                fs::create_dir_all(dir)?;
            }
            fs::write(path, serde_json::to_string_pretty(report)? + "\n")?;
        }
        Ok(())
    }
}

fn report_parent(path: &Path) -> Option<&Path> {
    path.parent().filter(|dir| !dir.as_os_str().is_empty())
}

fn agent_config(name: &str) -> Result<AcpAgentConfig> {
    if let Some(agent) = discover_acp_agents().into_iter().find(|a| {
        a.id == name || a.id == format!("{name}-acp") || a.id == format!("{name}-agent-acp")
    }) {
        return Ok(AcpAgentConfig {
            id: agent.id,
            name: agent.name,
            command: agent.command,
            args: agent.args,
            env: None,
        });
    }
    // Also support a local ACP executable, e.g. an offline test agent.
    let command = if name.contains(std::path::MAIN_SEPARATOR) {
        fs::canonicalize(name)?.to_string_lossy().into_owned()
    } else {
        name.to_owned()
    };
    Ok(AcpAgentConfig {
        id: name.into(),
        name: name.into(),
        command,
        args: vec![],
        env: None,
    })
}

/// Write the frozen hybrid instructions, one-shot rules and tool schemas.
fn dump_prompts(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    fs::write(dir.join("hybrid_system_prompt.txt"), HYBRID_SYSTEM_PROMPT)?;
    fs::write(
        dir.join("terminal_system_prompt.txt"),
        TERMINAL_SYSTEM_PROMPT,
    )?;
    fs::write(dir.join("oneshot_edit_rules.txt"), oneshot_edit_rules())?;
    // Byte-identical to the `tools` field sent on every hybrid request.
    fs::write(dir.join("tool_schemas.json"), hybrid_tool_schemas_json())?;
    fs::write(
        dir.join("tool_schemas.sha256"),
        format!("{}  tool_schemas.json\n", hybrid_tool_schema_sha256()),
    )?;
    Ok(())
}

fn format_packed_progress(files: &[HarnessFile], prompt_tokens: usize, pack_ms: u64) -> String {
    let items: Vec<String> = files
        .iter()
        .map(|f| format!("{}:{}", f.path, f.tokens))
        .collect();
    format!(
        "packed: {} files (~{prompt_tokens} tok) [{}] in {pack_ms}ms",
        files.len(),
        items.join(", ")
    )
}

fn progress(event: HarnessStreamEvent) {
    use HarnessStreamEvent::*;
    match event {
        Packing => eprintln!("Packing context…"),
        Packed {
            files,
            prompt_tokens,
            pack_ms,
            ..
        } => eprintln!("{}", format_packed_progress(&files, prompt_tokens, pack_ms)),
        Prompting { turn, max_turns } => eprintln!("Turn {turn}/{max_turns}"),
        Applying { .. } => eprintln!("Applying edits…"),
        Verifying { command, .. } => eprintln!("Verifying with {command}"),
        Repairing {
            stage, diagnostic, ..
        } => eprintln!("Repairing {stage} failure\n{diagnostic}"),
        _ => {}
    }
}

fn task_prompt(positional: Option<String>, file: Option<&str>) -> Result<String> {
    use std::io::{self, Read};
    let prompt = match (positional.as_deref(), file) {
        (Some(text), None) if text != "-" => text.to_owned(),
        (Some("-"), None) | (None, Some("-")) => {
            let mut text = String::new();
            io::stdin().read_to_string(&mut text)?;
            text
        }
        (None, Some(path)) => {
            fs::read_to_string(path).with_context(|| format!("Cannot read {path}"))?
        }
        _ => bail!("Supply exactly one quoted prompt or --prompt-file PATH"),
    };
    ensure!(!prompt.trim().is_empty(), "Task prompt is empty");
    Ok(prompt)
}

async fn execute_run(opts: &Options, positional: Option<String>) -> Result<String> {
    let keep = opts.get("--dry-run").is_none();
    let run_result = async {
        let prompt = task_prompt(positional, opts.get("--prompt-file"))?;
        let req = opts.request(&opts.root()?, prompt)?;
        run_harness_loop(req, progress).await
    }
    .await;
    let result = match run_result {
        Ok(result) => result,
        Err(err) => {
            if let Err(write_err) = opts.report(&json!({
                "success": false,
                "error": format!("{err:#}"),
            })) {
                eprintln!("Failed to write result JSON: {write_err:#}");
            }
            return Err(err);
        }
    };
    opts.report(&serde_json::to_value(&result)?)?;
    let approx = if result.usage.is_some() { "" } else { "~" };
    if result.tool_schema_sha256.is_some() {
        eprintln!(
            "{} tool call(s) · {} edit failure(s) · {} compaction(s) · {} rollback(s)",
            result.tool_calls,
            result.edit_failures,
            result.compaction_events.len(),
            result.rollbacks
        );
    }
    eprintln!(
        "{} turn(s) · {approx}{} input / {approx}{} total tokens · {} ms (pack {}, verify {})",
        result.turns,
        result.prompt_tokens,
        result.total_tokens,
        result.wall_ms,
        result.pack_ms,
        result.verify_ms
    );
    if let Some(error) = result.error {
        bail!("{error}");
    }
    eprintln!(
        "{} · {}",
        if result.verified {
            "Verified"
        } else {
            "Unverified"
        },
        if keep {
            "Changes kept"
        } else {
            "Dry run, edits rolled back"
        }
    );
    Ok(result.final_markdown)
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        None | Some("-h" | "--help" | "help") => println!("{HELP}"),
        Some(cmd @ ("pack" | "run")) => {
            let mut args = args.peekable();
            let positional = args.next_if(|s| !s.starts_with("--"));
            if cmd == "pack" {
                let prompt = task_prompt(positional, None)?;
                let opts = Options::parse(args, &["--repo", "--budget", "--mode"])?;
                let packed = pack_harness_context(
                    &opts.root()?,
                    &prompt,
                    IgnoreSettings::default(),
                    opts.number("--budget", DEFAULT_TOKEN_BUDGET)?,
                    opts.mode()?,
                )?;
                println!("{}", serde_json::to_string_pretty(&packed)?);
            } else {
                let opts = Options::parse(
                    args,
                    &[
                        "--repo",
                        "--verify",
                        "--no-verify",
                        "--agent",
                        "--model",
                        "--budget",
                        "--max-turns",
                        "--mode",
                        "--dry-run",
                        "--prompt-file",
                        "--result-json",
                        "--max-full",
                        "--max-skeleton",
                        "--editable-root",
                        "--responses-url",
                        "--reasoning-effort",
                        "--hybrid",
                        "--terminal-mode",
                        "--max-tool-calls",
                        "--keep-failed",
                        "--dump-prompts",
                    ],
                )?;
                if let Some(dir) = opts.get("--dump-prompts") {
                    dump_prompts(Path::new(dir))?;
                    if positional.is_none() && opts.get("--prompt-file").is_none() {
                        eprintln!("Wrote frozen prompts and tool schemas to {dir}");
                        return Ok(());
                    }
                }
                let markdown = execute_run(&opts, positional).await?;
                println!("{markdown}");
            }
        }
        Some("bench") => match args.next().as_deref() {
            Some("micro") => micro(&Options::parse(args, &["--repo", "--out"])?).await?,
            Some("e2e") => {
                e2e(&Options::parse(
                    args,
                    &[
                        "--suite",
                        "--modes",
                        "--agent",
                        "--model",
                        "--budget",
                        "--limit",
                        "--task",
                        "--concurrency",
                        "--out",
                    ],
                )?)
                .await?
            }
            _ => bail!("{HELP}"),
        },
        _ => bail!("{HELP}"),
    }
    Ok(())
}

fn median(values: impl Iterator<Item = f64>) -> f64 {
    let mut v: Vec<_> = values.collect();
    v.sort_by(f64::total_cmp);
    if v.is_empty() {
        return 0.0;
    }
    (v[(v.len() - 1) / 2] + v[v.len() / 2]) / 2.0
}

const QUERIES: [(&str, &str); 10] = [
    (
        "core/parser.rs",
        "Reject malformed hunks in parse_hunk_header for unified patches",
    ),
    (
        "core/patch_engine.rs",
        "Require a unique fuzzy candidate in apply_hunks",
    ),
    (
        "core/entropy_meter.rs",
        "Preserve comments inside strings in canonical_code_hash",
    ),
    (
        "services/acp_service.rs",
        "Validate session model selection during AcpHandshake",
    ),
    (
        "services/archaeology_service.rs",
        "Normalize git rename paths in parse_git_log before hotspot scoring",
    ),
    (
        "services/context_graph_service.rs",
        "Resolve TypeScript alias imports for summon_related_context",
    ),
    (
        "services/review_service.rs",
        "Keep creation preconditions when grouping operations in process_markdown_changes",
    ),
    (
        "services/evokit_service.rs",
        "Allow unquote to read single quoted front matter values",
    ),
    (
        "core/fs_utils.rs",
        "Check for concurrent changes before delete_file_if_matches removes a file",
    ),
    (
        "src/app/components/PatchArenaView.ts",
        "Display patch confidence in the verdictCard for each contestant",
    ),
];

fn retrieval_track(root: &Path, mode: HarnessPackMode) -> Result<Value> {
    let mut cases = Vec::new();
    let mut latency = Vec::new();
    let (mut full, mut packed, mut used, mut corpus) = (0usize, 0usize, 0usize, 0usize);
    // Both modes see the same source corpus. Exclude this driver because it
    // contains every benchmark query and ground-truth target verbatim.
    let mut settings = IgnoreSettings::default();
    settings
        .custom_ignore_patterns
        .push_str("\n/src-tauri/src/bin/rw.rs\n/src/bin/rw.rs");
    for (target, query) in QUERIES {
        let start = Instant::now();
        let pack = pack_harness_context(root, query, settings.clone(), DEFAULT_TOKEN_BUDGET, mode)?;
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        latency.push(ms);
        let hit = pack
            .files
            .iter()
            .find(|f| Path::new(&f.info.path).ends_with(target));
        let is_full = hit.is_some_and(|f| f.info.mode == HarnessFileMode::Full);
        full += usize::from(is_full);
        packed += usize::from(hit.is_some());
        used += pack.packed_tokens;
        corpus += pack.naive_full_tokens;
        cases.push(json!({"target":target,"query":query,"full":is_full,"packed":hit.is_some(),
            "packed_tokens":pack.packed_tokens,"full_repo_tokens":pack.naive_full_tokens,"pack_ms":ms}));
    }
    let label = if mode == HarnessPackMode::AutoCast {
        "AutoCast"
    } else {
        "NaiveFull"
    };
    let compression = if used == 0 {
        0.0
    } else {
        corpus as f64 / used as f64
    };
    let full_rate = full as f64 * 100.0 / cases.len() as f64;
    let packed_rate = packed as f64 * 100.0 / cases.len() as f64;
    let latency = median(latency.into_iter());
    println!(
        "| {label} | {full_rate:.1}% | {packed_rate:.1}% | {compression:.2}× | {latency:.2} |"
    );
    Ok(
        json!({"mode":label,"recall_full":full_rate,"recall_packed":packed_rate,
        "compression_ratio":compression,"median_pack_ms":latency,"cases":cases}),
    )
}

fn patch(search: &str, new: &str) -> String {
    format!("MODIFY sample.ts\n```\n<<<<<<< SEARCH\n{search}\n=======\n{new}\n>>>>>>> REPLACE\n```")
}

fn diff(body: &str) -> String {
    format!("--- a/sample.ts\n+++ b/sample.ts\n{body}\n")
}

struct Scenario {
    label: &'static str,
    original: &'static str,
    proposal: String,
    expected: Option<&'static str>,
}

fn scenarios() -> [Scenario; 20] {
    let case = |label, original, proposal, expected| Scenario {
        label,
        original,
        proposal,
        expected,
    };
    [
        case(
            "exact",
            "red\nblue\n",
            patch("red", "green"),
            Some("green\nblue\n"),
        ),
        case(
            "inline",
            "let x=1;\n",
            patch("x=1", "x=2"),
            Some("let x=2;\n"),
        ),
        case("unicode", "你好\n", patch("你好", "您好"), Some("您好\n")),
        case("crlf", "a\r\nb\r\n", patch("b", "c"), Some("a\r\nc\r\n")),
        case("no final newline", "a\nb", patch("b", "c"), Some("a\nc")),
        case(
            "indent spaces",
            "  a\n    b\n",
            patch("a\n  b", "a\n  c"),
            Some("  a\n    c\n"),
        ),
        case(
            "indent tabs",
            "\tgo\n\t\tfast\n",
            patch("go\n\tfast", "go\n\tslow"),
            Some("\tgo\n\t\tslow\n"),
        ),
        case(
            "fuzzy typo",
            "function computeScore(value: number) {\n  return value * 10;\n}\n",
            patch(
                "function computeScores(value: number) {\n  return value * 10;\n}",
                "return 0;",
            ),
            Some("return 0;\n"),
        ),
        case(
            "multi-hunk",
            "north\nsouth\n",
            format!("{}\n{}", patch("north", "east"), patch("south", "west")),
            Some("east\nwest\n"),
        ),
        case(
            "unified",
            "red\n",
            diff("@@ -1 +1 @@\n-red\n+blue"),
            Some("blue\n"),
        ),
        case(
            "unified context",
            "a\nb\nc\n",
            diff("@@ -1,3 +1,3 @@\n a\n-b\n+d\n c"),
            Some("a\nd\nc\n"),
        ),
        case(
            "unified insertion",
            "a\n",
            diff("@@ -1 +1,2 @@\n a\n+b"),
            Some("a\nb\n"),
        ),
        case("ambiguous", "a\na\n", patch("a", "b"), None),
        case("overlapping", "aaa\n", patch("aa", "b"), None),
        case("missing", "orange\n", patch("violet", "blue"), None),
        case(
            "malformed fence",
            "red\n",
            "MODIFY sample.ts\n```\n<<<<<<< SEARCH\nred".into(),
            None,
        ),
        case(
            "duplicate separator",
            "x\n",
            patch("x", "y\n=======\nz"),
            None,
        ),
        case(
            "invalid range",
            "red\n",
            diff("@@ -1,2 +1 @@\n-red\n+green"),
            None,
        ),
        case(
            "stale diff",
            "let count = 1234;\n",
            diff("@@ -1 +1 @@\n-let count = 1235;\n+let count = 0;"),
            None,
        ),
        case(
            "later hunk missing",
            "red\n",
            format!("{}\n{}", patch("red", "blue"), patch("absent", "black")),
            None,
        ),
    ]
}

async fn fidelity_track() -> Result<Value> {
    let dir = tempfile::tempdir()?;
    let mut cases = Vec::new();
    let mut latency = Vec::new();
    let (mut valid, mut applied, mut false_accepts) = (0, 0, 0);
    for case in scenarios() {
        fs::write(dir.path().join("sample.ts"), case.original)?;
        let start = Instant::now();
        let result = process_markdown_changes(&case.proposal, &dir.path().to_string_lossy()).await;
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        latency.push(elapsed);
        let ops = result.as_deref().unwrap_or_default();
        let pass = if let Some(expected) = case.expected {
            valid += 1;
            let correct = matches!(ops, [ChangeOperation::Modify { file_path, content, .. }]
                if file_path == "sample.ts" && content == expected);
            applied += usize::from(correct);
            correct
        } else {
            false_accepts += usize::from(!ops.is_empty());
            ops.is_empty()
        };
        cases.push(
            json!({"scenario":case.label, "valid":case.expected.is_some(), "passed":pass,
            "latency_ms":elapsed, "error":result.err().map(|e|e.to_string())}),
        );
    }
    let apply_rate = applied as f64 * 100.0 / valid as f64;
    let false_rate = false_accepts as f64 * 100.0 / (cases.len() - valid) as f64;
    let latency = median(latency.into_iter());
    println!("\n### B · Patch fidelity\n\n| Scenarios | Valid apply | False accept | Median ms |\n|---:|---:|---:|---:|");
    println!(
        "| {} | {apply_rate:.1}% | {false_rate:.1}% | {latency:.3} |",
        cases.len()
    );
    Ok(
        json!({"valid_apply_rate":apply_rate,"false_accept_rate":false_rate,
        "median_latency_ms":latency,"cases":cases}),
    )
}

async fn micro(opts: &Options) -> Result<()> {
    let mut root = opts.root()?;
    if opts.get("--repo").is_none()
        && root.ends_with("src-tauri")
        && root
            .join("../src/app/components/PatchArenaView.ts")
            .is_file()
    {
        root.pop();
    }
    println!("### A · Context retrieval (10 queries)\n\n| Mode | Recall@Full | Recall@Packed | Full repo / packed | Median pack ms |\n|---|---:|---:|---:|---:|");
    let retrieval = [
        retrieval_track(&root, HarnessPackMode::AutoCast)?,
        retrieval_track(&root, HarnessPackMode::NaiveFull)?,
    ];
    let fidelity = fidelity_track().await?;
    opts.report(&json!({"retrieval":retrieval,"fidelity":fidelity}))?;
    ensure!(
        fidelity["false_accept_rate"] == 0.0,
        "Patch engine accepted an invalid proposal"
    );
    Ok(())
}

// Metadata such as difficulty and ground-truth target_files is intentionally
// ignored here. Only the task prompt and visible fixture reach the packer.
#[derive(Clone, Deserialize)]
struct Task {
    id: String,
    fixture_dir: PathBuf,
    heldout_dir: PathBuf,
    prompt: String,
    verify_cmd: String,
    eval_cmd: String,
}

fn copy_tree(source: &Path, dest: &Path, fixture: bool) -> Result<()> {
    ensure!(
        fs::symlink_metadata(source)?.is_dir(),
        "Expected directory: {}",
        source.display()
    );
    if dest.try_exists()? {
        ensure!(
            fs::symlink_metadata(dest)?.is_dir(),
            "Invalid destination: {}",
            dest.display()
        );
    } else {
        fs::create_dir(dest)?;
    }
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        let to = dest.join(&name);
        let kind = entry.file_type()?;
        if kind.is_dir() {
            if fixture && (name == "target" || name == "node_modules") {
                continue;
            }
            copy_tree(&entry.path(), &to, fixture)?;
        } else {
            ensure!(
                kind.is_file(),
                "Unsupported fixture entry: {}",
                entry.path().display()
            );
            // Replace the directory entry, never follow an existing link when
            // overlaying held-out tests on a workspace the agent has touched.
            match fs::remove_file(&to) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            fs::copy(entry.path(), to)?;
        }
    }
    Ok(())
}

#[derive(Default, Serialize)]
struct Trial {
    task_id: String,
    mode: String,
    resolved: bool,
    apply_ok: bool,
    first_try_apply_ok: bool,
    turns: usize,
    prompt_tokens: usize,
    total_tokens: usize,
    skeleton_saved_tokens: usize,
    full_fixture_tokens: usize,
    wall_ms: u64,
    pack_ms: u64,
    verify_ms: u64,
    error: Option<String>,
}

async fn evaluate(opts: &Options, base: &Path, task: &Task, trial: &mut Trial) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    copy_tree(&base.join(&task.fixture_dir), root, true).context("Copy fixture")?;
    let mut req = opts.request(root, task.prompt.clone())?;
    let repair = trial.mode == "rw-loop";
    req.pack_mode = if trial.mode == "naive-full" {
        HarnessPackMode::NaiveFull
    } else {
        HarnessPackMode::AutoCast
    };
    req.max_turns = Some(if repair { 2 } else { 1 });
    req.auto_verify = repair;
    req.verify_cmd = repair.then(|| task.verify_cmd.clone());
    req.keep_changes = true;
    let result = run_harness_loop(req, |_| {}).await?;
    trial.apply_ok = result.apply_ok;
    trial.first_try_apply_ok = result.first_try_apply_ok;
    trial.turns = result.turns;
    trial.prompt_tokens = result.prompt_tokens;
    trial.total_tokens = result.total_tokens;
    trial.skeleton_saved_tokens = result.skeleton_tokens_saved;
    trial.full_fixture_tokens = result.naive_full_tokens;
    trial.wall_ms = result.wall_ms;
    trial.pack_ms = result.pack_ms;
    trial.verify_ms = result.verify_ms;
    trial.error = result.error;
    // No exposure to held-out tests during packing, prompting, or verification.
    copy_tree(&base.join(&task.heldout_dir), root, false).context("Overlay held-out tests")?;
    let check = run_verify_command(root, &task.eval_cmd, DEFAULT_VERIFY_TIMEOUT).await?;
    trial.resolved = check.exit_code == Some(0);
    if !trial.resolved && trial.error.is_none() {
        trial.error = Some(check.compact_diagnostic);
    }
    Ok(())
}

#[derive(Serialize)]
struct Summary {
    mode: String,
    total: usize,
    resolved: usize,
    resolved_rate: f64,
    median_tokens: f64,
    median_prompt_tokens: f64,
    median_ms: f64,
    mean_turns: f64,
    first_try_apply: f64,
    token_eff: f64,
    speed_score: f64,
    composite: f64,
}

fn summarize(mode: &str, trials: &[Trial]) -> Summary {
    let rows: Vec<_> = trials.iter().filter(|r| r.mode == mode).collect();
    let total = rows.len();
    let naive: Vec<_> = trials.iter().filter(|r| r.mode == "naive-full").collect();
    let reference = if naive.is_empty() {
        median(rows.iter().map(|r| r.full_fixture_tokens as f64))
    } else {
        median(naive.iter().map(|r| r.total_tokens as f64))
    };
    let resolved = rows.iter().filter(|r| r.resolved).count();
    let resolved_rate = 100.0 * resolved as f64 / total as f64;
    let first_try_apply =
        100.0 * rows.iter().filter(|r| r.first_try_apply_ok).count() as f64 / total as f64;
    let median_tokens = median(rows.iter().map(|r| r.total_tokens as f64));
    let median_prompt_tokens = median(rows.iter().map(|r| r.prompt_tokens as f64));
    let median_ms = median(rows.iter().map(|r| r.wall_ms as f64));
    let mean_turns = rows.iter().map(|r| r.turns).sum::<usize>() as f64 / total as f64;
    let token_eff = ((1.0 - median_tokens / reference.max(1.0)) * 100.0).clamp(0., 100.);
    let speed_score = ((1.0 - median_ms / 120_000.0) * 100.0).clamp(0., 100.);
    let composite = if resolved == 0 {
        0.
    } else {
        0.60 * resolved_rate + 0.20 * token_eff + 0.10 * speed_score + 0.10 * first_try_apply
    };
    Summary {
        mode: mode.to_owned(),
        total,
        resolved,
        resolved_rate,
        median_tokens,
        median_prompt_tokens,
        median_ms,
        mean_turns,
        first_try_apply,
        token_eff,
        speed_score,
        composite,
    }
}

async fn e2e(opts: &Options) -> Result<()> {
    let suite = Path::new(opts.get("--suite").context("Expected --suite FILE.jsonl")?);
    let base = suite.parent().context("Invalid suite path")?;
    let modes: Vec<_> = opts
        .get("--modes")
        .unwrap_or("naive-full,rw-oneshot,rw-loop")
        .split(',')
        .map(str::trim)
        .collect();
    let mut unique = HashSet::new();
    for mode in &modes {
        ensure!(
            matches!(*mode, "naive-full" | "rw-oneshot" | "rw-loop") && unique.insert(mode),
            "Invalid or duplicate mode {mode}"
        );
    }
    let mut tasks = Vec::new();
    let mut ids = HashSet::new();
    for (line, text) in fs::read_to_string(suite)?.lines().enumerate() {
        if text.trim().is_empty() {
            continue;
        }
        let task: Task =
            serde_json::from_str(text).with_context(|| format!("Suite line {}", line + 1))?;
        ensure!(ids.insert(task.id.clone()), "Duplicate task {}", task.id);
        if opts.get("--task").is_none_or(|id| task.id == id) {
            tasks.push(task);
        }
    }
    tasks.truncate(opts.number("--limit", usize::MAX)?);
    ensure!(!tasks.is_empty(), "No matching tasks");
    let concurrency = opts.number("--concurrency", 4)?.max(1);
    let jobs: Vec<(usize, Task, String)> = tasks
        .iter()
        .flat_map(|task| {
            modes
                .iter()
                .map(move |mode| (task.clone(), (*mode).to_string()))
        })
        .enumerate()
        .map(|(idx, (task, mode))| (idx, task, mode))
        .collect();
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(concurrency));
    let opts_arc = std::sync::Arc::new(Options(opts.0.clone()));
    let base_arc = std::sync::Arc::new(base.to_path_buf());
    let mut handles = Vec::with_capacity(jobs.len());
    for (idx, task, mode) in jobs {
        let sem = std::sync::Arc::clone(&sem);
        let opts_clone = std::sync::Arc::clone(&opts_arc);
        let base_clone = std::sync::Arc::clone(&base_arc);
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.expect("semaphore open");
            let mut row = Trial {
                task_id: task.id.clone(),
                mode: mode.clone(),
                ..Default::default()
            };
            if let Err(e) = evaluate(&opts_clone, &base_clone, &task, &mut row).await {
                row.error = Some(format!("{e:#}"));
            }
            eprintln!(
                "done {} ({}) -> resolved={} apply={} turns={} prompt={} total={} wall={}ms",
                row.task_id,
                row.mode,
                row.resolved,
                row.apply_ok,
                row.turns,
                row.prompt_tokens,
                row.total_tokens,
                row.wall_ms
            );
            (idx, row)
        }));
    }
    let mut indexed = Vec::with_capacity(handles.len());
    for handle in handles {
        indexed.push(handle.await?);
    }
    indexed.sort_by_key(|(idx, _)| *idx);
    println!("### Held-out results\n\n| Task | Mode | Resolved | Apply | First try | Turns | Prompt | Total | Saved | Wall ms | Pack ms | Verify ms |\n|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
    let mut trials = Vec::with_capacity(indexed.len());
    for (_, row) in indexed {
        println!(
            "| {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} |",
            row.task_id,
            row.mode,
            row.resolved,
            row.apply_ok,
            row.first_try_apply_ok,
            row.turns,
            row.prompt_tokens,
            row.total_tokens,
            row.skeleton_saved_tokens,
            row.wall_ms,
            row.pack_ms,
            row.verify_ms
        );
        if let Some(err) = &row.error {
            eprintln!(
                "{} ({}) · {}",
                row.task_id,
                row.mode,
                err.lines().next().unwrap_or_default()
            );
        }
        trials.push(row);
    }
    println!("\n### Mode comparison\n\n| Mode | Resolved | Median input | Median total | Token efficiency | Median ms | Mean turns | First try | Pareto score / 100 |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    let mut summaries = Vec::new();
    for mode in modes {
        let s = summarize(mode, &trials);
        println!(
            "| {} | {:.1}% ({}/{}) | {:.1} | {:.1} | {:.1}% | {:.1} | {:.2} | {:.1}% | {:.2} |",
            s.mode,
            s.resolved_rate,
            s.resolved,
            s.total,
            s.median_prompt_tokens,
            s.median_tokens,
            s.token_eff,
            s.median_ms,
            s.mean_turns,
            s.first_try_apply,
            s.composite
        );
        summaries.push(s);
    }
    opts.report(&json!({"suite":suite,"agent":opts.get("--agent").unwrap_or("opencode"),"model":opts.get("--model"),
        "budget":opts.number("--budget", DEFAULT_TOKEN_BUDGET)?, "results":trials,"summary":summaries}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_prompt_and_limits_are_preserved_without_an_agent() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("prompt.txt");
        let task = "  Preserve whitespace\r\n\n";
        fs::write(&path, task)?;
        let opts = Options::parse(
            [
                "--responses-url",
                "http://127.0.0.1:8080/v1/responses",
                "--model",
                "demo",
                "--max-full",
                "6",
                "--max-skeleton",
                "0",
            ]
            .into_iter()
            .map(str::to_owned),
            &["--responses-url", "--model", "--max-full", "--max-skeleton"],
        )?;
        let req = opts.request(root.path(), task_prompt(None, path.to_str())?)?;
        assert_eq!(req.prompt, task);
        assert_eq!((req.max_full, req.max_skeleton), (Some(6), Some(0)));
        assert!(req.config.command.is_empty());
        assert!(task_prompt(Some(task.into()), path.to_str()).is_err());
        Ok(())
    }

    #[test]
    fn hybrid_flags_validate_limits_and_dump_frozen_prompts() -> Result<()> {
        let root = tempfile::tempdir()?;
        let allowed = [
            "--responses-url",
            "--model",
            "--hybrid",
            "--terminal-mode",
            "--max-turns",
            "--max-tool-calls",
            "--editable-root",
            "--keep-failed",
            "--dry-run",
            "--prompt-file",
        ];
        let parse = |args: &[&str]| {
            Options::parse(args.iter().map(|s| s.to_string()), &allowed)
                .and_then(|o| o.request(root.path(), "task".into()))
        };
        let url = [
            "--responses-url",
            "http://127.0.0.1:1/v1/responses",
            "--model",
            "m",
        ];
        let req = parse(
            &[
                &url[..],
                &["--hybrid", "--keep-failed", "--editable-root", "./source/"],
            ]
            .concat(),
        )?;
        assert!(req.hybrid && req.keep_failed && req.keep_changes);
        assert_eq!((req.max_turns, req.max_tool_calls), (Some(12), Some(24)));
        assert_eq!(req.editable_root.as_deref(), Some("source"));
        assert!(!req.terminal_mode);
        for (flags, turns, calls) in [
            (vec!["--hybrid", "--terminal-mode"], 24, 48),
            (vec!["--terminal-mode", "--max-turns", "9"], 9, 48),
            (vec!["--terminal-mode", "--max-tool-calls", "60"], 24, 60),
            (
                vec![
                    "--terminal-mode",
                    "--max-turns",
                    "30",
                    "--max-tool-calls",
                    "7",
                ],
                30,
                7,
            ),
        ] {
            let req = parse(&[&url[..], &flags].concat())?;
            assert!(req.hybrid && req.terminal_mode);
            assert_eq!(
                (req.max_turns, req.max_tool_calls),
                (Some(turns), Some(calls))
            );
        }
        let req = parse(
            &[
                &url[..],
                &[
                    "--hybrid",
                    "--max-turns",
                    "6",
                    "--max-tool-calls",
                    "9",
                    "--editable-root",
                    "/source/pkg/",
                    "--dry-run",
                ],
            ]
            .concat(),
        )?;
        assert_eq!((req.max_turns, req.max_tool_calls), (Some(6), Some(9)));
        assert_eq!(req.editable_root.as_deref(), Some("source/pkg"));
        assert!(!req.keep_changes);
        let req = parse(&[&url[..], &["--editable-root", "."]].concat())?;
        assert_eq!(req.editable_root, None);
        let req = parse(&url)?;
        assert!(!req.hybrid && !req.keep_failed && req.max_tool_calls.is_none());
        assert_eq!(req.max_turns, Some(2));
        for bad in [
            vec!["--hybrid"],
            vec!["--terminal-mode"],
            [&url[..], &["--terminal-mode", "--max-turns", "0"]].concat(),
            [&url[..], &["--terminal-mode", "--max-tool-calls", "0"]].concat(),
            [&url[..], &["--hybrid", "--max-turns", "13"]].concat(),
            [&url[..], &["--hybrid", "--max-tool-calls", "25"]].concat(),
            [&url[..], &["--max-tool-calls", "4"]].concat(),
            [&url[..], &["--editable-root", "../outside"]].concat(),
        ] {
            assert!(parse(&bad).is_err(), "{bad:?}");
        }
        // `--prompt-file -` keeps its value instead of being read as a flag.
        let opts = Options::parse(
            ["--prompt-file", "-"].iter().map(|s| s.to_string()),
            &allowed,
        )?;
        assert_eq!(opts.get("--prompt-file"), Some("-"));

        let dir = root.path().join("freeze");
        dump_prompts(&dir)?;
        let dumped_hybrid = fs::read_to_string(dir.join("hybrid_system_prompt.txt"))?;
        assert_eq!(dumped_hybrid, HYBRID_SYSTEM_PROMPT);
        assert_eq!(
            fs::read_to_string(dir.join("terminal_system_prompt.txt"))?,
            TERMINAL_SYSTEM_PROMPT
        );
        assert!(dumped_hybrid.contains("Never trust exit code 0 alone"));
        assert!(dumped_hybrid.contains("python3 -c"));
        assert!(dumped_hybrid.contains("Editable root"));
        assert_eq!(
            fs::read_to_string(dir.join("oneshot_edit_rules.txt"))?,
            oneshot_edit_rules()
        );
        let schemas = fs::read_to_string(dir.join("tool_schemas.json"))?;
        assert_eq!(schemas, hybrid_tool_schemas_json());
        assert_eq!(
            serde_json::from_str::<Value>(&schemas)?
                .as_array()
                .unwrap()
                .len(),
            3
        );
        assert!(fs::read_to_string(dir.join("tool_schemas.sha256"))?
            .starts_with(&hybrid_tool_schema_sha256()));
        assert_eq!(
            format_packed_progress(
                &[
                    HarnessFile {
                        path: "src/a.py".into(),
                        mode: HarnessFileMode::Full,
                        tokens: 420,
                        score: 100.0,
                    },
                    HarnessFile {
                        path: "src/b.py".into(),
                        mode: HarnessFileMode::Excerpt,
                        tokens: 390,
                        score: 80.0,
                    },
                ],
                1120,
                28
            ),
            "packed: 2 files (~1120 tok) [src/a.py:420, src/b.py:390] in 28ms"
        );
        Ok(())
    }

    #[test]
    fn score_uses_naive_median_and_zeroes_unresolved_modes() {
        let trial = |mode: &str, tokens, solved| Trial {
            mode: mode.to_string(),
            resolved: solved,
            total_tokens: tokens,
            first_try_apply_ok: true,
            wall_ms: 60_000,
            full_fixture_tokens: 1000,
            ..Default::default()
        };
        let rows = [
            trial("naive-full", 100, false),
            trial("naive-full", 300, false),
            trial("rw-loop", 100, true),
            trial("rw-loop", 100, false),
        ];
        assert_eq!(summarize("naive-full", &rows).composite, 0.);
        let result = summarize("rw-loop", &rows);
        assert_eq!(result.token_eff, 50.);
        assert_eq!(result.composite, 55.);
        assert_eq!(summarize("rw-loop", &rows[2..]).token_eff, 90.);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn isolated_suite_scores_only_after_overlay_and_exports_all_modes() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for name in ["fixture/target", "fixture/node_modules", "hidden/tests"] {
            fs::create_dir_all(root.join(name))?;
        }
        let source = root.join("fixture/value.py");
        fs::write(&source, "before\n")?;
        fs::write(root.join("fixture/check"), "visible")?;
        fs::write(root.join("hidden/check"), "secret")?;
        fs::write(root.join("hidden/tests/extra"), "added")?;
        let suite = root.join("tasks.jsonl");
        fs::write(&suite, json!({
            "id":"fixture", "fixture_dir":"fixture", "heldout_dir":"hidden",
            "prompt":"Update value.py", "verify_cmd":"grep -q repaired value.py",
            "eval_cmd":"grep -q secret check && test -f tests/extra && grep -q repaired value.py"
        }).to_string())?;
        let agent = root.join("agent");
        fs::write(
            &agent,
            r#"#!/usr/bin/env python3
import json, pathlib, sys
assert pathlib.Path("check").read_text() == "visible"
assert not any(pathlib.Path(p).exists() for p in ["tests/extra","target","node_modules"])
for raw in sys.stdin:
    req = json.loads(raw)
    reply = {}
    if req["method"] == "session/new":
        reply = {"sessionId":"mock"}
    if req["method"] == "session/prompt":
        text = req["params"]["prompt"][0]["text"]
        assert "secret" not in text
        value = "repaired" if "verify failed:" in text else "candidate"
        patch = "REWRITE value.py\n```\n" + value + "\n```"
        print(json.dumps({"method":"session/update", "params":{"update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text", "text":patch}}}}), flush=True)
        reply = {"stopReason":"end_turn"}
    print(json.dumps({"jsonrpc":"2.0", "id":req["id"], "result":reply}), flush=True)
"#,
        )?;
        fs::set_permissions(&agent, fs::Permissions::from_mode(0o700))?;
        let out = root.join("report.json");
        let opts = Options::parse(
            [
                "--agent",
                agent.to_str().unwrap(),
                "--suite",
                suite.to_str().unwrap(),
                "--out",
                out.to_str().unwrap(),
            ]
            .into_iter()
            .map(str::to_owned),
            &["--agent", "--suite", "--out"],
        )?;
        e2e(&opts).await?;
        let report: Value = serde_json::from_slice(&fs::read(out)?)?;
        let trials = report["results"].as_array().unwrap();
        assert_eq!(trials.len(), 3);
        assert!(trials.iter().all(|t| t["apply_ok"] == true), "{trials:?}");
        assert!(trials[..2]
            .iter()
            .all(|t| t["resolved"] == false && t["turns"] == 1));
        assert_eq!(trials[2]["resolved"], true);
        assert_eq!(trials[2]["turns"], 2);
        assert_eq!(fs::read_to_string(source)?, "before\n");
        Ok(())
    }

    #[tokio::test]
    async fn execute_run_always_persists_result_json_on_error() -> Result<()> {
        assert_eq!(report_parent(Path::new("rw_result.json")), None);
        assert_eq!(
            report_parent(Path::new("nested/rw_result.json")),
            Some(Path::new("nested"))
        );

        let dir = tempfile::tempdir()?;
        let missing_repo = dir.path().join("does-not-exist");
        let setup_err_json = dir.path().join("nested/setup_err.json");
        let allowed = [
            "--repo",
            "--result-json",
            "--responses-url",
            "--model",
            "--hybrid",
        ];
        let opts = Options::parse(
            [
                "--repo",
                missing_repo.to_str().unwrap(),
                "--result-json",
                setup_err_json.to_str().unwrap(),
                "--responses-url",
                "http://127.0.0.1:1/v1/responses",
                "--model",
                "demo",
            ]
            .into_iter()
            .map(str::to_owned),
            &allowed,
        )?;
        assert!(execute_run(&opts, Some("task".into())).await.is_err());
        let saved: Value = serde_json::from_str(&fs::read_to_string(&setup_err_json)?)?;
        assert_eq!(saved["success"], false);
        assert!(saved["error"].as_str().is_some_and(|s| !s.is_empty()));

        // Also verify result.error path persists the full HarnessRunResult before bailing.
        let repo = tempfile::tempdir()?;
        let run_err_json = dir.path().join("run_err.json");
        let opts = Options::parse(
            [
                "--repo",
                repo.path().to_str().unwrap(),
                "--result-json",
                run_err_json.to_str().unwrap(),
                "--responses-url",
                "ftp://invalid",
                "--model",
                "demo",
                "--hybrid",
            ]
            .into_iter()
            .map(str::to_owned),
            &allowed,
        )?;
        assert!(execute_run(&opts, Some("task".into())).await.is_err());
        let saved: Value = serde_json::from_str(&fs::read_to_string(&run_err_json)?)?;
        assert_eq!(saved["success"], false);
        assert_eq!(saved["turns"], 1);
        assert!(saved["error"]
            .as_str()
            .is_some_and(|s| s.contains("http://")));
        Ok(())
    }
}
