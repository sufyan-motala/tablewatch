"""extension/manifest.json must agree with the extension code, sites.py and docs/security-audit.md."""
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from tablewatch.sites import SITES, site_for

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
MANIFEST = json.loads((EXT / "manifest.json").read_text())

# Documented in docs/security-audit.md ("Manifest permissions").
DOCUMENTED_PERMISSIONS = {"alarms", "browsingData", "storage", "tabs"}


def _scripts():
    return [s for cs in MANIFEST["content_scripts"] for s in cs["js"]]


def _match_hosts():
    return [urlsplit(m.replace("*://", "https://")).hostname
            for cs in MANIFEST["content_scripts"] for m in cs["matches"]]


def test_content_script_files_exist():
    for s in _scripts():
        assert (EXT / s).is_file(), s
    assert (EXT / MANIFEST["background"]["service_worker"]).is_file()


def test_content_script_order():
    for cs in MANIFEST["content_scripts"]:
        js = cs["js"]
        assert js[0] == "lib.js"
        assert js[-1] == "content.js"
        mid = js[1:-1]
        assert mid and all(re.fullmatch(r"sites/[\w-]+\.js", s) for s in mid)
        assert len(set(js)) == len(js)


def test_every_site_js_is_loaded_by_manifest():
    on_disk = {f"sites/{p.name}" for p in (EXT / "sites").glob("*.js")}
    assert on_disk == {s for s in _scripts() if s.startswith("sites/")}


def _adapter_names():
    names = {}
    for p in (EXT / "sites").glob("*.js"):
        m = re.search(r"TW\.register\(\{\s*name:\s*\"([^\"]+)\"", p.read_text())
        assert m, f"{p.name} has no TW.register({{name: ...}})"
        names[m.group(1)] = p.stem
    return names


def test_sites_py_and_extension_adapters_match():
    adapters = _adapter_names()
    assert set(adapters) == {s.name for s in SITES}
    for name, stem in adapters.items():
        assert name == stem, "adapter file name should equal its registered name"


def test_sites_hosts_covered_by_content_script_matches():
    hosts = _match_hosts()
    # Every non-CDN manifest host must be routed to a site by sites.py ...
    for h in hosts:
        if h.endswith("otstatic.com"):
            continue
        site_for(f"https://{h}/r/x")
    # ... and every site must have at least one manifest host it claims.
    for site in SITES:
        assert any(site.host.search(h) for h in hosts), site.name
    for m in (m for cs in MANIFEST["content_scripts"] for m in cs["matches"]):
        assert m.startswith("https://") and m.endswith("/*") and "<all_urls>" not in m


def test_permissions_match_documentation():
    assert set(MANIFEST["permissions"]) == DOCUMENTED_PERMISSIONS
    assert len(MANIFEST["permissions"]) == len(DOCUMENTED_PERMISSIONS)
    doc = (ROOT / "docs" / "security-audit.md").read_text()
    for p in DOCUMENTED_PERMISSIONS:
        assert f"`{p}`" in doc
    assert "`http://127.0.0.1:8765/*`" in doc


def test_host_permissions_only_local_server():
    assert MANIFEST["host_permissions"] == ["http://127.0.0.1:8765/*"]
    assert "web_accessible_resources" not in MANIFEST
    assert "externally_connectable" not in MANIFEST


def test_manifest_basics():
    assert MANIFEST["manifest_version"] == 3
    assert re.fullmatch(r"\d+(\.\d+){0,3}", MANIFEST["version"])
    assert MANIFEST["name"] and MANIFEST["description"]
