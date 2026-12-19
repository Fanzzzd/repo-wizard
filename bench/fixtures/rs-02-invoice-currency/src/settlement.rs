//! Tab-delimited billing activity feed. The wire format is versioned by its header.
use std::fmt::{self, Display};

#[derive(Debug, PartialEq, Clone)]
pub struct Settlement {
    pub id: String,
    pub merchant: String,
    pub processor: String,
    pub region: String,
    pub reference: String,
    pub currency: String,
    pub channel: String,
    pub posted_ms: u64,
    pub elapsed_ms: u64,
    pub gross_minor: u64,
    pub fee_minor: u64,
    pub line_count: u64,
    pub settled: bool,
}
pub const FIELDS: [&str; 13] = [
    "id",
    "merchant",
    "processor",
    "region",
    "reference",
    "currency",
    "channel",
    "posted_ms",
    "elapsed_ms",
    "gross_minor",
    "fee_minor",
    "line_count",
    "settled",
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
                write!(f, "unknown settled value: {value}")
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

impl Settlement {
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
            merchant: text("merchant", fields[1])?,
            processor: text("processor", fields[2])?,
            region: text("region", fields[3])?,
            reference: text("reference", fields[4])?,
            currency: text("currency", fields[5])?,
            channel: text("channel", fields[6])?,
            posted_ms: number("posted_ms", fields[7])?,
            elapsed_ms: number("elapsed_ms", fields[8])?,
            gross_minor: number("gross_minor", fields[9])?,
            fee_minor: number("fee_minor", fields[10])?,
            line_count: number("line_count", fields[11])?,
            settled: match fields[12].trim() {
                "yes" | "1" | "true" => true,
                "no" | "0" | "false" => false,
                other => return Err(FeedError::InvalidStatus(other.into())),
            },
        })
    }

    pub fn encode(&self) -> String {
        [
            self.id.to_string(),
            self.merchant.to_string(),
            self.processor.to_string(),
            self.region.to_string(),
            self.reference.to_string(),
            self.currency.to_string(),
            self.channel.to_string(),
            self.posted_ms.to_string(),
            self.elapsed_ms.to_string(),
            self.gross_minor.to_string(),
            self.fee_minor.to_string(),
            self.line_count.to_string(),
            self.settled.to_string(),
        ]
        .join("\t")
    }

    pub fn dimension(&self, key: &str) -> Result<&str, FeedError> {
        match key {
            "id" => Ok(&self.id),
            "merchant" => Ok(&self.merchant),
            "processor" => Ok(&self.processor),
            "region" => Ok(&self.region),
            "reference" => Ok(&self.reference),
            "currency" => Ok(&self.currency),
            "channel" => Ok(&self.channel),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn measure(&self, key: &str) -> Result<u64, FeedError> {
        match key {
            "posted_ms" => Ok(self.posted_ms),
            "elapsed_ms" => Ok(self.elapsed_ms),
            "gross_minor" => Ok(self.gross_minor),
            "fee_minor" => Ok(self.fee_minor),
            "line_count" => Ok(self.line_count),
            other => Err(FeedError::UnknownField(other.into())),
        }
    }

    pub fn field(&self, key: &str) -> Result<String, FeedError> {
        if key == "settled" {
            return Ok(self.settled.to_string());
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
        row.processor = "[private]".into();
        row.currency = "[private]".into();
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

impl Settlement {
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
