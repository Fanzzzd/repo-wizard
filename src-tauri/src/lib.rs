#[cfg(feature = "desktop")]
mod commands;
// entropy_meter::score_patch_entropy has a private-library dead_code
// expectation. Its compatibility API is now reachable by the rw binary.
#[cfg_attr(not(test), allow(unfulfilled_lint_expectations))]
pub mod core;
#[cfg(feature = "desktop")]
pub mod error;
pub mod services;
pub mod types;

#[cfg(feature = "desktop")]
use tauri::Emitter;
#[cfg(feature = "desktop")]
use tauri_plugin_log::{Builder as LogBuilder, Target, TargetKind};

#[cfg(feature = "desktop")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[derive(Clone, serde::Serialize)]
    struct SingleInstancePayload {
        args: Vec<String>,
        cwd: String,
    }
    const EXIT_GRACE: std::time::Duration = std::time::Duration::from_secs(4);

    if services::trial_engine::recover_interrupted().is_err() {
        eprintln!("An interrupted trial needs recovery. Reopen the affected folder for details.");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            app.emit("single-instance", SingleInstancePayload { args: argv, cwd })
                .unwrap();
        }))
        .plugin(tauri_plugin_cli::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(
            LogBuilder::default()
                .target(Target::new(TargetKind::LogDir {
                    file_name: Some("repo-wizard".to_string()),
                }))
                .target(Target::new(TargetKind::Webview))
                .build(),
        )
        .plugin(tauri_plugin_http::init())
        // A destroyed window can no longer release its shells or stop its
        // run itself. Shell ids carry the window label and runs are claimed
        // under it, so other windows keep theirs.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                services::pty_service::kill_pty_prefix(&format!("shell:{}:", window.label()));
                services::trial_owner::release(window.label());
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::check_for_updates,
            commands::install_update,
            commands::open_project_window,
            commands::create_new_window,
            commands::close_window,
            commands::list_directory_recursive,
            commands::get_relative_path,
            commands::read_file_content,
            commands::read_file_as_base64,
            commands::is_binary_file,
            commands::write_file_content,
            commands::create_file_exclusive,
            commands::delete_file_if_matches,
            commands::delete_file,
            commands::move_file,
            commands::backup_files,
            commands::revert_file_from_backup,
            commands::read_file_from_backup,
            commands::delete_backup,
            commands::parse_changes_from_markdown,
            commands::is_git_repository,
            commands::get_git_status,
            commands::get_recent_commits,
            commands::get_git_diff,
            commands::list_worktrees,
            commands::create_worktree,
            commands::worktree_is_clean,
            commands::remove_worktree,
            commands::resolve_path,
            commands::start_pty_session,
            commands::resize_pty,
            commands::write_to_pty,
            commands::ack_pty,
            commands::kill_pty,
            commands::kill_all_pty,
            commands::run_check,
            commands::cancel_check,
            commands::get_cli_status,
            commands::install_cli_shim,
            commands::start_watching,
            commands::stop_watching,
            commands::search_files,
            commands::analyze_markdown_response,
            commands::summon_related_context,
            commands::skeletonize_file,
            commands::get_evokit_summary,
            commands::cast_incantation_context,
            commands::get_repo_constellation,
            commands::discover_acp_agents,
            commands::probe_acp_agent,
            commands::run_acp_prompt,
            commands::detect_verify_command,
            commands::detect_trial_check,
            commands::get_folder_trust,
            commands::acknowledge_folder_trust,
            commands::trial_trust_notice,
            commands::run_trial,
            commands::refine_trial,
            commands::cancel_trial,
            commands::answer_trial_permission,
            commands::accept_trial,
            commands::undo_trial,
            commands::finish_trial,
            commands::discard_trial,
            commands::reclaim_trial_state,
            commands::get_trial,
            commands::trial_files,
            commands::open_or_create_task,
            commands::list_tasks,
            commands::get_task,
            commands::view_step,
            commands::step_files,
            commands::use_step,
            commands::task_result,
            commands::task_accept,
            commands::task_undo_write,
            commands::task_clear_pending,
            commands::task_delete,
            commands::task_run_step,
            commands::task_replay_step,
            commands::task_retry_step,
            commands::task_recheck_step,
            commands::task_amend_step,
            commands::cancel_acp_run,
            commands::analyze_repo_archaeology
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                services::trial_engine::stop_all_trials();
                services::pty_service::kill_all_pty();
                // Stopping only asks. The process must outlive the request
                // long enough for each run to end its process groups, remove
                // its copies and record that it was stopped.
                services::trial_owner::settle(EXIT_GRACE);
            }
        });
}
