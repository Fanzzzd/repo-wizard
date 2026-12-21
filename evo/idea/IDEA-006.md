---
id: IDEA-006
kind: idea
status: READY
hypothesis: "Canonical comment/whitespace-normalized hashing (Agentless L-006) collapses equivalent multi-model patches into Consensus clusters in the Arena, and an Adaptive Edit-Format Advisor (AdaEdit L-005) recommends diff/unified for >120 LOC files."
red_team: "Naive whitespace stripping alters indentation-sensitive languages like Python/YAML. Counter-measure: preserve leading indentation for py/yaml and never alter applied bytes on disk."
dedup: [none]
falsify_s0: cargo test --manifest-path src-tauri/Cargo.toml canonical_hash
pass_rule: Identical TS/Rust patches with different comments produce equal canonicalHash while Python indent changes produce distinct hashes
kill_rule: Canonicalization alters applied disk content or collapses semantically different Python blocks
est_min: 15
created_at: "2026-12-16T04:18:30Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Canonical Patch Consensus Diffing & Adaptive Edit-Format Advisor

> "We first normalize each patch to ignore surface-level differences (e.g., extra spaces, newlines, and comments), and then select the patch with the highest number of occurrences." (Xia et al., Agentless, arXiv:2407.01489, L-006)
> "AdaEdit paired with structure-aware diff formats consistently matches the accuracy of full-code generation, while reducing both latency and cost by over 30% on long-code editing tasks." (Cheng et al., arXiv:2604.27296, L-005)

## Transferable Mechanism
1. **Canonical Semantic Consensus Engine (`src-tauri/src/core/` + Multi-Model Arena)**: Before comparing candidate patches from 2+ models in the Patch Arena (`IDEA-004`), run a deterministic Rust canonicalizer (strip line/block comments, normalize indentation/line-endings/trailing whitespace) and hash each resulting file. Collapse stylistically different but semantically identical patches into a `Consensus (N/N Agree)` cluster so the human reviewer only inspects true semantic disagreement hunks.
2. **Adaptive Edit-Format Advisor (`src/lib/prompt_builder.ts` + `PromptComposer.tsx`)**: Inspect selected file line counts and file count before copying the prompt; recommend `SEARCH/REPLACE` / `udiff` when files exceed 120 LOC (cutting output latency/cost >30%) and `WHOLE` rewrite when editing short/greenfield files (<60 LOC) where diff framing adds overhead.

## Initial Risk & Dedup Note
- **Dedup**: Extends `IDEA-001` and `IDEA-004` with orthogonal capabilities (semantic equivalence clustering + pre-prompt format routing); obeys `P-001` because canonicalization is strictly for comparison/grouping and never alters applied disk bytes.
- **Sharpest failure mode**: Naive comment/whitespace stripping changes semantics in indentation-sensitive languages (Python/YAML) or doc-driven macros. Counter-measure: use language-aware canonicalization (preserve leading indent for Python/YAML; never overwrite raw patch text on apply).
