use crate::core::{fs_utils, path_utils};
use crate::error::Result;
use crate::services::{
    acp_service, archaeology_service, check_service, cli_service, context_graph_service,
    evokit_service, file_search_service, git_service, project_service, pty_service, review_service,
    trial_check, trial_engine, trial_lock,
    trial_owner::{self, Work},
    trial_task as task, watcher_service,
};
use crate::types::{
    AcpAgentConfig, AcpDiscoveredAgent, AcpProbeResult, AcpStreamEvent, ArenaAnalysis,
    ChangeOperation, CliInstallResult, CliStatusResult, Commit, DiffOption, EvoProjectSummary,
    FileNode, GitStatus, IgnoreSettings, IncantationResult, RepoArchaeology, RepoConstellation,
    SearchResult, SkeletonResult, SummonedFile,
};
use base64::{engine::general_purpose, Engine as _};
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;
use uuid::Uuid;

#[derive(serde::Serialize)]
pub struct UpdateStatus {
    current_version: String,
    available: bool,
    version: Option<String>,
    body: Option<String>,
}

async fn available_update(app: &tauri::AppHandle) -> Result<Option<tauri_plugin_updater::Update>> {
    app.updater()
        .map_err(|_| anyhow::anyhow!("The updater is unavailable."))?
        .check()
        .await
        .map_err(|_| anyhow::anyhow!("Could not check for updates. Try again later.").into())
}

#[tauri::command]
pub async fn check_for_updates(app: tauri::AppHandle) -> Result<UpdateStatus> {
    let update = available_update(&app).await?;
    Ok(UpdateStatus {
        current_version: app.package_info().version.to_string(),
        available: update.is_some(),
        version: update.as_ref().map(|u| u.version.clone()),
        body: update.and_then(|u| u.body),
    })
}

#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<()> {
    // All desktop windows share one installation.
    static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _install = INSTALL
        .try_lock()
        .map_err(|_| anyhow::anyhow!("An update is already installing."))?;
    let update = available_update(&app)
        .await?
        .ok_or_else(|| anyhow::anyhow!("No update is available."))?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|_| anyhow::anyhow!("Could not install the update. Try again later."))?;
    app.restart()
}

#[tauri::command]
pub async fn open_project_window(app: tauri::AppHandle, root_path: String) -> Result<()> {
    let window_label = format!(
        "project-{}",
        general_purpose::URL_SAFE_NO_PAD.encode(&root_path)
    );
    if let Some(window) = app.get_webview_window(&window_label) {
        window.set_focus()?;
        return Ok(());
    }

    let root_path_json = serde_json::to_string(&root_path)?;
    let init_script = format!("window.__RPO_WIZ_PROJECT_ROOT__ = {};", root_path_json);

    tauri::WebviewWindowBuilder::new(
        &app,
        window_label,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("Repo Wizard")
    .initialization_script(&init_script)
    .inner_size(1200.0, 800.0)
    .build()?;

    Ok(())
}

#[tauri::command]
pub async fn create_new_window(app: tauri::AppHandle) -> Result<()> {
    let label = format!("main-{}", Uuid::new_v4());
    tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
        .title("Repo Wizard")
        .inner_size(1200.0, 800.0)
        .build()?;
    Ok(())
}

#[tauri::command]
pub async fn close_window(window: tauri::Window) -> Result<()> {
    window.close()?;
    Ok(())
}

#[tauri::command]
pub async fn list_directory_recursive(path: String, settings: IgnoreSettings) -> Result<FileNode> {
    Ok(project_service::list_directory_recursive(&PathBuf::from(path), settings).await?)
}

#[tauri::command]
pub fn get_relative_path(full_path: String, root_path: String) -> Result<String> {
    Ok(path_utils::get_relative_path(
        &PathBuf::from(full_path),
        &PathBuf::from(root_path),
    )?)
}

#[tauri::command]
pub async fn read_file_as_base64(path: String) -> Result<String> {
    let bytes = project_service::read_file_bytes(&PathBuf::from(path)).await?;
    Ok(general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub async fn read_file_content(path: String) -> Result<String> {
    Ok(project_service::read_file_content(&PathBuf::from(path)).await?)
}

#[tauri::command]
pub async fn is_binary_file(path: String) -> Result<bool> {
    Ok(project_service::is_binary(&PathBuf::from(path)).await?)
}

#[tauri::command]
pub async fn write_file_content(path: String, content: String) -> Result<()> {
    project_service::write_file_content(&PathBuf::from(path), &content).await?;
    Ok(())
}

#[tauri::command]
pub async fn create_file_exclusive(path: String, content: String) -> Result<()> {
    fs_utils::create_file_exclusive(Path::new(&path), &content).await?;
    Ok(())
}

#[tauri::command]
pub async fn delete_file_if_matches(path: String, expected_content: Option<String>) -> Result<()> {
    fs_utils::delete_file_if_matches(Path::new(&path), expected_content.as_deref()).await?;
    Ok(())
}

#[tauri::command]
pub async fn delete_file(file_path: String) -> Result<()> {
    project_service::delete_file(&PathBuf::from(file_path)).await?;
    Ok(())
}

#[tauri::command]
pub async fn move_file(from: String, to: String) -> Result<()> {
    project_service::move_file(&PathBuf::from(from), &PathBuf::from(to)).await?;
    Ok(())
}

#[tauri::command]
pub async fn backup_files(root_path: String, file_paths: Vec<String>) -> Result<String> {
    let root = PathBuf::from(root_path);
    let paths = file_paths.into_iter().map(PathBuf::from).collect();
    Ok(review_service::backup_files(&root, paths).await?)
}

#[tauri::command]
pub async fn revert_file_from_backup(
    root_path: String,
    backup_id: String,
    relative_path: String,
) -> Result<()> {
    review_service::revert_file_from_backup(
        &PathBuf::from(root_path),
        &backup_id,
        &PathBuf::from(relative_path),
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn read_file_from_backup(backup_id: String, relative_path: String) -> Result<String> {
    Ok(review_service::read_file_from_backup(&backup_id, &PathBuf::from(relative_path)).await?)
}

#[tauri::command]
pub async fn delete_backup(backup_id: String) -> Result<()> {
    review_service::delete_backup(&backup_id).await?;
    Ok(())
}

#[tauri::command]
pub async fn parse_changes_from_markdown(
    markdown: String,
    root_path: String,
) -> Result<Vec<ChangeOperation>> {
    Ok(review_service::process_markdown_changes(&markdown, &root_path).await?)
}

#[tauri::command]
pub async fn is_git_repository(path: String) -> Result<bool> {
    Ok(git_service::is_git_repository(&PathBuf::from(path)).await?)
}

#[tauri::command]
pub async fn get_git_status(repo_path: String) -> Result<GitStatus> {
    Ok(git_service::get_git_status(&PathBuf::from(repo_path)).await?)
}

#[tauri::command]
pub async fn get_recent_commits(repo_path: String, count: u32) -> Result<Vec<Commit>> {
    Ok(git_service::get_recent_commits(&PathBuf::from(repo_path), count).await?)
}

#[tauri::command]
pub async fn get_git_diff(repo_path: String, option: DiffOption) -> Result<String> {
    Ok(git_service::get_git_diff(&PathBuf::from(repo_path), option).await?)
}

#[tauri::command]
pub async fn list_worktrees(repo_path: String) -> Result<Vec<git_service::WorktreeInfo>> {
    Ok(git_service::list_worktrees(Path::new(&repo_path)).await?)
}

#[tauri::command]
pub async fn create_worktree(
    repo_path: String,
    branch_name: String,
    base_ref: Option<String>,
) -> Result<git_service::WorktreeInfo> {
    Ok(
        git_service::create_worktree(Path::new(&repo_path), &branch_name, base_ref.as_deref())
            .await?,
    )
}

#[tauri::command]
pub async fn worktree_is_clean(worktree_path: PathBuf) -> Result<bool> {
    Ok(git_service::worktree_is_clean(&worktree_path).await?)
}

#[tauri::command]
pub async fn remove_worktree(repo_path: String, worktree_path: String, force: bool) -> Result<()> {
    let path = Path::new(&worktree_path);
    let _lock = path
        .exists()
        .then(|| trial_lock::TrialLock::acquire(path, "Desktop"))
        .transpose()?;
    Ok(
        git_service::remove_worktree(Path::new(&repo_path), Path::new(&worktree_path), force)
            .await?,
    )
}

#[tauri::command]
pub async fn resolve_path(path: String, cwd: Option<String>) -> Result<String> {
    Ok(path_utils::resolve_path(&path, cwd)?)
}

#[tauri::command]
pub async fn start_pty_session(
    start: pty_service::PtyStart,
    on_event: Channel<pty_service::PtyEvent>,
) -> Result<()> {
    Ok(pty_service::start_pty_session(start, on_event).await?)
}

#[tauri::command]
pub fn resize_pty(session_id: String, rows: u16, cols: u16) -> Result<()> {
    Ok(pty_service::resize_pty(&session_id, rows, cols)?)
}

#[tauri::command]
pub async fn write_to_pty(session_id: String, data: Vec<u8>) -> Result<()> {
    tokio::task::spawn_blocking(move || pty_service::write_to_pty(&session_id, &data))
        .await
        .map_err(anyhow::Error::from)??;
    Ok(())
}

#[tauri::command]
pub fn ack_pty(session_id: String, bytes: u64) {
    pty_service::ack_pty(&session_id, bytes);
}

#[tauri::command]
pub fn kill_pty(session_id: String) -> Result<()> {
    Ok(pty_service::kill_pty(&session_id)?)
}

#[tauri::command]
pub fn kill_all_pty() {
    pty_service::kill_all_pty();
}

#[tauri::command]
pub async fn run_check(
    window: tauri::Window,
    req: check_service::CheckRequest,
    on_event: Channel<check_service::CheckEvent>,
) -> Result<check_service::CheckOutcome> {
    let claim = trial_owner::claim(window.label());
    let out = claim.cover(Work::Check, &req.run_id, move |event| {
        let _ = on_event.send(event);
    });
    Ok(check_service::run_check(req, out).await?)
}

#[tauri::command]
pub fn cancel_check(run_id: String) {
    check_service::cancel_check(&run_id);
}

#[tauri::command]
pub async fn get_cli_status() -> Result<CliStatusResult> {
    Ok(cli_service::get_cli_status())
}

#[tauri::command]
pub async fn install_cli_shim() -> Result<CliInstallResult> {
    Ok(cli_service::install_cli_shim().await?)
}

#[tauri::command]
pub async fn start_watching(
    app_handle: tauri::AppHandle,
    root_path: String,
    settings: IgnoreSettings,
) -> Result<()> {
    watcher_service::start_watching(app_handle, &PathBuf::from(root_path), settings)?;
    Ok(())
}

#[tauri::command]
pub async fn stop_watching(root_path: String) -> Result<()> {
    watcher_service::stop_watching(&PathBuf::from(root_path));
    Ok(())
}

#[tauri::command]
pub async fn search_files(
    query: String,
    root_path: String,
    settings: IgnoreSettings,
    limit: Option<usize>,
) -> Result<Vec<SearchResult>> {
    Ok(
        file_search_service::search_files(&PathBuf::from(root_path), &query, settings, limit)
            .await?,
    )
}

#[tauri::command]
pub async fn analyze_markdown_response(
    markdown: String,
    root_path: String,
) -> Result<ArenaAnalysis> {
    Ok(review_service::analyze_markdown_response(&markdown, &root_path).await?)
}

#[tauri::command]
pub async fn summon_related_context(
    root_path: String,
    selected_paths: Vec<String>,
    settings: IgnoreSettings,
    limit: Option<usize>,
) -> Result<Vec<SummonedFile>> {
    Ok(context_graph_service::summon_related_context(
        &PathBuf::from(root_path),
        selected_paths,
        settings,
        limit,
    )
    .await?)
}

#[tauri::command]
pub async fn skeletonize_file(path: String) -> Result<SkeletonResult> {
    Ok(context_graph_service::skeletonize_file(&PathBuf::from(path)).await?)
}

#[tauri::command]
pub async fn get_evokit_summary(root_path: String) -> Result<EvoProjectSummary> {
    Ok(evokit_service::get_evokit_summary(&PathBuf::from(root_path)).await?)
}

#[tauri::command]
pub async fn cast_incantation_context(
    root_path: String,
    prompt: String,
    settings: IgnoreSettings,
    max_full: Option<usize>,
    max_skeleton: Option<usize>,
) -> Result<IncantationResult> {
    Ok(context_graph_service::cast_incantation_context(
        &PathBuf::from(root_path),
        prompt,
        settings,
        max_full,
        max_skeleton,
    )
    .await?)
}

#[tauri::command]
pub async fn get_repo_constellation(
    root_path: String,
    settings: IgnoreSettings,
    max_nodes: Option<usize>,
) -> Result<RepoConstellation> {
    Ok(context_graph_service::get_repo_constellation(
        &PathBuf::from(root_path),
        settings,
        max_nodes,
    )
    .await?)
}

#[tauri::command]
pub async fn discover_acp_agents() -> Result<Vec<AcpDiscoveredAgent>> {
    Ok(acp_service::discover_acp_agents())
}

#[tauri::command]
pub async fn probe_acp_agent(config: AcpAgentConfig, root_path: String) -> Result<AcpProbeResult> {
    Ok(acp_service::probe_acp_agent(config, &PathBuf::from(root_path)).await?)
}

#[tauri::command]
pub async fn run_acp_prompt(
    run_id: String,
    config: AcpAgentConfig,
    root_path: String,
    prompt: String,
    model_id: Option<String>,
    staging_guard: Option<bool>,
    on_event: Channel<AcpStreamEvent>,
) -> Result<String> {
    Ok(acp_service::run_acp_prompt(
        run_id,
        config,
        &PathBuf::from(root_path),
        prompt,
        model_id,
        staging_guard.unwrap_or(true),
        on_event,
    )
    .await?)
}

#[tauri::command]
pub fn detect_verify_command(root_path: String) -> Option<String> {
    trial_check::detect_check(Path::new(&root_path)).command
}

#[tauri::command]
pub fn detect_trial_check(root_path: PathBuf) -> trial_check::DetectedCheck {
    trial_check::detect_check(&root_path)
}
#[tauri::command]
pub fn get_folder_trust(root_path: PathBuf) -> Result<bool> {
    Ok(trial_engine::get_folder_trust(&root_path)?)
}
#[tauri::command]
pub fn acknowledge_folder_trust(root_path: PathBuf) -> Result<()> {
    Ok(trial_engine::acknowledge_folder_trust(&root_path)?)
}
#[tauri::command]
pub fn trial_trust_notice() -> &'static str {
    trial_engine::TRUST_NOTICE
}
#[tauri::command]
pub async fn run_trial(
    window: tauri::Window,
    req: trial_engine::TrialRequest,
    on_event: Channel<trial_engine::TrialEvent>,
) -> Result<trial_engine::TrialReceipt> {
    let claim = trial_owner::claim(window.label());
    let out = claim.cover(Work::Trial, &req.run_id, move |event| {
        let _ = on_event.send(event);
    });
    Ok(trial_engine::run_trial(req, "Desktop", out).await?)
}
#[tauri::command]
pub async fn refine_trial(
    window: tauri::Window,
    req: trial_engine::TrialRequest,
    trial_id: String,
    on_event: Channel<trial_engine::TrialEvent>,
) -> Result<trial_engine::TrialReceipt> {
    let claim = trial_owner::claim(window.label());
    let out = claim.cover(Work::Trial, &req.run_id, move |event| {
        let _ = on_event.send(event);
    });
    Ok(trial_engine::refine_trial(req, &trial_id, "Desktop", out).await?)
}
#[tauri::command]
pub fn answer_trial_permission(request_id: String, allow: bool) -> bool {
    trial_engine::answer_trial_permission(&request_id, allow)
}
#[tauri::command]
pub fn cancel_trial(run_id: String) -> bool {
    trial_engine::cancel_trial(&run_id)
}
#[tauri::command]
pub async fn accept_trial(
    trial_id: String,
    allow_non_green: bool,
    subset_paths: Option<Vec<String>>,
) -> Result<trial_engine::TrialReceipt> {
    Ok(trial_engine::accept_trial(
        &trial_id,
        allow_non_green,
        subset_paths,
    )?)
}
#[tauri::command]
pub async fn undo_trial(trial_id: String) -> Result<trial_engine::UndoResult> {
    Ok(trial_engine::undo_trial(&trial_id)?)
}
// Done keeps the undo journal of an applied trial. Discard deletes a change
// that was never written.
#[tauri::command]
pub async fn finish_trial(root_path: PathBuf, trial_id: String) -> Result<()> {
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(trial_engine::finish_trial(&lock, &trial_id)?)
}
#[tauri::command]
pub async fn discard_trial(root_path: PathBuf, trial_id: String) -> Result<()> {
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(trial_engine::discard_trial(&lock, &trial_id)?)
}
#[tauri::command]
pub async fn reclaim_trial_state(root_path: PathBuf) -> Result<Option<trial_engine::TrialReceipt>> {
    Ok(trial_engine::reclaim_trial_state(&root_path)?)
}
#[tauri::command]
pub async fn get_trial(root_path: PathBuf, trial_id: String) -> Result<trial_engine::TrialReceipt> {
    Ok(trial_engine::get_trial(&root_path, &trial_id)?)
}
#[tauri::command]
pub async fn trial_files(
    root_path: PathBuf,
    trial_id: String,
) -> Result<Vec<trial_engine::TrialFile>> {
    Ok(trial_engine::trial_files(&root_path, &trial_id)?)
}

#[tauri::command]
pub async fn cancel_acp_run(run_id: String) -> Result<bool> {
    Ok(acp_service::cancel_acp_run(&run_id))
}

#[tauri::command]
pub async fn analyze_repo_archaeology(
    root_path: String,
    max_commits: Option<usize>,
) -> Result<RepoArchaeology> {
    let root = PathBuf::from(root_path);
    Ok(tokio::task::spawn_blocking(move || {
        archaeology_service::analyze_repo_archaeology(&root, max_commits)
    })
    .await
    .map_err(anyhow::Error::from)??)
}

#[tauri::command]
pub async fn open_or_create_task(
    root_path: PathBuf,
    task_id: Option<String>,
    force_new: bool,
) -> Result<task::OpenedTask> {
    Ok(task::open_or_create_task(
        &root_path,
        task_id.as_deref(),
        force_new,
    )?)
}

#[tauri::command]
pub async fn list_tasks(root_path: PathBuf) -> Result<Vec<task::Task>> {
    Ok(task::list_tasks(&root_path)?)
}

#[tauri::command]
pub async fn get_task(root_path: PathBuf, task_id: String) -> Result<task::Task> {
    Ok(task::get_task(&root_path, &task_id)?)
}

#[tauri::command]
pub async fn view_step(
    root_path: PathBuf,
    task_id: String,
    step_id: String,
) -> Result<task::StepView> {
    Ok(task::view_step(&root_path, &task_id, &step_id)?)
}

#[tauri::command]
pub async fn step_files(
    root_path: PathBuf,
    task_id: String,
    from_step: Option<String>,
    to_step: String,
) -> Result<Vec<task::StepFile>> {
    Ok(task::step_files(
        &root_path,
        &task_id,
        from_step.as_deref(),
        &to_step,
    )?)
}

#[tauri::command]
pub async fn use_step(
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    target_step_id: Option<String>,
) -> Result<task::Task> {
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::use_step(
        &lock,
        &task_id,
        expected_generation,
        target_step_id.as_deref(),
    )?)
}

#[tauri::command]
pub async fn task_accept(
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    step_id: String,
    diff_sha256: String,
    allow_non_green: bool,
    subset_paths: Option<Vec<String>>,
) -> Result<task::Outcome> {
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_accept(
        &lock,
        &task_id,
        expected_generation,
        &step_id,
        &diff_sha256,
        allow_non_green,
        subset_paths,
    )?)
}

#[tauri::command]
pub async fn task_undo_write(
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
) -> Result<task::Task> {
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_undo_write(&lock, &task_id, expected_generation)?)
}

#[tauri::command]
pub async fn task_clear_pending(
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
) -> Result<task::Task> {
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_clear_pending(
        &lock,
        &task_id,
        expected_generation,
    )?)
}

#[tauri::command]
pub async fn task_delete(
    root_path: PathBuf,
    task_id: String,
    expected_generation: Option<u64>,
    repo_path: PathBuf,
    remove_worktree: bool,
    force: bool,
) -> task::DeleteTaskOutcome {
    task::delete_task(
        &root_path,
        &task_id,
        expected_generation,
        remove_worktree.then_some(repo_path.as_path()),
        force,
    )
    .await
}

#[tauri::command]
pub async fn task_run_step(
    window: tauri::Window,
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    req: trial_engine::TrialRequest,
    on_event: Channel<task::TaskEvent>,
) -> Result<task::Outcome> {
    let claim = trial_owner::claim(window.label());
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_run_step(
        &lock,
        &task_id,
        expected_generation,
        req,
        claim.follow(move |event| {
            let _ = on_event.send(event);
        }),
    )
    .await?)
}

#[tauri::command]
pub async fn task_replay_step(
    window: tauri::Window,
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    source_step_id: String,
    req: trial_engine::TrialRequest,
    on_event: Channel<task::TaskEvent>,
) -> Result<task::Outcome> {
    let claim = trial_owner::claim(window.label());
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_replay_step(
        &lock,
        &task_id,
        expected_generation,
        &source_step_id,
        req,
        claim.follow(move |event| {
            let _ = on_event.send(event);
        }),
    )
    .await?)
}

#[tauri::command]
pub async fn task_retry_step(
    window: tauri::Window,
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    source_step_id: String,
    req: trial_engine::TrialRequest,
    on_event: Channel<task::TaskEvent>,
) -> Result<task::Outcome> {
    let claim = trial_owner::claim(window.label());
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_retry_step(
        &lock,
        &task_id,
        expected_generation,
        &source_step_id,
        req,
        claim.follow(move |event| {
            let _ = on_event.send(event);
        }),
    )
    .await?)
}

#[tauri::command]
pub async fn task_recheck_step(
    window: tauri::Window,
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    step_id: String,
    req: trial_engine::TrialRequest,
    on_event: Channel<task::TaskEvent>,
) -> Result<task::Outcome> {
    let claim = trial_owner::claim(window.label());
    let lock = trial_lock::TrialLock::acquire(&root_path, "Desktop")?;
    Ok(task::task_recheck_step(
        &lock,
        &task_id,
        expected_generation,
        &step_id,
        req,
        claim.follow(move |event| {
            let _ = on_event.send(event);
        }),
    )
    .await?)
}

#[tauri::command]
pub async fn task_amend_step(
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
    step_id: String,
    amendment: String,
) -> Result<()> {
    Ok(task::task_amend_step(
        &root_path,
        &task_id,
        expected_generation,
        &step_id,
        amendment,
    )
    .await?)
}

#[tauri::command]
pub async fn task_result(
    root_path: PathBuf,
    task_id: String,
    expected_generation: u64,
) -> Result<Option<task::OutcomeView>> {
    Ok(task::task_result(
        &root_path,
        &task_id,
        expected_generation,
    )?)
}
