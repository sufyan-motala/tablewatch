#!/bin/sh
# Healthy = display, VNC, noVNC (reachable on :6080) and Chromium are all alive.
pgrep -x Xvfb >/dev/null && pgrep -x x11vnc >/dev/null && pgrep -x chromium >/dev/null \
    && socat -u /dev/null TCP:127.0.0.1:6080
