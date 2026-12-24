use anyhow::{bail, ensure, Result};
use repo_wizard::types::AcpAgentConfig;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::PathBuf,
    process::Command,
};

pub const GOAL: &str = "Give customers 10% off when their order is over $100.";
pub const GOALS: [&str; 3] = [
    GOAL,
    "Now also cap discount at $50.",
    "Actually keep the old behavior for gift cards.",
];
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
        fs::write(&file, text)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(file, fs::Permissions::from_mode(0o644))?;
        }
    }
    let root = root.canonicalize()?;
    if available("git") {
        for args in [
            &["init", "-b", "main"][..],
            &["add", "."],
            &["commit", "-m", "Sample shop"],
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
                "Could not prepare the sample repository"
            );
        }
    }
    let agent = AcpAgentConfig {
        id: AGENT.into(),
        name: AGENT.into(),
        command: env::current_exe()?.to_string_lossy().into_owned(),
        args: agent_args(),
        env: None,
    };
    Ok(Sample {
        root,
        agent,

        _temp: temp,
    })
}

#[cfg(not(test))]
fn agent_args() -> Vec<String> {
    vec!["__sample-agent".into()]
}

// A unit-test binary starts in libtest. Dispatch to the same stdio server in a
// fresh child, so tests do not depend on a pre-existing build of rw.
#[cfg(test)]
fn agent_args() -> Vec<String> {
    vec![
        "--exact".into(),
        "tui::demo::sample_agent_stdio".into(),
        "--nocapture".into(),
    ]
}
#[test]
fn sample_agent_stdio() {
    if env::args().any(|arg| arg == "tui::demo::sample_agent_stdio") {
        serve(&[]).unwrap();
    }
}

pub const EDIT_FILES: [&str; 2] = ["src/cart.js", "src/discounts.js"];

fn edit_sample(target: usize) -> Result<()> {
    let root = env::current_dir()?;
    ensure!(
        root.file_name()
            .is_some_and(|s| s.to_string_lossy().starts_with("agent-")),
        "Expected an agent copy."
    );
    let [cart, discounts] = EDIT_FILES;
    for file in EDIT_FILES {
        ensure!(
            fs::canonicalize(file)? == root.join(file),
            "Unexpected sample path."
        );
    }
    let cart_text = fs::read_to_string(cart)?;
    let discounts_text = fs::read_to_string(discounts)?;
    let add_test = |name: &str, src: &str| -> Result<()> {
        ensure!(
            fs::canonicalize("test")? == root.join("test"),
            "Unexpected sample path."
        );
        fs::File::create_new(name)?.write_all(src.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(name, fs::Permissions::from_mode(0o644))?;
        }
        Ok(())
    };
    let stage = if cart_text.contains("giftCard") {
        3
    } else if discounts_text.contains("Math.min(") {
        2
    } else {
        usize::from(cart_text.contains("discountFor(subtotal)"))
    };
    if target <= stage {
        return Ok(());
    }
    ensure!(stage + 1 == target, "Unexpected sample contents.");
    if discounts_text.contains("Math.min(") {
        let eligible = "  const eligible = items.reduce(\n    (sum, item) => sum + (item.giftCard ? 0 : item.price * item.quantity),\n    0\n  );\n  return subtotal - discountFor(eligible);";
        fs::write(
            cart,
            cart_text.replace("  return subtotal - discountFor(subtotal);", eligible),
        )?;
        return add_test(
            "test/gift.test.js",
            include_str!("../../../samples/shop-app/steps/gift.test.js"),
        );
    }
    if cart_text.contains("discountFor(subtotal)") {
        fs::write(
            discounts,
            discounts_text.replace(
                "Math.round(subtotal * 0.1)",
                "Math.min(5000, Math.round(subtotal * 0.1))",
            ),
        )?;
        return add_test(
            "test/cap.test.js",
            include_str!("../../../samples/shop-app/steps/cap.test.js"),
        );
    }
    ensure!(
        cart_text.contains("return subtotal;") && discounts_text.contains("return 0;"),
        "Unexpected sample content."
    );
    fs::write(
        cart,
        format!(
            "import {{ discountFor }} from './discounts.js';\n\n{}",
            cart_text.replace(
                "return subtotal;",
                "return subtotal - discountFor(subtotal);"
            )
        ),
    )?;
    fs::write(
        discounts,
        format!(
            "const BIG_ORDER = 10000;\n\n{}",
            discounts_text.replace(
                "  return 0;",
                "  if (subtotal > BIG_ORDER) return Math.round(subtotal * 0.1);\n  return 0;"
            )
        ),
    )?;
    Ok(())
}

pub fn serve(args: &[String]) -> Result<()> {
    ensure!(args.is_empty(), "Unexpected sample argument.");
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
                let ask = request["params"]["prompt"][0]["text"]
                    .as_str()
                    .unwrap_or_default();
                let Some(target) = GOALS.iter().rposition(|goal| ask.contains(goal)) else {
                    bail!("Unknown sample instruction.")
                };
                for stage in 1..=target + 1 {
                    edit_sample(stage)?;
                }
                writeln!(
                    out,
                    "{}",
                    json!({"jsonrpc":"2.0","method":"session/update","params":{
                        "sessionId":"sample","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Updated the cart and discount calculation."}}
                    }})
                )?;
                json!({"stopReason":"end_turn"})
            }
            _ => bail!("Unsupported sample method"),
        };
        writeln!(out, "{}", json!({"jsonrpc":"2.0","id":id,"result":result}))?;
        out.flush()?;
    }
    Ok(())
}
