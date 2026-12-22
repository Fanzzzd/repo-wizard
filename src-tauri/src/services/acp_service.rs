use crate::types::{
    AcpAgentConfig, AcpDiscoveredAgent, AcpHeadlessResult, AcpModelOption, AcpProbeResult,
    AcpStreamEvent,
};
use anyhow::{anyhow, Context, Result};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(feature = "desktop")]
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::Notify;

#[derive(Default)]
struct RunCancellation {
    cancel_flag: AtomicBool,
    notify: Notify,
}

impl RunCancellation {
    fn check(&self) -> Result<()> {
        if self.cancel_flag.load(Ordering::SeqCst) {
            return Err(anyhow!("ACP run cancelled by user"));
        }
        Ok(())
    }
}

static ACTIVE_ACP_RUNS: Lazy<Mutex<HashMap<String, Arc<RunCancellation>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Enrich PATH for macOS/Linux GUI launches where Finder/desktop environments omit Homebrew & ~/.local/bin.
pub(super) fn build_enriched_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut extras: Vec<String> = Vec::new();

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            extras.push(format!("{}/.local/bin", home));
            extras.push(format!("{}/.cargo/bin", home));
            extras.push(format!("{}/.bun/bin", home));
            extras.push(format!("{}/.nvm/versions/node/current/bin", home));
        }
        extras.push("/opt/homebrew/bin".to_string());
        extras.push("/opt/homebrew/sbin".to_string());
        extras.push("/usr/local/bin".to_string());
    }

    let sep = if cfg!(target_os = "windows") {
        ";"
    } else {
        ":"
    };
    let mut parts: Vec<String> = existing
        .split(sep)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();

    for extra in extras {
        if !parts.iter().any(|p| p == &extra) {
            parts.push(extra);
        }
    }
    parts.join(sep)
}

pub(super) fn find_executable(program: &str) -> Option<PathBuf> {
    let p = Path::new(program);
    if p.is_absolute() || program.contains(std::path::MAIN_SEPARATOR) {
        return p.is_file().then(|| p.to_path_buf());
    }

    let path_var = build_enriched_path();
    let sep = if cfg!(target_os = "windows") {
        ';'
    } else {
        ':'
    };
    for dir in path_var.split(sep).filter(|s| !s.is_empty()) {
        let candidate = Path::new(dir).join(program);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = Path::new(dir).join(format!("{}.{}", program, ext));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

/// Auto-discover locally installed ACP-compatible agents & standard ACP Registry bridges.
pub fn discover_acp_agents() -> Vec<AcpDiscoveredAgent> {
    let has_opencode = find_executable("opencode");
    let has_claude_acp = find_executable("claude-agent-acp");
    let has_codex_acp = find_executable("codex-acp");
    let has_gemini = find_executable("gemini");
    let has_goose = find_executable("goose");
    let has_npx = find_executable("npx");
    let has_claude_cli = find_executable("claude").is_some();
    let has_codex_cli = find_executable("codex").is_some();

    let mut agents = Vec::new();

    // 1. OpenCode native ACP
    agents.push(AcpDiscoveredAgent {
        id: "opencode-acp".to_string(),
        name: "OpenCode ACP".to_string(),
        command: has_opencode
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "opencode".to_string()),
        args: vec!["acp".to_string()],
        available: has_opencode.is_some(),
        source: "builtin".to_string(),
        note: if has_opencode.is_some() {
            "Native local OpenCode ACP server detected.".to_string()
        } else {
            "Install OpenCode (`brew install opencode`) to enable.".to_string()
        },
    });

    // 2. Claude Agent ACP (native binary or npx bridge)
    let (claude_cmd, claude_args, claude_avail, claude_note) = if let Some(bin) = has_claude_acp {
        (
            bin.to_string_lossy().to_string(),
            vec![],
            true,
            "Native `claude-agent-acp` binary detected.".to_string(),
        )
    } else if let Some(npx) = &has_npx {
        (
            npx.to_string_lossy().to_string(),
            vec![
                "-y".to_string(),
                "@agentclientprotocol/claude-agent-acp".to_string(),
            ],
            has_claude_cli,
            if has_claude_cli {
                "Uses local Claude auth via `npx @agentclientprotocol/claude-agent-acp`."
                    .to_string()
            } else {
                "Requires Claude CLI login + `npx @agentclientprotocol/claude-agent-acp`."
                    .to_string()
            },
        )
    } else {
        (
            "claude-agent-acp".to_string(),
            vec![],
            false,
            "Install `@agentclientprotocol/claude-agent-acp` or Node `npx`.".to_string(),
        )
    };
    agents.push(AcpDiscoveredAgent {
        id: "claude-agent-acp".to_string(),
        name: "Claude Agent ACP".to_string(),
        command: claude_cmd,
        args: claude_args,
        available: claude_avail,
        source: "builtin".to_string(),
        note: claude_note,
    });

    // 3. Codex ACP (native binary or npx bridge)
    let (codex_cmd, codex_args, codex_avail, codex_note) = if let Some(bin) = has_codex_acp {
        (
            bin.to_string_lossy().to_string(),
            vec![],
            true,
            "Native `codex-acp` binary detected.".to_string(),
        )
    } else if let Some(npx) = &has_npx {
        (
            npx.to_string_lossy().to_string(),
            vec!["-y".to_string(), "@zed-industries/codex-acp".to_string()],
            has_codex_cli,
            if has_codex_cli {
                "Uses local Codex login via `npx @zed-industries/codex-acp`.".to_string()
            } else {
                "Requires Codex CLI login + `npx @zed-industries/codex-acp`.".to_string()
            },
        )
    } else {
        (
            "codex-acp".to_string(),
            vec![],
            false,
            "Install `@zed-industries/codex-acp` or Node `npx`.".to_string(),
        )
    };
    agents.push(AcpDiscoveredAgent {
        id: "codex-acp".to_string(),
        name: "Codex ACP".to_string(),
        command: codex_cmd,
        args: codex_args,
        available: codex_avail,
        source: "builtin".to_string(),
        note: codex_note,
    });

    // 4. Gemini CLI ACP
    agents.push(AcpDiscoveredAgent {
        id: "gemini-acp".to_string(),
        name: "Gemini CLI ACP".to_string(),
        command: has_gemini
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "gemini".to_string()),
        args: vec!["--experimental-acp".to_string()],
        available: has_gemini.is_some(),
        source: "builtin".to_string(),
        note: if has_gemini.is_some() {
            "Local Gemini CLI detected.".to_string()
        } else {
            "Install `@google/gemini-cli` to enable.".to_string()
        },
    });

    // 5. Goose ACP
    agents.push(AcpDiscoveredAgent {
        id: "goose-acp".to_string(),
        name: "Goose ACP".to_string(),
        command: has_goose
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "goose".to_string()),
        args: vec!["acp".to_string()],
        available: has_goose.is_some(),
        source: "builtin".to_string(),
        note: if has_goose.is_some() {
            "Local Goose CLI detected.".to_string()
        } else {
            "Install Block Goose CLI to enable.".to_string()
        },
    });

    agents
}

fn spawn_acp_process(config: &AcpAgentConfig, cwd: &Path) -> Result<tokio::process::Child> {
    let resolved_cmd = find_executable(&config.command)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| config.command.clone());

    let mut cmd = Command::new(&resolved_cmd);
    cmd.args(&config.args)
        .current_dir(cwd)
        .env("PATH", build_enriched_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Only stdout carries RPC messages. An unread stderr pipe can stall a long turn.
        .stderr(Stdio::null())
        .kill_on_drop(true);

    if let Some(env_map) = &config.env {
        for (k, v) in env_map {
            cmd.env(k, v);
        }
    }

    #[cfg(unix)]
    cmd.process_group(0);
    super::trial_diff::clear_git_env(cmd.as_std_mut());
    cmd.spawn()
        .with_context(|| format!("Failed to spawn ACP agent command '{}'", config.command))
}

fn encode_jsonrpc(payload: &Value) -> Result<Vec<u8>> {
    let mut serialized = serde_json::to_vec(payload)?;
    serialized.push(b'\n');
    Ok(serialized)
}

async fn write_jsonrpc(stdin: &mut tokio::process::ChildStdin, payload: &Value) -> Result<()> {
    stdin.write_all(&encode_jsonrpc(payload)?).await?;
    stdin.flush().await?;
    Ok(())
}

const CONFIG_OPTION_LABELS: [&str; 4] = ["id", "configId", "name", "category"];
const MODEL_CONFIG_VALUES: &[&str] = &["currentValue", "value", "selectedValue"];

fn is_model_config_option(option: &Value) -> bool {
    CONFIG_OPTION_LABELS.into_iter().any(|key| {
        option[key]
            .as_str()
            .is_some_and(|id| id.eq_ignore_ascii_case("model"))
    })
}

fn collect_model_identities(value: &Value, model_value: bool, reported: &mut Vec<String>) {
    match value {
        Value::String(id) if model_value => reported.push(id.clone()),
        Value::Array(items) => {
            for item in items {
                collect_model_identities(item, model_value, reported);
            }
        }
        Value::Object(fields) => {
            let model_option = is_model_config_option(value);
            for (key, nested) in fields {
                // Catalog entries describe alternatives, never the active selection.
                let is_identity = match key.as_str() {
                    "availableModels" | "availableModes" | "options" | "choices" | "values"
                    | "modelsList" | "supportedModels" | "commands" | "availableCommands" => {
                        continue
                    }
                    "currentModelId" | "currentModel" | "selectedModelId" | "modelId" | "model" => {
                        true
                    }
                    "id" | "value" if model_value => true,
                    key => model_option && MODEL_CONFIG_VALUES.contains(&key),
                };
                collect_model_identities(nested, is_identity, reported);
            }
        }
        _ => {}
    }
}

fn collect_reported_model_identities(value: &Value) -> Vec<String> {
    let mut reported = Vec::new();
    collect_model_identities(value, false, &mut reported);
    reported
}

fn unambiguous_session_model(session: &Value) -> Option<String> {
    let mut reported = collect_reported_model_identities(session).into_iter();
    let current = reported.next()?;
    reported.all(|id| id == current).then_some(current)
}

/// Extract model options from ACP `session/new` result (`configOptions` v2 or legacy `models`).
fn extract_models_from_session(session_result: &Value) -> (Vec<AcpModelOption>, Option<String>) {
    let mut models: Vec<AcpModelOption> = Vec::new();

    if let Some(config_opts) = session_result
        .get("configOptions")
        .and_then(|v| v.as_array())
    {
        for opt in config_opts {
            if !is_model_config_option(opt) {
                continue;
            }
            if let Some(choices) = opt.get("options").and_then(|v| v.as_array()) {
                for ch in choices {
                    if let Some(val) = ch.get("value").and_then(|v| v.as_str()) {
                        let name = ch
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(val)
                            .to_string();
                        models.push(AcpModelOption {
                            id: val.to_string(),
                            name,
                            description: ch["description"].as_str().map(str::to_owned),
                        });
                    }
                }
            }
        }
    }

    // Legacy `models.availableModels` fallback
    if models.is_empty() {
        if let Some(m_obj) = session_result.get("models") {
            if let Some(avail) = m_obj.get("availableModels").and_then(|v| v.as_array()) {
                for m in avail {
                    if let Some(id) = m.get("modelId").and_then(|v| v.as_str()) {
                        let name = m
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(id)
                            .to_string();
                        models.push(AcpModelOption {
                            id: id.to_string(),
                            name,
                            description: m["description"].as_str().map(str::to_owned),
                        });
                    }
                }
            }
        }
    }

    (models, unambiguous_session_model(session_result))
}

// Check each existing component, including the nearest ancestor of a new
// file. A dangling or redirected link never grants authority to its target.
fn trial_path(root: &Path, raw: &str) -> Option<PathBuf> {
    if raw.is_empty() || raw.starts_with('~') || raw.contains("://") {
        return None;
    }
    if root.canonicalize().ok()?.as_path() != root {
        return None;
    }
    let path = root.join(raw);
    let rel = path.strip_prefix(root).ok()?;
    let mut current = root.to_owned();
    for component in rel.components() {
        match component {
            std::path::Component::CurDir => continue,
            std::path::Component::Normal(p) => current.push(p),
            _ => return None,
        }
        match current.symlink_metadata() {
            Ok(meta) if meta.is_symlink() => return None,
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return None,
        }
    }
    Some(current)
}

fn permission_inside(root: &Path, key: &str, value: &Value) -> bool {
    match value {
        Value::Object(fields) => fields.iter().all(|(k, v)| permission_inside(root, k, v)),
        Value::Array(items) => items.iter().all(|v| permission_inside(root, key, v)),
        Value::String(text) => {
            let key = key.to_ascii_lowercase();
            if key.contains("path")
                || matches!(
                    key.as_str(),
                    "cwd"
                        | "file"
                        | "filename"
                        | "directory"
                        | "uri"
                        | "target"
                        | "destination"
                        | "source"
                )
            {
                return trial_path(root, text).is_some();
            }
            text.split(|c: char| c.is_whitespace() || "'\"=()<>;|".contains(c))
                .all(|word| {
                    if word.starts_with('/')
                        || word.starts_with('~')
                        || word.split('/').any(|s| s == "..")
                        || word.contains("://")
                    {
                        trial_path(root, word).is_some()
                    } else {
                        true
                    }
                })
        }
        _ => true,
    }
}

async fn handle_agent_request(
    msg: &Value,
    root_path: &Path,
    stdin: &mut tokio::process::ChildStdin,
    trial: Option<&TrialPolicy>,
) -> Result<Option<String>> {
    let req_id = match msg.get("id") {
        Some(id) => id.clone(),
        None => return Ok(None),
    };
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").unwrap_or(&Value::Null);

    match method {
        "fs/read_text_file" => {
            let raw_path = params.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let target = {
                let p = Path::new(raw_path);
                if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    root_path.join(p)
                }
            };

            let canonical_root =
                std::fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());
            let permitted =
                trial.is_none_or(|policy| trial_path(&policy.trial_root, raw_path).is_some());
            let response = match std::fs::canonicalize(&target) {
                Ok(canon_target) if permitted && canon_target.starts_with(&canonical_root) => {
                    match tokio::fs::read_to_string(&canon_target).await {
                        Ok(full_text) => {
                            let line_start = params
                                .get("line")
                                .and_then(|v| v.as_u64())
                                .map(|l| l.saturating_sub(1) as usize);
                            let limit = params
                                .get("limit")
                                .and_then(|v| v.as_u64())
                                .map(|l| l as usize);
                            let sliced = if line_start.is_some() || limit.is_some() {
                                let lines: Vec<&str> = full_text.lines().collect();
                                let start = line_start.unwrap_or(0).min(lines.len());
                                let end = limit
                                    .map(|l| start.saturating_add(l).min(lines.len()))
                                    .unwrap_or(lines.len());
                                lines[start..end].join("\n")
                            } else {
                                full_text
                            };
                            json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": { "content": sliced }
                            })
                        }
                        Err(e) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32000, "message": format!("Failed to read file: {}", e) }
                        }),
                    }
                }
                _ => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32602, "message": "Access denied: path outside workspace root." }
                }),
            };
            write_jsonrpc(stdin, &response).await?;
            Ok(Some(format!("Served read_text_file: {}", raw_path)))
        }
        "fs/write_text_file" => {
            if let Some(policy) = trial {
                let root = &policy.trial_root;
                let path = params["path"].as_str().and_then(|p| trial_path(root, p));
                let ok = match (path, params["content"].as_str()) {
                    (Some(p), Some(text)) => tokio::fs::write(p, text).await.is_ok(),
                    _ => false,
                };
                let response = if ok {
                    json!({"jsonrpc":"2.0","id":req_id,"result":{}})
                } else {
                    json!({"jsonrpc":"2.0","id":req_id,"error":{"code":-32602,"message":"Write denied or unavailable."}})
                };
                write_jsonrpc(stdin, &response).await?;
                return Ok(Some(
                    if ok {
                        "Wrote trial file."
                    } else {
                        "Write denied."
                    }
                    .into(),
                ));
            }
            // Strictly fail-closed: Repo Wizard owns all disk writes via atomic Review staging!
            let response = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": -32603,
                    "message": "Direct disk writes are disabled in Repo Wizard read-only staging mode. Output your code edits in the requested Markdown/Diff format instead."
                }
            });
            write_jsonrpc(stdin, &response).await?;
            Ok(Some(
                "Blocked direct fs/write_text_file (staging safety)".to_string(),
            ))
        }
        "session/request_permission" => {
            let tool_kind = params
                .get("toolCall")
                .and_then(|t| t.get("kind"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let is_read_only = matches!(tool_kind, "read" | "search" | "fetch");

            let options = params
                .get("options")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            let allowed = match trial {
                Some(policy) if !permission_inside(&policy.trial_root, "", params) => false,
                Some(policy) => match &policy.prompt {
                    Some(ask) => {
                        let label = params
                            .pointer("/toolCall/title")
                            .and_then(Value::as_str)
                            .unwrap_or(tool_kind);
                        ask(label.to_owned()).await
                            && permission_inside(&policy.trial_root, "", params)
                    }
                    None => true,
                },
                None => is_read_only,
            };
            let outcome = if allowed {
                options
                    .iter()
                    .find(|o| o.get("kind").and_then(|k| k.as_str()) == Some("allow_once"))
                    .and_then(|o| o.get("optionId").and_then(|id| id.as_str()))
                    .map(|id| json!({ "outcome": "selected", "optionId": id }))
                    .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
            } else {
                options
                    .iter()
                    .find(|o| {
                        let k = o.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        k == "reject_once" || k == "reject_always"
                    })
                    .and_then(|o| o.get("optionId").and_then(|id| id.as_str()))
                    .map(|id| json!({ "outcome": "selected", "optionId": id }))
                    .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
            };

            let response = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "outcome": outcome }
            });
            write_jsonrpc(stdin, &response).await?;
            Ok(Some(if trial.is_some() {
                if allowed {
                    "Allowed trial tool.".into()
                } else {
                    "Rejected trial tool permission.".into()
                }
            } else if is_read_only {
                "Allowed read-only tool permission".to_string()
            } else {
                format!(
                    "Rejected write/exec permission (kind='{}') to keep staging safe",
                    tool_kind
                )
            }))
        }
        _ => {
            let response = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": -32601,
                    "message": format!("Method '{}' not supported in Repo Wizard ACP client", method)
                }
            });
            write_jsonrpc(stdin, &response).await?;
            Ok(None)
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("ACP error: {message}")]
struct AcpRpcError {
    code: Option<i64>,
    message: String,
}

impl AcpRpcError {
    fn unsupported_method(&self) -> bool {
        self.code == Some(-32601)
    }
}

async fn read_response_for_id(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    target_id: u64,
    root_path: &Path,
    stdin: &mut tokio::process::ChildStdin,
    trial: Option<&TrialPolicy>,
) -> Result<Value> {
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = reader.read_line(&mut line).await?;
        if bytes == 0 {
            return Err(anyhow!(
                "ACP agent exited before responding to request #{}",
                target_id
            ));
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue, // Ignore non-JSON banner lines on stdout
        };

        // Incoming bidirectional request from agent
        if msg.get("method").is_some() && msg.get("id").is_some() {
            let _ = handle_agent_request(&msg, root_path, stdin, trial).await;
            continue;
        }

        if msg.get("id").and_then(|v| v.as_u64()) == Some(target_id) {
            if let Some(err) = msg.get("error") {
                let err_msg = err
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Unknown ACP JSON-RPC error");
                return Err(AcpRpcError {
                    code: err.get("code").and_then(Value::as_i64),
                    message: err_msg.to_owned(),
                }
                .into());
            }
            return msg.get("result").cloned().ok_or_else(|| {
                anyhow!("ACP response to request #{target_id} is missing a result")
            });
        }
    }
}

fn resolve_abs_cwd(root_path: &Path) -> PathBuf {
    let candidate = if root_path.is_dir() {
        root_path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    };

    std::fs::canonicalize(&candidate).unwrap_or_else(|_| {
        if candidate.is_absolute() {
            candidate
        } else if let Ok(cur) = std::env::current_dir() {
            cur.join(candidate)
        } else {
            candidate
        }
    })
}

fn probe_timeout_secs(command: &str) -> u64 {
    let trimmed = command.trim().to_ascii_lowercase();
    let stem = Path::new(&trimmed)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&trimmed);
    if trimmed.ends_with("npx") || trimmed.ends_with("bunx") || stem == "npx" || stem == "bunx" {
        45
    } else {
        20
    }
}

/// Live probe of an ACP agent: runs `initialize` + `session/new` to discover real name, version, and models.
pub async fn probe_acp_agent(config: AcpAgentConfig, root_path: &Path) -> Result<AcpProbeResult> {
    let parent = super::trial_engine::trusted_state(root_path)?;
    probe_in_private_dir(config, &parent).await
}

fn sanitize_probe(mut result: AcpProbeResult) -> AcpProbeResult {
    use super::trial_sanitize::{contains_sensitive_value, sanitize_error, sanitize_filename};
    let safe_id = |id: &str| !contains_sensitive_value(id) && sanitize_filename(id) == id;
    result.agent_name = sanitize_error(&result.agent_name);
    result.agent_version = result.agent_version.as_deref().map(sanitize_error);
    result.error = result.error.as_deref().map(sanitize_error);
    result.current_model = result.current_model.filter(|id| safe_id(id));
    result.models.retain(|model| safe_id(&model.id));
    for model in &mut result.models {
        model.name = sanitize_error(&model.name);
        model.description = model.description.as_deref().map(sanitize_error);
    }
    result
}

async fn probe_in_private_dir(config: AcpAgentConfig, parent: &Path) -> Result<AcpProbeResult> {
    probe_raw(config, parent).await.map(sanitize_probe)
}

async fn probe_raw(config: AcpAgentConfig, parent: &Path) -> Result<AcpProbeResult> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let probe = builder.prefix("probe-").tempdir_in(parent)?;
    let cwd = probe.path().canonicalize()?;
    let timeout_secs = probe_timeout_secs(&config.command);

    let mut child = match spawn_acp_process(&config, &cwd) {
        Ok(c) => c,
        Err(e) => {
            return Ok(AcpProbeResult {
                ok: false,
                agent_name: config.name,
                agent_version: None,
                protocol_version: 1,
                models: vec![],
                current_model: None,
                error: Some(e.to_string()),
            });
        }
    };

    #[cfg(unix)]
    let _group = super::trial_process::ProcessGroup::watch(&child)?;
    let fut = async {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("Failed to open ACP stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("Failed to open ACP stdout"))?;
        let mut reader = BufReader::new(stdout);

        // 1. initialize
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": true, "writeTextFile": false },
                    "terminal": false
                },
                "clientInfo": {
                    "name": "repo-wizard",
                    "title": "Repo Wizard",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        });
        write_jsonrpc(&mut stdin, &init_req).await?;
        let init_res = read_response_for_id(&mut reader, 1, &cwd, &mut stdin, None).await?;

        let protocol_version = init_res
            .get("protocolVersion")
            .and_then(|v| v.as_u64())
            .unwrap_or(1) as u32;
        let agent_name = init_res
            .get("agentInfo")
            .and_then(|i| i.get("title").or_else(|| i.get("name")))
            .and_then(|v| v.as_str())
            .unwrap_or(&config.name)
            .to_string();
        let agent_version = init_res
            .get("agentInfo")
            .and_then(|i| i.get("version"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        // 2. session/new to read live configOptions / model catalog
        let sess_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": {
                "cwd": cwd.to_string_lossy().to_string(),
                "mcpServers": []
            }
        });
        write_jsonrpc(&mut stdin, &sess_req).await?;
        let sess_res = read_response_for_id(&mut reader, 2, &cwd, &mut stdin, None).await?;
        let (models, current_model) = extract_models_from_session(&sess_res);

        Ok::<AcpProbeResult, anyhow::Error>(AcpProbeResult {
            ok: true,
            agent_name,
            agent_version,
            protocol_version,
            models,
            current_model,
            error: None,
        })
    };

    let outcome = tokio::time::timeout(Duration::from_secs(timeout_secs), fut).await;
    let _ = child.kill().await;
    let _ = child.wait().await;

    match outcome {
        Ok(Ok(res)) => Ok(res),
        Ok(Err(e)) => Ok(AcpProbeResult {
            ok: false,
            agent_name: config.name,
            agent_version: None,
            protocol_version: 1,
            models: vec![],
            current_model: None,
            error: Some(e.to_string()),
        }),
        Err(_) => Ok(AcpProbeResult {
            ok: false,
            agent_name: config.name,
            agent_version: None,
            protocol_version: 1,
            models: vec![],
            current_model: None,
            error: Some(format!("ACP probe timed out after {}s.", timeout_secs)),
        }),
    }
}

fn extract_text_from_update(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    if let Some(s) = content.as_str() {
        return Some(s.to_string());
    }
    if let Some(text) = content.get("text").and_then(|v| v.as_str()) {
        return Some(text.to_string());
    }
    if let Some(arr) = content.as_array() {
        let joined: String = arr
            .iter()
            .filter_map(|item| item.get("text").and_then(|v| v.as_str()))
            .collect();
        if !joined.is_empty() {
            return Some(joined);
        }
    }
    None
}

fn validate_selected_model_response(result: &Value, requested_model: &str) -> Result<(), String> {
    let mut reported = collect_reported_model_identities(result);
    // Some setters echo an unlabeled value. It can contradict a selection,
    // but cannot establish the active model in a new session.
    let mut collect_unlabeled_echo = |option: &Value| {
        if CONFIG_OPTION_LABELS
            .into_iter()
            .all(|key| option[key].as_str().is_none_or(str::is_empty))
        {
            for &key in MODEL_CONFIG_VALUES {
                collect_model_identities(&option[key], true, &mut reported);
            }
        }
    };
    collect_unlabeled_echo(result);
    collect_unlabeled_echo(&result["configOption"]);
    if let Some([option]) = result["configOptions"].as_array().map(Vec::as_slice) {
        collect_unlabeled_echo(option);
    }
    // Empty acknowledgements are valid, but every reported model must agree.
    if let Some(actual) = reported.iter().find(|id| *id != requested_model) {
        return Err(format!(
            "ACP agent reported model '{actual}' instead of requested '{requested_model}'"
        ));
    }
    Ok(())
}

struct AcpHandshake<'a> {
    trial: Option<&'a TrialPolicy>,
    cwd: &'a Path,
    reader: &'a mut BufReader<tokio::process::ChildStdout>,
    stdin: &'a mut tokio::process::ChildStdin,
    cancel: &'a RunCancellation,
    next_id: u64,
}

impl AcpHandshake<'_> {
    async fn request(&mut self, method: &str, params: Value, seconds: u64) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        self.cancel.check()?;
        let response = tokio::time::timeout(Duration::from_secs(seconds), async {
            write_jsonrpc(self.stdin, &request).await?;
            read_response_for_id(self.reader, id, self.cwd, self.stdin, self.trial).await
        })
        .await;
        self.cancel.check()?;
        response.map_err(|_| anyhow!("Timed out waiting for ACP {method}"))?
    }

    async fn select_model(&mut self, session: &Value, model: &str) -> Result<()> {
        let validate = |result: Value| {
            validate_selected_model_response(&result, model).map_err(anyhow::Error::msg)
        };
        let session_id = &session["sessionId"];
        let set_model = (
            "session/set_model",
            json!({ "sessionId": session_id, "modelId": model }),
        );
        let set_config = (
            "session/set_config_option",
            json!({ "sessionId": session_id, "configId": "model", "value": model }),
        );
        // Preserve set_model first unless the session advertises only the model config option.
        let config_only = session["models"].is_null()
            && session["configOptions"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["id"] == "model"));
        let ((method, params), (fallback, fallback_params)) = if config_only {
            (set_config, set_model)
        } else {
            (set_model, set_config)
        };
        let first = match self.request(method, params, 10).await {
            Ok(result) => return validate(result),
            Err(err) => err,
        };
        if !first
            .downcast_ref::<AcpRpcError>()
            .is_some_and(AcpRpcError::unsupported_method)
        {
            return Err(first);
        }
        self.cancel.check()?;
        if let Err(second) = self
            .request(fallback, fallback_params, 10)
            .await
            .and_then(validate)
        {
            self.cancel.check()?;
            return Err(anyhow!(
                "Failed to switch ACP agent to requested model '{model}': {method}: {first}; {fallback}: {second}"
            ));
        }
        Ok(())
    }
}

fn prompt_completion_reason(response: &Value) -> Result<String> {
    let result = response
        .get("result")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            anyhow!("ACP prompt returned empty/null result without completion confirmation")
        })?;
    let reason = result
        .get("stopReason")
        .or_else(|| result.get("stop_reason"))
        .and_then(Value::as_str)
        .unwrap_or("missing");
    match reason {
        "end_turn" | "stop_sequence" | "completed" => Ok(reason.to_owned()),
        _ => Err(anyhow!(
            "ACP turn did not complete cleanly (stopReason: {reason})"
        )),
    }
}

pub(super) const STAGING_HEADER: &str = "[REPO WIZARD READ-ONLY STAGING MODE: Do NOT call write/edit/bash tools. Return all proposed code changes directly in your Markdown response following the File Editing Rules below so the human can review diffs before applying.]\n\n";

pub(super) type PermissionPrompt = Arc<
    dyn Fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        + Send
        + Sync,
>;
struct TrialPolicy {
    trial_root: PathBuf,
    prompt: Option<PermissionPrompt>,
}
struct SessionMode {
    staging_guard: bool,
    trial: Option<TrialPolicy>,
}
impl From<bool> for SessionMode {
    fn from(staging_guard: bool) -> Self {
        Self {
            staging_guard,
            trial: None,
        }
    }
}

// Both desktop channels and trial events publish the same safe deltas.
// The headless client keeps its own protocol transcript for the caller.
fn display_events(
    mut send: impl FnMut(AcpStreamEvent),
    include_full_text: bool,
) -> impl FnMut(AcpStreamEvent) {
    use super::trial_sanitize::{sanitize_error, sanitize_redacted_plain, SanitizingStream};
    use AcpStreamEvent::*;
    let mut text = SanitizingStream::plain();
    let mut thought = SanitizingStream::plain();
    move |event| {
        let mut delta = |bytes: Vec<u8>, kind: fn(String) -> AcpStreamEvent| {
            if !bytes.is_empty() {
                send(kind(String::from_utf8_lossy(&bytes).into_owned()));
            }
        };
        match event {
            TextDelta(s) => delta(text.push(s.as_bytes()), TextDelta),
            ThoughtDelta(s) => delta(thought.push(s.as_bytes()), ThoughtDelta),
            Status(s) => send(Status(sanitize_redacted_plain(&s))),
            Error(s) => send(Error(if include_full_text {
                sanitize_error(&s)
            } else {
                "Agent error.".into()
            })),
            Done {
                stop_reason,
                full_text,
            } => {
                delta(text.finish(), TextDelta);
                delta(thought.finish(), ThoughtDelta);
                send(Done {
                    stop_reason: sanitize_error(&stop_reason),
                    full_text: if include_full_text {
                        sanitize_redacted_plain(&full_text)
                    } else {
                        String::new()
                    },
                });
            }
        }
    }
}

pub(super) async fn run_trial_agent(
    run_id: String,
    config: AcpAgentConfig,
    root: &Path,
    prompt: String,
    model_id: Option<String>,
    permission: Option<PermissionPrompt>,
    emit: impl FnMut(AcpStreamEvent),
) -> Result<String> {
    let mode = SessionMode {
        staging_guard: false,
        trial: Some(TrialPolicy {
            trial_root: root.canonicalize()?,
            prompt: permission,
        }),
    };
    run_acp_prompt_internal(
        run_id,
        config,
        root,
        prompt,
        model_id,
        mode,
        display_events(emit, false),
    )
    .await
}

async fn run_acp_prompt_internal<F>(
    run_id: String,
    config: AcpAgentConfig,
    root_path: &Path,
    prompt: String,
    model_id: Option<String>,
    mode: impl Into<SessionMode>,
    mut emit: F,
) -> Result<String>
where
    F: FnMut(AcpStreamEvent),
{
    if !root_path.is_dir() {
        return Err(anyhow!(
            "Workspace directory does not exist: {:?}",
            root_path
        ));
    }
    let cwd = resolve_abs_cwd(root_path);

    let SessionMode {
        staging_guard,
        trial,
    } = mode.into();
    let cancel = Arc::new(RunCancellation::default());
    {
        let mut guard = ACTIVE_ACP_RUNS
            .lock()
            .map_err(|_| anyhow!("ACP run registry poisoned"))?;
        if guard.contains_key(&run_id) {
            return Err(anyhow!("ACP run '{run_id}' is already active"));
        }
        guard.insert(run_id.clone(), Arc::clone(&cancel));
    }

    struct RunCleanup(String);
    impl Drop for RunCleanup {
        fn drop(&mut self) {
            if let Ok(mut guard) = ACTIVE_ACP_RUNS.lock() {
                guard.remove(&self.0);
            }
        }
    }
    let _cleanup = RunCleanup(run_id);

    emit(AcpStreamEvent::Status(format!(
        "Launching {}...",
        config.name
    )));

    cancel.check()?;
    let mut child = spawn_acp_process(&config, &cwd)?;
    #[cfg(unix)]
    let _group = super::trial_process::ProcessGroup::watch(&child)?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("Failed to open ACP stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("Failed to open ACP stdout"))?;
    let mut reader = BufReader::new(stdout);

    // Race the entire handshake (including writes and agent callbacks) against
    // cancellation. Boundary checks also catch cancellation between ready RPCs.
    let dispatch =
        async {
            let mut rpc = AcpHandshake {
                trial: trial.as_ref(),
                cwd: &cwd,
                reader: &mut reader,
                stdin: &mut stdin,
                cancel: &cancel,
                next_id: 1,
            };
            let init = rpc
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": 1,
                        "clientCapabilities": {
                            "fs": { "readTextFile": true, "writeTextFile": trial.is_some() },
                            "terminal": false
                        },
                        "clientInfo": {
                            "name": "repo-wizard",
                            "title": "Repo Wizard",
                            "version": env!("CARGO_PKG_VERSION")
                        }
                    }),
                    20,
                )
                .await?;
            let agent_label = init
                .pointer("/agentInfo/name")
                .and_then(Value::as_str)
                .unwrap_or(&config.name);
            emit(AcpStreamEvent::Status(format!(
                "Connected to {agent_label} — creating session..."
            )));

            let session = rpc
                .request(
                    "session/new",
                    json!({
                        "cwd": cwd.to_string_lossy(),
                        "mcpServers": []
                    }),
                    20,
                )
                .await?;
            let session_id = session
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("ACP session/new did not return a sessionId"))?;
            if let Some(model) = model_id.as_deref().map(str::trim).filter(|m| {
                !m.is_empty() && unambiguous_session_model(&session).as_deref() != Some(*m)
            }) {
                emit(AcpStreamEvent::Status(format!(
                    "Selecting model {model}..."
                )));
                rpc.select_model(&session, model).await?;
            }

            let effective_prompt = if staging_guard {
                format!("{STAGING_HEADER}{prompt}")
            } else {
                prompt
            };

            let prompt_req_id = rpc.next_id;
            let payload = encode_jsonrpc(&json!({
                "jsonrpc": "2.0",
                "id": prompt_req_id,
                "method": "session/prompt",
                "params": {
                    "sessionId": session_id,
                    "prompt": [{ "type": "text", "text": effective_prompt }]
                }
            }))?;
            cancel.check()?;
            stdin.write_all(&payload).await?;
            stdin.flush().await?;
            Ok::<_, anyhow::Error>((session_id.to_owned(), prompt_req_id))
        };
    let dispatched = tokio::select! {
        biased;
        _ = cancel.notify.notified() => Err(anyhow!("ACP run cancelled by user")),
        result = dispatch => result,
    };
    let (session_id, prompt_req_id) = match dispatched {
        Ok(ids) => ids,
        Err(err) => {
            let _ = child.kill().await;
            emit(AcpStreamEvent::Error(err.to_string()));
            return Err(err);
        }
    };
    emit(AcpStreamEvent::Status("Streaming response...".to_string()));

    let mut accumulated_text = String::new();
    let mut line = String::new();
    let completion = loop {
        line.clear();
        let read_res = tokio::select! {
            biased;
            _ = cancel.notify.notified() => {
                // Best-effort protocol cancel notification before terminating process
                let cancel_notif = json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": session_id }
                });
                let _ = tokio::time::timeout(Duration::from_millis(100),write_jsonrpc(&mut stdin, &cancel_notif)).await;
                let _ = child.kill().await;
                emit(AcpStreamEvent::Error("Cancelled by user.".to_string()));
                return Err(anyhow!("ACP run cancelled by user"));
            }
            res = reader.read_line(&mut line) => res,
        };

        let bytes = read_res?;
        if bytes == 0 {
            break Err(cancel.check().err().unwrap_or_else(|| {
                anyhow!("ACP agent terminated unexpectedly (EOF) before completing prompt")
            }));
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };

        // Case A: Agent -> Client bidirectional request (has id + method)
        if msg.get("method").is_some() && msg.get("id").is_some() {
            if let Ok(Some(note)) =
                handle_agent_request(&msg, &cwd, &mut stdin, trial.as_ref()).await
            {
                emit(AcpStreamEvent::Status(note));
            }
            continue;
        }

        // Case B: `session/update` notification
        if msg.get("method").and_then(|v| v.as_str()) == Some("session/update") {
            if let Some(update) = msg.get("params").and_then(|p| p.get("update")) {
                let kind = update
                    .get("sessionUpdate")
                    .or_else(|| update.get("type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");

                match kind {
                    "agent_message_chunk" => {
                        if let Some(delta) = extract_text_from_update(update) {
                            if !delta.is_empty() {
                                accumulated_text.push_str(&delta);
                                emit(AcpStreamEvent::TextDelta(delta));
                            }
                        }
                    }
                    "agent_thought_chunk" => {
                        if let Some(delta) = extract_text_from_update(update) {
                            if !delta.is_empty() {
                                emit(AcpStreamEvent::ThoughtDelta(delta));
                            }
                        }
                    }
                    "tool_call" | "tool_call_update" => {
                        let title = update
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool call");
                        let status = update
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("running");
                        emit(AcpStreamEvent::Status(format!(
                            "Agent tool: {} ({})",
                            title, status
                        )));
                    }
                    _ => {}
                }
            }
            continue;
        }

        // Case C: Final response for `session/prompt`
        if msg.get("id").and_then(|v| v.as_u64()) == Some(prompt_req_id) {
            if let Some(err) = msg.get("error") {
                let _ = child.kill().await;
                let err_msg = err
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("ACP prompt failed");
                emit(AcpStreamEvent::Error(err_msg.to_string()));
                return Err(anyhow!("ACP prompt error: {}", err_msg));
            }
            break prompt_completion_reason(&msg);
        }
    };

    let _ = child.start_kill();
    let _ = child.wait().await;
    let stop_reason = completion.inspect_err(|err| {
        emit(AcpStreamEvent::Error(err.to_string()));
    })?;
    emit(AcpStreamEvent::Done {
        stop_reason,
        full_text: accumulated_text.clone(),
    });
    Ok(accumulated_text)
}

/// Headless calls always use the read-only client, even when a caller passes false.
pub async fn run_acp_prompt_headless<F>(
    run_id: String,
    config: AcpAgentConfig,
    root_path: &Path,
    prompt: String,
    model_id: Option<String>,
    _staging_guard: bool,
    on_event: F,
) -> Result<AcpHeadlessResult>
where
    F: Fn(AcpStreamEvent) + Send + Sync + 'static,
{
    let start = std::time::Instant::now();
    let mut thought_text = String::new();
    let mut stop_reason = String::new();
    let full_text =
        run_acp_prompt_internal(run_id, config, root_path, prompt, model_id, true, |event| {
            match &event {
                AcpStreamEvent::ThoughtDelta(delta) => thought_text.push_str(delta),
                AcpStreamEvent::Done {
                    stop_reason: reason,
                    ..
                } => stop_reason.clone_from(reason),
                _ => {}
            }
            on_event(event);
        })
        .await?;
    Ok(AcpHeadlessResult {
        full_text,
        thought_text,
        stop_reason,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

#[cfg(feature = "desktop")]
pub async fn run_acp_prompt(
    run_id: String,
    config: AcpAgentConfig,
    root_path: &Path,
    prompt: String,
    model_id: Option<String>,
    staging_guard: bool,
    on_event: Channel<AcpStreamEvent>,
) -> Result<String> {
    run_acp_prompt_internal(
        run_id,
        config,
        root_path,
        prompt,
        model_id,
        staging_guard,
        display_events(
            move |ev| {
                let _ = on_event.send(ev);
            },
            true,
        ),
    )
    .await
    .map(|s| super::trial_sanitize::sanitize_redacted_plain(&s))
}

pub fn cancel_acp_run(run_id: &str) -> bool {
    if let Ok(guard) = ACTIVE_ACP_RUNS.lock() {
        if let Some(cancel) = guard.get(run_id) {
            if !cancel.cancel_flag.swap(true, Ordering::SeqCst) {
                cancel.notify.notify_one();
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn dispatch_mock(scenario: &str) -> AcpAgentConfig {
        let script = r#"
import json, sys, time
scenario = sys.argv[1]
config_first = scenario.startswith("config-first:")
if config_first:
    scenario = scenario.split(":", 1)[1]
first_setter = "session/set_config_option" if config_first else "session/set_model"
for raw in sys.stdin:
    msg = json.loads(raw)
    method = msg["method"]
    with open("requests", "a") as log:
        print(method, file=log)
    if method == scenario:
        time.sleep(0.3)
        with open("requests", "a") as log:
            print("delay finished", file=log)
    reply = {"jsonrpc": "2.0", "id": msg["id"], "result": {}}
    if method == "session/new":
        reply["result"] = {"sessionId": "test", "models": {"currentModelId": "mock/default"}}
        if config_first:
            reply["result"] = {"sessionId": "test", "configOptions": [
                {"id": "model", "currentValue": "mock/default"}
            ]}
        elif scenario in ("conflicting-session", "repaired-session"):
            reply["result"]["configOptions"] = [{
                "id": "model", "currentValue": "target-model",
                "options": [{"value": "target-model"}, {"value": "mock/default"}]
            }]
        elif scenario == "no-current-model":
            reply["result"] = {"sessionId": "test"}
        elif scenario == "matching-session":
            reply["result"] = {"sessionId": "test", "session": {
                "model": {"id": "target-model"},
                "configOptions": [{"name": "Model", "selectedValue": "target-model"}]
            }}
    if method == first_setter and scenario in (
        "wrong-config", "flat-config", "fallback", "reject-fallback",
        "session/set_config_option", "nested-config", "contradictory-config-option"
    ):
        del reply["result"]
        reply["error"] = {"code": -32601, "message": "Method not found"}
    elif method == first_setter and scenario in ("server-error", "missing-code"):
        del reply["result"]
        reply["error"] = {"message": "Method not found"}
        if scenario == "server-error":
            reply["error"]["code"] = -32000
    elif method == first_setter and scenario == "invalid-params":
        del reply["result"]
        reply["error"] = {"code": -32602, "message": "Invalid params: unknown model ID"}
    elif method == first_setter and scenario == "internal-error":
        del reply["result"]
        reply["error"] = {"code": -32603, "message": "Not implemented"}
    elif method == "session/set_model" and scenario == "unknown-model":
        del reply["result"]
        reply["error"] = {"code": -32000, "message": "session/set_model: model not found"}
    elif method == "session/set_model" and scenario == "wrong-model":
        reply["result"] = {"currentModelId": "wrong-model"}
    elif method == "session/set_model" and scenario == "conflicting-session":
        reply["result"] = {"models": {"currentModelId": "mock/default"}}
    elif method == "session/set_model" and scenario == "repaired-session":
        reply["result"] = {"models": {"currentModelId": msg["params"]["modelId"]}}
    elif (method, scenario) in (
        ("session/set_model", "nested-model"), ("session/set_config_option", "nested-config")
    ):
        reply["result"] = {
            "configOptions": [{"id": "model", "currentValue": "target-model"}],
            "session": {"models": {"currentModelId": "other"}}
        }
    elif (method, scenario) in (
        ("session/set_model", "contradictory-model-option"),
        ("session/set_config_option", "contradictory-config-option")
    ):
        reply["result"] = {"configOptions": [{
            "id": "model", "currentValue": "target-model", "currentModelId": "other"
        }]}
    elif method == "session/set_config_option" and scenario == "flat-config":
        reply["result"] = {"configId": "model", "currentValue": "other"}
    elif method == "session/set_config_option" and scenario in (
        "wrong-config", "wrong-model", "fallback", "server-error", "missing-code",
        "invalid-params", "internal-error"
    ):
        current = "wrong-model" if scenario == "wrong-config" else msg["params"]["value"]
        reply["result"] = {"configOptions": [
            {"id": "model", "category": "model", "currentValue": current},
            {"id": "effort", "category": "thought_level", "currentValue": "high"},
            {"id": "mode", "category": "mode", "currentValue": "build"}
        ]}
    elif method in ("session/set_model", "session/set_config_option"):
        if msg["params"].get("modelId") != "mock/supported":
            del reply["result"]
            reply["error"] = {"code": -32602, "message": "rejected " + method}
    if method == "session/prompt":
        print(json.dumps({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "test", "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "partial "}
            }}
        }), flush=True)
        if scenario == "partial-eof":
            sys.exit(1)
        if scenario == "missing-result":
            del reply["result"]
        elif scenario.startswith("prompt:"):
            reply["result"] = json.loads(scenario[len("prompt:"):])
        else:
            reply["result"] = {"stopReason": "end_turn"}
    print(json.dumps(reply), flush=True)
"#;
        AcpAgentConfig {
            id: "dispatch-mock".into(),
            name: "Dispatch mock".into(),
            command: "python3".into(),
            args: vec!["-c".into(), script.into(), scenario.into()],
            env: None,
        }
    }

    #[test]
    fn only_method_not_found_code_allows_fallback() {
        let allows_fallback = |code, message: &str| {
            AcpRpcError {
                code,
                message: message.into(),
            }
            .unsupported_method()
        };
        for message in [
            "unavailable",
            "Method not found",
            "Unknown method: session/set_model",
            "Unsupported method 'session/set_model'",
            "Method is not supported.",
            "session/set_model is not supported",
            "Method not implemented",
            "Does not support method: session/set_model",
            "not found",
            "unsupported",
            "not supported",
            "Not implemented",
            "session/set_model: model not found",
            "Invalid params: unknown model ID",
            "Model not implemented",
            "Unsupported method parameter",
        ] {
            assert!(allows_fallback(Some(-32601), message), "{message}");
            assert!(!allows_fallback(None, message), "{message}");
            for code in [-32700, -32600, -32000, -32602, -32603] {
                assert!(!allows_fallback(Some(code), message), "{code}: {message}");
            }
        }
    }

    #[test]
    fn model_identities_include_all_aliases_and_exclude_catalogs() {
        for scope in [
            json!({"currentModelId": "a", "modelId": "b", "model": "c"}),
            json!({"model": {"id": "a", "modelId": "b", "value": "c"}}),
            json!({"models": {
                "currentModelId": "a", "currentModel": {"id": "b"}, "selectedModelId": "c",
                "availableModels": [{"modelId": "unused"}]
            }}),
            json!({"models": {"modelId": "a", "model": {"id": "b", "value": "c"}}}),
            json!({"configOptions": [
                {"id": "MODEL", "currentValue": "a", "options": [{"value": "unused"}]},
                {"configId": "Model", "value": "b"},
                {"name": "mOdEl", "selectedValue": "c"},
                {"id": "mode", "currentValue": "unused"}
            ]}),
            json!({"config": {
                "id": "model", "currentValue": "a", "value": "b", "selectedValue": "c"
            }}),
            json!({"wrapper": [[{"configOptions": [{
                "id": "model", "currentValue": "a", "currentModelId": "b",
                "nested": {"model": {"id": "c"}}
            }]}]]}),
        ] {
            for result in [json!({"session": scope}), scope] {
                let mut reported = collect_reported_model_identities(&result);
                reported.sort();
                assert_eq!(reported, ["a", "b", "c"], "{result}");
                assert_eq!(unambiguous_session_model(&result), None, "{result}");
            }
        }
    }

    #[test]
    fn catalog_fields_never_report_active_models() {
        for key in [
            "availableModels",
            "availableModes",
            "options",
            "choices",
            "values",
            "modelsList",
            "supportedModels",
            "commands",
            "availableCommands",
        ] {
            let result = json!([{"nested": {
                "modelId": "target", (key): [{"currentModelId": "unused", "model": "unused"}]
            }}]);
            assert_eq!(
                collect_reported_model_identities(&result),
                ["target"],
                "{key}"
            );
        }
    }

    #[test]
    fn model_selection_checks_every_reported_identity() {
        for result in [
            Value::Null,
            json!({}),
            json!({"configId": "mode", "currentValue": "other"}),
            json!({"configOptions": [{"id": "mode", "currentValue": "other"}]}),
            json!({"modelId": "target", "configOptions": [
                {"id": "mode", "currentValue": "other"},
                {"category": "model", "currentValue": "target"}
            ]}),
        ] {
            validate_selected_model_response(&result, "target").unwrap();
        }
        for result in [
            json!({"currentModelId": "other"}),
            json!({"models": {"currentModelId": "other"}}),
            json!({"session": {"currentModelId": "other"}}),
            json!({"modelId": "other"}),
            json!({"currentModelId": "target", "model": "other"}),
            json!({"model": {"id": "target", "modelId": "other"}}),
            json!({"session": {"id": "MODEL", "selectedValue": "other"}}),
            json!({"config": {"id": "model", "selectedValue": "other"}}),
            json!({"models": {"currentModelId": "other"}, "configOptions": [
                {"id": "model", "currentValue": "target"}
            ]}),
            json!({"id": "model", "currentValue": "other"}),
            json!({"configId": "model", "currentValue": "other"}),
            json!({"configId": "model", "currentValue": "target", "value": "other"}),
            json!({"currentValue": "other"}),
            json!({"value": "other"}),
            json!({"configOption": {"category": "model", "currentValue": "other"}}),
            json!({"configOption": {"currentValue": "other"}}),
            json!({"configOption": {"currentValue": "target", "value": "other"}}),
            json!({"configOptions": [{"value": "other"}]}),
            json!({"configOptions": [
                {"id": "mode", "value": "anything"},
                {"configId": "model", "currentValue": "target", "value": "other"}
            ]}),
            json!({"configOptions": [
                {"id": "model", "currentValue": "target"},
                {"category": "model", "currentValue": "other"}
            ]}),
        ] {
            assert!(
                validate_selected_model_response(&result, "target").is_err(),
                "{result}"
            );
        }
    }

    async fn assert_selection_failure(scenario: &str, expected_error: &str, fallback: bool) {
        let dir = tempdir().unwrap();
        let result = run_acp_prompt_internal(
            scenario.into(),
            dispatch_mock(scenario),
            dir.path(),
            "test".into(),
            Some("target-model".into()),
            false,
            |_| {},
        )
        .await;
        let setters = match (scenario.starts_with("config-first:"), fallback) {
            (false, false) => "session/set_model\n",
            (false, true) => "session/set_model\nsession/set_config_option\n",
            (true, false) => "session/set_config_option\n",
            (true, true) => "session/set_config_option\nsession/set_model\n",
        };
        assert_eq!(
            std::fs::read_to_string(dir.path().join("requests")).unwrap(),
            format!("initialize\nsession/new\n{setters}"),
            "{scenario}"
        );
        let err = result.unwrap_err().to_string();
        assert!(err.contains(expected_error), "{scenario}: {err}");
    }

    #[tokio::test]
    async fn conflicting_session_requires_successful_model_selection() {
        assert_selection_failure(
            "conflicting-session",
            "reported model 'mock/default'",
            false,
        )
        .await;
    }

    #[tokio::test]
    async fn nested_model_contradiction_blocks_prompt_after_either_method() {
        assert_selection_failure("nested-model", "reported model 'other'", false).await;
        assert_selection_failure("nested-config", "reported model 'other'", true).await;
    }

    #[tokio::test]
    async fn contradictions_inside_one_model_option_block_prompt_after_either_method() {
        assert_selection_failure(
            "contradictory-model-option",
            "reported model 'other'",
            false,
        )
        .await;
        assert_selection_failure(
            "contradictory-config-option",
            "reported model 'other'",
            true,
        )
        .await;
    }

    async fn assert_no_fallback_or_prompt(scenario: &str, message: &str) {
        assert_selection_failure(scenario, message, false).await;
        assert_selection_failure(&format!("config-first:{scenario}"), message, false).await;
    }

    #[tokio::test]
    async fn method_not_found_with_server_error_blocks_fallback_and_prompt() {
        assert_no_fallback_or_prompt("server-error", "Method not found").await;
    }

    #[tokio::test]
    async fn method_not_found_without_code_blocks_fallback_and_prompt() {
        assert_no_fallback_or_prompt("missing-code", "Method not found").await;
    }

    #[tokio::test]
    async fn internal_error_not_implemented_blocks_fallback_and_prompt() {
        assert_no_fallback_or_prompt("internal-error", "Not implemented").await;
    }

    #[tokio::test]
    async fn invalid_params_blocks_fallback_and_prompt() {
        assert_no_fallback_or_prompt("invalid-params", "Invalid params: unknown model ID").await;
    }

    #[tokio::test]
    async fn mismatched_model_never_dispatches_prompt() {
        for (scenario, expected_error, fallback) in [
            ("wrong-config", "reported model 'wrong-model'", true),
            ("flat-config", "reported model 'other'", true),
            ("wrong-model", "reported model 'wrong-model'", false),
            ("unknown-model", "model not found", false),
        ] {
            assert_selection_failure(scenario, expected_error, fallback).await;
        }
    }

    async fn stream_mock(scenario: &str) -> (Result<String>, Vec<AcpStreamEvent>) {
        let dir = tempdir().unwrap();
        let mut events = Vec::new();
        let result = run_acp_prompt_internal(
            scenario.into(),
            dispatch_mock(scenario),
            dir.path(),
            "test".into(),
            None,
            false,
            |event| events.push(event),
        )
        .await;
        assert!(events
            .iter()
            .any(|e| matches!(e, AcpStreamEvent::TextDelta(text) if text == "partial ")));
        (result, events)
    }

    #[tokio::test]
    async fn partial_stream_without_prompt_acknowledgement_is_an_error() {
        let invalid_result =
            "ACP prompt returned empty/null result without completion confirmation";
        for (scenario, expected) in [
            (
                "partial-eof",
                "ACP agent terminated unexpectedly (EOF) before completing prompt",
            ),
            ("missing-result", invalid_result),
            ("prompt:null", invalid_result),
            ("prompt:[]", invalid_result),
            ("prompt:{}", "stopReason: missing"),
            (
                r#"prompt:{"stopReason":"max_tokens"}"#,
                "stopReason: max_tokens",
            ),
            (
                r#"prompt:{"stopReason":"cancelled"}"#,
                "stopReason: cancelled",
            ),
            (
                r#"prompt:{"stopReason":"canceled"}"#,
                "stopReason: canceled",
            ),
            (r#"prompt:{"stopReason":"refusal"}"#, "stopReason: refusal"),
            (r#"prompt:{"stopReason":"error"}"#, "stopReason: error"),
            (r#"prompt:{"stop_reason":"unknown"}"#, "stopReason: unknown"),
        ] {
            let (result, events) = stream_mock(scenario).await;
            let err = result.unwrap_err().to_string();
            assert!(err.contains(expected), "{scenario}: {err}");
            assert!(
                matches!(events.last(), Some(AcpStreamEvent::Error(message)) if message == &err)
            );
            assert!(!events
                .iter()
                .any(|e| matches!(e, AcpStreamEvent::Done { .. })));
        }
    }

    #[tokio::test]
    async fn clean_prompt_completion_preserves_stop_reason() {
        for (field, reason) in [
            ("stopReason", "end_turn"),
            ("stopReason", "stop_sequence"),
            ("stop_reason", "completed"),
        ] {
            let (result, events) = stream_mock(&format!("prompt:{}", json!({field: reason}))).await;
            assert_eq!(result.unwrap(), "partial ");
            assert!(
                matches!(events.last(), Some(AcpStreamEvent::Done {stop_reason, full_text})
                if stop_reason == reason && full_text == "partial ")
            );
            assert!(!events.iter().any(|e| matches!(e, AcpStreamEvent::Error(_))));
        }
    }

    #[tokio::test]
    async fn rejected_model_never_dispatches_prompt() {
        let dir = tempdir().unwrap();
        let err = run_acp_prompt_internal(
            "reject-model".into(),
            dispatch_mock("reject-fallback"),
            dir.path(),
            "test".into(),
            Some("mock/rejected".into()),
            false,
            |_| {},
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("Failed to switch ACP agent to requested model 'mock/rejected'"));
        assert!(err.contains("Method not found"));
        assert!(err.contains("rejected session/set_config_option"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("requests")).unwrap(),
            "initialize\nsession/new\nsession/set_model\nsession/set_config_option\n"
        );
    }

    #[tokio::test]
    async fn current_or_successfully_selected_model_dispatches_prompt() {
        for (model, scenario, switch) in [
            ("mock/default", "", ""),
            ("mock/supported", "", "session/set_model\n"),
            ("mock/supported", "no-current-model", "session/set_model\n"),
            ("target-model", "matching-session", ""),
            ("target-model", "repaired-session", "session/set_model\n"),
            (
                "target-model",
                "fallback",
                "session/set_model\nsession/set_config_option\n",
            ),
            (
                "mock/supported",
                "config-first:fallback",
                "session/set_config_option\nsession/set_model\n",
            ),
        ] {
            let dir = tempdir().unwrap();
            run_acp_prompt_internal(
                "accept-model".into(),
                dispatch_mock(scenario),
                dir.path(),
                "test".into(),
                Some(model.into()),
                false,
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(
                std::fs::read_to_string(dir.path().join("requests")).unwrap(),
                format!("initialize\nsession/new\n{switch}session/prompt\n")
            );
        }
    }

    #[tokio::test]
    async fn cancellation_interrupts_handshake_before_prompt() {
        for method in [
            "initialize",
            "session/new",
            "session/set_model",
            "session/set_config_option",
        ] {
            let dir = tempdir().unwrap();
            let requests = dir.path().join("requests");
            let run = run_acp_prompt_internal(
                "cancel-handshake".into(),
                dispatch_mock(method),
                dir.path(),
                "test".into(),
                Some("mock/rejected".into()),
                false,
                |_| {},
            );
            let cancel = async {
                // Synchronize on receipt so interpreter startup cannot race the test.
                while !std::fs::read_to_string(&requests)
                    .unwrap_or_default()
                    .lines()
                    .any(|line| line == method)
                {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert!(cancel_acp_run("cancel-handshake"));
            };
            let (result, ()) =
                tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(run, cancel) })
                    .await
                    .unwrap();
            assert_eq!(result.unwrap_err().to_string(), "ACP run cancelled by user");
            let log = std::fs::read_to_string(requests).unwrap();
            assert_eq!(log.lines().last(), Some(method), "{log}");
            assert!(!log.contains("session/prompt"));
            assert!(!cancel_acp_run("cancel-handshake"));
        }
    }

    const MOCK_ACP_PY: &str = r#"
import json, os, sys, time

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    mid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params", {})

    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "MockWizardACP", "version": "0.9.0"}
            }
        }), flush=True)
    elif method == "session/new":
        assert os.path.isabs(params["cwd"]), f"cwd must be an absolute path: {params['cwd']}"
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "sessionId": "sess_mock_1",
                "configOptions": [{
                    "id": "model",
                    "category": "model",
                    "currentValue": "mock/fast",
                    "options": [
                        {"value": "mock/fast", "name": "Mock Fast"},
                        {"value": "mock/pro", "name": "Mock Pro"}
                    ]
                }]
            }
        }), flush=True)
    elif method == "session/set_model":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "Method not found"}}), flush=True)
    elif method == "session/set_config_option":
        assert params["configId"] == "model" and params["value"] == "mock/pro"
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"ok": True}}), flush=True)
    elif method == "session/prompt":
        prompt_text = params["prompt"][0]["text"]
        if "SLEEP_FOREVER" in prompt_text:
            time.sleep(30)
            continue

        # 1. Request a valid workspace file read
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": 901,
            "method": "fs/read_text_file",
            "params": {"path": "hello.txt"}
        }), flush=True)
        read_resp = json.loads(sys.stdin.readline())
        assert "hello from workspace" in read_resp["result"]["content"]

        # 2. Request a forbidden traversal read
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": 902,
            "method": "fs/read_text_file",
            "params": {"path": "../../etc/passwd"}
        }), flush=True)
        trav_resp = json.loads(sys.stdin.readline())
        assert "error" in trav_resp

        # 3. Attempt a forbidden direct disk write
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": 903,
            "method": "fs/write_text_file",
            "params": {"path": "hello.txt", "content": "HACKED"}
        }), flush=True)
        write_resp = json.loads(sys.stdin.readline())
        assert "error" in write_resp

        # 4. Attempt a write permission request -> must be rejected/cancelled
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": 904,
            "method": "session/request_permission",
            "params": {
                "toolCall": {"kind": "edit", "title": "Edit file"},
                "options": [
                    {"optionId": "allow", "kind": "allow_once"},
                    {"optionId": "deny", "kind": "reject_once"}
                ]
            }
        }), flush=True)
        perm_resp = json.loads(sys.stdin.readline())
        assert perm_resp["result"]["outcome"]["optionId"] == "deny"

        # 5. Stream thought + message chunks
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess_mock_1",
                "update": {
                    "sessionUpdate": "agent_thought_chunk",
                    "content": {"type": "text", "text": "Checking workspace..."}
                }
            }
        }), flush=True)
        for chunk in ["MODIFY hello.txt\n```\n", "<<<<<<< SEARCH\nhello\n=======\nhello wizard\n>>>>>>> REPLACE\n```"]:
            print(json.dumps({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess_mock_1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": chunk}
                    }
                }
            }), flush=True)

        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {"stopReason": "end_turn"}
        }), flush=True)
"#;

    #[tokio::test]
    async fn test_acp_service_probe_stream_and_staging_guard() {
        let dir = tempdir().unwrap();
        let workspace = dir.path();
        std::fs::write(workspace.join("hello.txt"), "hello from workspace\n").unwrap();
        let script_path = workspace.join("mock_acp.py");
        std::fs::write(&script_path, MOCK_ACP_PY).unwrap();

        let cfg = AcpAgentConfig {
            id: "mock".into(),
            name: "Mock ACP".into(),
            command: "python3".into(),
            args: vec![script_path.to_string_lossy().to_string()],
            env: None,
        };

        // 1. Probe discovers agent info + dynamic model list
        let probe = probe_in_private_dir(cfg.clone(), workspace).await.unwrap();
        assert!(probe.ok, "probe failed: {:?}", probe.error);
        assert_eq!(probe.agent_name, "MockWizardACP");
        assert_eq!(probe.models.len(), 2);
        assert_eq!(probe.current_model.as_deref(), Some("mock/fast"));

        // 2. Full streaming run + read-only safety assertions inside mock server
        let mut events = Vec::new();
        let full = run_acp_prompt_internal(
            "test-run-1".into(),
            cfg.clone(),
            workspace,
            "Update hello.txt".into(),
            Some("mock/pro".into()),
            true,
            |ev| events.push(ev),
        )
        .await
        .unwrap();

        assert!(full.contains("MODIFY hello.txt"));
        assert!(full.contains("hello wizard"));
        assert!(events
            .iter()
            .any(|e| matches!(e, AcpStreamEvent::ThoughtDelta(_))));
        assert!(events
            .iter()
            .any(|e| matches!(e, AcpStreamEvent::Done { .. })));
        // File on disk must remain untouched!
        assert_eq!(
            std::fs::read_to_string(workspace.join("hello.txt")).unwrap(),
            "hello from workspace\n"
        );

        // 3. Cancellation test
        let cfg_cancel = cfg.clone();
        let ws_cancel = workspace.to_path_buf();
        let handle = tokio::spawn(async move {
            run_acp_prompt_internal(
                "test-cancel-run".into(),
                cfg_cancel,
                &ws_cancel,
                "SLEEP_FOREVER".into(),
                None,
                false,
                |_| {},
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(cancel_acp_run("test-cancel-run"));
        let res = handle.await.unwrap();
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn test_acp_probe_resolves_relative_cwd() {
        assert!(resolve_abs_cwd(Path::new(".")).is_absolute());
        assert_eq!(probe_timeout_secs("npx"), 45);
        assert_eq!(probe_timeout_secs("/opt/homebrew/bin/npx"), 45);
        assert_eq!(probe_timeout_secs("/Users/dev/.bun/bin/bunx"), 45);
        assert_eq!(probe_timeout_secs("opencode"), 20);

        let dir = tempdir().unwrap();
        let script_path = dir.path().join("mock_abs_cwd.py");
        std::fs::write(&script_path, MOCK_ACP_PY).unwrap();

        let cfg = AcpAgentConfig {
            id: "mock-rel-cwd".into(),
            name: "Mock Relative CWD".into(),
            command: "python3".into(),
            args: vec![script_path.to_string_lossy().to_string()],
            env: None,
        };

        let probe = probe_in_private_dir(cfg, dir.path()).await.unwrap();
        assert!(
            probe.ok,
            "probe with relative Path::new(\".\") failed: {:?}",
            probe.error
        );
        assert_eq!(probe.agent_name, "MockWizardACP");
        assert_eq!(probe.models.len(), 2);
    }

    #[tokio::test]
    #[ignore = "requires an installed, configured OpenCode account"]
    async fn test_acp_service_live_opencode_probe_if_installed() {
        let agents = discover_acp_agents();
        assert!(agents.iter().any(|a| a.id == "opencode-acp"));
        if let Some(oc) = agents
            .into_iter()
            .find(|a| a.id == "opencode-acp" && a.available)
        {
            let dir = tempdir().unwrap();
            let cwd = resolve_abs_cwd(dir.path());
            let config = AcpAgentConfig {
                id: oc.id,
                name: oc.name,
                command: oc.command,
                args: oc.args,
                env: None,
            };
            let probe = probe_in_private_dir(config.clone(), &cwd).await.unwrap();
            assert!(
                probe.ok,
                "live opencode acp probe failed: {:?}",
                probe.error
            );
            assert!(
                !probe.models.is_empty(),
                "expected live opencode acp to advertise models"
            );

            // Exercise the production setter in a fresh session without sending a prompt.
            let mut child = spawn_acp_process(&config, &cwd).unwrap();
            let mut reader = BufReader::new(child.stdout.take().unwrap());
            let mut rpc = AcpHandshake {
                trial: None,
                cwd: &cwd,
                reader: &mut reader,
                stdin: child.stdin.as_mut().unwrap(),
                cancel: &RunCancellation::default(),
                next_id: 1,
            };
            rpc.request(
                "initialize",
                json!({"protocolVersion": 1, "clientCapabilities": {}}),
                20,
            )
            .await
            .unwrap();
            let session = rpc
                .request("session/new", json!({"cwd": cwd, "mcpServers": []}), 20)
                .await
                .unwrap();
            assert!(session["sessionId"].is_string());
            let current = unambiguous_session_model(&session);
            let model = probe
                .models
                .iter()
                .find(|model| Some(&model.id) != current.as_ref())
                .unwrap_or(&probe.models[0]);
            rpc.select_model(&session, &model.id).await.unwrap();
            if let Some(previous) = current.filter(|id| id != &model.id) {
                rpc.select_model(&session, &previous).await.unwrap();
            }
            child.kill().await.unwrap();
        }
    }
}
