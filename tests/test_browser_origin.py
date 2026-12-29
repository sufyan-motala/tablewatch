"""The Docker browser's noVNC port: only the page it serves itself may open the VNC WebSocket, and no page
may show it in a frame.

browser/local_origin.py and browser/novnc_proxy.py run inside the browser image under Debian's websockify,
which isn't a dependency here, so stand-ins for the few websockify names they use are enough.
"""

import http.client
import importlib.util
import re
import runpy
import sys
import threading
import types
from functools import partial
from http.server import HTTPServer, SimpleHTTPRequestHandler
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


@pytest.fixture
def novnc(monkeypatch, tmp_path):
    """The web server novnc_proxy.py ends up with, serving a stand-in for /usr/share/novnc."""
    class ProxyRequestHandler(SimpleHTTPRequestHandler):  # websockify's also derives from it
        def log_message(self, *args):
            pass

    started = []
    module = types.ModuleType("websockify.websocketproxy")
    module.ProxyRequestHandler = ProxyRequestHandler
    module.websockify_init = lambda: started.append(True)
    monkeypatch.setitem(sys.modules, "websockify", types.ModuleType("websockify"))
    monkeypatch.setitem(sys.modules, "websockify.websocketproxy", module)
    runpy.run_path(str(BROWSER / "novnc_proxy.py"), run_name="__main__")
    assert started == [True]

    (tmp_path / "vnc.html").write_text("noVNC")
    (tmp_path / "app").mkdir()
    with HTTPServer(("127.0.0.1", 0), partial(ProxyRequestHandler, directory=str(tmp_path))) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        yield server.server_port
        server.shutdown()


@pytest.mark.parametrize("method, path, status", [
    ("GET", "/vnc.html?autoconnect=1&resize=scale", 200),
    ("HEAD", "/vnc.html", 200),
    ("GET", "/", 200),        # index.html or a listing
    ("GET", "/app", 301),
    ("GET", "/missing", 404),
])
def test_no_page_may_frame_novnc(novnc, method, path, status):
    connection = http.client.HTTPConnection("127.0.0.1", novnc, timeout=5)
    connection.request(method, path)
    response = connection.getresponse()
    body = response.read()
    connection.close()
    assert response.status == status
    assert response.headers.get_all("X-Frame-Options") == ["DENY"]
    assert response.headers.get_all("Content-Security-Policy") == ["frame-ancestors 'none'"]
    if method == "GET" and path.startswith("/vnc.html"):
        assert body == b"noVNC"


def test_start_script_uses_the_checks():
    command = re.search(r"^python3 (\S+)/novnc_proxy\.py .*$", (BROWSER / "start.sh").read_text(), re.MULTILINE)
    assert "--auth-plugin local_origin.LocalSameOrigin" in command.group()
    # The script's own directory is on sys.path, so the plugin has to sit next to it.
    assert f"COPY local_origin.py novnc_proxy.py {command.group(1)}/" in (BROWSER / "Dockerfile").read_text()


def test_x11vnc_has_no_tcp_port():
    """x11vnc's port takes WebSockets from any Origin, so only a Unix socket keeps pages in Chromium out."""
    lines = (BROWSER / "start.sh").read_text().splitlines()
    x11vnc = next(line for line in lines if line.startswith("x11vnc ")).split()
    proxy = next(line for line in lines if "novnc_proxy.py --web" in line).split()
    assert x11vnc[x11vnc.index("-rfbport") + 1] == "0"
    assert x11vnc[x11vnc.index("-rfbportv6") + 1] == "0"  # otherwise it still listens on [::]:5900
    assert f"--unix-target={x11vnc[x11vnc.index('-unixsock') + 1]}" in proxy
