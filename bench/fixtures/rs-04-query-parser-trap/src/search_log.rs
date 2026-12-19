//! Tab-delimited search activity feed. The wire format is versioned by its header.
use std::fmt::{self, Display};

#[derive(Debug, PartialEq, Clone)]
pub struct SearchLog {
    pub id: String,
    pub workspace: String,
    pub index_name: String,
    pub shard: String,
    pub region: String,
    pub client: String,
    pub strategy: String,
    pub started_ms: u64,
    pub elapsed_ms: u64,
    pub scanned_rows: u64,
    pub hit_count: u64,
    pub input_bytes: u64,
    pub complete: bool,
}
pub const FIELDS: [&str; 13] = [
    "id",
    "workspace",
    "index_name",
    "shard",
    "region",
    "client",
    "strategy",
    "started_ms",
    "elapsed_ms",
    "scanned_rows",
    "hit_count",
    "input_bytes",
    "complete",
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
                write!(f, "unknown complete value: {value}")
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

impl SearchLog {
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
            workspace: text("workspace", fields[1])?,
            index_name: text("index_name", fields[2])?,
            shard: text("shard", fields[3])?,
            region: text("region", fields[4])?,
            client: text("client", fields[5])?,
            strategy: text("strategy", fields[6])?,
            started_ms: number("started_ms", fields[7])?,
            elapsed_ms: number("elapsed_ms", fields[8])?,
            scanned_rows: number("scanned_rows", fields[9])?,
            hit_count: number("hit_count", fields[10])?,
            input_bytes: number("input_bytes", fields[11])?,
            complete: match fields[12].trim() {
                "yes" | "1" | "true" => true,
                "no" | "0" | "false" => false,
                other => return Err(FeedError::InvalidStatus(other.into())),
            },
        })
    }

    pub fn encode(&self) -> String {
        [
            self.id.to_string(),
            self.workspace.to_string(),
            self.index_name.to_string(),
            self.shard.to_string(),
            self.region.to_string(),
            self.client.to_string(),
            self.strategy.to_string(),
            self.started_ms.to_string(),
            self.elapsed_ms.to_string(),
            self.scanned_rows.to_string(),
            self.hit_count.to_string(),
            self.input_bytes.to_string(),
            self.complete.to_string(),
        ]
        .join("\t")
    }

    pub fn dimension(&self, key: &str) -> Result<&str, FeedError> {
        match key {
            "id" => Ok(&self.id),
            "workspace" => Ok(&self.workspace),
            "index_name" => Ok(&self.index_name),
            "shard" => Ok(&self.shard),
            "region" => Ok(&self.region),
            "client" => Ok(&self.client),
            "strategy" => Ok(&self.strategy),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn measure(&self, key: &str) -> Result<u64, FeedError> {
        match key {
            "started_ms" => Ok(self.started_ms),
            "elapsed_ms" => Ok(self.elapsed_ms),
            "scanned_rows" => Ok(self.scanned_rows),
            "hit_count" => Ok(self.hit_count),
            "input_bytes" => Ok(self.input_bytes),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn field(&self, key: &str) -> Result<String, FeedError> {
        if key == "complete" {
            return Ok(self.complete.to_string());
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
        row.index_name = "[private]".into();
        row.client = "[private]".into();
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

impl SearchLog {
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
