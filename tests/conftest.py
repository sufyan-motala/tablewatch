"""Never really sleep in notification retries."""
import pytest

from tablewatch import notify as notify_mod


@pytest.fixture(autouse=True)
def _no_retry_sleep(monkeypatch):
    monkeypatch.setattr(notify_mod, "RETRY_DELAYS", (0, 0))
