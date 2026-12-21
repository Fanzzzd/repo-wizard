---
id: IDEA-007
kind: idea
status: READY
hypothesis: "Fusing prompt-driven BM25 field scoring (path+symbols+body) with 1-hop Personalized PageRank skeleton expansion eliminates manual file hunting, and an interactive radial SVG Repo Constellation turns codebase dependency exploration into a visual, clickable context selector with live blast-radius telemetry."
red_team: "BM25 can match common terms across noisy files and radial layouts can crowd large monorepos. Counter-measure: cap full hits to top-4 + skeleton neighbors to top-4, cap Constellation to top-85 gravity-ranked nodes with click-to-select/shift-click-to-skeletonize and directory filtering."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml test_cast_incantation_and_constellation_on_repo_wizard
pass_rule: "Incantation prompt 'fuzzy patch confidence match strategy' returns patch_engine.rs in full_files and Constellation computes edges + hub blast radius cleanly"
kill_rule: Incantation returns 0 matches on obvious symbol queries or Constellation panics on empty/cyclic repos
est_min: 15
created_at: "2026-12-16T04:35:38Z"
updated_at: "2026-12-21T17:27:23Z"
---
# BM25+PageRank Prompt Incantation Auto-Select & Interactive Repo Constellation
