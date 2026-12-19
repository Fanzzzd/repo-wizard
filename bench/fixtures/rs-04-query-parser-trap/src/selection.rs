//! Composable predicates used by report views and the operations shell.
use crate::search_log::SearchLog;
use std::collections::BTreeSet;

#[derive(Clone, Default, Debug, PartialEq)]
pub struct Labels {
    allowed: BTreeSet<String>,
    denied: BTreeSet<String>,
    prefix: Option<String>,
}

impl Labels {
    pub fn allows(&self, value: &str) -> bool {
        let normalized = value.to_lowercase();
        if self.denied.contains(&normalized) {
            return false;
        }
        if let Some(prefix) = &self.prefix {
            if !normalized.starts_with(prefix) {
                return false;
            }
        }
        self.allowed.is_empty() || self.allowed.contains(&normalized)
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let mut result = Self::default();
        for entry in raw.split(',') {
            let value = entry.trim().to_lowercase();
            if value.is_empty() || value == "!" {
                return Err("empty label".into());
            }
            if let Some(negative) = value.strip_prefix('!') {
                result.denied.insert(negative.into());
            } else if let Some(prefix) = value.strip_suffix('*') {
                if result.prefix.is_some() {
                    return Err("multiple prefixes".into());
                }
                result.prefix = Some(prefix.into());
            } else {
                result.allowed.insert(value);
            }
        }
        if !result.allowed.is_disjoint(&result.denied) {
            return Err("conflicting labels".into());
        }
        Ok(result)
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Bounds {
    pub minimum: Option<u64>,
    pub maximum: Option<u64>,
}

impl Bounds {
    pub fn allows(&self, n: u64) -> bool {
        self.minimum.map_or(true, |low| n >= low)
            && self.maximum.map_or(true, |high| n <= high)
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let parse_bound = |s: &str| -> Result<Option<u64>, String> {
            if s.trim().is_empty() {
                Ok(None)
            } else {
                s.trim()
                    .parse()
                    .map(Some)
                    .map_err(|_| format!("invalid bound: {s}"))
            }
        };
        let (a, b) = raw.split_once("..").unwrap_or((raw, raw));
        let min = parse_bound(a)?;
        let max = parse_bound(b)?;
        if let (Some(low), Some(high)) = (min, max) {
            if low > high {
                return Err("bounds reversed".into());
            }
        }
        Ok(Self {
            minimum: min,
            maximum: max,
        })
    }
}

#[derive(Clone, Default, Debug, PartialEq)]
pub struct Selection {
    pub workspace: Labels,
    pub index_name: Labels,
    pub shard: Labels,
    pub region: Labels,
    pub client: Labels,
    pub strategy: Labels,
    pub started_ms: Bounds,
    pub elapsed_ms: Bounds,
    pub scanned_rows: Bounds,
    pub hit_count: Bounds,
    pub input_bytes: Bounds,
    pub complete: Option<bool>,
}

impl Selection {
    pub fn allows(&self, row: &SearchLog) -> bool {
        if !self.workspace.allows(&row.workspace) {
            return false;
        }
        if !self.index_name.allows(&row.index_name) {
            return false;
        }
        if !self.shard.allows(&row.shard) {
            return false;
        }
        if !self.region.allows(&row.region) {
            return false;
        }
        if !self.client.allows(&row.client) {
            return false;
        }
        if !self.strategy.allows(&row.strategy) {
            return false;
        }
        if !self.started_ms.allows(row.started_ms) {
            return false;
        }
        if !self.elapsed_ms.allows(row.elapsed_ms) {
            return false;
        }
        if !self.scanned_rows.allows(row.scanned_rows) {
            return false;
        }
        if !self.hit_count.allows(row.hit_count) {
            return false;
        }
        if !self.input_bytes.allows(row.input_bytes) {
            return false;
        }
        self.complete
            .map_or(true, |expected| expected == row.complete)
    }

    pub fn set(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "workspace" => self.workspace = Labels::parse(value)?,
            "index_name" => self.index_name = Labels::parse(value)?,
            "shard" => self.shard = Labels::parse(value)?,
            "region" => self.region = Labels::parse(value)?,
            "client" => self.client = Labels::parse(value)?,
            "strategy" => self.strategy = Labels::parse(value)?,
            "started_ms" => self.started_ms = Bounds::parse(value)?,
            "elapsed_ms" => self.elapsed_ms = Bounds::parse(value)?,
            "scanned_rows" => self.scanned_rows = Bounds::parse(value)?,
            "hit_count" => self.hit_count = Bounds::parse(value)?,
            "input_bytes" => self.input_bytes = Bounds::parse(value)?,
            "complete" => {
                self.complete =
                    Some(value.parse().map_err(|_| "invalid status")?)
            }
            _ => return Err(format!("unknown selector: {key}")),
        }
        Ok(())
    }

    pub fn parse(items: &[&str]) -> Result<Self, String> {
        let mut plan = Self::default();
        for item in items {
            let (key, value) = item
                .split_once('=')
                .ok_or_else(|| format!("missing '=' in {item}"))?;
            plan.set(key, value)?
        }
        Ok(plan)
    }

    pub fn filter<'a>(
        &self,
        items: impl IntoIterator<Item = &'a SearchLog>,
    ) -> Vec<&'a SearchLog> {
        items.into_iter().filter(|r| self.allows(r)).collect()
    }
}
