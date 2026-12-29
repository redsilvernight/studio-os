FROM python:3.12-slim

RUN pip install --no-cache-dir uv

WORKDIR /app

COPY pyproject.toml uv.lock* ./
COPY packages ./packages
COPY services ./services
# Alembic expects alembic.ini and the migrations folder in the working directory.
COPY services/api/alembic.ini ./alembic.ini
COPY services/api/alembic ./alembic
# Operator commands on the Library catalog (RELEASE.md, docs/audit-library.md).
COPY scripts/library_import.py scripts/library_packages.py scripts/library_reset.py ./scripts/
COPY library ./library
COPY .studio/studio-protocol.md ./.studio/studio-protocol.md

RUN uv sync --frozen --no-dev --all-packages

ENV PATH="/app/.venv/bin:$PATH"

# Default to the API entrypoint; docker-compose overrides `command:` for the
# mcp service to run studio_mcp.server instead.
CMD ["uvicorn", "studio_api.main:app", "--host", "0.0.0.0", "--port", "8000"]
