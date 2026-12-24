"""Schema and wire format for the notification activity feed."""

import json
import re
from dataclasses import asdict, dataclass, fields
from typing import Mapping, Sequence


LABELS = (
    "campaign",
    "recipient",
    "channel",
    "language",
    "provider",
    "template_name",
)
MEASURES = (
    "created_ms",
    "elapsed_ms",
    "characters",
    "payload_bytes",
    "retries",
)
COLUMNS = ("id", *LABELS, *MEASURES, "delivered")


class FeedError(ValueError):
    def __init__(self, column, problem):
        self.column = column
        self.problem = problem
        super().__init__(f"{column}: {problem}")


def _text(key, raw):
    if not isinstance(raw, str) or not raw.strip():
        raise FeedError(key, "expected text")
    if len(raw) > 256:
        raise FeedError(key, "exceeds 256 characters")
    if not raw.isprintable():
        raise FeedError(key, "control character")
    return raw.strip()


def _integer(key, raw):
    if type(raw) is int and raw >= 0:
        return raw
    if isinstance(raw, str) and re.fullmatch(r"[0-9]+", raw):
        return int(raw)
    raise FeedError(key, "expected unsigned integer")


def _flag(key, raw):
    if isinstance(raw, bool):
        return raw
    if raw in ("yes", "1", "true"):
        return True
    if raw in ("no", "0", "false"):
        return False
    raise FeedError(key, "unknown flag")


def read_header(line):
    names = tuple(line.rstrip("\r\n").split("\t"))
    if len(names) != len(COLUMNS) or set(names) != set(COLUMNS):
        raise FeedError("header", "unexpected or missing names")
    return names


@dataclass(frozen=True)
class Change:
    column: str
    before: object
    after: object


@dataclass(frozen=True)
class Notification:
    id: str
    campaign: str
    recipient: str
    channel: str
    language: str
    provider: str
    template_name: str
    created_ms: int
    elapsed_ms: int
    characters: int
    payload_bytes: int
    retries: int
    delivered: bool

    @classmethod
    def from_mapping(cls, raw: Mapping):
        for key in raw:
            if key not in COLUMNS:
                raise FeedError(key, "unknown column")
        for key in COLUMNS:
            if key not in raw:
                raise FeedError(key, "missing column")
        return cls(
            id=_text("id", raw["id"]),
            campaign=_text("campaign", raw["campaign"]),
            recipient=_text("recipient", raw["recipient"]),
            channel=_text("channel", raw["channel"]),
            language=_text("language", raw["language"]),
            provider=_text("provider", raw["provider"]),
            template_name=_text("template_name", raw["template_name"]),
            created_ms=_integer("created_ms", raw["created_ms"]),
            elapsed_ms=_integer("elapsed_ms", raw["elapsed_ms"]),
            characters=_integer("characters", raw["characters"]),
            payload_bytes=_integer("payload_bytes", raw["payload_bytes"]),
            retries=_integer("retries", raw["retries"]),
            delivered=_flag("delivered", raw["delivered"]),
        )

    @classmethod
    def from_json(cls, line: str):
        try:
            value = json.loads(line)
        except ValueError as exc:
            raise FeedError("row", str(exc)) from exc
        if not isinstance(value, dict):
            raise FeedError("row", "expected an object")
        return cls.from_mapping(value)

    @classmethod
    def decode(cls, line: str, order: Sequence[str] = COLUMNS):
        parts = line.rstrip("\r\n").split("\t")
        if len(parts) != len(order):
            raise FeedError("row", f"expected {len(order)} columns")
        return cls.from_mapping(dict(zip(order, parts)))

    @classmethod
    def header(cls):
        return "\t".join(COLUMNS)

    def value(self, key):
        if key not in COLUMNS:
            raise FeedError(key, "unknown column")
        return getattr(self, key)

    def display(self, key):
        value = self.value(key)
        if isinstance(value, bool):
            return "yes" if value else "no"
        return str(value)

    def project(self, names):
        return [self.display(key) for key in names]

    def encode(self, order: Sequence[str] = COLUMNS):
        return "\t".join(self.project(order))

    def to_json(self, *, compact=False):
        separators = (",", ":") if compact else None
        return json.dumps(asdict(self), ensure_ascii=False, separators=separators)

    def dimension(self, key):
        if key not in LABELS:
            raise FeedError(key, "expected a dimension")
        return self.value(key)

    def measure(self, key):
        if key not in MEASURES:
            raise FeedError(key, "expected a measure")
        return self.value(key)

    def patched(self, updates):
        if "id" in updates and updates["id"] != self.id:
            raise FeedError("id", "cannot change id")
        values = asdict(self)
        values.update(updates)
        return type(self).from_mapping(values)

    def redact(self):
        return self.patched({
            "recipient": "[private]",
            "provider": "[private]",
        })

    def differences(self, newer):
        changes = []
        for field in fields(self):
            before = self.value(field.name)
            after = newer.value(field.name)
            if before != after:
                changes.append(Change(field.name, before, after))
        return changes

    def search_text(self):
        return " ".join(self.value(key).casefold() for key in LABELS)

    def validate(self):
        normalized = type(self).from_mapping(asdict(self))
        if normalized != self:
            raise FeedError("row", "noncanonical values")
        return self
