use serde::{ser::Serializer, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error(transparent)]
    Tauri(#[from] tauri::Error),
    #[error("JSON serialization/deserialization error: {0}")]
    SerdeJson(#[from] serde_json::Error),
    #[error("UTF8 conversion error: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),
    #[error("An internal error occurred: {0}")]
    Anyhow(#[from] anyhow::Error),
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        // The message crosses into the UI. Private values stay behind.
        serializer.serialize_str(&crate::services::trial_sanitize::sanitize_redacted_plain(
            &self.to_string(),
        ))
    }
}

pub type Result<T, E = AppError> = std::result::Result<T, E>;
