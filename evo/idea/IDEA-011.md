---
id: IDEA-011
kind: idea
status: READY
hypothesis: "Adding 1-click Spellbook Recipes in Compose, zero-asset Web Audio synthesized chimes (toggleable SFX ON/OFF), and a Review Apply Combo counter makes human-in-the-loop AI code review feel tactile, fast, and genuinely joyful."
red_team: "Unsolicited sound effects annoy developers in quiet environments and toast spam obscures Monaco editors. Counter-measure: keep SFX subtle/soft-gained with a 1-click Header SFX toggle and cap toasts to 1 non-blocking corner pill."
dedup: [none]
falsify_s0: "pnpm check:web && pnpm web:build"
pass_rule: Spellbook auto-configures prompt+mode+format cleanly; Web Audio handles locked AudioContext gracefully without throwing; Combo increments on sequential applies
kill_rule: AudioContext throws uncaught errors in headless/locked webviews
est_min: 15
created_at: "2026-12-16T06:51:00Z"
updated_at: "2026-12-21T17:27:24Z"
---
# Arcane Spellbook Recipes, Procedural Web Audio SFX & Review Combo System
