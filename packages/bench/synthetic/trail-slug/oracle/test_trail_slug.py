import pytest

from trail_slug import slugify


@pytest.mark.parametrize(
    ("title", "slug"),
    [
        ("Ridge Loop", "ridge-loop"),
        ("  Fern   Gully  ", "fern-gully"),
        ("Café du Lac", "cafe-du-lac"),
        ("Peak #3 (north)", "peak-3-north"),
        ("ALL CAPS", "all-caps"),
    ],
    ids=["words", "spaces", "accents", "punctuation", "capitals"],
)
def test_slug_of_a_title(title, slug):
    assert slugify(title) == slug


def test_long_titles_stop_at_a_whole_word():
    assert slugify("Long Meadow Creek Crossing", max_length=18) == "long-meadow-creek"


def test_a_first_word_longer_than_the_limit_is_cut():
    assert slugify("Wolkenkratzerpfad", max_length=5) == "wolke"


@pytest.mark.parametrize(
    "title", ["", "   ", "!!!", "—"], ids=["empty", "spaces", "marks", "dash"]
)
def test_no_slug_without_letters_or_digits(title):
    with pytest.raises(ValueError):
        slugify(title)


def test_titles_are_text():
    with pytest.raises(TypeError):
        slugify(42)


def test_limit_is_positive():
    with pytest.raises(ValueError):
        slugify("Ridge Loop", max_length=0)
