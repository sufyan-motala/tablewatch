"""The page text kept after an unconfirmed booking click: a few small private files, and nothing else."""
import json
import logging
import stat
import threading
import urllib.error
import urllib.request

import pytest

from tablewatch import server as server_mod
from tablewatch import store as store_mod
from tablewatch.config import Config, Settings, _parse_target
from tablewatch.store import PageTextStore

SECRET = "Sorry, Jane Doe +1 555 0100, that table is gone"


@pytest.fixture
def srv(tmp_path, monkeypatch):
    sent = []
    monkeypatch.setattr(server_mod, "notify", lambda s, alert: sent.append(alert))
    t = _parse_target({"name": "a", "url": "https://www.opentable.com/r/x", "party_size": 2, "next_days": 1})
    httpd, events = server_mod.make_server(Config(Settings(data_dir=tmp_path), [t]), "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield httpd.server_address[1], events, sent
    httpd.shutdown()
    httpd.server_close()


def _request(port, path, body=None, headers=None):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", None if body is None else json.dumps(body).encode(),
                                 headers={"X-Tablewatch": "1"} if headers is None else headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def _files(tmp_path):
    return sorted((tmp_path / "page-text").glob("*"))


def test_saved_privately_and_told_to_nobody(srv, tmp_path, caplog):
    port, events, sent = srv
    caplog.set_level(logging.DEBUG)
    assert _request(port, "/page-text", {"text": SECRET})[0] == 200
    [f] = _files(tmp_path)
    assert f.read_text() == SECRET
    assert stat.S_IMODE(f.stat().st_mode) == 0o600
    assert stat.S_IMODE(f.parent.stat().st_mode) == 0o700
    assert sent == [] and SECRET not in caplog.text
    assert SECRET not in _request(port, "/status")[1]
    assert events.last_seen is None and events.last_event is None  # not a sign of life either


def test_needs_the_same_authorization_as_events(srv, tmp_path):
    assert _request(srv[0], "/page-text", {"text": SECRET}, headers={})[0] == 403
    assert _files(tmp_path) == []


@pytest.mark.parametrize("body", [{}, {"text": None}, {"text": 5}, {"text": ["x"]}, {"text": ""}])
def test_no_text_is_400_and_saves_nothing(srv, tmp_path, body):
    assert _request(srv[0], "/page-text", body)[0] == 400
    assert _files(tmp_path) == []


def test_nothing_from_the_browser_reaches_the_path(srv, tmp_path):
    _request(srv[0], "/page-text", {"text": "../../evil", "target": "../../evil", "name": "/etc/evil"})
    [f] = _files(tmp_path)
    assert "evil" not in f.name
    assert not list(tmp_path.rglob("*evil*"))


def test_a_failed_save_is_survived_and_logged_without_the_text(srv, tmp_path, caplog):
    port, _, sent = srv
    (tmp_path / "page-text").write_text("in the way")
    assert _request(port, "/page-text", {"text": SECRET})[0] == 200
    assert "page text" in caplog.text and SECRET not in caplog.text
    assert sent == []
    assert _request(port, "/event", {"type": "failed", "unknown": True, "target": "a", "slot": "2099-01-02T19:00",
                                     "message": "m"})[0] == 200
    assert len(sent) == 1


def test_size_is_capped_in_bytes_and_odd_characters_are_survived(tmp_path):
    s = PageTextStore(tmp_path / "page-text")
    s.save("\ud800" + "é" * store_mod.PAGE_TEXT_BYTES)
    [f] = _files(tmp_path)
    assert 0 < f.stat().st_size <= store_mod.PAGE_TEXT_BYTES
    f.read_text(encoding="utf-8")  # not cut in the middle of a character


def test_only_the_newest_few_are_kept_and_other_files_left_alone(tmp_path):
    s = PageTextStore(tmp_path / "page-text")
    s.save("0")
    mine = tmp_path / "page-text" / "notes.txt"
    mine.write_text("the owner's")
    for i in range(1, store_mod.PAGE_TEXT_FILES + 3):
        s.save(str(i))
    kept = [f.read_text() for f in _files(tmp_path) if f != mine]
    assert kept == [str(i) for i in range(3, store_mod.PAGE_TEXT_FILES + 3)]
    assert mine.exists()


def test_old_files_that_cannot_be_removed_stop_new_ones(tmp_path, monkeypatch):
    s = PageTextStore(tmp_path / "page-text")
    for i in range(store_mod.PAGE_TEXT_FILES):
        s.save(str(i))

    def refuse(self, missing_ok=False):
        raise PermissionError("no")
    monkeypatch.setattr(store_mod.Path, "unlink", refuse)
    s.save("one more")
    assert len(_files(tmp_path)) == store_mod.PAGE_TEXT_FILES


def test_a_write_that_fails_leaves_no_empty_file(tmp_path, monkeypatch):
    def full(*a, **k):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(store_mod.os, "fdopen", full)
    PageTextStore(tmp_path / "page-text").save("x")
    assert _files(tmp_path) == []
