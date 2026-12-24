---
id: IDEA-009
kind: idea
status: READY
hypothesis: "Mining recent git log commits in Rust for co-change pairs P(B|A) and churn hotspots surfaces hidden architectural coupling that static import graphs miss, powering both Constellation Ghost Beams and actionable Raid Party context selection."
red_team: "Shallow git clones or non-git directories have little/no history, and huge merge commits create noisy all-to-all pairs. Counter-measure: skip commits touching >20 files, cap scan to last 200 commits, and gracefully return empty history for non-git repos."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml archaeology_service
pass_rule: "Parses git numstat cleanly, filters >20-file mega-commits, ranks real co-change pairs and churn hotspots on repo-wizard itself in <300ms"
kill_rule: Panics on non-git dir or includes mega-commit noise
est_min: 15
created_at: "2026-12-16T06:51:00Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Git Archaeology Temporal Co-Change Coupling & Hotspot Boss Detection
