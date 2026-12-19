## Summary

- What changed and why.

## Scope

- [ ] Frontend (`src/`)
- [ ] Rust backend / `rw` CLI (`src-tauri/`)
- [ ] Benchmarks (`bench/`)
- [ ] CI / Docs

## Verification

List exact commands run and results:

- [ ] `pnpm fmt:check`
- [ ] `pnpm check:web` / `pnpm test:ui`
- [ ] `cargo clippy --manifest-path src-tauri/Cargo.toml --locked --no-default-features --bin rw -- -D warnings`
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --bin rw`
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib`

## Risks / Rollback

Note any migration steps, compatibility impacts, or rollback notes.
