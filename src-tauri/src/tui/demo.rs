use anyhow::{bail, ensure, Result};
use repo_wizard::types::AcpAgentConfig;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    process::Command,
};

pub const GOAL: &str = "Give customers 10% off when their order is over $100.";
pub const TITLE: &str = "10% off orders over $100";
pub const AGENT: &str = "sample-agent";
macro_rules! project {
    ($($name:literal),*) => { &[$(($name, include_str!(concat!("../../../samples/shop-app/project/", $name)))),*] };
}
pub const FILES: &[(&str, &str)] = project!(
    "package.json",
    "README.md",
    "src/cart.js",
    "src/discounts.js",
    "src/format.js",
    "test/cart.test.js",
    "test/discounts.test.js",
    "test/format.test.js",
    "docs/pricing.md"
);

pub struct Sample {
    pub root: PathBuf,
    pub agent: AcpAgentConfig,
    pub node: bool,
    _temp: tempfile::TempDir,
}

pub fn available(program: &str) -> bool {
    Command::new(program)
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
}

pub fn prepare() -> Result<Sample> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("shop-app");
    for (name, text) in FILES {
        let file = root.join(name);
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(file, text)?;
    }
    let root = root.canonicalize()?;
    let reply = temp.path().join("reply/change.md");
    fs::create_dir_all(reply.parent().unwrap())?;
    fs::write(&reply, include_str!("../../../samples/shop-app/change.md"))?;
    if available("git") {
        for args in [
            &["init", "-b", "main"][..],
            &["add", "."],
            &["commit", "-m", "Sample shop"],
            &[
                "worktree",
                "add",
                "-b",
                "wt/free-shipping",
                "../free-shipping",
            ],
        ] {
            let output = Command::new("git")
                .current_dir(&root)
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .env_remove("GIT_INDEX_FILE")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .args([
                    "-c",
                    "user.name=Sample",
                    "-c",
                    "user.email=sample@example.invalid",
                    "-c",
                    "core.hooksPath=/dev/null",
                ])
                .args(args)
                .output()?;
            ensure!(
                output.status.success(),
                "Could not prepare sample worktrees"
            );
        }
    }
    let agent = AcpAgentConfig {
        id: AGENT.into(),
        name: AGENT.into(),
        command: env::current_exe()?.to_string_lossy().into_owned(),
        args: agent_args(&reply),
        env: None,
    };
    Ok(Sample {
        root,
        agent,
        node: available("node"),
        _temp: temp,
    })
}

#[cfg(not(test))]
fn agent_args(reply: &Path) -> Vec<String> {
    vec![
        "__sample-agent".into(),
        "--reply".into(),
        reply.to_string_lossy().into_owned(),
    ]
}

// A unit-test binary starts in libtest. Dispatch to the same stdio server in a
// fresh child, so tests do not depend on a pre-existing build of rw.
#[cfg(test)]
fn agent_args(_: &Path) -> Vec<String> {
    vec![
        "--exact".into(),
        "tui::demo::sample_agent_stdio".into(),
        "--nocapture".into(),
    ]
}
#[test]
fn sample_agent_stdio() {
    if env::args().any(|arg| arg == "tui::demo::sample_agent_stdio") {
        serve(&["--reply".into(), "../reply/change.md".into()]).unwrap();
    }
}

pub fn serve(args: &[String]) -> Result<()> {
    ensure!(
        args.len() == 2 && args[0] == "--reply",
        "Expected --reply FILE"
    );
    let reply = fs::read_to_string(&args[1])?;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let Some(id) = request.get("id") else {
            continue;
        };
        let result = match request["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":1,"agentCapabilities":{},"agentInfo":{"name":AGENT,"version":"1"}})
            }
            Some("session/new") => json!({"sessionId":"sample"}),
            Some("session/set_model") => json!({"modelId":request["params"]["modelId"]}),
            Some("session/prompt") => {
                for chunk in reply.split_inclusive('\n') {
                    writeln!(
                        out,
                        "{}",
                        json!({"jsonrpc":"2.0","method":"session/update","params":{
                            "sessionId":"sample","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":chunk}}
                        }})
                    )?;
                }
                json!({"stopReason":"end_turn"})
            }
            _ => bail!("Unsupported sample method"),
        };
        writeln!(out, "{}", json!({"jsonrpc":"2.0","id":id,"result":result}))?;
        out.flush()?;
    }
    Ok(())
}
