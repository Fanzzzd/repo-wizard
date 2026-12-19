//! Composable predicates used by report views and the operations shell.
use crate::settlement::Settlement;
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
    pub merchant: Labels,
    pub processor: Labels,
    pub region: Labels,
    pub reference: Labels,
    pub currency: Labels,
    pub channel: Labels,
    pub posted_ms: Bounds,
    pub elapsed_ms: Bounds,
    pub gross_minor: Bounds,
    pub fee_minor: Bounds,
    pub line_count: Bounds,
    pub settled: Option<bool>,
}

impl Selection {
    pub fn allows(&self, row: &Settlement) -> bool {
        if !self.merchant.allows(&row.merchant) {
            return false;
        }
        if !self.processor.allows(&row.processor) {
            return false;
        }
        if !self.region.allows(&row.region) {
            return false;
        }
        if !self.reference.allows(&row.reference) {
            return false;
        }
        if !self.currency.allows(&row.currency) {
            return false;
        }
        if !self.channel.allows(&row.channel) {
            return false;
        }
        if !self.posted_ms.allows(row.posted_ms) {
            return false;
        }
        if !self.elapsed_ms.allows(row.elapsed_ms) {
            return false;
        }
        if !self.gross_minor.allows(row.gross_minor) {
            return false;
        }
        if !self.fee_minor.allows(row.fee_minor) {
            return false;
        }
        if !self.line_count.allows(row.line_count) {
            return false;
        }
        self.settled
            .map_or(true, |expected| expected == row.settled)
    }

    pub fn set(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "merchant" => self.merchant = Labels::parse(value)?,
            "processor" => self.processor = Labels::parse(value)?,
            "region" => self.region = Labels::parse(value)?,
            "reference" => self.reference = Labels::parse(value)?,
            "currency" => self.currency = Labels::parse(value)?,
            "channel" => self.channel = Labels::parse(value)?,
            "posted_ms" => self.posted_ms = Bounds::parse(value)?,
            "elapsed_ms" => self.elapsed_ms = Bounds::parse(value)?,
            "gross_minor" => self.gross_minor = Bounds::parse(value)?,
            "fee_minor" => self.fee_minor = Bounds::parse(value)?,
            "line_count" => self.line_count = Bounds::parse(value)?,
            "settled" => {
                self.settled =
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
        items: impl IntoIterator<Item = &'a Settlement>,
    ) -> Vec<&'a Settlement> {
        items.into_iter().filter(|r| self.allows(r)).collect()
    }
}
