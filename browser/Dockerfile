# Chromium on a virtual display, with the tablewatch extension, viewable in your browser via noVNC.
FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
        chromium xvfb openbox x11vnc novnc websockify socat tini ca-certificates \
        fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* \
    && echo '<meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&resize=scale">' \
        > /usr/share/novnc/index.html \
    && useradd -m -u 1000 chrome && mkdir /profile && chown chrome /profile

COPY start.sh /start.sh
USER chrome
EXPOSE 6080
# -g: pass stop signals to Chromium too, so it shuts down cleanly (no "Restore pages?")
ENTRYPOINT ["tini", "-g", "--", "/start.sh"]
