from accounts import rollup


def statement(ledger, prefix):
    return "USD {:.2f}".format(rollup(ledger, prefix))
