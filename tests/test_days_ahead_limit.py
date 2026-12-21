"""Day counts are capped at config.MAX_DAYS_AHEAD (3650) at load time.

Huge next_days_from / next_days / release.days_ahead used to load fine, then every plan raised
OverflowError (date out of range). Now load_config refuses them with a ValueError naming the field;
exactly 3650 still loads and still plans.
"""
import subprocess
import sys
from datetime import date, datetime, timedelta

import pytest

from tablewatch import __main__ as cli
from tablewatch import config as config_mod
from tablewatch.config import load_config
from tablewatch.server import build_plan
from tablewatch.store import BookedStore

U = "url: https://www.opentable.com/r/x"
MAX = 3650


def _cfg(tmp_path, fields: str, mode: str = "alert"):
    p = tmp_path / "c.yaml"
    p.write_text(f"settings: {{mode: {mode}, data_dir: '{tmp_path}'}}\n"
                 f"targets: [{{name: a, {U}, party_size: 2, {fields}}}]\n")
    return p


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for k in ("TABLEWATCH_MODE", "TABLEWATCH_CONFIG"):
        monkeypatch.delenv(k, raising=False)


def _plan(cfg, tmp_path):
    return build_plan(cfg, BookedStore(tmp_path / "booked.json"), datetime(2026, 12, 21, 9, 1))


def test_limit_constant_is_3650():
    assert config_mod.MAX_DAYS_AHEAD == MAX


# ---- accepted at exactly the limit, and plans without OverflowError ---------------------------

@pytest.mark.parametrize("fields", [
    f"next_days_from: {MAX}, next_days: 0, dates: ['2026-12-25']",  # from alone (window empty)
    f"next_days: {MAX}",                                             # next_days alone
    f"next_days_from: {MAX - 1}, next_days: 1",                      # sum exactly at limit
    f"next_days_from: 1825, next_days: 1825",
    f"next_days_from: {MAX}, dates: ['2026-12-25']",                 # next_days absent, big from
    f"release: {{days_ahead: {MAX}, at: '09:00'}}",
    f"next_days_from: {MAX - 1}, next_days: 1, release: {{days_ahead: {MAX}, at: '09:00'}}",
], ids=["from-only", "next-only", "sum", "split", "no-next-days", "release", "all"])
def test_exactly_max_days_ahead_loads_and_plans(tmp_path, fields):
    cfg = load_config(_cfg(tmp_path, fields))
    t = cfg.targets[0]
    days = t.resolve_dates(date(2026, 12, 21))
    assert all(d <= date(2026, 12, 21) + timedelta(days=MAX) for d in days)
    _plan(cfg, tmp_path)  # must not raise OverflowError


def test_last_window_day_is_exactly_max_ahead(tmp_path):
    t = load_config(_cfg(tmp_path, f"next_days_from: {MAX - 1}, next_days: 1")).targets[0]
    today = date(2026, 12, 21)
    assert t.resolve_dates(today) == [today + timedelta(days=MAX - 1)]


def test_release_at_max_plans_far_date(tmp_path):
    from tablewatch.server import release_day
    cfg = load_config(_cfg(tmp_path, f"release: {{days_ahead: {MAX}, at: '09:00'}}"))
    r = cfg.targets[0].release
    assert r is not None
    day = release_day(r, datetime(2026, 12, 21, 9, 0))
    assert (day - date(2026, 12, 21)).days in (MAX - 1, MAX, MAX + 1)  # today-relative, tz-agnostic
    _plan(cfg, tmp_path)


def test_max_works_from_late_today(tmp_path):
    # a plan built at the very end of the year must still not overflow at the limit
    cfg = load_config(_cfg(tmp_path, f"next_days: {MAX}, release: {{days_ahead: {MAX}, at: '23:59'}}"))
    build_plan(cfg, BookedStore(tmp_path / "booked.json"), datetime(2026, 12, 31, 23, 59, 59))


# ---- rejected one past the limit, naming the field --------------------------------------------

@pytest.mark.parametrize("fields,needle", [
    (f"next_days_from: {MAX + 1}, next_days: 0, dates: ['2026-12-25']", "next_days_from"),
    (f"next_days: {MAX + 1}", "next_days"),
    (f"next_days_from: {MAX}, next_days: 1", "next_days_from"),
    (f"next_days_from: 1, next_days: {MAX}", "next_days"),
    (f"next_days_from: 1826, next_days: 1825", "next_days"),
    (f"next_days_from: {MAX + 1}, dates: ['2026-12-25']", "next_days_from"),  # next_days absent
    ("next_days_from: 3000000, dates: ['2026-12-25']", "next_days_from"),     # the original bug
    ("next_days_from: 3000000, next_days: 3", "next_days_from"),
    ("next_days: 3000000000", "next_days"),
    (f"release: {{days_ahead: {MAX + 1}, at: '09:00'}}", "days_ahead"),
    ("release: {days_ahead: 3000000, at: '09:00'}", "days_ahead"),
    (f"next_days: 1, release: {{days_ahead: {MAX + 1}, at: '09:00'}}", "days_ahead"),
], ids=["from-only", "next-only", "sum-from-max", "sum-next-max", "split", "no-next-days",
        "huge-from-no-next", "huge-from", "huge-next", "release", "huge-release", "release-with-next"])
def test_one_past_max_rejected_at_load(tmp_path, fields, needle):
    with pytest.raises(ValueError) as ei:  # ValueError, not OverflowError, and at load time
        load_config(_cfg(tmp_path, fields))
    msg = str(ei.value)
    assert needle in msg, msg
    assert "'a'" in msg, msg  # names the target


@pytest.mark.parametrize("fields", [
    f"next_days_from: {MAX + 1}, dates: ['2026-12-25']",
    f"next_days: {MAX + 1}",
    f"release: {{days_ahead: {MAX + 1}, at: '09:00'}}",
])
def test_error_mentions_the_limit(tmp_path, fields):
    with pytest.raises(ValueError) as ei:
        load_config(_cfg(tmp_path, fields))
    assert str(MAX) in str(ei.value)


def test_quoted_numbers_checked_too(tmp_path):
    with pytest.raises(ValueError, match="next_days"):
        load_config(_cfg(tmp_path, f"next_days_from: '{MAX}', next_days: '1'"))
    with pytest.raises(ValueError, match="days_ahead"):
        load_config(_cfg(tmp_path, f"release: {{days_ahead: '{MAX + 1}', at: '09:00'}}"))


# ---- `tablewatch check` prints a clean error, no traceback ------------------------------------

BAD = [
    "next_days_from: 3000000, dates: ['2026-12-25']",
    f"next_days_from: {MAX}, next_days: 1",
    f"release: {{days_ahead: {MAX + 1}, at: '09:00'}}",
]


@pytest.mark.parametrize("mode", ["alert", "rehearse"])
@pytest.mark.parametrize("fields", BAD)
def test_check_main_exits_with_one_line_message(tmp_path, monkeypatch, capsys, mode, fields):
    p = _cfg(tmp_path, fields, mode)
    monkeypatch.setattr(sys, "argv", ["tablewatch", "check", "--config", str(p), "--data-dir", str(tmp_path)])
    with pytest.raises(SystemExit) as ei:
        cli.main()
    msg = str(ei.value.code)
    assert msg.startswith("tablewatch: ") and "\n" not in msg, msg
    assert "next_days" in msg or "days_ahead" in msg
    assert "Traceback" not in capsys.readouterr().err


@pytest.mark.parametrize("fields", BAD)
def test_check_subprocess_no_traceback(tmp_path, fields):
    p = _cfg(tmp_path, fields, "alert")
    r = subprocess.run([sys.executable, "-m", "tablewatch", "check", "--config", str(p),
                        "--data-dir", str(tmp_path)],
                       capture_output=True, text=True, timeout=60, cwd=tmp_path)
    assert r.returncode != 0
    assert "Traceback" not in r.stderr and "OverflowError" not in r.stderr, r.stderr
    assert r.stderr.strip().startswith("tablewatch: ")
    assert "next_days" in r.stderr or "days_ahead" in r.stderr


def test_check_subprocess_accepts_exactly_max(tmp_path):
    p = _cfg(tmp_path, f"next_days_from: {MAX - 1}, next_days: 1, release: {{days_ahead: {MAX}, at: '09:00'}}",
             "rehearse")
    r = subprocess.run([sys.executable, "-m", "tablewatch", "check", "--config", str(p),
                        "--data-dir", str(tmp_path)],
                       capture_output=True, text=True, timeout=60, cwd=tmp_path)
    assert "Traceback" not in r.stderr and "OverflowError" not in r.stderr, r.stderr
    assert r.returncode == 0, r.stdout + r.stderr
