"""Import external accounting datasets with explicit column mapping."""

import csv
from dataclasses import dataclass, field
from io import StringIO

from reconciliation import COLUMNS, Reconciliation
from journal import Journal, Receipt


@dataclass
class ImportPlan:
    aliases: dict = field(default_factory=dict)
    defaults: dict = field(default_factory=dict)
    ignored: set = field(default_factory=set)
    delimiter: str = ","
    max_rows: int = 100_000
    skip_blanks: bool = True

    def __post_init__(self):
        if len(self.delimiter) != 1 or self.delimiter in "\r\n":
            raise ValueError("expected a single column delimiter")
        if self.max_rows < 1:
            raise ValueError("max_rows must be positive")
        unknown = set(self.defaults) - set(COLUMNS)
        if unknown:
            raise ValueError(f"unknown defaults: {sorted(unknown)}")
        for source, target in self.aliases.items():
            if target not in COLUMNS:
                raise ValueError(f"unknown destination: {target}")
            if source in self.ignored:
                raise ValueError(f"ignored column has alias: {source}")

    def mapping(self, header):
        result = {}
        for index, raw in enumerate(header):
            name = raw.strip()
            if index == 0:
                name = name.lstrip("\ufeff")
            if name in self.ignored:
                continue
            target = self.aliases.get(name, name)
            if target not in COLUMNS:
                raise ValueError(f"unexpected column: {name}")
            if target in result:
                raise ValueError(f"duplicate column: {target}")
            result[target] = index
        missing = set(COLUMNS) - set(result) - set(self.defaults)
        if missing:
            raise ValueError(f"missing columns: {sorted(missing)}")
        return result

    def convert(self, cells, mapping):
        data = dict(self.defaults)
        for key, index in mapping.items():
            value = cells[index]
            if value or key not in data:
                data[key] = value
        return Reconciliation.from_mapping(data)

    def _records(self, stream):
        reader = csv.reader(stream, delimiter=self.delimiter, strict=True)
        header = next(reader, None)
        if not header:
            raise ValueError("missing CSV header")
        mapping = self.mapping(header)
        count = 0
        for cells in reader:
            if not cells and self.skip_blanks:
                continue
            count += 1
            if count > self.max_rows:
                raise ValueError("row limit exceeded")
            try:
                if len(cells) != len(header):
                    raise ValueError(f"expected {len(header)} cells")
                row = self.convert(cells, mapping)
            except ValueError as exc:
                yield reader.line_num, None, str(exc)
            else:
                yield reader.line_num, row, None

    def read(self, stream):
        for line, record, error in self._records(stream):
            if error:
                raise ValueError(f"line {line}: {error}")
            yield record

    def load(self, stream, target: Journal, *, atomic=True):
        staged = target.clone() if atomic else target
        receipt = Receipt()
        for line, record, error in self._records(stream):
            if error:
                receipt.rejected.append((line, error))
                continue
            try:
                inserted = staged.insert(record)
            except ValueError as exc:
                receipt.rejected.append((line, str(exc)))
                continue
            if inserted:
                receipt.inserted += 1
            else:
                receipt.ignored += 1
        if atomic:
            if not receipt.successful:
                line, reason = receipt.rejected[0]
                raise ValueError(f"line {line}: {reason}")
            target.combine(staged)
        return receipt

    def inspect(self, text):
        rows = []
        failures = []
        for line, record, error in self._records(StringIO(text)):
            if error:
                failures.append({"line": line, "error": error})
            else:
                rows.append(record)
        return {
            "valid": len(rows),
            "invalid": len(failures),
            "failures": failures,
            "preview": [record.redact().encode() for record in rows[:5]],
        }

    def template(self, names=None):
        output = StringIO(newline="")
        writer = csv.writer(output, delimiter=self.delimiter)
        if names is None:
            names = [key for key in COLUMNS if key not in self.defaults]
        self.mapping(names)
        writer.writerow(names)
        return output.getvalue()
