[Read in Chinese (中文)](./docs/CONTRIBUTING.zh-CN.md)

# Contributing to Repo Wizard

Contributions are welcome across the desktop app (`src/` + `src-tauri/`), the standalone `rw` Rust CLI (`src-tauri/src/bin/rw.rs`), the benchmark harness (`bench/`), and documentation (`docs/`).

## Prerequisites

- **Node.js 22+** and **pnpm 10+**
- **Rust stable** (`cargo`, `rustfmt`, `clippy`)
- **Python 3.11+** (only needed for offline `bench/` unit tests)
- **Platform WebView dependencies** (only needed for the Tauri desktop app; headless `rw` CLI builds with `--no-default-features` and requires no GUI libraries):
  - macOS: Xcode Command Line Tools
  - Linux (Ubuntu/Debian): `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`

## Local Development

```bash
# Install frontend dependencies
pnpm install

# Run the desktop app in development mode
pnpm dev

# Preview the web UI in a browser with interactive demo data (no Tauri required)
pnpm web:dev
# Open http://localhost:1420/?demo=1

# Build and run the standalone headless Rust CLI (no GUI dependencies)
cargo run --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw -- --help
```

## Verification Checklist

Run these checks before opening a pull request. CI runs the same set.

```bash
# Formatting (prettier and cargo fmt), typecheck, unit tests, production bundle
pnpm fmt:check
pnpm check:web
pnpm test:ui
pnpm web:build

# Layout and accessibility of the built sample (macOS, needs uv and Chrome)
uv run scripts/check_layout.py

# Headless rw: Clippy, binary tests, library tests
cargo clippy --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin rw -- -D warnings
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin rw
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib

# Desktop app: Clippy and a release compile (after pnpm web:build)
cargo clippy --release --locked --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --bin repo-wizard

# Offline benchmark harness unit tests (no Docker or API keys needed)
for s in coding_pilot swe_race swe_science terminal_bench; do python3 -B -m unittest discover -s bench/$s; done
```

## Architecture Map

- `src/app/`: Effect UI (`effect/ui`) single-state desktop interface (`Launchpad`, `Header`, `ThreadSidebar`, `TaskSheet`, `DiffReviewView`, `Sidebar`, `WorkspaceInspector`, `CommandPalette`, `Modals`, and the docked terminal under `terminal/`).
- `src-tauri/src/services/trial_*.rs`: the trial engine shared by the desktop app, `rw tui` and `rw run`. Run, refine, accept, undo and recovery (`trial_engine.rs`), trial copies, diff capture and import (`trial_diff.rs`), check detection, summary parsing and verdicts (`trial_check.rs`), folder locks (`trial_lock.rs`), process groups (`trial_process.rs`), text sanitizing (`trial_sanitize.rs`).
- `src-tauri/src/services/`: JSON-RPC 2.0 ACP client (`acp_service.rs`), check runner (`check_service.rs`), terminal sessions (`pty_service.rs`), bounded async Git (`git_service.rs`), Git archaeology (`archaeology_service.rs`). The frozen benchmark loop (`harness_service.rs`) and the Turn-0 packer (`context_graph_service.rs`) serve `rw pack` and the benchmark modes of `rw run`. Do not change them: the benchmark report depends on their bytes.
- `src-tauri/src/core/`: patch engine (`patch_engine.rs`), markdown/diff parser (`parser.rs`), 3-gram entropy scorer (`entropy_meter.rs`), guarded filesystem utilities (`fs_utils.rs`).
- `src-tauri/src/tui/`: `rw tui`, built with ratatui.
- `src-tauri/src/bin/rw.rs`: standalone headless CLI binary (`rw tui`, `rw run`, `rw undo`, `rw pack`, `rw doctor`, `rw bench`).
- `bench/`: Reproducible multi-tier benchmark suite (`coding_pilot`, `swe_race`, `swe_science`, `terminal_bench`).

## Commit Convention and PR Workflow

1. Fork the repository and branch from `next` (`git checkout -b feat/my-change origin/next`).
2. Follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
   - `feat:` minor release
   - `fix:` patch release
   - `docs:`, `refactor:`, `perf:`, `test:`, `chore:` non-release maintenance
   - Add `BREAKING CHANGE:` in the commit footer for major releases.
3. Open a pull request targeting `next` and include verification output in the PR description.

## Release Workflow (Maintainers)

In GitHub Actions, run **Release and Build** (`.github/workflows/release.yml`) manually with `workflow_dispatch` on `main`. A push or merge never starts a release.

1. Keep the default `dry_run=true`. For 2.0, verify that [semantic-release](https://github.com/semantic-release/semantic-release) reports a major release with tag `app-v2.0.0`. This run creates no commit, tag, or assets.
2. Run the workflow again on the same `main` commit with `dry_run=false`. Semantic-release updates the versions and `CHANGELOG.md`, creates the tag, and opens a draft GitHub release. The workflow uploads desktop installers and standalone `rw` archives with checksums for macOS (Apple silicon and Intel) and Linux.
3. Review the draft notes, downloads, checksums, and signed updater entries in `latest.json` for all three targets. Publish the draft only after verifying them.
