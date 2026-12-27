from __future__ import annotations

import json
from pathlib import Path

# The daemon follows only the workspaces of its own server origin. It writes
# that origin here so every other local tool can compare with it instead of
# creating links the app silently ignores.
APP_ORIGIN_FILE = "app-origin.json"


def read_app_origin(registry_dir: Path) -> str | None:
    """Server origin of the Studi'OS app, or None before its first start."""
    try:
        data = json.loads((registry_dir / APP_ORIGIN_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    origin = data.get("server_origin") if isinstance(data, dict) else None
    return origin if isinstance(origin, str) and origin else None


def write_app_origin(registry_dir: Path, server_origin: str) -> None:
    if read_app_origin(registry_dir) == server_origin:
        return
    path = registry_dir / APP_ORIGIN_FILE
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"server_origin": server_origin}) + "\n", encoding="utf-8")
    temporary.replace(path)
