# Repo Wizard

Compare two coding agents’ patches, pick a version for each file, and review the result before applying it.

![Sample comparison. A keeps the event ID across deliveries. B adds the retry test.](docs/assets/banner.png)

Both fixes retry a webhook. Only A keeps the same key when the queue delivers it again. Try the sample from this checkout with Node 22+ and pnpm 10+. No agent required.

```sh
pnpm install
pnpm web:dev --open "?demo=1"
```

[Open sample](http://localhost:1420/?demo=1) · [Desktop releases](https://github.com/Fanzzzd/repo-wizard/releases) · [rw CLI](#rw-cli) · [简体中文](docs/README.zh-CN.md)

The sample link works while the dev server runs.

## Choose the implementation and the test

[Full comparison](docs/assets/compare.png) · Line 6 uses `event.id` in A and `crypto.randomUUID()` in B.

Use A for `deliver.js`. Use B for `deliver.test.js` because it checks both requests used the same key. Include the identical `retry.js`. Open **Review 3 files**. The sample simulates Apply and Revert in memory.

![Review compares the original random key with A’s event ID. All three files are pending.](docs/assets/review.png)

Review compares three pending files with a snapshot. No checks run. The test covers one retry. A separate replay test should call the worker twice with the same event.

## Use your repository

[Download desktop](https://github.com/Fanzzzd/repo-wizard/releases) or [build from source](CONTRIBUTING.md#local-development). Choose **Open repository → Task → Compare → Set up agents**.

Connect a trusted local agent through the Agent Client Protocol (ACP), for example `opencode acp`. After **Probe** succeeds, choose two distinct provider/model pairs. One provider can supply both models. **Run 2 agents** sends code to configured providers and may incur two charges.

**Paste responses** accepts complete files in fenced code blocks under relative-path headings. **Single agent → Generate patch** requests one proposal. **Related files** shows dependencies and files that change together.

## When files change

| Action                      | What happens                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Compare                     | Requests no ACP writes or terminal access. Local executables retain their OS permissions.                                       |
| Review                      | Snapshots target files. Apply or revert individually. Batch failures leave earlier writes in place. Finish releases the backup. |
| Single agent → Run & Verify | Selects context automatically and writes temporary edits. Checks can affect files and services elsewhere.                       |

Retest the combined files.

<details>
<summary>Review shortcuts</summary>

With review controls focused, `j`/`k` navigate, `a` applies, `r` reverts and `d` switches layouts. Disable letter shortcuts in Settings.

</details>

## rw CLI

Use the same Rust repository tooling from a terminal to inspect context or run a single task with a check.

Look for `rw-<tag>-<target>` on [Releases](https://github.com/Fanzzzd/repo-wizard/releases). Verify the adjacent `.sha256` and the enclosed `SHA256SUMS.txt`.

**Build from source**

```sh
cargo build --manifest-path src-tauri/Cargo.toml --locked --release --no-default-features --bin rw
```

Use `src-tauri/target/release/rw` (`rw.exe` on Windows) or add its directory to `PATH`.

**Offline checks**

```sh
rw doctor --json
rw pack "Where are review snapshots checked?" --repo . --budget 4800
```

**Live run**

Install and authenticate OpenCode. Use a trusted agent and check command. Providers may charge. `--dry-run` requests rollback of tracked edits. Commands still run and may leave lasting effects after temporary writes.

```sh
rw run "Add a regression test for review ordering" --repo . --verify "pnpm test:ui" --max-turns 2 --dry-run
```

See [`rw run --help` and broker modes](docs/BENCHMARKS.md#cli-modes). Use `--terminal-mode` only in a trusted container.

## CLI benchmark

We compared the frozen `rw v13` CLI in `--terminal-mode` with stock Codex on 76 paired tasks using `gpt-6.3-astra` at medium effort, one rollout per arm per task. They solved 62/76 and 60/76 respectively. The `rw` runs used 59.4% fewer total tokens, had 33.4% lower estimated cost at the stated API rates and had 27.0% lower p90 wall time. On the 30 held-out Python repositories with no overlap with development, both solved 22/30. Tokens fell 62.2% and estimated cost fell 34.4% on that subset.

Our scorer returned `TIE_INCONCLUSIVE`. The 95% interval for the all-task median latency ratio extended above the 0.90 ceiling. This author-run evaluation covers the CLI only. [Results, uncertainty and sensitivity checks](docs/BENCHMARKS.md).

## Development

Tauri v2, Rust, TypeScript, Effect UI and a lazy-loaded Monaco diff editor.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)
