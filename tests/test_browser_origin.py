"""The Docker browser's noVNC port: only the page it serves itself may open the VNC WebSocket.

browser/local_origin.py runs inside the browser image under Debian's websockify, which isn't a dependency
here, so a stand-in for the one websockify class it uses is enough.
"""

import importlib.util
import re
import sys
import types
from pathlib import Path

import pytest

BROWSER = Path(__file__).parent.parent / "browser"


class AuthenticationError(Exception):
    """Same constructor as websockify.auth_plugins.AuthenticationError (0.10.0)."""

    def __init__(self, log_msg=None, response_code=403, response_headers=None, response_msg=None):
        self.code = response_code
        super().__init__(log_msg)


@pytest.fixture
def allowed(monkeypatch):
    plugins = types.ModuleType("websockify.auth_plugins")
    plugins.AuthenticationError = AuthenticationError
    package = types.ModuleType("websockify")
    package.auth_plugins = plugins
    monkeypatch.setitem(sys.modules, "websockify", package)
    monkeypatch.setitem(sys.modules, "websockify.auth_plugins", plugins)
    spec = importlib.util.spec_from_file_location("local_origin", BROWSER / "local_origin.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    plugin = module.LocalSameOrigin(None)  # websockify passes --auth-source, unset here

    def check(host, origin):
        headers = {k: v for k, v in {"Host": host, "Origin": origin}.items() if v is not None}
        try:
            plugin.authenticate(headers=headers, target_host="localhost", target_port=5900)
        except AuthenticationError as e:
            assert e.code == 403
            return False
        return True

    return check


@pytest.mark.parametrize("host", [
    "localhost:6080", "127.0.0.1:6080", "[::1]:6080",
    "localhost:7080",  # README: port in use? change the left side of the mapping
    "localhost",       # mapped to port 80
])
def test_own_page_may_connect(allowed, host):
    assert allowed(host, f"http://{host}")


@pytest.mark.parametrize("host, origin", [
    ("localhost:6080", "https://evil.example"),
    ("127.0.0.1:6080", "http://evil.example:6080"),
    ("evil.example:6080", "http://evil.example:6080"),  # DNS rebinding: the origin matches the Host
    ("localhost.evil.example:6080", "http://localhost.evil.example:6080"),
    ("localhost:6080", "http://localhost.evil.example:6080"),
    ("localhost:6080", "http://localhost:3000"),        # another local web app
    ("localhost:6080", "http://localhost"),
    ("localhost:6080", "null"),                         # sandboxed frame, file://
    ("localhost:6080", ""),
    ("localhost:6080", None),
    (None, "http://localhost:6080"),
    (None, None),
    ("", "http://"),
    ("localhost:6080\n", "http://localhost:6080\n"),
])
def test_anything_else_is_refused(allowed, host, origin):
    assert not allowed(host, origin)


def test_start_script_uses_the_check():
    command = re.search(r"^.*\bwebsockify .*$", (BROWSER / "start.sh").read_text(), re.MULTILINE).group()
    assert "--auth-plugin local_origin.LocalSameOrigin" in command
    directory = re.search(r"\bPYTHONPATH=(\S+)", command).group(1)
    assert f"COPY local_origin.py {directory}/" in (BROWSER / "Dockerfile").read_text()
