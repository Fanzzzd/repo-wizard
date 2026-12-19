import unittest
from store import Store
from hooks import Hooks
from engine import Engine
from io import StringIO
from revision import COLUMNS, Revision, FeedError, read_header
from console import Command, ReportConsole
from export import Table
from journal import Journal
from report_stats import Distribution, Summary
from selection import Labels, Bounds, Selection
from settings import Profile, Preferences
from import_csv import ImportPlan


class HappyPath(unittest.TestCase):
    def test_submit(self):
        store = Store()
        original = store.create("ticket")
        hooks = Hooks()
        seen = []
        hooks.register(lambda job: seen.append(job.state))
        self.assertIs(Engine(store, hooks).apply("ticket", "submit", "alice"), original)
        self.assertEqual(seen, ["review"])
        self.assertEqual(original.version, 1)
        self.assertEqual(original.history[0].before, "draft")

    def test_missing_job_does_not_dispatch(self):
        hooks = Hooks()
        hooks.register(lambda job: self.fail("unexpected notification"))
        store = Store()
        job = store.create("existing")
        with self.assertRaises(KeyError):
            Engine(store, hooks).apply("missing", "submit", "Lee")
        self.assertEqual(job.state, "draft")
        self.assertEqual(job.history, [])


# Operations reports


def sample(key, group, at):
    return Revision.from_mapping({
        "id": key,
        "project_name": group,
        "document": "sample-document",
        "author": "sample-author",
        "category": "sample-category",
        "department": "sample-department",
        "channel": "sample-channel",
        "created_ms": at + 0,
        "review_ms": at + 1,
        "edit_count": at + 2,
        "comment_count": at + 3,
        "word_count": at + 4,
        "published": at % 2 == 0,
    })


def records():
    journal = Journal()
    journal.insert(sample("p", "east", 3))
    journal.insert(sample("q", "west", 8))
    journal.insert(sample("r", "east", 6))
    return journal


class ActivityFeed(unittest.TestCase):
    def test_wire_roundtrip(self):
        row = sample("a", "x", 3)
        self.assertEqual(Revision.decode(row.encode()), row)
        self.assertEqual(Revision.from_json(row.to_json()), row)
        self.assertEqual(row.project(["id", "project_name", "created_ms"]), ["a", "x", "3"])
        order = tuple(reversed(COLUMNS))
        self.assertEqual(read_header("\t".join(order)), order)
        self.assertEqual(Revision.decode(row.encode(order), order), row)
        self.assertEqual(len(row.differences(row.redact())), 2)

    def test_invalid_records(self):
        row = sample("a", "x", 3)
        with self.assertRaises(FeedError):
            Revision.decode("bad")
        with self.assertRaises(FeedError):
            read_header("id\tid")
        for changes in [
            {"id": "other"},
            {"project_name": "a\tx"},
            {"created_ms": -1},
            {"unknown": "x"},
            {"published": "maybe"},
        ]:
            with self.assertRaises(FeedError):
                row.patched(changes)

    def test_csv_adapter(self):
        source = records()
        table = Table.records(source)
        plan = ImportPlan()
        copy = Journal()
        batch = plan.load(StringIO(table.csv()), copy)
        self.assertEqual(batch.inserted, 3)
        self.assertFalse(source.compare(copy))
        self.assertEqual(plan.load(StringIO(table.csv()), copy).ignored, 3)
        data = table.csv().replace("id,", "identifier,", 1)
        renamed = ImportPlan(aliases={"identifier": "id"})
        self.assertEqual(len(list(renamed.read(StringIO(data)))), 3)
        with self.assertRaises(ValueError):
            plan.load(StringIO(data), copy)

    def test_csv_diagnostics(self):
        table = Table.records(records())
        text = table.csv() + "bad,row\n"
        result = Journal()
        plan = ImportPlan()
        with self.assertRaises(ValueError):
            plan.load(StringIO(text), result)
        self.assertEqual(len(result), 0)
        receipt = plan.load(StringIO(text), result, atomic=False)
        self.assertEqual(receipt.rejected[0][0], 5)
        self.assertEqual(len(result), 3)


    def test_csv_defaults_and_preview(self):
        source = records()
        plan = ImportPlan(defaults={"published": "yes"})
        header = plan.template().strip().split(",")
        self.assertNotIn("published", header)
        table = Table.records(source).project(header)
        imported = list(plan.read(StringIO(table.csv())))
        self.assertEqual(len(imported), 3)
        self.assertTrue(all(row.published for row in imported))
        summary = plan.inspect(table.csv())
        self.assertEqual(summary["valid"], 3)
        self.assertEqual(summary["invalid"], 0)
        self.assertIn("[private]", summary["preview"][0])

    def test_csv_column_mapping_errors(self):
        with self.assertRaises(ValueError):
            ImportPlan(defaults={"not_a_column": 1})
        with self.assertRaises(ValueError):
            ImportPlan(aliases={"field": "bad"})
        with self.assertRaises(ValueError):
            ImportPlan(aliases={"field": "id"}, ignored={"field"})
        with self.assertRaises(ValueError):
            ImportPlan(max_rows=0)
        with self.assertRaises(ValueError):
            ImportPlan().mapping(["id", "id"])

    def test_csv_limits(self):
        plan = ImportPlan(max_rows=2)
        stream = StringIO(Table.records(records()).csv())
        destination = Journal()
        with self.assertRaises(ValueError):
            plan.load(stream, destination)
        self.assertEqual(len(destination), 0)

    def test_csv_tab_delimiter(self):
        plan = ImportPlan(delimiter="\t")
        source = records()
        result = Journal()
        receipt = plan.load(StringIO(source.snapshot()), result)
        self.assertEqual(receipt.processed, 3)
        self.assertFalse(source.compare(result))

    def test_csv_ignored_column(self):
        table = Table.records(records())
        table.header.append("legacy")
        for row in table.rows:
            row.append("unused")
        plan = ImportPlan(ignored={"legacy"})
        result = Journal()
        plan.load(StringIO(table.csv()), result)
        self.assertFalse(records().compare(result))


class Profiles(unittest.TestCase):
    def test_persistence(self):
        p = Preferences()
        self.assertEqual(Profile().apply(p.current.save()), Profile())
        p.apply("# dashboard\npage_size=10\nformat=csv")
        self.assertEqual(len(p.current.changed(Profile())), 2)
        with self.assertRaises(ValueError):
            p.apply("page_size=3\nprecision=100")
        self.assertEqual(p.current.page_size, 10)
        self.assertEqual(p.current.format, "csv")
        self.assertTrue(p.undo())
        self.assertEqual(p.current, Profile())
        self.assertFalse(p.undo())
        self.assertTrue(p.redo())
        self.assertEqual(Profile().apply(p.current.overrides()), p.current)
        env = Profile().environment({"HOME": "tmp", "EDITORIAL_REPORT_COMPACT": "yes"})
        self.assertTrue(env.compact)

    def test_invalid_arguments(self):
        for key, value in [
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
        ]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                Profile().configure(key, value)


class Selectors(unittest.TestCase):
    def test_predicates(self):
        labels = Labels.parse("e*,!echo")
        self.assertTrue(labels.allows("East"))
        self.assertFalse(labels.allows("echo"))
        self.assertFalse(labels.allows("west"))
        with self.assertRaises(ValueError):
            Labels.parse("foo,!foo")
        self.assertTrue(Bounds.parse("..10").allows(10))
        with self.assertRaises(ValueError):
            Bounds.parse("11..10")
        self.assertTrue(Bounds.parse("0").allows(0))

    def test_read_view(self):
        selection = Selection.parse("project_name=east created_ms=4..")
        journal = records()
        found = list(selection.select(journal, limit=1))
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0].id, "r")
        self.assertEqual(Selection.parse(selection.describe()).count(journal), 1)
        self.assertTrue(selection.remove("created_ms"))
        self.assertEqual(selection.count(journal), 2)
        selection.assign("search", "east sample")
        self.assertEqual(selection.count(journal), 2)
        yes, no = selection.partition(journal)
        self.assertEqual([r.id for r in yes], ["p", "r"])
        self.assertEqual([r.id for r in no], ["q"])


class Snapshots(unittest.TestCase):
    def test_roundtrip(self):
        source = records()
        copy = Journal()
        text = source.snapshot()
        receipt = copy.import_rows(text)
        self.assertEqual(receipt.inserted, 3)
        self.assertEqual(copy.import_rows(text).ignored, 3)
        self.assertEqual(copy["q"], source["q"])
        self.assertEqual(copy.latest("east").id, "r")
        self.assertEqual(copy.purge_before(5), 1)
        self.assertEqual(next(copy.since(1)).id, "r")
        self.assertEqual(copy["q"].created_ms, 8)
        self.assertEqual([len(page) for page in source.chunks(2)], [2, 1])
        self.assertTrue(copy.verify())

    def test_atomic_import(self):
        text = records().snapshot() + "bad\n"
        journal = Journal()
        with self.assertRaises(ValueError):
            journal.import_rows(text)
        self.assertEqual(len(journal), 0)
        self.assertEqual(journal.generation, 0)
        receipt = journal.import_rows(text, atomic=False)
        self.assertEqual(receipt.rejected[0][0], 5)
        self.assertEqual(journal.combine(records()), 0)

    def test_revisions(self):
        j = records()
        version = j.generation
        original = j.clone()
        with self.assertRaises(FeedError):
            j.replace("p", {"id": "x"}, version)
        j.replace("p", {"project_name": "north"}, version)
        with self.assertRaises(ValueError):
            j.replace("p", {}, version)
        delta = original.compare(j)
        self.assertEqual(delta.changed["p"][0].before, "east")
        self.assertEqual(delta.changed["p"][0].after, "north")
        subset = j.window(3, 8)
        self.assertEqual(j.compare(subset).missing, ["q"])
        self.assertEqual(subset.compare(j).added, ["q"])


class Analytics(unittest.TestCase):
    def test_distribution(self):
        d = Distribution()
        self.assertIsNone(d.average)
        d.extend([5, 1, 3, 7, 9])
        self.assertEqual(d.total, 25)
        self.assertEqual(d.average, 5)
        self.assertEqual(d.percentile(50), 5)
        self.assertEqual(d.percentile(100), 9)
        self.assertEqual(d.histogram([2, 5, 7]), [1, 2, 1, 1])
        with self.assertRaises(ValueError):
            d.histogram([3, 3])
        self.assertEqual(d.trimmed_mean(1), 5)
        self.assertEqual(list(d.rolling_mean(2)), [3, 2, 5, 8])

    def test_groups(self):
        source = records()
        summary = Summary.collect(source)
        self.assertEqual(summary.count, 3)
        self.assertEqual(summary.successes, 2)
        self.assertEqual(summary.metrics["created_ms"].total, 17)
        groups = Summary.grouped(source, "project_name")
        self.assertEqual(groups["east"].count, 2)
        self.assertEqual(list(Summary.series(source, 5)), [0, 5])
        self.assertEqual(Summary.top(source, "project_name", 1), [("east", 2)])


class Reporting(unittest.TestCase):
    def test_escaping_and_rendering(self):
        t = Table("<title>", ["region", "quote"])
        t.push(["a,b", "x&y"])
        t.push(['x"y', "A"])
        self.assertIn('"a,b"', t.csv())
        self.assertIn('"x""y"', t.csv())
        self.assertIn("&lt;title&gt;", t.html())
        self.assertIn("x&amp;y", t.html())
        self.assertEqual(Table.from_csv(t.csv()).rows, t.rows)
        with self.assertRaises(ValueError):
            t.push(["short"])
        self.assertEqual(t.transpose().rows[0], ["region", "a,b", 'x"y'])
        self.assertEqual(t.project(["quote"]).rows, [["x&y"], ["A"]])
        a, b = t.pages(1)
        a.append(b)
        self.assertEqual(a.rows, t.rows)
        with self.assertRaises(ValueError):
            t.append(t.transpose())

    def test_console(self):
        c = ReportConsole(records())
        c.batch("set format csv\nset page_size 1\nset compact yes")
        self.assertIn("q,west", c.run("list"))
        self.assertIn("r,east", c.run("next"))
        self.assertIn("2 selected", c.run("select project_name=east"))
        self.assertEqual(c.current_page, 0)
        self.assertIn("east,2", c.run("summary"))
        with self.assertRaises(ValueError):
            c.run("page 4")
        with self.assertRaises(ValueError):
            c.run("series 0")
        self.assertIn("next", c.run("history"))
        with self.assertRaises(ValueError):
            Command.parse("latest")
        self.assertEqual(c.run("groups"), "east\nwest")
        self.assertIn("review_ms", c.run("trend 5"))
        self.assertEqual(c.run("reset"), "settings reset")
        self.assertEqual(len(c.selected()), 3)
