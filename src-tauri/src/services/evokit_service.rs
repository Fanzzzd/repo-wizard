use crate::types::{EvoProjectSummary, EvoRecordSummary};
use anyhow::Result;
use std::collections::HashMap;
use std::path::Path;

const EVO_KINDS: &[&str] = &["idea", "lead", "sota", "decision", "lever", "blacklist"];

fn unquote(val: &str) -> String {
    let v = val.trim();
    if (v.starts_with('"') && v.ends_with('"') && v.len() >= 2)
        || (v.starts_with('\'') && v.ends_with('\'') && v.len() >= 2)
    {
        v[1..v.len() - 1].replace("\\\"", "\"").replace("\\n", " ")
    } else {
        v.to_string()
    }
}

fn parse_front_matter_and_heading(content: &str) -> (HashMap<String, String>, Option<String>) {
    let mut map = HashMap::new();
    let mut heading: Option<String> = None;
    let mut lines = content.lines();
    let mut in_fm = false;

    if let Some(first) = lines.next() {
        if first.trim() == "---" {
            in_fm = true;
        } else if let Some(h) = first.trim().strip_prefix("# ") {
            heading = Some(h.trim().to_string());
        }
    }

    for line in lines {
        let trimmed = line.trim();
        if in_fm {
            if trimmed == "---" {
                in_fm = false;
                continue;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                map.insert(k.trim().to_string(), unquote(v));
            }
        } else if heading.is_none() {
            if let Some(h) = trimmed.strip_prefix("# ") {
                let h = h.trim();
                if !h.is_empty() {
                    heading = Some(h.to_string());
                    break;
                }
            }
        }
    }
    (map, heading)
}

pub async fn get_evokit_summary(root_path: &Path) -> Result<EvoProjectSummary> {
    let root = root_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let evo_dir = root.join("evo");
        let evo_toml = root.join(".evo.toml");
        if !evo_dir.is_dir() && !evo_toml.is_file() {
            return Ok(EvoProjectSummary {
                enabled: false,
                profile: "none".to_string(),
                counts: HashMap::new(),
                records: vec![],
            });
        }

        let mut profile = "research".to_string();
        if let Ok(toml_text) = std::fs::read_to_string(&evo_toml) {
            for line in toml_text.lines() {
                if let Some((k, v)) = line.split_once('=') {
                    if k.trim() == "profile" {
                        profile = unquote(v);
                    }
                }
            }
        }

        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut records: Vec<EvoRecordSummary> = Vec::new();

        for &kind in EVO_KINDS {
            let kind_dir = evo_dir.join(kind);
            let mut count = 0usize;
            if let Ok(entries) = std::fs::read_dir(&kind_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("md") {
                        continue;
                    }
                    count += 1;
                    if let Ok(content) = std::fs::read_to_string(&path) {
                        let (fm, heading) = parse_front_matter_and_heading(&content);
                        let id = fm.get("id").cloned().unwrap_or_else(|| {
                            path.file_stem()
                                .and_then(|s| s.to_str())
                                .unwrap_or("UNKNOWN")
                                .to_string()
                        });
                        let title = fm
                            .get("title")
                            .cloned()
                            .or(heading)
                            .unwrap_or_else(|| id.clone());
                        let status = fm
                            .get("status")
                            .cloned()
                            .unwrap_or_else(|| "ACTIVE".to_string());
                        let source = fm.get("source").cloned();
                        let summary = fm
                            .get("transfer")
                            .or_else(|| fm.get("hypothesis"))
                            .or_else(|| fm.get("claim"))
                            .or_else(|| fm.get("reason"))
                            .cloned();

                        records.push(EvoRecordSummary {
                            id,
                            kind: kind.to_string(),
                            title,
                            status,
                            source,
                            summary,
                            relative_path: format!(
                                "evo/{}/{}",
                                kind,
                                path.file_name().and_then(|s| s.to_str()).unwrap_or("")
                            ),
                        });
                    }
                }
            }
            counts.insert(kind.to_string(), count);
        }

        records.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.id.cmp(&b.id)));

        Ok(EvoProjectSummary {
            enabled: true,
            profile,
            counts,
            records,
        })
    })
    .await?
}
