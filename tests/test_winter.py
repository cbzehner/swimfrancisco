"""Regressions from the December 2026 schedule refresh."""
from dataclasses import replace
from datetime import date
from pathlib import Path
import tomllib

import pytest

from schedules.direct_sources.providers.fitness_clubs import _extract_bayclub_gateway, _extract_city_sports
from schedules.discover import classify_pdf, choose_roll, DocumentLink
from schedules.merge import merge
from schedules.models import PoolEntry

DATA = Path(__file__).parents[1] / "data"
TODAY = date(2026, 12, 23)


@pytest.mark.parametrize("slug,capture,extractor,end", [
    ("bay-club-gateway", "2026-12-23-ff7adf76bbc1", _extract_bayclub_gateway, "14:00"),
    ("city-sports-20th-ave", "2026-12-23-825c406515b2", _extract_city_sports, "12:00"),
])
def test_club_holidays(slug, capture, extractor, end):
    source = (DATA / slug / capture / "source.html").read_text()
    result = extractor(source, observed_on=TODAY)
    assert not result["sessions"]
    assert [(row["date"], row["end"]) for row in result["access_exceptions"]] == [
        ("2026-12-24", end), ("2026-12-31", "17:00"),
        ("2027-01-01", "20:00" if slug.startswith("bay") else "17:00")]
    assert [(row["start"], row["end"]) for row in result["closures"]] == [("2026-12-25", "2026-12-25")]


def test_winter_split_pair_replaces_only_a_proven_expired_pair(monkeypatch):
    monkeypatch.setattr("schedules.discover.pacific_today", lambda: TODAY)
    slug = "north-beach-pool"
    entry = PoolEntry(slug, "", "https://sfrecpark.org/")
    docs = []
    for view, prefix in [(29953, "6c2b2e77fb23"), (29954, "ac196df42a14"), (30661, "84812786cbd6"), (30662, "385c66e0819f")]:
        raw = next((DATA / slug).glob(f"*-{prefix}/source.pdf")).read_bytes()
        link = DocumentLink(view, f"https://sfrecpark.org/DocumentCenter/View/{view}", "North Beach Pool")
        docs.append(classify_pdf(link, pool_slug=slug, pdf_bytes=raw, filename=None))
    result = choose_roll(entry, docs)
    assert not result.blocking and result.reason == "north_beach_pair"
    assert [doc.link.view_id for doc in result.candidates] == [30661, 30662]
    for ambiguous in [docs[1:], docs[:-1], docs + [docs[0]], [replace(docs[0], window_source="anchor"), *docs[1:]],
                      docs[:3] + [replace(docs[3], pool_identity="cool")]]:
        assert choose_roll(entry, ambiguous).blocking


def test_holiday_limits_survive_new_projection(tmp_path):
    for slug in ["jccsf", "presidio-ymca-letterman", "24-hour-fitness-ocean", "24-hour-fitness-potrero"]:
        spot = tmp_path / f"{slug}.md"
        spot.write_text("+++\n[extra]\n+++\n")
        for day in ["2026-12-22", "2026-12-23"]:
            payload = {"effective_start": day, "effective_end": "2027-01-05", "sessions": [], "closures": [],
                       "access_hours": [{"day": weekday, "start": "08:00", "end": "20:00", "label": "Access"}
                                        for weekday in ("thursday", "friday")]}
            merge(spot, payload, today=TODAY)
            schedules = tomllib.loads(spot.read_text().split("+++")[1])["extra"]["schedules"]
            if slug.startswith("24-"):
                assert not any(s["effective_start"] <= "2026-12-25" <= s["effective_end"] for s in schedules)
                assert any(s["effective_start"] <= "2026-12-28" <= s["effective_end"] for s in schedules)
            else:
                closures = schedules[-1]["closures"]
                assert not any(c["start"] == "2026-12-24" and c.get("start_time") == "00:00" for c in closures)
                expected = "18:00" if slug == "jccsf" else "13:30"
                assert any(c["start"] == "2026-12-24" and c.get("start_time") == expected for c in closures)
                assert any(c["start"] == "2026-12-25" and c.get("start_time") == ("15:00" if slug == "jccsf" else None)
                           for c in closures)


def test_exact_projected_pair_needs_no_provider(monkeypatch, tmp_path):
    from schedules import pipeline, merge
    from schedules.discover import _decision_to_json
    from schedules.models import Unchanged
    from schedules.registry import load_registry
    from schedules.review import DecisionSet

    monkeypatch.setattr("schedules.discover.pacific_today", lambda: TODAY)
    monkeypatch.setattr("schedules._time.pacific_today", lambda: TODAY)
    monkeypatch.setattr(merge, "pacific_today", lambda: TODAY)
    slug = "north-beach-pool"
    entry = next(e for e in load_registry() if e.slug == slug)
    docs = []
    for role, suffix, view in [("cool", "84812786cbd6", 30661), ("warm", "385c66e0819f", 30662)]:
        url = f"https://sfrecpark.org/DocumentCenter/View/{view}"
        raw = next((DATA / slug).glob(f"*-{suffix}/source.pdf")).read_bytes()
        docs.append(classify_pdf(DocumentLink(view, url, role), pool_slug=slug, pdf_bytes=raw, filename=None))
    # Later seasons can legitimately replace the production pin and spot.
    from schedules.models import PoolSource
    entry = replace(entry, source_status="published", pool_sources=tuple(PoolSource(d.pool_identity, d.link.href) for d in docs))
    from schedules.project import project
    spot = tmp_path / f"{slug}.md"
    spot.write_text("+++\n[extra]\n+++\n")
    project(slug=slug, reviewed_json_path=DATA / slug / "2026-12-23-b0affaf8cb2d/reviewed.json", content_spots_dir=tmp_path)
    monkeypatch.setattr(pipeline, "CONTENT_SPOTS_DIR", tmp_path)
    monkeypatch.setattr(pipeline, "load_registry", lambda: [entry])
    monkeypatch.setattr(pipeline, "fetch_pdf", lambda *a, **kw: pytest.fail("already captured during discovery"))
    monkeypatch.setattr(pipeline, "REPORT_PATHS", {"openai": tmp_path / "report.md"})
    decision = _decision_to_json(choose_roll(entry, docs))
    decisions = DecisionSet.from_items([decision])
    status, _, results = pipeline.run_pipeline(pipeline.PdfRun("openai", (slug,), False, pipeline.ExpandFromDecisions(decisions)))
    assert status == 0 and len(results) == 1 and isinstance(results[0], Unchanged)
    assert results[0].provider == "projected-pair"
    for key, changed in [("pdf_sha256", "f" * 64), ("href", "https://example.com"), ("pool_identity", "warm")]:
        first, second = decision["candidates"]
        mismatch = decision | {"candidates": [first | {key: changed}, second]}
        assert not pipeline.displayed_pair(entry, mismatch, DATA, tmp_path, TODAY)


def test_same_club_capture_can_refresh_only_after_new_observation(tmp_path):
    import json
    from schedules.review import find_review_candidates

    slug = "bay-club-gateway"
    target = tmp_path / slug / "2026-12-23-aaaaaaaaaaaa"
    target.mkdir(parents=True)
    from schedules.registry import HTTP_ACCESS_SOURCES
    url = HTTP_ACCESS_SOURCES[slug][1]
    digest = "a" * 64
    review = {"slug": slug, "attested_by": "agent-reference", "source_pdf_url": url, "pdf_sha256": digest,
              "payload": {}, "direct_source": {"requested_url": url, "sha256": digest, "observed_on": "2026-12-23"}}
    (target / "reviewed.json").write_text(json.dumps(review))
    source = review["direct_source"] | {"observed_on": "2026-12-24"}
    artifact = {"provider": "direct", "model": "bayclub-html", "details": {"direct_source": source},
                "source_pdf_url": source["requested_url"], "pdf_sha256": source["sha256"], "payload": review["payload"]}
    (target / "direct-bayclub-html.json").write_text(json.dumps(artifact))
    assert len(find_review_candidates(data_root=tmp_path)) == 1
    for field, value in [("observed_on", "2026-12-23"), ("requested_url", "https://example.com")]:
        artifact["details"]["direct_source"] = source | {field: value}
        (target / "direct-bayclub-html.json").write_text(json.dumps(artifact))
        assert not find_review_candidates(data_root=tmp_path)


def test_refresh_replaces_future_fragments(tmp_path):
    spot = tmp_path / "24-hour-fitness-ocean.md"
    spot.write_text("+++\n[extra]\n+++\n")
    for start, end, closing in [("2026-12-23", "2027-01-05", "20:00"), ("2026-12-24", "2027-01-06", "18:00")]:
        merge(spot, {"effective_start": start, "effective_end": end,
                     "access_hours": [{"day": "monday", "start": "08:00", "end": closing, "label": "Access"}]},
              today=TODAY, last_verified_at=start)
    schedules = tomllib.loads(spot.read_text().split("+++")[1])["extra"]["schedules"]
    assert schedules[-1]["effective_end"] == "2027-01-06"
    assert schedules[-1]["access_hours"][0]["end"] == "18:00"
    assert schedules[-1]["last_verified_at"] == "2026-12-24"


def test_seasonal_closure_does_not_request_extraction(monkeypatch):
    from schedules.detection import changed_sources
    from schedules.discover import DiscoverDecision
    from schedules import merge
    monkeypatch.setattr(merge, "pacific_today", lambda: TODAY)
    monkeypatch.setattr("schedules.pipeline.read_schedule_snapshot", lambda path: {
        "schedule_basis": "temporarily_closed", "effective_start": "2026-12-23", "effective_end": "2027-04-30"})
    decision = DiscoverDecision("mission-community-pool", "flag", "", None, None, "empty_table", (), (), True)
    assert not changed_sources([decision], "test", today=TODAY)
    assert changed_sources([decision], "test", today=date(2027, 5, 1))


def test_city_sports_new_year_class_legend():
    source = (DATA / "city-sports-20th-ave/2026-12-23-825c406515b2/source.html").read_text()
    source = source.replace("12/25 only", "1/1 only").replace("12/24 only", "12/31 only")
    source = source.replace("</span>Christmas", "</span>New Year's Day").replace("Day Eve", "Eve")
    assert _extract_city_sports(source, observed_on=TODAY)["access_exceptions"]


def test_pomeroy_and_fillmore_follow_the_closures_their_parsers_do_not_read(tmp_path):
    """Pomeroy's main page closes the pool through January 4. Fitness SF posts holiday hours on another page."""
    weekdays = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday")
    for slug, expected in {
        "pomeroy-pool": {day: (None, None) for day in ("2026-12-24", "2026-12-25", "2026-12-26", "2026-12-28", "2026-12-31", "2027-01-04")},
        "fitness-sf-fillmore": {"2026-12-24": ("17:00", "23:59"), "2026-12-25": ("14:00", "23:59")},
    }.items():
        spot = tmp_path / f"{slug}.md"
        spot.write_text("+++\n[extra]\n+++\n")
        merge(spot, {"effective_start": "2026-12-24", "effective_end": "2027-01-06", "sessions": [], "closures": [],
                     "access_hours": [{"day": day, "start": "05:00", "end": "23:00", "label": "Access"} for day in weekdays]}, today=TODAY)
        [window] = tomllib.loads(spot.read_text().split("+++")[1])["extra"]["schedules"]
        closures = {(row["start"], row.get("start_time"), row.get("end_time")) for row in window["closures"]}
        assert {(day, *times) for day, times in expected.items()} <= closures
        assert not any(row["start"] == "2027-01-05" for row in window["closures"])
