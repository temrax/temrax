import pytest

from pantry_ledger import Pantry


@pytest.fixture
def pantry():
    shelf = Pantry()
    shelf.add("rice", 3)
    shelf.add("Tea")
    return shelf


def test_add_counts_up(pantry):
    assert pantry.add("rice", 2) == 5
    assert pantry.count("rice") == 5


def test_names_ignore_case_and_spaces(pantry):
    assert pantry.count(" TEA ") == 1


def test_unknown_item_counts_zero(pantry):
    assert pantry.count("salt") == 0


def test_take_counts_down_and_clears(pantry):
    assert pantry.take("rice", 2) == 1
    assert pantry.take("rice") == 0
    assert pantry.items() == ["tea"]


def test_take_refuses_more_than_there_is(pantry):
    with pytest.raises(ValueError):
        pantry.take("rice", 4)
    assert pantry.count("rice") == 3


@pytest.mark.parametrize("quantity", [0, -1], ids=["zero", "negative"])
def test_quantities_are_positive(pantry, quantity):
    with pytest.raises(ValueError):
        pantry.add("rice", quantity)


@pytest.mark.parametrize("quantity", [1.5, "2", True], ids=["float", "text", "bool"])
def test_quantities_are_integers(pantry, quantity):
    with pytest.raises(TypeError):
        pantry.add("rice", quantity)


@pytest.mark.parametrize("item", ["", "   ", None], ids=["empty", "spaces", "none"])
def test_items_have_names(pantry, item):
    with pytest.raises(ValueError):
        pantry.add(item)


def test_items_are_sorted(pantry):
    pantry.add("beans")
    assert pantry.items() == ["beans", "rice", "tea"]
