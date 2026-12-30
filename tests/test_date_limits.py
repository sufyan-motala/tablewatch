"""Only the dates the user asked for are ever checked: one outside them could be booked."""
from datetime import date

from tablewatch.config import load_config


def _dates(tmp_path, extra, today):
    p = tmp_path / "c.yaml"
    p.write_text("targets:\n  - {name: a, url: 'https://www.opentable.com/r/a', party_size: 2, " + extra + "}\n")
    return load_config(p).targets[0].resolve_dates(today)


def test_date_range_includes_both_ends_and_nothing_more(tmp_path):
    got = _dates(tmp_path, "date_range: {start: 2027-01-10, end: 2027-01-12}", date(2027, 1, 1))
    assert got == [date(2027, 1, 10), date(2027, 1, 11), date(2027, 1, 12)]


def test_yesterday_is_dropped_and_today_kept(tmp_path):
    got = _dates(tmp_path, "dates: [2027-01-09, 2027-01-10]", date(2027, 1, 10))
    assert got == [date(2027, 1, 10)]
