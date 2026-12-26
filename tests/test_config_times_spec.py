"""Times are H:MM or HH:MM and nothing else, and every valid window has a usable default `preferred`."""
import json
from datetime import date, datetime, time

import pytest

from tablewatch.config import load_config
from tablewatch.server import build_plan
from tablewatch.store import BookedStore

HEAD = "targets:\n"
FIELDS = ["earliest", "latest", "preferred", "at"]


def _target(name="bistro", extra="", dates="next_days: 1", party="2"):
    return (f"  - {{name: {name}, url: https://www.opentable.com/r/x, party_size: {party}, {dates}"
            f"{', ' + extra if extra else ''}}}\n")


def _load(tmp_path, text):
    p = tmp_path / "c.yaml"
    p.write_text(text)
    return load_config(p)


def _with(field, raw):
    return f"release: {{days_ahead: 7, at: {raw}}}" if field == "at" else f"{field}: {raw}"


def _minutes(t):
    return t.hour * 60 + t.minute


@pytest.mark.parametrize("style", ["{h}:{m:02}", "{h:02}:{m:02}", "'{h}:{m:02}'", '"{h:02}:{m:02}"'])
def test_every_minute_of_the_day_loads_as_written(tmp_path, style):
    day = [(h, m) for h in range(24) for m in range(0, 60, 1 if h in (0, 1, 8, 10, 19, 23) else 7)]
    text = HEAD
    for h, m in day:
        raw = style.format(h=h, m=m)
        text += _target(f"t{h}-{m}", f"earliest: {raw}, latest: {raw}, preferred: {raw}, "
                                     f"release: {{days_ahead: 7, at: {raw}}}")
    targets = _load(tmp_path, text).targets
    assert len(targets) == len(day)
    for t, (h, m) in zip(targets, day, strict=True):
        assert (t.earliest, t.latest, t.preferred, t.release.at) == (time(h, m),) * 4


@pytest.mark.parametrize("field", FIELDS)
@pytest.mark.parametrize("raw", [
    "17", "900", "1930", "0730", "0", "-5", "+17", "1_9", "0x11", "0b11", "0o21", "19.30", "1e1", "'17'", "'0730'",
    "25:00", "24:00", "19:60", "19:30:15", "'19:30:15'", "-1:30", "+7:30", "019:30", "1_9:30",
    "19:30.5", "'19:30 pm'", "''", "true", "2026-12-24", "2026-12-24 19:30:00",
])
def test_anything_else_is_refused_in_one_line_naming_target_and_field(tmp_path, field, raw):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, HEAD + _target(extra=_with(field, raw)))
    msg = str(e.value)
    assert "bistro" in msg and field in msg and "\n" not in msg, msg


def test_default_preferred_is_the_quarter_hour_before_the_middle_but_never_outside(tmp_path):
    starts = [0, 1, 14, 15, 7 * 60 + 53, 17 * 60, 19 * 60 + 10, 23 * 60 + 46, 23 * 60 + 59]
    lengths = [0, 1, 2, 14, 15, 16, 29, 30, 31, 44, 45, 61, 90, 240, 1439]
    windows = [(s, s + n) for s in starts for n in lengths if s + n < 1440]
    text = HEAD + "".join(
        _target(f"w{s}-{e}", f"earliest: {s // 60}:{s % 60:02}, latest: {e // 60}:{e % 60:02}") for s, e in windows)
    for t, (s, e) in zip(_load(tmp_path, text).targets, windows, strict=True):
        want = max(s, (s + e) // 2 // 15 * 15)
        assert _minutes(t.preferred) == want, t.name
        assert t.earliest <= t.preferred <= t.latest


@pytest.mark.parametrize("raw,want", [
    ("3", 3), ("'3'", 3), ("10", 10), ("1_0", 10),
    ("02", 2), ("05", 5), ("08", 8), ("'02'", 2), ("+07", 7), ("0_1", 1), ("018", 18),
])
def test_whole_numbers_are_decimal(tmp_path, raw, want):
    assert _load(tmp_path, HEAD + _target(party=raw)).targets[0].party_size == want


@pytest.mark.parametrize("raw,want", [("0", 0), ("00", 0), ("1_000", 1000), ("null", 60), ("", 60)])
def test_whole_number_settings(tmp_path, raw, want):
    assert _load(tmp_path, f"settings:\n  jitter_seconds: {raw}\n" + HEAD + _target()).settings.jitter_seconds == want


# 010 was 8 as YAML's octal, then silently 10: refused rather than guessed, quoted or not.
# 02 and 08 only ever had one meaning, so they load (above).
@pytest.mark.parametrize("raw", ["010", "'010'", "0010", "-010", "+010", "' 010 '", "0_10", "0x2"])
def test_counts_that_read_differently_as_octal_are_refused(tmp_path, raw):
    with pytest.raises(ValueError, match="party_size.*whole number") as e:
        _load(tmp_path, HEAD + _target(party=raw))
    msg = str(e.value)
    assert "bistro" in msg and "\n" not in msg and ("leading zero" in msg or raw == "0x2"), msg


@pytest.mark.parametrize("settings", ["jitter_seconds: 0100", "poll_interval_seconds: 060", "page_gap_seconds: [8, 020]"])
def test_settings_that_read_differently_as_octal_are_refused(tmp_path, settings):
    with pytest.raises(ValueError, match="leading zero"):
        _load(tmp_path, f"settings:\n  {settings}\n" + HEAD + _target())


def test_page_gap_with_an_unambiguous_leading_zero_loads(tmp_path):
    cfg = _load(tmp_path, "settings:\n  page_gap_seconds: [08, 20]\n" + HEAD + _target())
    assert tuple(cfg.settings.page_gap_seconds) == (8, 20)


@pytest.mark.parametrize("raw", ["2.0", "2.5", "1e1", "true", "no", "12:30", ".inf", ".nan"])
def test_other_values_are_not_whole_numbers(tmp_path, raw):
    with pytest.raises(ValueError, match="party_size") as e:
        _load(tmp_path, HEAD + _target(party=raw))
    assert "bistro" in str(e.value) and "\n" not in str(e.value)


def test_unquoted_dates_are_still_dates(tmp_path):
    a, b = _load(tmp_path, HEAD + _target("a", dates="dates: [2026-12-24, '2026-12-25']")
                 + _target("b", dates="date_range: {start: 2026-12-24, end: 2026-12-26}")).targets
    assert a.dates == [date(2026, 12, 24), date(2026, 12, 25)]
    assert b.date_range == (date(2026, 12, 24), date(2026, 12, 26))


@pytest.mark.parametrize("raw,key", [
    ("007", "7"), ("12:30", "750"), ("0x1F", "31"), ("0b11", "3"), ("1_0", "10"), ("7", "7"),
    ("'007'", "007"), ("!!str 007", "007"), ("'12:30'", "12:30"), ("bistro", "bistro"),
])
def test_a_booking_in_an_existing_ledger_still_stops_its_target(tmp_path, raw, key):
    """The keys are what booked.json already holds for these names; reading one differently books it twice."""
    (tmp_path / "booked.json").write_text(json.dumps({key: {"slot": "2026-12-24T19:00:00"}}))
    cfg = _load(tmp_path, f"settings: {{data_dir: '{tmp_path}'}}\n" + HEAD + _target(raw) + _target("other"))
    plan = build_plan(cfg, BookedStore(cfg.settings.booked_path), datetime(2026, 12, 20, 12, 0))
    assert {c["target"] for c in plan["checks"]} == {"other"}
