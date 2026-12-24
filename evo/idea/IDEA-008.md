---
id: IDEA-008
kind: idea
status: READY
hypothesis: "Embedding a pure-Rust JSON-RPC 2.0 over stdio ACP Client in src-tauri lets Repo Wizard dynamically discover local ACP agents/models (opencode acp, claude-agent-acp, codex-acp, gemini, custom) and stream responses directly into Compose and concurrently into the Multi-Model Patch Arena without copy-paste or Node sidecars, while enforcing read-only staging (writeTextFile=false) so all disk edits remain human-reviewed."
red_team: "Autonomous ACP agents may attempt tool calls/file writes or hang on session/request_permission prompts; subprocesses can leak if cancelled. Counter-measure: advertise fs.writeTextFile=false and terminal=false, safely serve workspace-scoped fs/read_text_file, deterministically cancel/reject write permission requests, and track active Child handles in a registry with kill_on_drop + explicit acp_cancel_run."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml acp_service
pass_rule: "Mock ACP stdio agent passes initialize, session/new model discovery, session/set_config_option, streaming agent_message_chunk, workspace-scoped fs/read_text_file, blocked write permission, and cancellation tests; live opencode acp probe returns agentInfo + models"
kill_rule: Any ACP agent writes to workspace disk directly or leaves orphaned subprocesses after cancel
est_min: 25
created_at: "2026-12-16T04:50:30Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Native Rust ACP (Agent Client Protocol) Client for Direct Compose & Live Multi-Model Patch Arena
