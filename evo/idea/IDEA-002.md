---
id: IDEA-002
kind: idea
status: READY
hypothesis: Building a fast Rust static import/symbol graph with Personalized PageRank over the repo lets users 1-click summon 1-hop/2-hop dependencies and toggle Skeleton Mode (signatures/types only) on background files to cut context tokens >=55% without losing API surface.
red_team: "Regex/heuristic symbol extraction misses dynamic imports and macros, and over-aggressive skeletonization could strip crucial constants or enums. Counter-measure: keep full content for focus files, preserve exported types/interfaces/struct fields/function signatures, and let users toggle Full vs Skeleton per file."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml context_graph
pass_rule: PageRank surfaces direct imports/callers top-5 on repo-wizard itself AND skeletonizer reduces tokens >=50% on sample TS/Rust/Py files while preserving all pub/export signatures
kill_rule: Graph scan exceeds 1500ms on 1000-file repo or skeletonizer drops exported signatures
est_min: 20
created_at: "2026-12-16T04:13:12Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Dependency Graph Auto-Summon & Structural Skeleton Compression
