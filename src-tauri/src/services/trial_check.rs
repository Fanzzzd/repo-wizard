//! Pin commands before launching an agent. Only harness observations enter a verdict.
use super::trial_sanitize::{sanitize_filename, sanitize_plain};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, path::Path};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CheckClass {
    Tests,
    TypeCheck,
    Build,
    Lint,
    Syntax,
    ExitCodeOnly,
    #[default]
    None,
}

impl CheckClass {
    pub fn label(self) -> &'static str {
        match self {
            Self::Tests => "tests",
            Self::TypeCheck => "type check",
            Self::Build => "build",
            Self::Lint => "lint",
            Self::Syntax => "syntax check",
            Self::ExitCodeOnly => "exit code only",
            Self::None => "none",
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DetectedCheck {
    pub command: Option<String>,
    pub class: CheckClass,
}
pub use detect_check as detect_trial_check;

pub fn detect_check(root: &Path) -> DetectedCheck {
    let has = |p: &str| root.join(p).is_file();
    let read = |p: &str| fs::read_to_string(root.join(p)).unwrap_or_default();
    let tests = |cmd: &str| DetectedCheck {
        command: Some(cmd.into()),
        class: CheckClass::Tests,
    };
    if has("Cargo.toml") {
        return tests("cargo test");
    }
    if has("src-tauri/Cargo.toml") {
        return tests("cargo test --manifest-path src-tauri/Cargo.toml");
    }
    let package: Value = serde_json::from_str(&read("package.json")).unwrap_or_default();
    if package
        .pointer("/scripts/test")
        .and_then(Value::as_str)
        .is_some_and(|s| {
            !s.trim().is_empty() && !s.to_ascii_lowercase().contains("no test specified")
        })
    {
        return tests(if has("pnpm-lock.yaml") {
            "pnpm test"
        } else if has("yarn.lock") {
            "yarn test"
        } else if has("bun.lock") || has("bun.lockb") {
            "bun run test"
        } else {
            "npm test"
        });
    }
    let mut pytest =
        has("pytest.ini") || read("pyproject.toml").contains("[tool.pytest.ini_options]");
    let mut unittest = false;
    for file in fs::read_dir(root.join("tests"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let name = file.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("test_")
            && name.ends_with(".py")
            && file.file_type().is_ok_and(|t| t.is_file())
        {
            let text = fs::read_to_string(file.path()).unwrap_or_default();
            pytest |= text.lines().any(|line| line.starts_with("def test_"));
            unittest |= text.contains("unittest.TestCase") || text.contains("(TestCase)");
        }
    }
    if pytest {
        return tests(if root.join(".venv").is_dir() {
            ".venv/bin/python -m pytest"
        } else if has("uv.lock") {
            "uv run pytest"
        } else {
            "python3 -m pytest"
        });
    }
    if unittest {
        return tests("python3 -m unittest discover -s tests");
    }
    if has("go.mod") {
        return tests("go test ./...");
    }
    if has("gradlew") && (has("build.gradle") || has("build.gradle.kts")) {
        return tests("./gradlew test");
    }
    if has("pom.xml") {
        return tests("mvn -q test");
    }
    if read("Makefile").lines().any(|l| l.starts_with("test:")) {
        return tests("make test");
    }
    if has("tsconfig.json") {
        return DetectedCheck {
            command: Some("npx tsc --noEmit".into()),
            class: CheckClass::TypeCheck,
        };
    }
    DetectedCheck::default()
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CheckSummary {
    pub tests_run: Option<u64>,
    pub zero_tests: bool,
    pub parser: Option<&'static str>,
}
impl CheckSummary {
    fn count(n: u64, parser: &'static str) -> Self {
        Self {
            tests_run: Some(n),
            zero_tests: n == 0,
            parser: Some(parser),
        }
    }
}

fn go_duration(token: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    ["ns", "us", "µs", "ms", "s", "m", "h"].iter().any(|unit| {
        token.strip_suffix(unit).is_some_and(|n| {
            n.split_once('.')
                .map_or_else(|| digits(n), |(whole, part)| digits(whole) && digits(part))
        })
    })
}

fn go_package_ran(line: &str) -> Option<bool> {
    // Keep the parentheses on (cached). TAP also starts a test line with "ok".
    let tokens = line.split_whitespace().collect::<Vec<_>>();
    let tail = match tokens.as_slice() {
        ["?", _, "[no", "test", "files]"] | ["ok" | "?", _, "[no", "tests", "to", "run]"] => {
            return Some(false)
        }
        ["ok", _, time, rest @ ..] if *time == "(cached)" || go_duration(time) => rest,
        _ => return None,
    };
    let no_tests = tail.strip_suffix(&["[no", "tests", "to", "run]"]);
    match no_tests.unwrap_or(tail) {
        [] | ["coverage:", _, "of", "statements", ..] | ["coverage:", "[no", "statements]"] => {
            Some(no_tests.is_none())
        }
        _ => None,
    }
}

pub fn parse_summary(output: &str) -> CheckSummary {
    let clean = sanitize_plain(output);
    let mut result = CheckSummary::default();
    let mut cargo = None::<u64>;
    let mut go = None;
    for line in clean.lines() {
        let line = line.trim().trim_matches('=').trim();
        let words: Vec<_> = line
            .split_whitespace()
            .map(|s| s.trim_matches([',', ';', ':', '(', ')']))
            .collect();
        let after = |key: &str| {
            words.windows(2).find_map(|w| {
                if w[0] == key {
                    w[1].parse::<u64>().ok()
                } else {
                    None
                }
            })
        };
        let before = |key: &str| {
            words.windows(2).find_map(|w| {
                if w[1] == key {
                    w[0].parse::<u64>().ok()
                } else {
                    None
                }
            })
        };
        let count = CheckSummary::count;
        if line.starts_with("test result:") {
            let n = before("passed")
                .unwrap_or_default()
                .saturating_add(before("failed").unwrap_or_default());
            cargo = Some(cargo.unwrap_or_default().saturating_add(n));
        } else if line.starts_with("Ran ") && line.contains(" test") {
            if let Some(n) = after("Ran") {
                result = count(n, "unittest")
            }
        } else if line.starts_with("OK (skipped=") && result.parser == Some("unittest") {
            if let Ok(n) = line[12..].trim_end_matches(')').parse::<u64>() {
                result = count(result.tests_run.unwrap_or(0).saturating_sub(n), "unittest")
            }
        } else if line.contains("NO TESTS RAN") {
            result = count(0, "unittest")
        } else if matches!(words.first(), Some(&"ok" | &"?")) {
            if let Some(ran) = go_package_ran(line) {
                go = Some(go.unwrap_or(false) || ran)
            }
        } else if matches!(words.as_slice(), ["#" | "ℹ", "tests" | "pass", ..]) {
            if let Some(n) = words.get(2).and_then(|s| s.parse().ok()) {
                result = count(n, "node")
            }
        } else if line.contains("No tests found") {
            result = count(0, "jest")
        } else if line.contains("No test files found") {
            result = count(0, "vitest")
        } else if line.contains("Tests run:") {
            if let Some(n) = after("run") {
                result = count(
                    n.saturating_sub(after("Skipped").unwrap_or_default()),
                    "maven",
                )
            }
        } else if line.starts_with("Snapshots:") {
            continue;
        } else if line.starts_with("Tests:") || line.starts_with("Tests ") {
            if before("passed").is_some()
                || before("skipped").is_some()
                || before("total") == Some(0)
            {
                result = count(
                    before("passed").unwrap_or(0),
                    if line.starts_with("Tests:") {
                        "jest"
                    } else {
                        "vitest"
                    },
                );
            }
        } else if let Some(n) = before("passing") {
            result = count(n, "mocha")
        } else if line.contains("collected 0 items") || line.contains("no tests ran") {
            result = count(0, "pytest")
        } else if before("passed").is_some()
            || before("skipped").is_some()
            || before("deselected").is_some()
        {
            result = count(before("passed").unwrap_or(0), "pytest");
        }
    }
    if let Some(n) = cargo {
        return CheckSummary::count(n, "cargo");
    }
    if let Some(ran) = go {
        return CheckSummary {
            tests_run: (!ran).then_some(0),
            zero_tests: !ran,
            parser: Some("go"),
        };
    }
    result
}

pub fn protected_path(path: &str, before: Option<&[u8]>, after: Option<&[u8]>, cmd: &str) -> bool {
    let Some(old) = before else { return false };
    let mut parts = path.rsplit('/');
    let name = parts.next().unwrap_or_default();
    if parts
        .into_iter()
        .any(|p| matches!(p, "test" | "tests" | "__tests__" | "spec" | "__snapshots__"))
    {
        return true;
    }
    match name {
        "package.json" => {
            let scripts = |data: &[u8]| {
                serde_json::from_slice::<Value>(data).map(|v| v.get("scripts").cloned())
            };
            return match (scripts(old), after.map(scripts)) {
                (Ok(a), Some(Ok(b))) => a != b,
                (Ok(None), None) => false,
                _ => true,
            };
        }
        "Makefile" => return cmd.split_whitespace().next() == Some("make"),
        "pytest.ini" | "tox.ini" | "conftest.py" => return true,
        _ => {}
    }
    if [
        "jest.config.",
        "vitest.config.",
        ".mocharc.",
        "playwright.config.",
    ]
    .iter()
    .any(|p| name.starts_with(p))
        || [".snap", "_test.py", "_test.go", "_test.rs", "Test.java"]
            .iter()
            .any(|p| name.ends_with(p))
        || (name.starts_with("test_") && name.ends_with(".py"))
    {
        return true;
    }
    name.rsplit_once('.').is_some_and(|(stem, ext)| match ext {
        "js" | "jsx" | "ts" | "tsx" => stem.ends_with(".test") || stem.ends_with(".spec"),
        "mjs" | "cjs" => stem.ends_with(".test"),
        _ => false,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerdictId {
    Passed,
    PassedProtected,
    NoTestsRan,
    NonTestCheck,
    NotChecked,
    CheckFailed,
    CheckNotRun,
    Stale,
    NoChange,
    RunStopped,
    Refused,
    Applied,
}
pub fn is_green(id: VerdictId) -> bool {
    id == VerdictId::Passed
}

pub fn classify(
    pinned: bool,
    class: CheckClass,
    exit: Option<i32>,
    summary: &CheckSummary,
    protected: bool,
) -> (VerdictId, CheckClass) {
    use VerdictId::*;
    let evidence = if (summary.parser.is_some() && (pinned || class == CheckClass::Tests))
        || (exit != Some(0) && class == CheckClass::Tests)
    {
        CheckClass::Tests
    } else if pinned || class == CheckClass::Tests {
        CheckClass::ExitCodeOnly
    } else {
        class
    };
    let id = match exit {
        None | Some(126 | 127) => CheckNotRun,
        Some(n) if n != 0 => CheckFailed,
        _ if summary.zero_tests => NoTestsRan,
        _ if !pinned && evidence != CheckClass::Tests => NonTestCheck,
        _ if protected => PassedProtected,
        _ => Passed,
    };
    (id, evidence)
}

#[derive(Default)]
pub struct VerdictContext<'a> {
    pub reason: &'a str,
    pub protected: &'a [String],
    pub stale: &'a [String],
    pub count: usize,
    pub class: CheckClass,
    pub partial: bool,
}
pub fn verdict_sentence(id: VerdictId, c: VerdictContext<'_>) -> String {
    use VerdictId::*;
    let names = |items: &[String]| {
        items
            .iter()
            .map(|p| sanitize_filename(p))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let reason = sanitize_filename(c.reason);
    match id {
        Passed => "The check passed in a fresh copy.".into(),
        PassedProtected => format!(
            "The check passed with protected edits to {}.",
            names(c.protected)
        ),
        NoTestsRan => "The check finished without running any tests.".into(),
        NonTestCheck => format!(
            "The {} finished without confirming any tests ran.",
            c.class.label()
        ),
        NotChecked => "No check ran.".into(),
        CheckFailed => "The check failed.".into(),
        CheckNotRun => format!("The check could not run. {reason}"),
        Stale => format!(
            "The folder changed. Review {} and run again.",
            names(c.stale)
        ),
        NoChange => "The agent made no changes.".into(),
        RunStopped => format!("Run stopped. {reason}"),
        Refused => format!("Cannot import this change. {reason}"),
        Applied if c.partial && c.count == 1 => {
            "Applied 1 file without checking this subset. Undo is available.".into()
        }
        Applied if c.partial => format!(
            "Applied {} files without checking this subset. Undo is available.",
            c.count
        ),
        Applied if c.count == 1 => "Applied 1 file. Undo is available.".into(),
        Applied => format!("Applied {} files. Undo is available.", c.count),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Result;
    use CheckClass::*;
    #[test]
    fn detects_runners_from_project_markers() -> Result<()> {
        let cases: &[(&str, &str, &str, CheckClass)] = &[
            ("Cargo.toml", "", "cargo test", Tests),
            (
                "src-tauri/Cargo.toml",
                "",
                "cargo test --manifest-path src-tauri/Cargo.toml",
                Tests,
            ),
            (
                "package.json",
                r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#,
                "",
                None,
            ),
            ("tsconfig.json", "", "npx tsc --noEmit", TypeCheck),
            ("pytest.ini", "", "python3 -m pytest", Tests),
            (
                "pyproject.toml",
                "[tool.pytest.ini_options]",
                "python3 -m pytest",
                Tests,
            ),
            (
                "tests/test_sum.py",
                "def test_sum(): assert 1 + 1 == 3",
                "python3 -m pytest",
                Tests,
            ),
            (
                "tests/test_unit.py",
                "class Math(unittest.TestCase):\n    def test_math(self): pass",
                "python3 -m unittest discover -s tests",
                Tests,
            ),
            ("go.mod", "", "go test ./...", Tests),
            ("Makefile", "test:\n\ttrue", "make test", Tests),
            ("gradlew build.gradle", "", "./gradlew test", Tests),
            ("gradlew build.gradle.kts", "", "./gradlew test", Tests),
            ("pom.xml", "", "mvn -q test", Tests),
            ("README.md", "", "", None),
            ("pytest.ini uv.lock", "", "uv run pytest", Tests),
            (
                "pytest.ini .venv/bin/python",
                "",
                ".venv/bin/python -m pytest",
                Tests,
            ),
        ];
        for &(markers, body, cmd, class) in cases {
            let d = tempfile::tempdir()?;
            for file in markers.split_whitespace() {
                let path = d.path().join(file);
                fs::create_dir_all(path.parent().unwrap())?;
                fs::write(path, body)?;
            }
            let c = detect_check(d.path());
            assert_eq!(
                (c.command.as_deref().unwrap_or(""), c.class),
                (cmd, class),
                "{markers}"
            );
        }
        for (lock, cmd) in [
            ("package-lock.json", "npm test"),
            ("pnpm-lock.yaml", "pnpm test"),
            ("yarn.lock", "yarn test"),
            ("bun.lock", "bun run test"),
            ("bun.lockb", "bun run test"),
        ] {
            let d = tempfile::tempdir()?;
            fs::write(
                d.path().join("package.json"),
                r#"{"scripts":{"test":"runner"}}"#,
            )?;
            fs::write(d.path().join(lock), "")?;
            let c = detect_check(d.path());
            assert_eq!((c.command.as_deref(), c.class), (Some(cmd), Tests));
        }
        Ok(())
    }
    #[test]
    fn counts_only_executed_tests_with_or_without_color() {
        for (text, n) in [
            ("Ran 0 tests in 0.000s\nOK", 0),
            ("NO TESTS RAN", 0),
            ("Ran 12 tests\nOK", 12),
            ("Ran 3 tests\nOK (skipped=3)", 0),
            ("collected 0 items", 0),
            ("no tests ran in 0.01s", 0),
            ("12 passed, 1 skipped in 0.5s", 12),
            ("3 skipped", 0),
            ("5 deselected", 0),
            (
                "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 7 filtered out",
                0,
            ),
            (
                "test result: ok. 3 passed; 0 failed;\ntest result: ok. 4 passed; 0 failed;",
                7,
            ),
            ("ok pkg 0.01s [no tests to run]", 0),
            ("? pkg [no test files]", 0),
            ("# tests 0", 0),
            ("ℹ tests 5\nℹ pass 5", 5),
            ("ℹ tests 5\nℹ pass 0\nℹ skipped 5", 0),
            ("# tests 5\n# pass 5", 5),
            ("# tests 5\n# pass 0\n# skipped 5", 0),
            ("No tests found, exiting with code 0", 0),
            ("Tests: 5 passed, 5 total", 5),
            ("Tests: 5 passed, 5 total\nSnapshots: 2 passed, 2 total", 5),
            ("Tests: 0 passed, 0 total\nSnapshots: 2 passed, 2 total", 0),
            ("No test files found, exiting with code 0", 0),
            ("Tests 12 passed (12)", 12),
            ("0 passing", 0),
            ("5 passing (12ms)", 5),
            ("Tests run: 0, Failures: 0", 0),
            ("Tests run: 12, Failures: 0, Errors: 0, Skipped: 0", 12),
        ] {
            for output in [text.to_owned(), format!("\x1b[32m{text}\x1b[0m")] {
                let summary = parse_summary(&output);
                assert_eq!(
                    (summary.tests_run, summary.zero_tests),
                    (Some(n), n == 0),
                    "{text}"
                );
                for pinned in [true, false] {
                    let id = classify(pinned, Tests, Some(0), &summary, false).0;
                    assert_eq!(
                        id,
                        if n == 0 {
                            VerdictId::NoTestsRan
                        } else {
                            VerdictId::Passed
                        }
                    );
                }
            }
        }
        for color in ["", "\x1b[1;32m"] {
            let go = parse_summary(&format!("{color}ok pkg 0.3s"));
            assert_eq!(
                (go.parser, go.tests_run, go.zero_tests),
                (Some("go"), Option::None, false)
            );
            for output in ["", "unknown summary"] {
                let summary = parse_summary(&format!("{color}{output}"));
                assert_eq!(summary, Default::default());
                assert_eq!(
                    classify(true, Tests, Some(0), &summary, false),
                    (VerdictId::Passed, ExitCodeOnly)
                );
                assert_eq!(
                    classify(false, Tests, Some(0), &summary, false).0,
                    VerdictId::NonTestCheck
                );
            }
        }
    }
    #[test]
    fn tap_and_build_messages_are_not_go_package_results() {
        for (output, tests, verdict) in [
            (
                "ok 1 - x # SKIP\n# tests 1\n# pass 0",
                0,
                VerdictId::NoTestsRan,
            ),
            (
                "ok 1 - a\nok 2 - b\n# tests 2\n# pass 2",
                2,
                VerdictId::Passed,
            ),
        ] {
            let summary = parse_summary(output);
            assert_eq!(summary, CheckSummary::count(tests, "node"));
            assert_eq!(classify(false, Tests, Some(0), &summary, false).0, verdict);
        }
        for output in [
            "ok built the bundle",
            "ok 1 - works",
            "ok pkg 1.s",
            "ok pkg 1s later",
        ] {
            let summary = parse_summary(output);
            assert_eq!(summary, CheckSummary::default(), "{output}");
            assert_eq!(
                classify(false, Tests, Some(0), &summary, false).0,
                VerdictId::NonTestCheck
            );
        }
    }
    #[test]
    fn go_packages_report_executed_or_empty_suites() {
        for output in [
            "ok  example.com/pkg 0.123s",
            "ok\texample.com/pkg\t(cached)",
            "ok  example.com/pkg 0.01s coverage: 50.0% of statements",
            "? other [no test files]\nok pkg 12ms",
        ] {
            let summary = parse_summary(output);
            assert_eq!(summary.parser, Some("go"), "{output}");
            assert!(summary.tests_run.is_none() && !summary.zero_tests);
            assert_eq!(
                classify(false, Tests, Some(0), &summary, false).0,
                VerdictId::Passed
            );
        }
        for output in [
            "?   example.com/pkg [no test files]",
            "?\texample.com/pkg\t[no tests to run]",
            "ok  example.com/pkg [no tests to run]",
            "ok\texample.com/pkg\t1.2s\t[no tests to run]",
        ] {
            assert_eq!(
                parse_summary(output),
                CheckSummary::count(0, "go"),
                "{output}"
            );
        }
    }
    #[test]
    fn existing_tests_and_check_configuration_never_earn_green() {
        let mut names: Vec<String> = [
            "test/a",
            "tests/b",
            "__tests__/c",
            "spec/d",
            "src/test/e",
            "__snapshots__/f",
            "a.snap",
            "test_a.py",
            "a_test.py",
            "conftest.py",
            "a_test.go",
            "a_test.rs",
            "aTest.java",
            "pytest.ini",
            "tox.ini",
            "jest.config.ts",
            "vitest.config.js",
            ".mocharc.yml",
            "playwright.config.ts",
            "Makefile",
            "a.test.cjs",
            "a.test.mjs",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        for ext in ["js", "jsx", "ts", "tsx"] {
            for kind in ["test", "spec"] {
                names.push(format!("a.{kind}.{ext}"));
            }
        }
        for path in names {
            for after in [Option::None, Some(&b"changed"[..]), Some(&b"@skip"[..])] {
                assert!(
                    protected_path(&path, Some(b"original"), after, "make test"),
                    "{path}"
                );
                assert!(!protected_path(&path, Option::None, after, "make test"));
            }
        }
        let pkg = Some(&br#"{"scripts":{"test":"test"}}"#[..]);
        assert!(protected_path("package.json", pkg, Some(b"{}"), "npm test"));
        assert!(!protected_path(
            "package.json",
            pkg,
            Some(br#"{"name":"new","scripts":{"test":"test"}}"#),
            "npm test"
        ));
        assert!(!protected_path(
            "Makefile",
            Some(b""),
            Option::None,
            "cargo test"
        ));
        assert_eq!(
            classify(false, Tests, Some(0), &parse_summary("5 passing"), true).0,
            VerdictId::PassedProtected
        );
    }
    #[test]
    fn an_applied_change_counts_one_file_in_the_singular() {
        let applied = |count, partial| {
            let facts = VerdictContext {
                count,
                partial,
                ..Default::default()
            };
            verdict_sentence(VerdictId::Applied, facts)
        };
        assert_eq!(applied(1, false), "Applied 1 file. Undo is available.");
        assert_eq!(applied(3, false), "Applied 3 files. Undo is available.");
        assert_eq!(
            applied(1, true),
            "Applied 1 file without checking this subset. Undo is available."
        );
        assert_eq!(
            applied(2, true),
            "Applied 2 files without checking this subset. Undo is available."
        );
    }
}
