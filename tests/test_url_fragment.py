"""Target URLs: ?query and #fragment are stripped so page_url and origins are correct."""
from urllib.parse import parse_qs, urlsplit

import pytest

from tablewatch.config import load_config
from tablewatch.sites import base_url

BASE = "https://www.opentable.com/r/x"


def _targets(tmp_path, *urls):
    items = ", ".join(f"{{name: t{i}, url: '{u}', party_size: 2, next_days: 1}}" for i, u in enumerate(urls))
    p = tmp_path / "c.yaml"
    p.write_text(f"targets: [{items}]\n")
    return load_config(p).targets


@pytest.mark.parametrize("raw", [
    BASE,                            # no fragment/query: unchanged
    BASE + "#menu",                  # fragment only
    BASE + "?covers=4",              # query only
    BASE + "?covers=4#menu",         # both
    BASE + "#frag?with=question",    # fragment containing '?'
    BASE + "?a=b#c",                 # '#' ends the query
    BASE + "?a=b%23c#d",             # encoded '#' inside query
    BASE + "#",                      # empty fragment
    BASE + "?",                      # empty query
])
def test_config_strips_query_and_fragment(tmp_path, raw):
    (t,) = _targets(tmp_path, raw)
    assert t.url == BASE
    assert base_url(raw) == BASE


def test_trailing_slash_is_kept_and_fragment_stripped(tmp_path):
    for raw in (BASE + "/", BASE + "/#menu", BASE + "/?a=1#b"):
        (t,) = _targets(tmp_path, raw)
        assert t.url == BASE + "/"


def test_uppercase_scheme_and_host(tmp_path):
    (t,) = _targets(tmp_path, "HTTPS://WWW.OPENTABLE.COM/r/x?covers=4#Menu")
    assert t.url.lower() == BASE
    assert "?" not in t.url and "#" not in t.url
    assert t.url.endswith("/r/x")  # path case untouched


def test_unchanged_when_clean(tmp_path):
    (t,) = _targets(tmp_path, BASE)
    assert t.url == BASE


@pytest.mark.parametrize("raw", [BASE, BASE + "#menu", BASE + "?covers=9#x", BASE + "#a?b=c"])
def test_page_url_has_single_query_and_no_fragment(tmp_path, raw):
    (t,) = _targets(tmp_path, raw)
    page = t.page_url("2026-12-24T19:00")
    parts = urlsplit(page)
    assert parts.fragment == ""
    assert page.count("?") == 1 and "#" not in page
    assert parts.path == "/r/x"
    assert parse_qs(parts.query) == {"covers": ["2"], "dateTime": ["2026-12-24T19:00"]}


def test_page_url_without_date(tmp_path):
    (t,) = _targets(tmp_path, BASE + "?covers=9#x")
    assert t.page_url() == BASE + "?covers=2"


def test_multiple_targets_each_stripped(tmp_path):
    urls = [BASE + "#a", "https://www.opentable.com/r/y?z=1", "https://www.opentable.com/r/w?z=1#q", "https://www.opentable.com/r/v"]
    ts = _targets(tmp_path, *urls)
    assert [t.url for t in ts] == [
        BASE + "", "https://www.opentable.com/r/y", "https://www.opentable.com/r/w", "https://www.opentable.com/r/v"]
    assert all("?" not in t.page_url().split("?", 1)[1] and "#" not in t.page_url() for t in ts)


def test_status_origins_are_bare_origins(tmp_path):
    import json
    import threading
    import urllib.request

    from tablewatch import server as server_mod
    from tablewatch.config import Config, Settings

    ts = _targets(tmp_path, BASE + "#a", "https://www.opentable.com/r/y?z=1#b?c", "HTTPS://WWW.OPENTABLE.COM/r/z#f")
    httpd, _ = server_mod.make_server(Config(Settings(data_dir=tmp_path), ts), "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{httpd.server_address[1]}/status", headers={"X-Tablewatch": "1"})
        origins = json.loads(urllib.request.urlopen(req).read())["origins"]
    finally:
        httpd.shutdown()
        httpd.server_close()
    assert {o.lower() for o in origins} == {"https://www.opentable.com"}
    assert all("#" not in o and "?" not in o and o.count("/") == 2 for o in origins)
