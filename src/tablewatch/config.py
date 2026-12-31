"""Config loading. Everything the bot does is driven by a single YAML file."""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field, fields
from datetime import date, datetime, time, timedelta
from difflib import get_close_matches
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import yaml

from .sites import Site, base_url, site_for

# alert:    notify with a booking link, never open the booking page
# rehearse: open the booking page and confirm "Complete reservation" is there, but don't click
# book:     click it
MODES = ("alert", "rehearse", "book")
WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
# Day counts above this would build dates past year 9999 (OverflowError on every plan) or a plan of
# millions of checks; no booking site opens tables years ahead, so it's a typo.
MAX_DAYS_AHEAD = 3650
# release.delay_seconds is a few seconds of slack after `at`. Kept under an hour so every window ends
# within two days of its `at` day, which is all server.release_window looks at (a day or more
# made it skip a window that was open; a huge one overflowed every plan). For later, move `at`.
MAX_RELEASE_DELAY = 3600
# Never quoted in an error: errors end up in logs and chats, and a webhook URL is itself a password.
_SECRET_SETTINGS = ("ntfy_server", "ntfy_topic", "ntfy_token", "webhook_url")
_WEEKDAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


def _int(value, what: str, default=None) -> int:
    """A real integer (3 or "3"), not a bool/float/list; the error names the field and the value."""
    if value is None and default is not None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError(f"{what}: expected a whole number, got {value!r}")
    try:
        number = int(value)
    except ValueError:
        raise ValueError(f"{what}: expected a whole number, got {value!r}") from None
    # 010 was 8 as YAML's octal, then silently 10: don't guess which was meant. 02 and 08 only ever had one meaning.
    if isinstance(value, str) and re.fullmatch(r"\s*[-+]?0[0-7_]+\s*", value) and int(value, 8) != number:
        raise ValueError(f"{what}: expected a whole number without a leading zero, got {value!r}")
    return number


class DuplicateKey(ValueError):
    pass


class _Loader(yaml.SafeLoader):
    """SafeLoader, but only plain decimals are numbers.

    YAML 1.1 also reads 19:30 as base-60 1170 and 0730 as octal 472. As text, a time keeps what was
    written, and one without a colon can be told apart (900 used to load as 15:00).

    A key given twice in one mapping is refused: PyYAML silently keeps the last one.
    """

    def compose_mapping_node(self, anchor):
        # Here rather than in construct_mapping, where `<<` merges have already put a default beside its override.
        node = super().compose_mapping_node(anchor)
        seen = {}
        for key, _ in node.value:
            if not isinstance(key, yaml.ScalarNode):
                continue
            line = key.start_mark.line + 1
            if (first := seen.get((key.tag, key.value))) is not None:
                # No YAML mark: its snippet would print the line, and with it a token.
                where = f"on line {line}" if first == line else f"on lines {first} and {line}"
                fix = "merge both with `<<: [*a, *b]`, the first winning" \
                    if key.tag == "tag:yaml.org,2002:merge" else "keep one"
                raise DuplicateKey(f"key {key.value!r} is given twice, {where}; {fix}")
            seen[key.tag, key.value] = line
        return node


_INT_TAG = "tag:yaml.org,2002:int"
_Loader.yaml_implicit_resolvers = {
    first: [(tag, pattern) for tag, pattern in resolvers if tag != _INT_TAG]
    for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}
_Loader.add_implicit_resolver(_INT_TAG, re.compile(r"[-+]?(?:0|[1-9][0-9_]*)$"), list("-+0123456789"))


def _parse_time(value) -> time:
    if isinstance(value, int) and not isinstance(value, bool):  # 17 or 1930: no colon, so not clearly a time
        hour, minute = (value, 0) if 0 <= value < 24 else divmod(value, 100)
        clear = 0 <= hour < 24 and minute < 60 and not 24 <= value < 100
        hint = f'like "{hour:02d}:{minute:02d}"' if clear else 'as "HH:MM"'
        raise ValueError(f"got {value}, which isn't a time; write it {hint}")
    if not isinstance(value, str):
        raise ValueError(f"bad time {value!r}, expected HH:MM")
    try:
        if not re.fullmatch(r"\d{1,2}:\d\d", value):  # strptime reads 19:3, probably 19:30 cut short, as 19:03
            raise ValueError
        return datetime.strptime(value, "%H:%M").time()
    except ValueError:
        raise ValueError(f"bad time {value!r}, expected HH:MM") from None


def _parse_date(value) -> date:
    if isinstance(value, datetime):  # unquoted 2026-12-24T19:00:00: YAML builds a datetime, which can't
        # be compared with the plan's dates (every /plan would raise TypeError)
        raise ValueError(f"got date and time {value.isoformat(sep=' ')!r}, expected a date YYYY-MM-DD; "
                         "put times in earliest/latest/preferred")
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise ValueError(f"bad date {value!r}, expected YYYY-MM-DD") from None


def _as_list(value) -> list:
    """YAML lets people write `seating: bar` for `seating: [bar]`; treat a single value as a list."""
    if value is None:
        return []
    return list(value) if isinstance(value, (list, tuple, set)) else [value]


def _require(raw: dict, key: str, where: str):
    if raw.get(key) is None:
        raise ValueError(f"{where}: missing {key!r}")
    return raw[key]


def _is_http_url(value: str) -> bool:
    """An http(s) URL with a plausible host. Without a "/" after the host (`https://host\\services\\<token>`)
    the secret parses as part of the host, which `check` and the logs do show. No `user:password@` either:
    urllib takes it as part of the host name, so nothing could ever be sent."""
    try:
        parts = urlsplit(value)
        parts.port  # noqa: B018 - raises for a port that isn't a number
    except ValueError:  # its message quotes the URL
        return False
    return (parts.scheme in ("http", "https") and "@" not in parts.netloc
            and re.fullmatch(r"[\w.-]+|[0-9a-f:.]+(%[\w.-]+)?", parts.hostname or "") is not None)


def _yaml_problem(e: yaml.YAMLError) -> str:
    """Where and what, without PyYAML's excerpt of the line: it may hold a webhook URL or token."""
    mark = getattr(e, "problem_mark", None)
    if mark is None:  # e.g. a control character in the file
        return f"invalid YAML ({type(e).__name__})"
    # Only a tag, alias or anchor is quoted in the problem itself: "found undefined alias 'tk_x'"
    problem = re.sub(r"\b(tag|alias|anchor)\b.*", r"\1", e.problem or "syntax error", flags=re.DOTALL)
    start = getattr(e, "context_mark", None)
    since = f", in something that starts at line {start.line + 1}" if start and start.line != mark.line else ""
    return (f"invalid YAML at line {mark.line + 1}, column {mark.column + 1}: {problem}{since} "
            "(text not shown, it may hold a secret)")


def _value_problem(e: Exception) -> str:
    """What PyYAML's own conversion of a value tripped on. Only a date's range error ("month must be in 1..12")
    is passed on: the others quote the value, and `ntfy_token: !!int tk_x` is a secret."""
    if isinstance(e, ValueError) and re.match(r"(year|month|day|hour|minute|second)\b", str(e)):
        return str(e)
    return "a value doesn't fit its type, e.g. after a tag like !!int; not shown, it may be a secret"


def _key_name(key) -> str:
    """A key as it was probably meant: `Mode` and `next-days` are misspellings of `mode` and `next_days`."""
    return re.sub(r"[\s-]", "_", str(key).strip().lower())


def _known_keys(raw: dict, cls: type, where: str) -> None:
    """Refuse a key that isn't one of `cls`'s fields. Ignoring it left the default in place without a word:
    `weekday: [fri]` or `earlist: "19:00"` could book a day or time nobody asked for."""
    known = [f.name for f in fields(cls)]
    for key in raw:
        if key in known:
            continue
        text = str(key).strip()
        name = _key_name(text)
        # {ntfy_token:tk_x}, {ntfy_token=tk_x} and {ntfy_token tk_x} are each one key: show only its first
        # word, never the value.
        word = re.match(r"\w*", text).group()
        close = get_close_matches(name, known, n=1) or get_close_matches(word.lower(), known, n=1)
        hint = f"did you mean {close[0]!r}?" if close else f"expected one of {', '.join(known)}"
        if text.startswith(word + ":"):
            raise ValueError(f"{where}: put a space after the colon in {word + ':'!r}")
        if word != text and name not in known:
            raise ValueError(f"{where}: unknown key starting with {word!r} "
                             f"(write `key: value`, with a colon and a space), {hint}")
        if cls is Settings and raw[key] is None and not close:  # {ntfy_token, tk_x}: the token is a key of its own
            raise ValueError(f"{where}: unknown key without a value (not shown, it may be a secret), {hint}")
        raise ValueError(f"{where}: unknown key {key!r}, {hint}")


def _parse_weekday(value) -> int:
    # A day name or any start of it from three letters (mon, tues, thursday). Matching only the first
    # three letters let "mon-fri" or "Thursday, Friday" silently become one day.
    word = str(value).strip().lower()
    for i, name in enumerate(_WEEKDAY_NAMES):
        if len(word) >= 3 and name.startswith(word):
            return i
    raise ValueError(f"unknown weekday {value!r}, expected one of {WEEKDAYS} (or the full name); "
                     "list several as [mon, fri]")


@dataclass
class Release:
    """The restaurant opens the date `days_ahead` days out every day at `at`.

    Regular checks pause just before; then that one date is checked every `retry_seconds` for `for_minutes`.
    """

    days_ahead: int
    at: time
    retry_seconds: int = 30
    for_minutes: int = 5
    delay_seconds: int = 2  # first check this long after `at` (releases are rarely to the second)


@dataclass
class Target:
    """One restaurant + party + set of acceptable dates/times. The site comes from the URL."""

    name: str
    url: str
    party_size: int
    earliest: time
    latest: time
    preferred: time  # also the time sent in the search; sites show slots around it
    dates: list[date] = field(default_factory=list)
    date_range: tuple[date, date] | None = None
    next_days: int | None = None
    next_days_from: int = 0  # first day of the next_days window: 0 = today, 1 = tomorrow
    weekdays: set[int] | None = None  # 0 = Mon; None = any day
    # Seating options in order of preference, matched case-insensitively against the site's labels
    # ("Standard", "Bar", "Patio", ...). "any" accepts anything.
    seating: list[str] = field(default_factory=lambda: ["standard"])
    release: Release | None = None

    @property
    def site(self) -> Site:
        return site_for(self.url)

    def page_url(self, when: str = "") -> str:
        """The restaurant page for the party size, at `when` ("YYYY-MM-DDTHH:MM...") if given."""
        return self.site.page_url(self.url, self.party_size, when)

    def resolve_dates(self, today: date) -> list[date]:
        """Dates to check today. Re-evaluated every round, so `next_days` rolls forward."""
        days = set(self.dates)
        if self.date_range:
            start, end = self.date_range
            days.update(start + timedelta(days=i) for i in range((end - start).days + 1))
        if self.next_days is not None:
            days.update(today + timedelta(days=self.next_days_from + i) for i in range(self.next_days))
        return sorted(d for d in days if d >= today and (self.weekdays is None or d.weekday() in self.weekdays))

    def wants_release(self, day: date) -> bool:
        """Whether the release window that opens `day` is one to check. `weekdays` filters it, and so do
        `dates` / `date_range`: whoever listed dates must not get a table on some other one. (`next_days`
        is a rolling window for cancellations, so it doesn't.)"""
        if self.weekdays is not None and day.weekday() not in self.weekdays:
            return False
        if not (self.dates or self.date_range):
            return True
        return day in self.dates or bool(self.date_range and self.date_range[0] <= day <= self.date_range[1])


@dataclass
class Settings:
    timezone: str = "America/New_York"
    poll_interval_seconds: int = 60  # min gap between rounds; <30s reportedly gets you blocked
    jitter_seconds: int = 60
    page_gap_seconds: tuple[int, int] = (8, 20)  # pause between page loads within a round
    mode: str = "rehearse"
    data_dir: Path = Path("/data")
    ntfy_topic: str | None = None
    ntfy_server: str = "https://ntfy.sh"
    ntfy_token: str | None = None  # only for access-controlled topics / self-hosted servers
    webhook_url: str | None = None
    extension_id: str | None = None  # only this chrome-extension:// origin may call the server

    @property
    def tz(self) -> ZoneInfo:
        return ZoneInfo(self.timezone)

    @property
    def booked_path(self) -> Path:
        return self.data_dir / "booked.json"


@dataclass
class Config:
    settings: Settings
    targets: list[Target]


def _field(parse, value, where: str, name: str):
    """Run a parser, prefixing its error with the target and field."""
    try:
        return parse(value)
    except ValueError as e:
        raise ValueError(f"{where}: {name}: {e}") from None


def _parse_target(raw: dict, where: str = "target") -> Target:
    if not isinstance(raw, dict):
        raise ValueError(f"{where}: expected a mapping of target settings, got {raw!r}")
    name = str(_require(raw, "name", where))
    where = f"target {name!r}"
    _known_keys(raw, Target, where)
    url = _require(raw, "url", where)
    if not isinstance(url, str):
        raise ValueError(f"{where}: url must be text, got {url!r}")
    party_size = _int(_require(raw, "party_size", where), f"{where}: party_size")
    earliest = _field(_parse_time, raw.get("earliest", "17:00"), where, "earliest")
    latest = _field(_parse_time, raw.get("latest", "21:30"), where, "latest")
    if "preferred" in raw:
        preferred = _field(_parse_time, raw["preferred"], where, "preferred")
    else:  # midpoint of the window, rounded down to the quarter hour (but not to before the window)
        mid = (earliest.hour * 60 + earliest.minute + latest.hour * 60 + latest.minute) // 2
        preferred = max(earliest, time(mid // 60, mid % 60 // 15 * 15))
    for key, default in (("weekdays", "to allow any day"), ("seating", 'for the default ["standard"]')):
        if raw.get(key) is not None and not _as_list(raw[key]):  # [] would check no day / accept no seating
            raise ValueError(f"{where}: {key} is empty: list at least one, or remove it {default}")
    # A mapping or nested list became a label like "{'bar': 1}" that no seating option ever matches.
    if any(isinstance(x, (dict, list)) for x in _as_list(raw.get("seating"))):
        raise ValueError(f"{where}: seating: expected a seating name or a list of names, got {raw['seating']!r}")
    # A blank entry matches every label (substring match in the extension): it would mean "any", unasked.
    if any(x is None or not str(x).strip() for x in _as_list(raw.get("seating"))):
        raise ValueError(f"{where}: seating has a blank entry: name the seating, or use \"any\" for anything")
    dr = raw.get("date_range")
    if dr is not None and not (isinstance(dr, dict) and dr.get("start") and dr.get("end")):
        raise ValueError(f"{where}: date_range needs both start and end")
    if dr and (extra := [k for k in dr if k not in ("start", "end")]):
        raise ValueError(f"{where}: date_range: unknown key {extra[0]!r}, expected only start and end")
    t = Target(
        name=name,
        url=base_url(url),
        party_size=party_size,
        earliest=earliest,
        latest=latest,
        preferred=preferred,
        dates=[_field(_parse_date, d, where, "dates") for d in _as_list(raw.get("dates"))],
        date_range=(_field(_parse_date, dr["start"], where, "date_range.start"),
                    _field(_parse_date, dr["end"], where, "date_range.end")) if dr else None,
        next_days=None if raw.get("next_days") is None else _int(raw["next_days"], f"{where}: next_days"),
        next_days_from=_int(raw.get("next_days_from"), f"{where}: next_days_from", 0),
        # null (a blank `weekdays:` / `seating:`) means the default, like the settings; [] is refused above
        weekdays={_field(_parse_weekday, w, where, "weekdays") for w in _as_list(raw["weekdays"])}
        if raw.get("weekdays") is not None else None,
        seating=[str(x).strip().lower() for x in _as_list(raw.get("seating"))] or ["standard"],
        release=_parse_release(raw["release"], where) if raw.get("release") else None,
    )
    t.site  # noqa: B018 - raises for a URL no site adapter handles
    if not (t.dates or t.date_range or t.next_days or t.release):
        raise ValueError(f"target {t.name!r}: set at least one of dates / date_range / next_days / release")
    if earliest > latest:
        raise ValueError(f"target {t.name!r}: earliest is after latest: "
                         f"earliest {earliest:%H:%M}, latest {latest:%H:%M}")
    if not earliest <= preferred <= latest:
        raise ValueError(f"target {t.name!r}: preferred {preferred:%H:%M} is outside earliest-latest "
                         f"({earliest:%H:%M}-{latest:%H:%M})")
    if t.party_size < 1:
        raise ValueError(f"target {t.name!r}: party_size must be at least 1, got {t.party_size!r}")
    if (t.next_days is not None and t.next_days < 0) or t.next_days_from < 0:
        raise ValueError(f"target {t.name!r}: next_days and next_days_from can't be negative")
    if (t.next_days or 0) + t.next_days_from > MAX_DAYS_AHEAD:
        raise ValueError(f"target {t.name!r}: next_days_from + next_days can't reach more than {MAX_DAYS_AHEAD} "
                         f"days ahead, got {t.next_days_from} + {t.next_days or 0}")
    if t.date_range and t.date_range[0] > t.date_range[1]:
        raise ValueError(f"target {t.name!r}: date_range start is after its end")
    return t


def _parse_release(raw: dict, where: str = "target") -> Release:
    if not isinstance(raw, dict):
        raise ValueError(f"{where}: release must be a mapping, got {raw!r}")
    _known_keys(raw, Release, f"{where} release")
    r = Release(
        days_ahead=_int(_require(raw, "days_ahead", f"{where} release"), f"{where} release: days_ahead"),
        at=_field(_parse_time, _require(raw, "at", f"{where} release"), f"{where} release", "at"),
        retry_seconds=_int(raw.get("retry_seconds"), f"{where} release: retry_seconds", Release.retry_seconds),
        for_minutes=_int(raw.get("for_minutes"), f"{where} release: for_minutes", Release.for_minutes),
        delay_seconds=_int(raw.get("delay_seconds"), f"{where} release: delay_seconds", Release.delay_seconds),
    )
    if r.retry_seconds < 20:
        raise ValueError(f"{where}: release.retry_seconds {r.retry_seconds} < 20 tends to get you blocked")
    if not 1 <= r.for_minutes <= 30:
        raise ValueError(f"{where}: release.for_minutes must be between 1 and 30, got {r.for_minutes}")
    if r.days_ahead < 0:
        raise ValueError(f"{where}: release.days_ahead can't be negative")
    if r.days_ahead > MAX_DAYS_AHEAD:
        raise ValueError(f"{where}: release.days_ahead can't be more than {MAX_DAYS_AHEAD}, got {r.days_ahead}")
    if r.delay_seconds < 0:
        raise ValueError(f"{where}: release.delay_seconds can't be negative")
    if r.delay_seconds > MAX_RELEASE_DELAY:
        raise ValueError(f"{where}: release.delay_seconds can't be more than {MAX_RELEASE_DELAY} "
                         f"(an hour), got {r.delay_seconds}: set `at` later instead")
    return r


def _parse_gap(value) -> tuple[int, int]:
    if isinstance(value, (str, bytes, dict)) or not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError(f"page_gap_seconds must be [min, max], got {value!r}")
    lo, hi = (_int(x, "settings.page_gap_seconds", None) for x in value)  # whole seconds only: no 2.5, no true
    if not 0 <= lo <= hi:
        raise ValueError(f"page_gap_seconds must be [min, max] with 0 <= min <= max, got {value!r}")
    return lo, hi


def load_config(path: str | Path) -> Config:
    text = Path(path).read_text()  # outside the try: a UnicodeDecodeError is a ValueError, not a dates problem
    try:
        raw = yaml.load(text, _Loader) or {}
        plain = yaml.safe_load(text) or {}  # same document, for the target names below
    except DuplicateKey:
        raise
    except yaml.YAMLError as e:
        raise ValueError(_yaml_problem(e)) from None
    # PyYAML converts values itself: an unquoted 2026-13-45 raises a bare ValueError, and text that doesn't fit an
    # explicit tag any of these (!!bool x: KeyError, !!timestamp x: AttributeError, !!int '': IndexError)
    except (ValueError, KeyError, AttributeError, IndexError) as e:
        raise ValueError(f"invalid value in YAML ({_value_problem(e)}); quote dates and times as \"2026-12-24\" / \"19:00\"") from None
    if not isinstance(raw, dict):
        raise ValueError(f"expected a mapping with 'settings' and 'targets', got {type(raw).__name__}")
    # Other top-level keys are left alone (a place for YAML anchors), but a misspelt `settings` would drop them
    # all, and so would settings written beside it: a top-level `mode: alert` left `book` on.
    for key in raw:
        name = str(key).strip().lower()
        if key in ("settings", "targets") or name.startswith(("x-", "_", ".")):
            continue
        if close := get_close_matches(name, ("settings", "targets"), n=1, cutoff=0.85):
            if raw.get(close[0]) is not None:  # beside the real one it's an anchor or parked: `target: &t`, `targets2:`
                continue
            raise ValueError(f"unknown key {key!r}, did you mean {close[0]!r}?")
        if _key_name(key) in (f.name for f in fields(Settings)):
            raise ValueError(f"{key!r} is at the top level; put it under 'settings'")
    s = raw.get("settings")
    if s is None:
        s = {}
    if not isinstance(s, dict):
        raise ValueError(f"settings: expected a mapping, got {type(s).__name__}")
    _known_keys(s, Settings, "settings")
    for k in ("timezone", "mode", "ntfy_server", "ntfy_topic", "ntfy_token", "webhook_url", "data_dir", "extension_id"):
        if s.get(k) is not None and not isinstance(s[k], str):
            got = f"{type(s[k]).__name__} (not shown, it may be a secret)" if k in _SECRET_SETTINGS else repr(s[k])
            raise ValueError(f"settings.{k}: expected text, got {got}")
    env = os.environ.get

    def opt(k: str, default):  # an empty YAML key (`timezone:`) is null: same as leaving it out
        v = s.get(k)
        return default if v is None else v

    settings = Settings(
        timezone=opt("timezone", Settings.timezone),
        poll_interval_seconds=_int(s.get("poll_interval_seconds"), "settings.poll_interval_seconds",
                                   Settings.poll_interval_seconds),
        jitter_seconds=_int(s.get("jitter_seconds"), "settings.jitter_seconds", Settings.jitter_seconds),
        page_gap_seconds=_parse_gap(opt("page_gap_seconds", Settings.page_gap_seconds)),
        mode=str(env("TABLEWATCH_MODE") or opt("mode", Settings.mode)).lower(),
        data_dir=Path(opt("data_dir", Settings.data_dir)),
        ntfy_topic=env("NTFY_TOPIC") or s.get("ntfy_topic"),
        ntfy_server=s.get("ntfy_server", Settings.ntfy_server),
        ntfy_token=env("NTFY_TOKEN") or s.get("ntfy_token"),
        webhook_url=s.get("webhook_url"),
        extension_id=(env("TABLEWATCH_EXTENSION_ID") or s.get("extension_id") or "").strip() or None,
    )
    if settings.extension_id is not None and not re.fullmatch(r"[a-p]{32}", settings.extension_id):
        raise ValueError(f"settings.extension_id (or TABLEWATCH_EXTENSION_ID): expected the 32-letter id "
                         f"from chrome://extensions (a-p), got {settings.extension_id!r}")
    # A missing scheme ("ntfy.sh") only fails at send time, inside notify's catch-all: every alert,
    # including a real booking's, would be dropped with just a log line.
    # Empty/null means "off" for the webhook and "default" for the ntfy server.
    settings.ntfy_server = (settings.ntfy_server or "").strip() or Settings.ntfy_server
    settings.webhook_url = (settings.webhook_url or "").strip() or None
    for name in ("ntfy_server", "webhook_url"):
        value = getattr(settings, name)
        if value is not None and not _is_http_url(value):
            if re.match(r"https?://[^/?#]*@", value, re.IGNORECASE):
                raise ValueError(f"settings.{name}: a login in the URL (user:password@) can't be sent, remove it; for a "
                                 "protected ntfy topic set ntfy_token (value not shown, it may hold a secret)")
            raise ValueError(f"settings.{name}: expected an http(s) URL like https://ntfy.sh, with forward "
                             "slashes (value not shown, it may hold a secret)")
    if settings.mode not in MODES:
        raise ValueError(f"settings.mode must be one of {MODES}, got {settings.mode!r}")
    try:
        settings.tz  # noqa: B018 - fail at startup, not on the first plan
    except (ZoneInfoNotFoundError, ValueError, OSError):  # OSError: a tzdata directory ("America"), older Pythons
        raise ValueError(f"settings.timezone: unknown timezone {settings.timezone!r}, "
                         "expected e.g. America/New_York") from None
    if settings.jitter_seconds < 0:
        raise ValueError(f"settings.jitter_seconds can't be negative, got {settings.jitter_seconds}")
    if settings.poll_interval_seconds < 30:
        raise ValueError(f"poll_interval_seconds < 30 tends to get you blocked "
                         f"(settings.poll_interval_seconds is {settings.poll_interval_seconds})")
    raw_targets = raw.get("targets")
    if raw_targets is None:
        raw_targets = []
    if not isinstance(raw_targets, list):
        raise ValueError(f"targets: expected a list of targets, got {raw_targets!r}")
    # Names key booked.json, so they must keep reading as they did when a booking was recorded (an unquoted
    # 007 as "7", 12:30 as "750"): under a new name a booked target would be booked again.
    for t, old in zip(raw_targets, plain.get("targets") or [], strict=True):
        if isinstance(t, dict) and "name" in t:
            t["name"] = old["name"]
    targets = [_parse_target(t, f"target #{i}") for i, t in enumerate(raw_targets, 1)]
    if not targets:
        raise ValueError("config has no targets")
    names = [t.name for t in targets]
    if len(set(names)) != len(names):
        raise ValueError("target names must be unique (they key the booked.json ledger)")
    return Config(settings=settings, targets=targets)
