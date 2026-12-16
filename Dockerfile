FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim

ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PYTHONUNBUFFERED=1
WORKDIR /app

# deps first for layer caching
COPY pyproject.toml uv.lock .python-version README.md ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN uv sync --frozen --no-dev

ENV PATH="/app/.venv/bin:$PATH" TABLEWATCH_CONFIG=/config/config.yaml
# Run as an unprivileged user. /data is pre-owned by it so a fresh named volume is writable; for the
# ./data bind mount, compose runs the container as TABLEWATCH_UID:TABLEWATCH_GID (default 1000:1000).
RUN useradd --system --uid 1000 --no-create-home --shell /usr/sbin/nologin tablewatch \
    && mkdir /data && chown 1000:1000 /data
USER 1000:1000
VOLUME ["/data"]
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/health', timeout=3)"
CMD ["tablewatch", "serve", "--host", "0.0.0.0"]
