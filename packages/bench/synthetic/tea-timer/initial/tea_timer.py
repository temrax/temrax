"""Steeping times for an invented tea timer."""


def parse_steep_time(text: str) -> int:
    """Return the number of seconds a steeping time such as ``3m30s`` names."""
    raise NotImplementedError


def format_steep_time(seconds: int) -> str:
    """Write a positive number of seconds as the shortest steeping time, for example ``3m30s``."""
    raise NotImplementedError
