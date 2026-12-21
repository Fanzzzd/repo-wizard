---
id: IDEA-001
kind: idea
status: READY
hypothesis: Replacing exact-only SEARCH/REPLACE matching with a 4-tier matcher (exact -> whitespace/indent-normalized -> line-anchored fuzzy similarity >=0.85 -> standard unified diff) cuts LLM patch-apply failures while preserving fail-closed safety on ambiguous matches.
red_team: "Overly permissive fuzzy matching can silently patch the wrong duplicate function or corrupt syntax. Counter-measure: require >=0.85 line similarity, unique best match margin >=0.08 over second-best window, and surface MatchMethod + confidence badge in Review UI."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml parser_and_patch
pass_rule: "100% pass on exact, indent-shifted, minor-typo fuzzy, unified-diff, and ambiguous-reject test suite"
kill_rule: Any false-positive patch applied on ambiguous duplicate-block fixtures
est_min: 15
created_at: "2026-12-16T04:13:12Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Resilient Multi-Tier Patch Engine & Unified Diff Support
