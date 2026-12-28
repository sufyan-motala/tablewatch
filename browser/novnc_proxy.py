"""websockify, plus headers that keep other pages from showing the noVNC page in a frame.

A foreign page can't read a framed noVNC page, but it could trick the user into clicking in it, and so in the
signed-in Chromium. websockify has no option for response headers. Takes websockify's own arguments.
"""

from websockify.websocketproxy import ProxyRequestHandler, websockify_init


def forbid_framing(handler):
    end_headers = handler.end_headers

    def end_headers_unframed(self):
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        end_headers(self)

    handler.end_headers = end_headers_unframed


if __name__ == "__main__":
    forbid_framing(ProxyRequestHandler)
    websockify_init()
