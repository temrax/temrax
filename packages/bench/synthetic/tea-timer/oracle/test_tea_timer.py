import pytest

from tea_timer import format_steep_time, parse_steep_time


@pytest.mark.parametrize(
    ("text", "seconds"),
    [("45s", 45), ("3m", 180), ("3m30s", 210), ("0m5s", 5), ("90s", 90)],
    ids=["seconds", "minutes", "both", "zero-minutes", "long-seconds"],
)
def test_parse_reads_minutes_and_seconds(text, seconds):
    assert parse_steep_time(text) == seconds


@pytest.mark.parametrize(
    "text",
    ["", "3", "3m 30s", "30s3m", "-3m", "3m60s", "0s", "0m"],
    ids=["empty", "no-unit", "space", "order", "negative", "sixty", "zero-seconds", "zero-minutes"],
)
def test_parse_refuses_what_is_no_steeping_time(text):
    with pytest.raises(ValueError):
        parse_steep_time(text)


def test_parse_refuses_a_number():
    with pytest.raises(TypeError):
        parse_steep_time(180)


class TestFormat:
    @pytest.mark.parametrize(
        ("seconds", "text"),
        [(45, "45s"), (180, "3m"), (210, "3m30s")],
        ids=["seconds", "minutes", "both"],
    )
    def test_writes_the_shortest_time(self, seconds, text):
        assert format_steep_time(seconds) == text

    def test_round_trip(self):
        for seconds in range(1, 400):
            assert parse_steep_time(format_steep_time(seconds)) == seconds

    @pytest.mark.parametrize("seconds", [0, -5], ids=["zero", "negative"])
    def test_refuses_no_time(self, seconds):
        with pytest.raises(ValueError):
            format_steep_time(seconds)
