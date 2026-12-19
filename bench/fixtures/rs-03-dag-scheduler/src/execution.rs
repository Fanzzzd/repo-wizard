//! Tab-delimited build activity feed. The wire format is versioned by its header.
use std::fmt::{self, Display};

#[derive(Debug, PartialEq, Clone)]
pub struct Execution {
    pub id: String,
    pub pipeline: String,
    pub stage: String,
    pub worker: String,
    pub region: String,
    pub revision: String,
    pub trigger: String,
    pub queued_ms: u64,
    pub wait_ms: u64,
    pub run_ms: u64,
    pub cpu_ms: u64,
    pub attempt: u64,
    pub succeeded: bool,
}
pub const FIELDS: [&str; 13] = [
    "id",
    "pipeline",
    "stage",
    "worker",
    "region",
    "revision",
    "trigger",
    "queued_ms",
    "wait_ms",
    "run_ms",
    "cpu_ms",
    "attempt",
    "succeeded",
];

#[derive(Debug, PartialEq, Clone)]
pub enum FeedError {
    Shape { found: usize },
    Missing(&'static str),
    TooLong(&'static str),
    InvalidCharacter(&'static str),
    InvalidNumber(&'static str),
    InvalidStatus(String),
    UnknownField(String),
}

impl Display for FeedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Shape { found } => {
                write!(f, "expected {} columns, found {found}", FIELDS.len())
            }
            Self::Missing(field) => write!(f, "{field} is required"),
            Self::TooLong(field) => write!(f, "{field} exceeds 256 bytes"),
            Self::InvalidCharacter(field) => {
                write!(f, "control character in {field}")
            }
            Self::InvalidNumber(field) => {
                write!(f, "{field} must be a positive integer or zero")
            }
            Self::InvalidStatus(value) => {
                write!(f, "unknown succeeded value: {value}")
            }
            Self::UnknownField(name) => write!(f, "unknown column: {name}"),
        }
    }
}

impl std::error::Error for FeedError {}

fn text(key: &'static str, value: &str) -> Result<String, FeedError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(FeedError::Missing(key));
    }
    if trimmed.len() > 256 {
        return Err(FeedError::TooLong(key));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(FeedError::InvalidCharacter(key));
    }
    Ok(trimmed.to_owned())
}

fn number(key: &'static str, value: &str) -> Result<u64, FeedError> {
    value
        .trim()
        .parse()
        .map_err(|_| FeedError::InvalidNumber(key))
}

impl Execution {
    pub fn header() -> String {
        FIELDS.join("\t")
    }

    pub fn decode(line: &str) -> Result<Self, FeedError> {
        let fields: Vec<_> =
            line.trim_end_matches(['\r', '\n']).split('\t').collect();
        if fields.len() != FIELDS.len() {
            return Err(FeedError::Shape {
                found: fields.len(),
            });
        }
        Ok(Self {
            id: text("id", fields[0])?,
            pipeline: text("pipeline", fields[1])?,
            stage: text("stage", fields[2])?,
            worker: text("worker", fields[3])?,
            region: text("region", fields[4])?,
            revision: text("revision", fields[5])?,
            trigger: text("trigger", fields[6])?,
            queued_ms: number("queued_ms", fields[7])?,
            wait_ms: number("wait_ms", fields[8])?,
            run_ms: number("run_ms", fields[9])?,
            cpu_ms: number("cpu_ms", fields[10])?,
            attempt: number("attempt", fields[11])?,
            succeeded: match fields[12].trim() {
                "yes" | "1" | "true" => true,
                "no" | "0" | "false" => false,
                other => return Err(FeedError::InvalidStatus(other.into())),
            },
        })
    }

    pub fn encode(&self) -> String {
        [
            self.id.to_string(),
            self.pipeline.to_string(),
            self.stage.to_string(),
            self.worker.to_string(),
            self.region.to_string(),
            self.revision.to_string(),
            self.trigger.to_string(),
            self.queued_ms.to_string(),
            self.wait_ms.to_string(),
            self.run_ms.to_string(),
            self.cpu_ms.to_string(),
            self.attempt.to_string(),
            self.succeeded.to_string(),
        ]
        .join("\t")
    }

    pub fn dimension(&self, key: &str) -> Result<&str, FeedError> {
        match key {
            "id" => Ok(&self.id),
            "pipeline" => Ok(&self.pipeline),
            "stage" => Ok(&self.stage),
            "worker" => Ok(&self.worker),
            "region" => Ok(&self.region),
            "revision" => Ok(&self.revision),
            "trigger" => Ok(&self.trigger),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn measure(&self, key: &str) -> Result<u64, FeedError> {
        match key {
            "queued_ms" => Ok(self.queued_ms),
            "wait_ms" => Ok(self.wait_ms),
            "run_ms" => Ok(self.run_ms),
            "cpu_ms" => Ok(self.cpu_ms),
            "attempt" => Ok(self.attempt),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn field(&self, key: &str) -> Result<String, FeedError> {
        if key == "succeeded" {
            return Ok(self.succeeded.to_string());
        }
        if let Ok(value) = self.measure(key) {
            return Ok(value.to_string());
        }
        self.dimension(key).map(str::to_owned)
    }

    pub fn project(&self, columns: &[&str]) -> Result<Vec<String>, FeedError> {
        columns.iter().map(|field| self.field(field)).collect()
    }

    pub fn redact(&self) -> Self {
        let mut row = self.clone();
        row.stage = "[private]".into();
        row.revision = "[private]".into();
        row
    }
}

/// A field-level change captured during import reconciliation.

#[derive(Debug, PartialEq)]
pub struct Change {
    pub field: &'static str,
    pub before: String,
    pub after: String,
}

impl Execution {
    pub fn differences(&self, newer: &Self) -> Vec<Change> {
        let mut changes = Vec::new();
        for field in FIELDS {
            let before = self.field(field).expect("schema field");
            let after = newer.field(field).expect("schema field");
            if before != after {
                changes.push(Change {
                    field,
                    before,
                    after,
                })
            }
        }
        changes
    }

    /// Validate all replacements together and preserve the original record on failure.

    pub fn patched(&self, updates: &[(&str, &str)]) -> Result<Self, FeedError> {
        let mut values = self.project(&FIELDS)?;
        for &(field, value) in updates {
            let index = FIELDS
                .iter()
                .position(|&name| name == field)
                .ok_or_else(|| FeedError::UnknownField(field.into()))?;
            if value.contains(['\t', '\r', '\n']) {
                return Err(FeedError::InvalidCharacter(FIELDS[index]));
            }
            values[index] = value.into();
        }
        Self::decode(&values.join("\t"))
    }

    pub fn from_columns(
        columns: &[&str],
        values: &[&str],
    ) -> Result<Self, FeedError> {
        if columns.len() != FIELDS.len() {
            return Err(FeedError::Shape {
                found: columns.len(),
            });
        }
        if values.len() != columns.len() {
            return Err(FeedError::Shape {
                found: values.len(),
            });
        }
        let mut ordered = Vec::new();
        for name in FIELDS {
            let index = columns
                .iter()
                .position(|&k| k == name)
                .ok_or(FeedError::Missing(name))?;
            ordered.push(values[index])
        }
        Self::decode(&ordered.join("\t"))
    }
}
