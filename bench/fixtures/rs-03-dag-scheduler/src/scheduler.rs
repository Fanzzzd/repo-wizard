use crate::{catalog::Catalog, errors::ScheduleError};

pub fn schedule(catalog: &impl Catalog) -> Result<Vec<String>, ScheduleError> {
    let tasks = catalog.tasks();
    for task in tasks {
        for id in &task.needs {
            if !tasks.iter().any(|t| &t.id == id) {
                return Err(ScheduleError::Missing {
                    task: task.id.clone(),
                    dependency: id.clone(),
                });
            }
        }
    }
    let mut ordered = vec![];
    while ordered.len() < tasks.len() {
        let next = tasks.iter().find(|t| {
            !ordered.contains(&t.id)
                && t.needs.iter().all(|id| ordered.contains(id))
        });
        match next {
            Some(t) => ordered.push(t.id.clone()),
            None => return Err(ScheduleError::Blocked),
        }
    }
    Ok(ordered)
}
