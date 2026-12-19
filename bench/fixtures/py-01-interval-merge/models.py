"""Shared types for the staff availability service."""
from dataclasses import dataclass
from typing import Tuple

Interval = Tuple[int, int]


@dataclass(frozen=True)
class Appointment:
    room: str
    start: int
    duration: int

    def bounds(self) -> Interval:
        if self.duration <= 0:
            raise ValueError("duration")
        return self.start, self.start + self.duration
