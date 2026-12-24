"""Indexed batch imports and snapshots for the operations console."""

from bisect import bisect_left, insort
from dataclasses import dataclass, field
from io import StringIO
from itertools import islice

from reservation import Reservation, read_header


@dataclass
class Receipt:
    inserted: int = 0
    ignored: int = 0
    rejected: list = field(default_factory=list)

    @property
    def processed(self):
        return self.inserted + self.ignored + len(self.rejected)

    @property
    def successful(self):
        return not self.rejected


@dataclass
class SnapshotDiff:
    added: list = field(default_factory=list)
    missing: list = field(default_factory=list)
    changed: dict = field(default_factory=dict)

    def __bool__(self):
        return bool(self.added or self.missing or self.changed)


class Journal:
    def __init__(self):
        self._rows = {}
        self._by_time = []
        self._generation = 0

    def __len__(self):
        return len(self._rows)

    def __iter__(self):
        return iter(self._rows.values())

    def __contains__(self, key):
        return key in self._rows

    def __getitem__(self, key):
        return self._rows[key]

    @property
    def generation(self):
        return self._generation

    def insert(self, row: Reservation):
        row.validate()
        existing = self._rows.get(row.id)
        if existing is not None:
            if existing == row:
                return False
            raise ValueError(f"conflict: {row.id}")
        self._rows[row.id] = row
        insort(self._by_time, (row.requested_ms, row.id))
        self._generation += 1
        return True

    def replace(self, key, updates, expected):
        if self.generation != expected:
            raise ValueError("revision conflict")
        source = self._rows[key]
        updated = source.patched(updates)
        if updated != source:
            self._rows[key] = updated
            self._by_time.remove((source.requested_ms, key))
            insort(self._by_time, (updated.requested_ms, key))
            self._generation += 1
        return updated

    def clone(self):
        result = type(self)()
        result._rows = self._rows.copy()
        result._by_time = self._by_time.copy()
        result._generation = self.generation
        return result

    def _commit(self, other):
        self._rows = other._rows
        self._by_time = other._by_time
        self._generation = other.generation

    def import_rows(self, source, *, atomic=True):
        if isinstance(source, str):
            source = StringIO(source)
        lines = iter(source)
        columns = read_header(next(lines, ""))
        receipt = Receipt()
        target = self.clone() if atomic else self
        for index, line in enumerate(lines, start=2):
            try:
                row = Reservation.decode(line, columns)
                if target.insert(row):
                    receipt.inserted += 1
                else:
                    receipt.ignored += 1
            except ValueError as exc:
                receipt.rejected.append((index, str(exc)))
        if atomic:
            if receipt.rejected:
                index, error = receipt.rejected[0]
                raise ValueError(f"line {index}: {error}")
            self._commit(target)
        return receipt

    def write(self, stream):
        stream.write(Reservation.header() + "\n")
        for row in self:
            stream.write(row.encode() + "\n")

    def snapshot(self):
        output = StringIO()
        self.write(output)
        return output.getvalue()

    def since(self, cutoff):
        index = bisect_left(self._by_time, (cutoff,))
        for _, key in self._by_time[index:]:
            yield self[key]

    def window(self, start, stop):
        result = type(self)()
        for row in self.since(start):
            if row.requested_ms >= stop:
                break
            result.insert(row)
        return result

    def groups(self):
        return sorted({row.building for row in self})

    def latest(self, group):
        for _, key in reversed(self._by_time):
            row = self[key]
            if row.building == group:
                return row
        raise KeyError(group)

    def failures(self):
        return [row for row in self if not row.confirmed]

    def purge_before(self, cutoff):
        count = bisect_left(self._by_time, (cutoff,))
        for _, key in self._by_time[:count]:
            del self._rows[key]
        if count:
            del self._by_time[:count]
            self._generation += 1
        return count

    def combine(self, other):
        staged = self.clone()
        for row in other:
            staged.insert(row)
        added = len(staged) - len(self)
        self._commit(staged)
        return added

    def compare(self, newer):
        result = SnapshotDiff()
        for row in self:
            if row.id not in newer:
                result.missing.append(row.id)
                continue
            changes = row.differences(newer[row.id])
            if changes:
                result.changed[row.id] = changes
        for row in newer:
            if row.id not in self:
                result.added.append(row.id)
        return result

    def chunks(self, size):
        if size < 1:
            raise ValueError("chunk size must be positive")
        rows = iter(self)
        while True:
            batch = list(islice(rows, size))
            if not batch:
                break
            yield batch

    def verify(self):
        expected = sorted((row.requested_ms, row.id) for row in self)
        if self._by_time != expected:
            raise ValueError("inconsistent time index")
        for row in self:
            row.validate()
        return True
