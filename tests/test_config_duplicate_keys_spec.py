"""From the spec: a key given twice in one mapping is an error naming key and line, never the values;
anchors, aliases and `<<` merges with overrides still load."""
import re

import pytest

from tablewatch.config import load_config

URL = "https://www.opentable.com/r/x"
TARGET = f"  - name: a\n    url: {URL}\n    party_size: 2\n    next_days: 1\n"
SECRET = "s3cr3t-token"


def _load(tmp_path, text):
    p = tmp_path / "c.yaml"
    p.write_text(text)
    return load_config(p)


@pytest.mark.parametrize("text, key, line", [
    (f"targets:\n{TARGET}targets:\n{TARGET}", "targets", 6),
    (f"settings:\n  mode: alert\n  poll_interval_seconds: 60\n  mode: book\ntargets:\n{TARGET}", "mode", 4),
    (f"settings: {{}}\ntargets:\n{TARGET}settings: {{}}\n", "settings", 7),
    (f"targets:\n{TARGET}    party_size: 4\n", "party_size", 6),
    (f"targets:\n{TARGET}    party_size: 2\n", "party_size", 6),  # same value twice
    (f"targets:\n{TARGET}    \"party_size\": 4\n", "party_size", 6),  # quoted the second time
    (f"targets:\n{TARGET}{TARGET.replace('name: a', 'name: b')}    url: {URL}\n", "url", 10),
    (f"targets:\n{TARGET}    release:\n      days_ahead: 1\n      at: '09:00'\n      days_ahead: 2\n",
     "days_ahead", 9),
    (f"targets:\n  - {{name: a, url: {URL}, party_size: 2,\n     next_days: 1, name: b}}\n", "name", 3),
])
def test_duplicate_key_names_key_and_line(tmp_path, text, key, line):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, text)
    assert key in str(e.value)
    assert re.search(rf"\blines? .*\b{line}\b", str(e.value))


def test_duplicate_inside_an_anchored_or_merging_mapping(tmp_path):
    anchored = f"targets:\n{TARGET.replace('- name', '- &a' + chr(10) + '    name')}    name: c\n"
    with pytest.raises(ValueError, match=r"name.*\blines? .*\b7\b"):
        _load(tmp_path, anchored)
    merging = f"targets:\n{TARGET.replace('- name', '- &a' + chr(10) + '    name')}  - <<: *a\n    name: b\n    name: c\n"
    with pytest.raises(ValueError, match=r"name.*\blines? .*\b9\b"):
        _load(tmp_path, merging)


@pytest.mark.parametrize("text", [
    f"notify:\n  token: {SECRET}\n  token: {SECRET}-2\ntargets:\n{TARGET}",
    f"notify:\n  - token: {SECRET}\n    token: {SECRET}-2\ntargets:\n{TARGET}",
    f"notify: {{token: {SECRET}, token: {SECRET}-2}}\ntargets:\n{TARGET}",
])
def test_values_are_not_printed(tmp_path, text):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, text)
    assert "token" in str(e.value).replace(SECRET, "")
    assert SECRET not in str(e.value)


def test_same_key_in_different_mappings_is_fine(tmp_path):
    cfg = _load(tmp_path, f"targets:\n{TARGET}{TARGET.replace('name: a', 'name: b')}")
    assert [t.name for t in cfg.targets] == ["a", "b"]


FIRST = f"targets:\n  - &a\n    name: a\n    url: {URL}\n    party_size: 2\n    next_days: 1\n"


@pytest.mark.parametrize("rest, want", [
    ("  - <<: *a\n    name: b\n    party_size: 4\n", [("a", 2), ("b", 4)]),
    ("  - name: b\n    party_size: 4\n    <<: *a\n", [("a", 2), ("b", 4)]),  # merge written last
    ("  - {<<: *a, name: b}\n  - {<<: *a, name: c, party_size: 6}\n", [("a", 2), ("b", 2), ("c", 6)]),  # reused
    ("  - &b\n    <<: *a\n    name: b\n    party_size: 4\n  - <<: *b\n    name: c\n  - <<: *b\n    name: d\n    party_size: 5\n",
     [("a", 2), ("b", 4), ("c", 4), ("d", 5)]),  # chained
    ("  - <<: [{name: b, party_size: 3}, *a]\n", [("a", 2), ("b", 3)]),  # list: the first one wins
    ("  - <<: {<<: *a, name: x, party_size: 7}\n    name: b\n", [("a", 2), ("b", 7)]),  # nested
])
def test_merges_with_overrides_load(tmp_path, rest, want):
    assert [(t.name, t.party_size) for t in _load(tmp_path, FIRST + rest).targets] == want


def test_nested_mapping_alias_reused_and_merged(tmp_path):
    text = (f"targets:\n  - name: a\n    url: {URL}\n    party_size: 2\n    release: &r\n      days_ahead: 3\n"
            f"      at: '09:00'\n  - name: b\n    url: {URL}\n    party_size: 2\n    release: *r\n"
            f"  - name: c\n    url: {URL}\n    party_size: 2\n    release:\n      <<: *r\n      days_ahead: 5\n")
    assert [t.release.days_ahead for t in _load(tmp_path, text).targets] == [3, 3, 5]
