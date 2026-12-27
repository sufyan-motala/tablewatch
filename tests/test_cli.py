"""The `tablewatch` CLI: plan, notify-test, argument/env handling. No network: notify is replaced."""
import json
import os
import sys
from datetime import datetime

import pytest

from tablewatch import __main__ as cli
from tablewatch import server as server_mod
from tablewatch.store import BookedStore

CONFIG = """\
settings:
  timezone: America/Toronto
  data_dir: /nonexistent/tablewatch-data
targets:
  - name: a
    url: https://www.opentable.com/r/x
    party_size: 2
    next_days: 2
    earliest: "18:00"
    latest: "21:00"
  - name: b
    url: https://www.opentable.ca/r/y
    party_size: 4
    next_days: 1
    earliest: "17:00"
    latest: "19:00"
"""


@pytest.fixture
def config(tmp_path, monkeypatch):
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    monkeypatch.delenv("TABLEWATCH_CONFIG", raising=False)
    monkeypatch.delenv("NTFY_TOPIC", raising=False)
    monkeypatch.delenv("NTFY_TOKEN", raising=False)
    p = tmp_path / "config.yaml"
    p.write_text(CONFIG)
    return p


def run(monkeypatch, *argv):
    monkeypatch.setattr(sys, "argv", ["tablewatch", *argv])
    cli.main()


@pytest.fixture
def sent(monkeypatch):
    """Every alert the CLI would send, by title, from both the CLI and the event handler."""
    alerts = []
    monkeypatch.setattr(cli, "notify", lambda s, a: alerts.append(a))
    monkeypatch.setattr(server_mod, "notify", lambda s, a: alerts.append(a))
    return alerts


def test_plan_prints_the_round_as_json(config, tmp_path, monkeypatch, capsys):
    run(monkeypatch, "plan", "--config", str(config), "--data-dir", str(tmp_path / "data"))
    plan = json.loads(capsys.readouterr().out)
    assert plan["mode"] == "rehearse"
    assert [(c["target"], c["party_size"]) for c in plan["checks"]] == [("a", 2), ("a", 2), ("b", 4)]
    assert plan["checks"][2]["url"].startswith("https://www.opentable.ca/r/y?covers=4&dateTime=")
    assert not (tmp_path / "data").exists()  # plan only reads the ledger


def test_plan_skips_targets_in_the_data_dir_ledger(config, tmp_path, monkeypatch, capsys):
    BookedStore(tmp_path / "data" / "booked.json").add("a", datetime(2026, 12, 24, 19))
    run(monkeypatch, "plan", "--config", str(config), "--data-dir", str(tmp_path / "data"))
    assert {c["target"] for c in json.loads(capsys.readouterr().out)["checks"]} == {"b"}


def test_config_path_from_env(config, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("TABLEWATCH_CONFIG", str(config))  # what the Docker image sets
    monkeypatch.setenv("TABLEWATCH_MODE", "alert")
    run(monkeypatch, "plan", "--data-dir", str(tmp_path))
    assert json.loads(capsys.readouterr().out)["mode"] == "alert"


def test_shipped_test_config_plans(monkeypatch, tmp_path, capsys):
    """The AGENTS.md command: `tablewatch plan --config config.test.yaml --data-dir ...`."""
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    run(monkeypatch, "plan", "--config", "config.test.yaml", "--data-dir", str(tmp_path))
    plan = json.loads(capsys.readouterr().out)
    assert plan["mode"] == "rehearse" and len(plan["checks"]) == 3  # next_days: 3
    assert {c["target"] for c in plan["checks"]} == {"rehearsal-keg-esplanade"}


def test_help_lists_the_commands(monkeypatch, capsys):
    with pytest.raises(SystemExit) as e:
        run(monkeypatch, "--help")
    assert e.value.code == 0
    out = capsys.readouterr().out
    assert all(cmd in out for cmd in ("serve", "plan", "notify-test"))
    with pytest.raises(SystemExit):
        run(monkeypatch)  # a command is required


def test_serve_passes_host_and_port(config, tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(cli, "serve", lambda cfg, host, port: calls.append((cfg.settings.data_dir, host, port)))
    run(monkeypatch, "serve", "--config", str(config), "--data-dir", str(tmp_path))
    run(monkeypatch, "serve", "--config", str(config), "--host", "0.0.0.0", "--port", "9999")
    assert calls[0] == (tmp_path, "127.0.0.1", 8765)  # the extension's hard-coded server address
    assert calls[1][1:] == ("0.0.0.0", 9999)
    assert str(calls[1][0]) == "/nonexistent/tablewatch-data"  # settings.data_dir without --data-dir


def test_notify_test_needs_a_destination(config, monkeypatch, sent):
    with pytest.raises(SystemExit, match="no ntfy_topic or webhook_url"):
        run(monkeypatch, "notify-test", "--config", str(config))
    assert sent == []


def test_notify_test_sends_one_alert(config, monkeypatch, sent, capsys):
    monkeypatch.setenv("NTFY_TOPIC", "test-topic")
    run(monkeypatch, "notify-test", "--config", str(config))
    assert [a.title for a in sent] == ["tablewatch test"]
    assert "sent" in capsys.readouterr().out


def test_notify_test_all_previews_every_alert_without_side_effects(config, tmp_path, monkeypatch, sent):
    monkeypatch.setenv("NTFY_TOPIC", "test-topic")
    run(monkeypatch, "notify-test", "--all", "--config", str(config), "--data-dir", str(tmp_path))
    titles = [a.title for a in sent]
    assert titles == [
        "tablewatch test", "Opening at a", "Book a manually!", "Table open at a", "Booked a!",
        "Sign in to OpenTable!", "tablewatch signed in", "tablewatch blocked: cleared data",
        "tablewatch still blocked!", "tablewatch unblocked", "tablewatch stopped checking",
        "tablewatch cleared data & restarted", "tablewatch didn't restart!", "tablewatch running again",
        "tablewatch stopped checking", "tablewatch can't restart itself!",
    ]
    assert not (tmp_path / "booked.json").exists()  # the "Booked" preview used a scratch ledger


def test_config_mistakes_exit_with_a_readable_message(tmp_path, monkeypatch):
    with pytest.raises(SystemExit, match="config file .*missing.yaml.* not found") as e:
        run(monkeypatch, "plan", "--config", str(tmp_path / "missing.yaml"))
    assert isinstance(e.value.code, str)  # a message for the user, not a traceback
    bad = tmp_path / "bad.yaml"
    bad.write_text("settings: {poll_interval_seconds: 5}\ntargets: [{name: a, url: https://www.opentable.com/r/x, party_size: 2, next_days: 1}]\n")
    with pytest.raises(SystemExit, match="bad.yaml: poll_interval_seconds < 30"):
        run(monkeypatch, "plan", "--config", str(bad))
    bad.write_text("targets: [{name: a\n")  # unclosed YAML
    with pytest.raises(SystemExit, match="bad.yaml: "):
        run(monkeypatch, "plan", "--config", str(bad))


def test_notify_test_all_links_come_from_the_site_adapter(config, tmp_path, monkeypatch, sent):
    """The preview links go through sites.py, so they work for any site (and aren't shown twice)."""
    monkeypatch.setenv("NTFY_TOPIC", "test-topic")
    run(monkeypatch, "notify-test", "--all", "--config", str(config), "--data-dir", str(tmp_path))
    opening = next(a for a in sent if a.title == "Table open at a")
    assert opening.click.startswith("https://www.opentable.com/r/x?covers=2&dateTime=")
    assert opening.actions == [("Book this slot", opening.click)]  # no duplicate "Restaurant page"


def test_corrupt_ledger_stops_with_a_readable_error(config, tmp_path, monkeypatch, capsys):
    ledger = tmp_path / "data" / "booked.json"
    ledger.parent.mkdir()
    ledger.write_text('{"a": {"slot": "2026-12-24T19:00"},}')  # trailing comma from a hand edit
    with pytest.raises(SystemExit) as e:
        run(monkeypatch, "plan", "--config", str(config), "--data-dir", str(tmp_path / "data"))
    assert str(e.value).startswith(f"tablewatch: {ledger} is not valid JSON (line 1")
    assert capsys.readouterr().out == ""  # no plan that would re-check (and re-book) target a


@pytest.mark.parametrize("text, why", [
    ("{oops", "is not valid JSON"),
    ('["a"]', "should hold a JSON object"),
    ('"a"', "not a str"),
])
def test_serve_refuses_a_bad_ledger_before_listening(config, tmp_path, monkeypatch, text, why):
    ledger = tmp_path / "data" / "booked.json"
    ledger.parent.mkdir()
    ledger.write_text(text)
    with pytest.raises(SystemExit) as e:
        run(monkeypatch, "serve", "--config", str(config), "--data-dir", str(tmp_path / "data"), "--port", "0")
    assert str(e.value).startswith(f"tablewatch: {ledger} ") and why in str(e.value)
    assert ledger.read_text() == text


def test_plan_with_entries_missing_keys_does_not_crash(config, tmp_path, monkeypatch, capsys):
    ledger = tmp_path / "data" / "booked.json"
    ledger.parent.mkdir()
    ledger.write_text('{"a": {}, "b": "yes"}')  # hand-edited: no slot keys
    run(monkeypatch, "plan", "--config", str(config), "--data-dir", str(tmp_path / "data"))
    plan = json.loads(capsys.readouterr().out)  # both targets count as booked
    assert plan["checks"] == []


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="root can write anywhere")
def test_serve_refuses_to_start_with_an_unwritable_data_dir(config, tmp_path, monkeypatch):
    # e.g. ./data owned by root (an older image) while the container runs as uid 1000: a booking would
    # go through but never reach booked.json, so the target could be booked again. Fail at startup.
    data = tmp_path / "data"
    data.mkdir()
    data.chmod(0o500)
    try:
        with pytest.raises(SystemExit, match=r"can't write to .*data.*TABLEWATCH_UID") as e:
            run(monkeypatch, "serve", "--config", str(config), "--data-dir", str(data), "--port", "0")
        assert isinstance(e.value.code, str)  # a message, not a traceback
        assert list(data.iterdir()) == []  # no probe file left behind
    finally:
        data.chmod(0o700)


def test_serve_writability_check_leaves_no_probe_behind(tmp_path):
    store = BookedStore(tmp_path / "new" / "booked.json")
    store.check_writable()  # creates the directory, like add() would
    assert list((tmp_path / "new").iterdir()) == []


@pytest.mark.parametrize("cmd", ["check", "plan", "serve", "notify-test"])
def test_a_config_path_that_is_a_directory_gets_a_hint_not_a_traceback(cmd, tmp_path, monkeypatch):
    # Docker creates an empty directory for a mounted ./config.yaml that doesn't exist yet
    path = tmp_path / "config.yaml"
    path.mkdir()
    with pytest.raises(SystemExit) as e:
        run(monkeypatch, cmd, "--config", str(path))
    assert str(path) in str(e.value.code)
    assert "is a directory" in str(e.value.code)
    assert "cp config.example.yaml config.yaml" in str(e.value.code)


def test_an_unreadable_config_gets_a_message_not_a_traceback(config, monkeypatch):
    def denied(path):
        raise PermissionError(13, "Permission denied", str(path))

    monkeypatch.setattr(cli, "load_config", denied)  # chmod wouldn't stop a test run as root
    with pytest.raises(SystemExit) as e:
        run(monkeypatch, "check", "--config", str(config))
    assert e.value.code == f"tablewatch: can't read config file {str(config)!r}: Permission denied"
