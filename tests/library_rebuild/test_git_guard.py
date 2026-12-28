import json
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[2] / "library/studio/hooks/git-guard.ps1"
PWSH = shutil.which("pwsh")

BLOCKED = [
    "git push -f",
    "git push -f origin task/x",
    "git push -uf origin task/x",
    "git push --force-with-lease",
    "git push --mirror",
    "git push origin x 2>&1 --force",
    "git reset -q 2>&1 --hard",
    "git push origin +task/x",
    "git push origin main",
    "git push origin main>log.txt",
    "git push -u origin main",
    "git push origin HEAD:refs/heads/main",
    "git -C repo push origin master",
    'git -C "my repo" reset --hard',
    "git -c core.x=1 reset --hard HEAD~1",
    "git -C repo branch -D task/x",
    "git clean -fdx",
]
ALLOWED = [
    "git push origin main-page",
    "git push -u origin task/x",
    "git push origin main:task/copy",
    "git push origin task/x && git checkout main",
    "git push origin task/main",
    "git -C repo status",
    "git branch -d task/x",
    "git fetch -f origin",
]


@pytest.mark.skipif(PWSH is None, reason="pwsh absent")
@pytest.mark.parametrize(("command", "code"), [(c, 2) for c in BLOCKED] + [(c, 0) for c in ALLOWED])
def test_git_guard(command: str, code: int) -> None:
    result = subprocess.run(
        [PWSH, "-NoProfile", "-File", str(SCRIPT)],
        input=json.dumps({"tool_input": {"command": command}}),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == code, result.stderr
