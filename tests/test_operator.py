"""Run operator commands with a disposable home and synthetic credentials."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
R2 = {"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"}
CLOUD = "CLOUDFLARE_API_TOKEN"
JEV = "TYPESAFE_API_KEY"
KEYS = R2 | {CLOUD, JEV}
STALE = KEYS | {"UNRELATED_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "AWS_SESSION_TOKEN",
                "ANTHROPIC_API_KEY", "TF_CLI_ARGS", "TF_LOG", "SECRETSPEC_PROVIDER"}

OP = """
import json, os, sys
from pathlib import Path
home = Path.home()
(home / "lookup").touch()
assert "stale" not in os.environ.values()
items = json.loads((home / "items").read_text())
args = sys.argv[1:]
if args == ["vault", "list", "--format", "json"]:
    print(json.dumps([dict(name="cbzehner", id="a"*26)]))
elif args == ["item", "list", "--vault", "cbzehner", "--format", "json"]:
    print(json.dumps([dict(id=i, title=title) for i, (title, _) in items.items()]))
elif args[:2] == ["item", "get"] and args[3:] == ["--vault", "cbzehner", "--format", "json"]:
    ids = [item["id"] for item in json.load(sys.stdin)] if args[2] == "-" else [args[2]]
    for i in ids:
        title, value = items[i]
        (home / i).touch()
        print(json.dumps(dict(id=i, title=title, fields=[
            dict(id="value", type="CONCEALED", label="value", value=value)])))
else:
    sys.exit(1)
"""

TARGET = """
import json, os, sys
from pathlib import Path
home = Path.home()
(home / "started").write_text(json.dumps([Path(sys.argv[0]).name, sys.argv[1:], dict(os.environ)]))
if sys.argv[2:3] == ["plan"]:
    Path(sys.argv[-1].removeprefix("-out=")).write_text("new")
    if (home / "race").exists():
        (home / "terraform/changes.tfplan").write_text("reviewed")
    sys.exit(1 if (home / "fail").exists() else 0)
sys.exit(42)
"""


@pytest.fixture
def run(tmp_path):
    home = tmp_path
    (home / "terraform").mkdir()
    (home / "bin").mkdir()
    for name in ("operator", "secretspec.toml"):
        shutil.copy(ROOT / name, home)
    for name in ("bash", "ln", "mktemp", "rm", "rmdir", "secretspec"):
        (home / "bin" / name).symlink_to(shutil.which(name))
    for name, script in (("op", OP), ("node", TARGET), ("terraform", TARGET),
                         ("uname", 'print("Darwin")')):
        path = home / "bin" / name
        path.write_text(f"#!{sys.executable} -S\n" + script)
        path.chmod(0o700)

    def invoke(command, keys=(), bad=None, invalid=False):
        items = {}
        for key in sorted(KEYS):
            profile = "jev" if key == JEV else "infrastructure"
            value = bad[1] if bad and bad[0] == key else f"synthetic-{key}"
            if value is not None:
                items[f"{len(items):026d}"] = [f"secretspec/swimfrancisco/{profile}/{key}", value]
        (home / "items").write_text(json.dumps(items))
        env = dict.fromkeys(STALE, "stale")
        env.update(HOME=str(home), PATH=str(home / "bin"))
        result = subprocess.run([home / "operator", *command.split()], cwd=home, env=env,
                                capture_output=True, stdin=subprocess.DEVNULL, timeout=15)
        assert b"synthetic-" not in result.stdout + result.stderr
        started = home / "started"
        if invalid:
            assert result.returncode and not (home / "lookup").exists() and not started.exists()
            return
        assert (home / "lookup").exists() == bool(keys), result.stderr
        if bad:
            assert result.returncode and not started.exists()
            return
        assert started.exists(), result.stderr
        tool, args, child = json.loads(started.read_text())
        assert {k: child[k] for k in STALE if k in child} == {k: f"synthetic-{k}" for k in keys}
        assert {title.split("/")[-1] for i, (title, _) in items.items() if (home / i).exists()} == set(keys)
        return result.returncode, tool, args

    return invoke


@pytest.mark.parametrize(("command", "keys", "target"), [
    ("jev", {JEV}, "node schedules/run.mjs"),
    ("jev --preview --only rec-park,ymca", {JEV}, "node schedules/run.mjs --preview --only rec-park,ymca"),
    ("infra init", R2, "terraform -chdir=terraform init -lockfile=readonly"),
    ("infra output", R2, "terraform -chdir=terraform output"),
    ("infra show", set(), "terraform -chdir=terraform show changes.tfplan"),
    ("infra apply", R2 | {CLOUD}, "terraform -chdir=terraform apply changes.tfplan"),
])
def test_task(run, tmp_path, command, keys, target):
    (tmp_path / "terraform/changes.tfplan").touch()
    code, tool, args = run(command, keys)
    assert code == 42
    assert [tool, *args] == target.split()


@pytest.mark.parametrize("action", ["plan", "bootstrap-plan"])
def test_plan(run, tmp_path, action):
    code, tool, args = run(f"infra {action}", R2 | {CLOUD})
    assert code == 0 and tool == "terraform"
    assert args[:2] == ["-chdir=terraform", "plan"]
    assert args[-1].startswith("-out=")
    targets = ["-target=cloudflare_workers_kv_namespace.conditions",
               "-target=cloudflare_workers_kv_namespace.conditions_preview",
               "-target=cloudflare_dns_record.www", "-target=cloudflare_ruleset.www_redirect"]
    assert args[2:-1] == (targets if action == "bootstrap-plan" else [])
    plan = tmp_path / "terraform/changes.tfplan"
    assert plan.read_text() == "new" and not plan.stat().st_mode & 0o077


@pytest.mark.parametrize("mode", ["race", "fail"])
def test_failed_plan(run, tmp_path, mode):
    (tmp_path / mode).touch()
    assert run("infra plan", R2 | {CLOUD})[0] != 0
    plan = tmp_path / "terraform/changes.tfplan"
    if mode == "race":
        assert plan.read_text() == "reviewed"
    else:
        assert not plan.exists()
    assert not list(plan.parent.glob(".plan.*"))


@pytest.mark.parametrize("key", sorted(KEYS))
@pytest.mark.parametrize("value", [None, "", "   "])
def test_denied(run, key, value):
    run("jev --preview" if key == JEV else "infra plan", {key}, bad=(key, value))


@pytest.mark.parametrize("command", ["infra apply", "infra show", "infra destroy", "infra plan -out=x",
                                     "infra apply -auto-approve", "jev --only --preview", "jev --other"])
def test_invalid_before_lookup(run, command):
    run(command, invalid=True)


def test_protect_existing_plan(run, tmp_path):
    plan = tmp_path / "terraform/changes.tfplan"
    plan.write_text("reviewed")
    run("infra plan", invalid=True)
    assert plan.read_text() == "reviewed"


@pytest.mark.parametrize("action", ["show", "plan", "apply"])
def test_reject_symlink(run, tmp_path, action):
    (tmp_path / "terraform/changes.tfplan").symlink_to(tmp_path / "items")
    run(f"infra {action}", invalid=True)


def test_guest_refuses_operator(run, tmp_path):
    (tmp_path / "bin/uname").write_text("#!/bin/sh\necho Linux\n")
    run("infra init", invalid=True)
