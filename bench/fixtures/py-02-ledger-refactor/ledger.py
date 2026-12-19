from collections import defaultdict
from typing import Iterable
from posting import Posting


class Ledger:
    def __init__(self):
        self.entries = []
        self._balances = defaultdict(float)

    def post(self, items: Iterable[Posting]):
        journal = tuple(items)
        if len(journal) < 2 or abs(sum(p.amount for p in journal)) > 0.0001:
            raise ValueError("unbalanced")
        for posting in journal:
            self._balances[posting.account] += posting.amount
        self.entries.append(journal)

    def balance(self, account):
        return self._balances.get(account, 0.0)
