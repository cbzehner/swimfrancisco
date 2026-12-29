"""Exercise the launcher and local schedules with synthetic commands only."""
import os
from pathlib import Path
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[1]
R2 = {"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"}
CLOUD = "CLOUDFLARE_API_TOKEN"
JEV = "TYPESAFE_API_KEY"
ALL_KEYS = R2 | {CLOUD, JEV, "CODEX_API_KEY", "ANTHROPIC_API_KEY", "CLOUDFLARE_BROWSER_API_TOKEN"}


@pytest.fixture
def invoke(tmp_path):
    def stub(name, script):
        path = tmp_path / name
        path.write_text("#!/bin/sh\n" + script)
        path.chmod(0o700)

    stub("sbx", 'echo "$1" >> "$HOME/sbx-called"; echo false')
    stub("node", 'echo node "$@"; env | cut -d= -f1')
    stub("secretspec", 'touch "$HOME/resolved"; exit 1')

    def run(*args):
        env = {"PATH": f"{tmp_path}:{os.environ['PATH']}", "HOME": str(tmp_path)}
        env.update({key: "inherited" for key in ALL_KEYS})
        return subprocess.run(args, cwd=ROOT, capture_output=True, text=True, env=env, timeout=15)

    return run


@pytest.mark.parametrize("action", ["grant", "terraform"])
def test_no_guest_grant_or_forwarding(invoke, tmp_path, action):
    for command in (("just", "sandbox-" + action, "trial", "jev"),
                    ("python3", "scripts/sandbox.py", action, "trial")):
        assert invoke(*command).returncode != 0
        assert not (tmp_path / "resolved").exists()
        assert not (tmp_path / "sbx-called").exists()


def test_local_agents_omit_paid_keys(invoke, tmp_path):
    result = invoke("just", "schedules-agents", "--preview")
    assert result.returncode == 0, result.stderr
    lines = result.stdout.splitlines()
    assert lines[0] == "node schedules/run.mjs --preview"
    assert not set(lines) & ALL_KEYS
    assert not (tmp_path / "resolved").exists()


def test_direnv_does_not_load_legacy_credentials():
    assert "dotenv" not in (ROOT / ".envrc").read_text().splitlines()
