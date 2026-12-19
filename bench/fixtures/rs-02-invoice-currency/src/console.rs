//! Stateful report commands for the billing support console.
use crate::{
    export::Table,
    journal::Journal,
    selection::Selection,
    settings::Profile,
    settlement::{Settlement, FIELDS},
    statistics::Summary,
};

#[derive(Debug, PartialEq)]
pub enum Command {
    Help,
    Status,
    Fields,
    Show(String),
    Configure(String, String),
    Reset,
    Profile,
    History,
    Next,
    Previous,
    Page(usize),
    Select(Vec<String>),
    List,
    Summary,
    Series(u64),
    Latest(String),
    Groups,
}

impl Command {
    pub fn parse(source: &str) -> Result<Self, String> {
        let mut words = source.split_whitespace();
        let verb = words.next().ok_or("expected command")?;
        let args: Vec<_> = words.collect();
        match (verb, args.as_slice()) {
            ("help", []) => Ok(Self::Help),
            ("status", []) => Ok(Self::Status),
            ("fields", []) => Ok(Self::Fields),
            ("show", [id]) => Ok(Self::Show(id.to_string())),
            ("set", [key, values @ ..]) if !values.is_empty() => {
                Ok(Self::Configure(key.to_string(), values.join(" ")))
            }
            ("reset", []) => Ok(Self::Reset),
            ("profile", []) => Ok(Self::Profile),
            ("history", []) => Ok(Self::History),
            ("next", []) => Ok(Self::Next),
            ("prev", []) => Ok(Self::Previous),
            ("page", [number]) => Ok(Self::Page(
                number.parse().map_err(|_| "page must be an integer")?,
            )),
            ("select", items) => Ok(Self::Select(
                items.iter().map(|value| value.to_string()).collect(),
            )),
            ("list", []) => Ok(Self::List),
            ("summary", []) => Ok(Self::Summary),
            ("series", [period]) => {
                Ok(Self::Series(period.parse().map_err(|_| "invalid period")?))
            }
            ("latest", [group]) => Ok(Self::Latest(group.to_string())),
            ("groups", []) => Ok(Self::Groups),
            _ => Err(format!("unexpected command or arguments: {source}")),
        }
    }
}

#[derive(Debug, Default)]
pub struct Console {
    pub journal: Journal,
    pub profile: Profile,
    selection: Selection,
    history: Vec<String>,
    page: usize,
}

impl Console {
    pub fn open(journal: Journal, profile: Profile) -> Self {
        Self {
            journal,
            profile,
            ..Self::default()
        }
    }

    pub fn current_page(&self) -> usize {
        self.page
    }

    pub fn reset(&mut self) {
        self.page = 0;
        self.selection = Selection::default();
        self.profile = Profile::default()
    }

    pub fn selected(&self) -> Vec<&Settlement> {
        let mut rows = self.selection.filter(self.journal.iter());
        if !self.profile.include_failures {
            rows.retain(|r| r.settled)
        }
        rows.sort_by_key(|row| {
            row.measure(&self.profile.order_by).unwrap_or_default()
        });
        if self.profile.descending {
            rows.reverse()
        }
        if self.profile.deduplicate {
            let mut seen = std::collections::BTreeSet::new();
            rows.retain(|row| seen.insert(&row.merchant));
        }
        rows.truncate(self.profile.max_rows);
        rows
    }

    pub fn run(&mut self, line: &str) -> Result<String, String> {
        let command = Command::parse(line)?;
        let result = self.execute(command)?;
        if self.history.len() >= 50 {
            self.history.remove(0);
        }
        self.history.push(line.trim().to_string());
        Ok(result)
    }

    pub fn batch(&mut self, script: &str) -> Result<String, String> {
        let mut out = String::new();
        for (i, raw) in script.lines().enumerate() {
            let line = raw.trim();
            if line.starts_with('#') || line.is_empty() {
                continue;
            }
            let result = self
                .run(line)
                .map_err(|e| format!("command {}: {e}", i + 1))?;
            out.push_str(&result);
            if !result.ends_with('\n') {
                out.push('\n')
            }
        }
        Ok(out)
    }

    pub fn status(&self) -> String {
        format!(
            "{} records, {} selected, {} failures, revision {}",
            self.journal.len(),
            self.selected().len(),
            self.journal.failures().count(),
            self.journal.generation()
        )
    }

    pub fn page(&mut self, index: usize) -> Result<String, String> {
        let selected = self.selected();
        let size = self.profile.page_size;
        let offset = index.saturating_mul(size);
        if index > 0 && offset >= selected.len() {
            return Err("page beyond last record".into());
        }
        let end = selected.len().min(offset.saturating_add(size));
        let table = Table::records(&selected[offset..end], &self.profile)?;
        let output = table.render(&self.profile)?;
        self.page = index;
        Ok(output)
    }

    fn detail(&self, row: Option<&Settlement>) -> Result<String, String> {
        let entry = row.ok_or("record not found")?;
        Table::records(&[entry], &self.profile)?
            .transpose()
            .render(&self.profile)
    }

    fn series(&self, period: u64) -> Result<String, String> {
        let mut table = Table::new(
            &self.profile.title,
            &["posted_ms", "records", "successes", "elapsed_ms p95"],
        );
        for (time, summary) in Summary::series(&self.selected(), period)? {
            table.push(vec![
                time.to_string(),
                summary.count.to_string(),
                summary.successes.to_string(),
                summary
                    .elapsed_ms
                    .percentile(95)
                    .unwrap_or_default()
                    .to_string(),
            ])?;
        }
        table.render(&self.profile)
    }

    pub fn execute(&mut self, command: Command) -> Result<String, String> {
        match command {
            Command::Help => Ok([
                "list | page INDEX | next | prev",
                "show ID | latest merchant | groups",
                "select FIELD=VALUE ... | fields",
                "summary | series MILLISECONDS | status",
                "profile | set KEY VALUE | reset | history",
            ]
            .join("\n")),
            Command::Status => Ok(self.status()),
            Command::Fields => Ok(FIELDS.join("\n")),
            Command::Show(id) => self.detail(self.journal.get(&id)),
            Command::Latest(group) => self.detail(self.journal.latest(&group)),
            Command::Configure(key, value) => {
                self.profile.set(&key, &value)?;
                self.page = 0;
                Ok(format!("updated {key}"))
            }
            Command::Reset => {
                self.reset();
                Ok("settings reset".into())
            }
            Command::Profile => Ok(self.profile.save()),
            Command::History => Ok(self.history.join("\n")),
            Command::Next => self.page(self.page + 1),
            Command::Previous => self.page(self.page.saturating_sub(1)),
            Command::Page(n) => self.page(n),
            Command::List => self.page(0),
            Command::Summary => {
                Table::breakdown(&self.selected(), &self.profile)?
                    .render(&self.profile)
            }
            Command::Series(period) => self.series(period),
            Command::Groups => Ok(self
                .journal
                .groups()
                .into_iter()
                .collect::<Vec<_>>()
                .join("\n")),
            Command::Select(args) => {
                let values: Vec<_> = args.iter().map(String::as_str).collect();
                self.selection = Selection::parse(&values)?;
                self.page = 0;
                Ok(self.status())
            }
        }
    }
}
