"""The empty and the filled screen, each as one HTML file to open in a browser."""

import shutil
import subprocess
import sys
from pathlib import Path

path = Path("src/bench-render.test.ts")
shutil.copyfile(Path(__file__).with_name("render.test.ts"), path)
try:
    npx = shutil.which("npx") or "npx"
    sys.exit(subprocess.run([npx, "vitest", "run", str(path)], check=False).returncode)
finally:
    path.unlink()
