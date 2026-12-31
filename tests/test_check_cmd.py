"""`tablewatch check`: validate config.yaml and summarise it without serving, sending or writing anything."""
import json
import os
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

import pytest

from tablewatch import __main__ as cli
from tablewatch import notify as notify_mod
from tablewatch import server as server_mod
from tablewatch.config import load_config
from tablewatch.store import BookedStore

ROOT = Path(__file__).resolve().parent.parent
FAR = date.today() + timedelta(days=400)  # stays in the future whatever the timezone
PAST = date(2020, 2, 14)

TOPIC = "tw-secret-topic-1234"
TOKEN = "tk_example_secret_token"
HOOK = "https://hooks.slack.com/services/T000/B000/SECRETPATH"

GOOD = f"""\
settings:
  timezone: America/Toronto
  mode: alert
  ntfy_topic: {TOPIC}
  ntfy_token: {TOKEN}
  webhook_url: {HOOK}
  extension_id: abcdefghijklmnopabcdefghijklmnop
targets:
  - name: dinner
    url: https://www.opentable.com/r/example-restaurant?covers=2
    party_size: 2
    next_days: 3
    earliest: "18:00"
    latest: "21:00"
    preferred: "19:30"
  - name: valentines
    url: https://www.opentable.ca/r/example-two
    party_size: 4
    dates: ["{FAR}"]
    release: {{days_ahead: 60, at: "09:00"}}
"""


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for k in ("TABLEWATCH_MODE", "TABLEWATCH_CONFIG", "NTFY_TOPIC", "NTFY_TOKEN", "TABLEWATCH_EXTENSION_ID"):
        monkeypatch.delenv(k, raising=False)


@pytest.fixture
def no_network(monkeypatch):
    """check must never notify or serve."""
    def boom(*a, **kw):
        raise AssertionError("check tried to notify/serve")
    for mod, name in ((cli, "notify"), (cli, "serve"), (server_mod, "notify"), (notify_mod, "notify")):
        monkeypatch.setattr(mod, name, boom)


def write(tmp_path, text, name="config.yaml"):
    p = tmp_path / name
    p.write_text(text)
    return p


def check(monkeypatch, capsys, cfg, data, *extra):
    monkeypatch.setattr(sys, "argv", ["tablewatch", "check", "--config", str(cfg), "--data-dir", str(data), *extra])
    code = 0
    try:
        cli.main()
    except SystemExit as e:
        code = e.code
    out = capsys.readouterr()
    return code, out.out, out.err


def test_valid_config_summary(tmp_path, monkeypatch, capsys, no_network):
    cfg = write(tmp_path, GOOD)
    code, out, _ = check(monkeypatch, capsys, cfg, tmp_path / "data")
    assert code in (0, None)
    assert "mode: alert" in out
    assert "target dinner" in out and "party of 2" in out and "18:00-21:00" in out and "preferred 19:30" in out
    assert "opentable" in out.lower()
    assert "3 upcoming" in out
    assert "target valentines" in out and "1 upcoming" in out and FAR.isoformat() in out
    assert "release: next window" in out and "60 days ahead" in out
    assert "ntfy topic set" in out and "webhook: hooks.slack.com (path hidden)" in out
    assert "extension_id: set" in out
    assert "WARNING" not in out
    assert not (tmp_path / "data").exists()  # the ledger is only read


def test_webhook_with_backslashes_is_refused_without_its_secret(tmp_path, monkeypatch, capsys, no_network):
    cfg = write(tmp_path, GOOD.replace(HOOK, HOOK.replace("/", "\\").replace("https:\\\\", "https://")))
    code, out, err = check(monkeypatch, capsys, cfg, tmp_path / "data")
    assert "settings.webhook_url" in str(code)
    assert "secretpath" not in f"{code}{out}{err}".lower()


def test_secrets_are_never_printed(tmp_path, monkeypatch, capsys, no_network):
    cfg = write(tmp_path, GOOD)
    monkeypatch.setenv("NTFY_TOPIC", "env-topic-secret")
    code, out, err = check(monkeypatch, capsys, cfg, tmp_path)
    assert code in (0, None)
    for secret in (TOPIC, TOKEN, "SECRETPATH", "/services/", "env-topic-secret", "abcdefghijklmnop"):
        assert secret not in out + err


def test_invalid_config_exits_1_with_the_load_config_message(tmp_path, monkeypatch, capsys, no_network):
    bad = write(tmp_path, GOOD.replace("party_size: 2", "party_size: 0"), "bad.yaml")
    with pytest.raises(SystemExit) as e:
        monkeypatch.setattr(sys, "argv", ["tablewatch", "check", "--config", str(bad)])
        cli.main()
    assert isinstance(e.value.code, str)  # -> exit 1 with the message, like plan/serve
    assert e.value.code == f"tablewatch: {bad}: target 'dinner': party_size must be at least 1, got 0"
    with pytest.raises(SystemExit, match="config file .*missing.yaml.* not found"):
        monkeypatch.setattr(sys, "argv", ["tablewatch", "check", "--config", str(tmp_path / "missing.yaml")])
        cli.main()


def test_book_mode_warns_loudly(tmp_path, monkeypatch, capsys, no_network):
    cfg = write(tmp_path, GOOD.replace("mode: alert", "mode: book"))
    code, out, _ = check(monkeypatch, capsys, cfg, tmp_path)
    assert code in (0, None)  # valid; just loud
    assert "mode: BOOK" in out and "REAL" in out
    code, _, _ = check(monkeypatch, capsys, cfg, tmp_path, "--strict")
    assert code == 1


def test_likely_mistakes_are_warnings_and_strict_fails(tmp_path, monkeypatch, capsys, no_network):
    text = f"""\
settings: {{timezone: America/Toronto, mode: rehearse}}
targets:
  - name: old
    url: https://www.opentable.com/r/example
    party_size: 2
    dates: ["{PAST}"]
  - name: done
    url: https://www.opentable.com/r/example-2
    party_size: 2
    next_days: 2
"""
    cfg = write(tmp_path, text)
    data = tmp_path / "data"
    data.mkdir()
    (data / "booked.json").write_text(json.dumps({"done": {"slot": "2026-02-14T19:00"},
                                                  "renamed": {"slot": "2026-02-14T19:00"}}))
    before = (data / "booked.json").read_text()
    code, out, _ = check(monkeypatch, capsys, cfg, data)
    assert code in (0, None)  # valid, so exit 0 without --strict
    assert "target done" in out and "already booked: 2026-02-14T19:00" in out
    warnings = out[out.index("WARNING"):]
    assert "'old'" in warnings and "in the past" in warnings and str(PAST) in warnings
    assert "notification" in warnings  # no ntfy/webhook
    assert "extension_id" in warnings
    assert "'renamed'" in warnings  # ledger entry matching no target
    code, out2, _ = check(monkeypatch, capsys, cfg, data, "--strict")
    assert code == 1 and "WARNING" in out2
    assert (data / "booked.json").read_text() == before


RELEASE = """\
settings: {{timezone: America/Toronto}}
targets:
  - name: rel
    url: https://www.opentable.com/r/example
    party_size: 2
    release: {{days_ahead: 60, at: "09:00"}}
    {dates}
"""


@pytest.mark.parametrize("dates, reason", [
    (f'dates: ["{PAST}"]', f"in the past (last {PAST})"),
    (f'date_range: {{start: "{PAST - timedelta(days=3)}", end: "{PAST}"}}', f"in the past (last {PAST})"),
    (f'dates: ["{FAR}"]\n    weekdays: [{(FAR + timedelta(days=1)).strftime("%a").lower()}]', "no upcoming dates"),
])
def test_release_with_no_date_left_warns(tmp_path, monkeypatch, capsys, caplog, no_network, dates, reason):
    # The dates limit the release too, so once none is left the target never checks anything.
    path = write(tmp_path, RELEASE.format(dates=dates))
    _, out, _ = check(monkeypatch, capsys, path, tmp_path)
    assert "skipped, that day is excluded by weekdays / dates" in out
    warning = next(line for line in out.splitlines() if line.startswith("  - target 'rel'"))
    assert reason in warning and "it checks nothing" in warning
    log = startup_log(caplog, path, tmp_path)
    assert "dates=NONE" in log and "release only" not in log and "this window is skipped" in log


@pytest.mark.parametrize("dates, shown", [("", "none (release only)"), (f'dates: ["{FAR}"]', FAR.isoformat())])
def test_release_that_still_checks_something_does_not_warn(tmp_path, monkeypatch, capsys, caplog, no_network,
                                                            dates, shown):
    path = write(tmp_path, RELEASE.format(dates=dates))
    _, out, _ = check(monkeypatch, capsys, path, tmp_path)
    assert "it checks nothing" not in out
    assert ("skipped" in out) == bool(dates)  # FAR doesn't open in the next window
    log = startup_log(caplog, path, tmp_path)
    assert shown in log and "NONE" not in log and ("this window is skipped" in log) == bool(dates)


def startup_log(caplog, path, data):
    caplog.set_level("INFO")
    cfg = load_config(path)
    server_mod._log_startup(cfg, BookedStore(data / "booked.json"), "127.0.0.1", 8765)
    return caplog.text


def test_all_targets_booked_warns(tmp_path, monkeypatch, capsys, no_network):
    cfg = write(tmp_path, GOOD)
    (tmp_path / "booked.json").write_text(json.dumps({"dinner": {"slot": "x"}, "valentines": {"slot": "y"}}))
    code, out, _ = check(monkeypatch, capsys, cfg, tmp_path, "--strict")
    assert code == 1 and "every target is already booked" in out


def test_corrupt_ledger_exits_with_a_readable_error(tmp_path, monkeypatch, capsys, no_network):
    cfg = write(tmp_path, GOOD)
    (tmp_path / "booked.json").write_text("{oops")
    code, out, _ = check(monkeypatch, capsys, cfg, tmp_path)
    assert isinstance(code, str) and "is not valid JSON" in code


def test_shipped_test_config_checks_as_a_real_process(tmp_path):
    env = {k: v for k, v in os.environ.items() if k not in ("TABLEWATCH_MODE", "NTFY_TOPIC", "NTFY_TOKEN")}
    r = subprocess.run([sys.executable, "-m", "tablewatch", "check", "--config", "config.test.yaml",
                        "--data-dir", str(tmp_path)], cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    assert "target rehearsal-keg-esplanade" in r.stdout and "mode: rehearse" in r.stdout
    assert list(tmp_path.iterdir()) == []
    bad = tmp_path / "bad.yaml"
    bad.write_text("settings: {poll_interval_seconds: 5}\n")
    r = subprocess.run([sys.executable, "-m", "tablewatch", "check", "--config", str(bad)],
                       cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
    assert r.returncode == 1 and "poll_interval_seconds < 30" in r.stderr
    r = subprocess.run([sys.executable, "-m", "tablewatch", "check", "--bogus"],
                       cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
    assert r.returncode == 2


def test_version(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["tablewatch", "--version"])
    with pytest.raises(SystemExit) as e:
        cli.main()
    assert e.value.code == 0
    out = capsys.readouterr().out
    assert out.startswith("tablewatch ") and out.split()[1][0].isdigit()


@pytest.mark.parametrize("old, new", [
    (HOOK, r'"https://hooks.slack.com\services\T000\SECRETPATH"'),  # \s is not an escape in double quotes
    (HOOK, '"https://hooks.slack.com/SECRETPATH'),
    (TOKEN, '"SECRETPATH"x'),
    (TOKEN, "@SECRETPATH"),
    (TOKEN, "%SECRETPATH"),
    (TOKEN, "SECRETPATH: y"),
    (TOKEN, "!SECRETPATH"),
    (TOKEN, "!SECRETPATH!x y"),
    (TOKEN, "*SECRETPATH"),
])
def test_yaml_syntax_error_gives_the_line_but_not_its_text(tmp_path, monkeypatch, capsys, no_network, old, new):
    code, out, err = check(monkeypatch, capsys, write(tmp_path, GOOD.replace(old, new)), tmp_path / "data")
    assert "invalid YAML at line " in str(code)
    assert "secretpath" not in f"{code}{out}{err}".lower()
