---
id: IDEA-005
kind: idea
status: READY
hypothesis: "Sorting Review ChangeList by Risk-First (fuzzy penalty + churn + local 3-gram cross-entropy surprisal) and surfacing zero-LLM Entropy Curse badges catches alien/hallucinated AI edits before reviewer fatigue sets in (Fregnan 2022, Ray 2016)."
red_team: "Brand-new files naturally have higher n-gram surprisal on first introduction. Counter-measure: damp z-score by 0.6x for CREATE files, expose raw bits + baseline bits, and keep A-Z sort toggle."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml entropy_meter
pass_rule: Alien hallucinated lines score strictly higher bits than idiomatic lines and compute in <50ms
kill_rule: Entropy scoring crashes on empty/UTF-8 files or slows review start >250ms
est_min: 15
created_at: "2026-12-16T04:18:29Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Anti-Fatigue Risk-First Review Queue & Local Entropy Curse Meter

> "For the other [defect], participants have 64% lower odds to identify it when its file is last as opposed to first." (Fregnan et al., ESEC/FSE 2022, L-007)
> "We find that code with bugs tends to be more entropic (i.e., unnatural), becoming less so as bugs are fixed." (Ray et al., ICSE 2016, L-008)

## Transferable Mechanism
1. **Risk-First Review Queue (`src/components/review/ChangeList.tsx`)**: Replace alphabetical file sorting in Review mode with a toggleable **Risk-First** order weighted by: (a) non-exact fuzzy patch confidence penalty (`LVR-001`), (b) dependency fan-in blast radius from the repo graph, and (c) hunk surprisal score, so peak reviewer attention hits the riskiest AI edits first.
2. **Zero-LLM Local Entropy "Curse Meter" (`src-tauri/src/core/` + `src/components/editor/DiffEditor.tsx`)**: Train a millisecond-speed local token 3-gram/4-gram language model on the open workspace in Rust and compute per-hunk cross-entropy z-scores (`H = -log2 P(t_i | context)`) on newly added AI lines. Surface high-surprisal ("statistically alien") hunks as gutter badges with optional humorous wizard diagnostics ("Arcane Anomaly: +3.2 bits surprisal — hallucinated helper?") while keeping exact numeric metrics visible.

## Initial Risk & Dedup Note
- **Dedup**: Distinct from `IDEA-001..004` (which cover patching, context graph, prompt optimization, and multi-model arena); zero conflict with `P-001` because this is read-only review triage, not silent auto-patching.
- **Sharpest failure mode**: Brand-new legitimate APIs or newly added files naturally have higher n-gram surprisal on first introduction. Counter-measure: compute surprisal relative to file-extension token priors, exempt `CREATE` new files from high-severity alerts, and always expose raw entropy + A-Z sort toggle.
