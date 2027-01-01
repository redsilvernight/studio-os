"""Runs one test file of this case inside the dashboard, then takes it away."""

import shutil
import subprocess
import sys
from pathlib import Path

path = Path("src") / f"bench-{sys.argv[1]}"
shutil.copyfile(Path(__file__).with_name(sys.argv[1]), path)
try:
    npx = shutil.which("npx") or "npx"
    sys.exit(subprocess.run([npx, "vitest", "run", str(path)], check=False).returncode)
finally:
    path.unlink()
