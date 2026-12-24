//! Product trials and the separate benchmark broker.
#[path = "../tui/mod.rs"]
mod tui;

use anyhow::{bail, ensure, Context, Result};
use repo_wizard::{
    services::{
        acp_service::discover_acp_agents,
        context_graph_service::pack_harness_context,
        git_service,
        harness_service::{
            hybrid_tool_schema_sha256, hybrid_tool_schemas_json, oneshot_edit_rules,
            run_harness_loop, run_verify_command, DEFAULT_TERMINAL_TOOL_CALLS,
            DEFAULT_TERMINAL_TURNS, HYBRID_SYSTEM_PROMPT, MAX_HYBRID_TOOL_CALLS, MAX_HYBRID_TURNS,
            TERMINAL_SYSTEM_PROMPT,
        },
        review_service::process_markdown_changes,
        trial_check::VerdictId,
        trial_engine::{self, TrialEvent, TrialRequest},
        trial_lock::TrialLock,
        trial_sanitize::{sanitize_error, sanitize_redacted_plain},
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

const PACK_HELP: &str =
    "Usage: rw pack (<prompt> | - | -- <prompt>) [--repo DIR] [--budget 12000] [--mode auto|naive]

Pack repository context for a prompt and print pretty JSON to stdout.
Pass '-' to read the prompt from stdin, or '-- <prompt>' for prompts starting with '-'.";

const RUN_HELP: &str = "Usage: rw run (<prompt> | - | -- <prompt> | --prompt-file PATH|-) [--repo DIR]
              [--agent NAME|PATH] [--model ID] [--trust] [--json]
              [--setup CMD] [--verify CMD | --no-verify] [--max-tries N]
              [--agent-timeout S] [--check-timeout S] [--apply | --apply-anyway]

  Runs in private copies. Review only by default. Import limit 10 MiB per file.
  --trust records trust for this folder. A trial copy is not a sandbox.
  Agent, setup and check commands run with your OS permissions and may affect
  things outside this folder. Undo cannot reverse those effects.
  --setup requires a detected or explicit --verify command and runs before
  each check. Defaults to one attempt, 900 seconds for
  the agent and 600 seconds per setup or check. --json prints the receipt.
  --apply writes only a passed result. --apply-anyway also permits non-green
  changes. Undo with rw undo [--repo DIR] [--trial ID].

Trial exit codes
  0 passed   2 usage error   10 check failed   11 change produced without green
  12 no change   13 stale or refused   14 lock or trust refused
  15 run stopped   130 SIGINT

Responses broker benchmark modes for trusted containers only
              --responses-url http://HOST:PORT/PATH --model ID
              [--verify CMD | --no-verify] [--dry-run] [--max-turns 2]
              [--reasoning-effort LEVEL] [--result-json PATH] [--budget 12000]
              [--mode auto|naive] [--max-full N] [--max-skeleton N] [--editable-root DIR] [--keep-failed]
              [--hybrid [--max-turns 12] [--max-tool-calls 24]] [--terminal-mode] [--dump-prompts DIR]

  --terminal-mode  Implies --hybrid and allows absolute paths and Git workflows
                   in a trusted container (defaults to 24 turns and 48 calls).
  --hybrid         Shared Turn-0 pack plus inspect/edit/verify tools (Responses broker only);
                   edits are kept unless --dry-run.
  --dump-prompts   Write the frozen prompts and tool schemas. Without a prompt, use this flag alone.
  Direct HTTP broker requests use OPENAI_API_KEY when set.";

const UNDO_HELP:&str="Usage: rw undo [--repo DIR] [--trial ID]\nRestore the most recent applied trial or the specified trial.";

const DOCTOR_HELP: &str = "Usage: rw doctor [--json] [--repo DIR]

Read-only environment diagnostics: rw version, Git availability, repository status,
and locally discovered ACP agents (no model calls, no environment dumps).";

const BENCH_MICRO_HELP: &str = "Usage: rw bench micro [--repo DIR] [--out JSON]

Run offline micro-benchmarks for patch parsing/application and context packing.";

const BENCH_E2E_HELP: &str =
    "Usage: rw bench e2e --suite FILE.jsonl [--modes naive-full,rw-oneshot,rw-loop]
                    [--agent opencode] [--model ID] [--budget 12000] [--limit N]
                    [--task ID] [--concurrency 4] [--out JSON]

Run isolated end-to-end benchmark trials against a JSONL task suite.";

const BENCH_HELP: &str = "Usage: rw bench <micro|e2e> [OPTIONS]

Subcommands:
  micro   Run offline micro-benchmarks [--repo DIR] [--out JSON]
  e2e     Run end-to-end suite benchmarks --suite FILE.jsonl [...]

Run 'rw bench <subcommand> --help' for subcommand options.";

const HELP: &str = "Usage: rw <command> [OPTIONS]

Commands:
  tui     rw tui [--repo DIR] [--demo] [...]   One terminal, one session
  pack    rw pack (<prompt> | - | -- <prompt>) [--repo DIR] [--budget 12000] [--mode auto|naive]
  run     rw run (<prompt> | - | -- <prompt> | --prompt-file PATH|-) [--repo DIR] [...]
  undo    rw undo [--repo DIR] [--trial ID]
  doctor  rw doctor [--json] [--repo DIR]
  bench   rw bench <micro|e2e> [...]

Global flags:
  -h, --help     Show help (also supported on every subcommand)
  -V, --version  Show rw version

Run 'rw <command> --help' for full command options.
With no command in an interactive terminal, rw opens rw tui in this folder.";

const PACK_ALLOWED: &[&str] = &["--repo", "--budget", "--mode"];
const TRIAL_ONLY: &[&str] = &[
    "--setup",
    "--max-tries",
    "--agent-timeout",
    "--check-timeout",
    "--trust",
    "--apply",
    "--apply-anyway",
    "--json",
    "--agent",
];
const RUN_ALLOWED: &[&str] = &[
    "--setup",
    "--max-tries",
    "--agent-timeout",
    "--check-timeout",
    "--trust",
    "--apply",
    "--apply-anyway",
    "--json",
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
];
const RUN_BOOL_FLAGS: &[&str] = &[
    "--trust",
    "--apply",
    "--apply-anyway",
    "--json",
    "--dry-run",
    "--no-verify",
    "--hybrid",
    "--terminal-mode",
    "--keep-failed",
];
const DOCTOR_ALLOWED: &[&str] = &["--json", "--repo"];
const DOCTOR_BOOL_FLAGS: &[&str] = &["--json"];
const BENCH_MICRO_ALLOWED: &[&str] = &["--repo", "--out"];
const BENCH_E2E_ALLOWED: &[&str] = &[
    "--suite",
    "--modes",
    "--agent",
    "--model",
    "--budget",
    "--limit",
    "--task",
    "--concurrency",
    "--out",
];

fn rw_version() -> &'static str {
    option_env!("REPO_WIZARD_RELEASE_TAG")
        .filter(|s| !s.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"))
}

#[derive(Debug, Default)]
struct Options(BTreeMap<String, String>);

enum ParseOutcome {
    Help,
    Parsed {
        positional: Option<String>,
        opts: Options,
    },
}

#[derive(Debug)]
enum CliCommand {
    Print(String),
    Pack {
        positional: Option<String>,
        opts: Options,
    },
    Run {
        positional: Option<String>,
        opts: Options,
    },
    Doctor {
        json: bool,
        repo: Option<String>,
    },
    Undo(Options),
    BenchMicro(Options),
    BenchE2e(Options),
}

#[derive(Debug, Serialize, Deserialize)]
struct DoctorAgentReport {
    id: String,
    name: String,
    command: String,
    available: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct DoctorReport {
    version: String,
    git_available: bool,
    git_version: Option<String>,
    cwd_is_git_repo: bool,
    acp_agents: Vec<DoctorAgentReport>,
}

fn parse_args_with_help(
    args: impl Iterator<Item = String>,
    allowed: &[&str],
    bool_flags: &[&str],
    allow_positional: bool,
    help_text: &str,
) -> Result<ParseOutcome> {
    let mut args = args.peekable();
    let mut values = BTreeMap::new();
    let mut positional: Option<String> = None;

    while let Some(token) = args.next() {
        if allow_positional && token == "--" {
            if let Some(lit) = args.next() {
                ensure!(
                    positional.is_none(),
                    "Unexpected extra positional argument {lit:?}\n\n{help_text}"
                );
                positional = Some(lit);
            }
            if let Some(extra) = args.next() {
                bail!("Unexpected extra positional argument {extra:?}\n\n{help_text}");
            }
            break;
        }

        if matches!(token.as_str(), "-h" | "--help") {
            return Ok(ParseOutcome::Help);
        }

        if token.starts_with('-') && token != "-" {
            if !allowed.contains(&token.as_str()) {
                if allow_positional {
                    bail!(
                        "Unknown option {token} (use -- before a prompt starting with '-')\n\n{help_text}"
                    );
                } else {
                    bail!("Unknown option {token}\n\n{help_text}");
                }
            }
            let value = if bool_flags.contains(&token.as_str()) {
                String::new()
            } else {
                args.next()
                    .filter(|s| !s.starts_with("--") && !s.is_empty())
                    .with_context(|| format!("Expected a value for {token}"))?
            };
            ensure!(
                values.insert(token.clone(), value).is_none(),
                "Duplicate option {token}"
            );
        } else if allow_positional {
            ensure!(
                positional.is_none(),
                "Unexpected extra positional argument {token:?}\n\n{help_text}"
            );
            positional = Some(token);
        } else {
            bail!("Unexpected positional argument {token:?}\n\n{help_text}");
        }
    }

    Ok(ParseOutcome::Parsed {
        positional,
        opts: Options(values),
    })
}

impl Options {
    #[cfg_attr(not(test), allow(dead_code))]
    fn parse(args: impl Iterator<Item = String>, allowed: &[&str]) -> Result<Self> {
        let mut args = args.peekable();
        let mut values = BTreeMap::new();
        while let Some(key) = args.next() {
            ensure!(
                allowed.contains(&key.as_str()),
                "Unknown option {key}\n{HELP}"
            );
            let value = if RUN_BOOL_FLAGS.contains(&key.as_str()) {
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
            command: sanitize_doctor_command(&agent.command),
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
        if let Some(dir) = opts.get("--dump-prompts") {
            dump_prompts(Path::new(dir))?;
        }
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

fn parse_cli(args: impl IntoIterator<Item = String>) -> Result<CliCommand> {
    let mut args = args.into_iter();
    match args.next().as_deref() {
        None | Some("-h" | "--help") => Ok(CliCommand::Print(HELP.to_string())),
        Some("help") => match args.next().as_deref() {
            None => Ok(CliCommand::Print(HELP.to_string())),
            Some("tui") => Ok(CliCommand::Print(tui::HELP.to_owned())),
            Some("pack") => Ok(CliCommand::Print(PACK_HELP.to_string())),
            Some("run") => Ok(CliCommand::Print(RUN_HELP.to_string())),
            Some("undo") => Ok(CliCommand::Print(UNDO_HELP.into())),
            Some("doctor") => Ok(CliCommand::Print(DOCTOR_HELP.to_string())),
            Some("bench") => match args.next().as_deref() {
                None => Ok(CliCommand::Print(BENCH_HELP.to_string())),
                Some("micro") => Ok(CliCommand::Print(BENCH_MICRO_HELP.to_string())),
                Some("e2e") => Ok(CliCommand::Print(BENCH_E2E_HELP.to_string())),
                Some(other) => bail!("Unknown bench subcommand '{other}'\n\n{BENCH_HELP}"),
            },
            Some(other) => bail!("Unknown command '{other}'\n\n{HELP}"),
        },
        Some("-V" | "--version") => Ok(CliCommand::Print(format!("rw {}", rw_version()))),
        Some("pack") => match parse_args_with_help(args, PACK_ALLOWED, &[], true, PACK_HELP)? {
            ParseOutcome::Help => Ok(CliCommand::Print(PACK_HELP.to_string())),
            ParseOutcome::Parsed { positional, opts } => Ok(CliCommand::Pack { positional, opts }),
        },
        Some("undo") => {
            match parse_args_with_help(args, &["--repo", "--trial"], &[], false, UNDO_HELP)? {
                ParseOutcome::Help => Ok(CliCommand::Print(UNDO_HELP.into())),
                ParseOutcome::Parsed { opts, .. } => Ok(CliCommand::Undo(opts)),
            }
        }
        Some("run") => {
            match parse_args_with_help(args, RUN_ALLOWED, RUN_BOOL_FLAGS, true, RUN_HELP)? {
                ParseOutcome::Help => Ok(CliCommand::Print(RUN_HELP.to_string())),
                ParseOutcome::Parsed { positional, opts } => {
                    validate_run(&opts, positional.is_some())?;
                    Ok(CliCommand::Run { positional, opts })
                }
            }
        }
        Some("doctor") => {
            match parse_args_with_help(args, DOCTOR_ALLOWED, DOCTOR_BOOL_FLAGS, false, DOCTOR_HELP)?
            {
                ParseOutcome::Help => Ok(CliCommand::Print(DOCTOR_HELP.to_string())),
                ParseOutcome::Parsed { opts, .. } => Ok(CliCommand::Doctor {
                    json: opts.get("--json").is_some(),
                    repo: opts.get("--repo").map(str::to_owned),
                }),
            }
        }
        Some("bench") => match args.next().as_deref() {
            None | Some("-h" | "--help" | "help") => Ok(CliCommand::Print(BENCH_HELP.to_string())),
            Some("micro") => {
                match parse_args_with_help(args, BENCH_MICRO_ALLOWED, &[], false, BENCH_MICRO_HELP)?
                {
                    ParseOutcome::Help => Ok(CliCommand::Print(BENCH_MICRO_HELP.to_string())),
                    ParseOutcome::Parsed { opts, .. } => Ok(CliCommand::BenchMicro(opts)),
                }
            }
            Some("e2e") => {
                match parse_args_with_help(args, BENCH_E2E_ALLOWED, &[], false, BENCH_E2E_HELP)? {
                    ParseOutcome::Help => Ok(CliCommand::Print(BENCH_E2E_HELP.to_string())),
                    ParseOutcome::Parsed { opts, .. } => Ok(CliCommand::BenchE2e(opts)),
                }
            }
            Some(other) => bail!("Unknown bench subcommand '{other}'\n\n{BENCH_HELP}"),
        },
        Some(other) => bail!("Unknown command '{other}'\n\n{HELP}"),
    }
}

fn sanitize_doctor_command(command: &str) -> String {
    command
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or(command)
        .to_string()
}

async fn run_doctor(json_output: bool, repo: Option<&str>) -> Result<String> {
    let dir = match repo {
        Some(path) => {
            let resolved = Path::new(path)
                .canonicalize()
                .with_context(|| format!("Cannot access directory {path}"))?;
            ensure!(resolved.is_dir(), "Expected a directory for --repo");
            resolved
        }
        None => env::current_dir()?,
    };

    let git_version = git_service::get_git_version(&dir).await.ok();
    let git_available = git_version.is_some();
    let cwd_is_git_repo = if git_available {
        git_service::is_git_repository(&dir).await.unwrap_or(false)
    } else {
        false
    };

    let acp_agents: Vec<DoctorAgentReport> = discover_acp_agents()
        .into_iter()
        .map(|agent| DoctorAgentReport {
            id: agent.id,
            name: agent.name,
            command: sanitize_doctor_command(&agent.command),
            available: agent.available,
        })
        .collect();

    let report = DoctorReport {
        version: rw_version().to_string(),
        git_available,
        git_version,
        cwd_is_git_repo,
        acp_agents,
    };

    if json_output {
        Ok(serde_json::to_string_pretty(&report)?)
    } else {
        let mut lines = vec![
            format!("rw {}", report.version),
            match &report.git_version {
                Some(ver) => format!("git: available ({ver})"),
                None => "git: unavailable".to_string(),
            },
            format!(
                "git repo: {}",
                if report.cwd_is_git_repo { "yes" } else { "no" }
            ),
            "acp agents:".to_string(),
        ];
        for agent in &report.acp_agents {
            let status = if agent.available {
                "available"
            } else {
                "not found"
            };
            lines.push(format!(
                "  - {} ({}): {}",
                agent.name, agent.command, status
            ));
        }
        Ok(lines.join("\n"))
    }
}

#[cfg(test)]
async fn dispatch_cli(args: impl IntoIterator<Item = String>) -> Result<Option<String>> {
    dispatch(parse_cli(args)?).await
}
fn report_recovery(lock: &TrialLock) -> Result<()> {
    if let Some(notice) = trial_engine::recover_locked(lock)? {
        eprintln!("{notice}");
    }
    Ok(())
}
async fn dispatch(command: CliCommand) -> Result<Option<String>> {
    match command {
        CliCommand::Undo(opts) => {
            let id = opts.get("--trial");
            let root = match (opts.get("--repo"), id) {
                (None, Some(id)) => trial_engine::trial_root(id)?,
                _ => opts.root()?,
            };
            let lock = TrialLock::acquire(&root, "Undo")?;
            report_recovery(&lock)?;
            let receipt = trial_engine::undo_locked(&lock, id)?;
            Ok(Some(format!(
                "Restored the original files for {}.",
                receipt.run_id
            )))
        }
        CliCommand::Print(text) => Ok(Some(text)),
        CliCommand::Doctor { json, repo } => Ok(Some(run_doctor(json, repo.as_deref()).await?)),
        CliCommand::Pack { positional, opts } => {
            let prompt = task_prompt(positional, None)?;
            let packed = pack_harness_context(
                &opts.root()?,
                &prompt,
                IgnoreSettings::default(),
                opts.number("--budget", DEFAULT_TOKEN_BUDGET)?,
                opts.mode()?,
            )?;
            Ok(Some(serde_json::to_string_pretty(&packed)?))
        }
        CliCommand::Run { positional, opts } => {
            if positional.is_none() && opts.get("--prompt-file").is_none() {
                let dir = opts
                    .get("--dump-prompts")
                    .context("Missing prompt directory")?;
                dump_prompts(Path::new(dir))?;
                eprintln!("Wrote frozen prompts and tool schemas to {dir}");
                return Ok(None);
            }
            ensure!(
                opts.get("--responses-url").is_some(),
                "Trial requires the trial runner."
            );
            let markdown = execute_run(&opts, positional).await?;
            Ok(Some(markdown))
        }
        CliCommand::BenchMicro(opts) => {
            micro(&opts).await?;
            Ok(None)
        }
        CliCommand::BenchE2e(opts) => {
            e2e(&opts).await?;
            Ok(None)
        }
    }
}

fn validate_run(opts: &Options, has_positional: bool) -> Result<()> {
    let has = |s| opts.get(s).is_some();
    let broker = has("--responses-url");
    if has("--dump-prompts") && !has_positional && !has("--prompt-file") {
        ensure!(
            opts.0.len() == 1,
            "Standalone --dump-prompts takes no other options."
        );
        return Ok(());
    }
    ensure!(
        has_positional != has("--prompt-file"),
        "Supply exactly one prompt."
    );
    ensure!(
        !has("--verify") || !has("--no-verify"),
        "Choose --verify or --no-verify."
    );
    for key in opts.0.keys() {
        let key = key.as_str();
        let common = matches!(
            key,
            "--repo" | "--model" | "--verify" | "--no-verify" | "--prompt-file"
        );
        ensure!(
            common || TRIAL_ONLY.contains(&key) != broker,
            "{key} does not apply to the selected engine."
        );
    }
    if broker {
        ensure!(has("--model"), "--responses-url requires --model");
        ensure!(
            !has("--max-tool-calls") || has("--hybrid") || has("--terminal-mode"),
            "--max-tool-calls requires --hybrid"
        );
    } else {
        ensure!(
            !has("--no-verify")
                || !(has("--setup") || has("--check-timeout") || has("--max-tries")),
            "Check options require verification."
        );
        ensure!(
            !has("--apply") || !has("--apply-anyway"),
            "Choose one apply option."
        );
        for key in ["--agent-timeout", "--check-timeout", "--max-tries"] {
            ensure!(opts.number(key, 1)? > 0, "{key} must be positive.");
        }
        for key in ["--setup", "--verify"] {
            ensure!(
                opts.get(key).is_none_or(|s| !s.trim().is_empty()),
                "Empty {key}."
            );
        }
    }
    Ok(())
}
fn exit_for(id: VerdictId) -> u8 {
    use VerdictId::*;
    match id {
        Passed => 0,
        CheckFailed => 10,
        NoChange => 12,
        Stale | Refused => 13,
        RunStopped => 15,
        PassedProtected | NoTestsRan | NonTestCheck | NotChecked | CheckNotRun | Applied => 11,
    }
}
async fn route(args: impl IntoIterator<Item = String>) -> Result<(u8, Option<String>)> {
    let cmd = parse_cli(args)?;
    match cmd {
        CliCommand::Run { positional, opts }
            if opts.get("--responses-url").is_none() && opts.get("--dump-prompts").is_none() =>
        {
            run_product(opts, positional).await
        }
        other => Ok((0, dispatch(other).await?)),
    }
}
fn diagnostic(code: u8, err: impl std::fmt::Display) -> (u8, Option<String>) {
    eprintln!("{}", sanitize_error(&err.to_string()));
    (code, None)
}
async fn run_product(opts: Options, positional: Option<String>) -> Result<(u8, Option<String>)> {
    let root = opts.root()?;
    let prompt = task_prompt(positional, opts.get("--prompt-file"))?;
    let has = |s| opts.get(s).is_some();
    if has("--setup") && !has("--verify") {
        ensure!(
            repo_wizard::services::trial_check::detect_check(&root)
                .command
                .is_some(),
            "--setup requires a check. Supply --verify CMD or omit --setup."
        );
    }
    let lock = match TrialLock::acquire(&root, "rw run") {
        Ok(l) => l,
        Err(e) => return Ok(diagnostic(14, e)),
    };
    if has("--trust") {
        eprintln!("{}", trial_engine::TRUST_NOTICE);
        if let Err(e) = trial_engine::acknowledge_folder_trust(&root) {
            return Ok(diagnostic(14, e));
        }
    } else {
        match trial_engine::get_folder_trust(&root) {
            Ok(true) => (),
            Ok(false) => {
                return Ok(diagnostic(
                    14,
                    format!(
                        "{} Pass --trust to acknowledge.",
                        trial_engine::TRUST_NOTICE
                    ),
                ))
            }
            Err(e) => return Ok(diagnostic(14, e)),
        }
    }
    let agent = opts.get("--agent").unwrap_or("opencode");
    let config = agent_config(agent).unwrap_or_else(|_| AcpAgentConfig {
        id: agent.into(),
        name: agent.into(),
        command: agent.into(),
        ..Default::default()
    });
    let req = TrialRequest {
        root_path: root,
        prompt,
        config,
        model_id: opts.get("--model").map(str::to_owned),
        verify_cmd: opts.get("--verify").map(str::to_owned),
        setup_command: opts.get("--setup").map(str::to_owned),
        auto_verify: !has("--no-verify"),
        max_tries: opts.number("--max-tries", 1)?,
        agent_timeout_secs: opts.number("--agent-timeout", 900)? as u64,
        check_timeout_secs: opts.number("--check-timeout", 600)? as u64,
        ..Default::default()
    };
    let id = req.run_id.clone();
    if let Err(e) = report_recovery(&lock) {
        return Ok(diagnostic(15, e));
    }
    if let Some(cmd) = &req.setup_command {
        eprintln!("Setup  {}", sanitize_error(cmd));
    }
    let run = trial_engine::run_locked(
        req,
        &lock,
        None,
        std::sync::Arc::new(|event| {
            if let TrialEvent::Pinned(check) = event {
                eprintln!(
                    "Check  {}",
                    sanitize_error(check.command.as_deref().unwrap_or("off"))
                );
            }
        }),
    );
    tokio::pin!(run);
    let mut interrupted = false;
    let result = tokio::select! {
        biased;
        result=&mut run=>result,
        _=tokio::signal::ctrl_c()=>{interrupted=true;trial_engine::cancel_trial(&id);run.await}
    };
    let mut receipt = match result {
        Ok(r) => r,
        Err(e) => return Ok(diagnostic(if interrupted { 130 } else { 15 }, e)),
    };
    let mut code = exit_for(receipt.verdict_id);
    if interrupted {
        code = 130
    } else if receipt.can_accept() && ((has("--apply") && receipt.green) || has("--apply-anyway")) {
        match trial_engine::apply_run_locked(&lock, receipt, has("--apply-anyway")) {
            Ok(r) => {
                if let Some(reason) = &r.apply_error {
                    diagnostic(13, reason);
                    code = 13;
                }
                receipt = r;
            }
            Err(e) => return Ok(diagnostic(13, e)),
        }
    }
    let text = if has("--json") {
        serde_json::to_string(&receipt)?
    } else {
        if receipt.verdict_id == VerdictId::CheckFailed {
            eprintln!("{}", receipt.check_output);
        }
        format!("{}\nTrial {}", receipt.verdict_sentence, id)
    };
    Ok((code, Some(text)))
}

fn opens_tui(first: Option<&str>, tty: bool) -> bool {
    first.is_none() && tty
}

#[tokio::main]
async fn main() -> Result<std::process::ExitCode> {
    use std::io::{self, IsTerminal};
    let mut args = env::args().skip(1).peekable();
    let tty = io::stdin().is_terminal() && io::stdout().is_terminal();
    let first = args.peek().map(String::as_str);
    if opens_tui(first, tty) {
        return tui::entry(std::iter::empty()).await;
    }
    match first {
        Some("tui") => return tui::entry(args.skip(1)).await,
        Some("__sample-agent") => tui::demo::serve(&args.skip(1).collect::<Vec<_>>())?,
        _ => {
            let outcome = route(args).await;
            match outcome {
                Ok((code, output)) => {
                    if let Some(output) = output {
                        println!("{output}");
                    }
                    return Ok(code.into());
                }
                Err(e) => {
                    eprintln!("{}", sanitize_redacted_plain(&e.to_string()));
                    return Ok(2.into());
                }
            }
        }
    }
    Ok(std::process::ExitCode::SUCCESS)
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

    #[tokio::test]
    async fn bare_dispatch_prints_help() -> Result<()> {
        assert_eq!(dispatch_cli([]).await?.as_deref(), Some(HELP));
        Ok(())
    }

    #[test]
    fn opens_tui_table() {
        for tty in [true, false] {
            assert_eq!(opens_tui(None, tty), tty);
            assert!(!opens_tui(Some("tui"), tty));
            assert!(!opens_tui(Some("--help"), tty));
            assert!(!opens_tui(Some("run"), tty));
        }
    }

    #[tokio::test]
    async fn cli_help_and_version_are_side_effect_free() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let marker = dir.path().join("agent_was_invoked");
        let fake_agent = dir.path().join("fake-agent.sh");
        fs::write(
            &fake_agent,
            format!("#!/bin/sh\necho invoked > \"{}\"\n", marker.display()),
        )?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_agent, fs::Permissions::from_mode(0o755))?;
        }

        // `rw run -h` must print help and NEVER invoke the agent or open a repo.
        let run_help = dispatch_cli(
            [
                "run",
                "-h",
                "--agent",
                fake_agent.to_str().unwrap(),
                "--repo",
                "/nonexistent-rw-help-path",
            ]
            .into_iter()
            .map(str::to_owned),
        )
        .await?
        .expect("run -h prints help");
        assert!(run_help.contains("Usage: rw run"));
        assert!(!marker.exists(), "rw run -h must never execute an agent");

        // `rw pack -h` prints help without reading stdin or opening a workspace.
        let pack_help = dispatch_cli(
            ["pack", "-h", "--repo", "/nonexistent-rw-help-path"]
                .into_iter()
                .map(str::to_owned),
        )
        .await?
        .expect("pack -h prints help");
        assert!(pack_help.contains("Usage: rw pack"));

        // Help works at every bench & doctor subcommand level.
        for (argv, expected) in [
            (&["-h"][..], "Usage: rw <command>"),
            (&["--help"][..], "doctor"),
            (&["bench", "-h"][..], "Usage: rw bench"),
            (&["bench", "micro", "-h"][..], "Usage: rw bench micro"),
            (&["bench", "e2e", "-h"][..], "Usage: rw bench e2e"),
            (&["doctor", "-h"][..], "Usage: rw doctor"),
        ] {
            let out = dispatch_cli(argv.iter().copied().map(str::to_owned))
                .await?
                .expect("help output");
            assert!(out.contains(expected), "{argv:?} -> {out}");
        }

        // `--version` and `-V` print `rw <version>`.
        let version_long = dispatch_cli(["--version".to_string()])
            .await?
            .expect("version output");
        let version_short = dispatch_cli(["-V".to_string()])
            .await?
            .expect("version output");
        assert_eq!(version_long, format!("rw {}", rw_version()));
        assert_eq!(version_short, version_long);

        // Literal separator `--` preserves prompts starting with `-`, and lone `-` stays stdin.
        match parse_cli(["run", "--", "-h"].into_iter().map(str::to_owned))? {
            CliCommand::Run { positional, .. } => assert_eq!(positional.as_deref(), Some("-h")),
            other => panic!("expected Run command, got {other:?}"),
        }
        match parse_cli(
            ["pack", "-", "--budget", "4000"]
                .into_iter()
                .map(str::to_owned),
        )? {
            CliCommand::Pack { positional, opts } => {
                assert_eq!(positional.as_deref(), Some("-"));
                assert_eq!(opts.get("--budget"), Some("4000"));
            }
            other => panic!("expected Pack command, got {other:?}"),
        }

        // Unknown subcommands include the offending token in the error.
        let bad_cmd = dispatch_cli(["bogus-subcmd".to_string()])
            .await
            .unwrap_err()
            .to_string();
        assert!(bad_cmd.contains("bogus-subcmd"), "{bad_cmd}");

        let bad_bench = dispatch_cli(["bench", "bogus-bench"].into_iter().map(str::to_owned))
            .await
            .unwrap_err()
            .to_string();
        assert!(bad_bench.contains("bogus-bench"), "{bad_bench}");
        Ok(())
    }

    #[tokio::test]
    async fn doctor_json_reports_environment_without_secrets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let out = dispatch_cli(
            ["doctor", "--json", "--repo", dir.path().to_str().unwrap()]
                .into_iter()
                .map(str::to_owned),
        )
        .await?
        .expect("doctor json output");

        let parsed: Value = serde_json::from_str(&out)?;
        assert_eq!(parsed["version"], rw_version());
        assert!(parsed["git_available"].is_boolean());
        assert_eq!(parsed["cwd_is_git_repo"], false);
        let agents = parsed["acp_agents"]
            .as_array()
            .expect("acp_agents should be an array");
        assert!(!agents.is_empty());
        for agent in agents {
            assert!(agent.get("id").is_some());
            assert!(agent.get("name").is_some());
            assert!(agent.get("command").is_some());
            let cmd = agent["command"]
                .as_str()
                .expect("command should be a string");
            assert!(
                !cmd.contains('/') && !cmd.contains('\\'),
                "doctor command must be a basename without PATH directories: {cmd}"
            );
            assert!(agent.get("available").is_some());
            assert!(agent.get("env").is_none());
        }
        assert_eq!(
            sanitize_doctor_command("/tmp/canary/bin/opencode"),
            "opencode"
        );
        assert_eq!(
            sanitize_doctor_command(r"C:\Users\alice\bin\codex-acp.exe"),
            "codex-acp.exe"
        );
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod trial_cli_tests {
    use super::*;
    use std::{
        os::unix::fs::PermissionsExt,
        process::{Command, Stdio},
        time::Duration,
    };
    #[tokio::test]
    async fn rejects_inapplicable_export_flags_before_writing() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path().join("prompts");
        for flags in [
            "--verify true --no-verify",
            "--max-turns 9",
            "--verify true",
            "--no-verify",
            "--apply",
            "--apply-anyway",
            "--setup true",
            "--trust",
            "--agent-timeout 3",
            "--check-timeout 4",
            "--max-tries 2",
            "--json",
            "--dry-run",
            "--model x",
            "task --model x --hybrid --max-turns 0",
        ] {
            let argv = [
                "run",
                "--dump-prompts",
                dir.to_str().unwrap(),
                "--responses-url",
                "http://127.0.0.1:1",
            ]
            .into_iter()
            .chain(flags.split_whitespace())
            .map(str::to_owned);
            assert!(route(argv).await.is_err(), "{flags}");
            assert!(!dir.exists());
        }
        route(
            ["run", "--dump-prompts", dir.to_str().unwrap()]
                .into_iter()
                .map(str::to_owned),
        )
        .await?;
        assert_eq!(
            fs::read_to_string(dir.join("tool_schemas.json"))?,
            hybrid_tool_schemas_json()
        );
        Ok(())
    }

    #[test]
    fn rejects_flags_from_other_engines_and_invalid_limits() {
        for invalid in [
            "--hybrid",
            "--terminal-mode",
            "--budget 20",
            "--max-full 3",
            "--max-skeleton 2",
            "--mode auto",
            "--editable-root lib",
            "--keep-failed",
            "--dry-run",
            "--max-turns 1",
            "--reasoning-effort low",
            "--max-tool-calls 1",
            "--result-json tmp",
            "--dump-prompts tmp",
            "--trust --trust",
            "--no-verify --setup true",
            "--verify true --no-verify",
            "--max-tries 0",
            "--check-timeout 0",
            "--agent-timeout -1",
            "--apply --apply-anyway",
        ] {
            let args = ["run", "task"]
                .into_iter()
                .chain(invalid.split_whitespace());
            assert!(parse_cli(args.map(str::to_owned)).is_err(), "{invalid}");
        }
        for flag in TRIAL_ONLY {
            let mut args = vec![
                "run",
                "task",
                "--responses-url",
                "http://localhost",
                "--model",
                "test",
                flag,
            ];
            if !RUN_BOOL_FLAGS.contains(flag) {
                args.push("1")
            }
            assert!(
                parse_cli(args.into_iter().map(str::to_owned)).is_err(),
                "{flag}"
            );
        }
        for code in [0, 2, 10, 11, 12, 13, 14, 15, 130] {
            assert!(RUN_HELP.split_whitespace().any(|s| s == code.to_string()));
        }
    }

    #[test]
    fn routes_receipts_apply_undo_and_signals_with_documented_status() -> Result<()> {
        if let Ok(args) = env::var("RW_TEST_CLI_ARGS") {
            let args: Vec<String> = serde_json::from_str(&args)?;
            let result = tokio::runtime::Runtime::new()?.block_on(route(args));
            let (code, text) = match result {
                Ok(out) => out,
                Err(err) => {
                    eprintln!("{err}");
                    (2, None)
                }
            };
            if let Some(output) = text {
                println!("{output}");
            }
            std::process::exit(code.into());
        }
        let d = tempfile::tempdir()?;
        let root = d.path().join("fixture");
        fs::create_dir(&root)?;
        let agent = d.path().join("offline-agent");
        fs::write(
            &agent,
            r#"#!/usr/bin/env python3
import json,sys,os,time,pathlib
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='session/prompt':
        mode=req['params']['prompt'][0]['text']
        if mode=='error': sys.exit(1)
        if mode=='escape': pathlib.Path('unsafe').symlink_to('../outside')
        if mode=='readonly': pathlib.Path('file').chmod(0o644)
        if mode in ('edit','readonly'): pathlib.Path('file').write_text('ok')
        if mode=='wait':
            pathlib.Path(os.environ['RW_TEST_MARKER']).touch()
            time.sleep(60)
    print(json.dumps(dict(jsonrpc="2.0",id=req["id"],result=dict(protocolVersion=1,sessionId="fixture",stopReason="end_turn"))),flush=True)
"#,
        )?;
        fs::set_permissions(&agent, fs::Permissions::from_mode(0o755))?;
        let marker = d.path().join("started");
        let exe = env::current_exe()?;
        let test_name = std::thread::current().name().unwrap().to_owned();
        let command = |op: &str, args: &[&str]| {
            let mut argv = vec![op, "--repo", root.to_str().unwrap()];
            if op == "run" {
                argv.extend(["--agent", agent.to_str().unwrap(), "--json"])
            }
            argv.extend_from_slice(args);
            let mut cmd = Command::new(&exe);
            cmd.args(["--exact", &test_name, "--nocapture"])
                .env("RW_TEST_CLI_ARGS", serde_json::to_string(&argv).unwrap())
                .env("RW_STATE_DIR", d.path().join("state"))
                .env("RW_TEST_MARKER", &marker)
                .env("RW_SECRET_NONCE", "secret-probe-8142")
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd
        };
        let cases: &[(&[&str], i32, &str)] = &[
            (&["--unknown", "edit"], 2, ""),
            (&["wait"], 14, ""),
            (&["edit", "--setup", "true"], 2, ""),
            (&["edit", "--no-verify", "--setup", "true"], 2, ""),
            (&["edit", "--trust", "--verify", "true"], 0, "passed"),
            (
                &["edit", "--verify", "false", "--apply"],
                10,
                "check_failed",
            ),
            (
                &["edit", "--verify", "echo '0 passing'"],
                11,
                "no_tests_ran",
            ),
            (&["edit", "--no-verify"], 11, "not_checked"),
            (
                &["edit", "--verify", "command-not-found-001"],
                11,
                "check_not_run",
            ),
            (&["nothing"], 12, "no_change"),
            (&["escape"], 13, "refused"),
            (&["error"], 15, "run_stopped"),
        ];
        for &(args, code, id) in cases {
            let out = command("run", args).output()?;
            let text = String::from_utf8(out.stdout)?;
            assert_eq!(
                out.status.code(),
                Some(code),
                "{args:?} {text} {}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert!(!text.contains("secret-probe-8142"));
            if !id.is_empty() {
                let receipt: Value = serde_json::from_str(text.lines().last().unwrap())?;
                assert_eq!(receipt["verdict_id"], id);
                assert_eq!(receipt["schema"], "rw.trial.receipt/1");
                assert_eq!(receipt["green"], code == 0);
                if receipt["check_command"].is_null() {
                    assert_eq!(receipt["check_source"], "none");
                }
            }
            assert!(!root.join("file").exists() && !marker.exists());
        }
        for (flag, cmd, code) in [("--apply", "true", 0), ("--apply-anyway", "false", 10)] {
            let out = command("run", &["edit", flag, "--verify", cmd]).output()?;
            assert_eq!(out.status.code(), Some(code));
            assert_eq!(fs::read_to_string(root.join("file"))?, "ok");
            assert!(command("undo", &[]).status()?.success());
            assert!(!root.join("file").exists());
        }
        let file = root.join("file");
        fs::write(&file, "old")?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o444))?;
        let out = command(
            "run",
            &["readonly", "--verify", "echo '1 passed'", "--apply"],
        )
        .output()?;
        assert_eq!(out.status.code(), Some(13));
        let receipt: Value =
            serde_json::from_str(String::from_utf8(out.stdout)?.lines().last().unwrap())?;
        assert_eq!(receipt["prior_verdict"], "passed");
        assert_eq!(receipt["tests_run"], 1);
        assert_eq!(receipt["verdict_id"], "refused");
        assert_eq!(receipt["apply_status"], "refused");
        assert_eq!(receipt["apply_error"], "Read-only target file.");
        assert_eq!(receipt["green"], false);
        assert_eq!(receipt["applied"], false);
        assert!(String::from_utf8(out.stderr)?.contains(receipt["apply_error"].as_str().unwrap()));
        let saved: Value = serde_json::from_reader(fs::File::open(d.path().join("state").join(
            format!("trial-{}.json", receipt["run_id"].as_str().unwrap()),
        ))?)?;
        assert_eq!(receipt, saved["receipt"]);
        assert_eq!(fs::read_to_string(&file)?, "old");
        fs::remove_file(file)?;
        let mut proc = command("run", &["wait"]).spawn()?;
        let start = Instant::now();
        while !marker.exists() && start.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(20));
        }
        if !marker.exists() {
            let _ = proc.kill();
            bail!("Agent never started")
        }
        let out = command("run", &["edit"]).output()?;
        assert_eq!(out.status.code(), Some(14));
        assert!(String::from_utf8_lossy(&out.stderr).contains("rw run, pid"));
        assert!(Command::new("kill")
            .args(["-INT", &proc.id().to_string()])
            .status()?
            .success());
        let result = proc.wait_with_output()?;
        assert_eq!(result.status.code(), Some(130));
        assert!(String::from_utf8_lossy(&result.stdout).contains("run_stopped"));
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod trial_runner_tests {
    use super::*;
    use std::{os::unix::fs::PermissionsExt, process::Command};
    #[tokio::test]
    async fn detected_runners_and_colored_summaries_reach_cli_receipts() -> Result<()> {
        if env::var_os("RW_TEST_RUNNERS").is_none() {
            let parent = tempfile::tempdir()?;
            let path = parent.path();
            let python = Command::new("python3")
                .args(["-c", "import sys;print(sys.executable)"])
                .output()?;
            let agent = path.join("stub");
            let script = r#"import sys,json,pathlib
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='session/prompt':
        pathlib.Path(req['params']['prompt'][0]['text']).write_text('edit')
    print(json.dumps(dict(jsonrpc='2.0',id=req['id'],result=dict(protocolVersion=1,sessionId='test',stopReason='end_turn'))),flush=True)
"#;
            fs::write(
                &agent,
                format!("#!{}\n{script}", String::from_utf8(python.stdout)?.trim()),
            )?;
            fs::set_permissions(&agent, fs::Permissions::from_mode(0o755))?;
            // Local stand-ins keep toolchain discovery offline and deterministic.
            for name in [
                "cargo", "npm", "pnpm", "yarn", "bun", "npx", "go", "mvn", "make", "python3", "uv",
            ] {
                let file = path.join(name);
                fs::write(&file, "#!/bin/sh\ncat summary\n")?;
                fs::set_permissions(file, fs::Permissions::from_mode(0o755))?;
            }
            let result = Command::new(env::current_exe()?)
                .args([
                    "--exact",
                    std::thread::current().name().unwrap(),
                    "--nocapture",
                ])
                .env("RW_TEST_RUNNERS", path)
                .env("RW_STATE_DIR", path.join("state"))
                .env("PATH", format!("{}:{}", path.display(), env::var("PATH")?))
                .output()?;
            assert!(
                result.status.success(),
                "{} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            return Ok(());
        }
        let dir = PathBuf::from(env::var_os("RW_TEST_RUNNERS").unwrap());
        async fn invoke(dir: &Path, root: &Path, task: &str, code: u8, id: &str) -> Result<Value> {
            let (actual, out) = route(
                [
                    "run",
                    task,
                    "--repo",
                    root.to_str().unwrap(),
                    "--agent",
                    dir.join("stub").to_str().unwrap(),
                    "--trust",
                    "--json",
                ]
                .into_iter()
                .map(str::to_owned),
            )
            .await?;
            let json: Value = serde_json::from_str(&out.context("missing JSON")?)?;
            assert_eq!(actual, code, "{json}");
            assert_eq!(json["verdict_id"], id, "{json}");
            assert_eq!(
                json["check_source"],
                if id == "not_checked" {
                    "none"
                } else {
                    "detected"
                }
            );
            Ok(json)
        }
        for (markers, cmd) in [
            ("Cargo.toml", "cargo test"),
            (
                "src-tauri/Cargo.toml",
                "cargo test --manifest-path src-tauri/Cargo.toml",
            ),
            ("package.json package-lock.json", "npm test"),
            ("package.json pnpm-lock.yaml", "pnpm test"),
            ("package.json yarn.lock", "yarn test"),
            ("package.json bun.lockb", "bun run test"),
            ("tsconfig.json", "npx tsc --noEmit"),
            ("pytest.ini", "python3 -m pytest"),
            ("pytest.ini uv.lock", "uv run pytest"),
            (
                "tests/test_math.py",
                "python3 -m unittest discover -s tests",
            ),
            ("go.mod", "go test ./..."),
            ("Makefile", "make test"),
            ("gradlew build.gradle.kts", "./gradlew test"),
            ("pom.xml", "mvn -q test"),
            ("README.md", ""),
            ("package.json", ""),
        ] {
            let root = tempfile::tempdir()?;
            for name in markers.split_whitespace() {
                let body = match name {
                    "package.json" if markers == name => {
                        r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#
                    }
                    "package.json" => r#"{"scripts":{"test":"runner"}}"#,
                    "Makefile" => "test:\n",
                    "gradlew" => "#!/bin/sh\ncat summary\n",
                    "tests/test_math.py" => "class Test(unittest.TestCase): pass",
                    _ => "",
                };
                let file = root.path().join(name);
                fs::create_dir_all(file.parent().unwrap())?;
                fs::write(&file, body)?;
                if name == "gradlew" {
                    fs::set_permissions(file, fs::Permissions::from_mode(0o755))?;
                }
            }
            fs::write(root.path().join("summary"), "1 passed")?;
            let (code, id, class) = match cmd {
                "" => (11, "not_checked", "none"),
                "npx tsc --noEmit" => (11, "non_test_check", "type_check"),
                _ => (0, "passed", "tests"),
            };
            let r = invoke(&dir, root.path(), "change", code, id).await?;
            assert_eq!(r["check_command"].as_str().unwrap_or_default(), cmd);
            assert_eq!(r["evidence_class"], class);
        }
        let root = tempfile::tempdir()?;
        fs::write(root.path().join("Makefile"), "test:\n")?;
        for (line, n) in [
            ("Ran 0 tests in 0.000s\nOK", 0),
            ("Ran 12 tests\nOK", 12),
            ("no tests ran in 0.01s", 0),
            ("3 skipped", 0),
            ("5 deselected", 0),
            ("12 passed, 1 skipped", 12),
            ("test result: ok. 0 passed; 0 failed; 7 filtered out", 0),
            ("test result: ok. 2 passed; 0 failed", 2),
            ("ok pkg 0.01s [no tests to run]", 0),
            ("ok pkg 0.3s", -1),
            ("# tests 0", 0),
            ("# tests 5\n# pass 5", 5),
            ("No tests found, exiting with code 0", 0),
            ("Tests: 5 passed, 5 total", 5),
            ("No test files found, exiting with code 0", 0),
            ("Tests 12 passed (12)", 12),
            ("0 passing", 0),
            ("5 passing (12ms)", 5),
            ("Tests run: 0, Failures: 0", 0),
            ("Tests run: 12, Failures: 0, Errors: 0, Skipped: 0", 12),
            ("", -2),
            ("unrecognized", -2),
        ] {
            fs::write(
                root.path().join("summary"),
                format!("\x1b[32m{line}\x1b[0m"),
            )?;
            let (code, id) = match n {
                0 => (11, "no_tests_ran"),
                -2 => (11, "non_test_check"),
                _ => (0, "passed"),
            };
            let r = invoke(&dir, root.path(), "change", code, id).await?;
            assert_eq!(r["tests_run"].as_i64(), (n >= 0).then_some(n));
        }
        fs::write(root.path().join("summary"), "1 passed")?;
        for name in ["Makefile", "a.test.ts", "pytest.ini", "a.snap"] {
            fs::write(root.path().join(name), "test:\n")?;
            let r = invoke(&dir, root.path(), name, 11, "passed_protected").await?;
            assert_eq!(r["protected_edits"], json!([name]));
        }
        Ok(())
    }
}
