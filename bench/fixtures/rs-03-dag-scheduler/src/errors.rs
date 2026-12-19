#[derive(Debug, PartialEq, Eq)]
pub enum ScheduleError {
    Missing { task: String, dependency: String },
    Blocked,
}
