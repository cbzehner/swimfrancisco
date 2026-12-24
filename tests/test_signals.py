from schedules.signals import analyze_page_texts, source_notes_for_signals

import copy
import hashlib
import json

import pytest

from conftest import SOURCE_REFERENCES as MANIFEST, load_source_reference
from schedules._time import printed_time_range
from schedules.grounding import source_closure_coverage, source_coverage, source_publication_coverage, source_window_coverage
from schedules.signals import PdfSource, SourceNotice
from schedules.paths import REPO_ROOT
from schedules.signals import inspect_pdf_source, program_types


DOCUMENTS = json.loads(MANIFEST.read_text())["documents"]
# Every checked document that carries literal pool labels; the holdout is scored on its own.
REFERENCE_IDS = [document["id"] for document in DOCUMENTS if document["split"] != "holdout"]


@pytest.fixture(scope="module", params=REFERENCE_IDS)
def source_reference(request):
    reference = load_source_reference(MANIFEST, request.param, repo_root=REPO_ROOT)
    return inspect_pdf_source((REPO_ROOT / reference["source_pdf"]).read_bytes()), reference


def test_checked_source_hashes_and_split_are_disjoint():
    assert len({item["id"] for item in DOCUMENTS}) == len(DOCUMENTS)
    assert len({item["source_sha256"] for item in DOCUMENTS}) == len(DOCUMENTS)
    for item in DOCUMENTS:
        assert hashlib.sha256((REPO_ROOT / item["source_pdf"]).read_bytes()).hexdigest() == item["source_sha256"]
        if item["split"] == "reserved":
            assert "expected" not in item


def test_source_reference_rejects_changed_pdf(tmp_path):
    reference = copy.deepcopy(load_source_reference(MANIFEST, "hamilton-fall", repo_root=REPO_ROOT))
    reference["source_pdf"] = "source.pdf"
    (tmp_path / "source.pdf").write_bytes(b"changed")
    manifest = tmp_path / "references.json"
    manifest.write_text(json.dumps({"documents": [reference]}))
    with pytest.raises(ValueError, match="hash"):
        load_source_reference(manifest, reference["id"], repo_root=tmp_path)


def test_reserved_document_has_no_reference_answers(tmp_path):
    manifest = tmp_path / "reserved.json"
    manifest.write_text(json.dumps({"documents": [{"id": "unreviewed", "split": "reserved"}]}))
    with pytest.raises(ValueError, match="reserved"):
        load_source_reference(manifest, "unreviewed", repo_root=tmp_path)


def test_coordinate_inventory_covers_preserved_reference_sessions(source_reference):
    source, reference = source_reference
    # The references predate Parent and Tot, which now comes from the cells themselves.
    from schedules.providers.openai_provider import with_parent_tot
    sessions = with_parent_tot(reference["expected"]["sessions"], source)
    coverage = source_coverage(source, reference["expected"] | {"sessions": sessions}, visual_pages=frozenset({1}))
    assert coverage["ok"], coverage
    assert coverage["expected_count"] == len(sessions)
    assert all(coverage["session_cells"])
    assert len({cell.id for cell in source.cells}) == len(source.cells)
    assert all(cell.bounds[0] < cell.bounds[2] and cell.bounds[1] < cell.bounds[3] for cell in source.cells)


@pytest.mark.parametrize("damage", ["missing", "duplicate", "day", "type", "start", "end", "pool"])
def test_inventory_rejects_each_missing_or_changed_session(source_reference, damage):
    source, reference = source_reference
    for index in range(len(reference["expected"]["sessions"])):
        payload = copy.deepcopy(reference["expected"])
        row = payload["sessions"][index]
        if damage == "missing":
            payload["sessions"].pop(index)
        elif damage == "duplicate":
            payload["sessions"].append(copy.deepcopy(row))
        elif damage == "day":
            row["day"] = "monday" if row["day"] != "monday" else "tuesday"
        elif damage == "type":
            row["type"] = "family_swim" if row["type"] != "family_swim" else "lap_swim"
        elif damage == "pool":
            row["pool"] = "wrong allocation"
        else:
            row[damage] = "00:01"
        assert not source_coverage(source, payload, visual_pages=frozenset({1}))["ok"], (reference["id"], index, damage)


def test_broken_text_requires_a_visual_input(source_reference):
    source, reference = source_reference
    if reference["id"] == "balboa-interim":
        assert any(issue.endswith(":unbalanced_text") for issue in source.issues)
        assert not source_coverage(source, reference["expected"])["ok"]
        assert source_coverage(source, reference["expected"], visual_pages=frozenset({1}))["ok"]


def test_printed_window_matches_reference_and_rejects_date_changes(source_reference):
    source, reference = source_reference
    payload = reference["expected"]
    assert source_window_coverage(source, payload)["ok"]
    for field in ("effective_start", "effective_end"):
        assert not source_window_coverage(source, payload | {field: "2099-01-01"})["ok"]
        assert not source_window_coverage(source, payload | {field: None})["ok"]


def test_printed_window_does_not_borrow_year_from_a_holiday_note():
    text = "Schedule June 9-August 15\nTUESDAY WEDNESDAY THURSDAY\nClosed July 4, 2026"
    source = PdfSource(text, (), (), 1, ())
    payload = {"effective_start": "2026-06-09", "effective_end": "2026-08-15"}
    assert not source_window_coverage(source, payload)["ok"]


def test_mission_holdout_matches_frozen_visual_transcription():
    reference = load_source_reference(MANIFEST, "mission-fall-holdout", repo_root=REPO_ROOT)
    source = inspect_pdf_source((REPO_ROOT / reference["source_pdf"]).read_bytes())
    assert source_coverage(source, reference["expected"])["ok"]
    assert source_window_coverage(source, reference["expected"])["ok"]
    assert len(reference["expected"]["sessions"]) == 25
    assert len(reference["expected"]["closures"]) == 5


def test_coffman_list_omits_only_independently_closed_thanksgiving():
    from dataclasses import replace
    from schedules.grounding import source_excluded_dates
    from schedules.providers.openai_provider import source_request

    source = inspect_pdf_source((REPO_ROOT / "data/coffman-pool/2026-08-20-0345cb25881b/source.pdf").read_bytes())
    assert not source.issues
    assert list(source_excluded_dates(source).values()) == [["2026-08-27", "2026-09-24", "2026-10-22"]]
    source_request(source, "extract", {})
    without_holiday = replace(source, notices=tuple(notice for notice in source.notices if "Thanksgiving" not in notice.text))
    with pytest.raises(ValueError, match="conflicting_recurring_closure_dates"):
        source_excluded_dates(without_holiday)


@pytest.mark.parametrize("reference_id", ["north-beach-expired", "garfield-maintenance"])
def test_closure_inventory_rejects_each_omission_and_change(reference_id):
    reference = load_source_reference(MANIFEST, reference_id, repo_root=REPO_ROOT)
    source = inspect_pdf_source((REPO_ROOT / reference["source_pdf"]).read_bytes())
    assert source_closure_coverage(source, reference["expected"])["ok"]
    for index in range(len(reference["expected"]["closures"])):
        for damage in ("missing", "duplicate", "start", "end", "time"):
            payload = copy.deepcopy(reference["expected"])
            row = payload["closures"][index]
            if damage == "missing":
                payload["closures"].pop(index)
            elif damage == "duplicate":
                payload["closures"].append(copy.deepcopy(row))
            elif damage == "time":
                row.update(start_time="12:00", end_time="14:00")
            else:
                row[damage] = "2099-01-01"
            assert not source_publication_coverage(source, payload)["ok"], (index, damage)


def test_recorded_missing_holiday_is_rejected_without_changing_reference_answers():
    """A recorded extraction that dropped one holiday closure; sessions still cover."""
    payload = json.loads((REPO_ROOT / "tests/fixtures/north-beach-expired-missing-holiday.json").read_text())
    reference = load_source_reference(MANIFEST, "north-beach-expired", repo_root=REPO_ROOT)
    source = inspect_pdf_source((REPO_ROOT / reference["source_pdf"]).read_bytes())
    assert source_coverage(source, payload)["ok"]
    result = source_publication_coverage(source, payload)
    assert not result["ok"]
    assert result["closures"]["missing"] == [["2026-07-04", "2026-07-04", None, None]]


@pytest.mark.parametrize("reference_id", ["balboa-fall", "balboa-interim", "rossi-spring"])
def test_unresolved_cell_closures_remain_held(reference_id):
    reference = load_source_reference(MANIFEST, reference_id, repo_root=REPO_ROOT)
    source = inspect_pdf_source((REPO_ROOT / reference["source_pdf"]).read_bytes())
    result = source_closure_coverage(source, reference["expected"])
    assert not result["ok"]
    assert any("unresolved_closure" in issue for issue in result["issues"])


def _notice_source(text, window="August 18-December 12, 2026"):
    return PdfSource(f"Schedule {window}", (), (), 1, (SourceNotice("test-notice", text, True),))


@pytest.mark.parametrize("text, expected", [
    ("All pools will be closed on 8/22/26 and 12/12/26 from 8:30 am – 12:30pm for training",
     [["2026-08-22", "2026-08-22", "08:30", "12:30"], ["2026-12-12", "2026-12-12", "08:30", "12:30"]]),
    ("Pool will be closed for maintenance from 11/23 to 11/29/26",
     [["2026-11-23", "2026-11-29", None, None]]),
    ("All pools will be closed every 4th Thursday of the month from 12p-2p for training",
     [[day, day, "12:00", "14:00"] for day in ["2026-08-27", "2026-09-24", "2026-10-22", "2026-11-26"]]),
])
def test_independent_notice_dates_and_times(text, expected):
    source = _notice_source(text)
    assert source_closure_coverage(source, {})["expected"] == expected
    closures = [dict(zip(("start", "end", "start_time", "end_time"), row)) for row in expected]
    assert source_closure_coverage(source, {"closures": closures})["ok"]
    assert not source_closure_coverage(source, {"closures": closures[:-1]})["ok"]
    for row in closures:
        if row["start_time"]:
            row["start_time"] = None
            row["end_time"] = None
            assert not source_closure_coverage(source, {"closures": closures})["ok"]


@pytest.mark.parametrize("text", [
    "Training August 22", "Pool may be closed September 7", "Small pool will be closed September 7",
    "Pool will be closed until September 7",
    "Pool will be closed September 7 morning", "Pool will be closed September 7 after lunch",
    "Pool will be closed every fourth Thursday", "Pool will be closed every 4th Thursday of the month",
    "Pool will be closed every 4th Thursday of the month from 12p-2p (8/27)",
    "Pool will be closed from 11/23 to 11/29/26 from 9am-11am",
])
def test_unclear_notice_is_never_silently_accepted(text):
    result = source_closure_coverage(_notice_source(text), {})
    assert not result["ok"]
    assert any(issue.startswith("test-notice:") for issue in result["issues"])


@pytest.mark.parametrize("start,end,expected", [
    ("7", "8 AM", ("07:00", "08:00")),
    ("10:15", "1:00 PM", ("10:15", "13:00")),
    ("12", "1 PM", ("12:00", "13:00")),
    ("11:45", "1 PM", ("11:45", "13:00")),
    ("10:30am", "Noon", ("10:30", "12:00")),
    ("5:30", "7 PM", ("17:30", "19:00")),
    ("11pm", "midnight", ("23:00", "23:59")),
    ("14:00", "16:00", ("14:00", "16:00")),
    ("2:00pm", "3:30", ("14:00", "15:30")),
    ("12:00 p.m.", "1:15", ("12:00", "13:15")),
])
def test_printed_ranges_resolve_shared_meridiems(start, end, expected):
    assert printed_time_range(start, end) == expected


@pytest.mark.parametrize("start,end", [("7", "8"), ("25:00", "3pm"), ("9:70am", "11am"), ("4pm", "3pm"),
    ("11am", "1"), ("11pm", "1"), ("2pm", "2"), ("2pm", "0:30"), ("14:00", "3:30")])
def test_ambiguous_or_invalid_printed_ranges_are_held(start, end):
    with pytest.raises(ValueError):
        printed_time_range(start, end)


@pytest.mark.parametrize("label,expected", [
    ("S enior/Therapy swim", ("senior_swim",)),
    ("L A P SWIM", ("lap_swim",)),
    ("Senior Lap Swim", ("senior_swim",)),
    ("Family/Lap Swim", ("family_swim", "lap_swim")),
    ("SELF GUIDED EXERCISE", ()),
    ("Senior Swim Team", ()),
    ("Lap Swim / Swim Team", ("lap_swim",)),
])
def test_program_tokens_preserve_shared_programs_and_handle_letter_spacing(label, expected):
    assert program_types(label) == expected


def test_analyze_page_texts_detects_multi_grid():
    signals = analyze_page_texts(
        [
            "TUESDAY WEDNESDAY THURSDAY FRIDAY SATURDAY\n^ LAP SWIM ^\n3:30 PM - 6:00 PM",
            "TUESDAY WEDNESDAY THURSDAY FRIDAY SATURDAY\nFAMILY SWIM\n9:00 AM - 10:30 AM",
        ]
    )
    assert signals == [1, 2]

    notes = source_notes_for_signals(signals)
    messages = [note.message for note in notes]
    assert any("repeated day-grid pages" in message for message in messages)


@pytest.mark.parametrize("text,expected", [
    ("Pool will be closed November 26 and 27", [("2026-11-26", "2026-11-26", None, None), ("2026-11-27", "2026-11-27", None, None)]),
    ("Pool will be closed Nov. 26th & 27th for Thanksgiving", [("2026-11-26", "2026-11-26", None, None), ("2026-11-27", "2026-11-27", None, None)]),
    ("Pool will be closed 11/26-27 for Thanksgiving", [("2026-11-26", "2026-11-27", None, None)]),
    ("Closed for In-Service August 22, 9am-1pm December 12, 9am-2pm", [("2026-08-22", "2026-08-22", "09:00", "13:00"), ("2026-12-12", "2026-12-12", "09:00", "14:00")]),
])
def test_clear_city_notice_syntax_has_exact_independent_intervals(text, expected):
    source = _notice_source(text)
    result = source_closure_coverage(source, {})
    assert result["expected"] == [list(row) for row in expected]
    assert result["issues"] == ["source_closure_mismatch"]


@pytest.mark.parametrize("capture,dates,count", [
    ("hamilton-pool/2026-08-20-c8e193806d9e", ["2026-08-27", "2026-09-24", "2026-10-22"], 3),
    ("martin-luther-king-jr-pool/2026-08-20-838c12e25ad1", ["2026-08-27", "2026-09-24"], 2),
    ("martin-luther-king-jr-pool/2026-08-20-2e1c7d942a7a", ["2026-10-22"], 2),
    ("mission-community-pool/2026-09-02-67f2a420e8fc", ["2026-08-27", "2026-09-24"], 1),
])
def test_frozen_city_cells_cancel_whole_sessions_independently(capture, dates, count):
    from schedules.grounding import source_excluded_dates, source_exclusion_coverage, source_slots

    source = inspect_pdf_source((REPO_ROOT / "data" / capture / "source.pdf").read_bytes())
    exclusions = source_excluded_dates(source)
    assert len(exclusions) == count
    assert all(value == dates for value in exclusions.values())
    sessions = [dict(day=slot.cell.day, type=slot.type, start=slot.start, end=slot.end,
                     pool=slot.pool, excluded_dates=exclusions.get(slot.cell.id, []))
                for slot in source_slots(source)]
    assert source_exclusion_coverage(source, {"sessions": sessions})["ok"]
    for index, session in enumerate(sessions):
        if not session["excluded_dates"]:
            continue
        for replacement in ([], dates[:-1], ["2026-09-25"]):
            damaged = copy.deepcopy(sessions)
            damaged[index]["excluded_dates"] = replacement
            assert not source_exclusion_coverage(source, {"sessions": damaged})["ok"]


def test_mission_original_keeps_cell_exclusions_separate_from_facility_closures(mission_autumn_original):
    from datetime import date
    from schedules.grounding import source_closure_inventory, source_excluded_dates, source_slots, source_window
    from schedules.providers.openai_provider import source_fact_payload

    source = mission_autumn_original['source']
    assert not source.issues
    assert source_window(source) == (date(2026, 10, 20), date(2026, 11, 21))
    assert len(source_slots(source)) == 13
    assert not any(slot.cell.day == 'tuesday' and slot.type == 'family_swim' for slot in source_slots(source))
    assert source_excluded_dates(source) == {
        'p1-c1-b2': ['2026-10-20'], 'p1-c1-b3': ['2026-10-20'],
    }
    closures = source_closure_inventory(source)
    assert [(row['start'], row['end'], row.get('start_time'), row.get('end_time')) for row in closures] == [
        ('2026-10-20', '2026-10-20', '09:00', '12:30'), ('2026-11-11', '2026-11-11', None, None),
    ]
    assert closures[0]['reason_code'] == 'other'  # Existing classification, not a new staff-training alias.
    notices = {notice.id: notice for notice in source.notices}
    for closure, notice_id in zip(closures, ('p1-notice-1', 'p1-notice-2'), strict=True):
        assert closure['source_notices'] == [{'id': notice_id, 'text': notices[notice_id].text}]
    payload = source_fact_payload(mission_autumn_original['facts'], source)
    assert source_publication_coverage(source, payload)['ok']


@pytest.mark.parametrize('damage', [
    'missing_exclusion', 'wrong_exclusion', 'duplicate_exclusion', 'extra_exclusion', 'morning_exclusion',
    'facility_date_exclusion', 'missing_session', 'missing_closure', 'all_day_closure', 'extended_closure',
])
def test_mission_original_rejects_damaged_publication(mission_autumn_original, damage):
    from schedules.providers.openai_provider import source_fact_payload

    source = mission_autumn_original['source']
    payload = source_fact_payload(mission_autumn_original['facts'], source)
    session = next(row for row in payload['sessions'] if row['day'] == 'tuesday' and row['type'] == 'senior_swim')
    morning = next(row for row in payload['sessions'] if row['day'] == 'tuesday' and row['start'] == '08:00')
    closure = next(row for row in payload['closures'] if row['start'] == '2026-10-20')
    if damage == 'missing_exclusion':
        session['excluded_dates'] = []
    elif damage == 'wrong_exclusion':
        session['excluded_dates'] = ['2026-10-27']
    elif damage == 'duplicate_exclusion':
        session['excluded_dates'] *= 2
    elif damage == 'extra_exclusion':
        session['excluded_dates'].append('2026-10-27')
    elif damage == 'morning_exclusion':
        morning['excluded_dates'] = ['2026-10-20']
    elif damage == 'facility_date_exclusion':
        next(row for row in payload['sessions'] if row['day'] == 'wednesday')['excluded_dates'] = ['2026-11-11']
    elif damage == 'missing_session':
        payload['sessions'].pop()
    elif damage == 'missing_closure':
        payload['closures'].remove(closure)
    elif damage == 'all_day_closure':
        closure.pop('start_time')
        closure.pop('end_time')
    else:
        closure['end_time'] = '13:00'
    assert not source_publication_coverage(source, payload)['ok']


@pytest.mark.parametrize('heading,time_line', [
    ('Lap Swim', '10:30am-12:00pm'), ('Parent & Tot (1) / Senior\nSwim (3)', '9:15am-10:15am'),
])
@pytest.mark.parametrize('marker', ['CLOSED 10/20', 'closed 10/20', '  CLOSED\t10/20  \n'])
def test_bare_cell_exclusion_requires_complete_observed_shape(heading, time_line, marker):
    from schedules.grounding import source_excluded_dates
    from schedules.signals import SourceCell

    cell = SourceCell('session', 1, 'tuesday', f'{heading}\n{time_line}\n{marker}', (0, 0, 1, 1))
    source = PdfSource('FALL 2026 SCHEDULE (OCTOBER 20 – NOVEMBER 21)', (cell,), (), 1,
                       (SourceNotice('notice', cell.text, False, session_cell=cell.id),))
    assert source_excluded_dates(source) == {'session': ['2026-10-20']}


@pytest.mark.parametrize('text', [
    'Lap Swim\n10:30am-12:00pm\nOnly Senior Swim\nCLOSED 10/20',
    'Lap Swim\n10:30am-12:00pm\nNOT\nCLOSED 10/20',
    'Only Lap Swim\n10:30am-12:00pm\nCLOSED 10/20',
    'Family Swim\n10:30am-12:00pm\nCLOSED 10/20',
    'Parent & Tot (2) / Senior Swim (2)\n9:15am-10:15am\nCLOSED 10/20',
    'Lap Swim\n10:30am-11:00am 11:15am-12:00pm\nCLOSED 10/20',
    'Lap Swim\n10:30am-12:00pm CLOSED 10/20',
    'Lap Swim\nCLOSED 10/20\n10:30am-12:00pm',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20 9am-12:30pm',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20 & 10/27',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20-10/27',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20/2026',
    'Lap Swim\n10:30am-12:00pm\n(CLOSED 10/20',
    'Lap Swim\n10:30am-12:00pm\nCLOSED (10/20',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20 unless announced otherwise',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20 FOR MAINTENANCE',
    'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20\nCLOSED 10/27',
])
def test_bare_cell_exclusion_rejects_unconsumed_or_qualified_text(text):
    from schedules.grounding import source_excluded_dates
    from schedules.signals import SourceCell

    cell = SourceCell('session', 1, 'tuesday', text, (0, 0, 1, 1))
    source = PdfSource('FALL 2026 SCHEDULE (OCTOBER 20 – NOVEMBER 21)', (cell,), (), 1,
                       (SourceNotice('notice', cell.text, False, session_cell=cell.id),))
    with pytest.raises(ValueError, match='notice:unresolved_session_exclusion'):
        source_excluded_dates(source)


@pytest.mark.parametrize('marker', ['CLOSED 10/21', 'CLOSED 12/20', 'CLOSED 10/32'])
def test_bare_cell_exclusion_keeps_date_and_weekday_guards(marker):
    from schedules.grounding import source_excluded_dates
    from schedules.signals import SourceCell

    cell = SourceCell('session', 1, 'tuesday', 'Lap Swim\n10:30am-12:00pm\n' + marker, (0, 0, 1, 1))
    source = PdfSource('FALL 2026 SCHEDULE (OCTOBER 20 – NOVEMBER 21)', (cell,), (), 1,
                       (SourceNotice('notice', cell.text, False, session_cell=cell.id),))
    with pytest.raises(ValueError, match='notice:ambiguous_exclusion_date'):
        source_excluded_dates(source)


@pytest.mark.parametrize('damage', ['facility_scope', 'different_cell_text'])
def test_bare_cell_exclusion_requires_its_own_non_facility_notice(damage):
    from schedules.grounding import source_excluded_dates
    from schedules.signals import SourceCell

    cell = SourceCell('session', 1, 'tuesday', 'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20', (0, 0, 1, 1))
    text = cell.text.replace('10/20', '10/27') if damage == 'different_cell_text' else cell.text
    source = PdfSource('FALL 2026 SCHEDULE (OCTOBER 20 – NOVEMBER 21)', (cell,), (), 1,
                       (SourceNotice('notice', text, damage == 'facility_scope', session_cell=cell.id),))
    with pytest.raises(ValueError, match='notice:unresolved_session_exclusion'):
        source_excluded_dates(source)


@pytest.mark.parametrize('window_kind', ['missing', 'ambiguous_year'])
def test_bare_cell_exclusion_never_guesses_a_window_or_year(monkeypatch, window_kind):
    from datetime import date
    from schedules import grounding
    from schedules.signals import SourceCell

    cell = SourceCell('session', 1, 'tuesday', 'Lap Swim\n10:30am-12:00pm\nCLOSED 10/20', (0, 0, 1, 1))
    source = PdfSource('schedule', (cell,), (), 1, (SourceNotice('notice', cell.text, False, session_cell=cell.id),))
    window = None if window_kind == 'missing' else (date(2026, 1, 1), date(2027, 12, 31))
    monkeypatch.setattr(grounding, 'source_window', lambda _: window)
    reason = 'unresolved_session_exclusion' if window is None else 'ambiguous_exclusion_date'
    with pytest.raises(ValueError, match='notice:' + reason):
        grounding.source_excluded_dates(source)


def test_rossi_footer_retains_exact_notice_without_contact_numbers():
    from schedules.grounding import source_closure_inventory

    source = inspect_pdf_source((REPO_ROOT / "data/rossi-pool/2026-08-20-cb8abdbbedda/source.pdf").read_bytes())
    closures = source_closure_inventory(source)
    maintenance = next(row for row in closures if row["reason_code"] == "maintenance")
    assert (maintenance["start"], maintenance["end"]) == ("2026-11-02", "2026-11-21")
    assert maintenance["source_notices"][0]["text"] == "Closed for annual maintenance\n11/2-11/21 reopen 11/22"
    assert len(closures) == 9


def test_garfield_holiday_inherited_month_preserves_every_date():
    from schedules.grounding import source_closure_inventory

    source = inspect_pdf_source((REPO_ROOT / "data/garfield-pool/2026-08-20-7f5c0074e8dd/source.pdf").read_bytes())
    closures = source_closure_inventory(source)
    assert [row["start"] for row in closures if row["reason_code"] == "holiday"] == ["2026-10-12", "2026-11-11", "2026-11-26", "2026-11-27"]
    assert [(row["start"], row["start_time"], row["end_time"]) for row in closures if row["reason_code"] == "staff_training"] == [("2026-09-24", "11:00", "14:00"), ("2026-10-22", "11:00", "14:00")]


@pytest.mark.parametrize("text", [
    "Closed every 4th Thursday of the month except September",
    "Closed every 4th Thursday of the month before noon",
    "Closed (9/25)",
    "Closed (9/24 & 9/24) unless training ends early",
])
def test_uncertain_cell_conditions_still_hold(text):
    from schedules.signals import SourceCell
    from schedules.grounding import source_excluded_dates

    cell = SourceCell("cell", 1, "thursday", "Lap Swim 11am-1pm " + text, (0, 0, 10, 10))
    notice = SourceNotice("notice", cell.text, False, session_cell=cell.id)
    source = PdfSource("Schedule September 1-December 12, 2026", (cell,), (), 1, (notice,))
    with pytest.raises(ValueError):
        source_excluded_dates(source)


@pytest.mark.parametrize("capture", ["2026-09-06-6c2b2e77fb23", "2026-09-06-ac196df42a14"])
def test_north_beach_printed_maintenance_spelling_has_same_reason_code(capture):
    from schedules.grounding import source_closure_inventory

    source = inspect_pdf_source((REPO_ROOT / "data/north-beach-pool" / capture / "source.pdf").read_bytes())
    closure = next(row for row in source_closure_inventory(source) if row["start"] == "2026-10-13")
    assert closure["end"] == "2026-10-31"
    assert closure["reason_code"] == "maintenance"
    spelling = "MAINTENANCE" if capture.endswith("6c2b2e77fb23") else "MAINTENCE"
    assert spelling in closure["source_notices"][0]["text"].upper()


@pytest.mark.parametrize("support", [
    "Pool will be closed November 26 for Thanksgiving",
    "Pool will be closed November 23-29 for maintenance",
])
def test_recurring_notice_uses_explicit_list_when_omission_is_fully_closed(support):
    from schedules.grounding import source_closure_inventory

    source = _notice_source("Pool will be closed every 4th Thursday from 12pm-2pm for training (8/27, 9/24, 10/22)")
    source = PdfSource(source.text, (), (), 1, source.notices + (SourceNotice("independent", support, True),))
    inventory = source_closure_inventory(source)
    training = [row for row in inventory if row["reason_code"] == "staff_training"]
    assert [row["start"] for row in training] == ["2026-08-27", "2026-09-24", "2026-10-22"]
    assert all(row["source_notices"][0]["id"] == "test-notice" for row in training)


@pytest.mark.parametrize("damage", ["missing", "partial", "pool_specific", "recurring", "uncertain", "wrong_day", "extra", "duplicate"])
def test_recurring_notice_cannot_borrow_inadequate_or_conflicting_evidence(damage):
    from schedules.grounding import source_closure_inventory

    text = "Pool will be closed every 4th Thursday from 12pm-2pm for training (8/27, 9/24, 10/22)"
    if damage == "wrong_day": text = text.replace("9/24", "9/25")
    if damage == "extra": text = text.replace("10/22", "10/22, 12/24")
    if damage == "duplicate": text = text.replace("9/24", "9/24, 9/24")
    notice = SourceNotice("independent", "Pool will be closed November 26 for Thanksgiving", True)
    if damage == "partial": notice = SourceNotice("independent", "Pool will be closed November 26 from 12pm-2pm for Thanksgiving", True)
    if damage == "pool_specific": notice = SourceNotice("independent", notice.text, True, physical_pool="cool")
    if damage == "recurring": notice = SourceNotice("independent", "Pool will be closed every 4th Thursday from 12pm-2pm", True)
    if damage == "uncertain": notice = SourceNotice("independent", "Pool may be closed November 26", True)
    source = _notice_source(text)
    notices = source.notices if damage == "missing" else source.notices + (notice,)
    with pytest.raises(ValueError):
        source_closure_inventory(PdfSource(source.text, (), (), 1, notices))


def test_sava_fall_preserves_literal_outside_window_training_without_extension():
    from schedules.grounding import source_closure_inventory, source_window

    source = inspect_pdf_source((REPO_ROOT / "data/sava-pool/2026-08-20-946a112b3f43/source.pdf").read_bytes())
    inventory = source_closure_inventory(source)
    training = [row for row in inventory if row["reason_code"] == "staff_training"]
    assert {(row["start"], row["start_time"], row["end_time"]) for row in training} == {
        ("2026-12-22", "09:00", "11:00"), ("2026-09-24", "12:00", "14:00"), ("2026-10-22", "12:00", "14:00")}
    assert tuple(day.isoformat() for day in source_window(source)) == ("2026-08-29", "2026-12-12")
    assert any("December 22" in item["text"] for row in training for item in row["source_notices"])


@pytest.mark.parametrize("text", [
    "Pool will be closed the morning of September 7",
    "Pool will be closed the morning of September 7 from 9pm-11pm",
    "Pool will be closed the morning of September 7 from 11am-1pm",
])
def test_morning_without_matching_precise_morning_clock_remains_held(text):
    from schedules.grounding import source_closure_inventory

    with pytest.raises(ValueError):
        source_closure_inventory(_notice_source(text))


def test_expired_sava_duplicate_notice_remains_held():
    from schedules.grounding import source_closure_inventory, source_window

    source = inspect_pdf_source((REPO_ROOT / "data/sava-pool/2026-09-01-4d9a6f5e805d/source.pdf").read_bytes())
    assert tuple(day.isoformat() for day in source_window(source)) == ("2026-08-18", "2026-08-28")
    with pytest.raises(ValueError):
        source_closure_inventory(source)


def test_garfield_shared_time_cells_preserve_distinct_program_allocations():
    from collections import Counter
    from schedules.grounding import source_slots

    source = inspect_pdf_source((REPO_ROOT / "data/garfield-pool/2026-08-20-7f5c0074e8dd/source.pdf").read_bytes())
    slots = source_slots(source)
    assert Counter(slot.type for slot in slots) == {"lap_swim": 15, "family_swim": 14, "senior_swim": 4}
    sunday = [slot for slot in slots if slot.cell.day == "sunday" and slot.start == "12:30"]
    assert {(slot.type, slot.pool, slot.end) for slot in sunday} == {("lap_swim", "main", "14:00"), ("family_swim", "small", "14:00")}
    assert all("\nW\n" not in slot.cell.text for slot in sunday)


@pytest.mark.parametrize("text", [
    "Lap Swim (Main Pool) (Small Pool) Rec/Family Swim 1pm-2pm",
    "(Main Pool) Lap Swim Rec/Family Swim (Small Pool) 1pm-2pm",
    "Lap Swim (Main Pool) Lap Swim (Small Pool) 1pm-2pm",
    "Lap Swim (Main Pool) Rec/Family Swim (Small Pool) (Therapy Pool) 1pm-2pm",
])
def test_multi_program_allocations_require_unique_attached_labels(text):
    from schedules.signals import SourceCell
    from schedules.grounding import source_slots

    cell = SourceCell("test", 1, "thursday", text, (0, 0, 100, 100))
    with pytest.raises(ValueError, match="ambiguous_pool_allocation"):
        source_slots(PdfSource("", (cell,), (), 1, ()))


@pytest.mark.parametrize("damage", ["missing", "swapped", "duplicate", "alternate"])
def test_shared_program_allocations_reject_missing_swapped_or_conditional_sessions(damage):
    from schedules.signals import SourceCell

    text = "Lap Swim (Main Pool) Rec/Family Swim (Small Pool) 12:30pm-2pm"
    cell = SourceCell("cell", 1, "sunday", text, (0, 0, 100, 100))
    source = PdfSource("", (cell,), (), 1, ())
    sessions = [
        {"day": "sunday", "type": "lap_swim", "pool": "main", "start": "12:30", "end": "14:00"},
        {"day": "sunday", "type": "family_swim", "pool": "small", "start": "12:30", "end": "14:00"},
    ]
    assert source_coverage(source, {"sessions": sessions})["ok"]
    if damage == "missing": sessions.pop()
    if damage == "swapped": sessions[0]["pool"], sessions[1]["pool"] = "small", "main"
    if damage == "duplicate": sessions.append(dict(sessions[0]))
    if damage == "alternate":
        from dataclasses import replace
        source = replace(source, cells=(replace(cell, text=text.replace("Rec/Family", "or Rec/Family")),))
    assert not source_coverage(source, {"sessions": sessions})["ok"]


@pytest.mark.parametrize("support", [
    "Lap Pool will be closed November 26 for Thanksgiving",
    "Deep Pool will be closed November 26 for Thanksgiving",
    "Main Pool will be closed November 26 for Thanksgiving",
    "Pool will be closed November 26; reopen at 10am for Thanksgiving",
    "Pool will be closed November 26; reopen November 27",
    "Pool will be closed November 26 if staff training proceeds",
])
def test_recurrence_support_requires_explicit_unconditional_whole_facility_notice(support):
    from schedules.grounding import source_closure_inventory

    source = _notice_source("Pool will be closed every 4th Thursday from 12pm-2pm for training (8/27, 9/24, 10/22)")
    source = PdfSource(source.text, (), (), 1, source.notices + (SourceNotice("independent", support, True),))
    with pytest.raises(ValueError, match="conflicting_recurring_closure_dates"):
        source_closure_inventory(source)


@pytest.mark.parametrize("phrase", ["not in", "reserved for lessons", "only", "W", "or"])
def test_shared_allocation_does_not_ignore_intervening_qualifiers(phrase):
    from schedules.signals import SourceCell
    from schedules.grounding import source_slots

    cell = SourceCell("cell", 1, "sunday", f"Lap Swim {phrase} (Main Pool) Rec/Family Swim (Small Pool) 12:30pm-2pm", (0, 0, 100, 100))
    with pytest.raises(ValueError, match="ambiguous_pool_allocation"):
        source_slots(PdfSource("", (cell,), (), 1, ()))


@pytest.mark.parametrize("clock,allowed", [("10am-midnight", False), ("10am-12am", False), ("11pm-midnight", True), ("10am-10pm", True)])
def test_source_drop_in_session_duration_is_bounded_without_rewriting_midnight(clock, allowed):
    from schedules.signals import SourceCell
    from schedules.grounding import source_slots

    source = PdfSource("", (SourceCell("cell", 1, "thursday", "Lap Swim " + clock, (0, 0, 100, 100)),), (), 1, ())
    if allowed:
        assert len(source_slots(source)) == 1
    else:
        with pytest.raises(ValueError, match="unsupported_session_duration"):
            source_slots(source)


def test_sava_printed_daytime_to_midnight_session_holds_before_paid_call(monkeypatch):
    from schedules.paths import PROMPT_PATH
    from schedules.schema import EXTRACTION_SCHEMA
    from schedules.providers import openai_provider

    monkeypatch.setenv("OPENAI_API_KEY", "unit-test-not-a-key")
    def unexpected_call(*args, **kwargs):
        pytest.fail("Ambiguous Sava midnight session reached the paid API")
    monkeypatch.setattr(openai_provider, "call_api", unexpected_call)
    original = (REPO_ROOT / "data/sava-pool/2026-08-20-946a112b3f43/source.pdf").read_bytes()
    with pytest.raises(ValueError, match="unsupported_session_duration"):
        openai_provider.extract(original, PROMPT_PATH.read_text(), EXTRACTION_SCHEMA)


@pytest.mark.parametrize('label,expected_pool', [
    ('4 lanes; may vary', None),
    ('4 LANES ; MAY VARY', None),
    ('4 lanes', None),
    ('4', None),
    ('4 & shallow', '4 & shallow'),
    ('Main Pool; may vary', 'main ; may vary'),
    ('4 lanes + Small Pool; may vary', '4 lanes + small ; may vary'),
])
def test_lane_count_variability_is_not_a_physical_pool_label(label, expected_pool):
    from schedules.signals import SourceCell
    from schedules.grounding import source_slots

    text = f'Senior Swim ({label}) 2:00pm-4:00pm'
    cell = SourceCell('cell', 1, 'tuesday', text, (0, 0, 100, 100))
    slots = source_slots(PdfSource('', (cell,), (), 1, ()))
    assert len(slots) == 1
    assert slots[0].pool == expected_pool
    assert slots[0].cell.text == text


def test_coffman_numeric_variability_keeps_literal_evidence_without_pool_identity():
    from schedules.grounding import source_slots

    source = inspect_pdf_source((REPO_ROOT / 'data/coffman-pool/2026-08-20-0345cb25881b/source.pdf').read_bytes())
    slots = source_slots(source)
    senior = next(slot for slot in slots if slot.cell.day == 'tuesday' and slot.type == 'senior_swim' and slot.start == '14:00')
    assert senior.end == '16:00'
    assert senior.pool is None
    assert '(4 lanes; may vary)' in senior.cell.text
    assert len(slots) == 21


def test_sava_current_original_preserves_notice_scope_and_highlighted_session_cancellation():
    from schedules.grounding import source_closure_inventory, source_excluded_dates
    source = inspect_pdf_source((REPO_ROOT / 'tests/fixtures/sava-fall-30037.pdf').read_bytes())
    assert source.notices[0].text.startswith('All city pools will be CLOSED')
    closures = source_closure_inventory(source)
    assert any(row['start'] == '2026-11-26' and row['reason_code'] == 'holiday' for row in closures)
    exclusions = source_excluded_dates(source)
    assert exclusions == {'p1-c3-b16': ['2026-09-24', '2026-10-22']}
    assert {(row['start'], row['start_time'], row['end_time']) for row in closures if row['start'] in {'2026-09-24', '2026-10-22'}} == {
        ('2026-09-24', '12:00', '14:00'), ('2026-10-22', '12:00', '14:00')}
    assert any('10:00 a.m. -12:00 a.m.' in cell.text for cell in source.cells)


@pytest.mark.parametrize('ending', ['CLOSED 9/24, 10/22 FOR STAFF TRAINING', 'CLOSED 9/24, 9/24 FOR STAFF TRAINING', 'CLOSED 9/25 FOR STAFF TRAINING', 'CLOSED 9/24 FOR STAFF TRAINING unless announced otherwise'])
def test_unparenthesized_session_cancellation_requires_exact_dates_and_scope(ending):
    from schedules.grounding import source_excluded_dates
    from schedules.signals import PdfSource, SourceCell, SourceNotice
    cell = SourceCell('session', 1, 'thursday', 'Lap Swim 12:30pm-3pm\n' + ending, (0, 0, 1, 1))
    source = PdfSource('FALL 2026 SCHEDULE (AUGUST 29TH – DECEMBER 12TH)', (cell,), (), 1,
                       (SourceNotice('notice', cell.text, False, session_cell=cell.id),))
    if ending == 'CLOSED 9/24, 10/22 FOR STAFF TRAINING':
        assert source_excluded_dates(source) == {'session': ['2026-09-24', '2026-10-22']}
    else:
        with pytest.raises(ValueError):
            source_excluded_dates(source)
