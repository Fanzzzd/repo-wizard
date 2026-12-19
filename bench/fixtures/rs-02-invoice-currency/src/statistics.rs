//! Operational metrics over a selected slice.
use crate::settlement::{FeedError, Settlement};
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
    pub posted_ms: Distribution,
    pub elapsed_ms: Distribution,
    pub gross_minor: Distribution,
    pub fee_minor: Distribution,
    pub line_count: Distribution,
}

impl Summary {
    pub fn push(&mut self, row: &Settlement) {
        self.count += 1;
        if row.settled {
            self.successes += 1
        }
        self.posted_ms.observe(row.posted_ms);
        self.elapsed_ms.observe(row.elapsed_ms);
        self.gross_minor.observe(row.gross_minor);
        self.fee_minor.observe(row.fee_minor);
        self.line_count.observe(row.line_count);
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
        self.posted_ms.extend(&other.posted_ms);
        self.elapsed_ms.extend(&other.elapsed_ms);
        self.gross_minor.extend(&other.gross_minor);
        self.fee_minor.extend(&other.fee_minor);
        self.line_count.extend(&other.line_count);
    }

    pub fn metric(&self, key: &str) -> Result<&Distribution, FeedError> {
        match key {
            "posted_ms" => Ok(&self.posted_ms),
            "elapsed_ms" => Ok(&self.elapsed_ms),
            "gross_minor" => Ok(&self.gross_minor),
            "fee_minor" => Ok(&self.fee_minor),
            "line_count" => Ok(&self.line_count),
            _ => Err(FeedError::UnknownField(key.into())),
        }
    }

    pub fn collect(rows: &[&Settlement]) -> Self {
        let mut summary = Self::default();
        for row in rows {
            summary.push(row)
        }
        summary
    }

    pub fn grouped(
        rows: &[&Settlement],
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
        rows: &[&Settlement],
        period_ms: u64,
    ) -> Result<BTreeMap<u64, Self>, String> {
        if period_ms == 0 {
            return Err("period must be positive".into());
        }
        let mut buckets = BTreeMap::new();
        for row in rows {
            let start = row.posted_ms / period_ms * period_ms;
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
        for key in [
            "posted_ms",
            "elapsed_ms",
            "gross_minor",
            "fee_minor",
            "line_count",
        ] {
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
        rows: &[&Settlement],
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
