#[derive(Debug, PartialEq)]
pub struct Sample {
    pub stream: String,
    pub collected_ms: u64,
    pub value: f64,
}

impl Sample {
    pub fn read(line: &str) -> Result<Self, &'static str> {
        let mut fields = line.splitn(3, ',');
        let stream = fields
            .next()
            .filter(|s| !s.is_empty())
            .ok_or("stream")?
            .to_owned();
        let collected_ms = fields
            .next()
            .ok_or("timestamp")?
            .parse()
            .map_err(|_| "timestamp")?;
        let value = fields
            .next()
            .ok_or("value")?
            .parse::<f64>()
            .map_err(|_| "value")?;
        if !value.is_finite() {
            return Err("non-finite");
        }
        Ok(Self {
            stream,
            collected_ms,
            value,
        })
    }
}
pub trait Sink {
    fn write(&mut self, batch: &[Sample]) -> Result<(), String>;
}
