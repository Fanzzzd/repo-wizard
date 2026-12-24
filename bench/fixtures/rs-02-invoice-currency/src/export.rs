//! Render operations reports without depending on a terminal or browser.
use crate::{
    settings::Profile,
    settlement::{Settlement, FIELDS},
    statistics::Summary,
};
use std::fmt::Write;

fn csv_cell(text: &str) -> String {
    if text.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text.to_string()
    }
}

fn html_cell(value: &str) -> String {
    let mut output = String::new();
    for ch in value.chars() {
        match ch {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\'' => output.push_str("&#39;"),
            other => output.push(other),
        }
    }
    output
}

fn truncate(value: &str, width: usize) -> String {
    if width == 0 {
        return String::new();
    }
    if value.chars().count() <= width {
        return value.into();
    }
    let mut result: String = value.chars().take(width - 1).collect();
    result.push('…');
    result
}

#[derive(Clone, Debug, PartialEq)]
pub struct Table {
    pub title: String,
    pub header: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

impl Table {
    pub fn new(title: &str, columns: &[&str]) -> Self {
        Self {
            title: title.into(),
            header: columns.iter().map(|s| s.to_string()).collect(),
            rows: Vec::new(),
        }
    }

    pub fn push(&mut self, cells: Vec<String>) -> Result<(), String> {
        if cells.len() != self.header.len() {
            return Err(format!(
                "expected {} cells but received {}",
                self.header.len(),
                cells.len()
            ));
        }
        self.rows.push(cells);
        Ok(())
    }

    pub fn records(
        rows: &[&Settlement],
        profile: &Profile,
    ) -> Result<Self, String> {
        let compact = ["id", "merchant", "elapsed_ms"];
        let fields = if profile.compact {
            &compact[..]
        } else {
            &FIELDS[..]
        };
        let mut table = Self::new(&profile.title, fields);
        for row in rows.iter().take(profile.max_rows) {
            let safe;
            let source = if profile.redact {
                safe = row.redact();
                &safe
            } else {
                *row
            };
            table.push(source.project(fields).map_err(|e| e.to_string())?)?;
        }
        Ok(table)
    }

    pub fn breakdown(
        rows: &[&Settlement],
        profile: &Profile,
    ) -> Result<Self, String> {
        let mut table = Self::new(
            &profile.title,
            &[
                &profile.group_by,
                "count",
                "success %",
                "mean",
                "median",
                "p95",
                "max",
            ],
        );
        let groups = Summary::grouped(rows, &profile.group_by)
            .map_err(|e| e.to_string())?;
        for (key, summary) in groups {
            let measure = summary
                .metric(&profile.order_by)
                .map_err(|e| e.to_string())?;
            let precision = profile.precision;
            let rate = 100.0 * summary.success_rate().unwrap_or_default();
            let average = measure.average().unwrap_or_default();
            table.push(vec![
                key,
                summary.count.to_string(),
                format!("{rate:.precision$}"),
                format!("{average:.precision$}"),
                measure.percentile(50).unwrap_or_default().to_string(),
                measure.percentile(95).unwrap_or_default().to_string(),
                measure.percentile(100).unwrap_or_default().to_string(),
            ])?;
        }
        Ok(table)
    }

    pub fn page(&self, number: usize, size: usize) -> Self {
        let offset = number.saturating_mul(size);
        Self {
            title: self.title.clone(),
            header: self.header.clone(),
            rows: self.rows.iter().skip(offset).take(size).cloned().collect(),
        }
    }

    pub fn transpose(&self) -> Self {
        let mut columns = vec!["field".to_string()];
        columns.extend((1..=self.rows.len()).map(|n| n.to_string()));
        let mut output = Self {
            title: self.title.clone(),
            header: columns,
            rows: Vec::new(),
        };
        for (index, label) in self.header.iter().enumerate() {
            let mut values = vec![label.clone()];
            for row in &self.rows {
                values.push(row[index].clone())
            }
            output.rows.push(values)
        }
        output
    }

    pub fn widths(&self, profile: &Profile) -> Vec<usize> {
        let mut widths = vec![0; self.header.len()];
        for row in self.lines(profile.show_header) {
            for (index, value) in row.iter().enumerate() {
                let count = value.chars().count().min(profile.column_width);
                widths[index] = widths[index].max(count)
            }
        }
        widths
    }

    fn lines(&self, show_header: bool) -> impl Iterator<Item = &Vec<String>> {
        std::iter::once(&self.header)
            .filter(move |_| show_header)
            .chain(&self.rows)
    }

    pub fn csv(&self, profile: &Profile) -> String {
        let mut output = String::new();
        for row in self.lines(profile.show_header) {
            for (index, value) in row.iter().enumerate() {
                if index != 0 {
                    output.push(',')
                }
                output.push_str(&csv_cell(value))
            }
            output.push_str("\r\n")
        }
        output
    }

    pub fn html(&self, profile: &Profile) -> String {
        let mut output = String::from("<table>\n");
        writeln!(output, "<caption>{}</caption>", html_cell(&self.title))
            .unwrap();
        if profile.show_header {
            output.push_str("<thead><tr>");
            for column in &self.header {
                write!(output, "<th scope=\"col\">{}</th>", html_cell(column))
                    .unwrap();
            }
            output.push_str("</tr></thead>\n")
        }
        output.push_str("<tbody>\n");
        for row in &self.rows {
            output.push_str("<tr>");
            for cell in row {
                write!(output, "<td>{}</td>", html_cell(cell)).unwrap();
            }
            output.push_str("</tr>\n")
        }
        output.push_str("</tbody>\n</table>\n");
        output
    }

    pub fn plain(&self, profile: &Profile) -> String {
        let widths = self.widths(profile);
        let separator = if profile.compact { " " } else { " | " };
        let mut output = String::new();
        for (index, row) in self.lines(profile.show_header).enumerate() {
            let cells: Vec<_> = row
                .iter()
                .zip(&widths)
                .map(|(value, &width)| {
                    let short = truncate(value, width);
                    format!("{short:width$}")
                })
                .collect();
            output.push_str(cells.join(separator).trim_end());
            output.push('\n');
            if profile.show_header && index == 0 && !profile.compact {
                let border = widths
                    .iter()
                    .map(|&width| "-".repeat(width))
                    .collect::<Vec<_>>()
                    .join("-+-");
                output.push_str(&border);
                output.push('\n')
            }
        }
        output
    }

    pub fn render(&self, profile: &Profile) -> Result<String, String> {
        match profile.format.as_str() {
            "csv" => Ok(self.csv(profile)),
            "table" => Ok(self.plain(profile)),
            "html" => Ok(self.html(profile)),
            other => Err(format!("unsupported report format: {other}")),
        }
    }
}
