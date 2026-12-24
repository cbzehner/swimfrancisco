from __future__ import annotations

import hashlib
import json
import traceback
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Literal

from .artifacts import save_artifact_bundle, skip_if_fresh, save_pool_bundle
from .recovery import failure_code
from .delta import check_delta
from .direct_sources import extract_direct
from .direct_sources.errors import CapturedClosureReviewRequired
from .envelope import AttestationCarried, parse_attestation
from .discover import (
    absolute_view_url,
    collapse_grid_candidates,
    discover_all,
    rec_park_entries,
)
from .fetch import fetch_pdf
from .grounding import source_publication_coverage, source_window
from .merge import _normalized_schedule_payload, read_schedule_snapshot
from .models import Aborted, Extracted, PoolEntry, PoolResult, ReviewNote, Skipped, Unchanged, Violation
from .paths import CONTENT_SPOTS_DIR, DATA_DIR, PROMPT_PATH, REPORT_PATHS, TMP_DIR, artifact_path, reviewed_path, relative_to_repo
from .providers import extract as extract_with_provider
from .providers.openai_provider import API_MODEL, ClosureReviewRequired, extraction_configuration, verify_artifact
from .registry import agent_owned_pools, load_registry
from .review import DecisionSet, carry_forward_review, parse_view_id
from .reviewed_snapshots import load_reviewed_snapshot_from_path
from .report import discovery_notes_from_decisions, write_report
from .schema import EXTRACTION_SCHEMA
from .signals import analyze_page_texts, extract_page_texts, inspect_pdf_source, source_notes_for_signals
from .validate import validate

SourceMode = Literal["direct", "openai"]
ProviderMode = Literal["openai"]


@dataclass(frozen=True)
class DiscoverAndExpand:
    pass


@dataclass(frozen=True)
class ExpandFromDecisions:
    decisions: DecisionSet


@dataclass(frozen=True)
class PinOverride:
    url: str


@dataclass(frozen=True)
class DirectRun:
    slugs: tuple[str, ...] | None
    force: bool


@dataclass(frozen=True)
class PdfRun:
    provider: ProviderMode
    slugs: tuple[str, ...] | None
    force: bool
    urls: DiscoverAndExpand | ExpandFromDecisions | PinOverride


RunCommand = DirectRun | PdfRun


@dataclass(frozen=True)
class ReusePolicy:
    same_dir_reviewed: bool
    provider_artifact: bool
    carry_forward: bool


def reuse_policy(command: RunCommand) -> ReusePolicy:
    if command.force:
        return ReusePolicy(
            same_dir_reviewed=False,
            provider_artifact=False,
            carry_forward=True,
        )
    return ReusePolicy(
        same_dir_reviewed=True,
        provider_artifact=True,
        carry_forward=True,
    )


def parse_provider(value: str) -> ProviderMode:
    if value == "openai":
        return value
    raise ValueError(f"Unsupported provider {value!r}; expected 'openai'.")


def compute_exit_code(results: list[PoolResult]) -> int:
    """Non-zero when any pool failed. Partial failure must not exit 0."""
    return 1 if any(_failed(result) for result in results) else 0


def _failed(result: PoolResult) -> bool:
    """A pool counts as failed if the run aborted or validation refused."""
    if isinstance(result, Aborted):
        return True
    if isinstance(result, Extracted):
        return result.catastrophic
    return False


def _identity_kwargs(entry: PoolEntry) -> dict:
    return {
        "slug": entry.slug,
        "official_page_url": entry.official_page_url,
        "pdf_url": entry.pdf_url,
        "source_status": entry.source_status,
    }


def _build_unchanged(entry: PoolEntry, *, pdf_sha256: str, page_count: int, reviewed_file: Path) -> Unchanged:
    envelope = load_reviewed_snapshot_from_path(
        reviewed_file, expected_slug=entry.slug, expected_sha=pdf_sha256
    )
    payload = envelope["payload"]
    review_notes = []
    attestation = parse_attestation(envelope)
    if isinstance(attestation, AttestationCarried):
        review_notes.append(
            ReviewNote(
                kind="review_carried_forward",
                message=f"attestation carried forward from {attestation.from_path}",
                severity="info",
            )
        )
    return Unchanged(
        **_identity_kwargs(entry),
        provider="reviewed-snapshot",
        model="manual-review",
        pdf_sha256=pdf_sha256,
        page_count=page_count,
        sessions_count=len(payload.get("sessions") or []),
        closures_count=len(payload.get("closures") or []),
        effective_start=str(payload.get("effective_start") or ""),
        schedule_basis=payload.get("schedule_basis"),
        review_notes=review_notes,
        artifact_paths={"reviewed-snapshot": str(reviewed_file)},
    )


def seasonal_pause(decision: dict, spots: Path, today) -> bool:
    """While Mission is closed, ignore only missing grids and unrelated nearby records."""
    if (decision.get("slug") != "mission-community-pool" or not decision.get("blocking")
            or decision.get("reason") not in {"empty_table", "no_session_grid"}
            or decision.get("unfetched_persisted")):
        return False
    for item in decision.get("candidates", []) + decision.get("extra_candidates", []):
        if item.get("source") != "band" or item.get("kind") != "other" or not item.get("pdf_sha256"):
            return False
    path = spots / "mission-community-pool.md"
    active = read_schedule_snapshot(path) if path.is_file() else {}
    return (active.get("schedule_basis") == "temporarily_closed"
            and active["effective_start"] <= today.isoformat() <= active["effective_end"])


def displayed_pair(entry: PoolEntry, decision: dict, data_root: Path, spots: Path, today) -> tuple[Path, str] | None:
    """Recognize a live, already projected manual pair. Never authorize publication."""
    from .artifacts import pool_bundle_identity

    if (entry.slug != "north-beach-pool" or entry.source_status != "published"
            or decision.get("reason") != "north_beach_pair" or decision.get("blocking") is not False
            or decision.get("action") != "adopt" or decision.get("extra_candidates")):
        return None
    documents = decision.get("candidates") or []
    if len(documents) != 2 or len(entry.pool_sources) != 2:
        return None
    try:
        active = read_schedule_snapshot(spots / f"{entry.slug}.md")
        window = (active["effective_start"], active["effective_end"])
        if not window[0] <= today.isoformat() <= window[1]:
            return None
        root = data_root / entry.slug
        sources = []
        for pin in entry.pool_sources:
            matching = [item for item in documents if item["pool_identity"] == pin.pool and item["href"] == pin.url]
            if len(matching) != 1:
                return None
            doc = matching[0]
            if (doc["kind"] != "split_part" or doc["source"] != "table" or not doc["grid_confirmed"]
                    or doc["window_source"] != "page-1" or (doc["window_start"], doc["window_end"]) != window):
                return None
            sources.append({"pool": pin.pool, "url": pin.url, "sha256": doc["pdf_sha256"],
                            "configuration": {"method": "agent-reference"}})
        identity = pool_bundle_identity(sources)
        [path] = root.glob(f"*-{identity[:12]}/reviewed.json")
        envelope = load_reviewed_snapshot_from_path(path, expected_slug=entry.slug, expected_sha=identity)
        if (envelope.get("attested_by") != "agent-reference" or "carried_from" in envelope
                or pool_bundle_identity(envelope["source_bundle"]) != identity
                or not validate(envelope["payload"]).ok or _normalized_schedule_payload(envelope["payload"]) != active):
            return None
        for source in envelope["source_bundle"]:
            original = root / source["capture"] / "source.pdf"
            if hashlib.sha256(original.read_bytes()).hexdigest() != source["sha256"]:
                return None
        return path, identity
    except (OSError, KeyError, TypeError, ValueError):
        return None


def already_displayed(entry: PoolEntry, digest: str, reviewed: Path, active: dict, raw: bytes | None = None) -> bool:
    """Recognize unchanged projected cells without creating a publication candidate."""
    from ._time import pacific_today

    if not reviewed.is_file():
        return False
    if any(path.name != "reviewed.json" for path in reviewed.parent.glob("*.json")):
        return False
    try:
        envelope = load_reviewed_snapshot_from_path(reviewed, expected_slug=entry.slug, expected_sha=digest)
        if (envelope.get("attested_by") != "agent-reference" or "carried_from" in envelope
                or envelope.get("source_pdf_url") != entry.pdf_url or envelope.get("pdf_sha256") != digest):
            return False
        payload = envelope["payload"]
        if (payload["schedule_basis"] != "swim_schedule" or not payload["sessions"]
                or not validate(payload).ok or _normalized_schedule_payload(payload) != active):
            return False
        if not all(row.get("source_sha256") == digest and row.get("source_cell")
                   for row in active["sessions"]):
            return False
        if raw is None:
            raw = reviewed.with_name("source.pdf").read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            return False
        window = source_window(inspect_pdf_source(raw))
        return bool(window and window[0] <= pacific_today() <= window[1]
                    and [day.isoformat() for day in window] == [active["effective_start"], active["effective_end"]])
    except (OSError, ValueError, TypeError, KeyError):
        return False


def _process_entry(
    entry: PoolEntry,
    *,
    command: RunCommand,
    prompt: str,
    single_grid: bool = False,
) -> PoolResult:
    prior_snapshot = read_schedule_snapshot(CONTENT_SPOTS_DIR / f"{entry.slug}.md")
    policy = reuse_policy(command)
    provider = "direct" if isinstance(command, DirectRun) else command.provider

    # FLAG is a write policy, not a fetch policy: still GET a published pointer.
    lane = extract_lane(entry)
    if lane == "skip":
        return Skipped(
            **_identity_kwargs(entry),
            reason=skip_reason(entry),
            notes=entry.notes,
        )

    try:
        if lane == "direct":
            return _process_direct_entry(entry, prior_snapshot, policy=policy)

        # PDF fetch + path setup
        fetch_result = fetch_pdf(entry.slug, entry.pdf_url)
        if entry.pool_sources:
            from .signals import north_beach_pool_identity
            expected_pool = next(source.pool for source in entry.pool_sources if source.url == entry.pdf_url)
            if north_beach_pool_identity(inspect_pdf_source(fetch_result.bytes).text) != expected_pool:
                raise ValueError("Paired component requires its printed pool identity")
        date = fetch_result.path.parent.name[:10]
        reviewed_file = reviewed_path(entry.slug, date, fetch_result.sha256)
        default_model = API_MODEL
        configuration = extraction_configuration(prompt)
        use_cached = policy.provider_artifact and skip_if_fresh(
            slug=entry.slug, date=date, pdf_sha256=fetch_result.sha256,
            provider=provider, model=default_model, prompt=prompt,
            schema=EXTRACTION_SCHEMA, configuration=configuration,
        )

        if (single_grid and policy.same_dir_reviewed and not use_cached
                and fetch_result.from_cache and reviewed_file.parent == fetch_result.path.parent
                and already_displayed(entry, fetch_result.sha256, reviewed_file, prior_snapshot, fetch_result.bytes)):
            unchanged = _build_unchanged(entry, pdf_sha256=fetch_result.sha256,
                                         page_count=fetch_result.page_count, reviewed_file=reviewed_file)
            return replace(unchanged, model="agent-reference", provider="projected-grid")

        # Provider-backed reviews still require independent artifact verification.
        reviewed_reusable = False
        if use_cached:
            cached = json.loads(artifact_path(entry.slug, date, fetch_result.sha256, provider, default_model).read_text())
            verified = verify_artifact(cached, fetch_result.bytes, prompt)
            use_cached = verified["ok"]
            reviewed_reusable = verified["ok"] and reviewed_file.exists() and (
                load_reviewed_snapshot_from_path(reviewed_file, expected_slug=entry.slug, expected_sha=fetch_result.sha256)["payload"]
                == cached["payload"]
            )
        if policy.same_dir_reviewed and not entry.pool_sources and reviewed_file.exists() and reviewed_reusable:
            return _build_unchanged(
                entry,
                pdf_sha256=fetch_result.sha256,
                page_count=fetch_result.page_count,
                reviewed_file=reviewed_file,
            )

        # PDF text + signals.
        pdf_signals = analyze_page_texts(extract_page_texts(fetch_result.bytes))

        # Primary extraction (LLM call or cached artifact).
        if use_cached:
            cached_path = artifact_path(entry.slug, date, fetch_result.sha256, provider, default_model)
            cached = json.loads(cached_path.read_text())
            payload = cached["payload"]
            model = cached.get("model", default_model)
            cost_estimate = "cached (no model call)"
            artifact_paths = {provider: str(cached_path)}
            primary_usage: dict | None = None
            details = cached.get("details", {})
        else:
            primary = extract_with_provider(provider, fetch_result.bytes, prompt, EXTRACTION_SCHEMA)
            payload = primary.payload
            model = primary.model
            cost_estimate = primary.cost_estimate
            artifact_paths = {}  # filled in once coverage is computed
            primary_usage = primary.usage
            details = primary.details

        # Independent cell-inventory coverage of the printed source.
        source = inspect_pdf_source(fetch_result.bytes)
        coverage = source_publication_coverage(source, payload, visual_pages=frozenset(details.get("visual_pages", [])))
        details = details | {"source_coverage": coverage}

        if not use_cached:
            artifact_paths = save_artifact_bundle(
                slug=entry.slug,
                date=date,
                provider=provider,
                model=model,
                source_pdf_url=entry.pdf_url,
                pdf_sha256=fetch_result.sha256,
                prompt=prompt,
                schema=EXTRACTION_SCHEMA,
                payload=payload,
                usage=primary_usage or {},
                cost_estimate=cost_estimate,
                details=details,
            )

        # A payload identical to the last human-reviewed one needs no new
        # review — carry the attestation to this capture.
        if policy.carry_forward and not entry.pool_sources and coverage["ok"]:
            carried = carry_forward_review(
                slug=entry.slug,
                review_dir=reviewed_file.parent,
                pdf_sha256=fetch_result.sha256,
                source_pdf_url=entry.pdf_url,
                payload=payload,
                ignore_effective_start=False,
            )
            if carried is not None:
                return _build_unchanged(
                    entry,
                    pdf_sha256=fetch_result.sha256,
                    page_count=fetch_result.page_count,
                    reviewed_file=carried,
                )

        # Review notes from PDF signals and the prior-vs-current delta.
        review_notes: list[ReviewNote] = [
            *source_notes_for_signals(pdf_signals),
            *check_delta(payload, prior_snapshot),
        ]

        # Catastrophic validation routes to a non-zero exit (Extracted with
        # catastrophic=True); advisory violations land on the result for the
        # operator to weigh during review.
        validation = validate(payload, prior_sessions_count=len(prior_snapshot["sessions"]))
        coverage_failed = not coverage["ok"]
        violations = validation.violations + ([Violation(
            code="source_coverage_failed",
            message="Extraction does not match the independent PDF cell inventory",
        )] if coverage_failed else [])

        return Extracted(
            **_identity_kwargs(entry),
            provider=provider,
            model=model,
            pdf_sha256=fetch_result.sha256,
            page_count=fetch_result.page_count,
            sessions_count=validation.stats["sessions"],
            prior_sessions_count=len(prior_snapshot["sessions"]),
            closures_count=validation.stats["closures"],
            effective_start=payload.get("effective_start"),
            schedule_basis=payload.get("schedule_basis"),
            cost_estimate=cost_estimate,
            catastrophic=validation.catastrophic or coverage_failed,
            violations=violations,
            review_notes=review_notes,
            artifact_paths=artifact_paths,
        )
    except Exception as exc:  # noqa: BLE001
        return Aborted(
            **_identity_kwargs(entry),
            closure_review={
                "slug": entry.slug,
                "source_path": f"data/{entry.slug}/{fetch_result.path.parent.name}/source.pdf",
                "source_sha256": fetch_result.sha256,
                "issues": exc.issues,
                "notices": exc.notices,
            } if isinstance(exc, ClosureReviewRequired) else exc.review if isinstance(exc, CapturedClosureReviewRequired) else None,
            error=f"{type(exc).__name__}: {exc}\n{traceback.format_exc()}",
            failure_code=failure_code(exc),
            prior_sessions_count=len(prior_snapshot["sessions"]),
            prior_closures_count=len(prior_snapshot["closures"]),
            prior_schedule_effective=prior_snapshot["effective_start"],
        )


# Runs inside _process_entry's try/except, which wraps any failure in the
# same Aborted result — no separate error handling needed here.
def extract_lane(entry: PoolEntry) -> Literal["pdf", "direct", "skip"]:
    if entry.source_kind != "sfrecpark_pdf" and entry.source_status in {
        "published",
        "access_hours_only",
    }:
        return "direct"
    if entry.source_kind == "sfrecpark_pdf" and entry.source_status == "published":
        return "pdf"
    return "skip"


def skip_reason(entry: PoolEntry) -> str:
    if entry.source_status == "missing_current_schedule":
        return "No current schedule PDF is available for this pool."
    return "No extractor is configured for this pool."


def _process_direct_entry(
    entry: PoolEntry, prior_snapshot: dict, *, policy: ReusePolicy
) -> PoolResult:
    extracted = extract_direct(entry)
    fetch_result = extracted.fetch_result
    date = fetch_result.path.parent.name[:10]
    reviewed_file = reviewed_path(entry.slug, date, fetch_result.sha256)

    reviewed = json.loads(reviewed_file.read_text()) if reviewed_file.exists() else {}
    if policy.same_dir_reviewed and reviewed.get("direct_source") == extracted.source and reviewed.get("payload") == extracted.payload:
        result = _build_unchanged(
            entry,
            pdf_sha256=fetch_result.sha256,
            page_count=0,
            reviewed_file=reviewed_file,
        )
        return replace(result, provider="direct", model=extracted.model, artifact_paths={
            **result.artifact_paths,
            "direct": relative_to_repo(artifact_path(entry.slug, date, fetch_result.sha256, "direct", extracted.model)),
        })

    payload = extracted.payload

    review_notes = [
        ReviewNote(
            kind="direct_extractor_note",
            message=note,
            severity="info",
        )
        for note in extracted.notes
    ]
    review_notes.extend(check_delta(payload, prior_snapshot))
    from .registry import allows_access_transition
    verified_access = (
        allows_access_transition(entry.slug, entry.source_kind, entry.pdf_url, entry.source_status, payload)
        and extracted.coverage is not None and extracted.coverage["ok"]
    )
    validation = validate(payload, prior_sessions_count=0 if verified_access else len(prior_snapshot["sessions"]))
    if extracted.coverage is not None and not extracted.coverage["ok"]:
        from .models import Violation
        validation = replace(validation, catastrophic=True, violations=[*validation.violations,
            Violation("source_coverage_failed", "; ".join(extracted.coverage["issues"]))])
    artifact_paths = save_artifact_bundle(
        slug=entry.slug,
        date=date,
        provider="direct",
        model=extracted.model,
        source_pdf_url=entry.pdf_url,
        pdf_sha256=fetch_result.sha256,
        prompt=f"direct:{entry.source_kind}",
        schema=EXTRACTION_SCHEMA,
        payload=payload,
        usage={},
        cost_estimate="deterministic",
        details={"direct_source": extracted.source, "source_coverage": extracted.coverage},
    )
    return Extracted(
        **_identity_kwargs(entry),
        provider="direct",
        model=extracted.model,
        pdf_sha256=fetch_result.sha256,
        page_count=0,
        sessions_count=validation.stats["sessions"],
        prior_sessions_count=len(prior_snapshot["sessions"]),
        closures_count=validation.stats["closures"],
        effective_start=payload.get("effective_start"),
        schedule_basis=payload.get("schedule_basis"),
        cost_estimate="deterministic",
        catastrophic=validation.catastrophic,
        violations=validation.violations,
        review_notes=review_notes,
        artifact_paths=artifact_paths,
    )


def select_registry_entries(
    registry: list[PoolEntry],
    *,
    source_mode: SourceMode,
    slugs: list[str] | None,
) -> list[PoolEntry]:
    if source_mode == "direct":
        candidates = [entry for entry in registry if extract_lane(entry) == "direct"]
    else:
        candidates = [entry for entry in registry if extract_lane(entry) != "direct"]

    selected = [entry for entry in candidates if slugs is None or entry.slug in slugs]
    if slugs:
        missing = sorted(set(slugs) - {entry.slug for entry in selected})
        if missing:
            raise ValueError(
                f"Unknown or mismatched registry slug(s) for {source_mode} mode: {', '.join(missing)}"
            )
    return selected


def _attach_discovery_notes(
    result: PoolResult, notes_by_slug: dict[str, list[ReviewNote]]
) -> PoolResult:
    extra = notes_by_slug.get(result.slug)
    if not extra:
        return result
    return replace(result, review_notes=[*result.review_notes, *extra])


def _session_grid_hrefs(entry: PoolEntry, decisions: DecisionSet) -> list[str]:
    """One href per [window_start, window_end]. Table id wins ties.
    Equal-range copies are omitted. pdf_url is always included."""
    if entry.pool_sources:
        return [source.url for source in entry.pool_sources]
    decision = decisions.get(entry.slug)
    hrefs: list[str] = []
    seen: set[str] = set()

    def add(href: str) -> None:
        if href and href not in seen:
            seen.add(href)
            hrefs.append(href)

    from ._time import pacific_today
    from .window_dates import verified_expired_grid_ids
    expired = verified_expired_grid_ids(entry.slug, decision, pacific_today())
    if decision is not None:
        raw = list(decision.get("candidates") or [])
        extra = list(decision.get("extra_candidates") or [])
        for item in collapse_grid_candidates(raw + extra):
            if parse_view_id(item.get("view_id")) in expired:
                continue
            href = item.get("href")
            if isinstance(href, str) and href:
                add(href)
                continue
            view_id = parse_view_id(item.get("view_id"))
            if view_id is not None:
                add(absolute_view_url(view_id))
    if parse_view_id(entry.pdf_url.rstrip("/").rsplit("/", 1)[-1]) not in expired:
        add(entry.pdf_url)
    return hrefs


def _source_mode(command: RunCommand) -> SourceMode:
    if isinstance(command, DirectRun):
        return "direct"
    return command.provider


def run_pipeline(command: RunCommand) -> tuple[int, Path, list[PoolResult]]:
    source_mode = _source_mode(command)
    slugs = list(command.slugs) if command.slugs is not None else None
    if isinstance(command, PdfRun) and isinstance(command.urls, PinOverride):
        if slugs is None or len(slugs) != 1:
            raise ValueError("--url requires exactly one --only slug")

    registry = load_registry()
    selected = select_registry_entries(registry, source_mode=source_mode, slugs=slugs)
    decisions = DecisionSet.from_items([])
    if isinstance(command, PdfRun) and isinstance(command.urls, ExpandFromDecisions):
        decisions = command.urls.decisions

    if isinstance(command, PdfRun) and isinstance(command.urls, DiscoverAndExpand):
        rec_park = rec_park_entries(registry)
        apply_slugs: list[str] | None = None
        if slugs is not None:
            rec_slugs = {entry.slug for entry in rec_park}
            apply_slugs = [slug for slug in slugs if slug in rec_slugs]
            if not apply_slugs:
                rec_park = []
        if rec_park:
            # Full Rec & Park set for max_id / band; slugs limits apply.
            discover_all(rec_park, slugs=apply_slugs)
            decisions = DecisionSet.load(TMP_DIR / "discovery-decisions.json")
        registry = load_registry()
        selected = select_registry_entries(registry, source_mode=source_mode, slugs=slugs)
    if slugs is None:
        # Explicit --only runs remain available for manual checks.
        owned = agent_owned_pools(DATA_DIR.parent)
        selected = [entry for entry in selected if entry.slug not in owned]

    if isinstance(command, PdfRun) and isinstance(command.urls, PinOverride):
        target = slugs[0]
        if any(entry.pool_sources for entry in selected):
            raise ValueError("A paired pool cannot use a single --url override")
        selected = [
            replace(entry, pdf_url=command.urls.url) if entry.slug == target else entry
            for entry in selected
        ]

    prompt = PROMPT_PATH.read_text().strip()
    expand_hrefs = isinstance(command, PdfRun) and not isinstance(command.urls, PinOverride)
    results: list[PoolResult] = []
    pool_bundles = {}
    for entry in selected:
        hrefs = [entry.pdf_url]
        if (
            expand_hrefs
            and entry.source_kind == "sfrecpark_pdf"
            and entry.source_status == "published"
        ):
            hrefs = _session_grid_hrefs(entry, decisions)
        decision = decisions.get(entry.slug)
        if expand_hrefs and decision and not command.force:
            from ._time import pacific_today
            pair = displayed_pair(entry, decision, DATA_DIR, CONTENT_SPOTS_DIR, pacific_today())
            if pair:
                path, identity = pair
                unchanged = _build_unchanged(entry, pdf_sha256=identity, page_count=2, reviewed_file=path)
                results.append(replace(unchanged, model="agent-reference", provider="projected-pair"))
                continue
            if seasonal_pause(decision, CONTENT_SPOTS_DIR, pacific_today()):
                results.append(Skipped(**_identity_kwargs(entry), reason="Seasonal closure. No new swim grid."))
                continue
        single_grid = (expand_hrefs and not entry.pool_sources and hrefs == [entry.pdf_url]
                       and entry.source_kind == "sfrecpark_pdf" and entry.source_status == "published"
                       and decision is not None and decision.get("blocking") is False
                       and decision.get("action") in {"adopt", "unchanged"})
        component_results = []
        for href in hrefs:
            work = entry if href == entry.pdf_url else replace(entry, pdf_url=href)
            result = _process_entry(work, command=command, prompt=prompt, single_grid=single_grid)
            results.append(result)
            component_results.append(result)
        if entry.pool_sources and source_mode == "openai" and all(isinstance(result, (Extracted, Unchanged)) and not _failed(result) for result in component_results):
            try:
                bundle_path = save_pool_bundle(entry.slug, [Path(result.artifact_paths["openai"]) for result in component_results], prompt)
                pool_bundles[entry.slug] = json.loads(bundle_path.read_text())["bundle_sha256"]
            except Exception as error:
                member = component_results[-1]
                closure_review = ({"slug": entry.slug, "source_path": relative_to_repo(Path(member.artifact_paths["openai"]).parent / "source.pdf"),
                                   "source_sha256": member.pdf_sha256, "issues": error.issues, "notices": error.notices}
                                  if isinstance(error, ClosureReviewRequired) else None)
                results.append(Aborted(**_identity_kwargs(entry), error=str(error), prior_sessions_count=0,
                                       prior_closures_count=0, prior_schedule_effective=None, closure_review=closure_review))
    notes_by_slug = discovery_notes_from_decisions(decisions)
    results = [_attach_discovery_notes(result, notes_by_slug) for result in results]
    report_path = write_report(results, path=REPORT_PATHS[source_mode])
    if source_mode == "openai":
        report_json = report_path.with_suffix(".json")
        summary = json.loads(report_json.read_text())
        summary["pool_bundles"] = pool_bundles
        report_json.write_text(json.dumps(summary, indent=2) + "\n")
    return compute_exit_code(results), report_path, results
