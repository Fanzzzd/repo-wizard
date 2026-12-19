//! Operational metrics over a selected slice.
use crate::execution::{Execution, FeedError};
use std::collections::BTreeMap;

#[derive(Debug, Default, Clone)]
pub struct Distribution {
    values: Vec<u64>,
    sum: u128,
    mean: f64,
    m2: f64,
}

impl Distribution {
    pub fn observe(&mut self, value: u64) {
        self.values.push(value);
        self.sum += u128::from(value);
        let delta = value as f64 - self.mean;
        self.mean += delta / self.len() as f64;
        self.m2 += delta * (value as f64 - self.mean)
    }

    pub fn len(&self) -> usize {
        self.values.len()
    }

    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    pub fn total(&self) -> u128 {
        self.sum
    }

    pub fn average(&self) -> Option<f64> {
        (!self.is_empty()).then_some(self.mean)
    }

    pub fn deviation(&self) -> Option<f64> {
        if self.len() < 2 {
            return None;
        }
        Some((self.m2 / (self.len() - 1) as f64).sqrt())
    }

    pub fn percentile(&self, p: u8) -> Option<u64> {
        if p > 100 || self.is_empty() {
            return None;
        }
        let mut sorted = self.values.clone();
        let index = (sorted.len() - 1) * usize::from(p) / 100;
        Some(*sorted.select_nth_unstable(index).1)
    }

    pub fn histogram(&self, bounds: &[u64]) -> Result<Vec<usize>, String> {
        if bounds.windows(2).any(|w| w[0] >= w[1]) {
            return Err("expected increasing bounds".into());
        }
        let mut bins = vec![0; bounds.len() + 1];
        for v in &self.values {
            let index = bounds.partition_point(|x| x < v);
            bins[index] += 1;
        }
        Ok(bins)
    }

    pub fn outliers(&self, threshold: f64) -> Vec<u64> {
        let Some(sigma) = self.deviation() else {
            return Vec::new();
        };
        self.values
            .iter()
            .copied()
            .filter(|&v| (v as f64 - self.mean).abs() > threshold * sigma)
            .collect()
    }

    pub fn extend(&mut self, other: &Self) {
        for &v in &other.values {
            self.observe(v)
        }
    }
}

#[derive(Clone, Default, Debug)]
pub struct Summary {
    pub count: usize,
    pub successes: usize,
    pub queued_ms: Distribution,
    pub wait_ms: Distribution,
    pub run_ms: Distribution,
    pub cpu_ms: Distribution,
    pub attempt: Distribution,
}

impl Summary {
    pub fn push(&mut self, row: &Execution) {
        self.count += 1;
        if row.succeeded {
            self.successes += 1
        }
        self.queued_ms.observe(row.queued_ms);
        self.wait_ms.observe(row.wait_ms);
        self.run_ms.observe(row.run_ms);
        self.cpu_ms.observe(row.cpu_ms);
        self.attempt.observe(row.attempt);
    }

    pub fn success_rate(&self) -> Option<f64> {
        if self.count == 0 {
            return None;
        }
        Some(self.successes as f64 / self.count as f64)
    }

    pub fn combine(&mut self, other: &Self) {
        self.count += other.count;
        self.successes += other.successes;
        self.queued_ms.extend(&other.queued_ms);
        self.wait_ms.extend(&other.wait_ms);
        self.run_ms.extend(&other.run_ms);
        self.cpu_ms.extend(&other.cpu_ms);
        self.attempt.extend(&other.attempt);
    }

    pub fn metric(&self, key: &str) -> Result<&Distribution, FeedError> {
        match key {
            "queued_ms" => Ok(&self.queued_ms),
            "wait_ms" => Ok(&self.wait_ms),
            "run_ms" => Ok(&self.run_ms),
            "cpu_ms" => Ok(&self.cpu_ms),
            "attempt" => Ok(&self.attempt),
            _ => Err(FeedError::UnknownField(key.into())),
        }
    }

    pub fn collect(rows: &[&Execution]) -> Self {
        let mut summary = Self::default();
        for row in rows {
            summary.push(row)
        }
        summary
    }

    pub fn grouped(
        rows: &[&Execution],
        key: &str,
    ) -> Result<BTreeMap<String, Self>, FeedError> {
        let mut groups = BTreeMap::new();
        for row in rows {
            let group = row.dimension(key)?;
            groups
                .entry(group.to_string())
                .or_insert_with(Self::default)
                .push(row)
        }
        Ok(groups)
    }

    pub fn series(
        rows: &[&Execution],
        period_ms: u64,
    ) -> Result<BTreeMap<u64, Self>, String> {
        if period_ms == 0 {
            return Err("period must be positive".into());
        }
        let mut buckets = BTreeMap::new();
        for row in rows {
            let start = row.queued_ms / period_ms * period_ms;
            buckets.entry(start).or_insert_with(Self::default).push(row)
        }
        Ok(buckets)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Comparison {
    pub measure: String,
    pub baseline: f64,
    pub current: f64,
    pub percentage: Option<f64>,
}

impl Summary {
    pub fn compare(&self, previous: &Self) -> Vec<Comparison> {
        let mut output = Vec::new();
        for key in ["queued_ms", "wait_ms", "run_ms", "cpu_ms", "attempt"] {
            let Some(baseline) = previous.metric(key).unwrap().average() else {
                continue;
            };
            let Some(current) = self.metric(key).unwrap().average() else {
                continue;
            };
            let percentage = if baseline == 0.0 {
                None
            } else {
                Some(100.0 * (current - baseline) / baseline)
            };
            output.push(Comparison {
                measure: key.to_string(),
                baseline,
                current,
                percentage,
            });
        }
        output
    }

    /// Return the busiest dimension values, breaking ties alphabetically.

    pub fn top(
        rows: &[&Execution],
        key: &str,
        limit: usize,
    ) -> Result<Vec<(String, usize)>, FeedError> {
        let groups = Self::grouped(rows, key)?;
        let mut ranked: Vec<_> = groups
            .into_iter()
            .map(|(key, value)| (key, value.count))
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(limit);
        Ok(ranked)
    }
}

impl Distribution {
    pub fn minimum(&self) -> Option<u64> {
        self.values.iter().copied().min()
    }

    pub fn maximum(&self) -> Option<u64> {
        self.values.iter().copied().max()
    }

    pub fn trimmed_mean(&self, remove: usize) -> Option<f64> {
        if remove.saturating_mul(2) >= self.len() {
            return None;
        }
        let mut sorted = self.values.clone();
        sorted.sort_unstable();
        let kept = &sorted[remove..self.len() - remove];
        let total: u128 = kept.iter().map(|&v| u128::from(v)).sum();
        Some(total as f64 / kept.len() as f64)
    }

    pub fn rolling_mean(&self, width: usize) -> Vec<f64> {
        if width == 0 || width > self.len() {
            return Vec::new();
        }
        let mut output = Vec::new();
        let mut total = 0u128;
        for (i, &value) in self.values.iter().enumerate() {
            total += u128::from(value);
            if i >= width {
                total -= u128::from(self.values[i - width])
            }
            if i + 1 >= width {
                output.push(total as f64 / width as f64)
            }
        }
        output
    }
}
