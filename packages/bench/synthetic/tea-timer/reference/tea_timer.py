"""Steeping times for an invented tea timer."""

import re

_PATTERN = re.compile(r"(?:(\d+)m)?(?:(\d+)s)?")


def parse_steep_time(text: str) -> int:
    """Return the number of seconds a steeping time such as ``3m30s`` names.

    A time is minutes (``<n>m``), seconds (``<n>s``) or both in that order, without spaces.
    Seconds after minutes stay below 60. The time must be positive.
    """
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    match = _PATTERN.fullmatch(text)
    if text == "" or match is None:
        raise ValueError(f"not a steeping time: {text!r}")
    minutes, seconds = match.group(1), match.group(2)
    total_minutes = int(minutes) if minutes is not None else 0
    total_seconds = int(seconds) if seconds is not None else 0
    if minutes is not None and seconds is not None and total_seconds >= 60:
        raise ValueError(f"seconds after minutes must stay below 60: {text!r}")
    total = total_minutes * 60 + total_seconds
    if total == 0:
        raise ValueError(f"a steeping time must be positive: {text!r}")
    return total


def format_steep_time(seconds: int) -> str:
    """Write a positive number of seconds as the shortest steeping time, for example ``3m30s``."""
    if not isinstance(seconds, int) or isinstance(seconds, bool):
        raise TypeError("seconds must be an integer")
    if seconds <= 0:
        raise ValueError("a steeping time must be positive")
    minutes, rest = divmod(seconds, 60)
    if minutes and rest:
        return f"{minutes}m{rest}s"
    if minutes:
        return f"{minutes}m"
    return f"{rest}s"
