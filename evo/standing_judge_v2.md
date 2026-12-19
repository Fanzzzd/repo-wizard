# Standing Judge v2 — 100-Point Viral Breakout Rubric (Repo Wizard Gen-3: Effect UI + ACP)

**Role**: Ruthless, adversarial Staff Product Designer + Principal Systems Engineer + Viral OSS Launch Judge (Hacker News / GitHub Trending / Linear-Raycast-Zed bar).
**Scoring Philosophy**:
- **Anti-Inflation Rule**: 70–79 = solid working utility; 80–89 = polished indie dev tool; 90–94 = standout craft worth starring; **95–100 = undeniable breakout viral product** (developers screenshot & share within 10 seconds, zero visual schizophrenia, zero dead UX, zero mathematical or runtime bugs).
- **Hard Auto-Caps**: If ANY auto-cap trigger fires in a dimension, that dimension CANNOT score above the stated cap regardless of other strengths.
- **No Unverified Credit**: Every point MUST cite concrete file/line paths, live virtual-display screenshots, or command outputs from the current build.

---

## Dimensions & Hard Auto-Caps (100 Points Total)

### D1. 10-Second Viral Hook & Unified Visual Craft (15 pts)
- **What earns 14–15/15**:
  - Instant "wait, what IS this?!" visual magnetism on the first frame — looks like Linear / Raycast / Zed / Arc had a baby with an astronomical observatory, NOT a white Tailwind CRUD template.
  - **Unified Design System**: Cohesive dark-first Obsidian/EffectCN palette with seamless Light/Dark + multi-theme parity (`effectcn` themes), dynamically synced Monaco editor theme (`vs-dark` / `vs`), crisp surface elevation hierarchy, refined typography, zero harsh white-sidebar-vs-black-canvas clash.
  - **Calm, Iconic Header**: <= 5 clean primary chrome clusters (Workspace, Primary Mode Switcher, Live ACP status pill, `⌘K` Command Palette pill, compact Utilities/Theme menu). No 10-pill rainbow soup.
- **Hard Auto-Caps**:
  - Harsh light/dark visual clash between sidebar/inspector and main canvas -> **max 8/15**.
  - More than 6 competing colored pills/badges in the top header -> **max 9/15**.
  - Blank or generic text-only empty state on opening a workspace -> **max 7/15**.

### D2. Native `effect/ui` (Effect 4.2) + `effectcn` Architecture Craft (15 pts)
- **What earns 14–15/15**:
  - App UI runs natively on `effect/ui` (`effect@4.2+` — `Html.component`, `UiSchema.TaggedEnum`, `Command.make`, `Subscription`, `Provider`, `effect/ui/kit`) + `@effectcn/*` Tailwind v4 components & CSS theme tokens.
  - **Zero React / Zustand runtime** powering the live app shell (`react`, `react-dom`, `zustand` removed from runtime entrypoint; Monaco mounted via clean imperative Web Component / DOM bridge synced to Effect UI props & theme).
  - Clean Effect-typed Tauri `invoke` + `Channel` streaming wrapped in `Effect` / `Stream` / `Command` with deterministic cancellation and zero race conditions.
  - Toggleable **Effect UI DevTools** (or native Message/State Inspector) available for developers & agents.
- **Hard Auto-Caps**:
  - App shell still boots `ReactDOM.createRoot` -> **max 4/15**.
  - Fake "effectcn look" without real `effect/ui` + `effect/ui/kit` + `@effectcn/*` -> **max 5/15**.

### D3. Zero-Friction Power-User UX & Information Architecture (15 pts)
- **What earns 14–15/15**:
  - **Global Command Palette (`⌘K`)**: Keyboard-navigable (`↑/↓/Enter/Esc`) fuzzy command & file launcher covering: open/select files, jump views (`Workspace / Constellation / Tarot / Arena`), run Spellbook recipes, trigger `Auto-Cast Context`, switch EffectCN theme / Dark-Light mode, toggle Quips/SFX, probe/switch ACP model, launch Wizard Duel.
  - **Above-the-Fold Prompt Mastery**: At `1240x780`, the primary instruction input, selected context summary, active ACP provider/model, and primary **Cast (`⌘↵`)** CTA are ALL visible above the fold without scrolling. Secondary chrome (`Edit Format`, `Meta Prompts`, `Legacy Clipboard`) uses progressive disclosure (popovers/drawers/collapsibles).
  - Keyboard shortcuts (`⌘K`, `⌘↵`, `Esc`) genuinely work end-to-end on the live desktop app.
- **Hard Auto-Caps**:
  - No working `⌘K` Command Palette -> **max 8/15**.
  - Primary Cast CTA pushed below the fold or overlapping another control at `1240x780` -> **max 8/15**.

### D4. Breakout Viral Features: Streaming Duel Theater + A-vs-B Diff + Shareable Repo Poster (15 pts)
- **What earns 14–15/15**:
  - **Live Streaming Patch Theater**: During ACP single cast or concurrent Wizard Duel, users see real-time streaming output preview, elapsed clock, and live character/line progression (not stuck on `0 chars`).
  - **Head-to-Head Model Disagreement Comparator ("Compare A vs B")**: When Patch Arena detects semantic disagreement between 2 models on a file, a 1-click **Compare A vs B** mode renders a side-by-side Monaco Diff directly comparing Model A's proposed file against Model B's proposed file before cherry-picking the winner.
  - **1-Click Viral Export ("Share Repo Destiny / Constellation Card")**: Exports a self-contained, crisp SVG or high-res PNG poster (Repo Tarot 3-card spread OR Constellation map with real repo name, Boss, Hub, churn & watermark) verified cleanly saved/generated, designed to look irresistible on X / GitHub README / Slack.
- **Hard Auto-Caps**:
  - Missing **Compare A vs B** Monaco diff for Arena disagreements -> **max 9/15**.
  - Missing verified 1-click **Export Shareable Poster** -> **max 10/15**.

### D5. SOTA Research Depth & Mathematical Integrity (10 pts)
- **What earns 9–10/15 -> 9–10/10**:
  - All 9 EvoKit leads (`L-001`..`L-009`) + `P-01` + `D-01` genuinely active and verifiable:
    - BM25+PageRank `Auto-Cast Context` & `Summon Deps`, Structural Skeletons (`L-003`), U-Order (`L-002`), AdaEdit format advisor (`L-005`), 4-tier Fail-Closed Patcher (`L-004`, `P-01`), Agentless Canonical Consensus (`L-006`), Risk-First Review (`L-007`), Exact LOO Witten-Bell 3-gram Curse Meter (`L-008`, zero false positives on idiomatic guards/comments), Source-Filtered Git Archaeology (`L-009`).
- **Hard Auto-Caps**:
  - Any SOTA engine broken, disconnected, or regressing to false positives -> **max 6/10**.

### D6. Real-World 6-Journey Live Dogfooding Gauntlet (15 pts)
- **What earns 14–15/15** (MUST be evidenced by fresh live screenshots on the FINAL build):
  1. **Cold Boot + Theme Parity**: Hero workspace opens cleanly, `OpenCode ACP` auto-probed with 0 errors, Dark default + Light mode toggle BOTH crisp with Monaco theme synced.
  2. **`⌘K` Keyboard Flow**: Command Palette opens live, filters, triggers file open / Auto-Cast Context (`Full + Skeleton` savings visible).
  3. **Constellation Mastery**: Gravity + Hotspots & Ghosts lenses with zero star-on-label collisions, disambiguated basenames, magenta Co-Change Ghost Beams, interactive selection & `Summon Accomplices`.
  4. **Repo Tarot + Viral Poster Export**: Real source-only cards, Shuffle + 1-click Cast priming context & prompt, AND verified exported shareable SVG/PNG poster artifact inspected visually.
  5. **Full Live ACP Duel -> A-vs-B Diff -> Risk-First Review -> Safe Disk Verification**: Real concurrent 2-model ACP Duel (`Big Pickle` vs `DeepSeek V4.1 Flash`), live A-vs-B disagreement diff view, Risk-First Diff Review with calm LOO Curse Meter, read-only staging guard (`writeTextFile: false`), zero unrequested disk dirt.
  6. **Responsive Resize Gauntlet**: Live screenshots at BOTH compact laptop (`1080x700`) AND wide desktop (`1440x900`) proving zero clipping, zero overlap, zero broken truncation.
- **Hard Auto-Caps**:
  - Missing live screenshot proof for ANY of the 6 journeys -> **-3 pts per missing journey**.
  - Any text clipping, overlapping controls, or dead click visible in screenshots -> **max 10/15**.

### D7. Tactile Micro-Interactions, Keyboard Flow & Delight (10 pts)
- **What earns 9–10/10**:
  - Smooth transitions, subtle spotlight/focus polish, `effectcn` Toast feedback, opt-in Web Audio SFX, Review Combo streak, 1-click `Quips` (Arcane Lore vs Serious Diagnostic Mode), crisp hover inspection cards on Constellation/Tarot/Arena, zero jank or double-click bugs.

### D8. Engineering Hygiene, Strict Typing & Zero-Defect Build (5 pts)
- **What earns 5/5**:
  - `cargo test --manifest-path src-tauri/Cargo.toml` (all pass, 0 failed)
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` (0 warnings)
  - `pnpm check:web` (`tsc --noEmit` with `exactOptionalPropertyTypes: true`, 0 errors)
  - `pnpm web:build` (clean production build, 0 errors)
  - `effect/ui` Play/Story component test suite passing (`pnpm test:ui`)
  - `evo check --strict` PASS (`broken=0 conflicts=0`)
- **Hard Auto-Caps**:
  - Any failing test, clippy warning, TS error, or broken build -> **max 2/5**.

---

## Verdict Thresholds
- **< 85 / 100**: REJECT — major architectural or visual gaps remain.
- **85 – 94 / 100**: ITERATE — strong, but not yet a viral breakout; fix every listed MUST-FIX item.
- **95 – 100 / 100**: **BREAKOUT SHIP-READY** — earns the viral release bar.
