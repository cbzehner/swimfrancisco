from __future__ import annotations

import json
import hashlib
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from .publish import pager_job_payload
from .metrics import write_run_metrics
from .registry import BROWSER_SOURCES, HTTP_ACCESS_SOURCES, agent_owned_pools


def run_command(arguments: list[str], root: Path, *, timeout: int = 900) -> subprocess.CompletedProcess:
    return subprocess.run(arguments, cwd=root, capture_output=True, text=True, timeout=timeout, check=False)


_STDERR_DIAGNOSTICS = (
    ("i18n/dynamic-labels.toml is missing canonical display label(s):", "Missing canonical display label(s)"),
    ("i18n/dynamic-labels.toml is missing canonical display code(s):", "Missing canonical display code(s)"),
    ("spot reason_code must match by_source[source].code:", "Display reason code does not match its source label"),
    ("fatal: Authentication failed", "Git authentication failed"),
    ("fatal: unable to access", "Git could not access the remote"),
    ("npm error code ERESOLVE", "npm dependency resolution failed"),
    ("npm error code E401", "npm authentication failed"),
)


def _stderr_summary(stderr: str | None) -> str:
    # Public evidence must never include arbitrary subprocess output. Even an
    # otherwise recognizable diagnostic can contain a URL, token, or env dump.
    for line in reversed((stderr or "").splitlines()):
        line = line.strip().removeprefix("Error: ")
        for prefix, summary in _STDERR_DIAGNOSTICS:
            if line.startswith(prefix):
                return summary
    return "stderr withheld" if stderr else "no stderr"


class CommandFailure(RuntimeError):
    def __init__(self, arguments: list[str], exit_code: int | None, summary: str):
        command = arguments[0] if arguments[0] in {"git", "gh", "npm", "uv", "node"} else "subprocess"
        if command == "node" and arguments[1:2] in (
            ["scripts/generate-bulletin.mjs"], ["scripts/generate-i18n.mjs"], ["scripts/check-build-ci.mjs"],
        ):
            command += f" {arguments[1]}"
        if arguments[:5] == ["uv", "--project", "schedule-tools", "run", "--locked"] and arguments[5:7] in (
            ["schedules", "discover"], ["schedules", "publish-pending"], ["schedules", "prune"],
        ):
            command = f"schedules {arguments[6]}"
        self.details = {"command": command, "exit_code": exit_code, "stderr_summary": summary}
        exit_status = f" (exit {exit_code})" if exit_code is not None else ""
        super().__init__(f"{command} failed{exit_status}: {summary}")


def checked(arguments: list[str], root: Path, command=run_command, *, timeout: int = 900) -> str:
    try:
        result = command(arguments, root, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise CommandFailure(arguments, None, "command timed out") from None
    except OSError:
        raise CommandFailure(arguments, None, "could not start command") from None
    if result.returncode:
        raise CommandFailure(arguments, result.returncode, _stderr_summary(result.stderr))
    return result.stdout.strip()


# Every file a build attempt captured or extracted, so a retry pays for none
# of it twice. reviewed.json is deliberately absent: a publication decision
# carried into the retry would take its slug out of the review queue and the
# retry would then never write its schedule page.
REUSABLE_CAPTURE = re.compile(r"source\.(pdf|html|xlsx|csv|sha256)|openai-[a-z0-9-]+\.json|direct-[a-z0-9-]+\.json")


def copy_extraction_cache(previous: Path, current: Path, previous_base: str, command=run_command) -> None:
    """Reuse source captures, never prior publication decisions or concurrent edits."""
    for source in (previous / "data").glob("*/*/*"):
        if source.is_symlink() or not source.is_file():
            continue
        if not REUSABLE_CAPTURE.fullmatch(source.name):
            continue
        relative = source.relative_to(previous)
        target = current / relative
        changed = checked(["git", "diff", "--name-only", previous_base, "HEAD", "--", relative.as_posix()], current, command)
        if changed or target.is_symlink():
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)


SCHEDULES = ["uv", "--project", "schedule-tools", "run", "--locked"]
# Must pass before a commit. A failure belongs to a pool, so it holds that pool.
DATA_CHECKS = (
    ["node", "scripts/generate-i18n.mjs", "generate"],
    ["node", "scripts/generate-agent-data.mjs"],
    [*SCHEDULES, "pytest", "tests/test_reviewed_data.py", "-q"],
)
_POOL_PATH = re.compile(r"(?:data|content/spots)/([a-z0-9]+(?:-[a-z0-9]+)*)(?:/|\.md$)")


def hold_failing_pools(worktree: Path, command=run_command) -> list[str]:
    """Return changed pools to their committed state until the data checks pass.

    Every pool's change is set aside, then put back one at a time. A pool that
    breaks a check stays at the version already published. If the checks fail
    with no pool changes at all, no pool is at fault and the failure stands.
    """
    def passes() -> bool:
        return all(command(check, worktree, timeout=300).returncode == 0 for check in DATA_CHECKS)

    if passes():
        return []
    scope = ["-z", "--", "data", "content/spots"]
    tracked = checked(["git", "diff", "--name-only", "--no-renames", "HEAD", *scope], worktree, command)
    untracked = checked(["git", "ls-files", "--others", "--exclude-standard", *scope], worktree, command)
    changed: dict[str, list[str]] = {}
    for relative in filter(None, f"{tracked}\0{untracked}".split("\0")):
        match = _POOL_PATH.match(relative)
        if match and match[1] != "i18n":
            changed.setdefault(match[1], []).append(relative)

    def remove(relative: str) -> None:
        """Delete a file and the dirs it leaves empty: an empty capture dir is invalid."""
        path = worktree / relative
        path.unlink(missing_ok=True)
        for parent in path.parents:
            if parent == worktree or (parent.is_dir() and any(parent.iterdir())):
                break
            if parent.is_dir():
                parent.rmdir()

    def restore(slug: str) -> None:
        for relative in changed[slug]:
            remove(relative)
        tracked = checked(["git", "ls-files", "-z", "--", *changed[slug]], worktree, command)
        if tracked:
            checked(["git", "checkout", "HEAD", "--", *filter(None, tracked.split("\0"))], worktree, command)

    pending = {slug: {relative: path.read_bytes() if (path := worktree / relative).is_file() else None
                      for relative in paths} for slug, paths in changed.items()}
    for slug in changed:
        restore(slug)
    for check in DATA_CHECKS:
        checked(check, worktree, command, timeout=300)
    held = []
    for slug, files in sorted(pending.items()):
        for relative, content in files.items():
            if content is None:
                remove(relative)
            else:
                (worktree / relative).parent.mkdir(parents=True, exist_ok=True)
                (worktree / relative).write_bytes(content)
        if not passes():
            restore(slug)
            held.append(slug)
    return held


def leave_agent_pools(worktree: Path, build: dict, command=run_command) -> None:
    """Undo anything this run did to a pool the agents own, and stop reporting on it."""
    owned = agent_owned_pools(worktree)
    if not owned:
        return
    pages = [f"content/spots/{slug}.md" for slug in sorted(owned)]
    checked(["git", "checkout", "HEAD", "--", *pages], worktree, command)
    decisions = build["decisions"]
    decisions["published_slugs"] = [slug for slug in decisions["published_slugs"] if slug not in owned]
    decisions["flagged_set"] = [flag for flag in decisions["flagged_set"] if flag.split(":")[0] not in owned]
    decisions["recovery_actions"] = [item for item in decisions["recovery_actions"] if item.get("slug") not in owned]
    build["closure_reviews"] = [item for item in build["closure_reviews"] if item.get("slug") not in owned]


def save_evidence(root: Path, destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    receipt = root / "tmp/schedule-run/receipt.json"
    if receipt.is_file() and not receipt.is_symlink() and not receipt.parent.is_symlink():
        try:
            shutil.copyfile(receipt, destination / "receipt.json")
        except OSError:
            print("::warning::Could not archive the schedule receipt.")
    captures = root / "tmp/browser-capture"
    for source in captures.glob("**/*"):
        relative = source.relative_to(captures)
        if (source.is_symlink() or source.parent.is_symlink() or not source.is_file()
                or not re.fullmatch(r"results\.json|[a-z0-9-]+/(source\.html|rendered\.html|screenshot\.png|capture\.json)", relative.as_posix())):
            continue
        target = destination / "browser-capture" / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    attempts = root / "tmp/api-attempts"
    for source in attempts.glob("*/*.json"):
        if source.is_symlink() or source.parent.is_symlink() or not source.is_file():
            continue
        if not re.fullmatch(r"[a-f0-9]{32}/(request|response|transport)\.json", source.relative_to(attempts).as_posix()):
            continue
        target = destination / "api-attempts" / source.relative_to(attempts)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    for name in ("discovery-decisions.json", "discovery-report.md", "publish-pending.json", "publish-pending-report.md",
                 "extraction-report-direct.md", "extraction-report-direct.json", "extraction-report-openai.md", "extraction-report-openai.json"):
        source = root / "tmp" / name
        if source.is_file():
            shutil.copyfile(source, destination / name)
    for source in (root / "data").glob("*/*/*"):
        if source.is_symlink() or not source.is_file():
            continue
        if not re.fullmatch(r"source\.(pdf|html|csv|xlsx|sha256)|reviewed\.json|source-bundle\.json|openai-[a-z0-9-]+\.json|direct-[a-z0-9-]+\.json", source.name):
            continue
        target = destination / source.relative_to(root)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)


def wait_for_deployment(root: Path, commit: str, command=run_command, *, sleep=time.sleep, now=time.monotonic) -> None:
    deadline = now() + 1200
    for _ in range(61):
        remaining = deadline - now()
        if remaining <= 0:
            break
        try:
            result = command(["node", "scripts/smoke-production.mjs", f"--expected-commit={commit}", "--browser"],
                             root, timeout=max(1, min(240, int(remaining))))
            if result.returncode == 0 and now() < deadline:
                return
        except subprocess.TimeoutExpired:
            pass
        remaining = deadline - now()
        if remaining > 0:
            sleep(min(20, remaining))
    raise RuntimeError("Live deployment did not verify within twenty minutes; commit is not reported as published")


def closure_review_document(review: dict) -> str:
    notices = json.dumps({"issues": review["issues"], "notices": review["notices"]}, ensure_ascii=False, indent=2)
    fence = "`" * (max([len(value) for value in re.findall(r"`+", notices)] + [2]) + 1)
    source_name = Path(review["source_path"]).name
    source_label = "Source HTML" if source_name == "source.html" else "Source PDF"
    return (
        f"# Closure review: {review['slug']}\n\n"
        f"Source SHA-256: `{review['source_sha256']}`\n\n"
        f"[{source_label}]({source_name})\n\n"
        "This draft contains evidence only. It does not change published hours.\n"
        "Merging this note alone does not approve or resolve the closure.\n\n"
        "- [ ] Confirm closure dates, times, and affected programs against the official source.\n"
        "- [ ] If unclear, obtain clarification; do not infer all-day or facility-wide closure.\n"
        "- [ ] Add a corrected human-reviewed snapshot and content changes, then run the full checks.\n"
        "- [ ] Verify the live result after merging, or close this PR with a reason.\n\n"
        f"## Source notices and unresolved checks\n\n{fence}json\n{notices}\n{fence}\n"
    )


def open_closure_review_prs(root: Path, evidence: Path, command=run_command) -> list[dict]:
    result = json.loads((evidence / "result.json").read_text())
    if result.get("mode") != "publish":
        return []
    builds = result.get("builds") or []
    if not builds:
        return []
    published: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for review in builds[-1].get("closure_reviews", []):
        slug, digest = review.get("slug", ""), review.get("source_sha256", "")
        relative = Path(review.get("source_path", ""))
        source_extension = "html" if slug in BROWSER_SOURCES | HTTP_ACCESS_SOURCES else "pdf"
        if (not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug)
                or not re.fullmatch(r"[a-f0-9]{64}", digest)
                or not re.fullmatch(rf"data/{re.escape(slug)}/\d{{4}}-\d{{2}}-\d{{2}}-{digest[:12]}/source\.{source_extension}", relative.as_posix())
                or not isinstance(review.get("issues"), list) or not review["issues"]
                or not isinstance(review.get("notices"), list) or not review["notices"]):
            raise ValueError("Invalid closure review evidence")
        key = (slug, digest)
        if key in seen:
            continue
        seen.add(key)
        source = evidence / f"build-{len(builds)}" / relative
        if not source.resolve().is_relative_to(evidence.resolve()) or source.is_symlink():
            raise ValueError("Closure source escapes retained evidence")
        source_bytes = source.read_bytes()
        if hashlib.sha256(source_bytes).hexdigest() != digest:
            raise ValueError("Closure source does not match its recorded hash")
        branch = f"review/closures/{slug}-{digest[:12]}"
        existing = json.loads(checked(["gh", "pr", "list", "--head", branch, "--base", "main", "--state", "all",
                                       "--json", "url,state"], root, command))
        if existing:
            published.append({"slug": slug, "source_sha256": digest, **existing[0]})
            continue
        if source_extension == "html":
            open_reviews = json.loads(checked([
                "gh", "pr", "list", "--base", "main", "--state", "open",
                "--json", "headRefName,url,state", "--limit", "1000"], root, command))
            matching = [item for item in open_reviews
                        if item.get("state") == "OPEN" and re.fullmatch(
                            rf"review/closures/{re.escape(slug)}-[a-f0-9]{{12}}", item.get("headRefName", ""))]
            if matching:
                existing_review = sorted(matching, key=lambda item: item["headRefName"])[0]
                published.append({"slug": slug, "source_sha256": digest,
                                  "url": existing_review["url"], "state": existing_review["state"]})
                continue
        remote = checked(["git", "ls-remote", "--heads", "origin", f"refs/heads/{branch}"], root, command)
        if remote:
            raise RuntimeError("Closure review branch exists without a PR; preserve it for operator recovery")
        checked(["git", "fetch", "--no-tags", "origin", "main"], root, command)
        base = checked(["git", "rev-parse", "FETCH_HEAD"], root, command)
        worktree = Path(tempfile.mkdtemp(prefix="swimfrancisco-closure-review-")) / "checkout"
        checked(["git", "worktree", "add", "--detach", str(worktree), base], root, command)
        target = worktree / relative
        if not target.resolve().is_relative_to(worktree.resolve()) or target.is_symlink():
            raise ValueError("Closure target escapes the review worktree")
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() and target.read_bytes() != source_bytes:
            raise ValueError("Existing source differs; refusing to overwrite it")
        sidecar = target.with_name("source.sha256")
        if sidecar.is_symlink() or (sidecar.exists() and sidecar.read_text() != f"{digest}\n"):
            raise ValueError("Existing source hash differs; preserve the operator's work")
        target.write_bytes(source_bytes)
        sidecar.write_text(f"{digest}\n")
        note = target.with_name("closure-review.md")
        if note.exists() or note.is_symlink():
            raise ValueError("Closure review note already exists; preserve the operator's work")
        note.write_text(closure_review_document(review))
        paths = [relative.as_posix(), sidecar.relative_to(worktree).as_posix(), note.relative_to(worktree).as_posix()]
        checked(["git", "add", "--", *paths], worktree, command)
        staged = checked(["git", "diff", "--cached", "--name-only"], worktree, command).splitlines()
        if not staged or not set(staged).issubset(paths):
            raise ValueError("Closure PR may contain only its source document, hash, and review note")
        checked(["git", "-c", "user.name=Schedule automation", "-c", "user.email=schedules@swimfrancisco.com",
                 "commit", "-m", f"Review unclear closure notice for {slug}"], worktree, command)
        checked(["git", "push", "origin", f"HEAD:refs/heads/{branch}"], worktree, command)
        repository = checked(["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], root, command)
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            raise ValueError("Invalid repository identity")
        body = worktree / "tmp/closure-pr-body.md"
        body.parent.mkdir(exist_ok=True)
        source_label = "Source HTML" if relative.name == "source.html" else "Source PDF"
        body.write_text(note.read_text().replace(f"[{source_label}]({relative.name})",
                        f"[{source_label}](https://github.com/{repository}/blob/{branch}/{relative.as_posix()})"))
        url = checked(["gh", "pr", "create", "--draft", "--base", "main", "--head", branch,
                       "--title", f"Review unclear closure notice: {slug}", "--body-file", str(body)], worktree, command)
        published.append({"slug": slug, "source_sha256": digest, "url": url, "state": "OPEN"})
    return published


def _archived_usage(response: Path) -> tuple[int, int] | None:
    """Token counts from one archived response, or None when it is unusable."""
    try:
        body = json.loads(response.read_text())
    except (OSError, ValueError):
        return None
    usage = body.get("usage") if isinstance(body, dict) else None
    if not isinstance(usage, dict):
        return None
    counts = [usage.get("input_tokens"), usage.get("output_tokens")]
    if any(type(count) is not int or count < 0 for count in counts):
        return None
    return counts[0], counts[1]


def report_openai_usage(evidence: Path) -> None:
    """Summarize the run's paid requests from their archived usage, when GitHub asks.

    This runs in automate's finally, so it reports what the evidence supports and
    never raises: an unusable archive must not replace the failure that got here.
    A failed attempt archives its request and no response, so the request tally
    counts requests and only the answered ones contribute tokens.
    """
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary:
        return
    requests = sum(1 for _ in evidence.glob("build-*/api-attempts/*/request.json"))
    usages = [_archived_usage(response)
              for response in sorted(evidence.glob("build-*/api-attempts/*/response.json"))]
    input_tokens = sum(usage[0] for usage in usages if usage)
    output_tokens = sum(usage[1] for usage in usages if usage)
    try:
        with Path(summary).open("a") as stream:
            stream.write(f"OpenAI usage: {input_tokens} in / {output_tokens} out across {requests} requests\n")
    except OSError:
        pass


def automate(root: Path, *, mode: str, run_id: str, command=run_command, verify=wait_for_deployment) -> dict:
    if mode not in {"extract-only", "publish"} or not re.fullmatch(r"\d+-\d+", run_id):
        raise ValueError("Expected a supported mode and GitHub run-attempt identifier")
    if os.environ.get("SCHEDULES_AUTOMATION_ENABLED") != "true":
        raise ValueError("Automation is disabled; operator approval is required")
    if mode == "publish" and os.environ.get("SCHEDULES_AUTO_PROJECT") == "false":
        raise ValueError("Publication kill switch is active")
    state: dict = {"run_id": run_id, "mode": mode, "status": "running", "builds": [], "published_slugs": []}
    deadline = os.environ.get("SCHEDULES_JOB_DEADLINE", str(int(time.time()) + 110 * 60))
    if not re.fullmatch(r"[0-9]+", deadline):
        raise ValueError("Invalid publication job deadline")
    job_deadline = int(deadline)
    raw_command = command

    def bounded_command(arguments, cwd, *, timeout=900):
        remaining = int(job_deadline - time.time()) - 5 * 60
        if remaining <= 0:
            state["failure_code"] = "job_time_exhausted"
            raise RuntimeError("Job deadline reached; preserve time for evidence upload")
        return raw_command(arguments, cwd, timeout=min(timeout, remaining))

    command = bounded_command
    if checked(["git", "status", "--porcelain"], root, command):
        raise ValueError("Automation requires a clean checkout")
    evidence = root / "tmp" / "automation"
    if evidence.exists():
        raise ValueError("Automation evidence directory already exists; use a fresh checkout")
    evidence.mkdir(parents=True)
    def save_state() -> None:
        (evidence / "result.json").write_text(json.dumps(state, indent=2) + "\n")

    previous: Path | None = None
    previous_base = ""

    def notify(stage: str) -> None:
        # The worktree already has the candidate, dependencies and local evidence.
        # Never let a slow provider consume time reserved for smoke or archiving.
        if os.environ.get("GITHUB_ACTIONS") != "true":
            return
        if stage == "attention" and job_deadline - time.time() < 25 * 60 + 30:
            print("::warning::Skipped the early alert to preserve deployment verification time.")
            return
        try:
            result = raw_command(["node", "scripts/schedule-receipt.mjs", stage], worktree, timeout=30)
            if result.returncode == 0 and "::warning::" not in result.stdout:
                return
        except (OSError, subprocess.TimeoutExpired):
            pass
        print("::warning::Schedule notification failed.")

    def require_publication_time():
        # 22 minutes for promotion, 20 for live verification, five for evidence.
        if mode == "publish" and job_deadline - time.time() < 47 * 60:
            state["failure_code"] = "publication_time_exhausted"
            raise RuntimeError("Insufficient time remains for checked publication")

    started = time.monotonic()
    try:
        for build_number in (1, 2):
            require_publication_time()
            checked(["git", "fetch", "--no-tags", "origin", "main"], root, command)
            base = checked(["git", "rev-parse", "FETCH_HEAD"], root, command)
            if not re.fullmatch(r"[a-f0-9]{40}", base):
                raise RuntimeError("Remote main did not resolve to an exact commit")
            worktree = Path(tempfile.mkdtemp(prefix="swimfrancisco-publication-")) / "checkout"
            checked(["git", "worktree", "add", "--detach", str(worktree), base], root, command)
            build: dict = {"stage": "prepare", "base": base, "branch": f"auto/schedules/{run_id}-{build_number}", "commands": {}, "command_seconds": {}}
            state["builds"].append(build)
            save_state()
            try:
                if previous:
                    copy_extraction_cache(previous, worktree, previous_base, command)
                checked(["npm", "ci"], worktree, command)
                checked(["uv", "--project", "schedule-tools", "sync", "--locked"], worktree, command)
                schedules = [*SCHEDULES, "schedules"]
                for name, arguments, required in (
                    ("discover", schedules + ["discover"], True),
                    ("browser", ["node", "scripts/capture-schedules.mjs"], False),
                    ("direct", schedules + ["extract", "--direct"], False),
                    ("openai", schedules + ["extract", "--provider", "openai", "--no-discover"], False),
                ):
                    require_publication_time()
                    build["stage"] = name
                    save_state()
                    command_started = time.monotonic()
                    result = command(arguments, worktree, timeout=160 if name == "browser" else 1800)
                    build["command_seconds"][name] = round(time.monotonic() - command_started, 3)
                    build["commands"][name] = result.returncode
                    if required and result.returncode:
                        raise CommandFailure(arguments, result.returncode, _stderr_summary(result.stderr))
                build["closure_reviews"] = []
                for provider in ("openai", "direct"):
                    closure_report = worktree / f"tmp/extraction-report-{provider}.json"
                    if closure_report.exists():
                        build["closure_reviews"].extend(json.loads(closure_report.read_text()).get("closure_reviews", []))
                save_state()
                if mode == "extract-only":
                    state["status"] = "extracted"
                    return state
                build["stage"] = "publication"
                save_state()
                checked(schedules + ["publish-pending"], worktree, command)
                publication = json.loads((worktree / "tmp/publish-pending.json").read_text())
                build["closure_reviews"].extend(item["closure_review"] for item in publication.get("refused", []) if item.get("closure_review"))
                build["decisions"] = pager_job_payload(worktree / "tmp")
                # Retention deletes whole capture dirs, and a capture held for
                # closure review is source bytes with no artifact. Its evidence
                # is on disk before prune runs, so the review PR can still read
                # those bytes back whatever retention decides about the dir.
                save_evidence(worktree, evidence / f"build-{build_number}")
                checked(schedules + ["prune"], worktree, command)
                leave_agent_pools(worktree, build, command)
                held = hold_failing_pools(worktree, command)
                decisions = build["decisions"]
                decisions["published_slugs"] = [slug for slug in decisions["published_slugs"] if slug not in held]
                decisions["flagged_set"] = sorted({*decisions["flagged_set"], *(f"{slug}:data_check_failed" for slug in held)})
                checked(["node", "scripts/generate-bulletin.mjs"], worktree, command)
                checked(["node", "scripts/generate-i18n.mjs", "generate"], worktree, command)
                build["stage"] = "stage"
                save_state()
                staged = json.loads(checked(["node", "scripts/check-build-ci.mjs", "stage"], worktree, command))
                build["paths"] = staged["paths"]
                if not staged["changed"]:
                    state["status"] = "unchanged"
                    return state
                checked(["git", "-c", "user.name=Schedule automation", "-c", "user.email=schedules@swimfrancisco.com",
                         "commit", "-m", "Refresh verified swimming schedules"], worktree, command)
                build["candidate"] = checked(["git", "rev-parse", "HEAD"], worktree, command)
                if not re.fullmatch(r"[a-f0-9]{40}", build["candidate"]):
                    raise RuntimeError("Invalid candidate commit")
                build["stage"] = "promotion"
                build["promotion"] = {"status": "not_started", "failure_code": "promotion_failed"}
                save_state()
                require_publication_time()
                try:
                    result = command(["node", "scripts/check-build-ci.mjs", "promote", base, build["branch"],
                                      "--receipt=tmp/promotion.json"], worktree, timeout=1320)
                except subprocess.TimeoutExpired:
                    state["failure_code"] = "promotion_timeout"
                    result = subprocess.CompletedProcess([], 1)
                receipt = worktree / "tmp/promotion.json"
                receipt_valid = True
                try:
                    if receipt.is_file():
                        promotion = json.loads(receipt.read_text())
                        # Only typed, credential-free fields enter retained evidence.
                        if (not isinstance(promotion, dict)
                                or promotion.get("status") not in {"failed", "waiting", "stale", "promoted"}
                                or promotion.get("commit", build["candidate"]) != build["candidate"]
                                or promotion.get("failure_code") not in {None, "ci_failed", "ci_timeout", "promotion_failed"}
                                or promotion.get("ci_status") not in {None, "queued", "in_progress", "completed", "waiting", "requested", "pending"}
                                or promotion.get("ci_conclusion") not in {None, "success", "failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", "stale"}
                                or (promotion.get("check_url") is not None and not re.fullmatch(
                                    r"https://github\.com/cbzehner/swimfrancisco/actions/runs/[1-9][0-9]*", promotion["check_url"]))):
                            raise ValueError("Invalid promotion receipt")
                        build["promotion"] = {key: promotion[key] for key in
                            ("status", "commit", "check_url", "failure_code", "ci_status", "ci_conclusion") if key in promotion}
                except (OSError, ValueError, TypeError):
                    receipt_valid = False
                    state.setdefault("failure_code", "invalid_promotion_receipt")
                    result = subprocess.CompletedProcess([], 1)
                promotion = build["promotion"]
                if result.returncode not in (0, 2):
                    # A failed or killed child can have completed the main push. Reconcile
                    # read-only, but require its exact-CI success evidence too.
                    try:
                        remote = command(["git", "ls-remote", "--heads", "origin", "refs/heads/main"], worktree, timeout=15)
                        fields = remote.stdout.strip().split() if remote.returncode == 0 else []
                        main = fields[0] if len(fields) == 2 and fields[1] == "refs/heads/main" else None
                    except subprocess.TimeoutExpired:
                        main = None
                    build["promotion"]["main_state"] = "candidate" if main == build["candidate"] else "different" if main else "unknown"
                    if (main == build["candidate"] and promotion.get("commit") == build["candidate"]
                            and promotion.get("ci_status") == "completed" and promotion.get("ci_conclusion") == "success"
                            and promotion.get("check_url")):
                        build["promotion"].update(status="promoted", failure_code=None, reconciled=True)
                        promotion = build["promotion"]
                        state.pop("failure_code", None)
                        result = subprocess.CompletedProcess([], 0)
                if result.returncode not in (0, 2):
                    build["promotion"]["status"] = "failed"
                    state.setdefault("failure_code", promotion.get("failure_code") or "promotion_failed")
                    raise RuntimeError("Exact-commit CI or main promotion failed" if receipt_valid else "Invalid promotion receipt")
                if result.returncode == 2 and promotion["status"] == "stale":
                    if build_number == 2:
                        raise RuntimeError("Main moved during both checked builds; no stale update was pushed")
                    previous, previous_base = worktree, base
                    continue
                if promotion["status"] != "promoted" or not re.fullmatch(r"[a-f0-9]{40}", promotion.get("commit", "")):
                    raise RuntimeError("Invalid promotion receipt")
                state["status"] = "promoted"
                save_state()
                build["stage"] = "deployment"
                build["deployment"] = {"status": "unverified", "commit": promotion["commit"]}
                save_state()
                notify("attention")
                verify(worktree, promotion["commit"], command)
                build["deployment"]["status"] = "verified"
                build["stage"] = "complete"
                state["status"] = "published"
                state["published_slugs"] = build["decisions"]["published_slugs"]
                state["deployment_url"] = "https://swimfrancisco.com/agent/build.json"
                notify("live")
                return state
            except Exception:
                if build["stage"] in {"promotion", "deployment"}:
                    notify("failed")
                raise
            finally:
                save_evidence(worktree, evidence / f"build-{build_number}")
    except Exception as error:
        state["status"] = "failed"
        state["error_type"] = type(error).__name__
        if isinstance(error, CommandFailure):
            state["command_failure"] = error.details
        stage = state["builds"][-1].get("stage", "prepare") if state["builds"] else "prepare"
        state.setdefault("failure_code", "deployment_unverified" if stage == "deployment" else f"{stage}_failed")
        raise
    finally:
        state["elapsed_seconds"] = round(time.monotonic() - started, 3)
        save_state()
        report_openai_usage(evidence)
        write_run_metrics(evidence, state)
