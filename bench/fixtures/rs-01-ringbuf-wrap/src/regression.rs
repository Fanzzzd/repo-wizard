use crate::{
    collector::Collector,
    ring_buffer::RingBuffer,
    sample::{Sample, Sink},
};

#[test]
fn short_queue() {
    let mut q = RingBuffer::new(5);
    assert!(q.is_empty());
    q.push("a");
    q.push("b");
    assert_eq!(q.peek(1), Some(&"b"));
    assert_eq!(q.drain(1), vec!["a"]);
    assert_eq!(q.pop(), Some("b"));
    assert_eq!(q.pop(), None)
}

#[test]
fn collector() {
    struct Output(Vec<u64>);

    impl Sink for Output {
        fn write(&mut self, items: &[Sample]) -> Result<(), String> {
            self.0.extend(items.iter().map(|x| x.collected_ms));
            Ok(())
        }
    }
    let mut c = Collector::new(10);
    let mut sink = Output(vec![]);
    c.ingest("cpu,4,0.3").unwrap();
    assert!(c.ingest("cpu,5,NaN").is_err());
    assert_eq!(c.oldest(), Some(4));
    assert_eq!(c.flush(&mut sink, 10), Ok(1));
    assert_eq!(sink.0, vec![4]);
}

#[test]
fn queue_reuse() {
    let mut queue = RingBuffer::new(2);
    assert_eq!(queue.push(String::from("first")), None);
    assert_eq!(queue.drain(0), Vec::<String>::new());
    assert_eq!(queue.pop().as_deref(), Some("first"));
    queue.push(String::from("second"));
    queue.clear();
    assert!(queue.is_empty());
    assert_eq!(queue.peek(0), None);
    assert_eq!(queue.capacity(), 2);
}

// Operations reports
mod reporting {
    use crate::{
        console::{Command, Console},
        delivery::{Delivery, FIELDS},
        export::Table,
        journal::Journal,
        selection::{Bounds, Labels, Selection},
        settings::Profile,
        statistics::{Distribution, Summary},
    };

    fn sample(id: &str, group: &str, at: u64) -> Delivery {
        Delivery {
            id: id.into(),
            stream: group.into(),
            collector: "sample-collector".into(),
            region: "sample-region".into(),
            endpoint: "sample-endpoint".into(),
            encoding: "sample-encoding".into(),
            reason: "sample-reason".into(),
            collected_ms: at + 0,
            elapsed_ms: at + 1,
            sample_count: at + 2,
            byte_count: at + 3,
            retries: at + 4,
            accepted: at % 2 == 0,
        }
    }

    fn records() -> Journal {
        let mut j = Journal::default();
        for (id, group, at) in
            [("p", "east", 3), ("q", "west", 8), ("r", "east", 6)]
        {
            assert!(j.insert(sample(id, group, at)).unwrap())
        }
        j
    }

    #[test]
    fn feed_roundtrip() {
        let row = sample("a", "x", 3);
        assert_eq!(Delivery::decode(&row.encode()).unwrap(), row);
        assert_eq!(
            row.project(&["id", "stream", "collected_ms"]).unwrap(),
            ["a", "x", "3"]
        );
        assert!(Delivery::decode("bad").is_err());
        assert!(row.field("unknown").is_err());
        assert_eq!(row.project(&FIELDS).unwrap().len(), FIELDS.len());
        assert_ne!(row.redact(), row);
    }

    #[test]
    fn report_preferences() {
        let defaults = Profile::default();
        let mut p = defaults.clone();
        assert_eq!(Profile::load(&p.save()).unwrap(), p);
        p.apply("# read views\npage_size=10\nformat=csv").unwrap();
        assert_eq!(defaults.changed(&p), ["format", "page_size"]);
        assert!(p.apply("page_size=3\nprecision=100").is_err());
        assert_eq!(p.page_size, 10);
        assert_eq!(p.format, "csv");
    }

    #[test]
    fn reject_invalid_preferences() {
        for (key, value) in [
            ("title", " "),
            ("owner", " "),
            ("timezone", " "),
            ("destination", " "),
            ("locale", " "),
            ("group_by", "invalid"),
            ("order_by", "invalid"),
            ("format", "invalid"),
            ("page_size", "501"),
            ("max_rows", "100001"),
            ("retention_days", "3651"),
            ("precision", "7"),
            ("column_width", "129"),
            ("sample_size", "10001"),
            ("descending", "invalid"),
            ("show_header", "invalid"),
            ("include_failures", "invalid"),
            ("deduplicate", "invalid"),
            ("compact", "invalid"),
            ("redact", "invalid"),
        ] {
            let mut profile = Profile::default();
            assert!(profile.set(key, value).is_err(), "{key}");
            assert_eq!(profile, Profile::default());
        }
    }

    #[test]
    fn selectors() {
        let labels = Labels::parse("e*,!echo").unwrap();
        assert!(labels.allows("East"));
        assert!(!labels.allows("echo"));
        assert!(!labels.allows("west"));
        assert!(Labels::parse("foo,!foo").is_err());
        assert!(Bounds::parse("..10").unwrap().allows(10));
        assert!(Bounds::parse("11..10").is_err());
        assert!(Bounds::parse("0").unwrap().allows(0));
        let selection =
            Selection::parse(&["stream=east", "collected_ms=4.."]).unwrap();
        let journal = records();
        let found = journal.read(&selection, 0, 1);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "r")
    }

    #[test]
    fn snapshot_roundtrip() {
        let source = records();
        let mut copy = Journal::default();
        let mut file = Vec::new();
        source.save(&mut file).unwrap();
        let receipt = copy.import(file.as_slice(), true).unwrap();
        assert_eq!(receipt.inserted, 3);
        assert_eq!(receipt.processed(), 3);
        assert_eq!(copy.import(file.as_slice(), true).unwrap().ignored, 3);
        assert_eq!(copy.get("q"), source.get("q"));
        assert_eq!(copy.latest("east").unwrap().id, "r");
        assert_eq!(copy.purge_before(5), 1);
        assert_eq!(copy.since(1)[0].id, "r");
        assert_eq!(copy.get("q").unwrap().collected_ms, 8);
    }

    #[test]
    fn rollback_bad_batch() {
        let mut input = Vec::new();
        records().save(&mut input).unwrap();
        input.extend_from_slice(b"bad\n");
        let mut copy = Journal::default();
        assert!(copy.import(input.as_slice(), true).is_err());
        assert!(copy.is_empty());
        assert_eq!(copy.generation(), 0);
        let receipt = copy.import(input.as_slice(), false).unwrap();
        assert_eq!(receipt.rejected[0].0, 5);
        assert_eq!(receipt.processed(), 4);
        assert_eq!(copy.combine(&records()), Ok(0));
    }

    #[test]
    fn distribution() {
        let mut d = Distribution::default();
        assert_eq!(d.average(), None);
        for v in [5, 1, 3, 7, 9] {
            d.observe(v)
        }
        assert_eq!(d.total(), 25);
        assert_eq!(d.average(), Some(5.0));
        assert_eq!(d.percentile(50), Some(5));
        assert_eq!(d.percentile(100), Some(9));
        assert_eq!(d.histogram(&[2, 5, 7]).unwrap(), [1, 2, 1, 1]);
        assert!(d.histogram(&[3, 3]).is_err());
        let source = records();
        let rows: Vec<_> = source.iter().collect();
        let summary = Summary::collect(&rows);
        assert_eq!(summary.count, 3);
        assert_eq!(summary.successes, 2);
        assert_eq!(summary.collected_ms.total(), 17);
        let groups = Summary::grouped(&rows, "stream").unwrap();
        assert_eq!(groups["east"].count, 2);
        assert_eq!(Summary::series(&rows, 5).unwrap().len(), 2);
    }

    #[test]
    fn escaping() {
        let mut t = Table::new("<title>", &["region", "quote"]);
        t.push(vec!["a,b".into(), "x&y".into()]).unwrap();
        let p = Profile::default();
        assert!(t.csv(&p).contains("\"a,b\""));
        assert!(t.html(&p).contains("&lt;title&gt;"));
        assert!(t.html(&p).contains("x&amp;y"));
        assert!(t.push(vec!["short".into()]).is_err());
        assert_eq!(t.transpose().rows.len(), 2);
    }

    #[test]
    fn console_commands() {
        let mut c = Console::open(records(), Profile::default());
        c.batch("set format csv\nset page_size 1\nset compact yes")
            .unwrap();
        assert!(c.run("list").unwrap().contains("q,west"));
        assert!(c.run("next").unwrap().contains("r,east"));
        assert!(c.run("select stream=east").unwrap().contains("2 selected"));
        assert_eq!(c.current_page(), 0);
        assert!(c.run("summary").unwrap().contains("east,2"));
        assert!(c.run("page 4").is_err());
        assert!(c.run("series 0").is_err());
        assert!(c.run("history").unwrap().contains("next"));
        assert!(Command::parse("latest").is_err());
        assert_eq!(c.run("groups").unwrap(), "east\nwest");
    }

    #[test]
    fn patch_audit() {
        let mut j = records();
        let original = j.clone();
        let version = j.generation();
        assert!(j.replace("p", &[("id", "x")], version).is_err());
        assert!(j.replace("p", &[("collected_ms", "bad")], version).is_err());
        let row = j.replace("p", &[("stream", "north")], version).unwrap();
        assert_eq!(row.stream, "north");
        assert!(j.replace("q", &[("stream", "west")], version).is_err());
        let delta = original.compare(&j);
        assert_eq!(delta.changed["p"][0].field, "stream");
        assert_eq!(delta.changed["p"][0].before, "east");
        assert_eq!(delta.changed["p"][0].after, "north");
        let subset = j.window(3, 8);
        subset.verify().unwrap();
        assert_eq!(j.compare(&subset).missing, ["q"]);
        assert_eq!(subset.compare(&j).added, ["q"]);
    }

    #[test]
    fn trends() {
        let mut data = Distribution::default();
        for v in [1, 5, 3, 7, 100] {
            data.observe(v)
        }
        assert_eq!(data.minimum(), Some(1));
        assert_eq!(data.maximum(), Some(100));
        assert_eq!(data.trimmed_mean(1), Some(5.0));
        assert_eq!(data.rolling_mean(2), [3.0, 4.0, 5.0, 53.5]);
        assert!(data.rolling_mean(0).is_empty());
        let j = records();
        let rows: Vec<_> = j.iter().collect();
        let current = Summary::collect(&rows);
        let previous = Summary::collect(&rows[0..1]);
        assert_eq!(current.compare(&previous).len(), 5);
        assert_eq!(
            Summary::top(&rows, "stream", 1).unwrap(),
            vec![("east".to_string(), 2)]
        );
    }

    #[test]
    fn remapped_input() {
        let source = sample("a", "north", 12);
        let mut columns = FIELDS;
        columns.reverse();
        let values = source.project(&columns).unwrap();
        let refs: Vec<_> = values.iter().map(String::as_str).collect();
        assert_eq!(Delivery::from_columns(&columns, &refs).unwrap(), source);
        assert!(source.patched(&[("accepted", "unknown")]).is_err());
        assert!(source.patched(&[("stream", "evil\tvalue")]).is_err());
    }
}
