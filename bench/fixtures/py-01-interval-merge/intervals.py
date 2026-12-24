"""Operations on calendar occupancy."""
from models import Interval


def merge(intervals) -> list[Interval]:
    ordered = sorted(intervals)
    result = [ordered[0]]
    for start, end in ordered[1:]:
        left, right = result[-1]
        if start < right:
            result[-1] = (left, end)
        else:
            result.append((start, end))
    return result


def intersect(left, right) -> list[Interval]:
    output = []
    for lo, hi in left:
        for start, end in right:
            if lo <= end and start <= hi:
                output.append((max(lo, start), min(hi, end)))
    return output


def subtract(left, right) -> list[Interval]:
    output = []
    for lo, hi in left:
        for start, end in right:
            if start < hi and end > lo:
                if start > lo:
                    output.append((lo, start))
                lo = end
        if lo < hi:
            output.append((lo, hi))
    return output
