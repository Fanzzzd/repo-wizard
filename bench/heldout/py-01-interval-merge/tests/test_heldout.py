import random
import unittest

from intervals import merge, subtract, intersect


class Boundaries(unittest.TestCase):
    def test_empty_and_nested(self):
        self.assertEqual(merge([]), [])
        ranges = [(1, 8), (1, 8), (-3, 1), (4, 4), (2, 3)]
        self.assertEqual(merge(iter(ranges)), [(-3, 8)])
        self.assertEqual(ranges[0], (1, 8))
        self.assertEqual(intersect([(0, 1)], [(1, 5)]), [])
        self.assertEqual(subtract([(0, 10**12)], [(7, 9), (-2, 3), (5, 8)]),
                         [(3, 5), (9, 10**12)])

    def test_invalid(self):
        with self.assertRaises(ValueError):
            merge([(2, 1)])
        for operation in [subtract, intersect]:
            for args in [([], [(2, 1)]), ([(4, -2)], [])]:
                with self.assertRaises(ValueError):
                    operation(*args)

    def test_small_calendars(self):
        rng = random.Random(22)

        def calendar():
            return [tuple(sorted([rng.randrange(-6, 7), rng.randrange(-6, 7)]))
                    for _ in range(rng.randrange(9))]

        def minutes(items):
            return {t for a, b in items for t in range(a, b)}

        for _ in range(90):
            a, b = calendar(), calendar()
            for operation, expected in [(subtract, minutes(a) - minutes(b)),
                                        (intersect, minutes(a) & minutes(b))]:
                result = operation(iter(a), iter(b))
                self.assertEqual(minutes(result), expected)
                self.assertIsInstance(result, list)
                for i, (lo, hi) in enumerate(result):
                    self.assertIsInstance(result[i], tuple)
                    self.assertLess(lo, hi)
                    if i:
                        self.assertLess(result[i - 1][1], lo)
