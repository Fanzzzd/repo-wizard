use crate::{catalog::Catalog, errors::ScheduleError, scheduler::schedule};

pub fn describe(error: &ScheduleError) -> String {
    match error {
        ScheduleError::Missing { task, dependency } => {
            format!("{task} needs missing {dependency}")
        }
        ScheduleError::Blocked => "blocked dependencies".into(),
    }
}

pub fn preview(catalog: &impl Catalog) -> String {
    match schedule(catalog) {
        Ok(names) => names.join(" -> "),
        Err(e) => describe(&e),
    }
}
