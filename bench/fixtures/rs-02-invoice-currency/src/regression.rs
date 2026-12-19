use crate::{formatter::receipt, tax::TaxRule};

#[test]
fn empty_statement() {
    assert_eq!(receipt(&[], TaxRule::exempt()), "USD 0.00");
    assert_eq!(receipt(&[], TaxRule { basis_points: 725 }), "USD 0.00");
}

#[test]
fn tax_configuration() {
    let standard = TaxRule { basis_points: 825 };
    assert_eq!(TaxRule::exempt().basis_points, 0);
    assert_eq!(standard.basis_points, 825);
    assert_eq!(receipt(&[], standard), receipt(&[], TaxRule::exempt()));
}

// Operations reports
mod reporting {
    use crate::{
        console::{Command, Console},
        export::Table,
        journal::Journal,
        selection::{Bounds, Labels, Selection},
        settings::Profile,
        settlement::{Settlement, FIELDS},
        statistics::{Distribution, Summary},
    };

    fn sample(id: &str, group: &str, at: u64) -> Settlement {
        Settlement {
            id: id.into(),
            merchant: group.into(),
            processor: "sample-processor".into(),
            region: "sample-region".into(),
            reference: "sample-reference".into(),
            currency: "sample-currency".into(),
            channel: "sample-channel".into(),
            posted_ms: at + 0,
            elapsed_ms: at + 1,
            gross_minor: at + 2,
            fee_minor: at + 3,
            line_count: at + 4,
            settled: at % 2 == 0,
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
        assert_eq!(Settlement::decode(&row.encode()).unwrap(), row);
        assert_eq!(
            row.project(&["id", "merchant", "posted_ms"]).unwrap(),
            ["a", "x", "3"]
        );
        assert!(Settlement::decode("bad").is_err());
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
            Selection::parse(&["merchant=east", "posted_ms=4.."]).unwrap();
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
        assert_eq!(copy.get("q").unwrap().posted_ms, 8);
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
        assert_eq!(summary.posted_ms.total(), 17);
        let groups = Summary::grouped(&rows, "merchant").unwrap();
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
        assert!(c
            .run("select merchant=east")
            .unwrap()
            .contains("2 selected"));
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
        assert!(j.replace("p", &[("posted_ms", "bad")], version).is_err());
        let row = j.replace("p", &[("merchant", "north")], version).unwrap();
        assert_eq!(row.merchant, "north");
        assert!(j.replace("q", &[("merchant", "west")], version).is_err());
        let delta = original.compare(&j);
        assert_eq!(delta.changed["p"][0].field, "merchant");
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
            Summary::top(&rows, "merchant", 1).unwrap(),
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
        assert_eq!(Settlement::from_columns(&columns, &refs).unwrap(), source);
        assert!(source.patched(&[("settled", "unknown")]).is_err());
        assert!(source.patched(&[("merchant", "evil\tvalue")]).is_err());
    }
}
