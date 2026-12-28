"""A key given twice is refused: YAML would silently keep the last one, so an old `mode: book` could win."""
import pytest

from tablewatch.config import load_config

TARGET = 'targets: [{name: a, url: "https://www.opentable.com/r/x", party_size: 2, next_days: 1}]\n'


def _load(tmp_path, text):
    path = tmp_path / "c.yaml"
    path.write_text(text)
    return load_config(path)


@pytest.mark.parametrize("text, message", [
    ("settings:\n  mode: alert\n  mode: book\n" + TARGET, "key 'mode' is given twice, on lines 2 and 3"),
    ("settings: {mode: alert}\nsettings: {mode: book}\n" + TARGET, "key 'settings' is given twice, on lines 1 and 2"),
    (TARGET + TARGET, "key 'targets' is given twice"),
    (TARGET.replace("next_days: 1", "next_days: 1, next_days: 3"), "key 'next_days' is given twice, on line 1"),
    (TARGET.replace("next_days: 1", "next_days: 1, 'next_days': 3"), "key 'next_days' is given twice"),
    ("x-a: {b: {c: 1, c: 1}}\n" + TARGET, "key 'c' is given twice"),
])
def test_refused(tmp_path, text, message):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, text)
    assert message in str(e.value)


def test_the_message_does_not_print_the_values(tmp_path):
    with pytest.raises(ValueError) as e:
        _load(tmp_path, "settings:\n  ntfy_token: tk_one\n  ntfy_token: tk_two\n" + TARGET)
    assert "tk_" not in str(e.value)


def test_overriding_a_merged_default_is_not_a_duplicate(tmp_path):
    cfg = _load(tmp_path, """
base: &base {url: "https://www.opentable.com/r/x", party_size: 2, next_days: 1}
more: &more {<<: *base, party_size: 3}
targets:
  - {<<: *more, name: a, party_size: 4}
  - {<<: *more, name: b}
""")
    assert [t.party_size for t in cfg.targets] == [4, 3]


def test_a_second_merge_key_is_refused(tmp_path):
    """The later `<<` would silently override the earlier one, so an old `mode: book` could win."""
    with pytest.raises(ValueError) as e:
        _load(tmp_path, "x-safe: &safe {mode: alert}\nx-old: &old {mode: book}\n"
                        "settings:\n  <<: *safe\n  <<: *old\n" + TARGET)
    assert "key '<<' is given twice, on lines 4 and 5" in str(e.value)
    assert "<<: [*a, *b]" in str(e.value)


def test_one_merge_key_with_a_list_is_allowed(tmp_path):
    cfg = _load(tmp_path, "x-safe: &safe {mode: alert}\nx-old: &old {mode: book}\n"
                          "settings: {<<: [*safe, *old]}\n" + TARGET)
    assert cfg.settings.mode == "alert"
