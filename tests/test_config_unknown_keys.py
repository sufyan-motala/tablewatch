"""A misspelt key is refused, not ignored: ignoring it could book a day or time nobody asked for."""
from pathlib import Path

import pytest

from tablewatch.config import load_config

BASE = 'name: a, url: "https://www.opentable.com/r/x", party_size: 2, next_days: 1'
RELEASE = "days_ahead: 7, at: '09:00'"


def _load(tmp_path, text):
    path = tmp_path / "c.yaml"
    path.write_text(text)
    return load_config(path)


@pytest.mark.parametrize("text, message", [
    (f"targets: [{{{BASE}, weekday: [fri]}}]", "target 'a': unknown key 'weekday', did you mean 'weekdays'?"),
    (f"targets: [{{{BASE}, earlist: '19:00'}}]", "target 'a': unknown key 'earlist', did you mean 'earliest'?"),
    (f"targets: [{{{BASE}, Seating: [bar]}}]", "unknown key 'Seating', did you mean 'seating'?"),
    (f"targets: [{{{BASE}, next-days-from: 1}}]", "unknown key 'next-days-from', did you mean 'next_days_from'?"),
    (f"targets: [{{{BASE}, zzz: 1}}]", "target 'a': unknown key 'zzz', expected one of name, url, party_size"),
    (f"targets: [{{{BASE}, 7: 1}}]", "target 'a': unknown key 7,"),
    (f"targets: [{{{BASE}, release: {{{RELEASE}, for_minute: 9}}}}]",
     "target 'a' release: unknown key 'for_minute', did you mean 'for_minutes'?"),
    (f"targets: [{{{BASE}, date_range: {{start: 2026-12-01, end: 2026-12-20, weekdays: [fri]}}}}]",
     "target 'a': date_range: unknown key 'weekdays', expected only start and end"),
    (f"settings: {{page_gap: [30, 60]}}\ntargets: [{{{BASE}}}]",
     "settings: unknown key 'page_gap', did you mean 'page_gap_seconds'?"),
    (f"setting: {{mode: alert}}\ntargets: [{{{BASE}}}]", "unknown key 'setting', did you mean 'settings'?"),
    (f"target: [{{{BASE}}}]", "unknown key 'target', did you mean 'targets'?"),
    (f"settigns: {{mode: alert}}\ntargets: [{{{BASE}}}]", "unknown key 'settigns', did you mean 'settings'?"),
    (f"setting: {{mode: alert}}\nsettings:\ntargets: [{{{BASE}}}]", "unknown key 'setting', did you mean 'settings'?"),
    (f"targets: [{{{BASE}, next days from: 1}}]", "unknown key 'next days from', did you mean 'next_days_from'?"),
    (f"Mode: alert\nsettings: {{mode: book}}\ntargets: [{{{BASE}}}]", "'Mode' is at the top level; put it under 'settings'"),
    (f"poll-interval-seconds: 90\ntargets: [{{{BASE}}}]", "'poll-interval-seconds' is at the top level"),
    (f"mode: alert\nsettings: {{mode: book}}\ntargets: [{{{BASE}}}]", "'mode' is at the top level; put it under 'settings'"),
])
def test_refused(tmp_path, text, message):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, text)
    assert message in str(e.value)


def test_anchors_and_merge_keys_still_load(tmp_path):
    cfg = _load(tmp_path, f"""
defaults: &dinner {{earliest: "19:00", latest: "21:00", weekdays: [fri]}}
targets:
  - {{<<: *dinner, {BASE}}}
""")
    assert cfg.targets[0].weekdays == {4}


@pytest.mark.parametrize("name", ["config.example.yaml", "config.test.yaml"])
def test_shipped_configs_load(name):
    assert load_config(Path(__file__).parent.parent / name).targets


def test_every_documented_key_is_accepted(tmp_path):
    cfg = _load(tmp_path, """
settings: {timezone: America/Toronto, poll_interval_seconds: 60, jitter_seconds: 5, page_gap_seconds: [8, 20],
  mode: alert, data_dir: /data, ntfy_topic: null, ntfy_server: null, ntfy_token: null, webhook_url: null,
  extension_id: null}
targets:
  - {name: a, url: "https://www.opentable.com/r/x", party_size: 2, earliest: "18:00", latest: "21:00",
     preferred: "19:00", dates: [2026-12-24], date_range: {start: 2026-12-01, end: 2026-12-20}, next_days: 3,
     next_days_from: 1, weekdays: [fri], seating: [any],
     release: {days_ahead: 7, at: "09:00", retry_seconds: 30, for_minutes: 5, delay_seconds: 2}}
""")
    assert cfg.targets[0].release.for_minutes == 5


@pytest.mark.parametrize("key", ["x-targets", "_settings", ".targets", "my_targets", "old_targets", "weekdays"])
def test_other_top_level_keys_are_left_alone(tmp_path, key):
    assert _load(tmp_path, f"{key}: [fri]\ntargets: [{{{BASE}}}]").targets


@pytest.mark.parametrize("extra", [
    f"target: &t {{{BASE}}}\ntargets: [*t]",
    f"targets: [{{{BASE}}}]\ntargets2: [{{{BASE}}}]",
    f"settings: {{mode: alert}}\nsettings2: {{mode: book}}\ntargets: [{{{BASE}}}]",
])
def test_a_similar_key_beside_the_real_one_is_left_alone(tmp_path, extra):
    assert [t.name for t in _load(tmp_path, extra).targets] == ["a"]


@pytest.mark.parametrize("glued", ["ntfy_token=tk_secret", "ntfy_token tk_secret", "ntfy_token = tk_secret",
                                   "ntfy_token=tk_secret:x", "ntfy_token-tk_secret", "ntfy_token;tk_secret",
                                   "Ntfy_Token=tk_secret_0123456789abcdef"])
def test_a_value_joined_without_a_colon_is_not_printed(tmp_path, glued):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, f"settings: {{{glued}, mode: alert}}\ntargets: [{{{BASE}}}]")
    assert "did you mean 'ntfy_token'?" in str(e.value)
    assert "secret" not in str(e.value)


def test_a_value_after_a_comma_is_not_printed(tmp_path):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, f"settings: {{ntfy_token, tk_0123456789abcdef}}\ntargets: [{{{BASE}}}]")
    assert "settings: unknown key without a value" in str(e.value)
    assert "tk_0123" not in str(e.value)


def test_a_value_glued_to_its_key_is_not_printed(tmp_path):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, f"settings: {{ntfy_token:tk_secret, mode: alert}}\ntargets: [{{{BASE}}}]")
    assert "settings: put a space after the colon in 'ntfy_token:'" in str(e.value)
    assert "tk_secret" not in str(e.value)
