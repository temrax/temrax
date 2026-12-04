"""Slugs for an invented trail guide: page names from trail titles."""

import re
import unicodedata

_WORD = re.compile(r"[a-z0-9]+")


def slugify(title: str, max_length: int = 40) -> str:
    """Return the slug of a trail title.

    Letters lose their accents and become lowercase; runs of letters and digits become words
    joined by ``-``; everything else separates words. A slug longer than ``max_length`` is cut at
    the last whole word that fits. A title without a letter or digit has no slug.
    """
    if not isinstance(title, str):
        raise TypeError("title must be a string")
    if max_length < 1:
        raise ValueError("max_length must be at least 1")
    plain = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode("ascii")
    words = _WORD.findall(plain.lower())
    if not words:
        raise ValueError(f"no slug for {title!r}")
    slug = ""
    for word in words:
        candidate = word if slug == "" else f"{slug}-{word}"
        if len(candidate) > max_length:
            break
        slug = candidate
    if slug == "":
        slug = words[0][:max_length]
    return slug
