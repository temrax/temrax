"""An invented pantry ledger: what is on the shelf, by item."""


class Pantry:
    """Counts items on the shelf. Quantities are positive integers; stock never goes below zero."""

    def __init__(self):
        self._stock = {}

    @staticmethod
    def _quantity(quantity):
        if not isinstance(quantity, int) or isinstance(quantity, bool):
            raise TypeError("quantity must be an integer")
        if quantity <= 0:
            raise ValueError("quantity must be positive")
        return quantity

    @staticmethod
    def _item(item):
        if not isinstance(item, str) or item.strip() == "":
            raise ValueError("item must be a non-empty name")
        return item.strip().lower()

    def add(self, item, quantity=1):
        """Put ``quantity`` of ``item`` on the shelf and return the new count."""
        name = self._item(item)
        self._stock[name] = self._stock.get(name, 0) + self._quantity(quantity)
        return self._stock[name]

    def take(self, item, quantity=1):
        """Take ``quantity`` of ``item`` off the shelf; refuse to take more than there is."""
        name = self._item(item)
        wanted = self._quantity(quantity)
        have = self._stock.get(name, 0)
        if wanted > have:
            raise ValueError(f"only {have} of {name} on the shelf")
        if wanted == have:
            del self._stock[name]
        else:
            self._stock[name] = have - wanted
        return have - wanted

    def count(self, item):
        """How many of ``item`` are on the shelf; 0 for an item never added."""
        return self._stock.get(self._item(item), 0)

    def items(self):
        """The names of the items on the shelf, sorted."""
        return sorted(self._stock)
