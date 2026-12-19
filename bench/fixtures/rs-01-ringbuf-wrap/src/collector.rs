use crate::{
    ring_buffer::RingBuffer,
    sample::{Sample, Sink},
};

pub struct Collector {
    queue: RingBuffer<Sample>,
    pub lost: u64,
}

impl Collector {
    pub fn new(limit: usize) -> Self {
        Self {
            queue: RingBuffer::new(limit),
            lost: 0,
        }
    }

    pub fn ingest(&mut self, line: &str) -> Result<(), &'static str> {
        let sample = Sample::read(line)?;
        if self.queue.push(sample).is_some() {
            self.lost += 1
        }
        Ok(())
    }

    pub fn oldest(&self) -> Option<u64> {
        self.queue.peek(0).map(|s| s.collected_ms)
    }

    pub fn flush(
        &mut self,
        sink: &mut impl Sink,
        max: usize,
    ) -> Result<usize, String> {
        let batch = self.queue.drain(max);
        if batch.is_empty() {
            return Ok(0);
        }
        if let Err(e) = sink.write(&batch) {
            self.lost += batch.len() as u64;
            return Err(e);
        }
        Ok(batch.len())
    }
}
