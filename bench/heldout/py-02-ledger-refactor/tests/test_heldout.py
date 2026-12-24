from decimal import Decimal
import unittest
from accounts import rollup
from ledger import Ledger
from posting import Posting
from reporter import statement


class Books(unittest.TestCase):
    def test_rounding(self):
        for code, value, expected in [
            ("USD", "1.005", "1.00"), ("EUR", "-1.015", "-1.02"),
            ("KWD", Decimal("0.0015"), "0.002"), ("JPY", 7, "7"),
            ("JPY", "-2.5", "-2")]:
            p = Posting("cash", value, code)
            self.assertIsInstance(p.amount, Decimal)
            self.assertEqual(str(p.amount), expected)
            self.assertEqual(p.currency, code)
        for value in [1.2, "NaN", "Infinity", "-Infinity"]:
            with self.assertRaises(ValueError):
                Posting("cash", value)
        with self.assertRaises(ValueError):
            Posting("cash", 1, "BTC")

    def test_balancing_and_atomicity(self):
        book = Ledger()
        book.post(iter([Posting("cash", "1.005"), Posting("sales", -1)]))
        for invalid in [[], [Posting("cash", 0)],
                        [Posting("cash", 1), Posting("bank", -1, "JPY")],
                        [Posting("cash", "0.005"), Posting("cash", "0.005"),
                         Posting("sales", "-0.01")]]:
            with self.assertRaises(ValueError):
                book.post(iter(invalid))
        self.assertEqual(len(book.entries), 1)
        self.assertIsInstance(book.entries[0], tuple)
        self.assertEqual(book.balance("cash"), Decimal("1.00"))
        self.assertIsInstance(book.balance("none"), Decimal)
        self.assertEqual(book.balance("cash", "JPY"), Decimal(0))

    def test_breakdown(self):
        book = Ledger()
        rows = [("a", "1.01", "USD"), ("a:b:c", "2.09", "USD"),
                ("ab", "5", "USD"), ("a:b", "9", "JPY"),
                ("a", "-0.001", "KWD"), ("a:c", "-0.001", "EUR")]
        book.post(p for account, n, code in rows
                  for p in (Posting(account, n, code), Posting("bank", -Decimal(n), code)))
        self.assertEqual(rollup(book, "a"), Decimal("3.10"))
        self.assertEqual(rollup(book, "a", "JPY"), Decimal(9))
        self.assertIsInstance(rollup(book, "absent"), Decimal)
        self.assertEqual(statement(book, "missing"), "")
        self.assertEqual(statement(book, "a"), "EUR 0.00\nJPY 9\nKWD -0.001\nUSD 3.10")
