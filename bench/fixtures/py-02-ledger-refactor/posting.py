from dataclasses import dataclass


@dataclass(frozen=True)
class Posting:
    account: str
    amount: float

    def __post_init__(self):
        if not self.account:
            raise ValueError("account")
