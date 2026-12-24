from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import date as _date
from pathlib import Path
from types import MappingProxyType

from ._time import pacific_today
from .discover import collapse_grid_candidates, view_id_from_url
from .envelope import EnvelopeValidationError, validate_envelope
from .reviewed_snapshots import payloads_equivalent
from .merge import read_schedule_snapshot
from .paths import (
    CONTENT_SPOTS_DIR,
    DATA_DIR,
    all_review_dirs,
    parse_review_dir_name,
    relative_to_repo,
)
from .project import ProjectError, project
from .validate import validate


def parse_view_id(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return None


def kept_grid_ids(decision: dict | None) -> set[int]:
    if not isinstance(decision, dict):
        return set()
    items = list(decision.get("candidates") or []) + list(
        decision.get("extra_candidates") or []
    )
    ids: set[int] = set()
    for item in collapse_grid_candidates(items):
        view_id = parse_view_id(item.get("view_id"))
        if view_id is not None:
            ids.add(view_id)
    return ids


@dataclass(frozen=True)
class DecisionSet:
    by_slug: Mapping[str, dict]

    @classmethod
    def from_items(cls, items: list[object]) -> DecisionSet:
        by_slug: dict[str, dict] = {}
        for item in items:
            if not isinstance(item, dict):
                continue
            slug = item.get("slug")
            if isinstance(slug, str) and slug and slug not in by_slug:
                by_slug[slug] = item
        return cls(by_slug=MappingProxyType(by_slug))

    @classmethod
    def load(cls, path: Path) -> DecisionSet:
        if not path.is_file():
            return cls.from_items([])
        try:
            data = json.loads(path.read_text())
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return cls.from_items([])
        if not isinstance(data, list):
            return cls.from_items([])
        return cls.from_items(data)

    def get(self, slug: str) -> dict | None:
        return self.by_slug.get(slug)

    def __iter__(self):
        return iter(self.by_slug.values())

    @property
    def sequential_slugs(self) -> tuple[str, ...]:
        return tuple(
            slug for slug, decision in self.by_slug.items() if len(kept_grid_ids(decision)) >= 2
        )

    @property
    def blocking_slugs(self) -> frozenset[str]:
        return frozenset(
            slug for slug, decision in self.by_slug.items() if decision.get("blocking")
        )


@dataclass(frozen=True)
class ReviewCandidate:
    slug: str
    pdf_sha256: str
    review_dir: Path
    source_path: Path
    fetch_date: str  # YYYY-MM-DD derived from the review-dir name prefix
    payload: Mapping[str, object] = field(default_factory=dict, compare=False)
    source_url: str = ""
    view_id: int | None = None
    extracted_at: str = ""
    bundle_sha256: str = ""

    @property
    def source_identity(self) -> str:
        return self.bundle_sha256 or self.pdf_sha256

    @property
    def recency_key(self) -> tuple[str, str, str]:
        return (self.fetch_date, self.extracted_at, self.review_dir.name)


_PROVIDER_JSON_EXCLUDES = {"reviewed.json", "source-bundle.json"}


def _provider_json_paths(review_dir: Path) -> list[Path]:
    return sorted(
        p for p in review_dir.glob("*.json") if p.name not in _PROVIDER_JSON_EXCLUDES
    )


def _new_direct_observation(slug: str, reviewed: dict, artifact: dict) -> bool:
    """Queue a later observation of the same page. Publication still verifies the current run."""
    from .registry import BROWSER_SOURCES, HTTP_ACCESS_SOURCES

    if reviewed.get("attested_by") != "agent-reference" or reviewed.get("slug") != slug:
        return False
    browser = artifact.get("model") == "browser-html"
    if not browser and (slug not in HTTP_ACCESS_SOURCES
                        or HTTP_ACCESS_SOURCES[slug][1] != reviewed.get("source_pdf_url")):
        return False
    previous = reviewed.get("direct_source")
    current = artifact["details"]["direct_source"]
    try:
        for source in (previous, current):
            if (source["sha256"] != reviewed["pdf_sha256"] or source["sha256"] != artifact["pdf_sha256"]
                    or source["requested_url"] != reviewed["source_pdf_url"]
                    or source["requested_url"] != artifact["source_pdf_url"]
                    or (browser and source is current and source["configuration"]["capture"]["method"] != "cloudflare_browser")):
                return False
        if browser and previous["configuration"].get("capture", {}).get("method") != "cloudflare_browser":
            if (slug not in BROWSER_SOURCES or BROWSER_SOURCES[slug][1] != previous["requested_url"]
                    or previous["configuration"].get("method") != "reviewed-public-html"):
                return False
        return _date.fromisoformat(previous["observed_on"]) < _date.fromisoformat(current["observed_on"])
    except (KeyError, TypeError, ValueError):
        return False


def find_review_candidates(
    *,
    data_root: Path = DATA_DIR,
    only_slug: str | None = None,
) -> list[ReviewCandidate]:
    """Return review candidates ordered by fetch date (oldest first), then slug.

    New provider artifacts and changed current production extractions can be
    candidates. Refreshing a city attestation requires an earlier CI review;
    human and legacy city reviews remain authoritative.
    """
    if not data_root.is_dir():
        return []

    candidates: list[ReviewCandidate] = []
    for slug_dir in sorted(data_root.iterdir()):
        if not slug_dir.is_dir():
            continue
        slug = slug_dir.name
        if only_slug is not None and slug != only_slug:
            continue
        for review_dir in all_review_dirs(slug, root=data_root):
            parsed = parse_review_dir_name(review_dir.name)
            if parsed is None:
                continue
            fetch_date, _ = parsed
            try:
                artifact = json.loads(_pick_provider_artifact(review_dir).read_text())
            except (OSError, json.JSONDecodeError, FileNotFoundError):
                continue
            if not isinstance(artifact, dict):
                continue
            reviewed_file = review_dir / "reviewed.json"
            if reviewed_file.exists():
                try:
                    reviewed = json.loads(reviewed_file.read_text())
                except (OSError, json.JSONDecodeError):
                    continue
                if not isinstance(reviewed, dict):
                    continue
                if artifact.get("provider") == "direct" and artifact.get("details", {}).get("direct_source") and (
                    reviewed.get("attested_by") == "ci" or _new_direct_observation(slug, reviewed, artifact)
                ):
                    if reviewed.get("direct_source") == artifact["details"]["direct_source"] and reviewed.get("payload") == artifact.get("payload"):
                        continue
                elif artifact.get("provider") == "openai" and reviewed.get("attested_by") == "ci":
                    from .paths import PROMPT_PATH
                    from .providers.openai_provider import API_MODEL, extraction_configuration
                    if (artifact.get("model") != API_MODEL
                            or artifact.get("details", {}).get("configuration") != extraction_configuration(PROMPT_PATH.read_text())
                            or reviewed.get("payload") == artifact.get("payload")):
                        continue
                else:
                    continue
            full_sha = artifact.get("bundle_sha256", artifact.get("pdf_sha256"))
            if not isinstance(full_sha, str) or len(full_sha) != 64:
                continue
            payload_raw = artifact.get("payload")
            payload = dict(payload_raw) if isinstance(payload_raw, dict) else {}
            source_url = artifact.get("source_pdf_url") or artifact.get("pdf_url") or ""
            if not isinstance(source_url, str):
                source_url = ""
            extracted_at = artifact.get("extracted_at")
            if not isinstance(extracted_at, str):
                extracted_at = ""
            candidates.append(
                ReviewCandidate(
                    slug=slug,
                    pdf_sha256=artifact.get("pdf_sha256", ""),
                    bundle_sha256=artifact.get("bundle_sha256", ""),
                    review_dir=review_dir,
                    source_path=_source_path(review_dir),
                    fetch_date=fetch_date,
                    payload=MappingProxyType(payload),
                    source_url=source_url,
                    view_id=view_id_from_url(source_url) if source_url else None,
                    extracted_at=extracted_at,
                )
            )
    candidates.sort(key=lambda c: (c.fetch_date, c.slug))
    return candidates


def carry_forward_review(
    *,
    slug: str,
    review_dir: Path,
    pdf_sha256: str,
    source_pdf_url: str,
    payload: dict,
    ignore_effective_start: bool,
    data_root: Path = DATA_DIR,
) -> Path | None:
    """Re-use an existing attestation for an identical payload.

    When a new source capture extracts a payload byte-equal to the pool's
    most recent attested payload, a prior attestor has already signed this
    exact schedule — the source merely churned. Write ``reviewed.json`` into
    the new capture dir (same envelope, new source sha, ``carried_from``
    provenance) so the pool never enters the review queue. Copies the prior
    ``attested_by`` (or omits it on legacy files). Any payload difference
    returns None and review proceeds as usual.

    ``ignore_effective_start`` is for direct extractors, which stamp
    ``payload.effective_start`` with the fetch date; the field is
    clock-derived there, not source-derived, so it must not block a carry.
    """
    if (review_dir / "reviewed.json").exists():
        return None
    prior = _latest_reviewed_snapshot(slug, exclude_dir=review_dir, data_root=data_root)
    if prior is None:
        return None
    prior_path, prior_envelope = prior

    ignore = frozenset({"effective_start"}) if ignore_effective_start else frozenset()
    if not payloads_equivalent(payload, prior_envelope.get("payload", {}), ignore=ignore):
        return None

    envelope = {
        **prior_envelope,
        "pdf_sha256": pdf_sha256,
        "source_pdf_url": source_pdf_url,
        "carried_from": relative_to_repo(prior_path),
    }
    validate_envelope(envelope)

    target = review_dir / "reviewed.json"
    target.write_text(json.dumps(envelope, indent=2) + "\n")
    return target


def _latest_reviewed_snapshot(
    slug: str, *, exclude_dir: Path, data_root: Path
) -> tuple[Path, dict] | None:
    for review_dir in reversed(all_review_dirs(slug, root=data_root)):
        if review_dir.resolve() == exclude_dir.resolve():
            continue
        reviewed_file = review_dir / "reviewed.json"
        if not reviewed_file.exists():
            continue
        try:
            envelope = json.loads(reviewed_file.read_text())
            validate_envelope(envelope)
        except (OSError, json.JSONDecodeError, EnvelopeValidationError):
            continue
        return reviewed_file, envelope
    return None


def _source_path(review_dir: Path) -> Path:
    for name in ("source-bundle.json", "source.pdf", "source.csv", "source.html"):
        path = review_dir / name
        if path.exists():
            return path
    return review_dir / "source.pdf"


_PROVIDER_PREFERENCE = ("openai",)


def _pick_provider_artifact(review_dir: Path) -> Path:
    """Prefer the production provider, then the newest artifact by mtime."""
    provider_paths: dict[str, list[Path]] = {}
    for path in _provider_json_paths(review_dir):
        provider = path.name.split("-", 1)[0]
        provider_paths.setdefault(provider, []).append(path)

    for preferred in _PROVIDER_PREFERENCE:
        if preferred in provider_paths:
            return sorted(provider_paths[preferred], key=lambda p: p.stat().st_mtime)[-1]

    all_paths = [p for paths in provider_paths.values() for p in paths]
    if not all_paths:
        raise FileNotFoundError(f"No provider artifacts found in {review_dir}")
    return max(all_paths, key=lambda p: p.stat().st_mtime)


def draft_envelope(
    *,
    candidate: ReviewCandidate,
    today: _date | None = None,
    attested_by: str = "human",
) -> dict:
    """Build an unsaved reviewed-snapshot envelope from a provider artifact."""
    today = today or pacific_today()
    provider_path = _pick_provider_artifact(candidate.review_dir)
    provider_payload = json.loads(provider_path.read_text())
    source_pdf_url = (
        provider_payload.get("source_pdf_url")
        or provider_payload.get("pdf_url")
        or ""
    )
    payload = provider_payload.get("payload", {})

    identity = ({"bundle_sha256": candidate.bundle_sha256, "source_bundle": provider_payload["source_bundle"]}
                if candidate.bundle_sha256 else {"pdf_sha256": candidate.pdf_sha256, "source_pdf_url": source_pdf_url})
    return {
        **identity,
        **({"direct_source": provider_payload["details"]["direct_source"]}
           if provider_payload.get("provider") == "direct" and provider_payload.get("details", {}).get("direct_source") else {}),
        "slug": candidate.slug,
        "reviewed_at": today.isoformat(),
        "attested_by": attested_by,
        "payload": payload,
    }



class FinalizeError(RuntimeError):
    """Raised when finalizing a draft fails; message is reviewer-facing."""


def finalize_draft(
    *,
    reviewed_json_path: Path,
    content_spots_dir: Path = CONTENT_SPOTS_DIR,
) -> Path:
    """Validate `reviewed.json` in place and project it into content/spots/<slug>.md.

    No rename: `reviewed.json` IS the final file. Returns the reviewed.json
    path on success. On any failure, raises FinalizeError and leaves the
    file unchanged on disk.
    """
    try:
        raw = json.loads(reviewed_json_path.read_text())
    except json.JSONDecodeError as exc:
        raise FinalizeError(f"{reviewed_json_path}: invalid JSON: {exc.msg} at line {exc.lineno}") from exc
    except OSError as exc:
        raise FinalizeError(f"{reviewed_json_path}: cannot read: {exc}") from exc

    if not isinstance(raw, dict):
        raise FinalizeError(f"{reviewed_json_path}: envelope must be a JSON object")

    try:
        validate_envelope(raw)
    except EnvelopeValidationError as exc:
        raise FinalizeError(f"schema: {exc}") from exc

    slug = raw["slug"]
    prior_sessions_count = 0
    md_path = content_spots_dir / f"{slug}.md"
    if md_path.exists():
        snapshot = read_schedule_snapshot(md_path)
        prior_sessions_count = len(snapshot.get("sessions") or [])

    payload = raw.get("payload", {})
    if prior_sessions_count and raw.get("direct_source"):
        from .registry import allows_access_transition, load_registry
        from .direct_sources import DirectSourceError, verify_direct_artifact
        entry = next((item for item in load_registry() if item.slug == slug), None)
        if (entry and entry.auto_publish and allows_access_transition(
                slug, entry.source_kind, entry.pdf_url, entry.source_status, payload)):
            try:
                artifact = json.loads(_pick_provider_artifact(reviewed_json_path.parent).read_text())
                source = artifact.get("details", {}).get("direct_source", {})
                verified = (artifact.get("payload") == payload and source == raw["direct_source"]
                            and source.get("requested_url") == entry.pdf_url
                            and verify_direct_artifact(artifact, _source_path(reviewed_json_path.parent), today=pacific_today())["ok"])
            except (OSError, ValueError, KeyError, TypeError, DirectSourceError):
                verified = False
            if verified:
                prior_sessions_count = 0
    result = validate(payload, prior_sessions_count=prior_sessions_count)
    if not result.ok:
        raise FinalizeError("; ".join(v.message for v in result.violations))

    try:
        project(
            slug=slug,
            reviewed_json_path=reviewed_json_path,
            content_spots_dir=content_spots_dir,
        )
    except ProjectError as exc:
        raise FinalizeError(
            f"reviewed.json at {reviewed_json_path} validated, but projection failed: {exc}. "
            f"Re-run `schedules project {slug}` to finish."
        ) from exc

    return reviewed_json_path
