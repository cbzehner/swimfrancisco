"""The city's "Parent and Tot" cells are family swim for kids up to 6 with a parent.

The June 2026 PDFs define the program that way and list the registered
"Parent/Tot Lessons" separately. Published sessions must match the printed cells.
"""
import json
from pathlib import Path
import re

import pytest

from schedules._time import printed_time_range
from schedules.grounding import source_coverage, source_slots
from schedules.project import project
from schedules.providers.openai_provider import with_parent_tot
from schedules.schema import SOURCE_FACTS_SCHEMA
from schedules.signals import inspect_pdf_source

ROOT = Path(__file__).parents[1]


@pytest.mark.parametrize("capture,count", [
    ("hamilton-pool/2026-12-22-09ac2fb78af5", 6),
    ("rossi-pool/2026-12-22-ecd93796d100", 1),
    ("coffman-pool/2026-12-22-263aceb6f1ab", 1),
])
def test_every_printed_parent_and_tot_cell_is_published_with_its_audience(capture, count, tmp_path):
    directory = ROOT / "data" / capture
    printed = set()
    for cell in inspect_pdf_source((directory / "source.pdf").read_bytes()).cells:
        if re.match(r"Parent and Tots?\b(?!.*Lesson)", cell.text, re.S):
            start, end = re.search(r"(\d+:\d+ ?[ap]m) ?[-–] ?(\d+:\d+ ?[ap]m)", cell.text).groups()
            printed.add((cell.day, *printed_time_range(start, end), cell.id))
    assert len(printed) == count

    slug = capture.split("/")[0]
    sessions = json.loads((directory / "reviewed.json").read_text())["payload"]["sessions"]
    published = {(row["day"], row["start"], row["end"], row["source_cell"]) for row in sessions
                 if row.get("audience") == "parent_tot" and row["type"] == "family_swim"}
    assert published == printed

    (tmp_path / f"{slug}.md").write_text("+++\n[extra]\n+++\n")
    page = project(slug=slug, reviewed_json_path=directory / "reviewed.json", content_spots_dir=tmp_path)
    assert page.read_text().count('audience = "parent_tot"') == count


def test_the_paid_extractor_is_not_asked_for_an_audience():
    assert "audience" not in SOURCE_FACTS_SCHEMA["properties"]["sessions"]["items"]["properties"]


@pytest.mark.parametrize("capture,count", [
    ("hamilton-pool/2026-12-22-09ac2fb78af5", 6),
    ("rossi-pool/2026-12-22-ecd93796d100", 1),
    ("coffman-pool/2026-12-22-263aceb6f1ab", 1),
])
def test_a_new_schedule_keeps_parent_and_tot_without_the_model_naming_it(capture, count):
    """The extraction prompt never mentions these cells, so the next PDF must not lose or mislabel them."""
    source = inspect_pdf_source((ROOT / "data" / capture / "source.pdf").read_bytes())
    named = [slot for slot in source_slots(source)
             if not re.match(r"Parent and Tots?\b(?!.*Family)", slot.cell.text, re.S)]
    read = [{"day": slot.cell.day, "type": slot.type, "start": slot.start, "end": slot.end,
             **({"pool": slot.pool} if slot.pool else {})} for slot in named]
    sessions = with_parent_tot(read, source)
    limited = [row for row in sessions if row.get("audience") == "parent_tot"]
    assert len(limited) == count
    assert all(row["type"] == "family_swim" for row in limited)
    assert source_coverage(source, {"sessions": sessions})["ok"]
    if len(read) < len(sessions):  # Without the step, the missing cells hold the pool.
        assert not source_coverage(source, {"sessions": read})["ok"]


@pytest.mark.parametrize("text,expected", [
    ("Parent and Tot\n(Small Pool)\n4:30 pm \u2013 5:30 pm", True),
    ("Parent and Tot Swim\n11:00am-12:00pm", True),
    ("Parent and Tots\nFamily Swim\n1:00pm-2:00pm", True),
    ("Parent and Tot (Family swim for kids up to 6 and their Parents) 1:00PM- 2:00PM", True),
    ("Parent/Tot Lessons\n9:00-9:30 AM", False),
    ("Parent and Tot Lesson\n10:30am-11:00am", False),
    ("Parent & Tot (1) / Senior\nSwim (3)\n9:15am-10:15am", False),
    ("Family Swim\n1:00pm-2:00pm", False),
])
def test_only_the_drop_in_program_counts(text, expected):
    from schedules.signals import parent_tot_cell
    assert parent_tot_cell(text) is expected


def test_the_citys_description_is_not_a_pool_name():
    """June's cells read "Parent and Tot (Family swim for kids up to 6 and their Parents)"."""
    for capture in ("coffman-pool/2026-06-06-1787c97f1724", "rossi-pool/2026-06-05-17f59e588e24"):
        source = inspect_pdf_source((ROOT / "data" / capture / "source.pdf").read_bytes())
        limited = [row for row in with_parent_tot([], source) if row["audience"] == "parent_tot"]
        assert limited, capture
        assert all("pool" not in row for row in limited)
