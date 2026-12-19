use crate::types::{CliInstallResult, CliStatusResult};
use anyhow::{anyhow, Result};
use std::env;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use tokio::fs;
#[cfg(unix)]
use tokio::io::AsyncWriteExt;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

fn resolve_home_dir() -> Result<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("Could not resolve home directory"))
}

fn shim_dir_for_home(home_dir: &Path) -> PathBuf {
    home_dir.join(".repo-wizard").join("bin")
}

#[cfg(windows)]
fn get_shim_path(shim_dir: &Path) -> PathBuf {
    shim_dir.join("repowizard.cmd")
}

#[cfg(unix)]
fn get_shim_path(shim_dir: &Path) -> PathBuf {
    shim_dir.join("repowizard")
}

fn normalize_path_component(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

fn is_dir_in_path_var(dir: &Path, path_var: Option<&OsStr>) -> bool {
    let Some(path_var) = path_var else {
        return false;
    };
    let target = normalize_path_component(dir);
    env::split_paths(path_var).any(|p| normalize_path_component(&p) == target)
}

#[cfg(unix)]
fn escape_posix_double_quoted(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '"' | '\\' | '$' | '`' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

#[cfg(unix)]
async fn add_shim_dir_to_unix_profile(
    shim_dir: &Path,
    home_dir: &Path,
    path_var: Option<&OsStr>,
    shell: &str,
) -> Result<Option<PathBuf>> {
    if is_dir_in_path_var(shim_dir, path_var) {
        return Ok(None);
    }

    let shim_dir_str = shim_dir.to_string_lossy();
    let escaped_dir = escape_posix_double_quoted(&shim_dir_str);

    let (profile_rel, export_line) = if shell.contains("fish") {
        (
            PathBuf::from(".config/fish/config.fish"),
            format!("\nfish_add_path \"{escaped_dir}\"\n"),
        )
    } else {
        let rel = if shell.contains("zsh") {
            PathBuf::from(".zshrc")
        } else if shell.contains("bash") {
            PathBuf::from(".bashrc")
        } else {
            PathBuf::from(".profile")
        };
        (rel, format!("\nexport PATH=\"{escaped_dir}:$PATH\"\n"))
    };

    let profile_path = home_dir.join(profile_rel);

    if profile_path.exists() {
        let content = fs::read_to_string(&profile_path).await?;
        if !content.contains(shim_dir_str.as_ref()) && !content.contains(&escaped_dir) {
            let mut file = fs::OpenOptions::new()
                .append(true)
                .open(&profile_path)
                .await?;
            file.write_all(export_line.as_bytes()).await?;
        }
    } else {
        if let Some(parent) = profile_path.parent() {
            fs::create_dir_all(parent).await?;
        }
        fs::write(&profile_path, &export_line).await?;
    }

    Ok(Some(profile_path))
}

#[cfg(any(windows, test))]
fn build_windows_install_message(shim_path: &Path, shim_dir: &Path, in_path: bool) -> String {
    let shim_path_str = shim_path.display();
    let shim_dir_str = shim_dir.display();
    if in_path {
        format!(
            "Desktop launcher installed at {shim_path_str}. {shim_dir_str} is already in your PATH."
        )
    } else {
        format!(
            "Desktop launcher installed at {shim_path_str}. To run 'repowizard' from any terminal, add {shim_dir_str} to your User PATH (Settings -> System -> Advanced system settings -> Environment Variables -> User variables -> Path) and restart your terminal."
        )
    }
}

#[cfg(unix)]
fn build_unix_install_message(
    shim_path: &Path,
    profile_updated: Option<&Path>,
    in_path: bool,
) -> String {
    let shim_path_str = shim_path.display();
    if in_path {
        format!("Desktop launcher installed at {shim_path_str} and ready to use.")
    } else if let Some(profile) = profile_updated {
        format!(
            "Desktop launcher installed at {shim_path_str}. Added its directory to {}. Restart your terminal or source the profile to use 'repowizard'.",
            profile.display()
        )
    } else {
        format!(
            "Desktop launcher installed at {shim_path_str}. Restart your terminal for PATH changes to take effect."
        )
    }
}

fn get_cli_status_with(home_dir: Option<&Path>, path_var: Option<&OsStr>) -> CliStatusResult {
    if let Some(path_var) = path_var {
        for p in env::split_paths(path_var) {
            if get_shim_path(&p).is_file() {
                return CliStatusResult {
                    status: "installed".to_string(),
                    error: None,
                };
            }
        }
    }

    if let Some(home) = home_dir {
        let shim_dir = shim_dir_for_home(home);
        if get_shim_path(&shim_dir).is_file() {
            return CliStatusResult {
                status: "installed".to_string(),
                error: None,
            };
        }
    }

    CliStatusResult {
        status: "not_installed".to_string(),
        error: None,
    }
}

pub fn get_cli_status() -> CliStatusResult {
    let home_dir = resolve_home_dir().ok();
    let path_var = env::var_os("PATH");
    get_cli_status_with(home_dir.as_deref(), path_var.as_deref())
}

async fn install_cli_shim_with(
    exe_path: &Path,
    home_dir: &Path,
    path_var: Option<&OsStr>,
    #[cfg_attr(windows, allow(unused_variables))] shell: &str,
) -> Result<CliInstallResult> {
    let exe_path_str = exe_path.to_string_lossy();
    let shim_dir = shim_dir_for_home(home_dir);
    fs::create_dir_all(&shim_dir).await?;

    let shim_path = get_shim_path(&shim_dir);

    #[cfg(windows)]
    let script_content = format!("@echo off\r\n\"{}\" %*\r\n", exe_path_str);

    #[cfg(unix)]
    let script_content = format!(
        "#!/bin/sh\nexec \"{}\" \"$@\"\n",
        escape_posix_double_quoted(&exe_path_str)
    );

    fs::write(&shim_path, &script_content).await?;

    #[cfg(unix)]
    {
        let perms = std::fs::Permissions::from_mode(0o755);
        fs::set_permissions(&shim_path, perms).await?;
    }

    let in_path = is_dir_in_path_var(&shim_dir, path_var);

    #[cfg(unix)]
    let message = {
        let profile_updated =
            add_shim_dir_to_unix_profile(&shim_dir, home_dir, path_var, shell).await?;
        build_unix_install_message(&shim_path, profile_updated.as_deref(), in_path)
    };

    #[cfg(windows)]
    let message = build_windows_install_message(&shim_path, &shim_dir, in_path);

    Ok(CliInstallResult { message })
}

pub async fn install_cli_shim() -> Result<CliInstallResult> {
    let exe_path = env::current_exe()?;
    let home_dir = resolve_home_dir()?;
    let path_var = env::var_os("PATH");
    let shell = env::var("SHELL").unwrap_or_else(|_| "sh".to_string());
    install_cli_shim_with(&exe_path, &home_dir, path_var.as_deref(), &shell).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn get_cli_status_detects_shim_in_home_before_path_reload() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path();

        let before = get_cli_status_with(Some(home), Some(OsStr::new("")));
        assert_eq!(before.status, "not_installed");
        assert!(before.error.is_none());

        let shim_dir = shim_dir_for_home(home);
        std::fs::create_dir_all(&shim_dir)?;
        std::fs::write(get_shim_path(&shim_dir), "#!/bin/sh\n")?;

        let after = get_cli_status_with(Some(home), Some(OsStr::new("")));
        assert_eq!(after.status, "installed");
        assert!(after.error.is_none());
        Ok(())
    }

    #[test]
    fn get_cli_status_detects_shim_from_path_even_without_home() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let bin_dir = temp.path().join("custom bin");
        std::fs::create_dir_all(&bin_dir)?;
        std::fs::write(get_shim_path(&bin_dir), "shim")?;

        let path_var = env::join_paths([&bin_dir])?;
        let status = get_cli_status_with(None, Some(path_var.as_os_str()));
        assert_eq!(status.status, "installed");
        Ok(())
    }

    #[tokio::test]
    async fn install_cli_shim_writes_shim_and_updates_profiles_without_duplicates() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().join("home with spaces");
        std::fs::create_dir_all(&home)?;
        let exe = temp.path().join("Repo Wizard.app").join("repo-wizard");

        let res =
            install_cli_shim_with(&exe, &home, Some(OsStr::new("/usr/bin")), "/bin/zsh").await?;
        let shim_dir = shim_dir_for_home(&home);
        let shim_path = get_shim_path(&shim_dir);
        assert!(shim_path.is_file());
        assert!(res.message.contains(&shim_path.display().to_string()));

        let status = get_cli_status_with(Some(&home), Some(OsStr::new("/usr/bin")));
        assert_eq!(status.status, "installed");

        #[cfg(unix)]
        {
            let content = std::fs::read_to_string(&shim_path)?;
            assert!(content.contains(&exe.to_string_lossy().to_string()));
            let mode = std::fs::metadata(&shim_path)?.permissions().mode();
            assert_eq!(mode & 0o111, 0o111);

            let zshrc = home.join(".zshrc");
            let first_profile = std::fs::read_to_string(&zshrc)?;
            assert!(first_profile.contains(&shim_dir.to_string_lossy().to_string()));

            // Repeat install should be idempotent and not duplicate PATH entry.
            install_cli_shim_with(&exe, &home, Some(OsStr::new("/usr/bin")), "/bin/zsh").await?;
            let second_profile = std::fs::read_to_string(&zshrc)?;
            assert_eq!(first_profile, second_profile);

            // Fish shell writes fish_add_path into config.fish.
            install_cli_shim_with(&exe, &home, Some(OsStr::new("/usr/bin")), "/usr/bin/fish")
                .await?;
            let fish_cfg = std::fs::read_to_string(home.join(".config/fish/config.fish"))?;
            assert!(fish_cfg.contains("fish_add_path"));

            // If shim_dir is already in PATH, profile is not touched.
            let bash_home = temp.path().join("bash-home");
            std::fs::create_dir_all(&bash_home)?;
            let bash_shim_dir = shim_dir_for_home(&bash_home);
            let existing_path: OsString = env::join_paths([&bash_shim_dir])?;
            let already_res = install_cli_shim_with(
                &exe,
                &bash_home,
                Some(existing_path.as_os_str()),
                "/bin/bash",
            )
            .await?;
            assert!(!bash_home.join(".bashrc").exists());
            assert!(already_res.message.contains("ready to use"));
        }

        Ok(())
    }

    #[test]
    fn windows_install_message_guides_user_path_without_setx() {
        let shim_dir = Path::new(r"C:\Users\alice\.repo-wizard\bin");
        let shim_path = Path::new(r"C:\Users\alice\.repo-wizard\bin\repowizard.cmd");

        let not_in_path = build_windows_install_message(shim_path, shim_dir, false);
        assert!(not_in_path.contains("repowizard.cmd"));
        assert!(not_in_path.contains("User PATH"));
        assert!(!not_in_path.to_ascii_lowercase().contains("setx"));

        let in_path = build_windows_install_message(shim_path, shim_dir, true);
        assert!(in_path.contains("already in your PATH"));
    }
}
