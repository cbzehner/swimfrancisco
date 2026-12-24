from __future__ import annotations

import json
import re
import time
import tomllib
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import date
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from typing import Literal
from urllib.parse import unquote, urlparse

import click
import httpx
import tomlkit

from ._time import pacific_today
from .direct_sources.http import BOT_USER_AGENT
from .fetch import MAX_PDF_BYTES, FetchError, get_with_retries
from .models import DiscoveryDocument, DiscoveryState, PoolEntry
from .paths import REGISTRY_PATH, TMP_DIR
from .registry import load_registry, parse_discovery
from .signals import _has_grid_header, extract_page_texts
from .window_dates import (
    WindowSource,
    parse_window_dates,
    parse_window_with_source,
    windows_disjoint,
)

CandidateKind = Literal["session_grid", "closure_notice", "split_part", "other"]
CandidateSource = Literal["table", "band", "persisted"]
RollAction = Literal["adopt", "unchanged", "flag"]

DOCUMENT_CENTER_BASE = "https://sfrecpark.org/DocumentCenter/View"
VIEW_ID_RE = re.compile(r"/DocumentCenter/View/(\d+)", re.IGNORECASE)
# Reasons that mean "this run learned too little to rewrite registry.toml".
REGISTRY_PRESERVING_REASONS = frozenset({"fetch_error", "persisted_fetch_error"})
BAND_WINDOW = 40
BAND_DELAY_SECONDS = 0.2
PAGE_TIMEOUT_SECONDS = 30.0
PAGE_RETRIES = 2

POOL_TOKENS: dict[str, tuple[str, ...]] = {
    "balboa-pool": ("Balboa",),
    "coffman-pool": ("Coffman",),
    "garfield-pool": ("Garfield",),
    "hamilton-pool": ("Hamilton",),
    "martin-luther-king-jr-pool": ("MLK", "Martin Luther King"),
    "mission-community-pool": ("Mission",),
    "north-beach-pool": ("North Beach", "NB Pool"),
    "rossi-pool": ("Rossi",),
    "sava-pool": ("Sava",),
}

_CLOSURE_RE = re.compile(
    r"(?i)(?<![a-z])(?:maintenance|closure|closed|notice|repair|attention)(?![a-z])"
)
_SEASON_RE = re.compile(
    r"(?i)(?<![A-Za-z])(?:schedule|fall|spring|summer|winter|interim)(?-i:(?![a-z]))"
)
# Cool/Warm only: parallel files for the same days. Sequential windows
# (MLK pt.1/pt.2, Sava Fall 1/2) classify as session_grid.
_SPLIT_RE = re.compile(
    r"(?i)(?:cool\s+pool|warm\s+pool|(?<![A-Za-z])(?:cool|warm)(?-i:(?![a-z])))"
)
_NON_PDF_NAME_RE = re.compile(r"(?i)\.(?:jpe?g|png|gif|webp|html?)\s*$")
_FILENAME_QUOTED_RE = re.compile(r'filename\s*=\s*"([^"]+)"', re.IGNORECASE)
_FILENAME_STAR_RE = re.compile(
    r"filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)", re.IGNORECASE
)
_FILENAME_BARE_RE = re.compile(r"filename\s*=\s*([^;]+)", re.IGNORECASE)


class DiscoverError(RuntimeError):
    """Hard discover failure: every in-scope Rec & Park page failed, or a crash."""


@dataclass(frozen=True)
class DocumentLink:
    view_id: int
    href: str
    anchor_text: str


@dataclass(frozen=True)
class ClassifiedDocument:
    link: DocumentLink
    kind: CandidateKind
    filename: str | None
    source: CandidateSource
    grid_confirmed: bool | None = None
    window_start: date | None = None
    window_end: date | None = None
    window_source: WindowSource | None = None
    pool_identity: str | None = None
    pdf_sha256: str | None = None


@dataclass(frozen=True)
class DiscoverDecision:
    slug: str
    action: RollAction
    old_url: str
    new_url: str | None
    kind: CandidateKind | None
    reason: str
    candidates: tuple[ClassifiedDocument, ...]
    extra_candidates: tuple[ClassifiedDocument, ...]
    blocking: bool
    # Persisted view IDs this run could not fetch. Their presence is why the
    # registry is left alone: rewriting the discovery state would forget them.
    unfetched_persisted: tuple[int, ...] = ()


@dataclass(frozen=True)
class _ViewFetch:
    view_id: int
    status_code: int
    content_type: str
    filename: str | None
    content: bytes
    is_pdf: bool


def rec_park_entries(entries: list[PoolEntry]) -> list[PoolEntry]:
    selected: list[PoolEntry] = []
    for entry in entries:
        if entry.source_kind != "sfrecpark_pdf":
            continue
        host = (urlparse(entry.official_page_url).hostname or "").lower()
        if host != "sfrecpark.org":
            continue
        selected.append(entry)
    return selected


def view_id_from_url(url: str) -> int | None:
    match = VIEW_ID_RE.search(url)
    return int(match.group(1)) if match else None


def absolute_view_url(view_id: int) -> str:
    return f"{DOCUMENT_CENTER_BASE}/{view_id}"


def discover_facility_documents(html: str) -> list[DocumentLink]:
    parser = _DocumentsParser()
    parser.feed(html)
    parser.close()
    seen: set[int] = set()
    out: list[DocumentLink] = []
    for link in parser.links:
        if link.view_id in seen:
            continue
        seen.add(link.view_id)
        out.append(link)
    return out


def classify_pdf(
    link: DocumentLink,
    *,
    pool_slug: str,
    pdf_bytes: bytes | None,
    filename: str | None,
    source: CandidateSource = "table",
) -> ClassifiedDocument:
    title = link.anchor_text or ""
    name = filename or ""
    primary = f"{title} {name}".strip()
    page_text = _first_page_text(pdf_bytes) if pdf_bytes else ""
    grid_confirmed: bool | None = _text_has_grid(page_text) if pdf_bytes else None
    kind = _classify_kind(
        primary,
        pool_slug=pool_slug,
        pdf_bytes=pdf_bytes,
        filename=filename,
        page_text=page_text,
        grid_confirmed=grid_confirmed,
    )
    return _classified_with_window(
        link=link,
        kind=kind,
        filename=filename,
        source=source,
        grid_confirmed=grid_confirmed,
        page_text=page_text,
        pdf_bytes=pdf_bytes,
    )


def choose_roll(
    entry: PoolEntry,
    classified: list[ClassifiedDocument],
    *,
    pin_window: tuple[date, date] | None = None,
) -> DiscoverDecision:
    """``pin_window`` is the parsed [start, end] of the current ``pdf_url`` PDF,
    when known. It lets a lone off-table grid prove it is the pin's successor."""
    candidates = tuple(classified)
    old_url = entry.pdf_url
    current_id = view_id_from_url(old_url)
    session_grids = [item for item in classified if item.kind == "session_grid"]
    table_grids = [item for item in session_grids if item.source == "table"]
    table_grid_ids = {item.link.view_id for item in table_grids}
    table_splits = [
        item
        for item in classified
        if item.kind == "split_part" and item.source == "table"
    ]
    table_notices = [
        item
        for item in classified
        if item.kind == "closure_notice" and item.source == "table"
    ]
    non_grid = tuple(item for item in classified if item.kind != "session_grid")

    def decide(
        action: RollAction,
        reason: str,
        *,
        kind: CandidateKind | None,
        new_url: str | None = None,
        blocking: bool,
        extra: tuple[ClassifiedDocument, ...] = (),
    ) -> DiscoverDecision:
        return DiscoverDecision(
            slug=entry.slug,
            action=action,
            old_url=old_url,
            new_url=new_url,
            kind=kind,
            reason=reason,
            candidates=candidates,
            extra_candidates=extra,
            blocking=blocking,
        )

    if entry.slug == "north-beach-pool" and table_splits:
        # A facility can keep the complete fall pair beside its winter pair.
        # Never discard an unmatched, ambiguous or undated component.
        pairs = {}
        today = pacific_today()
        for item in table_splits:
            pairs.setdefault((item.window_start, item.window_end), []).append(item)
        valid = (
            not table_grids and not table_notices
            and len({item.link.view_id for item in table_splits}) == len(table_splits)
            and all(item.grid_confirmed and item.window_source == "page-1" for item in table_splits)
            and all(start and end and start <= end and len(group) == 2
                    and {item.pool_identity for item in group} == {"cool", "warm"}
                    for (start, end), group in pairs.items())
        )
        current = [pair for (_, end), pair in pairs.items() if end and end >= today]
        if valid and len(current) == 1:
            candidates = tuple(item for item in candidates if item not in table_splits or item in current[0])
            return decide("adopt", "north_beach_pair", kind="split_part", blocking=False)
        return decide("flag", "incomplete_or_conflicting_pair", kind="split_part", blocking=True)

    if entry.source_status != "published":
        reason = "split_part" if table_splits else "unpublished"
        kind: CandidateKind | None = "split_part" if table_splits else None
        if table_notices and not table_splits:
            reason = "closure_notice"
            kind = "closure_notice"
        return decide("flag", reason, kind=kind, blocking=True)

    kept, _extras = _collapse_session_grids(session_grids)
    kept_ids = {item.link.view_id for item in kept}

    if len(kept) >= 2:
        return _sequential_roll(
            decide,
            kept=kept,
            current_id=current_id,
            old_url=old_url,
            extra=non_grid,
        )

    # Compare against kept ids so an equal-range copy cannot pin the URL.
    if current_id is not None and current_id in kept_ids:
        return decide(
            "unchanged",
            "current_session_grid",
            kind="session_grid",
            new_url=old_url,
            blocking=False,
            extra=non_grid,
        )

    if table_splits:
        return decide("flag", "split_part", kind="split_part", blocking=True)

    if len(kept) == 1 and kept[0].source == "table":
        only = kept[0]
        if only.grid_confirmed is False:
            return decide(
                "flag",
                "no_grid_header",
                kind="session_grid",
                blocking=True,
            )
        if only.link.view_id != current_id:
            return decide(
                "adopt",
                "session_grid",
                kind="session_grid",
                new_url=only.link.href,
                blocking=False,
                extra=non_grid,
            )
        return decide(
            "unchanged",
            "same_id",
            kind="session_grid",
            new_url=old_url,
            blocking=False,
            extra=non_grid,
        )

    if not table_grid_ids and session_grids:
        # The table links no grid (flyer-only or empty) but the band/persist
        # scan found exactly one for this pool. Adopt it when it proves
        # itself: filename or page-1 named this pool and no other (already
        # required to classify), page 1 carries a weekday grid header, the
        # window parsed, it is still current, and it starts after the pin's
        # window. Anything weaker stays a blocking FLAG for --adopt.
        if len(kept) == 1 and _band_grid_is_successor(kept[0], pin_window):
            return decide(
                "adopt",
                "band_session_grid",
                kind="session_grid",
                new_url=kept[0].link.href,
                blocking=False,
                extra=non_grid,
            )
        return decide("flag", "band_session_grid", kind="session_grid", blocking=True)

    if table_notices and not session_grids:
        return decide("flag", "closure_notice", kind="closure_notice", blocking=True)

    if not classified:
        return decide("flag", "empty_table", kind=None, blocking=True)

    return decide("flag", "no_session_grid", kind=None, blocking=True)


def _band_grid_is_successor(
    item: ClassifiedDocument, pin_window: tuple[date, date] | None
) -> bool:
    if item.source not in {"band", "persisted"}:
        return False
    if item.grid_confirmed is not True:
        return False
    if item.window_start is None or item.window_end is None:
        return False
    if item.window_end < pacific_today():
        return False
    if pin_window is not None and item.window_start <= pin_window[1]:
        return False
    return True


def _collapse_session_grids(
    items: list[ClassifiedDocument],
) -> tuple[list[ClassifiedDocument], list[ClassifiedDocument]]:
    """One kept window per [start, end]; table id preferred. Unparsed IDs stay distinct."""
    groups: dict[tuple, list[ClassifiedDocument]] = {}
    order: list[tuple] = []
    for item in items:
        if item.window_start is not None and item.window_end is not None:
            key: tuple = ("range", item.window_start, item.window_end)
        else:
            key = ("id", item.link.view_id)
        if key not in groups:
            order.append(key)
            groups[key] = []
        groups[key].append(item)
    kept: list[ClassifiedDocument] = []
    extras: list[ClassifiedDocument] = []
    for key in order:
        group = groups[key]
        chosen = next((item for item in group if item.source == "table"), group[0])
        kept.append(chosen)
        extras.extend(item for item in group if item is not chosen)
    return kept, extras


def _sequential_roll(
    decide,
    *,
    kept: list[ClassifiedDocument],
    current_id: int | None,
    old_url: str,
    extra: tuple[ClassifiedDocument, ...],
) -> DiscoverDecision:
    if any(item.window_start is None or item.window_end is None for item in kept):
        return decide("flag", "windows_unparsed", kind="session_grid", blocking=True)
    for index, left in enumerate(kept):
        if left.window_start is None or left.window_end is None:
            raise ValueError("sequential roll needs parsed windows")
        for right in kept[index + 1 :]:
            if right.window_start is None or right.window_end is None:
                raise ValueError("sequential roll needs parsed windows")
            if not windows_disjoint(
                (left.window_start, left.window_end),
                (right.window_start, right.window_end),
            ):
                return decide(
                    "flag", "overlapping_windows", kind="session_grid", blocking=True
                )
    kept_table = [item for item in kept if item.source == "table"]
    if not kept_table:
        return decide("flag", "band_session_grid", kind="session_grid", blocking=True)
    if len(kept_table) == 1:
        target = kept_table[0]
    else:
        target = _pick_current_table_grid(kept_table)
    if target.link.view_id != current_id:
        return decide(
            "adopt",
            "sequential_windows",
            kind="session_grid",
            new_url=target.link.href,
            blocking=False,
            extra=extra,
        )
    return decide(
        "unchanged",
        "sequential_windows",
        kind="session_grid",
        new_url=old_url,
        blocking=False,
        extra=extra,
    )


def _pick_current_table_grid(table_grids: list[ClassifiedDocument]) -> ClassifiedDocument:
    today = pacific_today()
    containing = [
        item
        for item in table_grids
        if item.window_start is not None
        and item.window_end is not None
        and item.window_start <= today <= item.window_end
    ]
    if containing:
        return containing[0]
    upcoming = [
        item
        for item in table_grids
        if item.window_start is not None and item.window_start > today
    ]
    if upcoming:
        return min(upcoming, key=lambda item: item.window_start or today)
    return table_grids[0]


def collapse_grid_candidates(items: list[dict]) -> list[dict]:
    """One session_grid dict per [window_start, window_end]; table source wins."""
    groups: dict[tuple, list[dict]] = {}
    order: list[tuple] = []
    for item in items:
        if not isinstance(item, dict) or item.get("kind") != "session_grid":
            continue
        start, end = item.get("window_start"), item.get("window_end")
        view_id = item.get("view_id")
        if isinstance(start, str) and isinstance(end, str):
            key: tuple = ("range", start, end)
        else:
            key = ("id", view_id)
        if key not in groups:
            order.append(key)
            groups[key] = []
        groups[key].append(item)
    kept: list[dict] = []
    for key in order:
        group = groups[key]
        chosen = next((item for item in group if item.get("source") == "table"), group[0])
        kept.append(chosen)
    return kept


def persisted_discovery_ids(discovery: DiscoveryState | None) -> frozenset[int]:
    if discovery is None:
        return frozenset()
    return frozenset(
        document.view_id
        for document in discovery.documents
        if document.kind == "session_grid" and document.origin in {"band", "persisted"}
    )


def apply_discover_decision(path: Path, decision: DiscoverDecision) -> None:
    # A page that failed to fetch tells us nothing about the pool. Never let
    # it overwrite persisted band IDs, sequential siblings, or extras.
    if decision.reason in REGISTRY_PRESERVING_REASONS:
        return
    text = path.read_text()
    start, end = _pool_block_span(text, slug=decision.slug)
    block = text[start:end]
    updated = _apply_decision_to_block(block, decision)
    if updated == block:
        return
    path.write_text(text[:start] + updated + text[end:])


def discover_all(
    entries: list[PoolEntry],
    *,
    dry_run: bool = False,
    delay: float = BAND_DELAY_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
    registry_path: Path = REGISTRY_PATH,
    report_dir: Path = TMP_DIR,
    slugs: list[str] | None = None,
    adopt: tuple[str, int] | None = None,
) -> list[DiscoverDecision]:
    rec_park = rec_park_entries(entries)
    if slugs is not None:
        wanted = set(slugs)
        selected = [entry for entry in rec_park if entry.slug in wanted]
        missing = sorted(wanted - {entry.slug for entry in selected})
        if missing:
            raise DiscoverError(
                f"Unknown or non-Rec & Park slug(s) for discover: {', '.join(missing)}"
            )
    else:
        selected = list(rec_park)
    selected_slugs = {entry.slug for entry in selected}

    if adopt is not None and adopt[0] not in selected_slugs:
        raise DiscoverError(
            f"--adopt slug {adopt[0]!r} is not in the selected Rec & Park pools"
        )

    # --only limits page fetch and apply; max_id / persist / band stay global.
    band_scope = _band_scope_entries(rec_park, registry_path)
    max_id = _max_pdf_view_id(band_scope)
    persisted_by_slug = {
        entry.slug: persisted_discovery_ids(entry.discovery) for entry in band_scope
    }
    all_persisted = (
        set().union(*persisted_by_slug.values()) if persisted_by_slug else set()
    )
    probe: set[int] = set(all_persisted)
    if max_id is not None:
        probe.update(range(max_id + 1, max_id + 1 + BAND_WINDOW))

    headers = {
        "User-Agent": BOT_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8",
        # Bounded PDF reads measure and return raw bytes, so the body must
        # arrive undecoded.
        "Accept-Encoding": "identity",
    }
    table_links: dict[str, list[DocumentLink]] = {}
    fetch_errors: set[str] = set()
    views: dict[int, _ViewFetch] = {}

    with httpx.Client(
        follow_redirects=True, timeout=PAGE_TIMEOUT_SECONDS, headers=headers
    ) as client:
        for entry in selected:
            try:
                page = get_with_retries(
                    client, entry.official_page_url, sleep=sleep, retries=PAGE_RETRIES
                )
                table_links[entry.slug] = discover_facility_documents(page.text)
            except Exception:  # noqa: BLE001
                fetch_errors.add(entry.slug)
                table_links[entry.slug] = []

        table_ids = {link.view_id for links in table_links.values() for link in links}
        current_ids = {
            view_id
            for entry in selected
            for url in ([source.url for source in entry.pool_sources] or [entry.pdf_url])
            if (view_id := view_id_from_url(url)) is not None
        }
        if adopt is not None and adopt[0] in selected_slugs:
            current_ids.add(adopt[1])
        immediate_ids = sorted(table_ids | current_ids)
        for view_id in immediate_ids:
            views[view_id] = _fetch_view(client, view_id, sleep=sleep)

        remaining = sorted(view_id for view_id in probe if view_id not in views)
        for index, view_id in enumerate(remaining):
            if index and delay:
                sleep(delay)
            views[view_id] = _fetch_view(client, view_id, sleep=sleep)

    dropped_persisted = {
        view_id
        for view_id in all_persisted
        if (fetched := views.get(view_id)) is not None and fetched.status_code == 404
    }

    classified_by_slug: dict[str, list[ClassifiedDocument]] = {
        entry.slug: [] for entry in selected
    }
    seen_ids: dict[str, set[int]] = {entry.slug: set() for entry in selected}

    def add_classified(slug: str, item: ClassifiedDocument) -> None:
        if item.link.view_id in seen_ids[slug]:
            return
        seen_ids[slug].add(item.link.view_id)
        classified_by_slug[slug].append(item)

    for entry in selected:
        for link in table_links.get(entry.slug, []):
            fetched = views.get(link.view_id)
            item = classify_pdf(
                link,
                pool_slug=entry.slug,
                pdf_bytes=fetched.content if fetched and fetched.is_pdf else None,
                filename=_filename_for_link(link, fetched),
                source="table",
            )
            add_classified(entry.slug, item)

    for view_id in probe:
        if view_id in dropped_persisted:
            continue
        fetched = views.get(view_id)
        if fetched is None or not fetched.is_pdf:
            continue
        source: CandidateSource = (
            "persisted"
            if view_id in all_persisted and (max_id is None or view_id <= max_id)
            else "band"
        )
        haystack = " ".join(
            part
            for part in (
                fetched.filename or "",
                _first_page_text(fetched.content) if fetched.is_pdf else "",
            )
            if part
        )
        matches = [
            slug
            for slug in POOL_TOKENS
            if slug in selected_slugs and _matches_pool(haystack, slug)
        ]
        if len(matches) != 1:
            continue
        slug = matches[0]
        if view_id in seen_ids[slug]:
            continue
        link = DocumentLink(
            view_id=view_id,
            href=absolute_view_url(view_id),
            anchor_text=fetched.filename or "",
        )
        item = classify_pdf(
            link,
            pool_slug=slug,
            pdf_bytes=fetched.content,
            filename=fetched.filename,
            source=source,
        )
        add_classified(slug, item)

    decisions: list[DiscoverDecision] = []
    for entry in selected:
        classified = classified_by_slug[entry.slug]
        if entry.slug in fetch_errors:
            decision = DiscoverDecision(
                slug=entry.slug,
                action="flag",
                old_url=entry.pdf_url,
                new_url=None,
                kind=None,
                reason="fetch_error",
                candidates=tuple(classified),
                extra_candidates=(),
                blocking=True,
            )
        else:
            decision = choose_roll(
                entry, classified, pin_window=_pin_window(entry, views)
            )
        if adopt is not None and adopt[0] == entry.slug:
            decision = _operator_adopt_decision(
                entry, classified, views, adopt[1], reason=decision.reason
            )
        decision = _with_persisted_survivors(
            decision,
            persisted_by_slug.get(entry.slug, frozenset()),
            dropped_persisted,
            views,
        )
        decisions.append(decision)

    if not dry_run:
        for decision in decisions:
            apply_discover_decision(registry_path, decision)  # no-op when a fetch failed

    report_dir.mkdir(parents=True, exist_ok=True)
    report_path = report_dir / "discovery-report.md"
    decisions_path = report_dir / "discovery-decisions.json"
    report_path.write_text(_render_report(decisions, persisted_by_slug))
    decisions_path.write_text(
        json.dumps([_decision_to_json(item) for item in decisions], indent=2) + "\n"
    )

    if selected and fetch_errors and set(fetch_errors) == selected_slugs:
        raise DiscoverError("every Rec & Park facility page failed to fetch")
    return decisions


def _pin_window(
    entry: PoolEntry, views: dict[int, _ViewFetch]
) -> tuple[date, date] | None:
    current_id = view_id_from_url(entry.pdf_url)
    fetched = views.get(current_id) if current_id is not None else None
    if fetched is None or not fetched.is_pdf:
        return None
    return parse_window_dates(
        page_text=_first_page_text(fetched.content),
        anchor_text=None,
        filename=fetched.filename,
        year_default=pacific_today().year,
    )


def _operator_adopt_decision(
    entry: PoolEntry,
    classified: list[ClassifiedDocument],
    views: dict[int, _ViewFetch],
    view_id: int,
    *,
    reason: str,
) -> DiscoverDecision:
    # Adopt asserts "this PDF is the pool's current schedule". A failed page or
    # PDF fetch proves nothing, so refuse instead of relabelling the failure.
    fetched = views.get(view_id)
    pdf_bytes = fetched.content if fetched is not None and fetched.is_pdf else None
    if pdf_bytes is None or reason == "fetch_error":
        raise click.ClickException(
            f"{entry.slug}: cannot adopt a source that failed to fetch"
        )
    match = next((item for item in classified if item.link.view_id == view_id), None)
    if match is None:
        link = DocumentLink(
            view_id=view_id,
            href=absolute_view_url(view_id),
            anchor_text=fetched.filename or "",
        )
        match = classify_pdf(
            link,
            pool_slug=entry.slug,
            pdf_bytes=pdf_bytes,
            filename=fetched.filename,
            source="persisted",
        )
        classified = [*classified, match]
    extras = tuple(
        item
        for item in classified
        if item.kind != "session_grid" and item.link.view_id != view_id
    )
    # Sibling session_grids stay on candidates so adopted discovery state keeps them.
    return DiscoverDecision(
        slug=entry.slug,
        action="adopt",
        old_url=entry.pdf_url,
        new_url=absolute_view_url(view_id),
        kind=match.kind,
        reason="operator_adopt",
        candidates=tuple(classified),
        extra_candidates=extras,
        blocking=False,
    )


def _with_persisted_survivors(
    decision: DiscoverDecision,
    previous: frozenset[int],
    dropped: set[int],
    views: dict[int, _ViewFetch],
) -> DiscoverDecision:
    current_ids = {item.link.view_id for item in decision.candidates}
    survivors: list[ClassifiedDocument] = []
    adopted_id = (
        view_id_from_url(decision.new_url or "") if decision.action == "adopt" else None
    )
    unfetched: list[int] = []
    for view_id in sorted(previous):
        if view_id in dropped or view_id in current_ids or view_id == adopted_id:
            continue
        fetched = views.get(view_id)
        if fetched is None or not fetched.is_pdf:
            # No bytes, no claim: asserting an unfetched ID is a session_grid
            # hides it from expiry and makes the pipeline re-fetch it forever.
            unfetched.append(view_id)
            continue
        survivors.append(
            classify_pdf(
                DocumentLink(
                    view_id=view_id,
                    href=absolute_view_url(view_id),
                    anchor_text=fetched.filename or "",
                ),
                pool_slug=decision.slug,
                pdf_bytes=fetched.content,
                filename=fetched.filename,
                source="persisted",
            )
        )
    if unfetched:
        # Leave registry.toml alone so the persisted IDs we could not fetch
        # survive in structured discovery state rather than being forgotten.
        return replace(
            decision,
            candidates=decision.candidates + tuple(survivors),
            reason="persisted_fetch_error",
            blocking=True,
            unfetched_persisted=tuple(unfetched),
        )
    if not survivors:
        return decision
    return replace(decision, candidates=decision.candidates + tuple(survivors))


def _classify_kind(
    primary: str,
    *,
    pool_slug: str,
    pdf_bytes: bytes | None,
    filename: str | None,
    page_text: str = "",
    grid_confirmed: bool | None = None,
) -> CandidateKind:
    if _is_non_pdf(filename, pdf_bytes):
        return "other"
    if _matches_other_pool(primary, pool_slug) and not _matches_pool(
        primary, pool_slug
    ):
        return "other"
    # Body closed-cells are not flyers.
    if _CLOSURE_RE.search(primary):
        return "closure_notice"
    if _SPLIT_RE.search(primary):
        return "split_part"
    if _matches_pool(primary, pool_slug) and _SEASON_RE.search(primary):
        return "session_grid"
    # Filename/anchor already settled grids; page-1 "warm" cells are not Cool/Warm parts.
    title_text = _page_title_text(page_text)
    if title_text and _SPLIT_RE.search(title_text):
        return "split_part"
    if pdf_bytes and page_text:
        haystack = f"{primary} {page_text}".strip()
        if _matches_other_pool(haystack, pool_slug) and not _matches_pool(
            haystack, pool_slug
        ):
            return "other"
        if _matches_pool(haystack, pool_slug) and (
            _SEASON_RE.search(page_text) or grid_confirmed
        ):
            return "session_grid"
    return "other"


def _is_non_pdf(filename: str | None, pdf_bytes: bytes | None) -> bool:
    if filename and _NON_PDF_NAME_RE.search(filename.strip()):
        return True
    if (
        pdf_bytes is not None
        and pdf_bytes != b""
        and not pdf_bytes.lstrip().startswith(b"%PDF")
    ):
        return True
    return False


def _matches_pool(text: str, slug: str) -> bool:
    for token in POOL_TOKENS.get(slug, ()):
        if _token_re(token).search(text):
            return True
    return False


def _matches_other_pool(text: str, slug: str) -> bool:
    return any(_matches_pool(text, other) for other in POOL_TOKENS if other != slug)


def _token_re(token: str) -> re.Pattern[str]:
    parts = [re.escape(part) for part in token.split() if part]
    body = r"\s+".join(parts)
    return re.compile(rf"(?i)(?<![A-Za-z]){body}(?-i:(?![a-z]))")


def _first_page_text(pdf_bytes: bytes) -> str:
    try:
        pages = extract_page_texts(pdf_bytes)
    except Exception:  # noqa: BLE001
        return ""
    return pages[0] if pages else ""


def _text_has_grid(page_text: str) -> bool:
    if not page_text:
        return False
    lines = [line.strip() for line in page_text.splitlines() if line.strip()]
    return _has_grid_header(lines)


def _page_title_text(page_text: str) -> str:
    for raw in page_text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if _has_grid_header([line]):
            return ""
        return line
    return ""


def _filename_for_link(link: DocumentLink, fetched: _ViewFetch | None) -> str | None:
    if fetched is not None and fetched.filename:
        return fetched.filename
    if link.anchor_text:
        return None
    return fetched.filename if fetched else None


def _band_scope_entries(entries: list[PoolEntry], registry_path: Path) -> list[PoolEntry]:
    """Every Rec & Park pool, even when apply is limited to --only slugs."""
    overlay = {entry.slug: entry for entry in entries}
    loaded: list[PoolEntry] = []
    if registry_path.is_file():
        try:
            loaded = rec_park_entries(load_registry(path=registry_path))
        except (OSError, ValueError, tomllib.TOMLDecodeError):
            loaded = []
    if not loaded:
        return list(entries)
    by_slug = {entry.slug: entry for entry in loaded}
    by_slug.update(overlay)
    ordered: list[PoolEntry] = []
    seen: set[str] = set()
    for entry in loaded:
        ordered.append(by_slug[entry.slug])
        seen.add(entry.slug)
    for entry in entries:
        if entry.slug not in seen:
            ordered.append(entry)
            seen.add(entry.slug)
    return ordered


def _max_pdf_view_id(entries: list[PoolEntry]) -> int | None:
    ids = [
        view_id
        for entry in entries
        for url in ([source.url for source in entry.pool_sources] or [entry.pdf_url])
        if (view_id := view_id_from_url(url)) is not None
    ]
    return max(ids) if ids else None


def _fetch_view(
    client: httpx.Client, view_id: int, *, sleep: Callable[[float], None]
) -> _ViewFetch:
    url = absolute_view_url(view_id)
    try:
        response = get_with_retries(
            client, url, sleep=sleep, retries=PAGE_RETRIES, max_bytes=MAX_PDF_BYTES
        )
        content = response.content or b""
    except httpx.HTTPStatusError as exc:
        # A 404 still tells discover the document is gone; the body does not.
        response, content = exc.response, b""
    except (httpx.HTTPError, FetchError):
        # Transport failure, oversized body, unreadable encoding: the document
        # is unusable, but one bad DocumentCenter ID must not end the run.
        return _ViewFetch(
            view_id=view_id,
            status_code=0,
            content_type="",
            filename=None,
            content=b"",
            is_pdf=False,
        )
    content_type = response.headers.get("content-type", "")
    filename = _filename_from_headers(response.headers)
    is_pdf = response.status_code == 200 and (
        "pdf" in content_type.lower() or content.lstrip().startswith(b"%PDF")
    )
    return _ViewFetch(
        view_id=view_id,
        status_code=response.status_code,
        content_type=content_type,
        filename=filename,
        content=content,
        is_pdf=is_pdf,
    )


def _filename_from_headers(headers: httpx.Headers) -> str | None:
    cd = headers.get("content-disposition")
    if not cd:
        return None
    star = _FILENAME_STAR_RE.search(cd)
    if star:
        return unquote(star.group(1).strip().strip('"'))
    quoted = _FILENAME_QUOTED_RE.search(cd)
    if quoted:
        return quoted.group(1)
    bare = _FILENAME_BARE_RE.search(cd)
    if bare:
        return bare.group(1).strip().strip('"')
    return None


def _squash(text: str) -> str:
    return re.sub(r"\s+", " ", unescape(text)).strip()


class _DocumentsParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[DocumentLink] = []
        self._table = 0
        self._in_tr = False
        self._in_th = False
        self._in_heading = False
        self._in_a = False
        self._heading_text: list[str] = []
        self._th_text: list[str] = []
        self._a_text: list[str] = []
        self._a_href: str | None = None
        self._row_links: list[tuple[str, str]] = []
        self._row_th_texts: list[str] = []
        self._collecting = False
        self._ignore_deck = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attrs_dict = dict(attrs)
        if tag == "table":
            self._table += 1
            if self._table == 1:
                self._collecting = False
        elif tag == "tr" and self._table == 1:
            self._in_tr = True
            self._row_links = []
            self._row_th_texts = []
        elif tag == "th" and self._in_tr:
            self._in_th = True
            self._th_text = []
        elif tag in {"h1", "h2", "h3", "h4"}:
            self._in_heading = True
            self._heading_text = []
        elif tag == "a":
            self._in_a = True
            self._a_href = attrs_dict.get("href") or ""
            self._a_text = []

    def handle_endtag(self, tag: str) -> None:
        if tag in {"h1", "h2", "h3", "h4"} and self._in_heading:
            text = _squash("".join(self._heading_text))
            self._in_heading = False
            lowered = text.lower()
            if lowered in {"features", "facility and deck rules"}:
                self._collecting = False
            if lowered == "facility and deck rules":
                self._ignore_deck = True
            elif lowered != "features":
                self._ignore_deck = False
        elif tag == "th" and self._in_th:
            self._in_th = False
            self._row_th_texts.append(_squash("".join(self._th_text)))
        elif tag == "a" and self._in_a:
            href = self._a_href or ""
            text = _squash("".join(self._a_text))
            self._in_a = False
            self._a_href = None
            if self._in_tr and self._table == 1:
                self._row_links.append((href, text))
        elif tag == "tr" and self._in_tr:
            self._in_tr = False
            self._finish_row()
        elif tag == "table" and self._table:
            self._table -= 1
            if self._table == 0:
                self._collecting = False

    def handle_data(self, data: str) -> None:
        if self._in_heading:
            self._heading_text.append(data)
        if self._in_th:
            self._th_text.append(data)
        if self._in_a:
            self._a_text.append(data)

    def _finish_row(self) -> None:
        if self._ignore_deck or self._table != 1:
            return
        th_texts = [text.strip() for text in self._row_th_texts]
        has_th = bool(th_texts)
        is_documents = any(text.lower() == "documents" for text in th_texts)
        if self._collecting and has_th and not is_documents:
            self._collecting = False
            return
        if is_documents:
            self._collecting = True
        if not self._collecting:
            return
        for href, text in self._row_links:
            match = VIEW_ID_RE.search(href)
            if match is None:
                continue
            view_id = int(match.group(1))
            self.links.append(
                DocumentLink(
                    view_id=view_id,
                    href=absolute_view_url(view_id),
                    anchor_text=text,
                )
            )


def _pool_block_span(text: str, slug: str) -> tuple[int, int]:
    needle = f'slug = "{slug}"'
    idx = text.find(needle)
    if idx == -1:
        raise DiscoverError(f"slug {slug!r} not found in registry")
    start = text.rfind("[[pool]]", 0, idx)
    if start == -1:
        raise DiscoverError(f"[[pool]] header missing for slug {slug!r}")
    nxt = text.find("[[pool]]", idx)
    end = nxt if nxt != -1 else len(text)
    return start, end


def _apply_decision_to_block(block: str, decision: DiscoverDecision) -> str:
    updated = block
    if decision.reason == "north_beach_pair" and not decision.blocking:
        sources = sorted((item for item in decision.candidates if item.kind == "split_part" and item.source == "table"), key=lambda item: item.pool_identity)
        assignment = "pool_sources = [" + ", ".join(
            '{ pool = "' + item.pool_identity + '", url = "' + item.link.href + '" }' for item in sources) + "]"
        updated = re.sub(r"^(?:pdf_url|pool_sources)\s*=[^\n]*\n", "", updated, flags=re.MULTILINE)
        updated = re.sub(r'^(slug\s*=.*)$', lambda match: match[0] + "\n" + assignment, updated, count=1, flags=re.MULTILINE)
        updated = _ensure_source_status(updated, "published", insert=True)
    if decision.action == "adopt" and decision.new_url:
        if decision.kind == "session_grid" and re.search(r"^pool_sources\s*=", updated, re.MULTILINE):
            updated = re.sub(r"^pool_sources\s*=[^\n]*", lambda _: f'pdf_url = "{decision.new_url}"', updated, flags=re.MULTILINE)
        updated = _replace_quoted_field(updated, "pdf_url", decision.new_url)
        if decision.kind == "session_grid":
            updated = _ensure_source_status(updated, "published", insert=False)
        elif decision.kind == "split_part":
            updated = _ensure_source_status(
                updated, "missing_current_schedule", insert=True
            )
    if decision.action == "flag" and decision.kind == "split_part":
        updated = _ensure_source_status(
            updated, "missing_current_schedule", insert=True
        )

    existing_discovery = _block_discovery(updated, decision.slug)
    desired = _desired_discovery(decision)
    if desired == existing_discovery:
        return updated
    return _replace_or_insert_discovery(updated, desired)


def _off_table_current_grids(decision: DiscoverDecision) -> list[ClassifiedDocument]:
    current_id = view_id_from_url(decision.new_url or decision.old_url)
    if current_id is None:
        return []
    out: list[ClassifiedDocument] = []
    seen: set[int] = set()
    for item in decision.candidates:
        if (
            item.link.view_id == current_id
            and item.kind == "session_grid"
            and item.source in {"band", "persisted"}
            and item.link.view_id not in seen
        ):
            seen.add(item.link.view_id)
            out.append(item)
    return out


def _sibling_session_grids(decision: DiscoverDecision) -> list[ClassifiedDocument]:
    pin = view_id_from_url(decision.new_url or decision.old_url)
    out: list[ClassifiedDocument] = []
    seen: set[int] = set()
    for item in decision.candidates:
        if item.kind != "session_grid":
            continue
        if pin is not None and item.link.view_id == pin:
            continue
        if item.link.view_id in seen:
            continue
        seen.add(item.link.view_id)
        out.append(item)
    return out


def _desired_discovery(decision: DiscoverDecision) -> DiscoveryState | None:
    extras = [item for item in decision.extra_candidates if item.kind != "session_grid"]
    persist = _off_table_current_grids(decision)
    siblings = _sibling_session_grids(decision)
    persist_items: list[ClassifiedDocument] = []
    seen: set[int] = set()
    for item in persist + siblings:
        if item.link.view_id in seen:
            continue
        seen.add(item.link.view_id)
        persist_items.append(item)
    pin_item: ClassifiedDocument | None = None
    pin = view_id_from_url(decision.new_url or decision.old_url)
    if decision.reason == "sequential_windows" and pin is not None:
        pin_item = next(
            (item for item in decision.candidates if item.link.view_id == pin),
            None,
        )
    if decision.action in {"adopt", "unchanged"}:
        if persist_items or pin_item is not None:
            listed: list[ClassifiedDocument] = []
            seen_listed: set[int] = set()
            for item in ([pin_item] if pin_item is not None else []) + persist_items:
                if item.link.view_id in seen_listed:
                    continue
                seen_listed.add(item.link.view_id)
                listed.append(item)
            documents = listed + extras
            return DiscoveryState(
                action=decision.action,
                reason=decision.reason,
                documents=tuple(
                    DiscoveryDocument(
                        view_id=item.link.view_id,
                        kind=item.kind,
                        origin=item.source,
                    )
                    for item in documents
                ),
            )
        if not extras:
            return None
        return DiscoveryState(
            action=decision.action,
            reason=decision.reason,
            documents=tuple(
                DiscoveryDocument(
                    view_id=item.link.view_id,
                    kind=item.kind,
                    origin=item.source,
                )
                for item in extras
            ),
        )

    documents: list[DiscoveryDocument] = []
    seen: set[int] = set()
    for item in decision.candidates:
        if item.link.view_id in seen:
            continue
        seen.add(item.link.view_id)
        documents.append(
            DiscoveryDocument(
                view_id=item.link.view_id,
                kind=item.kind,
                origin=item.source,
            )
        )
    return DiscoveryState(action="flag", reason=decision.reason, documents=tuple(documents))


def _ensure_source_status(block: str, status: str, *, insert: bool) -> str:
    pattern = re.compile(r'^source_status\s*=\s*"(.*?)"', re.MULTILINE)
    match = pattern.search(block)
    if match:
        if match.group(1) == status:
            return block
        if status == "published" or insert:
            return pattern.sub(f'source_status = "{status}"', block, count=1)
        return block
    if not insert:
        return block
    return _insert_field_after(block, "official_page_url", "source_status", status)


def _replace_quoted_field(block: str, field: str, value: str) -> str:
    pattern = re.compile(rf'^({re.escape(field)}\s*=\s*)".*?"', re.MULTILINE)
    if pattern.search(block) is None:
        return block
    return pattern.sub(rf'\1"{value}"', block, count=1)


def _insert_field_after(block: str, after_field: str, field: str, value: str) -> str:
    pattern = re.compile(
        rf'^({re.escape(after_field)}\s*=\s*".*?"[ \t]*)(\n)', re.MULTILINE
    )
    match = pattern.search(block)
    if match is None:
        return block.rstrip() + f'\n{field} = "{value}"\n'
    return block[: match.end()] + f'{field} = "{value}"\n' + block[match.end() :]


def _block_discovery(block: str, slug: str) -> DiscoveryState | None:
    try:
        parsed = tomllib.loads(block)
    except tomllib.TOMLDecodeError:
        return None
    pool = parsed.get("pool")
    raw = None
    if isinstance(pool, list) and pool:
        raw = pool[0].get("discovery")
    elif isinstance(pool, dict):
        raw = pool.get("discovery")
    return parse_discovery(raw, slug)


def _replace_or_insert_discovery(block: str, discovery: DiscoveryState | None) -> str:
    try:
        document = tomlkit.parse(block)
    except tomlkit.exceptions.ParseError as exc:
        raise DiscoverError("cannot update invalid registry TOML block") from exc
    pools = document.get("pool")
    if not isinstance(pools, list) or not pools:
        raise DiscoverError("registry block does not contain a pool entry")
    pool = pools[0]
    if discovery is None:
        if "discovery" not in pool:
            return block
        del pool["discovery"]
        return tomlkit.dumps(document)

    value = tomlkit.parse(_render_discovery_assignment(discovery))["discovery"]
    pool["discovery"] = value
    return tomlkit.dumps(document)


def _render_discovery_assignment(discovery: DiscoveryState) -> str:
    documents = ", ".join(
        f'{{ id = {item.view_id}, kind = "{item.kind}", origin = "{item.origin}" }}'
        for item in discovery.documents
    )
    return (
        f'discovery = {{ action = "{discovery.action}", '
        f'reason = "{discovery.reason}", documents = [{documents}] }}'
    )


def _decision_to_json(decision: DiscoverDecision) -> dict:
    return {
        "slug": decision.slug,
        "action": decision.action,
        "old_url": decision.old_url,
        "new_url": decision.new_url,
        "kind": decision.kind,
        "reason": decision.reason,
        "blocking": decision.blocking,
        "unfetched_persisted": list(decision.unfetched_persisted),
        "candidates": [_classified_to_json(item) for item in decision.candidates],
        "extra_candidates": [
            _classified_to_json(item) for item in decision.extra_candidates
        ],
    }


def _classified_with_window(
    *,
    link: DocumentLink,
    kind: CandidateKind,
    filename: str | None,
    source: CandidateSource,
    page_text: str = "",
    grid_confirmed: bool | None = None,
    pdf_bytes: bytes | None = None,
) -> ClassifiedDocument:
    window = parse_window_with_source(
        page_text=page_text,
        anchor_text=link.anchor_text,
        filename=filename,
        year_default=pacific_today().year,
    )
    import hashlib
    from .signals import north_beach_pool_identity
    return ClassifiedDocument(
        pool_identity=north_beach_pool_identity(page_text),
        pdf_sha256=hashlib.sha256(pdf_bytes).hexdigest() if pdf_bytes else None,
        link=link,
        kind=kind,
        filename=filename,
        source=source,
        grid_confirmed=grid_confirmed,
        window_start=window[0] if window else None,
        window_end=window[1] if window else None,
        window_source=window[2] if window else None,
    )


def _iso_or_none(value: date | None) -> str | None:
    return value.isoformat() if value else None


def _range_label(start: date, end: date) -> str:
    return f"{start.isoformat()}..{end.isoformat()}"


def _candidate_window_line(item: ClassifiedDocument) -> str | None:
    if item.window_start is None or item.window_end is None:
        return None
    winning = _range_label(item.window_start, item.window_end)
    filename_parsed = parse_window_dates(
        page_text=None,
        anchor_text=None,
        filename=item.filename,
        year_default=pacific_today().year,
    )
    if filename_parsed is not None:
        filename_range = _range_label(*filename_parsed)
        if filename_range != winning:
            source = item.window_source or "parsed"
            return f"{item.link.view_id}: {source} {winning}; filename {filename_range}"
    return f"{item.link.view_id}: {winning}"


def _classified_to_json(item: ClassifiedDocument) -> dict:
    return {
        "view_id": item.link.view_id,
        "href": item.link.href,
        "anchor_text": item.link.anchor_text,
        "kind": item.kind,
        "filename": item.filename,
        "source": item.source,
        "window_start": _iso_or_none(item.window_start),
        "window_end": _iso_or_none(item.window_end),
        "pool_identity": item.pool_identity,
        "pdf_sha256": item.pdf_sha256,
        "window_source": item.window_source,
        "grid_confirmed": item.grid_confirmed,
    }


def _render_report(
    decisions: list[DiscoverDecision],
    persisted_by_slug: dict[str, frozenset[int]],
) -> str:
    lines = [
        "# Rec & Park PDF discovery",
        "",
        "| slug | action | blocking | reason | old | new |",
        "|---|---|---|---|---|---|",
    ]
    for decision in decisions:
        old_id = view_id_from_url(decision.old_url)
        new_id = view_id_from_url(decision.new_url or "")
        lines.append(
            f"| {decision.slug} | {decision.action} | "
            f"{'yes' if decision.blocking else 'no'} | {decision.reason} | "
            f"{old_id or ''} | {new_id or ''} |"
        )
    lines.append("")
    for decision in decisions:
        lines.append(f"## {decision.slug}")
        lines.append(f"- action: {decision.action}")
        lines.append(f"- reason: {decision.reason}")
        lines.append(f"- blocking: {decision.blocking}")
        if decision.reason == "fetch_error":
            lines.append("- registry: unchanged (facility page failed; prior discovery state kept)")
        elif decision.reason == "persisted_fetch_error":
            failed = ", ".join(str(view_id) for view_id in decision.unfetched_persisted)
            lines.append(
                f"- registry: unchanged (persisted view {failed} failed to fetch; "
                "discovery state kept so the ID is not forgotten)"
            )
        if decision.candidates:
            listed = ", ".join(
                f"{item.link.view_id}:{item.kind}:{item.source}"
                for item in decision.candidates
            )
            lines.append(f"- candidates: {listed}")
            for item in decision.candidates:
                window_line = _candidate_window_line(item)
                if window_line:
                    lines.append(f"- window {window_line}")
        extra = [
            item for item in decision.extra_candidates if item.kind != "session_grid"
        ]
        if extra:
            listed = ", ".join(
                f"{item.link.view_id}:{item.kind}:{item.source}" for item in extra
            )
            lines.append(f"- extra: {listed}")
            for item in extra:
                window_line = _candidate_window_line(item)
                if window_line:
                    lines.append(f"- window {window_line}")
        persisted = persisted_by_slug.get(decision.slug) or frozenset()
        if persisted:
            lines.append(
                f"- persisted: {', '.join(str(view_id) for view_id in sorted(persisted))}"
            )
        lines.append("")
    return "\n".join(lines)
