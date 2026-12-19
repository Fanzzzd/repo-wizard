//! Local report profile, loaded independently of the application runtime.
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub struct Profile {
    pub title: String,
    pub owner: String,
    pub timezone: String,
    pub destination: String,
    pub locale: String,
    pub group_by: String,
    pub order_by: String,
    pub format: String,
    pub page_size: usize,
    pub max_rows: usize,
    pub retention_days: usize,
    pub precision: usize,
    pub column_width: usize,
    pub sample_size: usize,
    pub descending: bool,
    pub show_header: bool,
    pub include_failures: bool,
    pub deduplicate: bool,
    pub compact: bool,
    pub redact: bool,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            title: "Telemetry activity".into(),
            owner: "telemetry-ops".into(),
            timezone: "UTC".into(),
            destination: "telemetry-reports".into(),
            locale: "en-US".into(),
            group_by: "stream".into(),
            order_by: "collected_ms".into(),
            format: "table".into(),
            page_size: 50,
            max_rows: 10000,
            retention_days: 30,
            precision: 2,
            column_width: 32,
            sample_size: 1000,
            descending: true,
            show_header: true,
            include_failures: true,
            deduplicate: false,
            compact: false,
            redact: false,
        }
    }
}

fn boolean(raw: &str, key: &str) -> Result<bool, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "yes" | "true" | "on" | "1" => Ok(true),
        "no" | "false" | "off" | "0" => Ok(false),
        _ => Err(format!("invalid boolean for {key}: {raw}")),
    }
}

fn bounded(
    raw: &str,
    key: &str,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    raw.parse::<usize>()
        .ok()
        .filter(|v| (min..=max).contains(v))
        .ok_or_else(|| format!("{key} outside {min}..={max}"))
}

fn choice(raw: &str, key: &str, allowed: &[&str]) -> Result<String, String> {
    if allowed.contains(&raw) {
        Ok(raw.into())
    } else {
        Err(format!("{key} must be one of {}", allowed.join(", ")))
    }
}

impl Profile {
    pub fn set(&mut self, key: &str, value: &str) -> Result<(), String> {
        let raw = value.trim();
        if raw.is_empty() || raw.chars().any(char::is_control) {
            return Err(format!("invalid value for {key}"));
        }
        match key {
            "title" => self.title = raw.into(),
            "owner" => self.owner = raw.into(),
            "timezone" => self.timezone = raw.into(),
            "destination" => self.destination = raw.into(),
            "locale" => self.locale = raw.into(),
            "group_by" => {
                self.group_by = choice(
                    raw,
                    key,
                    &[
                        "stream",
                        "collector",
                        "region",
                        "endpoint",
                        "encoding",
                        "reason",
                    ],
                )?
            }
            "order_by" => {
                self.order_by = choice(
                    raw,
                    key,
                    &[
                        "collected_ms",
                        "elapsed_ms",
                        "sample_count",
                        "byte_count",
                        "retries",
                    ],
                )?
            }
            "format" => {
                self.format = choice(raw, key, &["table", "csv", "html"])?
            }
            "page_size" => self.page_size = bounded(raw, key, 1, 500)?,
            "max_rows" => self.max_rows = bounded(raw, key, 1, 100000)?,
            "retention_days" => {
                self.retention_days = bounded(raw, key, 1, 3650)?
            }
            "precision" => self.precision = bounded(raw, key, 0, 6)?,
            "column_width" => self.column_width = bounded(raw, key, 8, 128)?,
            "sample_size" => self.sample_size = bounded(raw, key, 1, 10000)?,
            "descending" => self.descending = boolean(raw, key)?,
            "show_header" => self.show_header = boolean(raw, key)?,
            "include_failures" => self.include_failures = boolean(raw, key)?,
            "deduplicate" => self.deduplicate = boolean(raw, key)?,
            "compact" => self.compact = boolean(raw, key)?,
            "redact" => self.redact = boolean(raw, key)?,
            _ => {
                return Err(format!("unknown telemetry report setting: {key}"))
            }
        }
        Ok(())
    }

    pub fn load(source: &str) -> Result<Self, String> {
        let mut result = Self::default();
        result.apply(source)?;
        Ok(result)
    }

    pub fn apply(&mut self, source: &str) -> Result<(), String> {
        let mut staged = self.clone();
        for (index, raw) in source.lines().enumerate() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (key, value) = line
                .split_once('=')
                .ok_or_else(|| format!("missing = on line {}", index + 1))?;
            staged
                .set(key.trim(), value)
                .map_err(|e| format!("line {}: {e}", index + 1))?;
        }
        *self = staged;
        Ok(())
    }

    pub fn properties(&self) -> BTreeMap<&'static str, String> {
        BTreeMap::from([
            ("title", self.title.to_string()),
            ("owner", self.owner.to_string()),
            ("timezone", self.timezone.to_string()),
            ("destination", self.destination.to_string()),
            ("locale", self.locale.to_string()),
            ("group_by", self.group_by.to_string()),
            ("order_by", self.order_by.to_string()),
            ("format", self.format.to_string()),
            ("page_size", self.page_size.to_string()),
            ("max_rows", self.max_rows.to_string()),
            ("retention_days", self.retention_days.to_string()),
            ("precision", self.precision.to_string()),
            ("column_width", self.column_width.to_string()),
            ("sample_size", self.sample_size.to_string()),
            ("descending", self.descending.to_string()),
            ("show_header", self.show_header.to_string()),
            ("include_failures", self.include_failures.to_string()),
            ("deduplicate", self.deduplicate.to_string()),
            ("compact", self.compact.to_string()),
            ("redact", self.redact.to_string()),
        ])
    }

    pub fn save(&self) -> String {
        self.properties()
            .into_iter()
            .map(|(key, value)| format!("{key}={value}\n"))
            .collect()
    }

    pub fn changed(&self, other: &Self) -> Vec<&'static str> {
        let before = self.properties();
        other
            .properties()
            .into_iter()
            .filter_map(|(key, value)| {
                if before.get(key) == Some(&value) {
                    None
                } else {
                    Some(key)
                }
            })
            .collect()
    }

    pub fn from_environment(
        vars: impl IntoIterator<Item = (String, String)>,
    ) -> Result<Self, String> {
        let mut output = Self::default();
        for (key, value) in vars {
            if let Some(name) = key.strip_prefix("TELEMETRY_REPORT_") {
                output.set(&name.to_ascii_lowercase(), &value)?
            }
        }
        Ok(output)
    }
}
