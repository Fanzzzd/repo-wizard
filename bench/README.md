# Execution-verified coding tasks

Run 12 small engineering tasks with the same model and compare how much context it uses, how often edits apply and how often the resulting code passes execution tests. These are original, self-contained fixtures. Each has 12–14 files and roughly 2,000–2,200 lines. The applications share reporting infrastructure adapted to their domain, including typed activity feeds, selection, storage, profiles, statistics, exports and a console. Regression tests exercise those paths too.

## Run from the project root

With `rw` on PATH and an agent configured, start with one task.

```sh
rw bench e2e --suite bench/tasks.jsonl --task rs-01-ringbuf-wrap --modes rw-loop
rw bench e2e --suite bench/tasks.jsonl --modes naive-full,rw-oneshot,rw-loop \
  --budget 12000 --out /tmp/rw-results.json
```

The second command runs 36 trials. Use `--limit N` for the first N tasks or `--task ID` for one. Set `--agent` and `--model` explicitly when comparing runs. Model calls may incur charges. The fixture commands run offline without installing packages.

| Track | Rust | TypeScript | Python |
| --- | --- | --- | --- |
| Single-file bug | Ring buffer wrap | TTL and LRU eviction | Calendar intervals |
| Contract refactor | Invoice taxes and currencies | Event routing and cancellation | Double-entry ledger |
| Cross-module feature | Priority scheduling and cycles | Sliding window and token bucket | Template filters |
| Verification trap | Borrowed query AST and diagnostics | Typed configuration layers | Atomic workflow hooks |

| Toolchain tested on macOS | Visible and final command |
| --- | --- |
| Cargo 1.93.1, standard library only | `cargo test` |
| Node 26.5.0, native TypeScript stripping | `node --test tests/*.test.ts` |
| Python 3.9.6, standard library only | `python3 -m unittest discover -s tests` |

TypeScript scoring checks runtime behavior and schema invariants. Node strips types without checking them. For an additional strict source check, run `tsc --noEmit` in a TypeScript fixture with a recent TypeScript compiler already on PATH. Its project configuration covers `src` and needs no Node declarations. Rust builds can take longer than a second on a cold machine, especially when compiling a new integration test.

## Isolation and interpretation

Each UTF-8 line of [tasks.jsonl](tasks.jsonl) is an independent JSON object. The runner resolves `fixture_dir` and `heldout_dir` relative to the manifest. Paths in `target_files` are relative to the fixture and describe expected work for retrieval analysis. A correct implementation may touch a different set of files.

1. Start each trial with a fresh copy of just `fixture_dir`. Give the packer the task's `prompt` and this workspace. Keep the manifest, target list, other tasks and held-out tree outside the agent's context.
2. `naive-full` uses the full-context strategy for one turn. `rw-oneshot` uses Auto-Cast for one turn. `rw-loop` uses Auto-Cast, visible `verify_cmd` feedback and up to two turns. All original fixtures pass the visible regression checks. A green visible suite alone cannot establish completion.
3. After the last edit, copy the contents of `heldout_dir` into the workspace. This adds one test file under `tests/`. Run `eval_cmd` at the workspace root against both suites. Only exit code zero resolves the task. The untouched fixtures resolve **0 of 12**. Some Rust migrations fail to compile until the specified public APIs exist.

The split controls what the harness supplies to the model. The test sources are public in this checkout. For untrusted agents, isolate filesystem access and preserve the runner, manifests and tests outside the writable workspace. Review edits that weaken discovery or skip tests. Keep the model, task set, budget and machine fixed when comparing modes. Measure context savings from the run instead of assuming a particular compression ratio.

### Check the fixtures without a model

This smoke check uses temporary copies, runs both commands and reports the elapsed times. Inspect unexpected failures and distinguish compiler diagnostics about requested APIs from broken test files. Run only trusted manifests since commands execute through the shell.

```sh
python3 - <<'PY'
import json, shutil, subprocess, tempfile, time
from pathlib import Path

base = Path("bench")
for line in (base / "tasks.jsonl").read_text().splitlines():
    task = json.loads(line)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp) / "project"
        shutil.copytree(base / task["fixture_dir"], work)
        timings = []
        for key in ("verify_cmd", "eval_cmd"):
            if key == "eval_cmd":
                shutil.copytree(base / task["heldout_dir"], work, dirs_exist_ok=True)
            start = time.monotonic()
            result = subprocess.run(task[key], shell=True, cwd=work,
                                    capture_output=True, text=True, timeout=30)
            timings.append(round(time.monotonic() - start, 3))
            if (result.returncode == 0) != (key == "verify_cmd"):
                raise RuntimeError((task["id"], key, result.stdout, result.stderr))
        print(task["id"], "visible pass, held-out rejection", timings)
PY
```

## Scoring

Report the resolved count and rate first. Every task has equal weight. The runner computes the following per mode over all trials, including failures.

- **R** is the percentage resolved by final evaluation.
- **A** is the percentage whose first edit applied successfully. This measures patch application independently of correctness.
- **T** is median total tokens. **B** is median total tokens across `naive-full` trials. When that mode is omitted, B uses median full-fixture token estimates for the current mode.
- **E** = clamp(100 × (1 − T / max(1, B)), 0, 100).
- **S** = clamp(100 × (1 − median harness wall time in ms / 120000), 0, 100). Final held-out evaluation happens after the harness timer.

The composite is **0** when no task resolves. Otherwise it is **0.60 R + 0.20 E + 0.10 S + 0.10 A** out of 100. The JSON report also includes per-trial token estimates, pack and verification times, turns and diagnostics. Compare `median_prompt_tokens` separately from total tokens to see the cost of repair turns.

## JSONL compatibility

The manifest is native to `rw bench e2e`. Other benchmark runners need an adapter. Scores here describe this task set only.

- **[Aider Polyglot](https://aider.chat/2024/12/21/polyglot.html)** uses Exercism exercises. To adapt an exercise, use a stable language/exercise ID, copy the starter project into `fixtures/<id>/`, put the instructions in `prompt`, and separate regression tests from the additional grading tests. Supply the language's actual commands and validate the untouched and corrected versions. This suite contains no upstream exercise data.
- **[SWE-bench instances](https://www.swebench.com/SWE-bench/guides/datasets/)** map `instance_id` to `id` and `problem_statement` to `prompt`. Materialize `repo` at `base_commit` for the fixture, translate `test_patch` to a test overlay, and preserve the environment and test selection for `PASS_TO_PASS` and `FAIL_TO_PASS`. Keep the solution patch out of model context. Upstream environments may need dependencies or containers.
- **[SWE-bench prediction JSONL](https://www.swebench.com/SWE-bench/guides/evaluation/#prediction-format)** requires `instance_id`, `model_name_or_path` and `model_patch`. Capture a unified diff against the original base before adding hidden tests. The local metrics report alone does not contain that patch.
