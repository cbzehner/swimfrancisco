"""The city's "Parent and Tot" cells are family swim for kids up to 6 with a parent.

The June 2026 PDFs define the program that way and list the registered
"Parent/Tot Lessons" separately. Published sessions must match the printed cells.
"""
import json
from pathlib import Path
import re

import pytest

from schedules._time import printed_time_range
from schedules.project import project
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
