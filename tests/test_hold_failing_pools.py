"""One pool's bad data must never stop the other pools from publishing."""
import subprocess
import sys

import pytest

from schedules import automation
from schedules.automation import CommandFailure, hold_failing_pools, leave_agent_pools

CHECK = """
import pathlib, sys
files = [p for r in ("data", "content", "shared") for p in pathlib.Path(r).rglob("*") if p.is_file()]
empty = [p for p in pathlib.Path("data").rglob("*") if p.is_dir() and not any(p.iterdir())]
sys.exit(bool(empty) or any("BROKEN" in p.read_text() for p in files))
"""


@pytest.fixture
def repo(tmp_path, monkeypatch):
    def git(*args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=tmp_path, check=True, capture_output=True)

    def write(relative, text):
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    git("init", "-q")
    write("shared/labels.toml", "labels")
    for slug in ("bad-pool", "good-pool"):
        write(f"content/spots/{slug}.md", "published")
        write(f"data/{slug}/2026-11-01-aaaaaaaaaaaa/reviewed.json", "published")
    git("add", "-A")
    git("commit", "-qm", "published")
    monkeypatch.setattr(automation, "DATA_CHECKS", ([sys.executable, "-c", CHECK],))
    return tmp_path, write


def test_only_the_pool_that_breaks_a_check_is_held(repo):
    root, write = repo
    write("content/spots/good-pool.md", "new hours")
    write("data/good-pool/2026-11-13-bbbbbbbbbbbb/reviewed.json", "new hours")
    (root / "data/good-pool/2026-11-01-aaaaaaaaaaaa/reviewed.json").unlink()
    (root / "data/good-pool/2026-11-01-aaaaaaaaaaaa").rmdir()  # A capture dir without files is invalid.
    write("content/spots/bad-pool.md", "BROKEN hours")
    write("data/bad-pool/2026-11-13-cccccccccccc/reviewed.json", "BROKEN hours")
    write("data/new-pool/2026-11-13-dddddddddddd/source.html", "first capture")

    assert hold_failing_pools(root) == ["bad-pool"]
    assert (root / "content/spots/good-pool.md").read_text() == "new hours"
    assert (root / "data/good-pool/2026-11-13-bbbbbbbbbbbb/reviewed.json").exists()
    assert not (root / "data/good-pool/2026-11-01-aaaaaaaaaaaa/reviewed.json").exists()
    assert (root / "data/new-pool/2026-11-13-dddddddddddd/source.html").exists()
    assert (root / "content/spots/bad-pool.md").read_text() == "published"
    assert not (root / "data/bad-pool/2026-11-13-cccccccccccc").exists()


def test_passing_data_is_left_alone(repo):
    root, write = repo
    write("content/spots/good-pool.md", "new hours")
    assert hold_failing_pools(root) == []
    assert (root / "content/spots/good-pool.md").read_text() == "new hours"


def test_a_fault_outside_the_pools_still_stops_the_run(repo):
    root, write = repo
    write("content/spots/good-pool.md", "new hours")
    write("shared/labels.toml", "BROKEN")
    with pytest.raises(CommandFailure):
        hold_failing_pools(root)


def test_the_old_pipeline_cannot_change_a_pool_the_agents_own(repo):
    root, write = repo
    write("schedules/publishers.toml", """
[[publisher]]
id = "city"
live = true
pools = [{ id = "bad-pool", name = "Bad" }]
[[publisher]]
id = "gym"
pools = [{ id = "good-pool", name = "Good" }]
""")
    for slug in ("bad-pool", "good-pool"):
        write(f"content/spots/{slug}.md", "old pipeline")
    build = {"closure_reviews": [{"slug": "bad-pool"}, {"slug": "good-pool"}], "decisions": {
        "published_slugs": ["bad-pool", "good-pool"], "flagged_set": ["bad-pool:x", "good-pool:y"],
        "recovery_actions": [{"slug": "bad-pool"}, {"slug": "good-pool"}]}}
    leave_agent_pools(root, build)
    assert (root / "content/spots/bad-pool.md").read_text() == "published"
    assert (root / "content/spots/good-pool.md").read_text() == "old pipeline"
    assert build == {"closure_reviews": [{"slug": "good-pool"}], "decisions": {
        "published_slugs": ["good-pool"], "flagged_set": ["good-pool:y"], "recovery_actions": [{"slug": "good-pool"}]}}
