"""websockify auth plugin: only the noVNC page served from this port may open the VNC WebSocket.

VNC has no password here, and publishing the port on localhost doesn't keep web pages out: browsers let any
page open a WebSocket to localhost, and websockify accepts every Origin by default.
"""

import re

from websockify.auth_plugins import AuthenticationError

# Any port, so changing the published port in docker-compose.yml keeps working.
LOCAL_HOST = re.compile(r"(localhost|127\.0\.0\.1|\[::1\])(:\d+)?")


class LocalSameOrigin:
    def __init__(self, src=None):
        pass

    def authenticate(self, headers, target_host, target_port):
        host, origin = headers.get("Host") or "", headers.get("Origin")
        # The Host must be local too: with DNS rebinding a foreign page's Origin matches its Host.
        if not LOCAL_HOST.fullmatch(host) or origin != f"http://{host}":
            raise AuthenticationError(log_msg=f"refused Origin {origin!r} for Host {host!r}",
                                      response_msg="Origin not allowed")
