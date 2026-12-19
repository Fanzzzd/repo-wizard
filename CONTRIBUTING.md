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
  - Windows: WebView2 and Visual Studio C++ Build Tools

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

Run these checks before opening a pull request:

```bash
# Frontend formatting, typecheck, unit tests, and production bundle
pnpm fmt:check
pnpm check:web
pnpm test:ui
pnpm web:build

# Rust formatting, Clippy, headless rw CLI tests, and library tests
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --release --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw
cargo test --manifest-path src-tauri/Cargo.toml --release --lib

# Offline benchmark harness unit tests (no Docker or API keys needed)
python3 -B -m unittest discover -s bench/coding_pilot -p "test_*.py"
python3 -B -m unittest discover -s bench/swe_race -p "test_*.py"
python3 -B -m unittest discover -s bench/swe_science -p "test_*.py"
python3 -B -m unittest discover -s bench/terminal_bench -p "test_*.py"
```

## Architecture Map

- `src/app/`: Pure Effect UI (`effect/ui`) single-state Observatory desktop interface (`Header`, `Sidebar`, `Launchpad`, `WorkspaceInspector`, `DiffReviewView`, `PatchArenaView`, `ConstellationView`, `TarotView`, `CommandPalette`, `Modals`).
- `src-tauri/src/core/`: 4-tier patch engine (`patch_engine.rs`), markdown/diff parser (`parser.rs`), leave-one-out 3-gram entropy scorer (`entropy_meter.rs`), guarded filesystem utilities (`fs_utils.rs`).
- `src-tauri/src/services/`: Context graph & Turn-0 packer (`context_graph_service.rs`), closed-loop coding harness (`harness_service.rs`), native JSON-RPC 2.0 ACP client (`acp_service.rs`), Git archaeology (`archaeology_service.rs`), bounded async Git (`git_service.rs`), review & backup engine (`review_service.rs`).
- `src-tauri/src/bin/rw.rs`: Standalone headless CLI binary (`rw run`, `rw pack`, `rw doctor`, `rw bench`).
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

Releases are automated via `.github/workflows/release.yml` and [semantic-release](https://github.com/semantic-release/semantic-release):

1. Merges to `next` create draft pre-releases (`app-vX.Y.Z-next.N`).
2. Merges from `next` into `main` bump versions (`package.json`, `Cargo.toml`, `tauri.conf.json`), update `CHANGELOG.md`, tag `app-vX.Y.Z`, build Tauri desktop installers + standalone `rw` CLI archives with `SHA256SUMS.txt` across macOS, Linux, and Windows, and attach all artifacts to a draft GitHub Release for maintainer sign-off.
