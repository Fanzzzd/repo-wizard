//! Composable predicates used by report views and the operations shell.
use crate::delivery::Delivery;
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
    pub stream: Labels,
    pub collector: Labels,
    pub region: Labels,
    pub endpoint: Labels,
    pub encoding: Labels,
    pub reason: Labels,
    pub collected_ms: Bounds,
    pub elapsed_ms: Bounds,
    pub sample_count: Bounds,
    pub byte_count: Bounds,
    pub retries: Bounds,
    pub accepted: Option<bool>,
}

impl Selection {
    pub fn allows(&self, row: &Delivery) -> bool {
        if !self.stream.allows(&row.stream) {
            return false;
        }
        if !self.collector.allows(&row.collector) {
            return false;
        }
        if !self.region.allows(&row.region) {
            return false;
        }
        if !self.endpoint.allows(&row.endpoint) {
            return false;
        }
        if !self.encoding.allows(&row.encoding) {
            return false;
        }
        if !self.reason.allows(&row.reason) {
            return false;
        }
        if !self.collected_ms.allows(row.collected_ms) {
            return false;
        }
        if !self.elapsed_ms.allows(row.elapsed_ms) {
            return false;
        }
        if !self.sample_count.allows(row.sample_count) {
            return false;
        }
        if !self.byte_count.allows(row.byte_count) {
            return false;
        }
        if !self.retries.allows(row.retries) {
            return false;
        }
        self.accepted
            .map_or(true, |expected| expected == row.accepted)
    }

    pub fn set(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "stream" => self.stream = Labels::parse(value)?,
            "collector" => self.collector = Labels::parse(value)?,
            "region" => self.region = Labels::parse(value)?,
            "endpoint" => self.endpoint = Labels::parse(value)?,
            "encoding" => self.encoding = Labels::parse(value)?,
            "reason" => self.reason = Labels::parse(value)?,
            "collected_ms" => self.collected_ms = Bounds::parse(value)?,
            "elapsed_ms" => self.elapsed_ms = Bounds::parse(value)?,
            "sample_count" => self.sample_count = Bounds::parse(value)?,
            "byte_count" => self.byte_count = Bounds::parse(value)?,
            "retries" => self.retries = Bounds::parse(value)?,
            "accepted" => {
                self.accepted =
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
        items: impl IntoIterator<Item = &'a Delivery>,
    ) -> Vec<&'a Delivery> {
        items.into_iter().filter(|r| self.allows(r)).collect()
    }
}
