use ringbuf_wrap::ring_buffer::RingBuffer;
use std::collections::VecDeque;

#[test]
fn displacement_and_order() {
    let mut q = RingBuffer::new(3);
    for n in 0..3 {
        assert_eq!(q.push(n), None)
    }
    assert_eq!(q.push(3), Some(0));
    assert_eq!(q.peek(0), Some(&1));
    assert_eq!(q.peek(2), Some(&3));
    assert_eq!(q.push(4), Some(1));
    assert_eq!(q.drain(2), vec![2, 3]);
    assert_eq!(q.pop(), Some(4));
    assert!(q.is_empty());
}

#[test]
fn split_tail() {
    let mut q = RingBuffer::new(4);
    for n in 1..5 {
        q.push(n);
    }
    assert_eq!(q.pop(), Some(1));
    q.push(5);
    assert_eq!(q.peek(3), Some(&5));
    assert_eq!(q.drain(usize::MAX), vec![2, 3, 4, 5]);
}

#[test]
fn owned_values() {
    #[derive(Debug, PartialEq)]
    struct Job(u32);
    for cap in 0..=9 {
        let mut q = RingBuffer::new(cap);
        let mut expected = VecDeque::new();
        for n in 0..400 {
            match (n * 37 + n / 7) % 23 {
                0 => {
                    q.clear();
                    expected.clear()
                }
                1..=4 => assert_eq!(q.pop(), expected.pop_front()),
                5..=7 => {
                    let count = n as usize % 6;
                    assert_eq!(
                        q.drain(count),
                        expected
                            .drain(..count.min(expected.len()))
                            .collect::<Vec<_>>()
                    )
                }
                _ => {
                    expected.push_back(Job(n));
                    let displaced = if expected.len() > cap {
                        expected.pop_front()
                    } else {
                        None
                    };
                    assert_eq!(q.push(Job(n)), displaced)
                }
            }
            assert_eq!(q.capacity(), cap);
            assert_eq!(q.len(), expected.len());
            assert_eq!(q.is_empty(), expected.is_empty());
            for i in 0..=cap {
                assert_eq!(q.peek(i), expected.get(i))
            }
            assert_eq!(q.peek(usize::MAX), None);
        }
    }
}
