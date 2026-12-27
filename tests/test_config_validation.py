"""Bad config values give one clear message naming the field and the value, not a traceback."""
from pathlib import Path

import pytest

from tablewatch import __main__ as cli
from tablewatch.config import load_config

U = "url: https://www.opentable.com/r/x"


def _t(extra="", base="name: a, party_size: 2, next_days: 1"):
    return f"targets: [{{{U}, {base}{', ' + extra if extra else ''}}}]\n"


CASES = [
    # (yaml, substrings the message must contain)
    (_t(base="name: a, next_days: 1"), ["party_size", "missing"]),
    (_t(base="name: a, party_size: '2', next_days: 1".replace("'2'", "two")), ["party_size", "'two'"]),
    (_t(base="name: a, party_size: true, next_days: 1"), ["party_size", "True"]),
    (_t(base="name: a, party_size: 2.5, next_days: 1"), ["party_size", "2.5"]),
    (_t(base="name: a, party_size: [2], next_days: 1"), ["party_size", "[2]"]),
    (_t(base="name: a, party_size: -3, next_days: 1"), ["party_size", "-3"]),
    (_t(base="name: a, party_size: 0, next_days: 1"), ["party_size", "0"]),
    (_t("earliest: '21:00', latest: '17:00'"), ["earliest", "21:00", "17:00"]),
    (_t("earliest: '25:00'"), ["earliest", "'25:00'"]),
    (_t("earliest: 25:00"), ["earliest", "'25:00'", "expected HH:MM"]),
    (_t("earliest: 30:00"), ["earliest", "'30:00'", "expected HH:MM"]),
    (_t("earliest: 19:30, latest: 12:30"), ["earliest is after latest", "19:30", "12:30"]),
    (_t("earliest: 12:30, latest: '21:00', preferred: '11:00'"), ["preferred", "outside", "12:30-21:00"]),
    (_t("release: {days_ahead: 7, at: 25:30}"), ["release", "at", "'25:30'"]),
    (_t("earliest: 19:30:15"), ["earliest", "'19:30:15'", "expected HH:MM"]),
    (_t("earliest: 1500000"), ["earliest", "got 1500000", 'as "HH:MM"']),
    # a bare hour used to be read as minutes after midnight: 17 silently became 00:17
    (_t("earliest: 17"), ["earliest", "got 17", 'like "17:00"']),
    (_t("earliest: 17, latest: 22"), ["earliest", "got 17", 'like "17:00"']),
    (_t("earliest: 9"), ["earliest", "got 9", 'like "09:00"']),
    # without the colon these used to be minutes after midnight: 900 loaded as 15:00, octal 0730 as 07:52
    (_t("earliest: 900"), ["earliest", "got 900", 'like "09:00"']),
    (_t("latest: 1930"), ["latest", "got 1930", 'like "19:30"']),
    (_t("latest: 1170"), ["latest", "got 1170", 'as "HH:MM"']),
    (_t("earliest: 0730"), ["earliest", "'0730'", "expected HH:MM"]),
    (_t("earliest: 19:3"), ["earliest", "'19:3'", "expected HH:MM"]),
    (_t("earliest: '19:3'"), ["earliest", "'19:3'", "expected HH:MM"]),
    (_t("earliest: 0"), ["earliest", "got 0", 'like "00:00"']),
    (_t("earliest: -5"), ["earliest", "got -5", 'as "HH:MM"']),
    (_t("latest: 59"), ["latest", "got 59", 'as "HH:MM"']),
    (_t("release: {days_ahead: 7, at: 10}"), ["release", "at", "got 10", 'like "10:00"']),
    (_t("latest: dinner"), ["latest", "'dinner'"]),
    (_t("latest: true"), ["latest", "True"]),
    (_t("preferred: '7pm'"), ["preferred", "'7pm'"]),
    (_t("preferred: [19, 0]"), ["preferred", "[19, 0]"]),
    (_t("preferred: '23:00'"), ["preferred", "23:00"]),
    (_t(base="name: a, party_size: 2, next_days: abc"), ["next_days", "'abc'"]),
    (_t("dates: ['2026-13-45']"), ["dates", "2026-13-45"]),
    (_t("dates: [2026-13-45]"), ["month must be in 1..12", "quote"]),
    (_t("dates: [2026-02-30]"), ["day", "month", "quote"]),
    (_t("dates: [2026-12-24 25:00:00]"), ["hour must be in 0..23", "quote"]),
    (_t("weekdays: funday"), ["weekdays", "'funday'"]),
    # only the first three letters used to count: these silently became one day
    (_t("weekdays: mon-fri"), ["weekdays", "'mon-fri'", "[mon, fri]"]),
    (_t("weekdays: 'Thursday, Friday'"), ["weekdays", "'Thursday, Friday'"]),
    (_t("weekdays: monkey"), ["weekdays", "'monkey'"]),
    (_t("weekdays: [fri, mo]"), ["weekdays", "'mo'"]),
    (_t("weekdays: []"), ["weekdays is empty", "any day"]),
    (_t("seating: []"), ["seating is empty", "standard"]),
    (_t("seating: {}"), ["seating: expected a seating name or a list of names", "{}"]),
    (_t("seating: {bar: 1}"), ["seating: expected a seating name", "{'bar': 1}"]),
    (_t("seating: [[bar]]"), ["seating: expected a seating name", "[['bar']]"]),
    (_t("seating: [bar, {patio: 1}]"), ["seating: expected a seating name", "{'patio': 1}"]),
    (_t("seating: ''"), ["seating has a blank entry", '"any"']),
    (_t("seating: [bar, ' ']"), ["seating has a blank entry"]),
    (_t("seating: [null]"), ["seating has a blank entry"]),
    (_t("release: {days_ahead: x, at: '09:00'}"), ["days_ahead", "'x'"]),
    (_t("release: {days_ahead: 7, at: 'noon'}"), ["release", "at", "'noon'"]),
    (_t("release: {days_ahead: 7, at: '09:00', retry_seconds: 5}"), ["retry_seconds", "5"]),
    (_t("release: {days_ahead: 7, at: '09:00', for_minutes: [1]}"), ["for_minutes", "[1]"]),
    ("targets: nope\n", ["targets", "list", "'nope'"]),
    ("targets: {name: a}\n", ["targets", "list"]),
    ("targets: [just-a-string]\n", ["target #1", "'just-a-string'"]),
    ("targets: []\n", ["no targets"]),
    ("settings: {}\n", ["no targets"]),
    ("- a\n- b\n", ["mapping", "list"]),
    ("settings: fast\n" + _t(), ["settings", "got str"]),
    ("settings: {poll_interval_seconds: fast}\n" + _t(), ["poll_interval_seconds", "'fast'"]),
    ("settings: {poll_interval_seconds: 10}\n" + _t(), ["poll_interval_seconds", "10"]),
    ("settings: {poll_interval_seconds: true}\n" + _t(), ["poll_interval_seconds", "True"]),
    ("settings: {jitter_seconds: -1}\n" + _t(), ["jitter_seconds", "-1"]),
    ("settings: {jitter_seconds: [1]}\n" + _t(), ["jitter_seconds", "[1]"]),
    ("settings: {page_gap_seconds: 8}\n" + _t(), ["page_gap_seconds", "8"]),
    ("settings: {page_gap_seconds: [true, 9]}\n" + _t(), ["page_gap_seconds", "True"]),
    ("settings: {page_gap_seconds: [2.5, 9]}\n" + _t(), ["page_gap_seconds", "2.5"]),
    ("settings: {page_gap_seconds: [8, 20.0]}\n" + _t(), ["page_gap_seconds", "20.0"]),
    ("settings: {page_gap_seconds: [8, false]}\n" + _t(), ["page_gap_seconds", "False"]),
    ("settings: {page_gap_seconds: ['8.5', 20]}\n" + _t(), ["page_gap_seconds", "'8.5'"]),
    ("settings: {page_gap_seconds: [20, 8]}\n" + _t(), ["page_gap_seconds", "min <= max"]),
    ("settings: {page_gap_seconds: [8, 9, 10]}\n" + _t(), ["page_gap_seconds", "[min, max]"]),
    ("settings: {timezone: 5}\n" + _t(), ["settings.timezone", "5"]),
    ("settings: {mode: [book]}\n" + _t(), ["settings.mode", "['book']"]),
    ("settings: {mode: yolo}\n" + _t(), ["settings.mode", "'yolo'"]),
    ("settings: {data_dir: 7}\n" + _t(), ["settings.data_dir", "7"]),
]


@pytest.mark.parametrize("text,needles", CASES)
def test_bad_values_raise_a_clear_valueerror(tmp_path, monkeypatch, text, needles):
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    p = tmp_path / "c.yaml"
    p.write_text(text)
    with pytest.raises(ValueError) as ei:  # ValueError only: no TypeError/AttributeError leaks
        load_config(p)
    msg = str(ei.value)
    for n in needles:
        assert n in msg, f"{n!r} not in {msg!r}"


def test_numeric_strings_still_accepted(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text("settings: {poll_interval_seconds: '45'}\n" + _t(base="name: a, party_size: '4', next_days: 1"))
    cfg = load_config(p)
    assert cfg.targets[0].party_size == 4 and cfg.settings.poll_interval_seconds == 45


def test_quoted_times_and_int_gaps_accepted(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text("settings: {page_gap_seconds: ['8', 20]}\n" + _t("earliest: '19:30', latest: '21:00', preferred: '20:00'"))
    cfg = load_config(p)
    assert cfg.settings.page_gap_seconds == (8, 20)
    assert (cfg.targets[0].earliest.hour, cfg.targets[0].earliest.minute) == (19, 30)


@pytest.mark.parametrize("cmd", [["plan"], ["serve"], ["notify-test"]])
def test_cli_exits_with_one_line_message(tmp_path, monkeypatch, cmd):
    p = tmp_path / "c.yaml"
    p.write_text(_t(base="name: a, party_size: lots, next_days: 1"))
    monkeypatch.setattr("sys.argv", ["tablewatch", *cmd, "--config", str(p)])
    with pytest.raises(SystemExit) as ei:
        cli.main()
    msg = str(ei.value.code)
    assert msg.startswith("tablewatch: ") and "party_size" in msg and "'lots'" in msg and "\n" not in msg


def test_unquoted_times_accepted(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text(_t("earliest: 17:00, latest: 21:00, preferred: 19:00"))
    t = load_config(p).targets[0]
    assert (t.earliest.hour, t.latest.hour, t.preferred.hour) == (17, 21, 19)


@pytest.mark.parametrize("raw, want", [("1:00", (1, 0)), ("0:17", (0, 17)), ("9:05", (9, 5)), ("07:30", (7, 30))])
def test_early_unquoted_times_accepted(tmp_path, raw, want):
    p = tmp_path / "c.yaml"
    p.write_text(_t(f"earliest: {raw}, latest: '23:59'"))
    t = load_config(p).targets[0]
    assert (t.earliest.hour, t.earliest.minute) == want


def test_single_time_window_accepted(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text(_t("earliest: '19:00', latest: '19:00'"))
    t = load_config(p).targets[0]
    assert t.earliest == t.latest == t.preferred


@pytest.mark.parametrize("earliest, latest, want", [
    ("19:10", "19:10", (19, 10)),  # the quarter hour before is outside the window: this was refused
    ("19:05", "19:12", (19, 5)),
    ("19:10", "19:30", (19, 15)),
])
def test_default_preferred_stays_inside_a_narrow_window(tmp_path, earliest, latest, want):
    p = tmp_path / "c.yaml"
    p.write_text(_t(f"earliest: '{earliest}', latest: '{latest}'"))
    t = load_config(p).targets[0]
    assert (t.preferred.hour, t.preferred.minute) == want


def test_only_plain_decimals_are_numbers(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text("settings: {jitter_seconds: 0, poll_interval_seconds: 1_00, ntfy_topic: 0123}\n"
                 + _t(base="name: a, party_size: 10, next_days: +3"))
    cfg = load_config(p)
    assert (cfg.settings.jitter_seconds, cfg.settings.poll_interval_seconds, cfg.settings.ntfy_topic) == (0, 100, "0123")
    assert (cfg.targets[0].party_size, cfg.targets[0].next_days) == (10, 3)


def test_non_utf8_file_gets_no_quote_dates_hint(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_bytes(b"targets: []\n# caf\xe9\n")
    with pytest.raises(UnicodeDecodeError) as e:
        load_config(p)
    assert "quote dates" not in str(e.value)


@pytest.mark.parametrize("field", ["dates: [2026-12-24T19:00:00]",
                                   "date_range: {start: 2026-12-24 19:00:00, end: '2026-12-26'}",
                                   "date_range: {start: '2026-12-24', end: 2026-12-26T00:00:00}"])
def test_unquoted_datetime_in_dates_rejected_at_load(tmp_path, field):
    """YAML reads an unquoted 2026-12-24T19:00:00 as a datetime. It used to load fine and then crash
    every /plan (datetime >= date TypeError), so the bot never checked anything."""
    p = tmp_path / "c.yaml"
    p.write_text(_t(field))
    with pytest.raises(ValueError, match="date") as e:
        load_config(p)
    assert "YYYY-MM-DD" in str(e.value)


def test_datetime_error_names_target_and_field(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text(_t("dates: [2026-12-24T19:00:00]"))
    with pytest.raises(ValueError) as e:
        load_config(p)
    assert "'a'" in str(e.value) and "dates" in str(e.value)


@pytest.mark.parametrize("field", ["dates: [2026-12-24]", "dates: ['2026-12-24']",
                                   "date_range: {start: 2026-12-24, end: '2026-12-26'}"])
def test_plain_dates_still_load_and_plan(tmp_path, field):
    from datetime import date
    p = tmp_path / "c.yaml"
    p.write_text(_t(field, base="name: a, party_size: 2"))
    days = load_config(p).targets[0].resolve_dates(date(2026, 12, 20))
    assert date(2026, 12, 24) in days and all(type(d) is date for d in days)


@pytest.mark.parametrize("key", ["timezone", "data_dir", "mode", "page_gap_seconds"])
def test_empty_setting_means_default(tmp_path, monkeypatch, key):
    # `timezone:` with no value is YAML null: use the default, like the other settings, not a TypeError
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    p = tmp_path / "c.yaml"
    p.write_text(f"settings:\n  {key}:\n" + _t())
    s = load_config(p).settings
    assert (s.timezone, s.data_dir, s.mode, s.page_gap_seconds) == (
        "America/New_York", Path("/data"), "rehearse", (8, 20))


@pytest.mark.parametrize("extra,field", [
    ("next_days_from: 3000000", "next_days"),
    ("next_days: 3000000000", "next_days"),
    ("release: {days_ahead: 3000000, at: '09:00'}", "days_ahead"),
])
def test_far_future_day_counts_rejected_at_load(tmp_path, extra, field):
    # They loaded fine, then every /plan (and `tablewatch check`) died with OverflowError: date value
    # out of range, so the bot never got a plan.
    p = tmp_path / "c.yaml"
    p.write_text(_t(extra))
    with pytest.raises(ValueError, match=field):
        load_config(p)


def test_far_future_release_plans_without_overflow(tmp_path):
    from datetime import datetime

    from tablewatch.server import build_plan
    from tablewatch.store import BookedStore
    p = tmp_path / "c.yaml"
    p.write_text(_t("release: {days_ahead: 3650, at: '09:00'}") + f"settings: {{data_dir: '{tmp_path}'}}\n")
    cfg = load_config(p)
    build_plan(cfg, BookedStore(tmp_path / "booked.json"), datetime(2026, 12, 21, 9, 1))
