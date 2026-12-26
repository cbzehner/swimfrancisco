"""Render-time tests for pool detail pages.

These tests run `zola build` against the real site content and inspect the
rendered HTML. They exist because templates are the last place where the
schedule schema meets the reader — a stale enum or a missing field renders
as `[object]` or `FAMILY_SWIM` and there is no Python-level test that
catches it.

Session-scoped: one `zola build` per test session; individual tests read
the already-built HTML.
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import tomllib
from html.parser import HTMLParser
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TRANSLATABLE_SPOT_EXTRA_FIELDS = {
    "access_notes",
    "access_summary",
    "clubs",
    "common_distances",
    "description_short",
    "guides",
    "hazards",
    "pricing",
}
TRANSLATABLE_PRICING_FIELDS = {"label", "price", "note", "url"}


def _require_zola() -> None:
    """A missing zola silently drops every assertion in this module.

    Locally that is a reasonable trade; in CI it would hide template
    regressions behind a green run, so there it is a failure.
    """
    if shutil.which("zola") is not None:
        return
    if os.environ.get("CI"):
        pytest.fail("zola is required in CI")
    pytest.skip("zola binary not available")


@pytest.fixture(scope="session")
def built_site(tmp_path_factory: pytest.TempPathFactory) -> Path:
    _require_zola()
    out = tmp_path_factory.mktemp("zola-build")
    result = subprocess.run(
        ["zola", "build", "--output-dir", str(out), "--force"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, f"zola build failed:\n{result.stderr}"
    return out


def _read(built_site: Path, slug: str) -> str:
    return (built_site / "spots" / slug / "index.html").read_text()


def _tags(rendered: str) -> list[tuple[str, dict[str, str | None]]]:
    """Inspect attributes without depending on minifier quoting or order."""
    class Tags(HTMLParser):
        def handle_starttag(self, tag, attrs):
            found.append((tag, dict(attrs)))

    found = []
    Tags().feed(rendered)
    return found


def test_schedule_attribute_round_trips_source_punctuation(tmp_path):
    _require_zola()
    (tmp_path / "templates/macros").mkdir(parents=True)
    (tmp_path / "content").mkdir()
    (tmp_path / "config.toml").write_text('base_url = "https://example.test"\n')
    (tmp_path / "content/_index.md").write_text("+++\n+++\n")
    shutil.copy2(ROOT / "templates/macros/schedule.html", tmp_path / "templates/macros/schedule.html")
    (tmp_path / "templates/index.html").write_text(
        '{% import "macros/schedule.html" as schedule %}{% set extra = load_data(path="source.json") %}'
        '<div data-schedule=\'{{ schedule::data_schedule(extra=extra) }}\'></div>'
    )
    source = {"schedules": [{"closures": [{"reason": 'Veteran\'s Day & "training" <notice>'}]}]}
    (tmp_path / "source.json").write_text(json.dumps(source))
    result = subprocess.run(["zola", "build"], cwd=tmp_path, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    attributes = []
    class ScheduleParser(HTMLParser):
        def handle_starttag(self, tag, attrs):
            if tag == "div":
                attributes.append(dict(attrs))
    ScheduleParser().feed((tmp_path / "public/index.html").read_text())
    assert len(attributes) == 1 and set(attributes[0]) == {"data-schedule"}
    assert json.loads(attributes[0]["data-schedule"]) == source


def _json_ld_objects(rendered_html: str) -> list[dict[str, object]]:
    scripts = re.findall(
        r"<script type=application/ld\+json>\s*(.*?)\s*</script>",
        rendered_html,
        flags=re.S,
    )
    return [json.loads(html.unescape(script)) for script in scripts]


def _locales() -> list[dict[str, object]]:
    return tomllib.loads((ROOT / "i18n" / "locales.toml").read_text())["locales"]


def _markdown_frontmatter_and_body(path: Path) -> tuple[dict[str, object], str]:
    frontmatter, _, body = path.read_text().removeprefix("+++").partition("+++")
    return tomllib.loads(frontmatter), body.strip()


def _localized_url_path(locale: dict[str, object], canonical_path: str) -> str:
    code = str(locale["code"])
    return canonical_path if locale.get("is_default") else f"/{code}{canonical_path}"


def _present_catalog_value(value: object) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return value.strip() != ""
    if isinstance(value, (list, dict)):
        return len(value) > 0
    return True


def _assert_hreflang_cluster(rendered_html: str, canonical_path: str) -> None:
    for locale in _locales():
        code = str(locale["code"])
        path = _localized_url_path(locale, canonical_path)
        assert f"href=https://swimfrancisco.com{path} hreflang={code} rel=alternate" in rendered_html
    assert f"href=https://swimfrancisco.com{canonical_path} hreflang=x-default rel=alternate" in rendered_html


def _canonical_spot_extras() -> dict[str, dict[str, object]]:
    extras: dict[str, dict[str, object]] = {}
    for path in sorted((ROOT / "content" / "spots").glob("*.md")):
        if path.name.startswith("_index"):
            continue
        frontmatter = path.read_text().split("+++", 2)[1]
        extra = tomllib.loads(frontmatter)["extra"]
        if "localized_from" in extra:
            continue
        extras[path.stem] = extra
    return extras


def test_all_spots_have_access_classification(built_site: Path) -> None:
    publishers = tomllib.loads((ROOT / "schedules" / "publishers.toml").read_text())
    managed = {
        pool["id"] for publisher in publishers["publisher"]
        if publisher.get("live") for pool in publisher["pools"]
    }
    valid_access_modes = {"public", "limited_public", "membership", "private"}
    valid_payment_models = {"free", "session", "day_pass", "membership", "therapy", "unknown"}
    valid_schedule_bases = {
        "swim_schedule",
        "pool_hours",
        "facility_hours",
        "amenity_only",
        "temporarily_closed",
        "unknown",
    }
    for path in sorted((ROOT / "content" / "spots").glob("*.md")):
        if path.name.startswith("_index"):
            continue
        frontmatter = path.read_text().split("+++", 2)[1]
        extra = tomllib.loads(frontmatter)["extra"]
        if "localized_from" in extra:
            continue
        assert extra.get("access_mode") in valid_access_modes, path.name
        assert extra.get("payment_model") in valid_payment_models, path.name
        if extra.get("type") == "pool":
            schedules = extra.get("schedules") or []
            if not schedules:
                # A live publisher can withdraw every date when its evidence changes.
                assert path.stem in managed, f"{path.name}: pool has no schedules"
                assert "Schedule not yet verified." in _read(built_site, path.stem)
                continue
            for sched in schedules:
                assert sched.get("schedule_basis") in valid_schedule_bases, path.name
                # effective_start is required: the three active-schedule
                # predicates (merge.py, board.mjs, page.html) only agree when
                # every entry has one — the Tera impl skips start-less entries
                # while the JS impl treats them as in-window.
                effective_start = sched.get("effective_start")
                assert isinstance(effective_start, str) and re.fullmatch(
                    r"\d{4}-\d{2}-\d{2}", effective_start
                ), f"{path.name}: schedule entry missing or non-ISO effective_start"
            open_ended = [
                sched for sched in schedules if not sched.get("effective_end")
            ]
            assert len(open_ended) <= 1, f"{path.name}: more than one open-ended schedule window"


@pytest.mark.parametrize("extra_schedule", [
    None,
    {"closures": [{
        "reason": "Learn To Swim Aq. In-Service Training",
        "reason_code": "staff_training",
    }]},
    {"access_exceptions": [{
        "date": "2026-11-26",
        "label": "Holiday pool hours",
        "reason": "Thursday, November 26 (Thanksgiving) 7:00 a.m. – 2:00 p.m.",
        "reason_code": "holiday_hours",
    }]},
], ids=["canonical-content", "uncataloged-source-wording", "uncataloged-coded-access-exception"])
def test_canonical_labels_have_i18n_mappings(extra_schedule) -> None:
    extras_by_slug = _canonical_spot_extras()
    if extra_schedule is not None:
        extras_by_slug["source-wording-regression"] = {"schedules": [extra_schedule]}
    dynamic_labels = tomllib.loads((ROOT / "i18n" / "dynamic-labels.toml").read_text())
    dynamic_label_source_index: dict[tuple[str, str], str] = {}
    dynamic_label_code_index: dict[tuple[str, str], str] = {}
    for kind, records in dynamic_labels.items():
        for record in records:
            dynamic_label_code_index[(str(kind), str(record["code"]))] = str(record["translation_key"])
            for source in record["sources"]:
                dynamic_label_source_index[(str(kind), str(source))] = str(record["translation_key"])

    visible_spot_labels: set[str] = set()
    access_badges: set[str] = set()
    access_window_labels: set[str] = set()
    closure_reasons: set[str] = set()
    closure_reason_codes: set[str] = set()

    for extra in extras_by_slug.values():
        if subtype := extra.get("subtype"):
            visible_spot_labels.add(str(subtype))
        if setpoint := extra.get("setpoint_label"):
            setpoint = str(setpoint)
            if re.search(r"[A-Za-z]", setpoint) and not re.search(r"\d|°", setpoint):
                visible_spot_labels.add(setpoint)
        if access_label := extra.get("access_label"):
            access_badges.add(str(access_label))
        for schedule in extra.get("schedules", []):
            windows = [
                *schedule.get("access_hours", []),
                *schedule.get("access_exceptions", []),
            ]
            for window in windows:
                if label := window.get("label"):
                    access_window_labels.add(str(label))
                if code := window.get("reason_code"):
                    closure_reason_codes.add(str(code))
                elif reason := window.get("reason"):
                    closure_reasons.add(str(reason))
            for closure in schedule.get("closures", []):
                code = closure.get("reason_code")
                assert isinstance(code, str) and code, f"Closure has no display code: {closure}"
                closure_reason_codes.add(code)

    for label in visible_spot_labels | access_badges:
        assert ("spot_label", label) in dynamic_label_source_index
    for label in access_window_labels:
        assert ("access_window", label) in dynamic_label_source_index
    for reason in closure_reasons:
        assert ("closure_reason", reason) in dynamic_label_source_index
    for code in closure_reason_codes:
        assert ("closure_reason", code) in dynamic_label_code_index

    for locale in _locales():
        language = str(locale["code"])
        translations = tomllib.loads((ROOT / "i18n" / "ui" / f"{language}.toml").read_text())
        required_keys = set(dynamic_label_source_index.values()) | set(dynamic_label_code_index.values())
        assert required_keys <= translations.keys(), f"Missing dynamic-label translations for {language}"
        assert all(isinstance(translations[key], str) and translations[key].strip() for key in required_keys), language


def test_translated_spot_catalogs_cover_visible_english_fields() -> None:
    default_catalog = tomllib.loads((ROOT / "i18n" / "spots" / "en.toml").read_text())["spots"]
    for locale in _locales():
        if locale.get("is_default"):
            continue
        code = str(locale["code"])
        catalog = tomllib.loads((ROOT / "i18n" / "spots" / f"{code}.toml").read_text())["spots"]
        for slug, default_spot in default_catalog.items():
            translated_spot = catalog[slug]
            for field, value in default_spot.items():
                if _present_catalog_value(value):
                    assert _present_catalog_value(translated_spot.get(field)), f"{code}:{slug}.{field}"


def test_js_translation_keys_are_exported_to_runtime_payload() -> None:
    translation_keys = set(tomllib.loads((ROOT / "i18n" / "ui" / "en.toml").read_text()))
    base = (ROOT / "templates" / "base.html").read_text()
    assert 'load_data(path="data/i18n/" ~ lang ~ ".json")' in base
    assert 'load_data(path="data/i18n/dynamic-labels.json")' in base
    assert "window.SWIMFRANCISCO_DEFAULT_LANG" in base
    exported_keys = set(json.loads((ROOT / "data" / "i18n" / "en.json").read_text()))
    assert exported_keys <= translation_keys

    js_sources = "\n".join(
        path.read_text()
        for pattern in ("*.js", "*.mjs")
        for path in (ROOT / "static" / "js").rglob(pattern)
    )
    runtime_i18n = (ROOT / "static" / "js" / "helpers" / "i18n.mjs").read_text()
    board_js = (ROOT / "static" / "js" / "board.js").read_text()

    used_translation_keys = set(re.findall(r'(?<![A-Za-z0-9_$])t\("([^"]+)"', js_sources))
    used_translation_keys.update(set(re.findall(r'"([a-z][a-z0-9_]+)"', runtime_i18n)) & translation_keys)
    used_translation_keys.update(
        key
        for key in re.findall(r'"([a-z][a-z0-9_]+)"', board_js)
        if key.startswith("horizon_") or key == "now"
    )
    assert used_translation_keys <= exported_keys
    assert "status_open" in exported_keys
    assert "footer_credit" not in exported_keys


def test_localized_section_files_match_i18n_catalogs() -> None:
    targets = {
        "home": ROOT / "content" / "_index",
        "map": ROOT / "content" / "map" / "_index",
        "spots": ROOT / "content" / "spots" / "_index",
    }
    for locale in _locales():
        code = locale["code"]
        sections = tomllib.loads((ROOT / "i18n" / "sections" / f"{code}.toml").read_text())["sections"]
        assert set(sections) == set(targets)
        suffix = "" if locale.get("is_default") else f".{code}"
        for key, path in targets.items():
            frontmatter = Path(f"{path}{suffix}.md").read_text().split("+++", 2)[1]
            assert tomllib.loads(frontmatter) == sections[key]


def test_english_spot_files_match_i18n_catalog() -> None:
    catalog = tomllib.loads((ROOT / "i18n" / "spots" / "en.toml").read_text())["spots"]
    localized_suffixes = tuple(f".{locale['code']}.md" for locale in _locales() if not locale.get("is_default"))
    spot_paths = [
        path
        for path in sorted((ROOT / "content" / "spots").glob("*.md"))
        if not path.name.startswith("_index") and not path.name.endswith(localized_suffixes)
    ]
    assert set(catalog) == {path.stem for path in spot_paths}

    for path in spot_paths:
        frontmatter, body = _markdown_frontmatter_and_body(path)
        extra = frontmatter.get("extra", {})
        expected = {
            "title": frontmatter["title"],
            "slug": frontmatter.get("slug", path.stem),
        }
        for field in TRANSLATABLE_SPOT_EXTRA_FIELDS:
            if field not in extra:
                continue
            if field == "pricing":
                expected[field] = [
                    {key: item[key] for key in TRANSLATABLE_PRICING_FIELDS if key in item}
                    for item in extra[field]
                ]
            else:
                expected[field] = extra[field]
        if body:
            expected["body"] = body

        assert catalog[path.stem] == expected
        for item in catalog[path.stem].get("pricing", []):
            assert set(item) <= TRANSLATABLE_PRICING_FIELDS


def test_spot_pricing_metadata_stays_out_of_catalogs() -> None:
    catalog = tomllib.loads((ROOT / "i18n" / "spots" / "en.toml").read_text())["spots"]
    for spot in catalog.values():
        for item in spot.get("pricing", []):
            assert "access_mode" not in item
            assert "payment_model" not in item

    for slug in ("aquatic-park", "jccsf", "ucsf-bakar"):
        frontmatter, _body = _markdown_frontmatter_and_body(ROOT / "content" / "spots" / f"{slug}.md")
        pricing = frontmatter["extra"]["pricing"]
        assert any("access_mode" in item and "payment_model" in item for item in pricing)


def test_pool_detail_never_renders_object_literal_for_closures(built_site: Path) -> None:
    # Balboa has closures in TOML; template used to render each as `{{ c }}`
    # which Tera prints as `[object]`. The reader must see the actual dates and
    # reasons.
    html = _read(built_site, "balboa-pool")
    assert "[object]" not in html
    assert "[object Object]" not in html
    assert "Juneteenth" in html
    assert "Independence Day" in html


def test_schedule_table_uses_current_schema_fields(built_site: Path) -> None:
    # `lanes` is not in the current schema; the column must go. Session type
    # must render as a human label, not the raw enum id. The weekly-grid render
    # uses uppercase program labels (e.g. "LAP SWIM"), so check visible text
    # case-insensitively. Raw enum ids live legitimately in the `data-schedule`
    # JSON attribute; the guard here targets the uppercase form that would
    # appear if the enum id leaked into visible text (CSS uppercases labels).
    html = _read(built_site, "balboa-pool")
    assert "<th>LANES</th>" not in html
    assert "FAMILY_SWIM" not in html
    assert "LAP_SWIM" not in html
    assert "SENIOR_SWIM" not in html
    # Human-readable labels present.
    assert "FAMILY SWIM" in html
    assert "LAP SWIM" in html


def test_weekly_grid_omits_days_without_drop_in_sessions(built_site: Path) -> None:
    html = _read(built_site, "balboa-pool")
    assert "data-day=tuesday" in html
    assert "data-day=saturday" in html
    assert "class=weekly-grid-dayhead data-day=monday" not in html
    assert "class=weekly-grid-dayhead data-day=sunday" not in html
    assert "style=--weekday-count:5" in html
    assert "NO DROP-IN HOURS MONDAY AND SUNDAY" in html


def test_open_water_item_list_sections_render(built_site: Path) -> None:
    # Hazards, clubs, and common distances share an `item_list` macro. Verify
    # each section renders with its heading, class, and list items.
    html = _read(built_site, "aquatic-park")
    assert "<h2>Hazards</h2>" in html
    assert "no lifeguards on duty" in html
    assert "<h2>Clubs</h2>" in html
    assert "South End Rowing Club" in html
    assert "<h2>Common distances</h2>" in html
    assert "1mi loop" in html


def test_localized_spot_pages_store_translated_markdown(built_site: Path) -> None:
    aquatic = (built_site / "es" / "spots" / "aquatic-park" / "index.html").read_text()
    assert "<title>Aquatic Park condiciones de aguas abiertas y acceso — Swim Francisco</title>" in aquatic
    assert "Natación en aguas abiertas en Aquatic Park, San Francisco: Cala resguardada" in aquatic
    assert "<p class=description>Cala resguardada con clubes de natación" in aquatic
    assert "La cala y la playa de Aquatic Park son públicas y gratuitas" in aquatic
    assert "Cala pública" in aquatic
    assert "sin salvavidas de turno" in aquatic
    assert "0,25 mi hasta el rompeolas" in aquatic
    assert "Aquatic Park es una cala resguardada" in aquatic
    assert "el agua es fría, hay mareas y no hay salvavidas" in aquatic
    assert "The Aquatic Park cove and beach are public and free" not in aquatic
    assert "no lifeguards on duty" not in aquatic

    aquatic_objects = _json_ld_objects(aquatic)
    aquatic_place = next(obj for obj in aquatic_objects if obj["@type"] == "Beach")
    assert aquatic_place["url"] == "https://swimfrancisco.com/es/spots/aquatic-park/"
    assert aquatic_place["inLanguage"] == "es"
    assert str(aquatic_place["description"]).startswith("Natación en aguas abiertas")

    baker = (built_site / "es" / "spots" / "baker-beach" / "index.html").read_text()
    assert "corrientes de resaca" in baker
    assert "large shore break" not in baker

    garfield = (built_site / "es" / "spots" / "garfield-pool" / "index.html").read_text()
    assert "<title>Garfield Pool horario de natación y acceso — Swim Francisco</title>" in garfield
    assert "Piscina cubierta en Garfield Square" in garfield
    assert "An indoor pool at Garfield Square" not in garfield

    mission = (built_site / "es" / "spots" / "mission-community-pool" / "index.html").read_text()
    assert "Capacitación del personal" in mission

    potrero = (built_site / "es" / "spots" / "24-hour-fitness-potrero" / "index.html").read_text()
    assert "piscina cubierta de carriles" in potrero
    assert "Consulta la página del club" in potrero
    assert "Gym pool access" not in potrero

    chinatown = (built_site / "es" / "spots" / "chinatown-ymca" / "index.html").read_text()
    assert "Horario de feriado de la instalación" in chinatown
    assert "AGUA SALADA" in chinatown
    assert "AGUA AGUA SALADA" not in chinatown
    assert "HOLIDAY FACILITY HOURS" not in chinatown

    city_sports = (built_site / "es" / "spots" / "city-sports-20th-ave" / "index.html").read_text()
    assert "MEMBRESÍA CUBIERTA" in city_sports
    assert "MEMBERSHIP INDOOR" not in city_sports

    jcc = (built_site / "es" / "spots" / "jccsf" / "index.html").read_text()
    assert "PRIVADA CUBIERTA" in jcc
    assert "PRIVATE INDOOR" not in jcc

    spanish_board = (built_site / "es" / "index.html").read_text()
    assert "Cala resguardada con clubes de natación" in spanish_board
    assert "MEMBRESÍA CUBIERTA" in spanish_board
    assert "Sheltered cove with swim clubs" not in spanish_board
    assert "MEMBERSHIP INDOOR" not in spanish_board

    filipino_bakar = html.unescape((built_site / "fil" / "spots" / "ucsf-bakar" / "index.html").read_text())
    assert "PRIBADONG PANLOOB/PANLABAS" in filipino_bakar
    assert "Kasama sa membership" in filipino_bakar
    assert "PRIVATE INDOOR/OUTDOOR" not in filipino_bakar

    vietnamese_potrero = (built_site / "vi" / "spots" / "24-hour-fitness-potrero" / "index.html").read_text()
    assert "Hội viên phòng gym" in vietnamese_potrero
    assert "Hỏi câu lạc bộ" in vietnamese_potrero
    assert "Gym member" not in vietnamese_potrero


def test_localized_domain_terms_are_not_left_literal() -> None:
    def collect_strings(value: object) -> list[str]:
        if isinstance(value, str):
            return [value]
        if isinstance(value, dict):
            out: list[str] = []
            for item in value.values():
                out.extend(collect_strings(item))
            return out
        if isinstance(value, list):
            out: list[str] = []
            for item in value:
                out.extend(collect_strings(item))
            return out
        return []

    glossary = tomllib.loads((ROOT / "docs" / "localization-glossary.toml").read_text())["locales"]
    translation_text_by_lang = {
        locale["code"]: "\n".join(
            str(value) for value in tomllib.loads((ROOT / "i18n" / "ui" / f"{locale['code']}.toml").read_text()).values()
        )
        for locale in _locales()
    }
    content_text_by_lang: dict[str, str] = {}
    localized_suffixes = tuple(f".{locale['code']}.md" for locale in _locales() if not locale.get("is_default"))
    for lang in glossary:
        localized_strings: list[str] = []
        if lang == "en":
            paths = [
                path
                for path in sorted((ROOT / "content").rglob("*.md"))
                if not path.name.endswith(localized_suffixes)
            ]
        else:
            paths = sorted((ROOT / "content").rglob(f"*.{lang}.md"))
        for path in paths:
            text = path.read_text()
            if text.startswith("+++"):
                frontmatter, _, body = text[3:].partition("+++")
                localized_strings.extend(collect_strings(tomllib.loads(frontmatter)))
                localized_strings.append(body)
            else:
                localized_strings.append(text)
        # A linked address is not translated.
        content_text_by_lang[lang] = re.sub(r"\]\(https?://[^)\s]+\)", "]", "\n".join(localized_strings))

    for lang, rules in glossary.items():
        haystack = f"{translation_text_by_lang[lang]}\n{content_text_by_lang[lang]}"
        for pattern in rules.get("banned", []):
            assert re.search(pattern, haystack, flags=re.I) is None, f"{lang} still contains {pattern}"
        for pattern in rules.get("required", []):
            assert re.search(pattern, haystack, flags=re.I), f"{lang} is missing {pattern}"


def _visit_groups() -> dict[tuple[str, str], dict[str, object]]:
    places = json.loads((ROOT / "data" / "visits.json").read_text())
    return {(place, name): group for place, groups in places.items() for name, group in groups.items()}


def _dollars(cents: int) -> str:
    return f"${cents // 100}" + (f".{cents % 100:02d}" if cents % 100 else "")


def test_club_hours_and_fees_come_from_the_daily_reading(built_site: Path) -> None:
    html = _read(built_site, "aquatic-park")
    clubs = html[html.index("<h2>Clubs</h2>"):html.index("<h2>Common distances</h2>")]
    groups = _visit_groups()
    for place in ("south-end", "dolphin-club"):
        if hours := groups.get((place, "hours")):
            for row in hours["open"]:
                days = " / ".join(day[:3].upper() for day in row["days"])
                assert f"{days} {row['from']}–{row['to']}" in clubs
        if fees := groups.get((place, "fees")):
            for row in fees["prices"]:
                assert _dollars(row["cents"]) in clubs
    shown = clubs.count("data-through=")
    assert shown == sum(place != "city-pools" for place, _ in groups)


def test_every_accepted_price_shape_names_who_pays_and_how(tmp_path: Path) -> None:
    _require_zola()
    shutil.copy(ROOT / "config.toml", tmp_path)
    for name in ("content", "templates", "i18n", "data"):
        shutil.copytree(ROOT / name, tmp_path / name)

    def panels(places: dict[str, object]) -> list[str]:
        (tmp_path / "data" / "visits.json").write_text(json.dumps(places))
        subprocess.run(["zola", "--root", str(tmp_path), "build", "--force", "--output-dir", str(tmp_path / "out")], check=True, capture_output=True)
        text = []
        for slug, start in (("rossi-pool", "<h2>Drop-in prices</h2>"), ("aquatic-park", "<h2>Clubs</h2>")):
            page = _read(tmp_path / "out", slug)
            section = page[page.index(start):]
            text.append(" ".join(html.unescape(re.sub(r"<[^>]+>", " ", section[:section.index("</section>")])).split()))
        return text

    def fees(*rows: tuple[str, int | None, int | None, str, int]) -> dict[str, object]:
        keys = ("who", "age_min", "age_max", "how", "cents")
        return {"fees": {"checked": "2027-07-01", "through": "2027-07-14", "prices": [dict(zip(keys, row)) for row in rows]}}

    tiered = fees(("adult", 18, 64, "cash_or_check", 1000), ("adult", 18, 64, "card", 1205), ("child", None, 17, "any", 200))
    pool, clubs = panels({"city-pools": tiered, "south-end": tiered})
    assert "Adult 18–64 $10 cash or check Adult 18–64 $12.05 credit card Child 0–17 $2" in pool
    assert "Adult 18–64 $10 cash or check · Adult 18–64 $12.05 credit card · Child 0–17 $2" in clubs
    pool, _ = panels({"city-pools": fees(("day_use", None, None, "any", 900))})
    assert "Day use $9" in pool
    # With nothing confirmed, no fact is left behind and the official links are.
    pool, clubs = panels({})
    assert "$" not in pool + clubs and "Passes and official prices" in pool and "Details" in clubs


def test_guides_have_the_same_parts_in_every_language(built_site: Path) -> None:
    def shape(guides: list[dict[str, str]]) -> list[tuple[object, ...]]:
        return [(guide["id"], len(re.findall(r"^### ", guide["body"], re.M)), len(re.findall(r"^- ", guide["body"], re.M)),
                 len(re.findall(r"\n\n", guide["body"].strip())), re.findall(r"\]\((https://[^)\s]+)\)", guide["body"])) for guide in guides]

    shapes = {}
    for path in sorted((ROOT / "i18n" / "spots").glob("*.toml")):
        guides = tomllib.loads(path.read_text())["spots"]["aquatic-park"]["guides"]
        shapes[path.stem] = shape(guides)
        prefix = "" if path.stem == "en" else f"{path.stem}/"
        page = (built_site / prefix / "spots" / "aquatic-park" / "index.html").read_text()
        assert page.count("guide-body") == len(guides) == 3
        for guide in guides:
            assert guide["title"] in html.unescape(page)
        assert "](https" not in page
    assert all(value == shapes["en"] for value in shapes.values()), shapes


def test_no_club_hours_or_fees_are_typed_by_hand() -> None:
    for path in sorted((ROOT / "i18n" / "spots").glob("*.toml")):
        spot = tomllib.loads(path.read_text())["spots"]["aquatic-park"]
        text = json.dumps(spot, ensure_ascii=False)
        assert not re.search(r"\$\s?\d|\d{1,2}:\d\d", text), path.name


def test_city_pools_show_the_drop_in_prices(built_site: Path) -> None:
    groups = _visit_groups()
    pages = [slug for slug, extra in _canonical_spot_extras().items() if extra.get("visit") == "city-pools"]
    assert len(pages) == 9
    for slug in pages:
        html = _read(built_site, slug)
        panel = html[html.index("<h2>Drop-in prices</h2>"):]
        panel = panel[:panel.index("</section>")]
        assert "https://recpark.sf.gov/482/Swimming-Pools" in panel
        fees = groups.get(("city-pools", "fees"))
        # A price can be followed by how to pay it.
        prices = re.findall(r"pricing-price[^>]*>(\$[\d.]+)", panel)
        assert sorted(prices) == sorted(_dollars(row["cents"]) for row in fees["prices"]) if fees else prices == []
    assert "Drop-in prices" not in _read(built_site, "jccsf")


def test_access_panel_renders_pricing_options(built_site: Path) -> None:
    html = _read(built_site, "aquatic-park")
    assert "<h2>Access</h2>" in html
    assert "Public cove" in html
    assert "clubhouses are separate" in html

    jcc = _read(built_site, "jccsf")
    assert 'class="cost-badge is-members">' in jcc
    assert "DAY PASS · $50" not in jcc
    assert "Fitness Center member" in jcc
    assert "Non-member / guest" in jcc


def test_open_water_empty_item_lists_are_suppressed(built_site: Path) -> None:
    # The macro must not render a section when its list is empty. Ocean Beach
    # has no clubs configured — the heading must be absent.
    html = _read(built_site, "ocean-beach")
    assert "<h2>Clubs</h2>" not in html


def test_closures_render_without_object_literal_across_all_pools(built_site: Path) -> None:
    # Defense in depth: no pool detail page should ever contain `[object]`.
    for slug_dir in (built_site / "spots").iterdir():
        if not slug_dir.is_dir():
            continue
        index = slug_dir / "index.html"
        if not index.exists():
            continue
        assert "[object]" not in index.read_text(), f"{slug_dir.name} rendered [object]"


def test_pool_meta_dates_render_in_human_format(built_site: Path) -> None:
    html = _read(built_site, "balboa-pool")
    match = re.search(
        r"SCHEDULE EFFECTIVE FROM [A-Z]{3} \d{1,2}, 2026 TO [A-Z]{3} \d{1,2}, 2026",
        html,
    )
    assert match is not None
    effective_copy = match.group(0)
    assert '"schedules":[' in html
    assert "SOURCE OFFICIAL SITE" in html
    assert "REVIEWED" not in html
    assert "PDF REVIEWED" not in html
    assert "LAST VERIFIED" not in html
    assert html.index(effective_copy) < html.index("SOURCE OFFICIAL SITE")


_EN_MONTH_LABELS = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
    "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
]


def _en_date_label(iso: str) -> str:
    _, month, day = (int(part) for part in iso.split("-"))
    return f"{_EN_MONTH_LABELS[month - 1]} {day}"


def _expected_static_banner_date_labels(schedules: list) -> list[str]:
    labels = []
    for schedule in schedules:
        effective_start = schedule.get("effective_start") or "0000-00-00"
        effective_end = schedule.get("effective_end") or "9999-12-31"
        for closure in schedule.get("closures") or []:
            if closure["end"] < effective_start or closure["start"] > effective_end:
                continue
            if closure["start"] == closure["end"]:
                label = _en_date_label(closure["start"])
            else:
                label = f"{_en_date_label(closure['start'])} – {_en_date_label(closure['end'])}"
            labels.append(label)
        for exception in schedule.get("access_exceptions") or []:
            if effective_start <= exception["date"] <= effective_end:
                labels.append(f"{_en_date_label(exception['date'])} {exception['start']}–{exception['end']}")
    return labels


def test_every_closure_notice_says_the_pool_is_closed(built_site: Path) -> None:
    """A bare "17:00–23:59 HOLIDAY HOURS" reads as open until midnight."""
    words = {
        locale["code"]: tomllib.loads((ROOT / "i18n" / "ui" / f"{locale['code']}.toml").read_text())
        for locale in _locales()
    }

    def expected(closure: dict, ui: dict) -> str:
        start, end = closure.get("start_time"), closure.get("end_time")
        if not start or not end or (start, end) == ("00:00", "23:59"):
            return ui["status_closed_window"]
        if end == "23:59":
            return ui["status_closed_from"].replace("%{time}", start)
        if start == "00:00":
            return ui["status_closed_until"].replace("%{time}", end)
        return f"{ui['status_closed_window']} {start}–{end}"

    for spot_md in sorted(p for p in (ROOT / "content" / "spots").glob("*.md") if len(p.suffixes) == 1 and not p.stem.startswith("_")):
        frontmatter, _ = _markdown_frontmatter_and_body(spot_md)
        closures = [
            closure
            for schedule in frontmatter.get("extra", {}).get("schedules") or []
            for closure in schedule.get("closures") or []
            if closure["end"] >= (schedule.get("effective_start") or "0000-00-00")
            and closure["start"] <= (schedule.get("effective_end") or "9999-12-31")
        ]
        for code, ui in words.items():
            prefix = "" if code == "en" else f"{code}/"
            page = built_site / f"{prefix}spots" / spot_md.stem / "index.html"
            rendered = re.findall(r'<span class="?closure-banner-hours"?>(.*?)</span>', page.read_text(), flags=re.S)
            for reason in re.findall(r'<span class="?closure-banner-reason"?>(.*?)</span>', page.read_text(), flags=re.S):
                assert reason.strip().lower() != ui["status_closed"].lower(), (code, spot_md.stem, "says closed twice")
            assert [" ".join(text.split()) for text in rendered] == [expected(c, ui) for c in closures], (code, spot_md.stem)


def test_closure_reasons_are_escaped_exactly_once(tmp_path: Path) -> None:
    """Publisher wording must not become markup, or show entity codes."""
    _require_zola()
    site = tmp_path / "site"
    for name in ("content", "templates", "data", "static", "i18n"):
        shutil.copytree(ROOT / name, site / name)
    shutil.copy(ROOT / "config.toml", site)
    spot = site / "content" / "spots" / "sava-pool.md"
    front, body = spot.read_text().split("+++\n", 2)[1:]
    front = re.sub(r"\[\[extra\.schedules.*", "", front, flags=re.S) + """[[extra.schedules]]
effective_start = "2026-06-01"
effective_end = "2026-08-01"

[[extra.schedules.closures]]
start = "2026-07-04"
end = "2026-07-04"
reason = "Repairs (4/7) & <b>paint</b>"
"""
    spot.write_text(f"+++\n{front}+++\n{body}")
    built = subprocess.run(["zola", "build", "--output-dir", str(tmp_path / "out")], cwd=site, capture_output=True, text=True)
    assert built.returncode == 0, built.stderr
    page = (tmp_path / "out" / "spots" / "sava-pool" / "index.html").read_text()
    reasons = re.findall(r'<span class="?closure-banner-reason"?>(.*?)</span>', page, flags=re.S)
    assert [html.unescape(reason.strip()) for reason in reasons] == ["Repairs (4/7) & <b>paint</b>"]
    assert "<b>" not in reasons[0]


def test_board_water_cells_render_in_every_locale(built_site: Path) -> None:
    """Locale-neutral spot labels (e.g. "80–82°F") must render verbatim in
    non-default locales; the spot_label macro used to fall back to the raw
    label only for English, blanking water temps on every other locale."""
    for locale in _locales():
        code = str(locale["code"])
        board = built_site / ("index.html" if locale.get("is_default") else f"{code}/index.html")
        html_text = board.read_text()
        cells = re.findall(r"<td data-cell=water>(.*?)<td", html_text, flags=re.S)
        assert cells, f"{code}: no water cells found"
        empty = sum(1 for cell in cells if not cell.strip())
        assert empty == 0, f"{code}: {empty}/{len(cells)} water cells empty"


def test_expected_static_banner_labels_keep_every_window_scoped_notice() -> None:
    """Static notice selection depends only on its owning schedule window."""
    schedules = [
        {
            "effective_start": "2026-03-17",
            "effective_end": "2026-06-06",
            "closures": [{"start": "2026-06-19", "end": "2026-06-19", "reason": "Holiday Closure", "reason_code": "holiday"}],
        },
        {
            "effective_start": "2026-06-09",
            "effective_end": "2026-08-10",
            "closures": [{"start": "2026-07-04", "end": "2026-07-04", "reason": "Independence Day", "reason_code": "holiday"}],
        },
    ]
    assert _expected_static_banner_date_labels(schedules) == ["JUL 4"]


def test_static_closure_banners_include_every_window_without_build_date_filter(built_site: Path) -> None:
    """Every applicable notice ships in ordinary, visible HTML."""
    for spot_md in sorted((ROOT / "content" / "spots").glob("*.md")):
        if len(spot_md.suffixes) != 1 or spot_md.stem.startswith("_"):
            continue
        page = built_site / "spots" / spot_md.stem / "index.html"
        if not page.exists():
            continue
        frontmatter, _ = _markdown_frontmatter_and_body(spot_md)
        schedules = frontmatter.get("extra", {}).get("schedules") or []
        expected = _expected_static_banner_date_labels(schedules)
        rendered_html = page.read_text()
        rendered = [
            " ".join(label.split())
            for attributes, label in re.findall(
                r'<div\b([^>]*\bdata-notice-start\b[^>]*)>\s*<span class="?closure-banner-date"?>(.*?)</span>',
                rendered_html,
                flags=re.S,
            )
        ]
        assert sorted(rendered) == sorted(expected), spot_md.stem
        assert all(not re.search(r"\shidden(?:\s|=|$)", attrs) for attrs, _ in re.findall(
            r'<div\b([^>]*\bdata-notice-start\b[^>]*)>(.*?)</div>', rendered_html, flags=re.S
        )), spot_md.stem


@pytest.mark.parametrize("slug", ["balboa-pool", "north-beach-pool"])
def test_every_schedule_window_renders_as_open_dated_html(built_site: Path, slug: str) -> None:
    frontmatter, _ = _markdown_frontmatter_and_body(ROOT / "content" / "spots" / f"{slug}.md")
    extra = frontmatter["extra"]
    schedules = extra.get("schedules") or []
    rendered_html = _read(built_site, slug)
    month_short = {
        "01": "JAN", "02": "FEB", "03": "MAR", "04": "APR",
        "05": "MAY", "06": "JUN", "07": "JUL", "08": "AUG",
        "09": "SEP", "10": "OCT", "11": "NOV", "12": "DEC",
    }

    def _fmt(iso: str) -> str:
        year, month, day = iso.split("-")
        return f"{month_short[month]} {int(day)}, {year}"

    assert "<template data-schedule-window-template" not in rendered_html
    rendered_keys = re.findall(r'<section class=schedule-window data-schedule-window="?([^" >]*)"?>', rendered_html)
    expected_keys = [f"{schedule.get('effective_start', '')}/{schedule.get('effective_end', '')}" for schedule in schedules]
    assert rendered_keys == expected_keys
    for schedule in schedules:
        expected = f"SCHEDULE EFFECTIVE FROM {_fmt(schedule['effective_start'])}"
        if schedule.get("effective_end"):
            expected += f" TO {_fmt(schedule['effective_end'])}"
        assert expected in rendered_html


def test_pool_schedule_template_has_no_build_clock_dependency() -> None:
    template = (ROOT / "templates" / "spots" / "page.html").read_text()
    assert "now(" not in template
    assert "1209600" not in template


def test_temporary_closure_page_does_not_render_not_verified_fallback(built_site: Path) -> None:
    html = _read(built_site, "sava-pool")
    assert "Closed for repairs; anticipated reopening summer 2026" in html
    assert "<p class=fallback>Schedule not yet verified." not in html


def test_homepage_omits_trust_column(built_site: Path) -> None:
    html = (built_site / "index.html").read_text()
    assert "<th>TRUST" not in html
    assert "trust-cell" not in html
    assert "REVIEWED AGAINST SF REC & PARK PDF" not in html
    assert "NO REVIEWED DROP-IN SCHEDULE YET" not in html
    assert "NOAA/NDBC CONDITIONS UPDATED HOURLY" not in html


def test_homepage_renders_bulletin_redesign_shell(built_site: Path) -> None:
    html = (built_site / "index.html").read_text()
    bulletin = json.loads((ROOT / "data" / "bulletin.json").read_text())
    assert "class=bulletin-hero" in html
    assert "<span class=red>SWIM</span> <span>SAN</span> <span class=teal>FRANCISCO.</span>" in html
    assert "class=bulletin-strip" in html
    assert f"No. {bulletin['label']} · Live bulletin · right now" in html
    assert f"BULLETIN {bulletin['label']}" in html
    assert "data-open-count" in html
    assert "data-conditions-updated" in html
    assert "data-sun-range" not in html


def test_bulletin_strip_emits_water_body_slug_lists(built_site: Path) -> None:
    # conditions.js derives the bay/ocean grouping from these attributes;
    # they come from open-water frontmatter (water_body) via the bulletin
    # macro, so a new open-water spot joins the strip without a JS change.
    for html_path in (built_site / "index.html", built_site / "spots" / "aquatic-park" / "index.html"):
        strips = [attrs for _, attrs in _tags(html_path.read_text()) if "bulletin-strip" in attrs.get("class", "").split()]
        assert len(strips) == 1
        assert set(strips[0]["data-bay-slugs"].split()) == {"aquatic-park", "crissy-field"}
        assert set(strips[0]["data-ocean-slugs"].split()) == {"ocean-beach", "baker-beach", "china-beach"}


def test_bulletin_number_matches_published_pool_schedules(tmp_path: Path) -> None:
    if shutil.which("node") is None:
        pytest.skip("node binary not available")

    committed = (ROOT / "data" / "bulletin.json").read_text()
    bulletin = json.loads(committed)
    canonical_pools = sorted(
        path
        for path in (ROOT / "content" / "spots").glob("*.md")
        if path.name != "_index.md" and "." not in path.stem
    )
    pool_count = 0
    for path in canonical_pools:
        front = tomllib.loads(path.read_text().split("+++\n", 2)[1])
        extra = front.get("extra", {})
        if extra.get("type") == "pool" or "schedules" in extra:
            pool_count += 1
    assert bulletin["pool_count"] == pool_count
    assert "released_schedule_fingerprint" not in bulletin
    assert "agent_fingerprint" not in bulletin
    assert bulletin["label"] == f"{bulletin['number']:02d}"

    shutil.copytree(ROOT / "content" / "spots", tmp_path / "content" / "spots")
    (tmp_path / "data").mkdir(parents=True)
    (tmp_path / "data" / "bulletin.json").write_text(committed)
    result = subprocess.run(
        ["node", str(ROOT / "scripts" / "generate-bulletin.mjs")],
        cwd=tmp_path,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "data" / "bulletin.json").read_text() == committed


def test_bulletin_generator_bumps_number_when_published_schedules_change(tmp_path: Path) -> None:
    if shutil.which("node") is None:
        pytest.skip("node binary not available")

    (tmp_path / "data").mkdir(parents=True)
    spots = tmp_path / "content" / "spots"
    spots.mkdir(parents=True)
    balboa = spots / "balboa-pool.md"
    balboa.write_text('+++\nslug = "balboa-pool"\n[extra]\ntype = "pool"\nschedules = [{effective_end = "2026-06-01"}]\n+++\n')

    script = ROOT / "scripts" / "generate-bulletin.mjs"

    def run_generator(*args: str) -> dict[str, object]:
        result = subprocess.run(
            ["node", str(script), *args],
            cwd=tmp_path,
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stderr
        return json.loads((tmp_path / "data" / "bulletin.json").read_text())

    assert run_generator()["label"] == "00"
    assert run_generator()["label"] == "00"

    balboa.write_text('+++\nslug = "balboa-pool"\n[extra]\ntype = "pool"\nschedules = [{effective_end = "2026-07-01"}]\n+++\n')
    assert run_generator()["label"] == "01"
    assert run_generator()["label"] == "01"

    coffman = spots / "coffman-pool.md"
    coffman.write_text('+++\nslug = "coffman-pool"\n[extra]\ntype = "pool"\nschedules = [{effective_end = "2026-08-01"}]\n+++\n')
    assert run_generator()["label"] == "02"
    assert run_generator()["label"] == "02"


def test_homepage_preserves_redesign_dom_contract(built_site: Path) -> None:
    html = (built_site / "index.html").read_text()
    tags = _tags(html)
    assert "OPEN NEXT" in html
    assert ">PRIVATE</button>" in html
    assert "OPEN FIRST" not in html
    # board.js hides every row whose access_mode isn't "public" until the
    # PRIVATE toggle opts in; the rows must carry the attribute it reads.
    access_modes = {attrs.get("data-access-mode") for tag, attrs in tags if tag == "tr"}
    assert {"membership", "public"} <= access_modes
    controls_start = html.index("class=board-controls")
    menu_start = html.index("class=horizon-menu", controls_start)
    assert "data-horizon-menu" not in html[controls_start:menu_start]
    filter_group = next(attrs for _, attrs in tags if "filters" in attrs.get("class", "").split())
    assert filter_group["aria-label"] == "Filters"
    assert filter_group["role"] == "group"
    cells = [attrs["data-cell"] for _, attrs in tags if "data-cell" in attrs]
    assert cells[:5] == ["spot", "status", "next", "water", "locale"]


def test_map_page_keeps_board_hidden_and_map_visible(built_site: Path) -> None:
    tags = _tags((built_site / "map" / "index.html").read_text())
    body = next(attrs for tag, attrs in tags if tag == "body")
    assert "map-page" in body["class"].split()
    board = next(attrs for tag, attrs in tags if tag == "table" and "board" in attrs.get("class", "").split())
    assert "hidden" in board
    map_view = next(attrs for _, attrs in tags if attrs.get("id") == "map-view")
    assert "hidden" not in map_view
    modules = [attrs["src"] for tag, attrs in tags if tag == "script" and attrs.get("type") == "module"]
    assert modules == ["https://swimfrancisco.com/js/app.js"]


def test_homepage_renders_cost_badges_without_hardcoded_price(built_site: Path) -> None:
    html = (built_site / "index.html").read_text()
    assert 'class="cost-badge is-beach">BEACH</span>' in html
    assert 'class="cost-badge is-public">PUBLIC</span>' in html
    assert 'class="cost-badge is-public">$7</span>' not in html


def test_board_uses_water_column_as_the_only_temperature_surface(built_site: Path) -> None:
    html = (built_site / "index.html").read_text()
    assert "INDOOR · 80–82°F" not in html
    assert "OUTDOOR · 80–82°F" not in html
    assert "THERAPEUTIC INDOOR · 92°F" not in html
    assert "data-cell=water>80–82°F" in html
    assert "data-cell=water>92°F" in html

    css = (built_site / "main.css").read_text()
    assert 'tr[data-type="open_water"] [data-cell="water"]' not in css
    assert 'tr.is-open [data-cell="water"]' not in css


def test_spot_detail_uses_print_header_and_preserves_long_titles(built_site: Path) -> None:
    html = _read(built_site, "martin-luther-king-jr-pool")
    assert "class=spot-detail-head" in html
    assert "MARTIN LUTHER KING JR. <span class=accent>POOL.</span>" in html
    assert "class=bulletin-strip" in html
    assert "OFFICIAL PAGE" in html
    assert "DIRECTIONS" in html
    assert 'class="cost-badge is-public">PUBLIC</span>' in html


def test_footer_renders_sources_and_credit(built_site: Path) -> None:
    html = (built_site / "index.html").read_text()
    assert "Pool hours from SF Rec & Park · Open-water from NOAA + NDBC" not in html
    assert "site-footer-sources" not in html
    assert "Made in San Francisco by" in html
    assert "/how-it-works/" not in html


def test_homepage_renders_search_metadata_and_website_json_ld(built_site: Path) -> None:
    html_text = (built_site / "index.html").read_text()
    assert "<link href=https://swimfrancisco.com/ rel=canonical>" in html_text
    assert "<meta content=en_US property=og:locale>" in html_text
    _assert_hreflang_cluster(html_text, "/")
    assert "Find where to swim right now in San Francisco: lap swim, family swim" in html_text
    assert 'property=og:title' in html_text

    objects = _json_ld_objects(html_text)
    website = next(obj for obj in objects if obj["@type"] == "WebSite")
    assert website["name"] == "Swim Francisco"
    assert website["url"] == "https://swimfrancisco.com"
    assert "lap swim" in website["description"]


def test_map_page_has_distinct_canonical_and_description(built_site: Path) -> None:
    html_text = (built_site / "map" / "index.html").read_text()
    assert "<title>San Francisco swim map — Swim Francisco</title>" in html_text
    assert "<link href=https://swimfrancisco.com/map/ rel=canonical>" in html_text
    _assert_hreflang_cluster(html_text, "/map/")
    assert "Map of San Francisco pools, beaches, and open-water swim spots" in html_text
    assert not _json_ld_objects(html_text)


def test_localized_pages_render_hreflang_and_open_graph_locale(built_site: Path) -> None:
    spanish = (built_site / "es" / "spots" / "aquatic-park" / "index.html").read_text()
    assert "<html lang=es>" in spanish
    assert "<meta content=es_US property=og:locale>" in spanish
    assert "<meta content=zh_HK property=og:locale:alternate>" in spanish
    assert "<meta content=es_US property=og:locale:alternate>" not in spanish
    _assert_hreflang_cluster(spanish, "/spots/aquatic-park/")

    chinese = (built_site / "zh-Hant" / "index.html").read_text()
    assert "<html lang=zh-Hant>" in chinese
    assert "<meta content=zh_HK property=og:locale>" in chinese
    assert "<meta content=zh_HK property=og:locale:alternate>" not in chinese
    _assert_hreflang_cluster(chinese, "/")


def test_spot_pages_render_valid_place_and_breadcrumb_json_ld(built_site: Path) -> None:
    aquatic = _read(built_site, "aquatic-park")
    assert "<title>Aquatic Park open-water conditions and access — Swim Francisco</title>" in aquatic
    assert "<link href=https://swimfrancisco.com/spots/aquatic-park/ rel=canonical>" in aquatic
    assert "Aquatic Park open-water swimming in San Francisco" in aquatic

    aquatic_objects = _json_ld_objects(aquatic)
    place = next(obj for obj in aquatic_objects if obj["@type"] == "Beach")
    assert place["name"] == "Aquatic Park"
    assert place["url"] == "https://swimfrancisco.com/spots/aquatic-park/"
    assert place["inLanguage"] == "en"
    assert place["isAccessibleForFree"] is True
    assert place["geo"] == {
        "@type": "GeoCoordinates",
        "latitude": 37.8063,
        "longitude": -122.4223,
    }

    breadcrumb = next(obj for obj in aquatic_objects if obj["@type"] == "BreadcrumbList")
    assert breadcrumb["inLanguage"] == "en"
    assert [item["name"] for item in breadcrumb["itemListElement"]] == [
        "Swim Francisco",
        "Aquatic Park",
    ]

    garfield = _read(built_site, "garfield-pool")
    assert "Garfield Pool swim schedule and access — Swim Francisco" in garfield
    pool_objects = _json_ld_objects(garfield)
    pool = next(obj for obj in pool_objects if obj["@type"] == "SportsActivityLocation")
    assert pool["name"] == "Garfield Pool"
    assert pool["isAccessibleForFree"] is False


def test_robots_and_sitemap_are_search_console_ready(built_site: Path) -> None:
    robots = (built_site / "robots.txt").read_text()
    for user_agent in [
        "OAI-SearchBot",
        "ChatGPT-User",
        "GPTBot",
        "PerplexityBot",
        "Perplexity-User",
        "Claude-SearchBot",
        "Claude-User",
        "ClaudeBot",
        "Google-Extended",
        "Bingbot",
        "*",
    ]:
        assert f"User-agent: {user_agent}\nAllow: /" in robots
    assert "Sitemap: https://swimfrancisco.com/sitemap.xml" in robots

    sitemap = (built_site / "sitemap.xml").read_text()
    assert 'xmlns:xhtml="http://www.w3.org/1999/xhtml"' in sitemap
    assert "<loc>https://swimfrancisco.com/</loc>" in sitemap
    assert "<loc>https://swimfrancisco.com/map/</loc>" in sitemap
    assert "<loc>https://swimfrancisco.com/spots/aquatic-park/</loc>" in sitemap
    for canonical_path in ("/", "/spots/aquatic-park/"):
        for locale in _locales():
            code = str(locale["code"])
            path = _localized_url_path(locale, canonical_path)
            assert (
                f'<xhtml:link rel="alternate" hreflang="{code}" href="https://swimfrancisco.com{path}" />'
                in sitemap
            )
        assert (
            f'<xhtml:link rel="alternate" hreflang="x-default" href="https://swimfrancisco.com{canonical_path}" />'
            in sitemap
        )


def test_llms_txt_points_agents_at_canonical_swim_pages(built_site: Path) -> None:
    llms = (built_site / "llms.txt").read_text()
    assert "# Swim Francisco" in llms
    assert "https://swimfrancisco.com/" in llms
    assert "https://swimfrancisco.com/map/" in llms
    assert "https://swimfrancisco.com/sitemap.xml" in llms
    assert "https://swimfrancisco.com/spots/aquatic-park/" in llms
    assert "https://swimfrancisco.com/spots/garfield-pool/" in llms


def test_access_exceptions_only_window_omits_unverified_fallback(tmp_path: Path) -> None:
    _require_zola()
    site = tmp_path / "site"
    site.mkdir()
    shutil.copy(ROOT / "config.toml", site / "config.toml")
    shutil.copytree(ROOT / "templates", site / "templates")
    shutil.copytree(ROOT / "data", site / "data")
    shutil.copytree(ROOT / "static", site / "static")
    (site / "i18n").mkdir()
    shutil.copy(ROOT / "i18n" / "locales.toml", site / "i18n" / "locales.toml")
    shutil.copytree(ROOT / "content", site / "content")
    (site / "content" / "spots" / "balboa-pool.md").write_text(
        '+++\n'
        'title = "Balboa Pool"\n'
        'slug = "balboa-pool"\n'
        '[extra]\n'
        'type = "pool"\n'
        'subtype = "indoor"\n'
        'address = "1 Pool Way"\n'
        'locale_label = "SF"\n'
        'lat = 37.77\n'
        'lng = -122.42\n'
        'website = "https://example.org/pool"\n'
        'access_mode = "public"\n'
        'payment_model = "session"\n'
        '[[extra.schedules]]\n'
        'effective_start = "2027-01-11"\n'
        'effective_end = "2027-01-13"\n'
        'schedule_basis = "pool_hours"\n'
        'sessions = []\n'
        'closures = []\n'
        '[[extra.schedules.access_exceptions]]\n'
        'date = "2027-01-12"\n'
        'start = "08:00"\n'
        'end = "14:00"\n'
        'label = "Pool hours"\n'
        'reason = "Access hours change"\n'
        'reason_code = "access_change"\n'
        '+++\n'
    )
    out = tmp_path / "public"
    result = subprocess.run(["zola", "build", "--output-dir", str(out), "--force"], cwd=site, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    rendered = (out / "spots" / "balboa-pool" / "index.html").read_text()
    assert "08:00–14:00" in rendered
    assert "Schedule not yet verified." not in rendered
