//! Append-only activity with receipts for batch imports.
use crate::{selection::Selection, settlement::Settlement};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, Write};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Receipt {
    pub inserted: usize,
    pub ignored: usize,
    pub rejected: Vec<(usize, String)>,
}

impl Receipt {
    pub fn processed(&self) -> usize {
        self.inserted + self.ignored + self.rejected.len()
    }

    pub fn successful(&self) -> bool {
        self.rejected.is_empty()
    }
}

#[derive(Default, Clone, Debug)]
pub struct Journal {
    rows: Vec<Settlement>,
    by_id: BTreeMap<String, usize>,
    generation: u64,
}

impl Journal {
    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn get(&self, id: &str) -> Option<&Settlement> {
        self.by_id.get(id).and_then(|&i| self.rows.get(i))
    }

    pub fn insert(&mut self, row: Settlement) -> Result<bool, String> {
        if let Some(old) = self.get(&row.id) {
            if old == &row {
                return Ok(false);
            }
            return Err(format!("conflicting revision for {}", row.id));
        }
        self.by_id.insert(row.id.clone(), self.rows.len());
        self.rows.push(row);
        self.generation += 1;
        Ok(true)
    }

    pub fn import(
        &mut self,
        source: impl BufRead,
        atomic: bool,
    ) -> Result<Receipt, String> {
        let mut result = Receipt::default();
        let checkpoint = self.len();
        let revision = self.generation;
        let mut lines = source.lines();
        let header = lines
            .next()
            .ok_or("missing header")?
            .map_err(|e| e.to_string())?;
        if header != Settlement::header() {
            return Err("unexpected feed columns".into());
        }
        for (index, line) in lines.enumerate() {
            let decoded = line.map_err(|e| e.to_string()).and_then(|raw| {
                Settlement::decode(&raw).map_err(|e| e.to_string())
            });
            match decoded.and_then(|row| self.insert(row)) {
                Ok(true) => result.inserted += 1,
                Ok(false) => result.ignored += 1,
                Err(e) => result.rejected.push((index + 2, e)),
            }
        }
        if atomic && !result.successful() {
            self.rows.truncate(checkpoint);
            self.by_id.retain(|_, i| *i < checkpoint);
            self.generation = revision;
            return Err(format!("batch rejected: {:?}", result.rejected));
        }
        Ok(result)
    }

    pub fn save(&self, mut target: impl Write) -> std::io::Result<()> {
        writeln!(target, "{}", Settlement::header())?;
        for row in &self.rows {
            writeln!(target, "{}", row.encode())?
        }
        target.flush()
    }

    pub fn iter(&self) -> impl DoubleEndedIterator<Item = &Settlement> {
        self.rows.iter()
    }

    pub fn read(
        &self,
        query: &Selection,
        offset: usize,
        limit: usize,
    ) -> Vec<&Settlement> {
        self.iter()
            .filter(|r| query.allows(r))
            .skip(offset)
            .take(limit)
            .collect()
    }

    pub fn since(&self, cutoff: u64) -> Vec<&Settlement> {
        let mut result: Vec<_> =
            self.iter().filter(|r| r.posted_ms >= cutoff).collect();
        result.sort_by_key(|r| r.posted_ms);
        result
    }

    pub fn groups(&self) -> BTreeSet<&str> {
        self.iter().map(|r| r.merchant.as_str()).collect()
    }

    pub fn latest(&self, group: &str) -> Option<&Settlement> {
        self.iter()
            .filter(|r| r.merchant == group)
            .max_by_key(|r| r.posted_ms)
    }

    pub fn failures(&self) -> impl Iterator<Item = &Settlement> {
        self.iter().filter(|r| !r.settled)
    }

    pub fn purge_before(&mut self, cutoff: u64) -> usize {
        let before = self.len();
        self.rows.retain(|r| r.posted_ms >= cutoff);
        if self.rows.len() != before {
            self.by_id.clear();
            for (index, row) in self.rows.iter().enumerate() {
                self.by_id.insert(row.id.clone(), index);
            }
            self.generation += 1
        }
        before - self.len()
    }

    pub fn combine(&mut self, other: &Self) -> Result<usize, String> {
        let mut next = self.clone();
        let original = self.len();
        for row in other.iter() {
            next.insert(row.clone())?;
        }
        *self = next;
        Ok(self.len() - original)
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct Reconciliation {
    pub added: Vec<String>,
    pub missing: Vec<String>,
    pub changed: BTreeMap<String, Vec<crate::settlement::Change>>,
}

impl Journal {
    pub fn compare(&self, newer: &Self) -> Reconciliation {
        let mut result = Reconciliation::default();
        for row in &self.rows {
            match newer.get(&row.id) {
                None => result.missing.push(row.id.clone()),
                Some(next) if next != row => {
                    result
                        .changed
                        .insert(row.id.clone(), row.differences(next));
                }
                _ => {}
            }
        }
        for row in &newer.rows {
            if self.get(&row.id).is_none() {
                result.added.push(row.id.clone())
            }
        }
        result
    }

    pub fn window(&self, from: u64, until: u64) -> Self {
        let mut result = Self::default();
        for row in self.iter() {
            if (from..until).contains(&row.posted_ms) {
                result.insert(row.clone()).expect("unique source id");
            }
        }
        result
    }

    pub fn replace(
        &mut self,
        id: &str,
        changes: &[(&str, &str)],
        expected: u64,
    ) -> Result<Settlement, String> {
        if self.generation != expected {
            return Err("revision conflict".into());
        }
        let index = self.by_id.get(id).copied().ok_or("unknown record")?;
        let replacement = self.rows[index]
            .patched(changes)
            .map_err(|e| e.to_string())?;
        if replacement.id != id {
            return Err("id cannot change".into());
        }
        if self.rows[index] != replacement {
            self.rows[index] = replacement.clone();
            self.generation += 1
        }
        Ok(replacement)
    }

    pub fn verify(&self) -> Result<(), String> {
        if self.by_id.len() != self.rows.len() {
            return Err("index length mismatch".into());
        }
        for (index, row) in self.rows.iter().enumerate() {
            if self.by_id.get(&row.id) != Some(&index) {
                return Err(format!("bad index for {}", row.id));
            }
        }
        Ok(())
    }
}
