"""Config loading: values people actually type in YAML, and readable errors for mistakes."""
from datetime import date, time

import pytest

from tablewatch.config import load_config

TARGET = "{name: a, url: https://www.opentable.com/r/x, party_size: 2"


def _load(tmp_path, text):
    p = tmp_path / "c.yaml"
    p.write_text(text)
    return load_config(p)


def _one(tmp_path, extra, settings=""):
    return _load(tmp_path, f"settings: {{{settings}}}\ntargets: [{TARGET}, {extra}}}]\n").targets[0]


def test_example_and_test_configs_load(monkeypatch):
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    for path in ("config.example.yaml", "config.test.yaml"):
        cfg = load_config(path)
        assert cfg.settings.mode == "rehearse"  # the shipped configs never book
        assert cfg.targets


def test_default_mode_is_rehearse(tmp_path, monkeypatch):
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    assert _load(tmp_path, f"targets: [{TARGET}, next_days: 1}}]\n").settings.mode == "rehearse"


def test_single_values_are_accepted_where_lists_are_expected(tmp_path):
    t = _one(tmp_path, "next_days: 1, seating: Bar, weekdays: fri, dates: 2026-12-24")
    assert t.seating == ["bar"]  # not ["b", "a", "r"]
    assert t.weekdays == {4}
    assert t.dates == [date(2026, 12, 24)]


def test_weekdays_take_full_names_and_any_start_of_them(tmp_path):
    t = _one(tmp_path, "next_days: 7, weekdays: [Monday, TUES, wed, thurs, ' Sunday ']")
    assert t.weekdays == {0, 1, 2, 3, 6}


def test_blank_weekdays_and_seating_mean_the_defaults(tmp_path):
    # `weekdays:` / `seating:` left blank are YAML null: any day and the default seating, not "no day" /
    # "no seating" (which silently checked nothing / failed every seating page).
    t = _one(tmp_path, "next_days: 7, weekdays: null, seating: null")
    assert t.weekdays is None and t.seating == ["standard"]
    assert len(t.resolve_dates(date(2026, 12, 18))) == 7
    assert _one(tmp_path, "next_days: 1, seating: [' Bar ', any]").seating == ["bar", "any"]  # matched as a substring


def test_preferred_on_the_window_edges_is_fine(tmp_path):
    for pref in ("18:00", "21:00"):
        _one(tmp_path, f"next_days: 1, earliest: '18:00', latest: '21:00', preferred: '{pref}'")
    assert _one(tmp_path, "release: {days_ahead: 0, at: '09:00', delay_seconds: 0}").release.days_ahead == 0


def test_preferred_defaults_to_the_middle_quarter_hour(tmp_path):
    assert _one(tmp_path, "next_days: 1, earliest: '18:00', latest: '21:30'").preferred == time(19, 45)


@pytest.mark.parametrize("extra, match", [
    ("next_days: 1, party_size: 0", "party_size"),
    ("next_days: -1", "next_days"),
    ("date_range: {start: 2026-12-20, end: 2026-12-01}", "date_range"),
    ("date_range: {start: 2026-12-01}", "date_range"),
    ("dates: ['24/12/2026']", "bad date"),
    ("next_days: 1, earliest: '22:00', latest: '18:00'", "earliest is after latest"),
    ("release: {days_ahead: 60, at: '09:00', retry_seconds: 5}", "retry_seconds"),
    ("release: {at: '09:00'}", "days_ahead"),
    ("next_days: 1, earliest: '18:00', latest: '21:00', preferred: '17:30'", "preferred 17:30 is outside"),
    ("next_days: 1, earliest: '18:00', latest: '21:00', preferred: '21:15'", "preferred 21:15 is outside"),
    ("release: {days_ahead: -1, at: '09:00'}", "days_ahead can't be negative"),
    ("release: {days_ahead: 60, at: '09:00', delay_seconds: -5}", "delay_seconds can't be negative"),
    # a day or more skips open windows; a huge one overflows every plan
    ("release: {days_ahead: 60, at: '09:00', delay_seconds: 172800}", "delay_seconds can't be more than 3600"),
    ("release: {days_ahead: 60, at: '09:00', delay_seconds: 1000000000000}", "delay_seconds can't be more"),
])
def test_bad_target_values_are_readable(tmp_path, extra, match):
    with pytest.raises(ValueError, match=match):
        _one(tmp_path, extra)


def test_release_delay_boundary(tmp_path):
    assert _one(tmp_path, "release: {days_ahead: 60, at: '09:00', delay_seconds: 3600}").release.delay_seconds == 3600
    with pytest.raises(ValueError, match="delay_seconds can't be more than 3600"):
        _one(tmp_path, "release: {days_ahead: 60, at: '09:00', delay_seconds: 3601}")


@pytest.mark.parametrize("target, match", [
    ("{url: https://www.opentable.com/r/x, party_size: 2, next_days: 1}", "missing 'name'"),
    ("{name: a, party_size: 2, next_days: 1}", "missing 'url'"),
    ("{name: a, url: https://www.opentable.com/r/x, next_days: 1}", "missing 'party_size'"),
])
def test_missing_target_keys_name_the_key(tmp_path, target, match):
    with pytest.raises(ValueError, match=match):
        _load(tmp_path, f"targets: [{target}]\n")


@pytest.mark.parametrize("settings, match", [
    ("timezone: Mars/Olympus", "timezone"),
    ("jitter_seconds: -5", "jitter_seconds"),
    ("poll_interval_seconds: 10", "poll_interval_seconds"),
    ("mode: yolo", "settings.mode"),
])
def test_bad_settings_are_readable(tmp_path, settings, match, monkeypatch):
    monkeypatch.delenv("TABLEWATCH_MODE", raising=False)
    with pytest.raises(ValueError, match=match):
        _one(tmp_path, "next_days: 1", settings)


def test_a_timezone_that_is_a_tzdata_directory_is_unknown(tmp_path, monkeypatch):
    def zone_info(key):  # what older Pythons (3.13.5) raise; newer ones raise ZoneInfoNotFoundError
        raise IsADirectoryError(21, "Is a directory", key)

    monkeypatch.setattr("tablewatch.config.ZoneInfo", zone_info)
    with pytest.raises(ValueError, match="unknown timezone 'America'"):
        _one(tmp_path, "next_days: 1", "timezone: America")


@pytest.mark.parametrize("settings, match", [
    ("ntfy_server: ntfy.sh", "settings.ntfy_server"),
    ("ntfy_server: 'ftp://ntfy.sh'", "settings.ntfy_server"),
    ("ntfy_server: 'https://'", "settings.ntfy_server"),
    ("webhook_url: hooks.example.com/x", "settings.webhook_url"),
    ("webhook_url: 'file:///etc/passwd'", "settings.webhook_url"),
])
def test_notification_urls_need_an_http_scheme(tmp_path, settings, match):
    with pytest.raises(ValueError, match=match):
        _one(tmp_path, "next_days: 1", settings)


@pytest.mark.parametrize("name", ["webhook_url", "ntfy_server"])
@pytest.mark.parametrize("url", [
    "hooks.slack.com/services/T000/FAKETOKEN",  # no scheme
    r"https://hooks.slack.com\services\T000\FAKETOKEN",  # no "/": all of it parses as the host
    r"https:\\hooks.slack.com\services\T000\FAKETOKEN",
    "https://hooks.slack.com services T000 FAKETOKEN",
    "https://hooks.slack.com:services:FAKETOKEN",  # urllib: "Port could not be cast ... as 'services:...'"
    "https://[hooks.slack.com/services/T000/FAKETOKEN",
    "https://hooks.slack.com\u2100FAKETOKEN/services",  # urllib: "netloc '...' contains invalid characters"
])
def test_bad_notification_url_is_refused_without_showing_it(tmp_path, name, url):
    with pytest.raises(ValueError, match=f"settings.{name}: expected an http") as e:
        _one(tmp_path, "next_days: 1", f"{name}: '{url}'")
    for part in ("slack", "services", "T000", "FAKETOKEN"):
        assert part.lower() not in str(e.value).lower()


@pytest.mark.parametrize("name", ["webhook_url", "ntfy_server", "ntfy_topic", "ntfy_token"])
def test_secret_setting_of_the_wrong_type_is_not_shown(tmp_path, name):
    with pytest.raises(ValueError, match=f"settings.{name}: expected text") as e:
        _one(tmp_path, "next_days: 1", f"{name}: ['https://hooks.slack.com/FAKETOKEN']")
    assert "FAKETOKEN" not in str(e.value)


def test_settings_that_are_not_a_mapping_are_not_shown(tmp_path):
    with pytest.raises(ValueError, match="settings: expected a mapping") as e:
        _load(tmp_path, "settings: webhook_url:https://hooks.slack.com/FAKETOKEN\ntargets: []\n")
    assert "FAKETOKEN" not in str(e.value)


@pytest.mark.parametrize("name", ["webhook_url", "ntfy_server"])
@pytest.mark.parametrize("userinfo", ["FAKEUSER:FAKEPASS", "FAKEUSER", ":FAKEPASS", "FAKEUSER:FAKE@PASS", ""])
def test_notification_url_with_a_login_is_refused_without_showing_it(tmp_path, name, userinfo):
    # urllib takes "user:password@host" as the host name, so every alert failed
    with pytest.raises(ValueError, match=f"settings.{name}: .*user:password@") as e:
        _one(tmp_path, "next_days: 1", f"{name}: 'https://{userinfo}@ntfy.example.com/x'")
    for part in ("FAKE", "PASS", "ntfy.example.com"):
        assert part not in str(e.value)


def test_at_sign_after_the_host_is_not_a_login(tmp_path):
    url = "https://hooks.example.com/@me?to=a@b.example"
    cfg = _load(tmp_path, f"settings: {{webhook_url: '{url}'}}\ntargets: [{TARGET}, next_days: 1}}]\n")
    assert cfg.settings.webhook_url == url


@pytest.mark.parametrize("name", ["ntfy_token", "webhook_url"])
@pytest.mark.parametrize("value", [
    "!!int tk_FAKETOKEN", "!!int 0btk_FAKETOKEN", "!!float tk_FAKETOKEN",  # ValueError quoting the value
    "!!bool tk_FAKETOKEN",  # KeyError
    "!!timestamp tk_FAKETOKEN",  # AttributeError
    "!!int ''", "!!float ''",  # IndexError
])
def test_value_that_does_not_fit_its_type_tag_is_not_shown(tmp_path, name, value):
    with pytest.raises(ValueError, match="invalid value in YAML") as e:
        _load(tmp_path, f"settings:\n  {name}: {value}\ntargets: [{TARGET}, next_days: 1}}]\n")
    assert "faketoken" not in str(e.value).lower()
    assert e.value.__suppress_context__  # nor by a traceback, through the original error


@pytest.mark.parametrize("url", ["http://ntfy_server:8080", "http://192.168.1.5:8080/x", "http://[::1]:8080/x",
                                 "http://[fe80::1%eth0]/x", "https://b\u00fccher.example/x"])
def test_unusual_but_valid_notification_hosts_are_accepted(tmp_path, url):
    cfg = _load(tmp_path, f"settings: {{webhook_url: '{url}'}}\ntargets: [{TARGET}, next_days: 1}}]\n")
    assert cfg.settings.webhook_url == url


def test_notification_urls_accept_http_and_https(tmp_path):
    cfg = _load(tmp_path, f"settings: {{ntfy_server: 'http://ntfy.lan:8080', webhook_url: 'https://hooks.example.com/x'}}\n"
                          f"targets: [{TARGET}, next_days: 1}}]\n")
    assert cfg.settings.ntfy_server == "http://ntfy.lan:8080"
    assert cfg.settings.webhook_url == "https://hooks.example.com/x"


@pytest.mark.parametrize("ntfy, webhook", [("null", "null"), ("''", "''"), ("'  '", "'  '")])
def test_empty_notification_urls_mean_default_and_off(tmp_path, ntfy, webhook):
    cfg = _load(tmp_path, f"settings: {{ntfy_server: {ntfy}, webhook_url: {webhook}}}\ntargets: [{TARGET}, next_days: 1}}]\n")
    assert cfg.settings.ntfy_server == "https://ntfy.sh"
    assert cfg.settings.webhook_url is None


def test_notification_urls_are_stored_stripped(tmp_path):
    cfg = _load(tmp_path, f"settings: {{ntfy_server: ' https://ntfy.example.com/ '}}\ntargets: [{TARGET}, next_days: 1}}]\n")
    assert cfg.settings.ntfy_server == "https://ntfy.example.com/"


def test_duplicate_names_and_no_targets(tmp_path):
    with pytest.raises(ValueError, match="unique"):
        _load(tmp_path, f"targets: [{TARGET}, next_days: 1}}, {TARGET}, next_days: 2}}]\n")
    with pytest.raises(ValueError, match="no targets"):
        _load(tmp_path, "settings: {}\n")


def test_env_overrides_for_topic_and_token(tmp_path, monkeypatch):
    monkeypatch.setenv("NTFY_TOPIC", "env-topic")
    monkeypatch.setenv("NTFY_TOKEN", "env-token")
    cfg = _load(tmp_path, f"settings: {{ntfy_topic: file-topic}}\ntargets: [{TARGET}, next_days: 1}}]\n")
    assert (cfg.settings.ntfy_topic, cfg.settings.ntfy_token) == ("env-topic", "env-token")


@pytest.mark.parametrize("url", [
    "https://www.opentable.com/r/x",
    "https://www.opentable.com/r/x?covers=2&dateTime=2026-12-24T19%3A30",
    "https://www.opentable.com/r/x#menu",
    "https://www.opentable.com/r/x?covers=2#menu",
    "https://www.opentable.com/r/x#menu?covers=2",
])
def test_target_url_drops_query_and_fragment(tmp_path, url):
    text = f"targets: [{{name: a, url: '{url}', party_size: 2, next_days: 1}}]\n"
    assert _load(tmp_path, text).targets[0].url == "https://www.opentable.com/r/x"
