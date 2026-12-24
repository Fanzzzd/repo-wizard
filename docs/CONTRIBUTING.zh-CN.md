[Read in English](../CONTRIBUTING.md)

# 为 Repo Wizard 做出贡献

欢迎针对桌面端界面 (`src/`)、Rust 后端与独立 `rw` 命令行 (`src-tauri/`)、评测框架 (`bench/`) 以及文档 (`docs/`) 提交 Issue 和 Pull Request。

## 环境要求

- **Node.js 22+** 与 **pnpm 10+**
- **Rust stable** (`cargo`, `rustfmt`, `clippy`)
- **Python 3.11+** (仅运行离线 `bench/` 单元测试时需要)
- **系统 WebView 依赖** (仅构建 Tauri 桌面端时需要；使用 `--no-default-features` 构建无界面 `rw` CLI 无需 GUI 依赖)：
  - macOS：Xcode Command Line Tools
  - Linux (Ubuntu/Debian)：`libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`

## 本地开发

```bash
# 安装前端依赖
pnpm install

# 启动 Tauri 桌面端开发模式
pnpm dev

# 在普通浏览器中预览交互式 Demo (无需启动 Tauri)
pnpm web:dev
# 浏览器打开 http://localhost:1420/?demo=1

# 构建并运行无桌面依赖的独立 rw CLI
cargo run --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw -- --help
```

## 提交前自检

发起 PR 前请确认以下检查全部通过。CI 跑的是同一组命令。

```bash
# 格式 (prettier 与 cargo fmt)、类型检查、单测与生产构建
pnpm fmt:check
pnpm check:web
pnpm test:ui
pnpm web:build

# 对构建出的示例做布局与无障碍检查 (macOS，需要 uv 和 Chrome)
uv run scripts/check_layout.py

# 无界面 rw：Clippy、二进制单测、库单测
cargo clippy --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin rw -- -D warnings
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --bin rw
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --no-default-features --lib

# 桌面端：Clippy 与 release 编译 (先跑 pnpm web:build)
cargo clippy --release --locked --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --bin repo-wizard

# 离线评测框架单元测试 (无需 Docker 或 API 密钥)
for s in coding_pilot swe_race swe_science terminal_bench; do python3 -B -m unittest discover -s bench/$s; done
```

## 目录结构

- `src/app/`：基于 Effect UI (`effect/ui`) 的单状态桌面端界面 (`Launchpad`、`Header`、`ThreadSidebar`、`TaskSheet`、`DiffReviewView`、`Sidebar`、`WorkspaceInspector`、`CommandPalette`、`Modals`，以及 `terminal/` 下的停靠终端)。
- `src-tauri/src/services/trial_*.rs`：桌面应用、`rw tui` 和 `rw run` 共用的试跑引擎。运行、追加要求、收下、撤销与恢复 (`trial_engine.rs`)，试跑副本、diff 采集与导入 (`trial_diff.rs`)，检查命令识别、摘要解析与结论 (`trial_check.rs`)，目录锁 (`trial_lock.rs`)，进程组 (`trial_process.rs`)，文本清洗 (`trial_sanitize.rs`)。
- `src-tauri/src/services/`：JSON-RPC 2.0 ACP 客户端 (`acp_service.rs`)、检查执行 (`check_service.rs`)、终端会话 (`pty_service.rs`)、有界异步 Git 调用 (`git_service.rs`)、Git 历史考古 (`archaeology_service.rs`)。冻结的评测流程 (`harness_service.rs`) 和 Turn-0 打包器 (`context_graph_service.rs`) 只服务于 `rw pack` 和 `rw run` 的评测模式。请不要改动它们，评测报告依赖这两个文件的字节。
- `src-tauri/src/core/`：补丁引擎 (`patch_engine.rs`)、Markdown/Diff 解析器 (`parser.rs`)、3-gram 交叉熵评分 (`entropy_meter.rs`)、受保护的文件读写 (`fs_utils.rs`)。
- `src-tauri/src/tui/`：`rw tui`，用 ratatui 实现。
- `src-tauri/src/bin/rw.rs`：独立无界面命令行入口 (`rw tui`、`rw run`、`rw undo`、`rw pack`、`rw doctor`、`rw bench`)。
- `bench/`：可复现的多层评测套件 (`coding_pilot`、`swe_race`、`swe_science`、`terminal_bench`)。

## 分支与提交规范

1. Fork 仓库并从 `next` 拉出开发分支 (`git checkout -b feat/my-change origin/next`)。
2. 遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/) 规范：
   - `feat:` 触发次版本更新
   - `fix:` 触发修订版本更新
   - `docs:`、`refactor:`、`perf:`、`test:`、`chore:` 用于非功能变更
   - 破坏性改动在提交页脚添加 `BREAKING CHANGE:` 触发主版本更新
3. 向 `next` 发起 Pull Request，并附上本地测试结果。

## 发布流程 (维护者)

在 GitHub Actions 中选择 **Release and Build** (`.github/workflows/release.yml`)，通过 `workflow_dispatch` 在 `main` 上手动运行。推送和合并都不会触发发布。

1. 保留默认值 `dry_run=true`。发布 2.0 时，确认 [semantic-release](https://github.com/semantic-release/semantic-release) 判定为主版本更新，标签为 `app-v2.0.0`。这一步不会创建提交、标签或构建产物。
2. 在 `main` 的同一提交上再次运行，设置 `dry_run=false`。semantic-release 更新版本号和 `CHANGELOG.md`，打上标签并创建 GitHub 发布草稿。工作流为 macOS (Apple 芯片和 Intel) 和 Linux 构建并上传桌面安装包、独立 `rw` 压缩包及校验文件。
3. 维护者核对草稿中的更新说明、下载文件、校验值，以及 `latest.json` 中三个目标平台的更新地址和签名，确认无误后再发布草稿。
