#!/bin/sh
# Virtual display -> VNC -> noVNC on :6080, and Chromium (restarted if it exits) with the extension.
set -eu
export DISPLAY=:99

rm -f /tmp/.X99-lock /tmp/.X11-unix/X99  # left over when the container is restarted
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp &
# The extension talks to 127.0.0.1:8765; forward that to the server container.
socat TCP-LISTEN:8765,bind=127.0.0.1,fork,reuseaddr TCP:server:8765 &
sleep 1
openbox &
# No TCP port, only a Unix socket: x11vnc's own port accepts WebSockets from any Origin, so a page in Chromium
# here could skip noVNC's check below. Both ports must be 0: with only -rfbport 0 it still listens on [::]:5900.
# (-localhost would refuse the socket's clients; the socket file is only writable by this user.)
x11vnc -display :99 -forever -shared -nopw -quiet -rfbport 0 -rfbportv6 0 -unixsock /tmp/x11vnc.sock &
# VNC has no password, so only noVNC's own page on localhost may connect (local_origin.py), and no other page
# may show it in a frame (novnc_proxy.py, which runs websockify).
python3 /opt/tablewatch/novnc_proxy.py --web /usr/share/novnc --auth-plugin local_origin.LocalSameOrigin --unix-target=/tmp/x11vnc.sock 6080 &

while true; do
    rm -f /profile/Singleton*  # stale locks from an unclean stop
    # Chromium keeps its stored copy of the extension's worker across restarts even when
    # extension/background.js changed; drop it so the current file always runs. (Only caches: no logins.)
    rm -rf "/profile/Default/Service Worker"
    # Software WebGL (no GPU here; a browser without WebGL looks like a bot). Never throttle the tab.
    chromium --user-data-dir=/profile --load-extension=/extension \
        --no-first-run --no-default-browser-check --password-store=basic --log-level=3 \
        --enable-unsafe-swiftshader --start-maximized --hide-crash-restore-bubble \
        --disable-background-timer-throttling --disable-backgrounding-occluded-windows \
        --disable-renderer-backgrounding \
        "${TABLEWATCH_START_URL:-https://www.opentable.com}" || true
    sleep 2
done
