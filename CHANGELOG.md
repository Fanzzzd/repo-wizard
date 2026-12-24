# [2.0.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.8.1...app-v2.0.0) (2026-12-24)


### Bug Fixes

*  changee workflow input from `release_id` to `tag_name` and update usage. ([5259703](https://github.com/Fanzzzd/repo-wizard/commit/5259703300acc7ed02dc50bc5778c766f9819965))
* **acp:** require folder trust and isolate model discovery probes ([9be84e4](https://github.com/Fanzzzd/repo-wizard/commit/9be84e4775df4298aaf960a56bb8ea55c9dc3da1))
* Add `actions/checkout@v4` back to release-please workflow. ([9ee6b5b](https://github.com/Fanzzzd/repo-wizard/commit/9ee6b5b4ab3f9eaf3246168b15b6c122f161492f))
* **assets:** enforce truecolor TUI snapshot regardless of NO_COLOR ([23d0c44](https://github.com/Fanzzzd/repo-wizard/commit/23d0c445ed8c6a67c618b7be9d831df5a8789070))
* **backend:** harden rw CLI, async git, watcher, search, PTY, and CI release pipeline ([24388ab](https://github.com/Fanzzzd/repo-wizard/commit/24388abc4dd7dd0966d4d0b28790c5abace4d3b4))
* **build:** embed the web bundle in default desktop releases ([928b3ef](https://github.com/Fanzzzd/repo-wizard/commit/928b3ef4f63d2b8b1b15dfc63e16f0dee6c0d605))
* **build:** keep Vite launch settings in the development profile ([f85ab4a](https://github.com/Fanzzzd/repo-wizard/commit/f85ab4ac268cca897abf56219bf7d99ddc818818))
* **check:** namespace check runIds with UUID to avoid cross-window cancellation ([fb60b04](https://github.com/Fanzzzd/repo-wizard/commit/fb60b0480de1c0782a85e43bb0b9af627006a6f8))
* **cicd:** Orchestrate desktop app releases via `release-please` and a reusable workflow, remove standalone CI, and configure web app to skip GitHub releases. ([504902d](https://github.com/Fanzzzd/repo-wizard/commit/504902dd71dfd56b4a0a458af8d8698e32087f49))
* **ci:** quote skip-github-pull-request expression ([ed7e053](https://github.com/Fanzzzd/repo-wizard/commit/ed7e05332609b390372d621e7f8ec3e2febeba0f))
* **ci:** skip release PR creation on release commit pushes ([efd7599](https://github.com/Fanzzzd/repo-wizard/commit/efd75991b1161cb9049d1fb14f3f587daf920599))
* **ci:** skip release PR creation on release commit pushes ([5e6b7ce](https://github.com/Fanzzzd/repo-wizard/commit/5e6b7ceaf618c1e93433f4ddeef14a115619981e))
* **ci:** use release-please action commit with force-tag support ([db2e999](https://github.com/Fanzzzd/repo-wizard/commit/db2e999beba4a614cd0d65fcb00c12417f8d6ef1))
* **ci:** use release-please action commit with force-tag support ([d10b6d5](https://github.com/Fanzzzd/repo-wizard/commit/d10b6d5af5d86ed851f71fe1cb2345005120d352))
* **cli:** validate prompt exports and record apply refusals with check evidence ([d62b794](https://github.com/Fanzzzd/repo-wizard/commit/d62b79458783f7a0dffdf2afebe6b8774c1c10c9))
* delete custom release-please GitHub Action implementation. ([4df4623](https://github.com/Fanzzzd/repo-wizard/commit/4df462351b68d8070ea41b11698a9282902d31dd))
* **desktop,ci:** enforce engine-first task deletion and guard vite preview against colored CI output ([2999168](https://github.com/Fanzzzd/repo-wizard/commit/29991688f806ae053d417099df6a66c5c8d1d756))
* **desktop,trials:** isolate task state across folders, skip removed worktrees on load, and refine refusals ([d5385a5](https://github.com/Fanzzzd/repo-wizard/commit/d5385a57167e4e6a3c29d9423b2c18fc93baf03e))
* **desktop:** add release pipeline smoke marker cycle 1 ([15f293e](https://github.com/Fanzzzd/repo-wizard/commit/15f293ec85673ebc970a5fc9f22b135a49423e63))
* **desktop:** add release pipeline smoke marker cycle 2 ([8d559fc](https://github.com/Fanzzzd/repo-wizard/commit/8d559fcdd3a511b5294669a8db910c908aeb6159))
* **desktop:** add release pipeline smoke marker cycle 3 ([2d88ace](https://github.com/Fanzzzd/repo-wizard/commit/2d88ace6b8de0c317e02fe7046b8895fe9dadfa5))
* **desktop:** add release pipeline smoke marker cycle 3 ([a91ea6f](https://github.com/Fanzzzd/repo-wizard/commit/a91ea6f0e76eb87352eb24053e0db6ce75e2951a))
* **desktop:** add release pipeline smoke marker cycle 4 ([7fb4779](https://github.com/Fanzzzd/repo-wizard/commit/7fb47790cb111af8099725a7d67cd78aa769e93b))
* **desktop:** detect external worktree removal on refresh and deliver background run completions ([974928d](https://github.com/Fanzzzd/repo-wizard/commit/974928de35ce768ecc5cfed5540d947a11978785))
* **desktop:** enforce worktree eligibility across task transitions and drop superseded background refresh errors ([9f8cfa7](https://github.com/Fanzzzd/repo-wizard/commit/9f8cfa790aeb6f44c10f58f23de7bc827695c3a2))
* **desktop:** explain stale changes and import refusals on result cards ([92e2159](https://github.com/Fanzzzd/repo-wizard/commit/92e215921b742e265fbbd090a52bc4cec77a7723))
* **desktop:** keep changed paths visible and cover the Connect trust prompt ([e6febcf](https://github.com/Fanzzzd/repo-wizard/commit/e6febcf3c80d0cf0c58e3c916d59050d62f9fed6))
* **desktop:** preserve stopped turn receipts and delete saved task state for missing worktrees ([558ac23](https://github.com/Fanzzzd/repo-wizard/commit/558ac23c23442a556317edc65c43d6e0dc11aead))
* **desktop:** repeat the intended step and restore composer focus ([93b37d4](https://github.com/Fanzzzd/repo-wizard/commit/93b37d423740c29d8a86e3b5b0045e55bf53b61d))
* **desktop:** retain timeout edits while typing in the webview ([9f91ad7](https://github.com/Fanzzzd/repo-wizard/commit/9f91ad75d01a21ad68f4756903cba39257809b59))
* **desktop:** reveal set-aside steps in history before task deletion ([0fe726f](https://github.com/Fanzzzd/repo-wizard/commit/0fe726fb13449543e9425649815494b84644716d))
* **diff:** paint keyboard focus on visible panes and refresh inline deletion colors ([bd90365](https://github.com/Fanzzzd/repo-wizard/commit/bd903651f0fba0f35136fbeba60c8b95ab681ff4))
* Downgrade pnpm version to 9 in CI workflow. ([b4e1cea](https://github.com/Fanzzzd/repo-wizard/commit/b4e1ceacbdd49d98f8cb48b16780b986c20d5a6c))
* Enable uploading release assets using a release ID and make tag name input optional. ([0f51507](https://github.com/Fanzzzd/repo-wizard/commit/0f515074ee83f58c84e0731a8b3415c4b252e090))
* encapsulate release-please script into a reusable GitHub Action to make build action can be triggered correctly ([b069cde](https://github.com/Fanzzzd/repo-wizard/commit/b069cde640ba8fd2bcf90a13464c04a9ead340cf))
* **engine,tui,desktop:** tighten go summary parsing, trial cleanup, 60x16 verdict wrap, and retry identity ([8522673](https://github.com/Fanzzzd/repo-wizard/commit/852267320663a71c187d3d6f93e0bcb78df0d354))
* **engine:** drop -- from POSIX kill in process group watcher for dash ([20481ae](https://github.com/Fanzzzd/repo-wizard/commit/20481aebacaa0bed4ffb0b1b41b201ae3246a7e5))
* **engine:** preserve external edits during recovery and retain attempt sources ([3e6a334](https://github.com/Fanzzzd/repo-wizard/commit/3e6a334a5029a9922be2b92e34b16a65d3ab7fb7))
* enhance changelog extraction script to support version-specific parsing and add tests, integrating it into the release workflow. ([f5ef7de](https://github.com/Fanzzzd/repo-wizard/commit/f5ef7def713afeb31a04916b604596684cebf769))
* remove explicit pnpm version from CI and release workflow configurations ([472bf30](https://github.com/Fanzzzd/repo-wizard/commit/472bf30074301fabefeaa12a733ba8a4ae523729))
* Remove numerous icon assets to clean up codebase. ([3fcd47e](https://github.com/Fanzzzd/repo-wizard/commit/3fcd47ea4bb556ca81bd7c374b2ce24f8f2c0429))
* remove redundant tag_name in cicd. ([709c955](https://github.com/Fanzzzd/repo-wizard/commit/709c955e0d08624c24bf60694dbe4ef68e0df960))
* Reorder CI steps to move type check and lint after dependencies and remove separate Rust check. ([33afa32](https://github.com/Fanzzzd/repo-wizard/commit/33afa32c4174604278a2cecd29371bcc147b6418))
* report recovered edits and keep follow-ups during stale replays ([bb40db9](https://github.com/Fanzzzd/repo-wizard/commit/bb40db9a6975f530311d4d5722dca2ef6198a035))
* restore robust release workflow and ensure tags are pushed ([29e9496](https://github.com/Fanzzzd/repo-wizard/commit/29e949672d336b7f3cedfa3f3daf44c86bbed631))
* retain backup notices across startup and drafts across stopped replays ([a4a19b5](https://github.com/Fanzzzd/repo-wizard/commit/a4a19b571096a58112c5e42683d2cbe9648df3f4))
* **review:** invalidate checks on mid-run file changes, reviewBusy edits, and failed mutations ([fe868f9](https://github.com/Fanzzzd/repo-wizard/commit/fe868f920a88744770bc4952b37b26d4f533187b))
* **review:** invalidate completed review checks on external edits and file mutations ([9620afe](https://github.com/Fanzzzd/repo-wizard/commit/9620afea2d4d7bb073affcfff7340aa5d948a69e))
* **review:** roll back trials on close, invalidate verdicts by path, isolate PTYs per window ([cd65a4d](https://github.com/Fanzzzd/repo-wizard/commit/cd65a4dfae4bc6dae1f2600767ea71859dcd8ab4))
* **security,ui:** harden stream and probe sanitization, replay ancestry, and desktop flows ([ac812f6](https://github.com/Fanzzzd/repo-wizard/commit/ac812f6a63bbe3a5e4196cdad1bc3d740513823e))
* **trials:** harden output redaction, terminal hangup shutdown, and stale replay briefs ([4854afd](https://github.com/Fanzzzd/repo-wizard/commit/4854afd9c529b98bc7f8d1fa701f0c620460f036))
* **trials:** redact inherited values across output chunks and parse raw evidence privately ([5739c2a](https://github.com/Fanzzzd/repo-wizard/commit/5739c2a8521fbafe3b177be0e7cf9fec35306485))
* **trials:** separate managed worktrees from private state and migrate receipts ([6c32a8e](https://github.com/Fanzzzd/repo-wizard/commit/6c32a8ea2cd23ddfdc249a61c84ac34a21336e5f))
* trigger pr for desktop ([016fd95](https://github.com/Fanzzzd/repo-wizard/commit/016fd959d11068236b59b2c0950e7c805baaf622))
* **tui:** secure Unix folder locks and retain applied changes on quit during recheck ([7270472](https://github.com/Fanzzzd/repo-wizard/commit/7270472ff919f4b7d7068814df48f5c2cd8c6edf))
* **tui:** use singular counts, isolate terminal tests and clarify display options ([ab76c07](https://github.com/Fanzzzd/repo-wizard/commit/ab76c075d7da22794ce5e7779b20bb65133f66ee))
* **ui:** add diff auto-scroll, Monaco codicons, risk-first demo sort, and Arena-to-Review demo staging ([2b32d14](https://github.com/Fanzzzd/repo-wizard/commit/2b32d14700413d715d2940fd5257ee7abdace931))
* **ui:** widen Monaco indicator lane to prevent +/- clipping and refresh review capture ([c83445b](https://github.com/Fanzzzd/repo-wizard/commit/c83445bc62682fc083cf83d040310419c668e66c))
* update type assertion in usePromptGenerator and add fileTree handling ([47f58f8](https://github.com/Fanzzzd/repo-wizard/commit/47f58f8ea1a8770265b4b1b87d56308ee72380af))
* update web app package name and release-please configuration. ([5dbec3f](https://github.com/Fanzzzd/repo-wizard/commit/5dbec3f2f577a29f6ae0a522de250c6a53e83955))
* **worktree:** protect ignored files on removal and serialize same-worktree reviews ([1ddd30c](https://github.com/Fanzzzd/repo-wizard/commit/1ddd30cb478dcafed21c087fa038861361f1d729))


### chore

* **release:** prepare manual 2.0.0 releases and desktop updates ([43d2fe3](https://github.com/Fanzzzd/repo-wizard/commit/43d2fe325bf343c66e56e9a21829be9ebb5858f5))


### Features

* Add CI workflow for type checking and linting, and refine release tag creation logic. ([efa0e20](https://github.com/Fanzzzd/repo-wizard/commit/efa0e2012992b630c29a95b022c02a92b93c7881))
* Add comprehensive tests for patch application, update release-please workflow, and enhance review service with patch progress tracking. ([f3debc2](https://github.com/Fanzzzd/repo-wizard/commit/f3debc24678f81f3cf06b3b984d2ba826b4daba1))
* Adopt `tauri-action` for desktop build and release, and configure `release-please` to create draft releases for the desktop app. ([0cca829](https://github.com/Fanzzzd/repo-wizard/commit/0cca8296c89321af1e60229bc2e27e4d5c381c7d))
* **app:** rebuild Observatory UI in Effect UI and ship rw v13 harness ([df489fd](https://github.com/Fanzzzd/repo-wizard/commit/df489fd54ae50bb0c79f093e58ec3bd5dc0c881c))
* **bench:** add EvoKit store and multi-tier SWE/Polyglot/Terminal benchmark suite ([1edca93](https://github.com/Fanzzzd/repo-wizard/commit/1edca931c072dd38c6408c67f56b96ae9cfc6ca5))
* **desktop:** add undo/redo support for meta prompts manager ([5f1d1a9](https://github.com/Fanzzzd/repo-wizard/commit/5f1d1a90aba50e243d4099c76247ddaf63e5c2ab))
* **desktop:** adopt step ladder, current sheet, persistent prompt, and scoped diffs ([f053830](https://github.com/Fanzzzd/repo-wizard/commit/f0538308f45f4c9e89a3d600c54c36b92330b00e))
* **desktop:** connect workspace to trial engine, 12 verdict states, refine, and WCAG checks ([7618637](https://github.com/Fanzzzd/repo-wizard/commit/761863789508343926a2e30b727b53fbdf5241aa))
* **desktop:** default to coding agents and gate clipboard tools in Settings ([932ef83](https://github.com/Fanzzzd/repo-wizard/commit/932ef8351265a1cf45a3973b828fd75af38183ac))
* **desktop:** integrate token counting functionality and enhance file handling ([d63e667](https://github.com/Fanzzzd/repo-wizard/commit/d63e6674e3c03f37266e41c75d30fb47a49b59fa))
* **desktop:** pin validated agent and check timeouts per task ([f32142c](https://github.com/Fanzzzd/repo-wizard/commit/f32142c66cb291274e300ff39c1548eaed7e1aad))
* **desktop:** restore the resizable workspace and integrate patch review ([0f66a1f](https://github.com/Fanzzzd/repo-wizard/commit/0f66a1f1252ae0e5c9b37c8ff4ec37d8d5cfbf51))
* Establish monorepo with web and desktop applications, utilizing pnpm, Turbo, and Release Please for CI/CD. ([7829a2a](https://github.com/Fanzzzd/repo-wizard/commit/7829a2a49734a026909436eee0f99d307ec01257))
* **git:** add real git worktree list, create, and remove commands ([42708b0](https://github.com/Fanzzzd/repo-wizard/commit/42708b0db5b1d4d37fc4efed4af58f50874e13e5))
* keep trial steps and steer changes from a live terminal prompt ([70269a4](https://github.com/Fanzzzd/repo-wizard/commit/70269a47805122f8a1be14c96866af02bbe3f904))
* **magic-prompt:** simplify git diff to Workspace/Commit modes ([b3a94f2](https://github.com/Fanzzzd/repo-wizard/commit/b3a94f29973c13e398b075aecd53223175c9f862))
* **state:** add Task-Compare-Review state contracts and runnable outbox sample ([6fcd00d](https://github.com/Fanzzzd/repo-wizard/commit/6fcd00d0c4db8d9eaae744d40f884519ecac4ded))
* **threads:** align thread status and triage lifecycle with T3 Code ([09bd3f9](https://github.com/Fanzzzd/repo-wizard/commit/09bd3f9869c024b8175975bc6a169b3271cb4a9e))
* **threads:** calm the thread rail to one project row and plain status text ([7ae0968](https://github.com/Fanzzzd/repo-wizard/commit/7ae0968c5e9060f6f5947bc234899846bef93af3))
* **trials:** isolate ACP edits and verify changes before journaled apply ([4172ba4](https://github.com/Fanzzzd/repo-wizard/commit/4172ba4510254b38fe1992ad2bc45ac931b4cfd1))
* **tui:** add keyboard disambiguation flag and cross-process folder lock ([9c4b77b](https://github.com/Fanzzzd/repo-wizard/commit/9c4b77bbe2278e138e36c552342dda90c4db59fc))
* **tui:** add rw tui with real sample run, check runner, and snapshot export ([cc48485](https://github.com/Fanzzzd/repo-wizard/commit/cc4848576065dcd7a3f2fe915a6f26aa4bf20452))
* **tui:** run and refine isolated trials with shared verdicts and undo ([a8e3bfe](https://github.com/Fanzzzd/repo-wizard/commit/a8e3bfe5680ca534e9d044f600d4af8f709bf037))
* **ui:** add Left Thread/Worktree manager, non-chat artifact workbench, and Right file inspector ([f0be3c4](https://github.com/Fanzzzd/repo-wizard/commit/f0be3c4cde7db4775ca4385f1d83ee08f75cba53))
* **ui:** add paper design system, local IBM Plex fonts, and Monaco compare/review contract ([093c361](https://github.com/Fanzzzd/repo-wizard/commit/093c36119b1c640ddac3c129bb199694a97eaa98))
* **ui:** make every step of the task flow say what it does ([216652b](https://github.com/Fanzzzd/repo-wizard/commit/216652b1142125cc115ab1fdce27e378f32c5b9b))
* **ui:** redesign shell and Task-Compare-Review workflow ([d9671ed](https://github.com/Fanzzzd/repo-wizard/commit/d9671ed3ffd02bf6751209461838c2a44910c27f))
* **ui:** refactor secondary utilities, migrate terminology, and prune legacy styles ([6b133bc](https://github.com/Fanzzzd/repo-wizard/commit/6b133bcccc307b929ca35415db92fc0dddda46cf))
* **ui:** restore WCAG themes, upgrade Harness v13 UX, split bundle, and add demo mode ([5b2c143](https://github.com/Fanzzzd/repo-wizard/commit/5b2c143bdbb35875a772c81d56d2dd2d9996a1d8))
* **workspace:** single task sheet, docked xterm terminal, remove Patch Arena ([c97d940](https://github.com/Fanzzzd/repo-wizard/commit/c97d9406942b4b2917a3494145b88fd9c019ffbe))


### BREAKING CHANGES

* **release:** Repo Wizard 2.0 replaces the 1.x desktop app; Windows builds are not included.

# [1.7.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.1...app-v1.7.0) (2025-07-27)


### Features

* **core:** Switch to custom ignore crate for performance and git parity ([22027e3](https://github.com/Fanzzzd/repo-wizard/commit/22027e35b112209b5e74bd751ae9cc83228abd99))
* **formatting:** Add Prettier for code formatting and linting ([5d1010d](https://github.com/Fanzzzd/repo-wizard/commit/5d1010d685c96a608605e7a02e1d986dcb25be3d))
* **search:** implement fuzzy file and folder search ([7539a87](https://github.com/Fanzzzd/repo-wizard/commit/7539a878a4b552ee57c8360610b876452eac4b6c)), closes [#9](https://github.com/Fanzzzd/repo-wizard/issues/9)

# [1.7.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.1...app-v1.7.0) (2025-07-27)


### Features

* **core:** Switch to custom ignore crate for performance and git parity ([22027e3](https://github.com/Fanzzzd/repo-wizard/commit/22027e35b112209b5e74bd751ae9cc83228abd99))
* **formatting:** Add Prettier for code formatting and linting ([5d1010d](https://github.com/Fanzzzd/repo-wizard/commit/5d1010d685c96a608605e7a02e1d986dcb25be3d))
* **search:** implement fuzzy file and folder search ([7539a87](https://github.com/Fanzzzd/repo-wizard/commit/7539a878a4b552ee57c8360610b876452eac4b6c)), closes [#9](https://github.com/Fanzzzd/repo-wizard/issues/9)

# [1.7.0-next.3](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.7.0-next.2...app-v1.7.0-next.3) (2025-07-26)


### Features

* **search:** implement fuzzy file and folder search ([7539a87](https://github.com/Fanzzzd/repo-wizard/commit/7539a878a4b552ee57c8360610b876452eac4b6c)), closes [#9](https://github.com/Fanzzzd/repo-wizard/issues/9)

# [1.7.0-next.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.7.0-next.1...app-v1.7.0-next.2) (2025-07-25)


### Features

* **formatting:** Add Prettier for code formatting and linting ([5d1010d](https://github.com/Fanzzzd/repo-wizard/commit/5d1010d685c96a608605e7a02e1d986dcb25be3d))

# [1.7.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.1...app-v1.7.0-next.1) (2025-07-25)


### Features

* **core:** Switch to custom ignore crate for performance and git parity ([22027e3](https://github.com/Fanzzzd/repo-wizard/commit/22027e35b112209b5e74bd751ae9cc83228abd99))

## [1.6.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0...app-v1.6.1) (2025-07-21)


### Bug Fixes

* **dependencies:** Fix ignore bug by using custom patch add crossbeam-channel and update xvc-walker source to speedup walk ([d67728c](https://github.com/Fanzzzd/repo-wizard/commit/d67728c7a921121b24b9a8d7ddb6bf1ebdde7a77))

## [1.6.1-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0...app-v1.6.1-next.1) (2025-07-21)


### Bug Fixes

* **dependencies:** Fix ignore bug by using custom patch add crossbeam-channel and update xvc-walker source to speedup walk ([d67728c](https://github.com/Fanzzzd/repo-wizard/commit/d67728c7a921121b24b9a8d7ddb6bf1ebdde7a77))

# [1.6.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0...app-v1.6.0) (2025-07-21)


### Bug Fixes

* **dependencies:** update @tauri-apps/api and related packages to version 2.7.0 to fix action error ([b3f60c3](https://github.com/Fanzzzd/repo-wizard/commit/b3f60c3d75c4d8e8e634235ef7b1b995d74a4c75))
* **dependencies:** update multiple crates and versions in Cargo.lock ([512cf2e](https://github.com/Fanzzzd/repo-wizard/commit/512cf2e9bef4f9b69824951025ec2005cce6d5c5))
* **settingsStore:** update default custom ignore patterns to include .git ([6fd44a9](https://github.com/Fanzzzd/repo-wizard/commit/6fd44a9c9955fbb61a54e0d05a01843898349f40))
* **tauri:** resolve cross-platform build error in watcher_service ([fedc827](https://github.com/Fanzzzd/repo-wizard/commit/fedc82707468a9ad6aa193adf4788e1ae8305fbc))
* **watcher_service:** add conditional compilation for NoCache on non-Linux platforms ([1d48832](https://github.com/Fanzzzd/repo-wizard/commit/1d488323bf71d853e3b44f1c8029496ad22baf48))


### Features

* **App:** enhance input focus handling and update edit menu items ([987c13e](https://github.com/Fanzzzd/repo-wizard/commit/987c13e08fca56febc6c5b5276b339341c14bfec))
* **cli:** enhance CLI integration and project handling ([bfe1183](https://github.com/Fanzzzd/repo-wizard/commit/bfe11838857f3b9e9447885863672498d059677d))
* **cli:** integrate CLI support and enhance command line tool setup ([74b27f9](https://github.com/Fanzzzd/repo-wizard/commit/74b27f9f7a12f628128f855b081251e2de33e342))
* **fs_utils, watcher_service:** integrate xvc-walker for enhanced file handling ([ecc80c5](https://github.com/Fanzzzd/repo-wizard/commit/ecc80c56d217f61f54004744bded459d628e9867))
* **history:** prevent duplicate history and add configurable limit ([bc504ac](https://github.com/Fanzzzd/repo-wizard/commit/bc504acc3e2e25c66b33917da9d407b42a45ae01))
* **Textarea, PromptComposer:** add undo/redo functionality to Textarea component ([460d819](https://github.com/Fanzzzd/repo-wizard/commit/460d81978a8484e9ea90dd7c83c819474448d29b))
* **watcher_service, tauriApi, workspaceStore:** enhance file watching functionality with custom ignore settings ([470d0d2](https://github.com/Fanzzzd/repo-wizard/commit/470d0d2e6589e8dbfb6eb792e94b7243613aea2e))
* **workspaceStore, tauriApi:** implement file watching commands and enhance workspace functionality ([e77dd4f](https://github.com/Fanzzzd/repo-wizard/commit/e77dd4f4b34e0f0596ea2b1b0802a495e4a1bebd))
* **workspaceStore:** implement file watching for project directory ([9f26e43](https://github.com/Fanzzzd/repo-wizard/commit/9f26e436a5a0bcfd1119b3980efe532830cd39b0))

# [1.6.0-next.7](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0-next.6...app-v1.6.0-next.7) (2025-07-21)


### Bug Fixes

* **dependencies:** update @tauri-apps/api and related packages to version 2.7.0 to fix action error ([b3f60c3](https://github.com/Fanzzzd/repo-wizard/commit/b3f60c3d75c4d8e8e634235ef7b1b995d74a4c75))

# [1.6.0-next.6](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0-next.5...app-v1.6.0-next.6) (2025-07-21)


### Bug Fixes

* **dependencies:** update multiple crates and versions in Cargo.lock ([512cf2e](https://github.com/Fanzzzd/repo-wizard/commit/512cf2e9bef4f9b69824951025ec2005cce6d5c5))

# [1.6.0-next.5](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0-next.4...app-v1.6.0-next.5) (2025-07-21)


### Bug Fixes

* **watcher_service:** add conditional compilation for NoCache on non-Linux platforms ([1d48832](https://github.com/Fanzzzd/repo-wizard/commit/1d488323bf71d853e3b44f1c8029496ad22baf48))

# [1.6.0-next.4](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0-next.3...app-v1.6.0-next.4) (2025-07-21)


### Bug Fixes

* **tauri:** resolve cross-platform build error in watcher_service ([fedc827](https://github.com/Fanzzzd/repo-wizard/commit/fedc82707468a9ad6aa193adf4788e1ae8305fbc))

# [1.6.0-next.3](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0-next.2...app-v1.6.0-next.3) (2025-07-21)


### Features

* **fs_utils, watcher_service:** integrate xvc-walker for enhanced file handling ([ecc80c5](https://github.com/Fanzzzd/repo-wizard/commit/ecc80c56d217f61f54004744bded459d628e9867))

# [1.6.0-next.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.6.0-next.1...app-v1.6.0-next.2) (2025-07-17)


### Bug Fixes

* **settingsStore:** update default custom ignore patterns to include .git ([6fd44a9](https://github.com/Fanzzzd/repo-wizard/commit/6fd44a9c9955fbb61a54e0d05a01843898349f40))


### Features

* **App:** enhance input focus handling and update edit menu items ([987c13e](https://github.com/Fanzzzd/repo-wizard/commit/987c13e08fca56febc6c5b5276b339341c14bfec))
* **Textarea, PromptComposer:** add undo/redo functionality to Textarea component ([460d819](https://github.com/Fanzzzd/repo-wizard/commit/460d81978a8484e9ea90dd7c83c819474448d29b))
* **watcher_service, tauriApi, workspaceStore:** enhance file watching functionality with custom ignore settings ([470d0d2](https://github.com/Fanzzzd/repo-wizard/commit/470d0d2e6589e8dbfb6eb792e94b7243613aea2e))
* **workspaceStore, tauriApi:** implement file watching commands and enhance workspace functionality ([e77dd4f](https://github.com/Fanzzzd/repo-wizard/commit/e77dd4f4b34e0f0596ea2b1b0802a495e4a1bebd))

# [1.6.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0...app-v1.6.0-next.1) (2025-07-16)


### Features

* **cli:** enhance CLI integration and project handling ([bfe1183](https://github.com/Fanzzzd/repo-wizard/commit/bfe11838857f3b9e9447885863672498d059677d))
* **cli:** integrate CLI support and enhance command line tool setup ([74b27f9](https://github.com/Fanzzzd/repo-wizard/commit/74b27f9f7a12f628128f855b081251e2de33e342))
* **history:** prevent duplicate history and add configurable limit ([bc504ac](https://github.com/Fanzzzd/repo-wizard/commit/bc504acc3e2e25c66b33917da9d407b42a45ae01))
* **workspaceStore:** implement file watching for project directory ([9f26e43](https://github.com/Fanzzzd/repo-wizard/commit/9f26e436a5a0bcfd1119b3980efe532830cd39b0))

# [1.5.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.4.0...app-v1.5.0) (2025-07-14)


### Bug Fixes

* **release:** update prepare command and remove GTK dependencies ([6352167](https://github.com/Fanzzzd/repo-wizard/commit/63521676073f76dbf3350b9d1657c6f82a723f4f))
* **release:** update prepare command in .releaserc.json ([c556729](https://github.com/Fanzzzd/repo-wizard/commit/c55672969f7f2812298ee720cd94370b67f0475c))


### Features

* add @tauri-apps/plugin-os dependency and enhance app menu structure ([59a45d3](https://github.com/Fanzzzd/repo-wizard/commit/59a45d3e33c353f4a06f67de9e317c422041e5ba))
* add HTTP plugin support and enhance update handling ([06b6a82](https://github.com/Fanzzzd/repo-wizard/commit/06b6a82f7fbfe09e9317bc4c3aa8d74fd21a07cf))
* add macOS-specific app menu and enhance menu structure ([4e9483e](https://github.com/Fanzzzd/repo-wizard/commit/4e9483e948264a2e3d9dc08843bd621cf55762ee))
* **App, ShortenedPath, ChangeList:** implement zoom functionality and enhance path display ([2941ee8](https://github.com/Fanzzzd/repo-wizard/commit/2941ee8ba652d7105f41331b57aa84896f244737))
* **ChangeList, diff_parser, prompt_builder:** enhance file operation indicators and command parsing ([148efb5](https://github.com/Fanzzzd/repo-wizard/commit/148efb5beeb6e38d69a06e901199182d501a59c3))
* **core:** implement robust binary file detection in backend ([eea5d5d](https://github.com/Fanzzzd/repo-wizard/commit/eea5d5d0acdedb53a5b29fb7c4323878893b5ea7))
* **FileTree:** add recent projects feature and modal for project selection ([369a438](https://github.com/Fanzzzd/repo-wizard/commit/369a438e62decb2d714cac4a82cd488f463b0881))
* integrate project store and refactor state management ([44625f7](https://github.com/Fanzzzd/repo-wizard/commit/44625f7878e17e3177e003176d933a5a787e6f58))
* **MetaPrompts:** add file tree magic prompt functionality and enhance prompt management ([018e95e](https://github.com/Fanzzzd/repo-wizard/commit/018e95ebad75b6329dbad53776d98b4c9e23b1d2))
* **MetaPromptsManagerModal:** integrate dropdown menu for prompt addition ([6e9d56e](https://github.com/Fanzzzd/repo-wizard/commit/6e9d56e2f032805cc68e6ec380c16dd18bd5e768))
* **PromptHistoryPanel:** add detail modal and instruction preview functionality ([3164183](https://github.com/Fanzzzd/repo-wizard/commit/31641833cdbd52eaf0f3ca29251ace5a5a1b65bf))
* **prompts:** add interactive terminal and git diff magic prompts ([c9d7ac9](https://github.com/Fanzzzd/repo-wizard/commit/c9d7ac93ed9da2eef3a73f0f46b0093a443e5c8b))
* **RecentProjects:** enhance recent projects management with removal functionality ([9c124d9](https://github.com/Fanzzzd/repo-wizard/commit/9c124d9a7a2ca04e03a9d2b08a652126f55a2cf3))
* **viewer:** add support for previewing binary files ([28162eb](https://github.com/Fanzzzd/repo-wizard/commit/28162ebfdcd54d72b0049dbf0c22e6ae1fdd4d8f))

# [1.5.0-next.11](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.10...app-v1.5.0-next.11) (2025-07-14)


### Features

* **core:** implement robust binary file detection in backend ([eea5d5d](https://github.com/Fanzzzd/repo-wizard/commit/eea5d5d0acdedb53a5b29fb7c4323878893b5ea7))
* **viewer:** add support for previewing binary files ([28162eb](https://github.com/Fanzzzd/repo-wizard/commit/28162ebfdcd54d72b0049dbf0c22e6ae1fdd4d8f))

# [1.5.0-next.10](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.9...app-v1.5.0-next.10) (2025-07-14)


### Features

* **PromptHistoryPanel:** add detail modal and instruction preview functionality ([3164183](https://github.com/Fanzzzd/repo-wizard/commit/31641833cdbd52eaf0f3ca29251ace5a5a1b65bf))
* **RecentProjects:** enhance recent projects management with removal functionality ([9c124d9](https://github.com/Fanzzzd/repo-wizard/commit/9c124d9a7a2ca04e03a9d2b08a652126f55a2cf3))

# [1.5.0-next.9](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.8...app-v1.5.0-next.9) (2025-07-11)


### Features

* **MetaPromptsManagerModal:** integrate dropdown menu for prompt addition ([6e9d56e](https://github.com/Fanzzzd/repo-wizard/commit/6e9d56e2f032805cc68e6ec380c16dd18bd5e768))

# [1.5.0-next.8](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.7...app-v1.5.0-next.8) (2025-07-11)


### Features

* **MetaPrompts:** add file tree magic prompt functionality and enhance prompt management ([018e95e](https://github.com/Fanzzzd/repo-wizard/commit/018e95ebad75b6329dbad53776d98b4c9e23b1d2))
* **prompts:** add interactive terminal and git diff magic prompts ([c9d7ac9](https://github.com/Fanzzzd/repo-wizard/commit/c9d7ac93ed9da2eef3a73f0f46b0093a443e5c8b))

# [1.5.0-next.7](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.6...app-v1.5.0-next.7) (2025-07-10)


### Features

* **App, ShortenedPath, ChangeList:** implement zoom functionality and enhance path display ([2941ee8](https://github.com/Fanzzzd/repo-wizard/commit/2941ee8ba652d7105f41331b57aa84896f244737))

# [1.5.0-next.6](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.5...app-v1.5.0-next.6) (2025-07-10)


### Features

* **ChangeList, diff_parser, prompt_builder:** enhance file operation indicators and command parsing ([148efb5](https://github.com/Fanzzzd/repo-wizard/commit/148efb5beeb6e38d69a06e901199182d501a59c3))

# [1.5.0-next.5](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.4...app-v1.5.0-next.5) (2025-07-09)


### Features

* **FileTree:** add recent projects feature and modal for project selection ([369a438](https://github.com/Fanzzzd/repo-wizard/commit/369a438e62decb2d714cac4a82cd488f463b0881))

# [1.5.0-next.4](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.3...app-v1.5.0-next.4) (2025-07-09)


### Bug Fixes

* **release:** update prepare command and remove GTK dependencies ([6352167](https://github.com/Fanzzzd/repo-wizard/commit/63521676073f76dbf3350b9d1657c6f82a723f4f))
* **release:** update prepare command in .releaserc.json ([c556729](https://github.com/Fanzzzd/repo-wizard/commit/c55672969f7f2812298ee720cd94370b67f0475c))

# [1.5.0-next.3](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.2...app-v1.5.0-next.3) (2025-07-09)


### Features

* add @tauri-apps/plugin-os dependency and enhance app menu structure ([59a45d3](https://github.com/Fanzzzd/repo-wizard/commit/59a45d3e33c353f4a06f67de9e317c422041e5ba))
* add macOS-specific app menu and enhance menu structure ([4e9483e](https://github.com/Fanzzzd/repo-wizard/commit/4e9483e948264a2e3d9dc08843bd621cf55762ee))

# [1.5.0-next.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.5.0-next.1...app-v1.5.0-next.2) (2025-07-09)


### Features

* integrate project store and refactor state management ([44625f7](https://github.com/Fanzzzd/repo-wizard/commit/44625f7878e17e3177e003176d933a5a787e6f58))

# [1.5.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.4.0...app-v1.5.0-next.1) (2025-07-08)


### Features

* add HTTP plugin support and enhance update handling ([06b6a82](https://github.com/Fanzzzd/repo-wizard/commit/06b6a82f7fbfe09e9317bc4c3aa8d74fd21a07cf))

# [1.4.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.3.0...app-v1.4.0) (2025-07-08)


### Bug Fixes

* improve path handling in PromptComposer and SelectedFilesPanel ([95b49aa](https://github.com/Fanzzzd/repo-wizard/commit/95b49aa37069be387b20711c32e15c27097d74cb))
* **prompt:** ensure unique key for MetaPromptSelector based on composer mode ([d4f0d34](https://github.com/Fanzzzd/repo-wizard/commit/d4f0d34b7181c65cdb847810a772004113ed20f9))
* remove figma-squircle dependency from pnpm-lock.yaml ([b821cbb](https://github.com/Fanzzzd/repo-wizard/commit/b821cbba533a650cff1a28dbec16835cbd0e41b6))
* specify spring type in ToggleSwitch component for improved type safety ([0a6c783](https://github.com/Fanzzzd/repo-wizard/commit/0a6c7832d2d483d37030c3929831c64d599cae07))
* update app identifier format in tauri configuration ([fde03d3](https://github.com/Fanzzzd/repo-wizard/commit/fde03d3c7dbc0a93f70b45a4a56d989ca2007d92))


### Features

* add ToggleSwitch component for improved prompt enable/disable functionality in MetaPromptsManagerModal ([a986ae5](https://github.com/Fanzzzd/repo-wizard/commit/a986ae581437046cd539a5e1adf4e9df288f776d))
* implement SegmentedControl component and refactor input styles for consistency ([f19596d](https://github.com/Fanzzzd/repo-wizard/commit/f19596d3c2d27c4e81e90399dcc80ec82f13add9))
* **prompt:** enhance meta prompt management with mode support ([2c890ab](https://github.com/Fanzzzd/repo-wizard/commit/2c890ab97d3dd59d934de9cec59c5b69cf54cea2))

# [1.4.0-next.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.4.0-next.1...app-v1.4.0-next.2) (2025-07-07)


### Bug Fixes

* specify spring type in ToggleSwitch component for improved type safety ([0a6c783](https://github.com/Fanzzzd/repo-wizard/commit/0a6c7832d2d483d37030c3929831c64d599cae07))


### Features

* add ToggleSwitch component for improved prompt enable/disable functionality in MetaPromptsManagerModal ([a986ae5](https://github.com/Fanzzzd/repo-wizard/commit/a986ae581437046cd539a5e1adf4e9df288f776d))
* implement SegmentedControl component and refactor input styles for consistency ([f19596d](https://github.com/Fanzzzd/repo-wizard/commit/f19596d3c2d27c4e81e90399dcc80ec82f13add9))

# [1.4.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.3.0...app-v1.4.0-next.1) (2025-07-07)


### Bug Fixes

* improve path handling in PromptComposer and SelectedFilesPanel ([95b49aa](https://github.com/Fanzzzd/repo-wizard/commit/95b49aa37069be387b20711c32e15c27097d74cb))
* **prompt:** ensure unique key for MetaPromptSelector based on composer mode ([d4f0d34](https://github.com/Fanzzzd/repo-wizard/commit/d4f0d34b7181c65cdb847810a772004113ed20f9))
* remove figma-squircle dependency from pnpm-lock.yaml ([b821cbb](https://github.com/Fanzzzd/repo-wizard/commit/b821cbba533a650cff1a28dbec16835cbd0e41b6))
* update app identifier format in tauri configuration ([fde03d3](https://github.com/Fanzzzd/repo-wizard/commit/fde03d3c7dbc0a93f70b45a4a56d989ca2007d92))


### Features

* **prompt:** enhance meta prompt management with mode support ([2c890ab](https://github.com/Fanzzzd/repo-wizard/commit/2c890ab97d3dd59d934de9cec59c5b69cf54cea2))

# [1.3.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.2.0...app-v1.3.0) (2025-07-05)


### Bug Fixes

* prevent page-level scroll effects on component scroll ([faf4d40](https://github.com/Fanzzzd/repo-wizard/commit/faf4d4040f887a17cdf5b0c5c508a2b7ec9fbd1b))


### Features

* **common:** format large token counts with 'k' suffix ([084177e](https://github.com/Fanzzzd/repo-wizard/commit/084177eef8d30e7c31fb241d6c3a857618316eac))
* **common:** introduce standard form components and enhance textarea ([6c416eb](https://github.com/Fanzzzd/repo-wizard/commit/6c416ebfb0b01f990b9253fd1c27634760756df5))
* **core:** add language detection for monaco editors ([856fd86](https://github.com/Fanzzzd/repo-wizard/commit/856fd8650f7ee58f771547adb7fe2b6d6419771a))
* **prompt:** add meta prompt management and enhance prompt building ([222f9c5](https://github.com/Fanzzzd/repo-wizard/commit/222f9c5f3ddd4d2b5d482f6e8ce6dba94901757a))
* **prompt:** enhance prompt formatting with structured sections ([7644591](https://github.com/Fanzzzd/repo-wizard/commit/7644591e6890005c367be3b0829a08ff1ece716d))
* **prompt:** integrate token estimation in PromptComposer and SelectedFilesPanel ([76e4f45](https://github.com/Fanzzzd/repo-wizard/commit/76e4f45fcb333d424d43ea0cda708d00c96b6597))
* **review:** enhance change tracking with new file detection and UI updates ([3c95c6f](https://github.com/Fanzzzd/repo-wizard/commit/3c95c6f1d144e5907f79484ec35bcc6664324d6a))
* **review:** enhance review state management with history pop functionality ([fd728cb](https://github.com/Fanzzzd/repo-wizard/commit/fd728cb39f6a1c53405ea85ae02da34cbfd0c2ce))
* **update:** enhance update management with user notifications and status indicators ([42eb18b](https://github.com/Fanzzzd/repo-wizard/commit/42eb18b8f7b325b21719893e6d79dfd4904a52b2))
* **updater:** integrate updater plugin and implement update check functionality ([7a61d58](https://github.com/Fanzzzd/repo-wizard/commit/7a61d583275519f5752721aed0f4b3075749c1ad))

# [1.3.0-next.4](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.3.0-next.3...app-v1.3.0-next.4) (2025-07-05)


### Features

* **common:** format large token counts with 'k' suffix ([084177e](https://github.com/Fanzzzd/repo-wizard/commit/084177eef8d30e7c31fb241d6c3a857618316eac))
* **prompt:** add meta prompt management and enhance prompt building ([222f9c5](https://github.com/Fanzzzd/repo-wizard/commit/222f9c5f3ddd4d2b5d482f6e8ce6dba94901757a))
* **prompt:** enhance prompt formatting with structured sections ([7644591](https://github.com/Fanzzzd/repo-wizard/commit/7644591e6890005c367be3b0829a08ff1ece716d))
* **review:** enhance change tracking with new file detection and UI updates ([3c95c6f](https://github.com/Fanzzzd/repo-wizard/commit/3c95c6f1d144e5907f79484ec35bcc6664324d6a))

# [1.3.0-next.3](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.3.0-next.2...app-v1.3.0-next.3) (2025-07-04)


### Features

* **common:** introduce standard form components and enhance textarea ([6c416eb](https://github.com/Fanzzzd/repo-wizard/commit/6c416ebfb0b01f990b9253fd1c27634760756df5))
* **review:** enhance review state management with history pop functionality ([fd728cb](https://github.com/Fanzzzd/repo-wizard/commit/fd728cb39f6a1c53405ea85ae02da34cbfd0c2ce))

# [1.3.0-next.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.3.0-next.1...app-v1.3.0-next.2) (2025-07-04)


### Features

* **prompt:** integrate token estimation in PromptComposer and SelectedFilesPanel ([76e4f45](https://github.com/Fanzzzd/repo-wizard/commit/76e4f45fcb333d424d43ea0cda708d00c96b6597))
* **update:** enhance update management with user notifications and status indicators ([42eb18b](https://github.com/Fanzzzd/repo-wizard/commit/42eb18b8f7b325b21719893e6d79dfd4904a52b2))

# [1.3.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.2.0...app-v1.3.0-next.1) (2025-07-04)


### Bug Fixes

* prevent page-level scroll effects on component scroll ([faf4d40](https://github.com/Fanzzzd/repo-wizard/commit/faf4d4040f887a17cdf5b0c5c508a2b7ec9fbd1b))


### Features

* **core:** add language detection for monaco editors ([856fd86](https://github.com/Fanzzzd/repo-wizard/commit/856fd8650f7ee58f771547adb7fe2b6d6419771a))
* **updater:** integrate updater plugin and implement update check functionality ([7a61d58](https://github.com/Fanzzzd/repo-wizard/commit/7a61d583275519f5752721aed0f4b3075749c1ad))

# [1.2.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0...app-v1.2.0) (2025-07-03)


### Bug Fixes

* **core:** resolve missing file icons and default to light theme ([f0c5dd8](https://github.com/Fanzzzd/repo-wizard/commit/f0c5dd82ddf53f115466224d44e84d74e76a70b0))


### Features

* **FileTree:** enhance file node component with animation and improved structure ([a832163](https://github.com/Fanzzzd/repo-wizard/commit/a832163f7c39a57a36850e597c6c0fcb6aa3b2bc))
* **Header, PromptComposer:** enhance UI with animations and settings adjustments ([3463021](https://github.com/Fanzzzd/repo-wizard/commit/3463021129f834cf6c12a2cbe3f978c93571fc9f))
* **review:** enhance review workflow with auto-start, session history, and state snapshots ([66696a4](https://github.com/Fanzzzd/repo-wizard/commit/66696a49db9eb55a60cb0425aacf955d22b0949c))

# [1.2.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0...app-v1.2.0-next.1) (2025-07-03)


### Bug Fixes

* **core:** resolve missing file icons and default to light theme ([f0c5dd8](https://github.com/Fanzzzd/repo-wizard/commit/f0c5dd82ddf53f115466224d44e84d74e76a70b0))


### Features

* **FileTree:** enhance file node component with animation and improved structure ([a832163](https://github.com/Fanzzzd/repo-wizard/commit/a832163f7c39a57a36850e597c6c0fcb6aa3b2bc))
* **Header, PromptComposer:** enhance UI with animations and settings adjustments ([3463021](https://github.com/Fanzzzd/repo-wizard/commit/3463021129f834cf6c12a2cbe3f978c93571fc9f))
* **review:** enhance review workflow with auto-start, session history, and state snapshots ([66696a4](https://github.com/Fanzzzd/repo-wizard/commit/66696a49db9eb55a60cb0425aacf955d22b0949c))

# [1.1.0](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.4...app-v1.1.0) (2025-07-03)

### Additional Features from Next Branch

* **FileTree:** enhance file node component with animation and improved structure ([a832163](https://github.com/Fanzzzd/repo-wizard/commit/a832163f7c39a57a36850e597c6c0fcb6aa3b2bc))
* **Header, PromptComposer:** enhance UI with animations and settings adjustments ([3463021](https://github.com/Fanzzzd/repo-wizard/commit/3463021129f834cf6c12a2cbe3f978c93571fc9f))
* **review:** enhance review workflow with auto-start, session history, and state snapshots ([66696a4](https://github.com/Fanzzzd/repo-wizard/commit/66696a49db9eb55a60cb0425aacf955d22b0949c))

### Additional Bug Fixes from Next Branch

* **core:** resolve missing file icons and default to light theme ([f0c5dd8](https://github.com/Fanzzzd/repo-wizard/commit/f0c5dd82ddf53f115466224d44e84d74e76a70b0))


### Bug Fixes

* **ci:** add retry logic to prevent release lookup race condition ([a446f67](https://github.com/Fanzzzd/repo-wizard/commit/a446f67d9f9455d60a8476f7c80c95181e489829))
* **ci:** Correct `semantic-release` import in programmatic script ([6984581](https://github.com/Fanzzzd/repo-wizard/commit/69845815883d1d158126a4da959cd7dc2bd0db3f))
* **ci:** Resolve release race condition by running semantic-release programmatically ([66abb03](https://github.com/Fanzzzd/repo-wizard/commit/66abb032a8ac7c16eb0b4c79f44de05a43d4a849))
* **ci:** update release workflow to use ESM and remove deprecated script ([8a4ab30](https://github.com/Fanzzzd/repo-wizard/commit/8a4ab305829d4af9d3f111b97f3dfab3dadd788c))
* correct error handling in sync-version.js for improved version synchronization ([b308aa8](https://github.com/Fanzzzd/repo-wizard/commit/b308aa8b3d674b824fc7a6203895021953f8bf9d))
* resolve Windows build failure and enhance release workflow ([2d1111d](https://github.com/Fanzzzd/repo-wizard/commit/2d1111d2266f56bac7172496de39504b6b2e7fd3))
* streamline release.mjs by removing deprecated code ([6e7ab5c](https://github.com/Fanzzzd/repo-wizard/commit/6e7ab5c846972223e334708556060e0b02c94e63))
* update GitHub Actions workflow to use 'args' for platform builds and bump repo-wizard version to 1.0.4 ([c527c0d](https://github.com/Fanzzzd/repo-wizard/commit/c527c0d92dfc820b7bcc78f0f230b2d375da77ac))


### Features

* update GitHub Actions workflow to use 'target' instead of 'args' for platform builds and add macOS signing identity ([0437b62](https://github.com/Fanzzzd/repo-wizard/commit/0437b625c09e975dd38286c7cf35347ebb7b6c75))

# [1.1.0-next.6](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0-next.5...app-v1.1.0-next.6) (2025-07-03)


### Bug Fixes

* **ci:** update release workflow to use ESM and remove deprecated script ([8a4ab30](https://github.com/Fanzzzd/repo-wizard/commit/8a4ab305829d4af9d3f111b97f3dfab3dadd788c))
* streamline release.mjs by removing deprecated code ([6e7ab5c](https://github.com/Fanzzzd/repo-wizard/commit/6e7ab5c846972223e334708556060e0b02c94e63))

# [1.1.0-next.5](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0-next.4...app-v1.1.0-next.5) (2025-07-03)


### Bug Fixes

* **ci:** Correct `semantic-release` import in programmatic script ([6984581](https://github.com/Fanzzzd/repo-wizard/commit/69845815883d1d158126a4da959cd7dc2bd0db3f))
* **ci:** Resolve release race condition by running semantic-release programmatically ([66abb03](https://github.com/Fanzzzd/repo-wizard/commit/66abb032a8ac7c16eb0b4c79f44de05a43d4a849))

# [1.1.0-next.4](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0-next.3...app-v1.1.0-next.4) (2025-07-03)


### Bug Fixes

* **ci:** add retry logic to prevent release lookup race condition ([a446f67](https://github.com/Fanzzzd/repo-wizard/commit/a446f67d9f9455d60a8476f7c80c95181e489829))

# [1.1.0-next.3](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0-next.2...app-v1.1.0-next.3) (2025-07-02)


### Bug Fixes

* correct error handling in sync-version.js for improved version synchronization ([b308aa8](https://github.com/Fanzzzd/repo-wizard/commit/b308aa8b3d674b824fc7a6203895021953f8bf9d))
* resolve Windows build failure and enhance release workflow ([2d1111d](https://github.com/Fanzzzd/repo-wizard/commit/2d1111d2266f56bac7172496de39504b6b2e7fd3))

# [1.1.0-next.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.1.0-next.1...app-v1.1.0-next.2) (2025-07-01)


### Bug Fixes

* update GitHub Actions workflow to use 'args' for platform builds and bump repo-wizard version to 1.0.4 ([c527c0d](https://github.com/Fanzzzd/repo-wizard/commit/c527c0d92dfc820b7bcc78f0f230b2d375da77ac))

# [1.1.0-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.4...app-v1.1.0-next.1) (2025-07-01)


### Features

* update GitHub Actions workflow to use 'target' instead of 'args' for platform builds and add macOS signing identity ([0437b62](https://github.com/Fanzzzd/repo-wizard/commit/0437b625c09e975dd38286c7cf35347ebb7b6c75))

## [1.0.4](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.3...app-v1.0.4) (2025-07-01)


### Bug Fixes

* remove obsolete build workflow and integrate build steps into the Auto Release workflow for improved asset management ([0161f87](https://github.com/Fanzzzd/repo-wizard/commit/0161f87def7c6d1bc968104259bcdb60e8bdb174))

## [1.0.3](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.2...app-v1.0.3) (2025-07-01)


### Bug Fixes

* enhance GitHub Actions workflows to manage release artifacts and versioning to fix build error ([8e9de39](https://github.com/Fanzzzd/repo-wizard/commit/8e9de3913e577590a7a7578d8b3d5937ef32e01c))

## [1.0.2](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.1...app-v1.0.2) (2025-07-01)


### Bug Fixes

* update GitHub Actions workflow to trigger on successful completion of the Auto Release workflow and improve asset upload process ([cf0671f](https://github.com/Fanzzzd/repo-wizard/commit/cf0671f2b4d01624345fefffbd9c0fe31f3c55ed))

## [1.0.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.0...app-v1.0.1) (2025-07-01)


### Bug Fixes

* update GitHub Actions workflow to trigger on release creation and improve asset upload process ([f3c60bd](https://github.com/Fanzzzd/repo-wizard/commit/f3c60bd053bee48679b389ed82449e61a31e5512))
* update logo image path in README.md ([1b04755](https://github.com/Fanzzzd/repo-wizard/commit/1b0475568c7c2216a920eb1ea6dd1487e100f205))

## [1.0.1-next.1](https://github.com/Fanzzzd/repo-wizard/compare/app-v1.0.0...app-v1.0.1-next.1) (2025-07-01)


### Bug Fixes

* update logo image path in README.md ([1b04755](https://github.com/Fanzzzd/repo-wizard/commit/1b0475568c7c2216a920eb1ea6dd1487e100f205))

# 1.0.0 (2025-07-01)


### Features

* add meta prompt management to PromptComposer; enhance prompt building with meta prompts ([85de14e](https://github.com/Fanzzzd/repo-wizard/commit/85de14e8e6ab6bbc46648008627d1a9bae47cd67))
* introduce MetaPromptsManagerModal for managing meta prompts; integrate with PromptComposer for enhanced prompt building ([d9a33d6](https://github.com/Fanzzzd/repo-wizard/commit/d9a33d6ba220ab59c0ffc746077a27ec2ea14a0e))
* whole edit works ([a60acce](https://github.com/Fanzzzd/repo-wizard/commit/a60accedf682ff0bcbb8486413c7de872f8317df))

# Changelog (变更日志)

All notable changes to this project will be documented in this file.
本文件记录了该项目的所有重要变更。

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file is automatically generated by [semantic-release](https://github.com/semantic-release/semantic-release).
