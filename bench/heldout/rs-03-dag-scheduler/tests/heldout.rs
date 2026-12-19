use dag_scheduler::{
    catalog::Manifest, errors::ScheduleError, planner::preview,
    scheduler::schedule,
};

fn build(rows: &[(&str, i32, &[&str])]) -> Manifest {
    let mut m = Manifest::default();
    for &(id, p, needs) in rows {
        m.insert(id, p, needs).unwrap()
    }
    m
}

#[test]
fn dynamic_frontier() {
    let mut m = build(&[
        ("z", 1, &[]),
        ("p", 2, &["a", "a"]),
        ("s", i32::MIN, &[]),
        ("a", 1, &[]),
        ("t", i32::MAX, &["p"]),
        ("b", 1, &[]),
    ]);
    for _ in 0..6 {
        assert_eq!(schedule(&m).unwrap(), ["a", "p", "t", "b", "z", "s"]);
        m.0.rotate_left(1)
    }
}

#[test]
fn deterministic_witness() {
    let mut m = build(&[
        ("x", 1, &["x"]),
        ("b", 0, &["m"]),
        ("m", 0, &["z"]),
        ("z", 0, &["b", "done"]),
        ("a", 0, &["x", "m"]),
        ("done", 0, &[]),
    ]);
    for _ in 0..6 {
        assert_eq!(
            schedule(&m),
            Err(ScheduleError::Cycle(vec![
                "b".into(),
                "m".into(),
                "z".into(),
                "b".into()
            ]))
        );
        assert_eq!(preview(&m), "cycle: b -> m -> z -> b");
        m.0.rotate_right(1)
    }
}

#[test]
fn preserve_edges() {
    assert_eq!(preview(&build(&[("b", 1, &["b"])])), "cycle: b -> b");
    assert_eq!(
        preview(&build(&[
            ("a", 1, &["c"]),
            ("b", 2, &["a"]),
            ("c", 3, &["b"])
        ])),
        "cycle: a -> c -> b -> a"
    );
    let m = build(&[("u", 1, &["v"]), ("v", 2, &["v", "u"])]);
    assert_eq!(preview(&m), "cycle: u -> v -> u");
}
