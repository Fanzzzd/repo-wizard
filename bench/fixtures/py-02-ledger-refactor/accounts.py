from ledger import Ledger


def rollup(ledger: Ledger, prefix: str):
    return sum(p.amount for entry in ledger.entries for p in entry
               if p.account.startswith(prefix))
