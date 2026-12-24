"""Interactive reporting commands for the editorial team."""

import shlex
from dataclasses import dataclass

from revision import COLUMNS
from export import Table
from journal import Journal
from report_stats import Summary
from selection import Selection
from settings import Preferences


HELP = {
    "help": "show available commands",
    "status": "show active and total records",
    "fields": "display all field names",
    "show": "ID — show record details",
    "latest": "project_name — inspect most recent entry",
    "groups": "list project_name values",
    "set": "KEY VALUE — update a report preference",
    "undo": "restore the previous preference",
    "redo": "reapply the last preference",
    "reset": "clear selection and preferences",
    "profile": "print current preferences",
    "history": "list recent commands",
    "page": "INDEX — open a report page",
    "next": "move to the next page",
    "prev": "move to the previous page",
    "select": "[FIELD=VALUE ...] — replace filters",
    "filters": "show current filters",
    "explain": "ID — show failed selectors",
    "list": "show the first page",
    "summary": "summarize selected rows",
    "series": "MILLISECONDS — bucket selected rows by time",
    "trend": "TIMESTAMP — compare activity across a cutoff",
    "top": "COUNT — show the busiest groups",
}


@dataclass(frozen=True)
class Command:
    verb: str
    args: tuple

    @classmethod
    def parse(cls, source):
        tokens = shlex.split(source)
        if not tokens:
            raise ValueError("missing command")
        verb, *args = tokens
        if verb not in HELP:
            raise ValueError(f"unknown command: {verb}")
        if verb in ("show", "latest", "explain"):
            if len(args) != 1:
                raise ValueError("expected a single key")
        elif verb in ("page", "series", "trend", "top"):
            if len(args) != 1 or not args[0].isdecimal():
                raise ValueError("expected a nonnegative integer")
        elif verb == "set":
            if len(args) < 2:
                raise ValueError("expected a key and a value")
        elif verb != "select" and args:
            raise ValueError("unexpected command arguments")
        return cls(verb, tuple(args))


class ReportConsole:
    def __init__(self, journal=None, profile=None):
        self.journal = Journal() if journal is None else journal
        self.preferences = Preferences(profile)
        self.selection = Selection()
        self.history = []
        self.current_page = 0

    @property
    def profile(self):
        return self.preferences.current

    def reset(self):
        self.current_page = 0
        self.selection = Selection()
        self.preferences.reset()

    def selected(self):
        profile = self.profile
        rows = self.selection.select(self.journal)
        if not profile.include_failures:
            rows = (row for row in rows if row.published)
        ordered = sorted(
            rows,
            key=lambda row: row.measure(profile.order_by),
            reverse=profile.descending,
        )
        if profile.deduplicate:
            distinct = {}
            for row in ordered:
                distinct.setdefault(row.project_name, row)
            ordered = list(distinct.values())
        return ordered[:profile.max_rows]

    def run(self, line):
        command = Command.parse(line)
        result = self.execute(command)
        self.history.append(line.strip())
        if len(self.history) > 50:
            del self.history[0]
        return result

    def batch(self, script):
        output = []
        for number, raw in enumerate(script.splitlines(), start=1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            try:
                result = self.run(line)
            except (KeyError, ValueError) as exc:
                raise ValueError(f"command {number}: {exc}") from exc
            output.append(result.rstrip("\n") + "\n")
        return "".join(output)

    def status(self):
        return ", ".join([
            f"{len(self.journal)} records",
            f"{len(self.selected())} selected",
            f"{len(self.journal.failures())} failures",
            f"revision {self.journal.generation}",
        ])

    def page(self, index):
        selected = self.selected()
        size = self.profile.page_size
        if index > 0 and index * size >= len(selected):
            raise ValueError("page beyond last record")
        data = Table.records(selected, self.profile)
        output = data.page(index, size).render(self.profile)
        self.current_page = index
        return output

    def detail(self, row):
        table = Table.records([row], self.profile)
        return table.transpose().render(self.profile)

    def series(self, period):
        table = Table(self.profile.title, [
            "created_ms",
            "records",
            "successes",
            "review_ms p95",
        ])
        for timestamp, summary in Summary.series(self.selected(), period).items():
            table.push([
                timestamp,
                summary.count,
                summary.successes,
                summary.metrics["review_ms"].percentile(95),
            ])
        return table.render(self.profile)

    def trend(self, cutoff):
        before = Summary()
        after = Summary()
        for row in self.selected():
            if row.created_ms < cutoff:
                before.push(row)
            else:
                after.push(row)
        return Table.trend(after, before, self.profile).render(self.profile)

    def top(self, count):
        label = self.profile.group_by
        table = Table(self.profile.title, [label, "count"])
        for row in Summary.top(self.selected(), label, count):
            table.push(row)
        return table.render(self.profile)

    def execute(self, command):
        verb, args = command.verb, command.args
        if verb == "help":
            return "\n".join(f"{k} {v}" for k, v in HELP.items())
        if verb == "status":
            return self.status()
        if verb == "fields":
            return "\n".join(COLUMNS)
        if verb == "show":
            return self.detail(self.journal[args[0]])
        if verb == "latest":
            return self.detail(self.journal.latest(args[0]))
        if verb == "set":
            self.preferences.apply(args[0] + "=" + " ".join(args[1:]))
            self.current_page = 0
            return f"updated {args[0]}"
        if verb == "undo":
            if not self.preferences.undo():
                raise ValueError("nothing to undo")
            self.current_page = 0
            return "restored"
        if verb == "redo":
            if not self.preferences.redo():
                raise ValueError("nothing to redo")
            self.current_page = 0
            return "reapplied"
        if verb == "reset":
            self.reset()
            return "settings reset"
        if verb == "profile":
            return self.profile.save()
        if verb == "history":
            return "\n".join(self.history)
        if verb == "next":
            return self.page(self.current_page + 1)
        if verb == "prev":
            return self.page(max(0, self.current_page - 1))
        if verb == "page":
            return self.page(int(args[0]))
        if verb == "list":
            return self.page(0)
        if verb == "summary":
            table = Table.breakdown(self.selected(), self.profile)
            return table.render(self.profile)
        if verb == "series":
            return self.series(int(args[0]))
        if verb == "trend":
            return self.trend(int(args[0]))
        if verb == "top":
            return self.top(int(args[0]))
        if verb == "groups":
            return "\n".join(self.journal.groups())
        if verb == "select":
            self.selection = Selection.parse(args)
            self.current_page = 0
            return self.status()
        if verb == "filters":
            return self.selection.describe()
        if verb == "explain":
            reasons = list(self.selection.reasons(self.journal[args[0]]))
            return ", ".join(reasons) if reasons else "selected"
        raise ValueError(f"unknown command: {verb}")
