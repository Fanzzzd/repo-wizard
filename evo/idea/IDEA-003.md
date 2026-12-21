---
id: IDEA-003
kind: idea
status: READY
hypothesis: "Replacing length/4 with a code+CJK-aware token estimator, warning on lockfiles/minified bloat, and offering 1-click U-shaped Lost-in-the-Middle file ordering (focus files at prompt boundaries, skeletons in middle) improves prompt quality and makes context budgeting tangible and fun."
red_team: "Heuristic tokenizers still differ +-10% from model-specific BPE, and humorous wizard quips could annoy users wanting a serious tool. Counter-measure: label estimates clearly, calibrate against real code/CJK token ratios, and provide a 1-click Arcane Quips toggle."
dedup: [none]
falsify_s0: "pnpm check:web && node scripts/verify_prompt_optimizer.mjs"
pass_rule: "Token estimator within 12% of BPE on code/CJK fixtures, lockfile warnings trigger cleanly, U-shaped ordering places highest-priority files at start and end"
kill_rule: U-shaped ordering drops any selected file or duplicates content
est_min: 15
created_at: "2026-12-16T04:13:12Z"
updated_at: "2026-12-21T17:27:23Z"
---
# Lost-in-the-Middle Context Optimizer & Token Cauldron Telemetry
