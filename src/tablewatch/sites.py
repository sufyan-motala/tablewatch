"""Booking sites the bot supports, server side: which URLs belong to which site, and how to link
to a restaurant page for a party size and date/time.

The page-side half of each site (reading slots, booking) is extension/sites/<name>.js.
See docs/adding-a-site.md.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Callable
from urllib.parse import urlencode, urlsplit


@dataclass(frozen=True)
class Site:
    name: str  # matches the extension adapter's name
    label: str  # for people: "OpenTable"
    host: re.Pattern[str]  # matched against the target URL's hostname
    # (restaurant URL without query or fragment, party size, "YYYY-MM-DDTHH:MM" or "") -> page URL
    page_url: Callable[[str, int, str], str]


def base_url(url: str) -> str:
    """The URL without its ?query and #fragment: "https://h/r/x?covers=2#menu" -> "https://h/r/x"."""
    return urlsplit(url)._replace(query="", fragment="").geturl()


def _opentable_url(url: str, party_size: int, when: str) -> str:
    return f"{base_url(url)}?" + urlencode({"covers": party_size, **({"dateTime": when[:16]} if when else {})})


SITES = [
    # Anchored at both ends, TLDs as in extension/manifest.json: "opentable.com.evil.example" must not match.
    Site("opentable", "OpenTable",
         re.compile(r"^(?:[a-z0-9-]+\.)*opentable\.(?:com|ca|co\.uk|com\.au|ie|de|nl|es|it|jp|com\.mx|hk|sg|ae)$"),
         _opentable_url),
]


def site_for(url: str) -> Site:
    parts = urlsplit(url)
    host = parts.hostname or ""
    for site in SITES:
        if site.host.search(host):
            # Content scripts only run on https:// pages, and the URL ends up in alert click links.
            if parts.scheme.lower() != "https":
                raise ValueError(f"target url must start with https://, got {url!r}")
            return site
    raise ValueError(f"no site adapter for {url!r} (supported: {', '.join(s.name for s in SITES)}); "
                     "see docs/adding-a-site.md")


def label(name: str | None, default: str = "the booking site") -> str:
    return next((s.label for s in SITES if s.name == name), default)
