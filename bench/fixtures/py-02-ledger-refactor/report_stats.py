"""Operations metrics computed over a report selection."""

from bisect import bisect_left
from collections import Counter, defaultdict, deque
from dataclasses import dataclass
from math import isfinite, sqrt
from typing import Optional

from reconciliation import MEASURES, Reconciliation


@dataclass(frozen=True)
class Comparison:
    measure: str
    baseline: float
    current: float
    percentage: Optional[float]


class Distribution:
    def __init__(self, values=()):
        self._values = []
        self._total = 0
        self._mean = 0.0
        self._m2 = 0.0
        self._sorted = None
        for value in values:
            self.observe(value)

    def __len__(self):
        return len(self._values)

    def __iter__(self):
        return iter(self._values)

    def observe(self, value):
        if not isfinite(value):
            raise ValueError("nonfinite measurement")
        self._values.append(value)
        self._total += value
        self._sorted = None
        delta = value - self._mean
        self._mean += delta / len(self)
        self._m2 += delta * (value - self._mean)

    def extend(self, other):
        for value in tuple(other):
            self.observe(value)

    @property
    def total(self):
        return self._total

    @property
    def average(self):
        return self._mean if self else None

    @property
    def deviation(self):
        if len(self) < 2:
            return None
        return sqrt(self._m2 / (len(self) - 1))

    @property
    def minimum(self):
        return self.percentile(0)

    @property
    def maximum(self):
        return self.percentile(100)

    def _ordered(self):
        if self._sorted is None:
            self._sorted = sorted(self)
        return self._sorted

    def percentile(self, p):
        if not 0 <= p <= 100:
            raise ValueError("invalid percentile")
        if not self:
            return None
        index = int((len(self) - 1) * p / 100)
        return self._ordered()[index]

    def histogram(self, bounds):
        if any(a >= b for a, b in zip(bounds, bounds[1:])):
            raise ValueError("expected increasing bounds")
        bins = [0] * (len(bounds) + 1)
        for value in self:
            bins[bisect_left(bounds, value)] += 1
        return bins

    def outliers(self, sigma=3):
        if self.deviation is None:
            return []
        width = sigma * self.deviation
        return [v for v in self if abs(v - self._mean) > width]

    def trimmed_mean(self, remove):
        if remove < 0:
            raise ValueError("negative trim")
        if remove * 2 >= len(self):
            return None
        kept = self._ordered()[remove:len(self) - remove]
        return sum(kept) / len(kept)

    def rolling_mean(self, width):
        if width < 1:
            raise ValueError("invalid window")
        window = deque()
        total = 0
        for value in self:
            window.append(value)
            total += value
            if len(window) > width:
                total -= window.popleft()
            if len(window) == width:
                yield total / width

    def frequencies(self, limit=10):
        counts = Counter(self)
        ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
        return ranked[:limit]

    def snapshot(self):
        return {
            "count": len(self),
            "total": self.total,
            "mean": self.average,
            "min": self.minimum,
            "median": self.percentile(50),
            "p95": self.percentile(95),
            "max": self.maximum,
            "deviation": self.deviation,
        }


class Summary:
    def __init__(self):
        self.count = 0
        self.successes = 0
        self.metrics = {key: Distribution() for key in MEASURES}

    def push(self, row: Reconciliation):
        self.count += 1
        if row.balanced:
            self.successes += 1
        for key in MEASURES:
            self.metrics[key].observe(row.measure(key))

    @property
    def success_rate(self):
        if self.count == 0:
            return None
        return self.successes / self.count

    def combine(self, other):
        self.count += other.count
        self.successes += other.successes
        for key in MEASURES:
            self.metrics[key].extend(other.metrics[key])

    def compare(self, previous):
        results = []
        for key, metric in self.metrics.items():
            current = metric.average
            baseline = previous.metrics[key].average
            if current is None or baseline is None:
                continue
            percentage = None
            if baseline:
                percentage = 100 * (current - baseline) / baseline
            results.append(Comparison(key, baseline, current, percentage))
        return results

    @classmethod
    def collect(cls, rows):
        result = cls()
        for row in rows:
            result.push(row)
        return result

    @classmethod
    def group(cls, rows, key):
        groups = defaultdict(cls)
        for row in rows:
            groups[key(row)].push(row)
        return dict(groups)

    @classmethod
    def grouped(cls, rows, label):
        return cls.group(rows, lambda row: row.dimension(label))

    @classmethod
    def series(cls, rows, period):
        if period <= 0:
            raise ValueError("invalid period")

        def start(row):
            return row.closed_ms // period * period

        buckets = cls.group(rows, start)
        return dict(sorted(buckets.items()))

    @classmethod
    def top(cls, rows, label, n):
        groups = cls.grouped(rows, label)
        counts = [(key, value.count) for key, value in groups.items()]
        return sorted(counts, key=lambda item: (-item[1], item[0]))[:n]

    def snapshot(self):
        return {
            "count": self.count,
            "successes": self.successes,
            "metrics": {k: d.snapshot() for k, d in self.metrics.items()},
        }
