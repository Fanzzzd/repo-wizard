"""Render a rectangular report as text, HTML, CSV or a JSON data stream."""

import csv
import json
from html import escape
from io import StringIO

from notification import COLUMNS
from report_stats import Summary
from settings import Profile


def truncate(text, width):
    if width < 1:
        return ""
    if len(text) <= width:
        return text
    return text[:width - 1] + "…"


class Table:
    def __init__(self, title, columns):
        self.title = title
        self.header = list(columns)
        self.rows = []

    def __len__(self):
        return len(self.rows)

    def __iter__(self):
        return iter(self.rows)

    def push(self, values):
        cells = list(map(str, values))
        if len(cells) != len(self.header):
            raise ValueError(f"expected {len(self.header)} cells, got {len(cells)}")
        self.rows.append(cells)

    @classmethod
    def records(cls, items, profile=Profile()):
        fields = COLUMNS
        if profile.compact:
            fields = ("id", "campaign", "elapsed_ms")
        table = cls(profile.title, fields)
        for row in items:
            if len(table) >= profile.max_rows:
                break
            source = row.redact() if profile.redact else row
            table.push(source.project(fields))
        return table

    @classmethod
    def breakdown(cls, items, profile=Profile()):
        table = cls(profile.title, [
            profile.group_by,
            "count",
            "success %",
            "mean",
            "median",
            "p95",
            "max",
        ])
        groups = Summary.grouped(items, profile.group_by)
        for key, summary in sorted(groups.items()):
            metric = summary.metrics[profile.order_by]
            rate = 100 * summary.success_rate
            table.push([
                key,
                summary.count,
                f"{rate:.{profile.precision}f}",
                f"{metric.average:.{profile.precision}f}",
                metric.percentile(50),
                metric.percentile(95),
                metric.maximum,
            ])
        return table

    @classmethod
    def trend(cls, current, previous, profile=Profile()):
        table = cls(profile.title, ["measure", "before", "after", "change %"])
        for item in current.compare(previous):
            percentage = "n/a"
            if item.percentage is not None:
                percentage = f"{item.percentage:.{profile.precision}f}"
            table.push([
                item.measure,
                f"{item.baseline:.{profile.precision}f}",
                f"{item.current:.{profile.precision}f}",
                percentage,
            ])
        return table

    @classmethod
    def from_csv(cls, source, title="Imported"):
        reader = csv.reader(StringIO(source), strict=True)
        header = next(reader, None)
        if not header:
            raise ValueError("missing header")
        table = cls(title, header)
        for cells in reader:
            table.push(cells)
        return table

    def page(self, index, size):
        if index < 0 or size < 1:
            raise ValueError("invalid pagination")
        result = type(self)(self.title, self.header)
        start = index * size
        for row in self.rows[start:start + size]:
            result.push(row)
        return result

    def pages(self, size):
        if size <= 0:
            raise ValueError("invalid page size")
        for index in range((len(self) + size - 1) // size):
            yield self.page(index, size)

    def transpose(self):
        columns = ["field", *(str(i + 1) for i in range(len(self)))]
        result = type(self)(self.title, columns)
        for index, field in enumerate(self.header):
            cells = [row[index] for row in self]
            result.push([field, *cells])
        return result

    def project(self, names):
        indices = [self.header.index(name) for name in names]
        result = type(self)(self.title, names)
        for row in self:
            result.push(row[i] for i in indices)
        return result

    def append(self, table):
        if self.header != table.header:
            raise ValueError("incompatible tables")
        for row in list(table):
            self.push(row)

    def lines(self, show_header=True):
        if show_header:
            yield self.header
        yield from self

    def widths(self, profile):
        widths = [0] * len(self.header)
        for row in self.lines(profile.show_header):
            for index, value in enumerate(row):
                count = min(len(value), profile.column_width)
                widths[index] = max(widths[index], count)
        return widths

    def dictionaries(self):
        if len(self.header) != len(set(self.header)):
            raise ValueError("duplicate column names")
        for row in self:
            yield dict(zip(self.header, row))

    def json_lines(self):
        for item in self.dictionaries():
            yield json.dumps(item, ensure_ascii=False) + "\n"

    def csv(self, profile=Profile()):
        output = StringIO(newline="")
        writer = csv.writer(output)
        writer.writerows(self.lines(profile.show_header))
        return output.getvalue()

    def html(self, profile=Profile()):
        output = [
            "<table>",
            f"<caption>{escape(self.title)}</caption>",
        ]
        if profile.show_header:
            output.append("<thead><tr>")
            for column in self.header:
                output.append(f'<th scope="col">{escape(column)}</th>')
            output.append("</tr></thead>")
        output.append("<tbody>")
        for row in self:
            output.append("<tr>")
            for value in row:
                output.append(f"<td>{escape(value)}</td>")
            output.append("</tr>")
        output.append("</tbody>")
        output.append("</table>")
        return "\n".join(output) + "\n"

    def plain(self, profile=Profile()):
        widths = self.widths(profile)
        separator = " " if profile.compact else " | "
        output = []
        for index, row in enumerate(self.lines(profile.show_header)):
            cells = [
                truncate(value, width).ljust(width)
                for value, width in zip(row, widths)
            ]
            output.append(separator.join(cells).rstrip())
            if index == 0 and profile.show_header and not profile.compact:
                output.append("-+-".join("-" * w for w in widths))
        return "".join(line + "\n" for line in output)

    def render(self, profile=Profile()):
        if profile.format == "table":
            return self.plain(profile)
        if profile.format == "csv":
            return self.csv(profile)
        if profile.format == "html":
            return self.html(profile)
        raise ValueError(f"unsupported format: {profile.format}")

    def write_pages(self, stream, profile=Profile(), separator="\f"):
        count = 0
        for page in self.pages(profile.page_size):
            if count:
                stream.write(separator)
            stream.write(page.render(profile))
            count += 1
        return count
