#[derive(Clone, Debug)]
pub struct Task {
    pub id: String,
    pub priority: i32,
    pub needs: Vec<String>,
}
pub trait Catalog {
    fn tasks(&self) -> &[Task];
}

#[derive(Debug, Default)]
pub struct Manifest(pub Vec<Task>);

impl Catalog for Manifest {
    fn tasks(&self) -> &[Task] {
        &self.0
    }
}

impl Manifest {
    pub fn insert(
        &mut self,
        id: &str,
        priority: i32,
        needs: &[&str],
    ) -> Result<(), String> {
        if id.is_empty() || self.0.iter().any(|t| t.id == id) {
            return Err(format!("invalid task: {id}"));
        }
        self.0.push(Task {
            id: id.into(),
            priority,
            needs: needs.iter().map(|d| d.to_string()).collect(),
        });
        Ok(())
    }
}
