"""Field selectors shared by interactive and saved reports."""

import shlex
from dataclasses import dataclass, field
from typing import Optional

from reconciliation import LABELS, MEASURES, Reconciliation


@dataclass(frozen=True)
class Bounds:
    minimum: Optional[int] = None
    maximum: Optional[int] = None

    def __post_init__(self):
        if self.minimum is None or self.maximum is None:
            return
        if self.minimum > self.maximum:
            raise ValueError("reversed range")

    @classmethod
    def parse(cls, raw):
        def bound(text):
            if not text:
                return None
            if not text.isdecimal():
                raise ValueError(f"invalid bound: {text}")
            return int(text)

        if not raw:
            raise ValueError("empty range")
        left, marker, right = raw.partition("..")
        return cls(bound(left), bound(right if marker else left))

    def allows(self, value):
        if self.minimum is not None and value < self.minimum:
            return False
        if self.maximum is not None and value > self.maximum:
            return False
        return True

    def describe(self):
        if self.minimum == self.maximum and self.minimum is not None:
            return str(self.minimum)
        low = "" if self.minimum is None else str(self.minimum)
        high = "" if self.maximum is None else str(self.maximum)
        return f"{low}..{high}"


@dataclass
class Labels:
    allowed: set = field(default_factory=set)
    denied: set = field(default_factory=set)
    prefix: Optional[str] = None

    @classmethod
    def parse(cls, raw):
        result = cls()
        for item in raw.split(","):
            word = item.strip().casefold()
            if word in ("", "!"):
                raise ValueError("empty label")
            if word.startswith("!"):
                result.denied.add(word[1:])
            elif word.endswith("*"):
                if result.prefix is not None:
                    raise ValueError("multiple prefixes")
                result.prefix = word[:-1]
            else:
                result.allowed.add(word)
        if result.allowed & result.denied:
            raise ValueError("conflicting labels")
        return result

    def allows(self, value):
        key = value.casefold()
        if key in self.denied:
            return False
        if self.prefix is not None and not key.startswith(self.prefix):
            return False
        return not self.allowed or key in self.allowed

    def describe(self):
        tokens = sorted(self.allowed)
        if self.prefix is not None:
            tokens.append(self.prefix + "*")
        tokens.extend("!" + key for key in sorted(self.denied))
        return ",".join(tokens)


@dataclass
class Selection:
    labels: dict = field(default_factory=dict)
    numbers: dict = field(default_factory=dict)
    words: list = field(default_factory=list)
    status: Optional[bool] = None

    @classmethod
    def parse(cls, tokens):
        if isinstance(tokens, str):
            tokens = shlex.split(tokens)
        result = cls()
        for token in tokens:
            key, separator, value = token.partition("=")
            if not separator:
                raise ValueError("expected key=value")
            result.assign(key, value)
        return result

    def assign(self, key, value):
        if key in LABELS:
            self.labels[key] = Labels.parse(value)
        elif key in MEASURES:
            self.numbers[key] = Bounds.parse(value)
        elif key == "search":
            self.words = value.casefold().split()
        elif key == "balanced" and value in ("true", "false"):
            self.status = value == "true"
        else:
            raise ValueError(f"invalid selector: {key}")

    def remove(self, key):
        if key in self.labels:
            del self.labels[key]
        elif key in self.numbers:
            del self.numbers[key]
        elif key == "balanced" and self.status is not None:
            self.status = None
        elif key == "search" and self.words:
            self.words.clear()
        else:
            return False
        return True

    def reasons(self, row: Reconciliation):
        if self.status is not None and row.balanced != self.status:
            yield "balanced"
        for key, predicate in self.labels.items():
            if not predicate.allows(row.dimension(key)):
                yield key
        for key, predicate in self.numbers.items():
            if not predicate.allows(row.measure(key)):
                yield key
        if self.words:
            content = row.search_text()
            if any(word not in content for word in self.words):
                yield "search"

    def allows(self, row):
        return next(self.reasons(row), None) is None

    def tokens(self):
        for key, label in sorted(self.labels.items()):
            yield f"{key}={label.describe()}"
        for key, bounds in sorted(self.numbers.items()):
            yield f"{key}={bounds.describe()}"
        if self.status is not None:
            yield "balanced=" + str(self.status).lower()
        if self.words:
            yield "search=" + " ".join(self.words)

    def describe(self):
        return shlex.join(self.tokens())

    def select(self, rows, offset=0, limit=None):
        if offset < 0 or (limit is not None and limit < 0):
            raise ValueError("negative pagination")
        for row in rows:
            if limit == 0:
                return
            if not self.allows(row):
                continue
            if offset:
                offset -= 1
                continue
            yield row
            if limit is not None:
                limit -= 1

    def count(self, rows):
        return sum(1 for _ in self.select(rows))

    def partition(self, rows):
        selected, rejected = [], []
        for row in rows:
            if self.allows(row):
                selected.append(row)
            else:
                rejected.append(row)
        return selected, rejected
