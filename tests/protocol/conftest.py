from __future__ import annotations

from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def _throwaway_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """What the machine keeps about a repository goes to the home: never the real one."""
    for name in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(name, str(tmp_path / "unused-home"))
