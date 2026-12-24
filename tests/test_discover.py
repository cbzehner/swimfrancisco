from __future__ import annotations

import json
from contextlib import contextmanager
from datetime import date
from pathlib import Path

import httpx
import pytest
from click.testing import CliRunner

from schedules.cli import cli
from schedules.direct_sources.http import BOT_USER_AGENT
from schedules.discover import (
    VIEW_ID_RE,
    ClassifiedDocument,
    DiscoverDecision,
    DiscoverError,
    DocumentLink,
    _classified_to_json,
    _render_report,
    apply_discover_decision,
    choose_roll,
    classify_pdf,
    discover_all,
    discover_facility_documents,
    persisted_discovery_ids,
    rec_park_entries,
)
from schedules.models import DiscoveryDocument, DiscoveryState, PoolEntry
from schedules.registry import load_registry
from schedules.window_dates import parse_window_dates, windows_disjoint

FIXTURE_DIR = Path(__file__).parent / "fixtures" / "discover"
FIXTURE_REGISTRY = FIXTURE_DIR / "registry.toml"
REC_PARK_SLUGS = [
    "balboa-pool",
    "coffman-pool",
    "garfield-pool",
    "hamilton-pool",
    "martin-luther-king-jr-pool",
    "mission-community-pool",
    "north-beach-pool",
    "rossi-pool",
    "sava-pool",
]


def _fixture(name: str) -> str:
    return (FIXTURE_DIR / name).read_text()


def _pdf_bytes() -> bytes:
    return b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"


def _pdf_with_text(text: str) -> bytes:
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1", "replace")
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.1\n")
    offsets = [0]
    for index, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{index} 0 obj\n".encode() + body + b"\nendobj\n"
    xref_at = len(out)
    out += f"xref\n0 {len(objs) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for offset in offsets[1:]:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n"
    ).encode()
    return bytes(out)


def _grid_pdf() -> bytes:
    return _pdf_with_text("Monday Tuesday Wednesday Thursday Friday")


def _link(view_id: int, text: str) -> DocumentLink:
    return DocumentLink(
        view_id=view_id,
        href=f"https://sfrecpark.org/DocumentCenter/View/{view_id}",
        anchor_text=text,
    )


def _classified(
    view_id: int,
    kind: str,
    *,
    text: str = "",
    source: str = "table",
    filename: str | None = None,
    grid_confirmed: bool | None = None,
    window_start: date | None = None,
    window_end: date | None = None,
) -> ClassifiedDocument:
    return ClassifiedDocument(
        link=_link(view_id, text),
        kind=kind,  # type: ignore[arg-type]
        filename=filename,
        source=source,  # type: ignore[arg-type]
        grid_confirmed=grid_confirmed,
        window_start=window_start,
        window_end=window_end,
    )


def _entry(
    slug: str,
    *,
    view_id: int,
    status: str = "published",
    notes: str | None = None,
    page: str | None = None,
) -> PoolEntry:
    return PoolEntry(
        slug=slug,
        pdf_url=f"https://sfrecpark.org/DocumentCenter/View/{view_id}",
        official_page_url=page
        or f"https://sfrecpark.org/facilities/facility/details/{slug}",
        source_status=status,  # type: ignore[arg-type]
        source_kind="sfrecpark_pdf",
        notes=notes,
    )


def _discovery(action: str, reason: str, *documents: tuple[int, str, str]) -> DiscoveryState:
    return DiscoveryState(
        action=action,  # type: ignore[arg-type]
        reason=reason,
        documents=tuple(
            DiscoveryDocument(view_id=view_id, kind=kind, origin=origin)  # type: ignore[arg-type]
            for view_id, kind, origin in documents
        ),
    )


def _copy_registry(tmp_path: Path) -> Path:
    dest = tmp_path / "registry.toml"
    dest.write_text(FIXTURE_REGISTRY.read_text())
    return dest


def _view_response(
    url: str, *, status: int, content: bytes, content_type: str, filename: str | None
):
    headers = {"Content-Type": content_type}
    if filename:
        headers["Content-Disposition"] = f'inline; filename="{filename}"'
    return httpx.Response(
        status, content=content, headers=headers, request=httpx.Request("GET", url)
    )


def _install_http(
    monkeypatch,
    *,
    pages: dict[str, str] | None = None,
    views: dict[int, dict] | None = None,
    requested: list[str] | None = None,
):
    pages = pages or {}
    views = views or {}
    requested = requested if requested is not None else []
    seen: dict = {}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            seen["headers"] = kwargs.get("headers")
            seen["timeout"] = kwargs.get("timeout")

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        @contextmanager
        def stream(self, method: str, url: str):
            # Bounded PDF reads stream; re-wrap so iter_raw() is available.
            response = self.get(url)
            yield httpx.Response(
                response.status_code,
                stream=httpx.ByteStream(response.content),
                headers=response.headers,
                request=response.request,
            )

        def get(self, url: str):
            requested.append(url)
            if "bayclubs.com" in url:
                raise AssertionError(f"bay-club must not be fetched: {url}")
            view_match = None
            match = VIEW_ID_RE.search(url)
            if match:
                view_match = int(match.group(1))
            if view_match is not None:
                spec = views.get(
                    view_match,
                    {"status": 404, "content": b"missing", "type": "text/plain"},
                )
                return _view_response(
                    url,
                    status=spec.get("status", 200),
                    content=spec.get("content", _pdf_bytes()),
                    content_type=spec.get("type", "application/pdf"),
                    filename=spec.get("filename"),
                )
            html = pages.get(url)
            if html is None:
                html = _fixture("empty-table.html")
            return httpx.Response(
                200,
                text=html,
                headers={"Content-Type": "text/html"},
                request=httpx.Request("GET", url),
            )

    monkeypatch.setattr("schedules.discover.httpx.Client", FakeClient)
    return seen, requested


def _freeze_today(monkeypatch) -> None:
    monkeypatch.setattr("schedules.discover.pacific_today", lambda: date(2026, 8, 19))


def test_bot_user_agent_constant() -> None:
    assert BOT_USER_AGENT == "SwimFranciscoScheduleBot/0.1 (+https://swimfrancisco.com)"


def test_fetch_text_and_koret_use_shared_bot_user_agent() -> None:
    source = (
        Path(__file__).resolve().parents[1]
        / "schedule-tools/src/schedules/direct_sources/http.py"
    ).read_text()
    assert source.count("BOT_USER_AGENT") >= 3
    assert (
        source.count("SwimFranciscoScheduleBot/0.1 (+https://swimfrancisco.com)") == 1
    )


def test_hamilton_fixture_collects_one_grid_and_ignores_deck_rules() -> None:
    links = discover_facility_documents(_fixture("hamilton-one-grid.html"))
    assert [link.view_id for link in links] == [29800]
    assert "Fall 2026" in links[0].anchor_text
    assert links[0].href == "https://sfrecpark.org/DocumentCenter/View/29800"


def test_north_beach_fixture_collects_two_split_links() -> None:
    links = discover_facility_documents(_fixture("north-beach-two-grids.html"))
    assert [link.view_id for link in links] == [29778, 29779]


def test_sava_fixture_collects_following_tr_link() -> None:
    links = discover_facility_documents(_fixture("sava-two-session-grids.html"))
    assert [link.view_id for link in links] == [29815]


def test_empty_table_returns_no_links() -> None:
    assert discover_facility_documents(_fixture("empty-table.html")) == []


def test_classify_session_grid_vs_flyer_vs_jpeg_vs_part() -> None:
    grid = classify_pdf(
        _link(29800, "Hamilton Pool _ Fall 2026 _ August 18 to December 12"),
        pool_slug="hamilton-pool",
        pdf_bytes=_pdf_bytes(),
        filename="Hamilton Pool _ Fall 2026 _ August 18 to December 12.pdf",
    )
    flyer = classify_pdf(
        _link(29808, "Garfield Pool Maintenance Closure 8-14_9-7 2026"),
        pool_slug="garfield-pool",
        pdf_bytes=_pdf_bytes(),
        filename="Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
    )
    jpeg = classify_pdf(
        _link(29807, "Zoo Budget"),
        pool_slug="garfield-pool",
        pdf_bytes=b"\xff\xd8\xff\xe0",
        filename="zoo-budget.jpg",
    )
    part = classify_pdf(
        _link(29802, "MLK Pool_Fall2026_pt1_Aug 18_Sep26"),
        pool_slug="martin-luther-king-jr-pool",
        pdf_bytes=_pdf_bytes(),
        filename="MLK Pool_Fall2026_pt1_Aug 18_Sep26.pdf",
    )
    assert grid.kind == "session_grid"
    assert flyer.kind == "closure_notice"
    assert jpeg.kind == "other"
    assert part.kind == "session_grid"


def test_fall12026_is_not_split_part() -> None:
    classified = classify_pdf(
        _link(29815, "Sava_Pool_Fall12026_Aug18toDec26_"),
        pool_slug="sava-pool",
        pdf_bytes=_pdf_bytes(),
        filename="Sava_Pool_Fall12026_Aug18toDec26_.pdf",
    )
    assert classified.kind == "session_grid"


def test_cool_warm_is_still_split_part() -> None:
    cool = classify_pdf(
        _link(29778, "North Beach Cool Pool Fall 2026"),
        pool_slug="north-beach-pool",
        pdf_bytes=_pdf_bytes(),
        filename="North Beach Cool Pool Fall 2026.pdf",
    )
    warm = classify_pdf(
        _link(29779, "North Beach Warm Pool Fall 2026"),
        pool_slug="north-beach-pool",
        pdf_bytes=_pdf_bytes(),
        filename="North Beach Warm Pool Fall 2026.pdf",
    )
    assert cool.kind == "split_part"
    assert warm.kind == "split_part"


def test_cool_warm_concatenated_is_split_part() -> None:
    cool = classify_pdf(
        _link(29778, "CoolPool Fall 2026"),
        pool_slug="north-beach-pool",
        pdf_bytes=_pdf_bytes(),
        filename="CoolPool_Fall2026.pdf",
    )
    warm = classify_pdf(
        _link(29779, "WarmPool Fall 2026"),
        pool_slug="north-beach-pool",
        pdf_bytes=_pdf_bytes(),
        filename="WarmPool_Fall2026.pdf",
    )
    assert cool.kind == "split_part"
    assert warm.kind == "split_part"


def test_rossi_concatenated_filename_is_session_grid() -> None:
    classified = classify_pdf(
        _link(29804, "RossiPool_Fall2026_Aug16toDec10"),
        pool_slug="rossi-pool",
        pdf_bytes=_pdf_bytes(),
        filename="RossiPool_Fall2026_Aug16toDec10.pdf",
    )
    assert classified.kind == "session_grid"


def test_page1_closed_cells_do_not_demote_fall_schedule_title(monkeypatch) -> None:
    monkeypatch.setattr(
        "schedules.discover.extract_page_texts",
        lambda _bytes: ["Closed every 4th Thursday"],
    )
    classified = classify_pdf(
        _link(29804, "RossiPool_Fall2026_Aug16toDec10"),
        pool_slug="rossi-pool",
        pdf_bytes=_pdf_bytes(),
        filename="RossiPool_Fall2026_Aug16toDec10.pdf",
    )
    assert classified.kind == "session_grid"


def test_page1_warm_word_does_not_split_fall_schedule_title(monkeypatch) -> None:
    monkeypatch.setattr(
        "schedules.discover.extract_page_texts",
        lambda _bytes: ["Warm water exercise on Fridays"],
    )
    classified = classify_pdf(
        _link(29800, "Hamilton Pool Fall 2026"),
        pool_slug="hamilton-pool",
        pdf_bytes=_pdf_bytes(),
        filename="Hamilton Pool Fall 2026.pdf",
    )
    assert classified.kind == "session_grid"


def test_rossian_does_not_match_rossi() -> None:
    classified = classify_pdf(
        _link(1, "Rossian Pool Fall 2026"),
        pool_slug="rossi-pool",
        pdf_bytes=_pdf_bytes(),
        filename="Rossian Pool Fall 2026.pdf",
    )
    assert classified.kind == "other"


def test_mlk_pt2_is_session_grid() -> None:
    classified = classify_pdf(
        _link(29803, "MLK Pool_Fall2026_pt2_Sep27_Dec12"),
        pool_slug="martin-luther-king-jr-pool",
        pdf_bytes=_pdf_bytes(),
        filename="MLK Pool_Fall2026_pt2_Sep27_Dec12.pdf",
    )
    assert classified.kind == "session_grid"


@pytest.mark.parametrize(
    ("page_text", "anchor_text", "filename", "expected"),
    [
        (None, None, "Aug18toDec26", (date(2026, 8, 18), date(2026, 12, 26))),
        (None, None, "Aug18toDec26_", (date(2026, 8, 18), date(2026, 12, 26))),
        (
            "August 18–28 plus nearby 2026",
            None,
            None,
            (date(2026, 8, 18), date(2026, 8, 28)),
        ),
        (
            "August 18-28 plus nearby 2026",
            None,
            None,
            (date(2026, 8, 18), date(2026, 8, 28)),
        ),
        (None, None, "Aug 18_Sep26", (date(2026, 8, 18), date(2026, 9, 26))),
        (None, None, "Aug18_toOct17", (date(2026, 8, 18), date(2026, 10, 17))),
        (None, "Sept 8 to Dec 10", None, (date(2026, 9, 8), date(2026, 12, 10))),
        (
            None,
            "September 8 to December 10",
            None,
            (date(2026, 9, 8), date(2026, 12, 10)),
        ),
        (None, "8-14_9-7 2026", None, (date(2026, 8, 14), date(2026, 9, 7))),
        (None, "Aug 11 to Aug 29", None, (date(2026, 8, 11), date(2026, 8, 29))),
        (
            "August 18–28 2026",
            None,
            "Aug18toDec26",
            (date(2026, 8, 18), date(2026, 8, 28)),
        ),
        (
            "August 18- December 12",
            None,
            None,
            (date(2026, 8, 18), date(2026, 12, 12)),
        ),
        (
            "JUNE 9- JUNE 20",
            None,
            None,
            (date(2026, 6, 9), date(2026, 6, 20)),
        ),
        (
            "AUGUST 18 – DECEMBER 12",
            None,
            None,
            (date(2026, 8, 18), date(2026, 12, 12)),
        ),
        (
            "JUNE 30TH- AUGUST  15TH",
            None,
            None,
            (date(2026, 6, 30), date(2026, 8, 15)),
        ),
        (
            "COFFMAN POOL Fall 2026 SCHEDULE (August 18- December 12)",
            None,
            "Aug18toOct17",
            (date(2026, 8, 18), date(2026, 12, 12)),
        ),
    ],
)
def test_parse_window_dates_fixture_rows(
    page_text: str | None,
    anchor_text: str | None,
    filename: str | None,
    expected: tuple[date, date],
) -> None:
    parsed = parse_window_dates(
        page_text=page_text,
        anchor_text=anchor_text,
        filename=filename,
        year_default=2026,
    )
    assert parsed == expected


def test_windows_disjoint_adjacent_days() -> None:
    assert windows_disjoint(
        (date(2026, 8, 18), date(2026, 8, 28)),
        (date(2026, 8, 29), date(2026, 12, 12)),
    )
    assert not windows_disjoint(
        (date(2026, 8, 11), date(2026, 8, 29)),
        (date(2026, 8, 11), date(2026, 8, 29)),
    )
    assert not windows_disjoint(
        (date(2026, 8, 18), date(2026, 12, 26)),
        (date(2026, 8, 29), date(2026, 12, 12)),
    )


def test_numeric_page1_window_parses() -> None:
    assert parse_window_dates(
        page_text="SPRING 2026\n05/12/2026 - 06/06/2026\nAdditional Information",
        anchor_text=None,
        filename=None,
        year_default=2026,
    ) == (date(2026, 5, 12), date(2026, 6, 6))
    # Two-digit years are closure notes, not windows.
    assert (
        parse_window_dates(
            page_text="Closed 6/6/26 9am - 1pm In-Service",
            anchor_text=None,
            filename=None,
            year_default=2026,
        )
        is None
    )


def test_parse_window_dates_end_before_start_is_unparseable() -> None:
    assert (
        parse_window_dates(
            page_text=None,
            anchor_text="Dec 10 to Aug 18",
            filename=None,
            year_default=2026,
        )
        is None
    )


def test_sava_29815_header_beats_filename() -> None:
    classified = classify_pdf(
        _link(29815, "Sava_Pool_Fall12026_Aug18toDec26_"),
        pool_slug="sava-pool",
        pdf_bytes=_pdf_with_text("Sava Pool Fall 1\nAugust 18-28 2026\nMonday Tuesday Wednesday"),
        filename="Sava_Pool_Fall12026_Aug18toDec26_.pdf",
    )
    assert classified.kind == "session_grid"
    assert classified.window_start == date(2026, 8, 18)
    assert classified.window_end == date(2026, 8, 28)
    payload = _classified_to_json(classified)
    assert payload["window_start"] == "2026-08-18"
    assert payload["window_end"] == "2026-08-28"


def test_classified_to_json_emits_null_windows() -> None:
    payload = _classified_to_json(_classified(19019, "other", filename="deck-rules.pdf"))
    assert payload["window_start"] is None
    assert payload["window_end"] is None


def test_render_report_prints_page1_and_filename_when_they_disagree() -> None:
    decision = DiscoverDecision(
        slug="sava-pool",
        action="flag",
        old_url="https://sfrecpark.org/DocumentCenter/View/29571",
        new_url=None,
        kind="session_grid",
        reason="multiple_windows",
        candidates=(
            ClassifiedDocument(
                link=_link(29815, "Sava_Pool_Fall12026_Aug18toDec26_"),
                kind="session_grid",
                filename="Sava_Pool_Fall12026_Aug18toDec26_.pdf",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
                window_source="page-1",
            ),
        ),
        extra_candidates=(),
        blocking=True,
    )
    report = _render_report([decision], {})
    assert "page-1 2026-08-18..2026-08-28" in report
    assert "filename 2026-08-18..2026-12-26" in report


def test_render_report_does_not_label_anchor_win_as_page1(monkeypatch) -> None:
    # "Aug18toDec26.pdf" prints no year, so the report reads it in the current one.
    monkeypatch.setattr("schedules.discover.pacific_today", lambda: date(2026, 8, 19))
    decision = DiscoverDecision(
        slug="garfield-pool",
        action="flag",
        old_url="https://sfrecpark.org/DocumentCenter/View/29564",
        new_url=None,
        kind="closure_notice",
        reason="band_session_grid",
        candidates=(
            ClassifiedDocument(
                link=_link(29808, "Garfield Pool Maintenance Closure 8-14_9-7 2026"),
                kind="closure_notice",
                filename="Aug18toDec26.pdf",
                source="table",
                window_start=date(2026, 8, 14),
                window_end=date(2026, 9, 7),
                window_source="anchor",
            ),
        ),
        extra_candidates=(),
        blocking=True,
    )
    report = _render_report([decision], {})
    assert "anchor 2026-08-14..2026-09-07" in report
    assert "filename 2026-08-18..2026-12-26" in report
    assert "page-1" not in report


def test_closure_notice_wins_over_weekday_grid_header(monkeypatch) -> None:
    monkeypatch.setattr(
        "schedules.discover.extract_page_texts",
        lambda _bytes: ["Monday Tuesday Wednesday Thursday Friday"],
    )
    classified = classify_pdf(
        _link(29808, "Garfield Pool Maintenance Closure 8-14_9-7 2026"),
        pool_slug="garfield-pool",
        pdf_bytes=_pdf_bytes(),
        filename="Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
    )
    assert classified.kind == "closure_notice"


def test_choose_roll_adopts_unique_table_grid() -> None:
    entry = _entry("hamilton-pool", view_id=29599)
    decision = choose_roll(
        entry, [_classified(29800, "session_grid", text="Hamilton Pool Fall 2026")]
    )
    assert decision.action == "adopt"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29800"


def test_choose_roll_flags_unique_table_grid_without_page_header() -> None:
    entry = _entry("hamilton-pool", view_id=29599)
    decision = choose_roll(
        entry,
        [
            _classified(
                29800,
                "session_grid",
                text="Hamilton Pool Fall 2026",
                grid_confirmed=False,
            )
        ],
    )
    assert decision.action == "flag"
    assert decision.reason == "no_grid_header"
    assert decision.blocking is True
    assert decision.new_url is None


def test_choose_roll_unchanged_when_same_id() -> None:
    entry = _entry("hamilton-pool", view_id=29800)
    decision = choose_roll(entry, [_classified(29800, "session_grid")])
    assert decision.action == "unchanged"
    assert decision.blocking is False


def test_choose_roll_flags_split_and_signals_missing_status() -> None:
    entry = _entry("north-beach-pool", view_id=29778)
    decision = choose_roll(
        entry,
        [
            _classified(29778, "split_part", text="North Beach Cool Pool"),
            _classified(29779, "split_part", text="North Beach Warm Pool"),
        ],
    )
    assert decision.action == "flag"
    assert decision.reason == "incomplete_or_conflicting_pair"
    assert decision.blocking is True
    assert decision.new_url is None


def test_choose_roll_sequential_windows_adopts_table() -> None:
    entry = _entry("sava-pool", view_id=29571)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(
                29805,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.action == "adopt"
    assert decision.reason == "sequential_windows"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29815"
    assert {item.link.view_id for item in decision.candidates} == {29815, 29805}
    assert all(item.kind != "session_grid" for item in decision.extra_candidates)
    assert entry.source_status == "published"


def test_choose_roll_mlk_pt1_pt2_is_sequential() -> None:
    entry = _entry("martin-luther-king-jr-pool", view_id=29578)
    decision = choose_roll(
        entry,
        [
            _classified(
                29802,
                "session_grid",
                text="MLK Pool_Fall2026_pt1",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 9, 26),
            ),
            _classified(
                29803,
                "session_grid",
                text="MLK Pool_Fall2026_pt2",
                source="band",
                window_start=date(2026, 9, 27),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.action == "adopt"
    assert decision.reason == "sequential_windows"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29802"
    assert entry.source_status == "published"


def test_choose_roll_flags_band_only() -> None:
    entry = _entry("garfield-pool", view_id=29564)
    decision = choose_roll(
        entry,
        [
            _classified(29808, "closure_notice", source="table"),
            _classified(29799, "session_grid", source="band"),
        ],
    )
    assert decision.action == "flag"
    assert decision.reason == "band_session_grid"
    assert decision.blocking is True


def test_choose_roll_unchanged_when_current_is_classified_session_grid() -> None:
    entry = _entry("garfield-pool", view_id=29799)
    flyer = _classified(29808, "closure_notice", source="table")
    grid = _classified(29799, "session_grid", source="band")
    decision = choose_roll(entry, [flyer, grid])
    assert decision.action == "unchanged"
    assert decision.blocking is False
    assert [item.link.view_id for item in decision.extra_candidates] == [29808]
    assert all(item.kind != "session_grid" for item in decision.extra_candidates)


def test_choose_roll_current_id_with_sibling_is_sequential_unchanged() -> None:
    entry = _entry("sava-pool", view_id=29815)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(
                29805,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.action == "unchanged"
    assert decision.reason == "sequential_windows"
    assert decision.blocking is False
    assert decision.new_url == entry.pdf_url
    assert {item.link.view_id for item in decision.candidates} == {29815, 29805}


def test_choose_roll_unparsed_sibling_flags_windows_unparsed() -> None:
    entry = _entry("sava-pool", view_id=29815)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(29805, "session_grid", source="band"),
        ],
    )
    assert decision.action == "flag"
    assert decision.reason == "windows_unparsed"
    assert decision.blocking is True
    assert decision.new_url is None
    assert {item.link.view_id for item in decision.candidates} == {29815, 29805}


def test_choose_roll_overlapping_windows_flags() -> None:
    entry = _entry("sava-pool", view_id=29571)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 12, 26),
            ),
            _classified(
                29805,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.action == "flag"
    assert decision.reason == "overlapping_windows"
    assert decision.blocking is True
    assert decision.new_url is None


def test_choose_roll_equal_range_duplicate_is_not_overlap() -> None:
    entry = _entry("sava-pool", view_id=29571)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(
                29806,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(
                29805,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.reason == "sequential_windows"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29815"
    assert {item.link.view_id for item in decision.candidates} == {29815, 29806, 29805}


def test_choose_roll_two_table_grids_picks_window_containing_today(
    monkeypatch,
) -> None:
    monkeypatch.setattr("schedules.discover.pacific_today", lambda: date(2026, 8, 19))
    entry = _entry("sava-pool", view_id=29571)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(
                29805,
                "session_grid",
                source="table",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.reason == "sequential_windows"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29815"


def test_choose_roll_zero_table_two_band_grids_is_band_session_grid() -> None:
    entry = _entry("sava-pool", view_id=29571)
    decision = choose_roll(
        entry,
        [
            _classified(
                29815,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _classified(
                29805,
                "session_grid",
                source="band",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
    )
    assert decision.action == "flag"
    assert decision.reason == "band_session_grid"
    assert decision.blocking is True


def test_choose_roll_flags_when_not_published() -> None:
    entry = _entry("north-beach-pool", view_id=29778, status="missing_current_schedule")
    decision = choose_roll(
        entry,
        [
            _classified(29778, "split_part"),
            _classified(29779, "split_part"),
        ],
    )
    assert decision.action == "flag"
    assert decision.blocking is True
    assert decision.new_url is None


def test_choose_roll_empty_table() -> None:
    entry = _entry("hamilton-pool", view_id=29599)
    decision = choose_roll(entry, [])
    assert decision.action == "flag"
    assert decision.reason == "empty_table"
    assert decision.blocking is True


def test_persisted_discovery_ids_reads_structured_state() -> None:
    assert persisted_discovery_ids(_discovery("flag", "closure_notice", (29808, "closure_notice", "table"), (29799, "session_grid", "band"))) == frozenset({29799})
    assert persisted_discovery_ids(_discovery("adopt", "session_grid", (29808, "closure_notice", "table"))) == frozenset()
    assert persisted_discovery_ids(_discovery("adopt", "session_grid", (29799, "session_grid", "persisted"))) == frozenset({29799})
    assert persisted_discovery_ids(_discovery("unchanged", "current_session_grid", (29805, "session_grid", "band"))) == frozenset({29805})


def test_selection_is_exactly_nine_rec_park_pools() -> None:
    slugs = [entry.slug for entry in rec_park_entries(load_registry(FIXTURE_REGISTRY))]
    assert slugs == REC_PARK_SLUGS
    assert "bay-club-gateway" not in slugs


def test_apply_flag_hamilton_inserts_notes_after_official_page_url(
    tmp_path, monkeypatch
) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="hamilton-pool",
        action="flag",
        old_url="https://sfrecpark.org/DocumentCenter/View/29599",
        new_url=None,
        kind="closure_notice",
        reason="empty_table",
        candidates=(),
        extra_candidates=(),
        blocking=True,
    )
    apply_discover_decision(path, decision)
    text = path.read_text()
    assert 'official_page_url = "https://sfrecpark.org/facilities/facility/details/Hamilton-Pool-215"\n' in text
    assert 'discovery = { action = "flag", reason = "empty_table", documents = [] }' in text
    loaded = load_registry(path)
    hamilton = next(entry for entry in loaded if entry.slug == "hamilton-pool")
    coffman = next(entry for entry in loaded if entry.slug == "coffman-pool")
    assert hamilton.discovery == _discovery("flag", "empty_table")
    assert hamilton.pdf_url.endswith("/29599")
    assert coffman.pdf_url.endswith("/29563")
    assert coffman.notes is None


def test_apply_adopt_hamilton_rewrites_pdf_url(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="hamilton-pool",
        action="adopt",
        old_url="https://sfrecpark.org/DocumentCenter/View/29599",
        new_url="https://sfrecpark.org/DocumentCenter/View/29800",
        kind="session_grid",
        reason="session_grid",
        candidates=(_classified(29800, "session_grid"),),
        extra_candidates=(),
        blocking=False,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    hamilton = next(entry for entry in loaded if entry.slug == "hamilton-pool")
    mission = next(entry for entry in loaded if entry.slug == "mission-community-pool")
    assert hamilton.pdf_url.endswith("/29800")
    assert hamilton.notes is None
    assert hamilton.source_status == "published"
    assert mission.pdf_url.endswith("/29566")


def test_apply_north_beach_converts_single_line_notes(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    original = next(
        entry for entry in load_registry(path) if entry.slug == "north-beach-pool"
    )
    decision = DiscoverDecision(
        slug="north-beach-pool",
        action="flag",
        old_url=original.pdf_url,
        new_url=None,
        kind="split_part",
        reason="split_part",
        candidates=(
            _classified(29778, "split_part", text="Cool Pool"),
            _classified(29779, "split_part", text="Warm Pool"),
        ),
        extra_candidates=(),
        blocking=True,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    north = next(entry for entry in loaded if entry.slug == "north-beach-pool")
    assert north.source_status == "missing_current_schedule"
    assert north.pdf_url.endswith("/29778")
    assert north.discovery == _discovery("flag", "split_part", (29778, "split_part", "table"), (29779, "split_part", "table"))
    assert "Official page split the current North Beach" in north.notes
    assert 'discovery = { action = "flag", reason = "split_part"' in path.read_text()


def test_discovery_writer_ignores_examples_inside_human_notes(tmp_path, monkeypatch) -> None:
    path = _copy_registry(tmp_path)
    marker = (
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Hamilton-Pool-215"\n'
    )
    notes = (
        'notes = """\n'
        'Human example: discovery = { action = "flag", reason = "example", documents = [] }\n'
        'Keep this explanation.\n"""\n'
    )
    text = path.read_text()
    assert marker in text
    path.write_text(text.replace(marker, marker + notes, 1))
    decision = DiscoverDecision(
        slug="hamilton-pool",
        action="adopt",
        old_url="https://sfrecpark.org/DocumentCenter/View/29599",
        new_url="https://sfrecpark.org/DocumentCenter/View/29800",
        kind="session_grid",
        reason="session_grid",
        candidates=(_classified(29800, "session_grid"),),
        extra_candidates=(),
        blocking=False,
    )

    apply_discover_decision(path, decision)

    hamilton = next(entry for entry in load_registry(path) if entry.slug == "hamilton-pool")
    assert 'Human example: discovery = { action = "flag", reason = "example", documents = [] }' in hamilton.notes
    assert hamilton.discovery is None
    assert hamilton.pdf_url.endswith("/29800")


def test_discovery_writer_preserves_trailing_comments(tmp_path, monkeypatch) -> None:
    path = _copy_registry(tmp_path)
    marker = (
        'slug = "garfield-pool"\n'
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n'
    )
    assignment = (
        'discovery = { action = "flag", reason = "old", documents = [] } '
        '  # preserve {old} this comment\n'
    )
    text = path.read_text()
    assert marker in text
    path.write_text(text.replace(marker, marker + assignment, 1))
    decision = DiscoverDecision(
        slug="garfield-pool",
        action="flag",
        old_url="https://sfrecpark.org/DocumentCenter/View/29564",
        new_url=None,
        kind="closure_notice",
        reason="closure_notice",
        candidates=(_classified(29808, "closure_notice"),),
        extra_candidates=(),
        blocking=True,
    )

    apply_discover_decision(path, decision)

    garfield = next(entry for entry in load_registry(path) if entry.slug == "garfield-pool")
    assert garfield.discovery is not None
    assert garfield.discovery.reason == "closure_notice"
    updated = path.read_text()
    assert updated.count("discovery = {") == 1
    assert "# preserve {old} this comment" in updated


def test_apply_sequential_windows_adopts_table_and_persists_sibling(
    tmp_path, monkeypatch
) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="sava-pool",
        action="adopt",
        old_url="https://sfrecpark.org/DocumentCenter/View/29571",
        new_url="https://sfrecpark.org/DocumentCenter/View/29815",
        kind="session_grid",
        reason="sequential_windows",
        candidates=(
            _classified(29815, "session_grid", source="table"),
            _classified(29805, "session_grid", source="band"),
        ),
        extra_candidates=(),
        blocking=False,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    sava = next(entry for entry in loaded if entry.slug == "sava-pool")
    assert sava.source_status == "published"
    assert sava.pdf_url.endswith("/29815")
    assert sava.discovery == _discovery("adopt", "sequential_windows", (29815, "session_grid", "table"), (29805, "session_grid", "band"))


def test_apply_split_part_sets_missing_current_schedule(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="north-beach-pool",
        action="flag",
        old_url="https://sfrecpark.org/DocumentCenter/View/29778",
        new_url=None,
        kind="split_part",
        reason="split_part",
        candidates=(_classified(29778, "split_part", text="North Beach Cool Pool"),),
        extra_candidates=(),
        blocking=True,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    north = next(entry for entry in loaded if entry.slug == "north-beach-pool")
    assert north.source_status == "missing_current_schedule"
    assert north.pdf_url.endswith("/29778")


def test_adopt_session_grid_sets_published(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="north-beach-pool",
        action="adopt",
        old_url="https://sfrecpark.org/DocumentCenter/View/29778",
        new_url="https://sfrecpark.org/DocumentCenter/View/29800",
        kind="session_grid",
        reason="operator_adopt",
        candidates=(_classified(29800, "session_grid"),),
        extra_candidates=(),
        blocking=False,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    north = next(entry for entry in loaded if entry.slug == "north-beach-pool")
    assert north.source_status == "published"
    assert north.pdf_url.endswith("/29800")
    assert north.notes is not None
    assert not north.notes.startswith("discover:")


def test_adopt_split_part_does_not_set_published(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="north-beach-pool",
        action="adopt",
        old_url="https://sfrecpark.org/DocumentCenter/View/29778",
        new_url="https://sfrecpark.org/DocumentCenter/View/29778",
        kind="split_part",
        reason="operator_adopt",
        candidates=(_classified(29778, "split_part"),),
        extra_candidates=(),
        blocking=False,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    north = next(entry for entry in loaded if entry.slug == "north-beach-pool")
    assert north.source_status == "missing_current_schedule"
    assert north.pdf_url.endswith("/29778")


def test_adopt_split_part_on_published_sets_missing(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    path = _copy_registry(tmp_path)
    decision = DiscoverDecision(
        slug="hamilton-pool",
        action="adopt",
        old_url="https://sfrecpark.org/DocumentCenter/View/29599",
        new_url="https://sfrecpark.org/DocumentCenter/View/29778",
        kind="split_part",
        reason="operator_adopt",
        candidates=(_classified(29778, "split_part", text="Cool Pool"),),
        extra_candidates=(),
        blocking=False,
    )
    apply_discover_decision(path, decision)
    loaded = load_registry(path)
    hamilton = next(entry for entry in loaded if entry.slug == "hamilton-pool")
    assert hamilton.source_status == "missing_current_schedule"
    assert hamilton.pdf_url.endswith("/29778")


def test_machine_line_upsert_is_idempotent_ignoring_date(tmp_path, monkeypatch) -> None:
    path = _copy_registry(tmp_path)
    text = path.read_text()
    text = text.replace(
        'slug = "garfield-pool"\npdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n',
        'slug = "garfield-pool"\npdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n'
        'discovery = { action = "flag", reason = "closure_notice", documents = [{ id = 29808, kind = "closure_notice", origin = "table" }, { id = 29799, kind = "session_grid", origin = "band" }] }\n',
    )
    path.write_text(text)
    _freeze_today(monkeypatch)
    decision = DiscoverDecision(
        slug="garfield-pool",
        action="flag",
        old_url="https://sfrecpark.org/DocumentCenter/View/29564",
        new_url=None,
        kind="session_grid",
        reason="closure_notice",
        candidates=(
            _classified(29808, "closure_notice", source="table"),
            _classified(29799, "session_grid", source="band"),
        ),
        extra_candidates=(),
        blocking=True,
    )
    apply_discover_decision(path, decision)
    discovery = next(
        entry for entry in load_registry(path) if entry.slug == "garfield-pool"
    ).discovery
    assert discovery == _discovery("flag", "closure_notice", (29808, "closure_notice", "table"), (29799, "session_grid", "band"))


def test_discover_all_hamilton_adopts(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    pages = {entry.official_page_url: _fixture("hamilton-one-grid.html")}
    views = {
        29800: {
            "filename": "Hamilton Pool _ Fall 2026 _ August 18 to December 12.pdf",
            "content": _grid_pdf(),
        },
        29599: {
            "filename": "Hamilton Pool Summer 2026.pdf",
            "content": _grid_pdf(),
        },
    }
    seen, requested = _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [entry],
        dry_run=False,
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert seen["headers"]["User-Agent"] == BOT_USER_AGENT
    assert [item.slug for item in decisions] == ["hamilton-pool"]
    assert decisions[0].action == "adopt"
    loaded = load_registry(registry)
    hamilton = next(item for item in loaded if item.slug == "hamilton-pool")
    assert hamilton.pdf_url.endswith("/29800")
    assert not any(
        url.endswith("/19019") or url.endswith("/19020") for url in requested
    )


def test_discover_all_north_beach_flags_without_url_write(
    tmp_path, monkeypatch
) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "north-beach-pool")
    pages = {entry.official_page_url: _fixture("north-beach-two-grids.html")}
    views = {
        29778: {
            "filename": "North Beach Cool Pool Fall 2026.pdf",
            "content": _pdf_bytes(),
        },
        29779: {
            "filename": "North Beach Warm Pool Fall 2026.pdf",
            "content": _pdf_bytes(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    before = entry.pdf_url
    decisions = discover_all(
        [entry],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert decisions[0].action == "flag"
    assert decisions[0].kind == "split_part"
    loaded = next(
        item for item in load_registry(registry) if item.slug == "north-beach-pool"
    )
    assert loaded.pdf_url == before
    assert loaded.source_status == "missing_current_schedule"


def test_discover_all_sava_two_windows_sequential_not_extra(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    sava = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "sava-pool")
    north = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "north-beach-pool")
    pages = {
        sava.official_page_url: _fixture("sava-two-session-grids.html"),
        north.official_page_url: _fixture("empty-table.html"),
    }
    views = {
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _pdf_with_text("Sava Pool Fall 1\nAugust 18-28 2026\nMonday Tuesday"),
        },
        29805: {
            "filename": "Sava Pool Fall 2 Aug29toDec12.pdf",
            "content": _pdf_with_text(
                "Sava Pool Fall 2\nAugust 29-December 12 2026\nMonday Tuesday"
            ),
        },
        29571: {"filename": "Sava Pool Summer 2026.pdf", "content": _pdf_bytes()},
        29778: {"filename": "North Beach Cool Pool.pdf", "content": _pdf_bytes()},
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [north, sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
        slugs=["sava-pool"],
    )
    assert [item.slug for item in decisions] == ["sava-pool"]
    decision = decisions[0]
    assert decision.action == "adopt"
    assert decision.reason == "sequential_windows"
    assert decision.blocking is False
    assert {
        item.link.view_id for item in decision.candidates if item.kind == "session_grid"
    } == {
        29815,
        29805,
    }
    assert all(item.kind != "session_grid" for item in decision.extra_candidates)
    assert all(item.link.view_id != 29805 for item in decision.extra_candidates)
    loaded = next(item for item in load_registry(registry) if item.slug == "sava-pool")
    assert loaded.source_status == "published"
    assert loaded.pdf_url.endswith("/29815")
    assert loaded.discovery == _discovery("adopt", "sequential_windows", (29815, "session_grid", "table"), (29805, "session_grid", "band"))


def test_only_sava_still_uses_global_band_and_adopts_table_fall1(
    tmp_path, monkeypatch
) -> None:
    """--only sava-pool must still see band 29805 (Fall 2) from the global max_id."""
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    sava = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "sava-pool")
    pages = {sava.official_page_url: _fixture("sava-two-session-grids.html")}
    views = {
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _pdf_with_text("Sava Pool Fall 1\nAugust 18-28 2026\nMonday Tuesday"),
        },
        29805: {
            "filename": "Sava Pool Fall 2 Aug29toDec12.pdf",
            "content": _pdf_with_text(
                "Sava Pool Fall 2\nAugust 29-December 12 2026\nMonday Tuesday"
            ),
        },
        29571: {"filename": "Sava Pool Summer 2026.pdf", "content": _pdf_bytes()},
        29778: {"filename": "North Beach Cool Pool.pdf", "content": _pdf_bytes()},
    }
    requested: list[str] = []
    _install_http(monkeypatch, pages=pages, views=views, requested=requested)
    decisions = discover_all(
        [sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
        slugs=["sava-pool"],
    )
    view_ids = [
        int(match.group(1)) for url in requested if (match := VIEW_ID_RE.search(url))
    ]
    assert 29805 in view_ids
    assert [item.slug for item in decisions] == ["sava-pool"]
    assert decisions[0].action == "adopt"
    assert decisions[0].reason == "sequential_windows"
    assert decisions[0].blocking is False
    assert {
        item.link.view_id for item in decisions[0].candidates if item.kind == "session_grid"
    } == {29815, 29805}
    loaded = next(item for item in load_registry(registry) if item.slug == "sava-pool")
    assert loaded.pdf_url.endswith("/29815")
    assert loaded.source_status == "published"


def test_discover_all_garfield_flyer_flags_unchanged_url(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "garfield-pool")
    pages = {entry.official_page_url: _fixture("garfield-flyer-only.html")}
    views = {
        29808: {
            "filename": "Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
            "content": _pdf_bytes(),
        },
        29564: {
            "filename": "Garfield Pool Summer 2026.pdf",
            "content": _grid_pdf(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [entry],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert decisions[0].action == "flag"
    assert decisions[0].kind == "closure_notice"
    assert decisions[0].blocking is True
    loaded = next(
        item for item in load_registry(registry) if item.slug == "garfield-pool"
    )
    assert loaded.pdf_url.endswith("/29564")
    assert loaded.source_status == "published"


def test_discover_all_empty_table_flags(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    pages = {entry.official_page_url: _fixture("empty-table.html")}
    views = {
        29599: {
            "filename": "Hamilton Pool Summer 2026.pdf",
            "content": _grid_pdf(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [entry],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert decisions[0].reason == "empty_table"
    loaded = next(
        item for item in load_registry(registry) if item.slug == "hamilton-pool"
    )
    assert loaded.pdf_url.endswith("/29599")


def test_band_walks_full_window_without_404_stop(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    north = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "north-beach-pool")
    garfield = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "garfield-pool")
    sava = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "sava-pool")
    requested: list[str] = []
    views = {
        29779: {"filename": "unrelated.pdf", "content": _pdf_bytes()},
        29785: {
            "type": "image/jpeg",
            "content": b"\xff\xd8\xff",
            "filename": "not-a-pool.jpg",
        },
        29799: {
            "filename": "Garfield Pool Fall 2026 Schedule.pdf",
            "content": _pdf_bytes(),
        },
        29805: {
            "filename": "Sava Pool Fall 2026 Schedule.pdf",
            "content": _pdf_bytes(),
        },
        29778: {"filename": "North Beach Cool Pool.pdf", "content": _pdf_bytes()},
        29564: {"filename": "Garfield Pool Summer.pdf", "content": _pdf_bytes()},
        29571: {"filename": "Sava Pool Summer.pdf", "content": _pdf_bytes()},
    }
    _install_http(monkeypatch, views=views, requested=requested)
    decisions = discover_all(
        [north, garfield, sava],
        dry_run=True,
        delay=0,
        registry_path=tmp_path / "unused.toml",
        report_dir=tmp_path,
    )
    view_ids = []
    for url in requested:
        match = VIEW_ID_RE.search(url)
        if match:
            view_ids.append(int(match.group(1)))
    window = set(range(29779, 29819))
    assert window.issubset(set(view_ids))
    assert 29799 in view_ids
    assert 29805 in view_ids
    by_slug = {item.slug: item for item in decisions}
    assert by_slug["garfield-pool"].action == "flag"
    assert by_slug["garfield-pool"].reason == "band_session_grid"
    assert any(
        item.link.view_id == 29799 for item in by_slug["garfield-pool"].candidates
    )
    assert by_slug["sava-pool"].action == "flag"
    assert any(item.link.view_id == 29805 for item in by_slug["sava-pool"].candidates)


def test_persist_after_max_jump(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    text = registry.read_text()
    text = text.replace(
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29571"',
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29815"',
    )
    text = text.replace(
        'slug = "garfield-pool"\npdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n',
        'slug = "garfield-pool"\npdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n'
        'discovery = { action = "flag", reason = "closure_notice", documents = '
        '[{ id = 29808, kind = "closure_notice", origin = "table" }, '
        '{ id = 29799, kind = "session_grid", origin = "band" }] }\n',
    )
    registry.write_text(text)
    loaded = load_registry(registry)
    garfield = next(item for item in loaded if item.slug == "garfield-pool")
    sava = next(item for item in loaded if item.slug == "sava-pool")
    assert sava.pdf_url.endswith("/29815")
    assert 29799 in persisted_discovery_ids(garfield.discovery)
    pages = {
        garfield.official_page_url: _fixture("garfield-flyer-only.html"),
        sava.official_page_url: _fixture("sava-two-session-grids.html"),
    }
    views = {
        29799: {
            "filename": "Garfield Pool Fall 2026 Schedule.pdf",
            "content": _pdf_bytes(),
        },
        29808: {
            "filename": "Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
            "content": _pdf_bytes(),
        },
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _pdf_bytes(),
        },
        29564: {"filename": "Garfield Pool Summer.pdf", "content": _pdf_bytes()},
    }
    requested: list[str] = []
    _install_http(monkeypatch, pages=pages, views=views, requested=requested)
    decisions = discover_all(
        [garfield, sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    view_ids = [
        int(match.group(1)) for url in requested if (match := VIEW_ID_RE.search(url))
    ]
    assert 29799 in view_ids
    window = set(range(29816, 29856))
    assert window.issubset(set(view_ids))
    assert 29798 not in window
    garfield_decision = next(item for item in decisions if item.slug == "garfield-pool")
    assert garfield_decision.action == "flag"
    assert any(item.link.view_id == 29799 for item in garfield_decision.candidates)
    reloaded = next(
        item for item in load_registry(registry) if item.slug == "garfield-pool"
    )
    assert reloaded.discovery is not None
    assert any(document.view_id == 29799 for document in reloaded.discovery.documents)


def test_non_pdf_200_is_not_a_candidate(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "garfield-pool")
    views = {
        29570: {
            "type": "image/jpeg",
            "content": b"\xff\xd8\xff",
            "filename": "Garfield Pool Fall.jpg",
        },
        29564: {"filename": "Garfield Pool Summer.pdf", "content": _pdf_bytes()},
    }
    requested: list[str] = []
    _install_http(monkeypatch, views=views, requested=requested)
    decisions = discover_all(
        [entry],
        dry_run=True,
        delay=0,
        registry_path=tmp_path / "unused.toml",
        report_dir=tmp_path,
    )
    view_ids = [
        int(match.group(1)) for url in requested if (match := VIEW_ID_RE.search(url))
    ]
    assert 29570 in view_ids
    assert 29604 in view_ids  # max 29564 + 40; JPEG 200 must not stop the walk
    assert not any(item.link.view_id == 29570 for item in decisions[0].candidates)


def test_discover_all_excludes_bay_club(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    requested: list[str] = []
    _install_http(monkeypatch, requested=requested)
    decisions = discover_all(
        load_registry(FIXTURE_REGISTRY),
        dry_run=True,
        delay=0,
        registry_path=tmp_path / "unused.toml",
        report_dir=tmp_path,
    )
    assert [item.slug for item in decisions] == REC_PARK_SLUGS
    assert not any("bayclubs.com" in url for url in requested)
    assert not any("bay-club" in url for url in requested)


def test_discover_all_hard_error_when_every_page_fails(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def get(self, url: str):
            request = httpx.Request("GET", url)
            return httpx.Response(500, content=b"nope", request=request)

        @contextmanager
        def stream(self, method: str, url: str):
            request = httpx.Request(method, url)
            yield httpx.Response(500, stream=httpx.ByteStream(b"nope"), request=request)

    monkeypatch.setattr("schedules.discover.httpx.Client", FakeClient)
    with pytest.raises(DiscoverError, match="every Rec & Park"):
        discover_all(
            [entry],
            dry_run=True,
            delay=0,
            sleep=lambda _: None,
            registry_path=tmp_path / "unused.toml",
            report_dir=tmp_path,
        )
    assert (tmp_path / "discovery-report.md").exists()
    assert (tmp_path / "discovery-decisions.json").exists()


def test_discover_all_operator_adopt(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    sava = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "sava-pool")
    pages = {sava.official_page_url: _fixture("sava-two-session-grids.html")}
    views = {
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _pdf_bytes(),
        },
        29805: {"filename": "Sava Pool Fall 2 2026.pdf", "content": _pdf_bytes()},
        29571: {"filename": "Sava Pool Summer.pdf", "content": _pdf_bytes()},
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
        adopt=("sava-pool", 29815),
    )
    assert decisions[0].action == "adopt"
    assert decisions[0].kind == "session_grid"
    loaded = next(item for item in load_registry(registry) if item.slug == "sava-pool")
    assert loaded.pdf_url.endswith("/29815")
    assert loaded.source_status == "published"
    assert loaded.discovery is not None
    assert any(document.view_id == 29805 for document in loaded.discovery.documents)


def test_adopt_persists_sibling_absent_from_later_html(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    sava = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "sava-pool")
    pages = {sava.official_page_url: _fixture("sava-two-session-grids.html")}
    views = {
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _pdf_bytes(),
        },
        29805: {"filename": "Sava Pool Fall 2 2026.pdf", "content": _pdf_bytes()},
        29571: {"filename": "Sava Pool Summer.pdf", "content": _pdf_bytes()},
    }
    _install_http(monkeypatch, pages=pages, views=views)
    discover_all(
        [sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
        adopt=("sava-pool", 29815),
    )
    loaded = next(item for item in load_registry(registry) if item.slug == "sava-pool")
    assert loaded.pdf_url.endswith("/29815")
    assert loaded.discovery is not None
    assert any(document.view_id == 29805 for document in loaded.discovery.documents)

    requested: list[str] = []
    _install_http(monkeypatch, pages=pages, views=views, requested=requested)
    second = discover_all(
        [loaded],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    view_ids = [
        int(match.group(1)) for url in requested if (match := VIEW_ID_RE.search(url))
    ]
    assert 29805 in view_ids
    window = set(range(29816, 29856))
    assert window.issubset(set(view_ids))
    assert 29805 not in window
    assert [item.slug for item in second] == ["sava-pool"]
    classified = {
        item.link.view_id for item in second[0].candidates if item.kind == "session_grid"
    }
    assert 29805 in classified
    assert 29815 in classified


def test_dry_run_does_not_write_registry(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    before = registry.read_text()
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    pages = {entry.official_page_url: _fixture("hamilton-one-grid.html")}
    views = {
        29800: {"filename": "Hamilton Pool Fall 2026.pdf", "content": _grid_pdf()},
        29599: {"filename": "Hamilton Pool Summer.pdf", "content": _grid_pdf()},
    }
    _install_http(monkeypatch, pages=pages, views=views)
    discover_all(
        [entry],
        dry_run=True,
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert registry.read_text() == before
    assert (tmp_path / "discovery-report.md").exists()


def test_cli_discover_blocking(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("schedules.cli.TMP_DIR", tmp_path)
    (tmp_path / "discovery-decisions.json").write_text(
        json.dumps(
            [
                {"slug": "sava-pool", "blocking": True},
                {"slug": "hamilton-pool", "blocking": False},
                {"slug": "garfield-pool", "blocking": True},
            ]
        )
    )
    runner = CliRunner()
    result = runner.invoke(cli, ["discover-blocking"])
    assert result.exit_code == 0
    assert result.output.splitlines() == ["sava-pool", "garfield-pool"]


def test_cli_discover_blocking_errors_when_missing(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("schedules.cli.TMP_DIR", tmp_path)
    runner = CliRunner()
    result = runner.invoke(cli, ["discover-blocking"])
    assert result.exit_code == 1
    assert "discovery-decisions.json is missing" in result.output


def test_cli_discover_blocking_empty_when_no_flags(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("schedules.cli.TMP_DIR", tmp_path)
    (tmp_path / "discovery-decisions.json").write_text(
        json.dumps([{"slug": "hamilton-pool", "blocking": False}])
    )
    runner = CliRunner()
    result = runner.invoke(cli, ["discover-blocking"])
    assert result.exit_code == 0
    assert result.output == ""


def test_discover_all_hamilton_without_grid_header_does_not_adopt(
    tmp_path, monkeypatch
) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    pages = {entry.official_page_url: _fixture("hamilton-one-grid.html")}
    views = {
        29800: {
            "filename": "Hamilton Pool _ Fall 2026 _ August 18 to December 12.pdf",
            "content": _pdf_bytes(),
        },
        29599: {
            "filename": "Hamilton Pool Summer 2026.pdf",
            "content": _pdf_bytes(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [entry],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert decisions[0].action == "flag"
    assert decisions[0].reason == "no_grid_header"
    loaded = next(
        item for item in load_registry(registry) if item.slug == "hamilton-pool"
    )
    assert loaded.pdf_url.endswith("/29599")


def test_adopt_band_only_then_flyer_table_is_unchanged(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    text = registry.read_text()
    text = text.replace(
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29571"',
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29815"',
    )
    registry.write_text(text)
    loaded = load_registry(registry)
    garfield = next(item for item in loaded if item.slug == "garfield-pool")
    sava = next(item for item in loaded if item.slug == "sava-pool")
    pages = {
        garfield.official_page_url: _fixture("garfield-flyer-only.html"),
        sava.official_page_url: _fixture("sava-two-session-grids.html"),
    }
    views = {
        29564: {
            "filename": "Garfield Pool Summer 2026.pdf",
            "content": _grid_pdf(),
        },
        29799: {
            "filename": "Garfield Pool Fall 2026 Schedule.pdf",
            "content": _grid_pdf(),
        },
        29808: {
            "filename": "Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
            "content": _pdf_bytes(),
        },
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _grid_pdf(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    first = discover_all(
        [garfield, sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
        adopt=("garfield-pool", 29799),
    )
    by_slug = {item.slug: item for item in first}
    assert by_slug["garfield-pool"].action == "adopt"
    after_adopt = load_registry(registry)
    garfield = next(item for item in after_adopt if item.slug == "garfield-pool")
    sava = next(item for item in after_adopt if item.slug == "sava-pool")
    assert garfield.pdf_url.endswith("/29799")
    assert 29799 in persisted_discovery_ids(garfield.discovery)

    second = discover_all(
        [garfield, sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    by_slug = {item.slug: item for item in second}
    assert by_slug["garfield-pool"].action == "unchanged"
    assert by_slug["garfield-pool"].blocking is False
    reloaded = next(
        item for item in load_registry(registry) if item.slug == "garfield-pool"
    )
    assert reloaded.pdf_url.endswith("/29799")
    assert reloaded.source_status == "published"
    assert 29799 in persisted_discovery_ids(reloaded.discovery)
    assert reloaded.discovery is not None
    assert reloaded.discovery.action == "unchanged"


def test_persist_kept_on_non_404_miss(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    text = registry.read_text()
    text = text.replace(
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29571"',
        'pdf_url = "https://sfrecpark.org/DocumentCenter/View/29815"',
    )
    text = text.replace(
        'slug = "garfield-pool"\npdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n',
        'slug = "garfield-pool"\npdf_url = "https://sfrecpark.org/DocumentCenter/View/29564"\n'
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n'
        'discovery = { action = "flag", reason = "closure_notice", documents = '
        '[{ id = 29808, kind = "closure_notice", origin = "table" }, '
        '{ id = 29799, kind = "session_grid", origin = "band" }] }\n',
    )
    registry.write_text(text)
    loaded = load_registry(registry)
    garfield = next(item for item in loaded if item.slug == "garfield-pool")
    sava = next(item for item in loaded if item.slug == "sava-pool")
    pages = {
        garfield.official_page_url: _fixture("garfield-flyer-only.html"),
        sava.official_page_url: _fixture("sava-two-session-grids.html"),
    }
    views = {
        29799: {
            "status": 500,
            "content": b"upstream error",
            "type": "text/plain",
        },
        29808: {
            "filename": "Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
            "content": _pdf_bytes(),
        },
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _grid_pdf(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    discover_all(
        [garfield, sava],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    reloaded = next(
        item for item in load_registry(registry) if item.slug == "garfield-pool"
    )
    assert reloaded.discovery is not None
    assert any(document.view_id == 29799 for document in reloaded.discovery.documents)


def test_adopt_slug_must_be_in_selected_slugs(tmp_path) -> None:
    entries = rec_park_entries(load_registry(FIXTURE_REGISTRY))
    with pytest.raises(DiscoverError, match="not in the selected"):
        discover_all(
            entries,
            dry_run=True,
            delay=0,
            registry_path=tmp_path / "unused.toml",
            report_dir=tmp_path,
            slugs=["hamilton-pool"],
            adopt=("sava-pool", 29815),
        )


def test_cli_adopt_must_be_in_only_slugs() -> None:
    runner = CliRunner()
    result = runner.invoke(
        cli,
        ["discover", "--only", "hamilton-pool", "--adopt", "sava-pool=29815"],
    )
    assert result.exit_code == 1
    assert "not in the selected" in result.output


def test_discover_all_garfield_flyer_with_weekdays_does_not_adopt(
    tmp_path, monkeypatch
) -> None:
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "garfield-pool")
    pages = {entry.official_page_url: _fixture("garfield-flyer-with-weekdays.html")}
    views = {
        29808: {
            "filename": "Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
            "content": _pdf_with_text("Monday Tuesday Wednesday Thursday Friday"),
        },
        29564: {
            "filename": "Garfield Pool Summer 2026.pdf",
            "content": _grid_pdf(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [entry],
        delay=0,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert decisions[0].action != "adopt"
    assert decisions[0].kind == "closure_notice"
    assert any(
        item.link.view_id == 29808 and item.kind == "closure_notice"
        for item in decisions[0].candidates
    )
    loaded = next(
        item for item in load_registry(registry) if item.slug == "garfield-pool"
    )
    assert loaded.pdf_url.endswith("/29564")


def test_cli_discover_passes_dry_run_and_adopt(monkeypatch) -> None:
    captured: dict = {}

    def fake_discover_all(entries, *, dry_run=False, slugs=None, adopt=None, **kwargs):
        captured.update(dry_run=dry_run, slugs=slugs, adopt=adopt, n=len(entries))
        return []

    monkeypatch.setattr("schedules.cli.discover_all", fake_discover_all)
    runner = CliRunner()
    result = runner.invoke(
        cli,
        ["discover", "--dry-run", "--only", "sava-pool", "--adopt", "sava-pool=29815"],
    )
    assert result.exit_code == 0
    assert captured["dry_run"] is True
    assert captured["slugs"] == ["sava-pool"]
    assert captured["adopt"] == ("sava-pool", 29815)
    assert "dry-run: registry not written" in result.output


# --- Lone off-table grid: adopt when it proves itself, FLAG otherwise -------

_GARFIELD_FALL_TEXT = (
    "GARFIELD POOL FALL 2026 SCHEDULE (SEPTEMBER 8- DECEMBER 10)\n"
    "SUNDAY MONDAY TUESDAY WEDNESDAY THURSDAY"
)
_GARFIELD_SUMMER_TEXT = (
    "GARFIELD POOL SUMMER 2026 SCHEDULE (JUNE 7- AUGUST 13)\n"
    "SUNDAY MONDAY TUESDAY WEDNESDAY THURSDAY"
)
_GARFIELD_PERSIST_NOTES = (
    'discovery = { action = "flag", reason = "band_session_grid", '
    'documents = [{ id = 29808, kind = "closure_notice", origin = "table" }, '
    '{ id = 29799, kind = "session_grid", origin = "persisted" }] }\n'
)


def _confirmed_band_grid(**overrides) -> ClassifiedDocument:
    fields = dict(
        view_id=29799,
        kind="session_grid",
        source="band",
        filename="Garfield Pool Fall 2026 Schedule.pdf",
        grid_confirmed=True,
        window_start=date(2026, 9, 8),
        window_end=date(2026, 12, 10),
    )
    fields.update(overrides)
    return _classified(fields.pop("view_id"), fields.pop("kind"), **fields)


def test_choose_roll_adopts_lone_confirmed_band_successor(monkeypatch) -> None:
    _freeze_today(monkeypatch)
    entry = _entry("garfield-pool", view_id=29564)
    flyer = _classified(29808, "closure_notice", source="table")
    decision = choose_roll(
        entry,
        [flyer, _confirmed_band_grid()],
        pin_window=(date(2026, 6, 7), date(2026, 8, 13)),
    )
    assert decision.action == "adopt"
    assert decision.reason == "band_session_grid"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29799"
    assert [item.link.view_id for item in decision.extra_candidates] == [29808]


def test_choose_roll_adopts_lone_band_grid_when_pin_window_unknown(monkeypatch) -> None:
    _freeze_today(monkeypatch)
    entry = _entry("garfield-pool", view_id=29564)
    decision = choose_roll(entry, [_confirmed_band_grid()], pin_window=None)
    assert decision.action == "adopt"
    assert decision.blocking is False


@pytest.mark.parametrize(
    "overrides, pin_window",
    [
        # No weekday header on page 1: filename alone is not proof.
        ({"grid_confirmed": False}, (date(2026, 6, 7), date(2026, 8, 13))),
        ({"grid_confirmed": None}, (date(2026, 6, 7), date(2026, 8, 13))),
        # Window did not parse.
        ({"window_start": None, "window_end": None}, None),
        # Overlaps or precedes the pinned window: not a successor.
        ({"window_start": date(2026, 8, 1)}, (date(2026, 6, 7), date(2026, 8, 13))),
        # Already over.
        (
            {"window_start": date(2026, 1, 6), "window_end": date(2026, 3, 1)},
            None,
        ),
    ],
)
def test_choose_roll_flags_unproven_lone_band_grid(
    monkeypatch, overrides, pin_window
) -> None:
    _freeze_today(monkeypatch)
    entry = _entry("garfield-pool", view_id=29564)
    flyer = _classified(29808, "closure_notice", source="table")
    decision = choose_roll(
        entry, [flyer, _confirmed_band_grid(**overrides)], pin_window=pin_window
    )
    assert decision.action == "flag"
    assert decision.reason == "band_session_grid"
    assert decision.blocking is True
    assert decision.new_url is None


def test_choose_roll_two_confirmed_band_grids_still_flag(monkeypatch) -> None:
    _freeze_today(monkeypatch)
    entry = _entry("sava-pool", view_id=29571)
    decision = choose_roll(
        entry,
        [
            _confirmed_band_grid(
                view_id=29815,
                filename="Sava Fall 1.pdf",
                window_start=date(2026, 8, 18),
                window_end=date(2026, 8, 28),
            ),
            _confirmed_band_grid(
                view_id=29805,
                filename="Sava Fall 2.pdf",
                window_start=date(2026, 8, 29),
                window_end=date(2026, 12, 12),
            ),
        ],
        pin_window=(date(2026, 6, 30), date(2026, 8, 15)),
    )
    assert decision.action == "flag"
    assert decision.reason == "band_session_grid"


def _garfield_registry_with_persisted_29799(tmp_path: Path) -> Path:
    registry = _copy_registry(tmp_path)
    text = registry.read_text()
    text = text.replace(
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n',
        'official_page_url = "https://sfrecpark.org/facilities/facility/details/Garfield-Pool-214"\n'
        + _GARFIELD_PERSIST_NOTES,
    )
    registry.write_text(text)
    return registry


def test_discover_all_adopts_persisted_garfield_grid_then_holds(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _garfield_registry_with_persisted_29799(tmp_path)
    garfield = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    assert 29799 in persisted_discovery_ids(garfield.discovery)
    pages = {garfield.official_page_url: _fixture("garfield-flyer-only.html")}
    views = {
        29564: {
            "filename": "Garfield Pool Summer 2026.pdf",
            "content": _pdf_with_text(_GARFIELD_SUMMER_TEXT),
        },
        29799: {
            "filename": "Garfield Pool Fall 2026 Schedule.pdf",
            "content": _pdf_with_text(_GARFIELD_FALL_TEXT),
        },
        29808: {
            "filename": "Garfield Pool Maintenance Closure 8-14_9-7 2026.pdf",
            "content": _pdf_bytes(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)

    decisions = discover_all(
        [garfield], delay=0, registry_path=registry, report_dir=tmp_path
    )
    decision = decisions[0]
    assert decision.action == "adopt"
    assert decision.reason == "band_session_grid"
    assert decision.blocking is False
    assert decision.new_url == "https://sfrecpark.org/DocumentCenter/View/29799"

    adopted = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    assert adopted.pdf_url.endswith("/29799")
    assert adopted.source_status == "published"
    assert adopted.discovery is not None
    assert adopted.discovery.action == "adopt"
    assert 29799 in persisted_discovery_ids(adopted.discovery)
    assert adopted.discovery is not None
    assert any(document.view_id == 29808 for document in adopted.discovery.documents)

    # Next pass: table is still flyer-only; the adopted pin must hold.
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [adopted], delay=0, registry_path=registry, report_dir=tmp_path
    )
    assert decisions[0].action == "unchanged"
    assert decisions[0].reason == "current_session_grid"
    assert decisions[0].blocking is False
    held = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    assert held.pdf_url.endswith("/29799")
    assert 29799 in persisted_discovery_ids(held.discovery)


def test_discover_all_flags_band_grid_that_overlaps_pin(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _garfield_registry_with_persisted_29799(tmp_path)
    garfield = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    pages = {garfield.official_page_url: _fixture("garfield-flyer-only.html")}
    views = {
        29564: {
            "filename": "Garfield Pool Summer 2026.pdf",
            "content": _pdf_with_text(_GARFIELD_SUMMER_TEXT),
        },
        29799: {
            "filename": "Garfield Pool Summer 2026 v2.pdf",
            "content": _pdf_with_text(
                "GARFIELD POOL SUMMER 2026 SCHEDULE (JULY 1- SEPTEMBER 30)\n"
                "SUNDAY MONDAY TUESDAY WEDNESDAY THURSDAY"
            ),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    decisions = discover_all(
        [garfield], delay=0, registry_path=registry, report_dir=tmp_path
    )
    assert decisions[0].action == "flag"
    assert decisions[0].reason == "band_session_grid"
    reloaded = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    assert reloaded.pdf_url.endswith("/29564")
    assert 29799 in persisted_discovery_ids(reloaded.discovery)


# --- fetch_error must not erase registry state -----------------------------


def test_fetch_error_keeps_registry_notes_and_reports_persisted(tmp_path, monkeypatch) -> None:
    _freeze_today(monkeypatch)
    registry = _garfield_registry_with_persisted_29799(tmp_path)
    before = registry.read_text()
    garfield = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    hamilton = next(item for item in load_registry(registry) if item.slug == "hamilton-pool")
    views = {
        29799: {
            "filename": "Garfield Pool Fall 2026 Schedule.pdf",
            "content": _pdf_with_text(_GARFIELD_FALL_TEXT),
        },
        29800: {"filename": "Hamilton Pool Fall 2026.pdf", "content": _grid_pdf()},
    }
    _, requested = _install_http(monkeypatch, views=views)

    class FailPages:
        def __init__(self, inner):
            self.inner = inner

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def get(self, url: str):
            if "/DocumentCenter/View/" not in url:
                request = httpx.Request("GET", url)
                return httpx.Response(503, content=b"down", request=request)
            return self.inner.get(url)

        def stream(self, method: str, url: str):
            return self.inner.stream(method, url)

    real_client = __import__("schedules.discover", fromlist=["httpx"]).httpx.Client
    monkeypatch.setattr(
        "schedules.discover.httpx.Client",
        lambda *args, **kwargs: FailPages(real_client(*args, **kwargs)),
    )
    with pytest.raises(DiscoverError, match="every Rec & Park"):
        discover_all(
            [garfield, hamilton], delay=0, registry_path=registry, report_dir=tmp_path
        )
    assert registry.read_text() == before
    decisions = json.loads((tmp_path / "discovery-decisions.json").read_text())
    by_slug = {item["slug"]: item for item in decisions}
    assert by_slug["garfield-pool"]["reason"] == "fetch_error"
    assert any(item["view_id"] == 29799 for item in by_slug["garfield-pool"]["candidates"])
    assert "registry: unchanged" in (tmp_path / "discovery-report.md").read_text()


def test_apply_discover_decision_ignores_fetch_error(tmp_path) -> None:
    registry = _garfield_registry_with_persisted_29799(tmp_path)
    before = registry.read_text()
    apply_discover_decision(
        registry,
        DiscoverDecision(
            slug="garfield-pool",
            action="flag",
            old_url="https://sfrecpark.org/DocumentCenter/View/29564",
            new_url=None,
            kind=None,
            reason="fetch_error",
            candidates=(),
            extra_candidates=(),
            blocking=True,
        ),
    )
    assert registry.read_text() == before



def test_north_beach_complete_original_pair_adopts_and_survives_conflicts(north_beach_pair, monkeypatch, tmp_path):
    from schedules import discover
    from dataclasses import replace
    entry, components = north_beach_pair
    monkeypatch.setattr(discover, "pacific_today", lambda: date(2026, 9, 6))
    documents = [discover.classify_pdf(discover.DocumentLink(29953 + index, source["artifact"]["source_pdf_url"], "Fall schedule"),
                 pool_slug=entry.slug, pdf_bytes=source["document"], filename=None) for index, source in enumerate(components)]
    decision = discover.choose_roll(replace(entry, source_status="missing_current_schedule"), documents)
    assert decision.reason == "north_beach_pair" and not decision.blocking
    assert {item.pool_identity for item in decision.candidates} == {"cool", "warm"}

    path = _copy_registry(tmp_path)
    apply_discover_decision(path, decision)
    published = next(pool for pool in load_registry(path) if pool.slug == entry.slug)
    assert published.source_status == "published"
    assert published.pool_sources == entry.pool_sources

    extra = [replace(doc, link=_link(30661 + i, "Winter schedule")) for i, doc in enumerate(documents)]
    conflict = choose_roll(published, documents + extra)
    assert conflict.blocking and conflict.reason == "incomplete_or_conflicting_pair"
    apply_discover_decision(path, conflict)
    held = next(pool for pool in load_registry(path) if pool.slug == entry.slug)
    assert held.source_status == "missing_current_schedule"
    assert held.pool_sources == entry.pool_sources

    for bad in (documents[:1], [documents[0], documents[0]], [documents[0], replace(documents[1], pool_identity="cool")],
                [documents[0], replace(documents[1], window_end=date(2026, 12, 13))],
                [documents[0], replace(documents[1], window_source="anchor")],
                [documents[0], replace(documents[1], grid_confirmed=False)]):
        assert discover.choose_roll(entry, bad).blocking
    monkeypatch.setattr(discover, "pacific_today", lambda: date(2026, 12, 13))
    assert discover.choose_roll(entry, documents).blocking


def _sava_adopt_setup(tmp_path):
    registry = _copy_registry(tmp_path)
    sava = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "sava-pool")
    pages = {sava.official_page_url: _fixture("sava-two-session-grids.html")}
    return registry, sava, pages


def test_adopt_refuses_a_view_that_failed_to_fetch(tmp_path, monkeypatch) -> None:
    import click

    _freeze_today(monkeypatch)
    registry, sava, pages = _sava_adopt_setup(tmp_path)
    before = registry.read_text()
    views = {29805: {"filename": "Sava Pool Fall 2 2026.pdf", "content": _pdf_bytes()}}
    _install_http(monkeypatch, pages=pages, views=views)
    with pytest.raises(click.ClickException, match="cannot adopt a source that failed to fetch"):
        discover_all(
            [sava],
            delay=0,
            registry_path=registry,
            report_dir=tmp_path,
            adopt=("sava-pool", 29815),
        )
    assert registry.read_text() == before


def test_adopt_refuses_when_the_facility_page_failed(tmp_path, monkeypatch) -> None:
    import click

    _freeze_today(monkeypatch)
    registry, sava, pages = _sava_adopt_setup(tmp_path)
    before = registry.read_text()
    views = {
        29815: {
            "filename": "Sava_Pool_Fall12026_Aug18toDec26_.pdf",
            "content": _pdf_bytes(),
        },
    }
    _install_http(monkeypatch, pages=pages, views=views)
    real_client = httpx.Client

    class FailPages:
        def __init__(self, inner):
            self.inner = inner

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def get(self, url: str):
            if "/DocumentCenter/View/" not in url:
                raise httpx.ConnectError("page down")
            return self.inner.get(url)

        def stream(self, method: str, url: str):
            return self.inner.stream(method, url)

    monkeypatch.setattr(
        "schedules.discover.httpx.Client",
        lambda *args, **kwargs: FailPages(real_client(*args, **kwargs)),
    )
    with pytest.raises(click.ClickException, match="cannot adopt a source that failed to fetch"):
        discover_all(
            [sava],
            delay=0,
            sleep=lambda _: None,
            registry_path=registry,
            report_dir=tmp_path,
            adopt=("sava-pool", 29815),
        )
    assert registry.read_text() == before


# --- persisted survivors must not be asserted as grids ---------------------

_UNLABELLED_GRID_TEXT = (
    "FALL 2026 SCHEDULE (SEPTEMBER 8- DECEMBER 10)\n"
    "SUNDAY MONDAY TUESDAY WEDNESDAY THURSDAY"
)


def _persisted_survivor_run(tmp_path, monkeypatch, *, survivor: dict):
    """Garfield with persisted 29799 whose PDF names no pool, so the band loop
    cannot classify it and it reaches the persisted-survivor path."""
    _freeze_today(monkeypatch)
    registry = _garfield_registry_with_persisted_29799(tmp_path)
    garfield = next(item for item in load_registry(registry) if item.slug == "garfield-pool")
    pages = {garfield.official_page_url: _fixture("garfield-flyer-only.html")}
    views = {
        29564: {
            "filename": "Garfield Pool Summer 2026.pdf",
            "content": _pdf_with_text(_GARFIELD_SUMMER_TEXT),
        },
        29799: survivor,
    }
    _install_http(monkeypatch, pages=pages, views=views)
    before = registry.read_text()
    decisions = discover_all(
        [garfield], delay=0, sleep=lambda _: None, registry_path=registry, report_dir=tmp_path
    )
    return registry, before, decisions[0]


def test_persisted_survivor_carries_its_real_kind_and_hash(tmp_path, monkeypatch) -> None:
    import hashlib

    content = _pdf_with_text(_UNLABELLED_GRID_TEXT)
    _, _, decision = _persisted_survivor_run(
        tmp_path,
        monkeypatch,
        survivor={"filename": "Fall 2026 Schedule.pdf", "content": content},
    )
    survivor = next(item for item in decision.candidates if item.link.view_id == 29799)
    assert survivor.source == "persisted"
    assert survivor.pdf_sha256 == hashlib.sha256(content).hexdigest()
    assert survivor.kind == classify_pdf(
        DocumentLink(29799, survivor.link.href, "Fall 2026 Schedule.pdf"),
        pool_slug="garfield-pool",
        pdf_bytes=content,
        filename="Fall 2026 Schedule.pdf",
    ).kind


def test_persisted_survivor_that_failed_to_fetch_is_not_asserted(tmp_path, monkeypatch) -> None:
    registry, before, decision = _persisted_survivor_run(
        tmp_path,
        monkeypatch,
        survivor={"status": 500, "content": b"down", "type": "text/plain"},
    )
    assert not any(item.link.view_id == 29799 for item in decision.candidates)
    assert decision.reason == "persisted_fetch_error"
    assert decision.unfetched_persisted == (29799,)
    assert registry.read_text() == before
    assert 29799 in persisted_discovery_ids(
        next(item for item in load_registry(registry) if item.slug == "garfield-pool").discovery
    )


def test_persisted_fetch_error_names_the_view_and_not_the_page(tmp_path, monkeypatch) -> None:
    """The facility page fetched fine; the report must say what actually failed."""
    _persisted_survivor_run(
        tmp_path,
        monkeypatch,
        survivor={"status": 500, "content": b"down", "type": "text/plain"},
    )
    report = (tmp_path / "discovery-report.md").read_text()
    unchanged = [line for line in report.splitlines() if line.startswith("- registry: unchanged")]
    assert len(unchanged) == 1
    assert "29799" in unchanged[0]
    assert "facility page failed" not in report
    decisions = json.loads((tmp_path / "discovery-decisions.json").read_text())
    assert decisions[0]["reason"] == "persisted_fetch_error"
    assert decisions[0]["unfetched_persisted"] == [29799]


# --- page and view fetches retry transient failures and bound the body -----


def _mock_client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_page_fetch_retries_a_transient_status_then_succeeds() -> None:
    from schedules import discover

    statuses = [502, 200]

    def handler(request):
        return httpx.Response(statuses.pop(0), text="<html></html>")

    with _mock_client(handler) as client:
        response = discover.get_with_retries(
            client, "https://example.test/page", sleep=lambda _: None
        )
    assert response.status_code == 200
    assert statuses == []


def test_page_fetch_does_not_retry_a_permanent_status() -> None:
    from schedules import discover

    calls: list[httpx.Request] = []

    def handler(request):
        calls.append(request)
        return httpx.Response(404, text="missing")

    with _mock_client(handler) as client:
        with pytest.raises(httpx.HTTPStatusError):
            discover.get_with_retries(
                client, "https://example.test/page", sleep=lambda _: None
            )
    assert len(calls) == 1


def test_view_over_the_source_limit_degrades_to_an_unusable_view(monkeypatch) -> None:
    """One outsized DocumentCenter ID must not end the run for every pool."""
    from schedules import discover

    monkeypatch.setattr(discover, "MAX_PDF_BYTES", 100)

    def handler(request):
        return httpx.Response(
            200,
            stream=httpx.ByteStream(b"%PDF-1.4" + b"x" * 500),
            headers={"Content-Type": "application/pdf"},
        )

    with _mock_client(handler) as client:
        fetched = discover._fetch_view(client, 29800, sleep=lambda _: None)
    assert (fetched.status_code, fetched.is_pdf, fetched.content) == (0, False, b"")


def test_oversized_view_does_not_abort_the_discover_run(tmp_path, monkeypatch) -> None:
    from schedules import discover

    _freeze_today(monkeypatch)
    monkeypatch.setattr(discover, "MAX_PDF_BYTES", 100)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    _install_http(
        monkeypatch,
        pages={entry.official_page_url: _fixture("hamilton-one-grid.html")},
        views={29800: {"filename": "Hamilton Pool Fall 2026.pdf", "content": _grid_pdf()}},
    )
    decisions = discover_all(
        [entry],
        dry_run=True,
        delay=0,
        sleep=lambda _: None,
        registry_path=tmp_path / "unused.toml",
        report_dir=tmp_path,
    )
    assert [item.slug for item in decisions] == ["hamilton-pool"]
    assert decisions[0].reason != "fetch_error"
    assert (tmp_path / "discovery-report.md").exists()
    assert (tmp_path / "discovery-decisions.json").exists()


def test_view_fetch_retries_a_transient_status_then_succeeds() -> None:
    from schedules import discover

    statuses = [503, 200]

    def handler(request):
        status = statuses.pop(0)
        return httpx.Response(
            status,
            stream=httpx.ByteStream(_pdf_bytes() if status == 200 else b"down"),
            headers={"Content-Type": "application/pdf" if status == 200 else "text/plain"},
        )

    with _mock_client(handler) as client:
        fetched = discover._fetch_view(client, 29800, sleep=lambda _: None)
    assert fetched.status_code == 200
    assert fetched.is_pdf is True
    assert statuses == []


# --- no dead code, no asserts for control flow ------------------------------


def test_discover_raises_instead_of_asserting() -> None:
    """`assert` vanishes under -O; discover must raise real errors."""
    import ast
    from pathlib import Path as _Path

    from schedules import discover

    source = _Path(discover.__file__).read_text()
    assert not [
        node for node in ast.walk(ast.parse(source)) if isinstance(node, ast.Assert)
    ]


def test_registry_source_status_is_rewritten_only_when_asked() -> None:
    """Only "published" or an explicit insert may overwrite an existing status."""
    from schedules.discover import _ensure_source_status

    block = 'slug = "x"\nofficial_page_url = "https://example.test"\nsource_status = "published"\n'
    assert _ensure_source_status(block, "published", insert=False) == block
    assert 'source_status = "missing_current_schedule"' in _ensure_source_status(
        block, "missing_current_schedule", insert=True
    )
    assert _ensure_source_status(block, "missing_current_schedule", insert=False) == block
    flagged = block.replace("published", "missing_current_schedule")
    assert 'source_status = "published"' in _ensure_source_status(
        flagged, "published", insert=False
    )
    without = 'slug = "x"\nofficial_page_url = "https://example.test"\n'
    assert _ensure_source_status(without, "published", insert=False) == without
    assert 'source_status = "published"' in _ensure_source_status(
        without, "published", insert=True
    )


def test_registry_pdf_url_rewrite_helper_is_gone() -> None:
    from schedules import discover

    assert not hasattr(discover, "rewrite_registry_pdf_url")


def test_discover_asks_for_identity_encoded_bodies(tmp_path, monkeypatch) -> None:
    """Bounded reads measure and return raw bytes, so a gzipped body is refused."""
    _freeze_today(monkeypatch)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    seen, _ = _install_http(
        monkeypatch,
        pages={entry.official_page_url: _fixture("hamilton-one-grid.html")},
        views={29800: {"filename": "Hamilton Pool Fall 2026.pdf", "content": _grid_pdf()}},
    )
    discover_all(
        [entry],
        dry_run=True,
        delay=0,
        registry_path=tmp_path / "unused.toml",
        report_dir=tmp_path,
    )
    assert seen["headers"]["Accept-Encoding"] == "identity"


def test_discover_all_retries_a_transient_facility_page(tmp_path, monkeypatch) -> None:
    """A 502 on the pool's page must be retried inside the run, not recorded."""
    _freeze_today(monkeypatch)
    registry = _copy_registry(tmp_path)
    entry = next(item for item in load_registry(FIXTURE_REGISTRY) if item.slug == "hamilton-pool")
    _install_http(
        monkeypatch,
        pages={entry.official_page_url: _fixture("hamilton-one-grid.html")},
        views={
            29800: {
                "filename": "Hamilton Pool _ Fall 2026 _ August 18 to December 12.pdf",
                "content": _grid_pdf(),
            },
            29599: {"filename": "Hamilton Pool Summer 2026.pdf", "content": _grid_pdf()},
        },
    )
    inner_factory = httpx.Client  # _install_http already swapped in the fake
    page_attempts: list[str] = []

    class FlakyPage:
        def __init__(self, inner):
            self.inner = inner

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def get(self, url: str):
            if "/DocumentCenter/View/" not in url:
                page_attempts.append(url)
                if len(page_attempts) == 1:
                    return httpx.Response(
                        502, content=b"bad gateway", request=httpx.Request("GET", url)
                    )
            return self.inner.get(url)

        def stream(self, method: str, url: str):
            return self.inner.stream(method, url)

    monkeypatch.setattr(
        "schedules.discover.httpx.Client",
        lambda *args, **kwargs: FlakyPage(inner_factory(*args, **kwargs)),
    )
    decisions = discover_all(
        [entry],
        delay=0,
        sleep=lambda _: None,
        registry_path=registry,
        report_dir=tmp_path,
    )
    assert len(page_attempts) == 2
    assert decisions[0].reason != "fetch_error"
    assert decisions[0].action == "adopt"
    hamilton = next(item for item in load_registry(registry) if item.slug == "hamilton-pool")
    assert hamilton.pdf_url.endswith("/29800")


@pytest.mark.parametrize("header,first", [
    ("Winter Holiday 2026 Schedule (December 15-January 2)", 15),
    ("Winter Holiday Schedule 2026-2027 (December 15-January 2)", 15),
    ("Winter Holiday 2026 Schedule (December 15, 2026 – January 2, 2027)", 15),
    ("WINTER HOLIDAY 2026 SCHEDULE (DECEMBER 22ND – JANUARY 2ND)", 22),
])
def test_winter_grid_uses_printed_season(header, first):
    assert parse_window_dates(page_text=header, anchor_text=None, filename=None, year_default=2027) == (
        date(2026, 12, first), date(2027, 1, 2)
    )


@pytest.mark.parametrize("header", [
    "December 15-January 2",
    "Winter Holiday 2026-2028 (December 15-January 2)",
    "Winter Holiday 2026 (December 15, 2026 – January 2, 2026)",
])
def test_winter_grid_requires_consistent_years(header):
    assert parse_window_dates(page_text=header, anchor_text=None, filename=None, year_default=2027) is None
