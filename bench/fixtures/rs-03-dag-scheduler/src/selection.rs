//! Composable predicates used by report views and the operations shell.
use crate::execution::Execution;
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
    pub pipeline: Labels,
    pub stage: Labels,
    pub worker: Labels,
    pub region: Labels,
    pub revision: Labels,
    pub trigger: Labels,
    pub queued_ms: Bounds,
    pub wait_ms: Bounds,
    pub run_ms: Bounds,
    pub cpu_ms: Bounds,
    pub attempt: Bounds,
    pub succeeded: Option<bool>,
}

impl Selection {
    pub fn allows(&self, row: &Execution) -> bool {
        if !self.pipeline.allows(&row.pipeline) {
            return false;
        }
        if !self.stage.allows(&row.stage) {
            return false;
        }
        if !self.worker.allows(&row.worker) {
            return false;
        }
        if !self.region.allows(&row.region) {
            return false;
        }
        if !self.revision.allows(&row.revision) {
            return false;
        }
        if !self.trigger.allows(&row.trigger) {
            return false;
        }
        if !self.queued_ms.allows(row.queued_ms) {
            return false;
        }
        if !self.wait_ms.allows(row.wait_ms) {
            return false;
        }
        if !self.run_ms.allows(row.run_ms) {
            return false;
        }
        if !self.cpu_ms.allows(row.cpu_ms) {
            return false;
        }
        if !self.attempt.allows(row.attempt) {
            return false;
        }
        self.succeeded
            .map_or(true, |expected| expected == row.succeeded)
    }

    pub fn set(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "pipeline" => self.pipeline = Labels::parse(value)?,
            "stage" => self.stage = Labels::parse(value)?,
            "worker" => self.worker = Labels::parse(value)?,
            "region" => self.region = Labels::parse(value)?,
            "revision" => self.revision = Labels::parse(value)?,
            "trigger" => self.trigger = Labels::parse(value)?,
            "queued_ms" => self.queued_ms = Bounds::parse(value)?,
            "wait_ms" => self.wait_ms = Bounds::parse(value)?,
            "run_ms" => self.run_ms = Bounds::parse(value)?,
            "cpu_ms" => self.cpu_ms = Bounds::parse(value)?,
            "attempt" => self.attempt = Bounds::parse(value)?,
            "succeeded" => {
                self.succeeded =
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
        items: impl IntoIterator<Item = &'a Execution>,
    ) -> Vec<&'a Execution> {
        items.into_iter().filter(|r| self.allows(r)).collect()
    }
}
