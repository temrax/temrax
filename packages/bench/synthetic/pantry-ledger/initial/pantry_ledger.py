"""An invented pantry ledger: what is on the shelf, by item."""


class Pantry:
    """Counts items on the shelf."""

    def add(self, item, quantity=1):
        raise NotImplementedError

    def take(self, item, quantity=1):
        raise NotImplementedError

    def count(self, item):
        raise NotImplementedError

    def items(self):
        raise NotImplementedError
