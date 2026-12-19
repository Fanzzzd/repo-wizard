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
  - Windows：WebView2 与 Visual Studio C++ Build Tools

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

发起 PR 前请确认以下检查全部通过：

```bash
# 前端格式、类型检查、单测与生产构建
pnpm fmt:check
pnpm check:web
pnpm test:ui
pnpm web:build

# Rust 格式、Clippy、独立 rw 单测与全量库单测
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --release --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --release --no-default-features --bin rw
cargo test --manifest-path src-tauri/Cargo.toml --release --lib

# 离线评测框架单元测试 (无需 Docker 或 API 密钥)
python3 -B -m unittest discover -s bench/coding_pilot -p "test_*.py"
python3 -B -m unittest discover -s bench/swe_race -p "test_*.py"
python3 -B -m unittest discover -s bench/swe_science -p "test_*.py"
python3 -B -m unittest discover -s bench/terminal_bench -p "test_*.py"
```

## 目录结构

- `src/app/`：基于 Effect UI (`effect/ui`) 的单状态桌面端界面 (`Header`、`Sidebar`、`Launchpad`、`WorkspaceInspector`、`DiffReviewView`、`PatchArenaView`、`ConstellationView`、`TarotView`、`CommandPalette`、`Modals`)。
- `src-tauri/src/core/`：4 级容错补丁引擎 (`patch_engine.rs`)、Markdown/Diff 解析器 (`parser.rs`)、本地 3-gram 留一法交叉熵评分 (`entropy_meter.rs`)、并发受保护文件读写 (`fs_utils.rs`)。
- `src-tauri/src/services/`：代码上下文图与 Turn-0 打包器 (`context_graph_service.rs`)、闭环编码 Harness (`harness_service.rs`)、原生 JSON-RPC 2.0 ACP 客户端 (`acp_service.rs`)、Git 历史考古 (`archaeology_service.rs`)、有界异步 Git 调用 (`git_service.rs`)、原子审查与备份引擎 (`review_service.rs`)。
- `src-tauri/src/bin/rw.rs`：独立无界面命令行入口 (`rw run`、`rw pack`、`rw doctor`、`rw bench`)。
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

发布由 `.github/workflows/release.yml` 与 [semantic-release](https://github.com/semantic-release/semantic-release) 自动驱动：

1. 合并到 `next` 会生成草稿预发布 (`app-vX.Y.Z-next.N`)。
2. 从 `next` 合并到 `main` 会同步更新版本号 (`package.json`、`Cargo.toml`、`tauri.conf.json`) 与 `CHANGELOG.md`，打上 `app-vX.Y.Z` 标签，并行构建 macOS / Linux / Windows 桌面安装包与独立 `rw` CLI 压缩包及 `SHA256SUMS.txt`，上传至 GitHub Draft Release 待人工核验后公开。
