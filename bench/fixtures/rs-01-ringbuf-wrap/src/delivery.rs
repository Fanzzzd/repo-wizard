//! Tab-delimited telemetry activity feed. The wire format is versioned by its header.
use std::fmt::{self, Display};

#[derive(Debug, PartialEq, Clone)]
pub struct Delivery {
    pub id: String,
    pub stream: String,
    pub collector: String,
    pub region: String,
    pub endpoint: String,
    pub encoding: String,
    pub reason: String,
    pub collected_ms: u64,
    pub elapsed_ms: u64,
    pub sample_count: u64,
    pub byte_count: u64,
    pub retries: u64,
    pub accepted: bool,
}
pub const FIELDS: [&str; 13] = [
    "id",
    "stream",
    "collector",
    "region",
    "endpoint",
    "encoding",
    "reason",
    "collected_ms",
    "elapsed_ms",
    "sample_count",
    "byte_count",
    "retries",
    "accepted",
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
                write!(f, "unknown accepted value: {value}")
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

impl Delivery {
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
            stream: text("stream", fields[1])?,
            collector: text("collector", fields[2])?,
            region: text("region", fields[3])?,
            endpoint: text("endpoint", fields[4])?,
            encoding: text("encoding", fields[5])?,
            reason: text("reason", fields[6])?,
            collected_ms: number("collected_ms", fields[7])?,
            elapsed_ms: number("elapsed_ms", fields[8])?,
            sample_count: number("sample_count", fields[9])?,
            byte_count: number("byte_count", fields[10])?,
            retries: number("retries", fields[11])?,
            accepted: match fields[12].trim() {
                "yes" | "1" | "true" => true,
                "no" | "0" | "false" => false,
                other => return Err(FeedError::InvalidStatus(other.into())),
            },
        })
    }

    pub fn encode(&self) -> String {
        [
            self.id.to_string(),
            self.stream.to_string(),
            self.collector.to_string(),
            self.region.to_string(),
            self.endpoint.to_string(),
            self.encoding.to_string(),
            self.reason.to_string(),
            self.collected_ms.to_string(),
            self.elapsed_ms.to_string(),
            self.sample_count.to_string(),
            self.byte_count.to_string(),
            self.retries.to_string(),
            self.accepted.to_string(),
        ]
        .join("\t")
    }

    pub fn dimension(&self, key: &str) -> Result<&str, FeedError> {
        match key {
            "id" => Ok(&self.id),
            "stream" => Ok(&self.stream),
            "collector" => Ok(&self.collector),
            "region" => Ok(&self.region),
            "endpoint" => Ok(&self.endpoint),
            "encoding" => Ok(&self.encoding),
            "reason" => Ok(&self.reason),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn measure(&self, key: &str) -> Result<u64, FeedError> {
        match key {
            "collected_ms" => Ok(self.collected_ms),
            "elapsed_ms" => Ok(self.elapsed_ms),
            "sample_count" => Ok(self.sample_count),
            "byte_count" => Ok(self.byte_count),
            "retries" => Ok(self.retries),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn field(&self, key: &str) -> Result<String, FeedError> {
        if key == "accepted" {
            return Ok(self.accepted.to_string());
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
        row.collector = "[private]".into();
        row.encoding = "[private]".into();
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

impl Delivery {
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
