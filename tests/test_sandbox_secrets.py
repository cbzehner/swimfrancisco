"""Exercise the launcher and operator recipes with synthetic commands only."""
import os
from pathlib import Path
import subprocess
import tomllib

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

    stub("uname", "echo Darwin")
    stub("sbx", 'echo "$1" >> "$HOME/sbx-called"; echo false')
    stub("node", 'echo node "$@"; env | cut -d= -f1')
    stub("terraform", 'echo terraform "$@"; env | cut -d= -f1')
    stub("secretspec", """
echo called > "$HOME/resolved"
while [ "$1" != -- ]; do
    case "$1" in
        --scope) scope=$2 ;;
        --profile) profile=$2 ;;
    esac
    shift
done
shift
case "$profile/$scope" in
    jev/) export TYPESAFE_API_KEY=synthetic ;;
    infrastructure/backend) export AWS_ACCESS_KEY_ID=synthetic AWS_SECRET_ACCESS_KEY=synthetic ;;
    infrastructure/infrastructure) export AWS_ACCESS_KEY_ID=synthetic AWS_SECRET_ACCESS_KEY=synthetic CLOUDFLARE_API_TOKEN=synthetic ;;
    *) exit 4 ;;
esac
if [ "$EMPTY" ]; then export "$EMPTY="; fi
exec "$@"
""")

    def run(*args, empty=""):
        env = {"PATH": f"{tmp_path}:{os.environ['PATH']}", "HOME": str(tmp_path), "EMPTY": empty}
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


@pytest.mark.parametrize(("recipe", "command", "keys"), [
    (("schedules-agents", "--preview"), "node schedules/run.mjs --preview", set()),
    (("schedules-jev", "--preview"), "node schedules/run.mjs --preview", {JEV}),
    (("infra", "init"), "terraform -chdir=terraform init", R2),
    (("infra", "output"), "terraform -chdir=terraform output", R2),
    (("infra", "plan", "-out=reviewed.tfplan"), "terraform -chdir=terraform plan -out=reviewed.tfplan", R2 | {CLOUD}),
    (("infra", "apply", "reviewed.tfplan"), "terraform -chdir=terraform apply reviewed.tfplan", R2 | {CLOUD}),
])
def test_operator_credentials(invoke, recipe, command, keys):
    result = invoke("just", *recipe)
    assert result.returncode == 0, result.stderr
    lines = result.stdout.splitlines()
    assert lines[0] == command
    assert set(lines) & ALL_KEYS == keys
    for key in keys:
        denied = invoke("just", *recipe, empty=key)
        assert denied.returncode != 0 and not denied.stdout


def test_invalid_command_never_requests_access(invoke, tmp_path):
    for args in (("apply",), ("apply", "-auto-approve"), ("destroy",)):
        assert invoke("just", "infra", *args).returncode != 0
        assert not (tmp_path / "resolved").exists()


def test_declared_access():
    manifest = tomllib.loads((ROOT / "secretspec.toml").read_text())
    assert set(manifest["profiles"]) == {"jev", "infrastructure"}
    assert set(manifest["scopes"]["backend"]["secrets"]) == R2
    assert set(manifest["scopes"]["infrastructure"]["secrets"]) == R2 | {CLOUD}


def test_direnv_does_not_load_legacy_credentials():
    assert "dotenv" not in (ROOT / ".envrc").read_text().splitlines()
