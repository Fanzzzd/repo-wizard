pub mod acp_service;
pub mod archaeology_service;
pub mod check_service;
#[cfg(feature = "desktop")]
pub mod cli_service;
pub mod context_graph_service;
pub mod evokit_service;
#[cfg(feature = "desktop")]
pub mod file_search_service;
pub mod git_service;
pub mod harness_service;
pub mod project_service;
#[cfg(feature = "desktop")]
pub mod pty_service;
pub mod review_service;
pub mod trial_check;
pub mod trial_diff;
pub mod trial_engine;
pub mod trial_lock;
pub mod trial_owner;
mod trial_process;
pub mod trial_sanitize;
#[cfg(feature = "desktop")]
pub mod watcher_service;

pub mod trial_task;
