/// A fixed allocation for the most recent samples in arrival order.
#[derive(Debug)]
pub struct RingBuffer<T> {
    slots: Vec<Option<T>>,
    head: usize,
    len: usize,
}
impl<T> RingBuffer<T> {
    pub fn new(capacity: usize) -> Self {
        Self {
            slots: std::iter::repeat_with(|| None).take(capacity).collect(),
            head: 0,
            len: 0,
        }
    }

    pub fn capacity(&self) -> usize {
        self.slots.len()
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn push(&mut self, item: T) -> Option<T> {
        if self.capacity() == 0 {
            return Some(item);
        }
        let next = (self.head + self.len) % self.capacity();
        let previous = self.slots[next].replace(item);
        if self.len < self.capacity() {
            self.len += 1
        } else {
            self.head = next
        }
        previous
    }

    pub fn peek(&self, offset: usize) -> Option<&T> {
        if offset >= self.len {
            return None;
        }
        self.slots.get(self.head + offset)?.as_ref()
    }

    pub fn pop(&mut self) -> Option<T> {
        if self.is_empty() {
            return None;
        }
        let value = self.slots[self.head].take();
        self.head = (self.head + 1) % self.capacity();
        self.len -= 1;
        value
    }

    pub fn drain(&mut self, count: usize) -> Vec<T> {
        let count = count.min(self.len);
        let mut result = Vec::with_capacity(count);

        for slot in self.slots.iter_mut().skip(self.head).take(count) {
            if let Some(item) = slot.take() {
                result.push(item)
            }
        }
        self.len -= count;
        self.head += count;
        if self.len == 0 {
            self.head = 0
        }
        result
    }

    pub fn clear(&mut self) {
        for slot in &mut self.slots {
            *slot = None
        }
        self.head = 0;
        self.len = 0
    }
}
