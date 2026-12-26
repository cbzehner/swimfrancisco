"""A push hook in a worktree sets GIT_DIR, which once let test repositories change the real one."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("command", [
    [sys.executable, "-m", "pytest", "-q", "tests/test_hold_failing_pools.py"],
    ["node", "--test", "tests/js/build-ci.test.mjs"],
], ids=["python", "node"])
def test_tests_leave_the_repository_a_hook_names_alone(command, tmp_path):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    config = tmp_path / ".git/config"
    before = config.read_text()
    result = subprocess.run(command, cwd=ROOT, env={**os.environ, "GIT_DIR": str(tmp_path / ".git")}, capture_output=True, text=True)
    assert config.read_text() == before
    assert result.returncode == 0, result.stdout[-2000:]
