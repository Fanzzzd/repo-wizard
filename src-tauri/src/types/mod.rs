use crate::core::patch_engine::PatchTelemetry;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Serialize, Clone)]
pub struct FileNode {
    pub path: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileNode>>,
    #[serde(rename = "isDirectory")]
    pub is_directory: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Clone)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ChangeOperation {
    Modify {
        #[serde(rename = "filePath")]
        file_path: String,
        content: String,
        #[serde(rename = "isNewFile")]
        is_new_file: bool,
        #[serde(rename = "matchInfo", skip_serializing_if = "Option::is_none")]
        match_info: Option<PatchTelemetry>,
    },
    Rewrite {
        #[serde(rename = "filePath")]
        file_path: String,
        content: String,
        #[serde(rename = "isNewFile")]
        is_new_file: bool,
        #[serde(
            rename = "requireAbsent",
            default,
            skip_serializing_if = "std::ops::Not::not"
        )]
        require_absent: bool,
        #[serde(rename = "matchInfo", skip_serializing_if = "Option::is_none")]
        match_info: Option<PatchTelemetry>,
    },
    Delete {
        #[serde(rename = "filePath")]
        file_path: String,
        #[serde(
            rename = "expectedContent",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        expected_content: Option<String>,
    },
    Move {
        #[serde(rename = "fromPath")]
        from_path: String,
        #[serde(rename = "toPath")]
        to_path: String,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ArenaAnalysis {
    pub operations: Vec<ChangeOperation>,
    pub file_count: usize,
    pub total_added_lines: usize,
    pub total_removed_lines: usize,
    pub avg_confidence: f32,
    pub fuzzy_hunk_files: usize,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SummonedFile {
    pub path: String,
    pub relative_path: String,
    pub score: u32,
    pub hop_distance: u8,
    pub reason: String,
    pub estimated_tokens: usize,
    pub skeleton_tokens: usize,
    pub language: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SkeletonResult {
    pub file_path: String,
    pub skeleton: String,
    pub original_tokens: usize,
    pub skeleton_tokens: usize,
    pub savings_percent: f32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IncantationResult {
    pub full_files: Vec<SummonedFile>,
    pub skeleton_files: Vec<SummonedFile>,
    pub matched_terms: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConstellationNode {
    pub id: String,
    pub path: String,
    pub relative_path: String,
    pub name: String,
    pub group: String,
    pub language: String,
    pub tokens: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub x: f32,
    pub y: f32,
    pub archetype: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConstellationEdge {
    pub source: String,
    pub target: String,
    pub weight: f32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RepoConstellation {
    pub nodes: Vec<ConstellationNode>,
    pub edges: Vec<ConstellationEdge>,
    pub total_files: usize,
    pub total_edges: usize,
    pub total_tokens: usize,
    pub most_haunted_hub: Option<String>,
    pub most_haunted_fan_in: usize,
    pub biggest_whale: Option<String>,
    pub biggest_whale_tokens: usize,
    pub hermit_count: usize,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EvoRecordSummary {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub relative_path: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EvoProjectSummary {
    pub enabled: bool,
    pub profile: String,
    pub counts: HashMap<String, usize>,
    pub records: Vec<EvoRecordSummary>,
}

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<HashMap<String, String>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AcpDiscoveredAgent {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub available: bool,
    pub source: String,
    pub note: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AcpModelOption {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AcpProbeResult {
    pub ok: bool,
    pub agent_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
    pub protocol_version: u32,
    pub models: Vec<AcpModelOption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum AcpStreamEvent {
    Status(String),
    TextDelta(String),
    ThoughtDelta(String),
    Done {
        #[serde(rename = "stopReason")]
        stop_reason: String,
        #[serde(rename = "fullText")]
        full_text: String,
    },
    Error(String),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub has_staged_changes: bool,
    pub has_unstaged_changes: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Commit {
    pub hash: String,
    pub message: String,
    pub author: String,
    pub date: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DiffOption {
    Staged,
    Unstaged,
    Commit { hash: String },
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CliStatusResult {
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallResult {
    pub message: String,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum CommandStreamEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Error(String),
    Finish(String),
}

#[derive(Debug, Deserialize, Clone)]
pub struct IgnoreSettings {
    #[serde(rename = "respectGitignore")]
    pub respect_gitignore: bool,
    #[serde(rename = "customIgnorePatterns")]
    pub custom_ignore_patterns: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub path: String,
    pub relative_path: String,
    pub name: String,
    pub parent_dir: String,
    pub score: i32,
    pub is_directory: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHotspot {
    pub relative_path: String,
    pub path: String,
    pub commit_count: usize,
    pub lines_added: usize,
    pub lines_removed: usize,
    pub total_churn: usize,
    pub last_touched_days_ago: u64,
    pub boss_name: String,
    pub danger_score: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoChangePair {
    pub file_a: String,
    pub file_b: String,
    pub co_commits: usize,
    pub confidence: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoArchaeology {
    pub is_git_repo: bool,
    pub commits_scanned: usize,
    pub hotspots: Vec<FileHotspot>,
    pub co_change_pairs: Vec<CoChangePair>,
    pub forgotten_tombs: Vec<FileHotspot>,
}

impl Default for IgnoreSettings {
    fn default() -> Self {
        Self {
            respect_gitignore: true,
            custom_ignore_patterns: ".git\nnode_modules\ntarget\ndist\n.venv\n__pycache__".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpHeadlessResult {
    pub full_text: String,
    pub thought_text: String,
    pub stop_reason: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HarnessPackMode {
    #[default]
    #[serde(alias = "auto", alias = "auto-cast")]
    AutoCast,
    #[serde(alias = "naive", alias = "naive-full")]
    NaiveFull,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HarnessFileMode {
    Full,
    #[serde(rename = "excerpt")]
    Excerpt,
    Skeleton,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessFile {
    pub path: String,
    pub mode: HarnessFileMode,
    pub tokens: usize,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPackedFile {
    #[serde(flatten)]
    pub info: HarnessFile,
    pub content: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPackResult {
    pub files: Vec<HarnessPackedFile>,
    pub packed_tokens: usize,
    pub naive_full_tokens: usize,
    pub skeleton_tokens_saved: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyCheckResult {
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub elapsed_ms: u64,
    pub raw_output: String,
    pub compact_diagnostic: String,
}

pub const DEFAULT_TOKEN_BUDGET: usize = 12_000;
pub const DEFAULT_VERIFY_TIMEOUT: u64 = 90;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessRunRequest {
    #[serde(default)]
    pub run_id: String,
    pub root_path: String,
    pub prompt: String,
    #[serde(default, alias = "agent", alias = "agentConfig")]
    pub config: AcpAgentConfig,
    pub model_id: Option<String>,
    pub responses_url: Option<String>,
    pub reasoning_effort: Option<String>,
    pub api_key: Option<String>,
    pub extra_headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub settings: IgnoreSettings,
    #[serde(default)]
    pub pack_mode: HarnessPackMode,
    pub token_budget: Option<usize>,
    pub max_full: Option<usize>,
    pub max_skeleton: Option<usize>,
    pub max_turns: Option<usize>,
    pub verify_cmd: Option<String>,
    pub verify_timeout_secs: Option<u64>,
    #[serde(default = "default_auto_verify")]
    pub auto_verify: bool,
    #[serde(default)]
    pub keep_changes: bool,
    #[serde(default)]
    pub keep_failed: bool,
    /// Hybrid mode: shared Turn-0 pack plus a bounded inspect/edit/verify tool loop.
    #[serde(default)]
    pub hybrid: bool,
    #[serde(default)]
    pub terminal_mode: bool,
    #[serde(default)]
    pub max_tool_calls: Option<usize>,
    /// Optional repo-relative directory prefix restricting all edits (e.g. `"source"`).
    #[serde(default)]
    pub editable_root: Option<String>,
}

/// Normalize an optional repo-relative editable root by stripping leading/trailing `./` and `/`.
pub fn normalize_editable_root(raw: Option<&str>) -> Option<String> {
    let mut s = raw?.trim().replace('\\', "/");
    loop {
        let trimmed = s.trim_start_matches('/');
        let trimmed = trimmed.strip_prefix("./").unwrap_or(trimmed);
        let trimmed = trimmed.trim_end_matches('/');
        let trimmed = trimmed.strip_suffix("/.").unwrap_or(trimmed);
        if trimmed.len() == s.len() {
            break;
        }
        s = trimmed.to_owned();
    }
    if s.is_empty() || s == "." {
        None
    } else {
        Some(s)
    }
}

fn default_auto_verify() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type",
    content = "data"
)]
pub enum HarnessStreamEvent {
    Packing,
    Packed {
        files: Vec<HarnessFile>,
        prompt_tokens: usize,
        skeleton_tokens_saved: usize,
        pack_ms: u64,
    },
    Prompting {
        turn: usize,
        max_turns: usize,
    },
    Chunk(String),
    Thought(String),
    Applying {
        turn: usize,
    },
    Verifying {
        turn: usize,
        command: String,
    },
    Repairing {
        turn: usize,
        stage: String,
        diagnostic: String,
    },
    Done {
        verified: bool,
        turns: usize,
    },
    Failed(String),
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUsage {
    pub input_tokens: usize,
    pub cached_input_tokens: usize,
    pub cache_write_input_tokens: usize,
    pub output_tokens: usize,
    pub reasoning_output_tokens: usize,
    pub total_tokens: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessLlmCall {
    pub turn: usize,
    pub request_id: Option<String>,
    pub x_request_id: Option<String>,
    pub x_cpa_trace_id: Option<String>,
    pub response_id: Option<String>,
    pub model: Option<String>,
    pub service_tier: Option<String>,
    pub elapsed_ms: u64,
    pub usage: Option<HarnessUsage>,
    pub raw_usage: Option<serde_json::Value>,
    pub transport_retries: usize,
    pub retry_wait_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessRunResult {
    pub success: bool,
    pub verified: bool,
    pub apply_ok: bool,
    pub first_try_apply_ok: bool,
    pub turns: usize,
    pub prompt_tokens: usize,
    pub total_tokens: usize,
    pub usage: Option<HarnessUsage>,
    pub llm_calls: Vec<HarnessLlmCall>,
    pub llm_ms: u64,
    pub apply_ms: u64,
    pub naive_full_tokens: usize,
    pub skeleton_tokens_saved: usize,
    pub pack_ms: u64,
    pub verify_ms: u64,
    pub wall_ms: u64,
    pub verify_cmd: Option<String>,
    pub verify_output: Option<String>,
    pub final_markdown: String,
    pub operations: Vec<ChangeOperation>,
    pub error: Option<String>,
    pub tool_calls: usize,
    pub tool_schema_sha256: Option<String>,
    pub tool_events: Vec<HarnessToolEvent>,
    pub compaction_events: Vec<HarnessCompactionEvent>,
    pub edit_failures: usize,
    pub rollbacks: usize,
}

/// One model-emitted tool invocation, including rejected and over-budget calls.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessToolEvent {
    pub turn: usize,
    pub call_id: String,
    pub name: String,
    pub arguments: String,
    pub executed: bool,
    pub ok: bool,
    pub elapsed_ms: u64,
    pub output_chars: usize,
    pub output: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessCompactionEvent {
    pub turn: usize,
    pub before_chars: usize,
    pub after_chars: usize,
    pub compacted_items: usize,
}
