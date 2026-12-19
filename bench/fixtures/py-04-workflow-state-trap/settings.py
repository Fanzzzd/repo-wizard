"""Manage preferences for editorial reporting sessions."""

from dataclasses import asdict, dataclass, replace
from typing import Mapping


def _text(key, value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{key} requires text")
    if not value.isprintable():
        raise ValueError(f"control characters in {key}")
    return value.strip()


def _integer(key, value, lower, upper):
    if not value.isdecimal():
        raise ValueError(f"{key} must be numeric")
    number = int(value)
    if not lower <= number <= upper:
        raise ValueError(f"{key} must be between {lower} and {upper}")
    return number


def _boolean(key, value):
    normalized = value.lower()
    if normalized in ("yes", "true", "1", "on"):
        return True
    if normalized in ("no", "false", "0", "off"):
        return False
    raise ValueError(f"{key} requires a boolean")


def _choice(key, value, allowed):
    if value not in allowed:
        raise ValueError(f"{key} must be one of {', '.join(allowed)}")
    return value


def parse_field(key, raw):
    value = _text(key, raw)
    if key == "title":
        return value
    if key == "owner":
        return value
    if key == "timezone":
        return value
    if key == "destination":
        return value
    if key == "locale":
        return value
    if key == "group_by":
        return _choice(key, value, (
            "project_name",
            "document",
            "author",
            "category",
            "department",
            "channel",
        ))
    if key == "order_by":
        return _choice(key, value, (
            "created_ms",
            "review_ms",
            "edit_count",
            "comment_count",
            "word_count",
        ))
    if key == "format":
        return _choice(key, value, (
            "table",
            "csv",
            "html",
        ))
    if key == "page_size":
        return _integer(key, value, 1, 500)
    if key == "max_rows":
        return _integer(key, value, 1, 100000)
    if key == "retention_days":
        return _integer(key, value, 1, 3650)
    if key == "precision":
        return _integer(key, value, 0, 6)
    if key == "column_width":
        return _integer(key, value, 8, 128)
    if key == "sample_size":
        return _integer(key, value, 1, 10000)
    if key == "descending":
        return _boolean(key, value)
    if key == "show_header":
        return _boolean(key, value)
    if key == "include_failures":
        return _boolean(key, value)
    if key == "deduplicate":
        return _boolean(key, value)
    if key == "compact":
        return _boolean(key, value)
    if key == "redact":
        return _boolean(key, value)
    raise ValueError(f"unknown preference: {key}")


@dataclass(frozen=True)
class Profile:
    title: str = "Editorial activity"
    owner: str = "editorial-ops"
    timezone: str = "UTC"
    destination: str = "editorial-reports"
    locale: str = "en-US"
    group_by: str = "project_name"
    order_by: str = "created_ms"
    format: str = "table"
    page_size: int = 50
    max_rows: int = 10000
    retention_days: int = 30
    precision: int = 2
    column_width: int = 32
    sample_size: int = 1000
    descending: bool = True
    show_header: bool = True
    include_failures: bool = True
    deduplicate: bool = False
    compact: bool = False
    redact: bool = False

    def configure(self, key, text):
        return replace(self, **{key: parse_field(key, text)})

    def apply(self, source):
        staged = self
        for number, raw in enumerate(source.splitlines(), start=1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            name, separator, value = line.partition("=")
            if not separator:
                raise ValueError(f"line {number}: missing '='")
            try:
                staged = staged.configure(name.strip(), value)
            except ValueError as exc:
                raise ValueError(f"line {number}: {exc}") from exc
        return staged

    def environment(self, variables: Mapping[str, str]):
        prefix = "EDITORIAL_REPORT_"
        result = self
        for key, text in variables.items():
            if key.startswith(prefix):
                result = result.configure(key[len(prefix):].lower(), text)
        return result

    def properties(self):
        result = {}
        for key, value in asdict(self).items():
            if isinstance(value, bool):
                result[key] = "yes" if value else "no"
            else:
                result[key] = str(value)
        return result

    def save(self):
        pairs = sorted(self.properties().items())
        return "".join(f"{key}={value}\n" for key, value in pairs)

    def changed(self, previous):
        original = previous.properties()
        return {
            key: (original[key], value)
            for key, value in self.properties().items()
            if value != original[key]
        }

    def overrides(self):
        changes = self.changed(Profile())
        return "".join(f"{k}={after}\n" for k, (_, after) in changes.items())


class Preferences:
    """A stack of immutable profiles with bounded undo history."""

    def __init__(self, initial=None, limit=30):
        if limit < 1:
            raise ValueError("history limit")
        self._limit = limit
        self._initial = initial or Profile()
        self._current = self._initial
        self._prior = []
        self._future = []

    @property
    def current(self):
        return self._current

    def commit(self, profile):
        if profile == self._current:
            return False
        self._prior.append(self._current)
        if len(self._prior) > self._limit:
            self._prior.pop(0)
        self._future.clear()
        self._current = profile
        return True

    def apply(self, source):
        return self.commit(self.current.apply(source))

    def undo(self):
        if not self._prior:
            return False
        self._future.append(self._current)
        self._current = self._prior.pop()
        return True

    def redo(self):
        if not self._future:
            return False
        self._prior.append(self._current)
        self._current = self._future.pop()
        return True

    def reset(self):
        self._prior.clear()
        self._future.clear()
        self._current = self._initial
