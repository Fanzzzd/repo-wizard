use std::path::Path;

#[derive(Default, serde::Serialize)]
pub struct FileStat {
    pub path: String,
    pub kind: String,
    pub added: usize,
    pub removed: usize,
    pub rows: Vec<(char, String)>,
}

impl FileStat {
    pub fn stats(&self) -> String {
        if self.removed == 0 {
            format!("+{}", self.added)
        } else {
            format!("+{} -{}", self.added, self.removed)
        }
    }
}

// Store just the reachable diagonals at each edit distance. Cap both the
// backtrace and comparisons on adversarial inputs.
fn myers(a: &[&str], b: &[&str]) -> Option<Vec<char>> {
    let mut trace = Vec::<Vec<usize>>::new();
    let mut budget = 2_000_000usize;
    let advance = |last: &[usize], j: usize| {
        if j == 0 || (j < last.len() && last[j - 1] < last[j]) {
            (last[j], '+')
        } else {
            (last[j - 1] + 1, '-')
        }
    };
    for d in 0..=512.min(a.len() + b.len()) {
        let mut next = Vec::with_capacity(d + 1);
        for j in 0..=d {
            let mut x = if d == 0 {
                0
            } else {
                advance(&trace[d - 1], j).0
            };
            let mut y = x + d - 2 * j;
            while x < a.len() && y < b.len() {
                budget = budget.checked_sub(1)?;
                if a[x] != b[y] {
                    break;
                }
                x += 1;
                y += 1;
            }
            next.push(x);
            if x == a.len() && y == b.len() {
                let mut ops = Vec::new();
                let mut k = j;
                for last in trace.iter().rev() {
                    let (start, sign) = advance(last, k);
                    ops.extend(std::iter::repeat_n(' ', x - start));
                    ops.push(sign);
                    if sign == '-' {
                        k -= 1;
                    }
                    x = last[k];
                }
                ops.extend(std::iter::repeat_n(' ', x));
                ops.reverse();
                return Some(ops);
            }
        }
        trace.push(next);
    }
    None
}

pub fn compare(path: &Path, before: Option<&[u8]>, after: Option<&str>) -> FileStat {
    let before = String::from_utf8_lossy(before.unwrap_or_default());
    let a: Vec<_> = before.split_inclusive('\n').collect();
    let b: Vec<_> = after.unwrap_or_default().split_inclusive('\n').collect();
    let mut stat = FileStat {
        path: path.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let head = a.iter().zip(&b).take_while(|(l, r)| l == r).count();
    let tail = a[head..]
        .iter()
        .rev()
        .zip(b[head..].iter().rev())
        .take_while(|(l, r)| l == r)
        .count();
    let (old, new) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    let Some(mut ops) = myers(old, new) else {
        stat.added = new.len();
        stat.removed = old.len();
        stat.rows
            .push((' ', "Large replacement. Diff limit reached.".into()));
        return stat;
    };
    ops.extend(std::iter::repeat_n(' ', tail.min(3)));
    let mut left = head.saturating_sub(3);
    let mut right = left;
    let mut gap = false;
    for (i, sign) in std::iter::repeat_n(' ', head.min(3))
        .chain(ops.iter().copied())
        .enumerate()
    {
        let line = if sign == '+' { b[right] } else { a[left] };
        let left_label = if sign == '+' {
            stat.added += 1;
            String::new()
        } else {
            left += 1;
            left.to_string()
        };
        let right_label = if sign == '-' {
            stat.removed += 1;
            String::new()
        } else {
            right += 1;
            right.to_string()
        };
        let idx = i.saturating_sub(head.min(3));
        if i >= head.min(3)
            && !ops.is_empty()
            && ops[idx.saturating_sub(3)..ops.len().min(idx + 4)]
                .iter()
                .all(|s| *s == ' ')
        {
            if !gap {
                stat.rows.push((' ', "  …".into()));
            }
            gap = true;
        } else {
            gap = false;
            stat.rows.push((
                sign,
                format!(
                    "{left_label:>4} {right_label:>4} {sign} {}",
                    line.trim_end_matches(['\r', '\n'])
                ),
            ));
        }
    }
    stat
}

#[test]
fn context_and_distance_are_bounded() {
    let old = (0..40).map(|i| format!("line {i}\n")).collect::<String>();
    let edited = old.replace("line 10", "one").replace("line 30", "two");
    let stat = compare(Path::new("x"), Some(old.as_bytes()), Some(&edited));
    assert_eq!((stat.added, stat.removed, stat.rows.len()), (2, 2, 17));
    assert!(myers(&["x"; 600], &["y"; 600]).is_none());
}
