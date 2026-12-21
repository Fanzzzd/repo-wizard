---
id: IDEA-004
kind: idea
status: READY
hypothesis: "Letting users paste responses from 2+ LLMs side-by-side in an Arena, scoring each patch set on parse/match confidence, file churn, and cleanliness, and allowing per-file winner cherry-picking fulfills Repo Wizard's multi-model promise in one review flow."
red_team: "Managing multiple candidate patch sets can complicate backup/revert state if applied mid-comparison. Counter-measure: keep Arena evaluation pure/in-memory until user clicks Launch Merged Review, which feeds the winning file operations into the existing atomic backup review session."
dedup: [none]
falsify_s0: "pnpm check:web && pnpm web:build"
pass_rule: "Arena parses >=2 model responses independently, displays comparison stats & verdicts, and merges cherry-picked files cleanly into ReviewSession"
kill_rule: Arena state mutates files on disk before explicit Apply in ReviewSession
est_min: 25
created_at: "2026-12-16T04:13:12Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Multi-Model Patch Arena (Wizard Duel) with Cross-Model Cherry-Picking
