from __future__ import annotations

import hashlib
import json
import re
from datetime import date, datetime, timedelta
from html import unescape
from html.parser import HTMLParser

from ..._time import pacific_today
from ...models import DAY_ORDER
from ..errors import DirectSourceError
from ..html_facts import HtmlClosureReviewRequired
from ..parsing import (
    _access_hour,
    _expand_days,
    _html_text,
    _parse_hours_range,
    _payload,
    _require_text,
)


def _extract_24_hour_fitness(html: str) -> dict:
    text = _html_text(html)
    if "temporarily closed for renovation" in text.lower():
        match = re.search(r"welcome you back on\s+(\d{2})/(\d{2})/(\d{4})", text, flags=re.IGNORECASE)
        closures: list[dict] = []
        if match:
            month, day, year = match.groups()
            reopen = date(int(year), int(month), int(day))
            end = reopen - timedelta(days=1)
            closures.append({
                "start": pacific_today().isoformat(),
                "end": end.isoformat(),
                "reason": "Temporarily closed for renovation",
            })
        return _payload("temporarily_closed", [], closures=closures)
    _require_text(text, "Gym Hours")
    access_hours: list[dict] = []
    for days_text, hours_text in re.findall(
        r'<span class="ih-days">([^<]+)</span>\s*<span class="ih-hours">([^<]+)</span>',
        html,
        flags=re.IGNORECASE,
    ):
        start, end = _parse_hours_range(unescape(hours_text))
        for day in _expand_days(days_text):
            access_hours.append(_access_hour(day, start, end, "Gym hours", f"{days_text}: {hours_text}"))
    if not access_hours:
        raise DirectSourceError("24 Hour Fitness page did not expose gym hours.")
    return _payload("facility_hours", [], access_hours=access_hours)


# Exact complete inline script body in the pinned 2026-10-30-bdecb5882d8b
# capture. It derives Open today from the hidden week, not the holiday notice.
# No whitespace normalization: the script includes a literal U+200D regexp.
_GATEWAY_UPDATER_SHA256 = '741916b9e3678c3a0d6071a823a9d8d4d727b854beda04ec37da5119c63901d4'
_GATEWAY_ROLES = ('data-club-hero', 'data-club-hours', 'data-club-today')
_GATEWAY_ROLE_REFERENCE = re.compile(r'\bdata-club-(?:hero|hours|today)(?![-\w])', re.I)


class _GatewayWidgetInventory(HTMLParser):
    """Only the roles, ancestry, and scripts needed for this one contract."""

    _VOID = frozenset('area base br col embed hr img input link meta param source track wbr'.split())

    def __init__(self, html: str):
        super().__init__(convert_charrefs=False)
        self.html = html
        self.line_starts = [0, *(match.end() for match in re.finditer('\n', html))]
        self.stack = []
        self.roles = {name: [] for name in _GATEWAY_ROLES}
        self.scripts = []
        self.malformed = False
        self.feed(html)
        self.close()

    def _offset(self) -> int:
        line, column = self.getpos()
        return self.line_starts[line - 1] + column

    def handle_starttag(self, tag, attrs):
        start = self._offset()
        parent = self.stack[-1] if self.stack else {}
        attributes = dict(attrs)
        node = {'tag': tag, 'start': start, 'end': None, 'attrs': tuple(attrs), 'text': [],
                'hero': start if any(name == 'data-club-hero' for name, _ in attrs) else parent.get('hero'),
                'card': start if 'club_hero_card_item' in (attributes.get('class') or '').split() else parent.get('card'),
                'inert': tag in {'template', 'noscript'} or parent.get('inert', False),
                'foreign': tag in {'svg', 'math'} or parent.get('foreign', False),
                'ambiguous': len(attrs) != len(attributes) or parent.get('ambiguous', False)}
        # Preserve duplicate attributes; a dict alone loses browser ambiguity.
        for name, _ in attrs:
            if name in self.roles:
                self.roles[name].append(node)
        if tag == 'script':
            self.scripts.append(node)
        if tag not in self._VOID:
            self.stack.append(node)

    def handle_endtag(self, tag):
        index = next((i for i in range(len(self.stack) - 1, -1, -1) if self.stack[i]['tag'] == tag), None)
        if index is None:
            self.malformed = True
            return
        self.malformed |= index != len(self.stack) - 1
        end = self.html.find('>', self._offset()) + 1
        for node in self.stack[index:]:
            node['end'] = end
        del self.stack[index:]

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self._VOID:
            # HTML self-closing non-void elements need browser repair. SVG does not.
            self.malformed |= not self.stack[-1]['foreign']
            self.handle_endtag(tag)

    def handle_data(self, data):
        if self.stack and self.stack[-1]['tag'] == 'script':
            self.stack[-1]['text'].append(data)


def _gateway_derived_summary(html: str, blocks, summaries) -> bool:
    inventory = _GatewayWidgetInventory(html)
    scripts = [node for node in inventory.scripts
               if _GATEWAY_ROLE_REFERENCE.search(''.join(node['text']))
               or any(_GATEWAY_ROLE_REFERENCE.search(value or '') for _, value in node['attrs'])]
    if not inventory.roles['data-club-hero'] and not scripts:
        return False  # Legacy standalone summary: retain the observed-day comparison.

    def unsupported():
        _club_hold('Unsupported Gateway derived-hours widget', 'Hero, weekly source, summary, or updater contract changed')

    if (inventory.malformed or inventory.stack or len(scripts) != 1
            or any(len(nodes) != 1 for nodes in inventory.roles.values())
            or len(blocks) != 2 or len(summaries) != 1):
        unsupported()
    hero, source, target = (inventory.roles[name][0] for name in _GATEWAY_ROLES)
    script = scripts[0]
    if any(node['inert'] or node['foreign'] or node['ambiguous'] for node in (hero, source, target, script)):
        unsupported()
    if (hero['tag'] != 'section' or source['hero'] != hero['start'] or target['hero'] != hero['start']
            or source['card'] is None or source['card'] != target['card']
            or not hero['start'] < source['card'] < min(source['start'], target['start'])
            or dict(source['attrs']).get('aria-hidden') != 'true'
            or not any(match.start() == source['start'] and match.end() == source['end']
                       and 'club_hero_hours' in match[0] for match in blocks)
            or target['start'] != summaries[0].start() or target['end'] != summaries[0].end()
            or '<' in summaries[0][1]):
        unsupported()
    if (script['attrs'] or script['start'] < hero['end']
            or hashlib.sha256(''.join(script['text']).encode()).hexdigest() != _GATEWAY_UPDATER_SHA256):
        unsupported()
    return True


def _extract_bayclub_gateway(html: str, *, observed_on: date | None = None) -> dict:
    observed_on = observed_on or pacific_today()
    text = _html_text(html)
    for identity in ('Bay Club Gateway', '370 Drumm Street', 'two heated pools'):
        _require_text(text, identity)
    if len(re.findall(r'<h1\b[^>]*>(?:The )?Gateway</h1>', html, re.I)) != 1:
        raise DirectSourceError('Missing or duplicate Gateway club identity')
    blocks = list(re.finditer(r'<div\b[^>]*class="(?:club_hours_info|club_hero_hours) w-richtext"[^>]*>(.*?)</div>', html, re.I | re.S))
    notices = list(re.finditer(r'<div\b[^>]*class="text16regular-main orange[^"]*"[^>]*>(.*?)</div>', html, re.I | re.S))
    if not 1 <= len(blocks) <= 2 or len(notices) != 1:
        raise DirectSourceError('Missing or duplicate Gateway hours or notice section')
    if sum('class="club_hours_info ' in match[0] for match in blocks) != 1:
        raise DirectSourceError('Missing or duplicate Gateway hours or notice section')
    weeks = []
    for block in blocks:
        rows = []
        for paragraph in re.findall(r'<p\b[^>]*>(.*?)</p>', block[1], re.I | re.S):
            row = re.fullmatch(r'(Sun|Mon|Tue|Wed|Thu|Fri|Sat):\s*(.+)', _html_text(paragraph).replace('\u200d', '').strip(), re.I)
            if not row:
                raise DirectSourceError('Unsupported Gateway weekly hours row')
            rows.append(row.groups())
        if _html_text(re.sub(r'<p\b[^>]*>.*?</p>', '', block[1], flags=re.I | re.S)):
            raise DirectSourceError('Unaccounted Gateway hours content')
        weeks.append(_club_week(rows))
    access = weeks[0]
    if any(_club_identity(week) != _club_identity(access) for week in weeks[1:]):
        raise DirectSourceError('Gateway repeated weekly hours disagree')
    exceptions, closures = [], []
    notice = notices[0].group(1).strip()
    if re.fullmatch(r'(?:<p>.*?</p>\s*)+', notice, re.S):
        rows = re.findall(r'<p>(.*?)</p>', notice, re.S)
    else:
        rows = [notice] if notice else []
    seen = set()
    for row in rows:
        match = re.fullmatch(r"([A-Za-z '’]+) \((Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([A-Z][a-z]{2}) (\d{1,2})\): (.+)", _html_text(row))
        if not match or re.search(r'<(?!/?(?:p|strong|br)\b)[^>]+>', notice, re.I):
            _club_hold('Unsupported Gateway holiday notice', _html_text(notice) or 'Club-notice media')
        reason, weekday, month, day, hours = match.groups()
        reason = reason.replace('’', "'")
        if reason not in {'Thanksgiving Day', 'Christmas Day', 'Christmas Eve', "New Year's Day", "New Year's Eve"}:
            _club_hold('Unsupported Gateway holiday reason', _html_text(notice))
        try:
            month_number = datetime.strptime(month, '%b').month
            candidates = [date(year, month_number, int(day)) for year in range(observed_on.year - 1, observed_on.year + 2)]
            holiday = min(candidates, key=lambda value: abs((value - observed_on).days))
        except ValueError as error:
            raise DirectSourceError('Invalid Gateway holiday date') from error
        if holiday.strftime('%a') != weekday:
            raise DirectSourceError('Gateway holiday weekday conflicts with date')
        _add_club_holiday(holiday, reason, hours, access, observed_on, seen, exceptions, closures)
    summaries = list(re.finditer(r'<p\b[^>]*data-club-today=""[^>]*>(.*?)</p>', html, re.I | re.S))
    if len(summaries) > 1:
        raise DirectSourceError('Duplicate Gateway daily summary')
    derived = _gateway_derived_summary(html, blocks, summaries)
    if summaries:
        printed_text = _html_text(summaries[0][1])
        try:
            printed = _club_range(printed_text)
        except DirectSourceError:
            if not derived:
                raise
            _club_hold('Unsupported Gateway derived daily summary', printed_text)
        if not derived and printed != _club_hours_on(access, observed_on, exceptions, closures):
            _club_hold('Gateway daily summary disagrees with weekly or holiday hours', printed_text)
    remainder = html
    for match in sorted([*blocks, notices[0], *summaries], key=lambda match: match.start(), reverse=True):
        remainder = remainder[:match.start()] + remainder[match.end():]
    template = re.search(r'<div class="details_info_cancelled"><div>CANCELLED</div>(.*?)</div></div><div class="div_flex-down x-left">', remainder, re.S)
    if template and _html_text(template.group(0)) == 'CANCELLED Location: placeholder Instructor: placeholder':
        remainder = remainder[:template.start()] + remainder[template.end():]
    if re.search(r'\b(?:closed|closure|closes|reopen|unavailable|maintenance|cancelled|canceled|special hours|holiday hours)\b', _html_text(remainder), re.I):
        _club_hold('Unaccounted Gateway closure or special-hours notice', _html_text(remainder))
    for kind in ('classes', 'events'):
        remainder = re.sub(r'<div id="' + kind + r'-template"[^>]*>.*?<a href="#" class="button clubs_' + kind + r' w-button">Learn More</a></div>', '', remainder, flags=re.S)
    _check_remaining_club_notices(remainder)
    return _payload('facility_hours', [], access_hours=access, access_exceptions=exceptions, closures=closures)


def _add_club_holiday(day, reason, hours, week, observed, seen, exceptions, closures):
    if day in seen:
        raise DirectSourceError('Duplicate holiday hours')
    seen.add(day)
    if hours.lower() == 'closed':
        if observed <= day < observed + timedelta(days=14):
            closures.append({'start': day.isoformat(), 'end': day.isoformat(),
                             'reason': reason, 'reason_code': 'holiday_closure'})
        return
    exception = _club_access_exception(day, *_club_range(hours), reason, week, observed)
    if exception:
        exceptions.append(exception)


def _club_access_exception(holiday: date, start: str, end: str, reason: str,
                           week: list[dict], observed: date) -> dict | None:
    regular = next(row for row in week if row['day'] == DAY_ORDER[holiday.weekday()])
    if not regular['start'] <= start < end <= regular['end']:
        raise DirectSourceError('Holiday access hours extend beyond regular club hours')
    if not observed <= holiday < observed + timedelta(days=14):
        return None
    return {'date': holiday.isoformat(), 'start': start, 'end': end, 'label': 'Club hours',
            'reason': reason, 'reason_code': 'holiday_hours', 'evidence': f'{holiday.isoformat()}: {start}–{end}; {reason}'}


def _club_range(text: str) -> tuple[str, str]:
    match = re.fullmatch(r'(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*[-–—]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)', text, re.I)
    if not match or any(not 1 <= int(match[index]) <= 12 for index in (1, 4)) or any(int(match[index] or 0) > 59 for index in (2, 5)):
        raise DirectSourceError('Unsupported or invalid printed club hours range')
    start, end = _parse_hours_range(text.replace('—', '-'))
    if start >= end:
        raise DirectSourceError('Unsupported overnight club hours range')
    return start, end


def _club_week(rows: list[tuple[str, str]]) -> list[dict]:
    hours = []
    seen = set()
    for days, raw in rows:
        start, end = _club_range(raw)
        for day in _expand_days(days):
            if day not in DAY_ORDER or day in seen:
                raise DirectSourceError('Unknown or duplicate club weekday')
            seen.add(day)
            hours.append(_access_hour(day, start, end, 'Club hours', f'{days}: {raw}'))
    if seen != set(DAY_ORDER):
        raise DirectSourceError('Club hours do not account for all seven weekdays')
    return sorted(hours, key=lambda row: DAY_ORDER.index(row['day']))


def _club_identity(hours: list[dict]) -> list[tuple[str, str, str]]:
    return [(row['day'], row['start'], row['end']) for row in hours]


def _club_hours_on(week: list[dict], day: date, exceptions=(), closures=()) -> tuple[str, str] | None:
    if any(row['start'] <= day.isoformat() <= row['end'] for row in closures):
        return None
    row = next((row for row in exceptions if row['date'] == day.isoformat()),
               next(row for row in week if row['day'] == DAY_ORDER[day.weekday()]))
    return row['start'], row['end']


def _check_remaining_club_notices(html: str) -> None:
    text = _html_text(html)
    if re.search(r'\b(?:closed|closure|closes|reopen|unavailable|maintenance|cancelled|canceled|special club hours|special hours|holiday hours)\b', text, re.I):
        _club_hold('Unaccounted club closure, cancellation, or special-hours notice', text)
    if re.search(r'(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\s*(?:[-–&,:]|\d)', text, re.I):
        raise DirectSourceError('Unaccounted club weekday or hours statement')


def _extract_fitness_sf(html: str) -> dict:
    if len(html.encode('utf-8')) > 4 * 1024 * 1024:
        raise DirectSourceError('Club source exceeds four MiB')
    text = _html_text(html)
    _require_text(text, '1455 Fillmore Street')
    if 'pool' not in text.lower():
        raise DirectSourceError('FITNESS SF source does not identify the pool amenity')
    matches = list(re.finditer(r'<div\b[^>]*class="([^"]*\bhour-rtb\b[^"]*)"[^>]*>(.*?)</div>', html, re.I | re.S))
    regular = []
    holidays = 0
    for match in matches:
        classes, content = match.groups()
        if 'holiday' in classes.split():
            if 'w-dyn-bind-empty' not in classes.split() or content.strip():
                _club_hold('FITNESS SF has unsupported populated holiday hours', _html_text(content) or 'Populated holiday-hours media')
            holidays += 1
            continue
        rows = []
        for paragraph in re.findall(r'<p\b[^>]*>(.*?)</p>', content, re.I | re.S):
            row = re.fullmatch(r'(Mon\s*-\s*Thu|Fri|Sat\s*-\s*Sun):\s*(.+)', _html_text(paragraph), re.I)
            if not row:
                raise DirectSourceError('Unsupported FITNESS SF weekly hours row')
            rows.append(row.groups())
        if _html_text(re.sub(r'<p\b[^>]*>.*?</p>', '', content, flags=re.I | re.S)):
            raise DirectSourceError('Unaccounted FITNESS SF hours content')
        regular.append(_club_week(rows))
    if not regular or holidays != len(regular):
        raise DirectSourceError('Missing FITNESS SF regular or holiday hours sections')
    if any(_club_identity(hours) != _club_identity(regular[0]) for hours in regular[1:]):
        raise DirectSourceError('Repeated FITNESS SF hours sections disagree')
    remainder = html
    for match in reversed(matches):
        remainder = remainder[:match.start()] + remainder[match.end():]
    remainder = re.sub(r'<h1\b[^>]*>Holiday Hours</h1>', '', remainder, flags=re.I)
    _check_remaining_club_notices(remainder)
    return _payload('facility_hours', [], access_hours=regular[0])


def _city_hours_table(table: str) -> list[dict]:
    rows = []
    for raw in re.findall(r'<tr\b[^>]*>(.*?)</tr>', table, re.I | re.S):
        cells = re.findall(r'<(?:td|th)\b[^>]*>(.*?)</(?:td|th)>', raw, re.I | re.S)
        if len(cells) == 1 and _html_text(cells[0]) == 'Location Hours: ( Holiday hours may vary.)':
            continue
        if len(cells) != 2:
            raise DirectSourceError('Unsupported City Sports hours table row')
        rows.append(tuple(_html_text(cell) for cell in cells))
    return _club_week(rows)


def _city_class_replacements(calendar: str) -> str:
    remaining = calendar
    for cell in re.findall(r'<td\b[^>]*>(.*?)</td>', calendar, re.I | re.S):
        notices = list(re.finditer(r'<div\b[^>]*class="subClsOldClsInfoTxt"[^>]*>(.*?)</div>', cell, re.I | re.S))
        if not notices:
            continue
        replacement = re.search(r'<a class="subClassLink" href="/Pages/ClassDescription.aspx\?id=\d+">([^<]+)</a>', cell)
        old = re.fullmatch(r'<span>([^<]+)</span><span>Temporarily</span><span>Unavailable</span>', notices[0].group(1), re.I)
        if len(notices) != 1 or not replacement or not old or replacement.end() > notices[0].start():
            _club_hold('Unrecognized City Sports class replacement notice', _html_text(cell))
        names = (unescape(old[1]).strip(), unescape(replacement[1]).strip())
        if not all(names) or names[0] == names[1] or re.search(
            r'\b(?:pool|aqua|aquatic|swim|facility|club|closed|closure|cancelled|canceled|maintenance|unavailable)\b',
            ' '.join(names), re.I,
        ):
            _club_hold('City Sports aquatic or unscoped class replacement requires review', _html_text(cell))
        remaining = remaining.replace(cell, cell.replace(notices[0].group(0), ''), 1)
    return remaining

def _extract_city_sports(html: str, *, observed_on: date | None = None) -> dict:
    observed_on = observed_on or pacific_today()
    if len(html.encode('utf-8')) > 4 * 1024 * 1024:
        raise DirectSourceError('Club source exceeds four MiB')
    text = _html_text(html)
    _require_text(text, 'SAN FRANCISCO - 20TH AVE')
    _require_text(text, 'lap pool')
    primary = re.search(r'<div\b[^>]*id="clubInfoHours"[^>]*>(.*?)</div>', html, re.I | re.S)
    repeated = re.search(r'<table\b[^>]*>\s*<thead>\s*<tr>\s*<th\b[^>]*>Location Hours:(.*?)</table>', html, re.I | re.S)
    if not primary or not repeated:
        raise DirectSourceError('Missing City Sports primary or repeated location hours')
    first = _city_hours_table(primary.group(1))
    second = _city_hours_table(repeated.group(0))
    if _club_identity(first) != _club_identity(second):
        raise DirectSourceError('City Sports primary and repeated location hours disagree')
    calendar = re.search(r'<table\b[^>]*id="tblSchedule"[^>]*>(.*?)</table>', html, re.I | re.S)
    legend = re.search(r'<span\b[^>]*id="lbCancellationReason"[^>]*>(.*?)</span>\s*</td>', html, re.I | re.S)
    if not calendar:
        raise DirectSourceError('Missing City Sports class schedule context')
    calendar_text = _city_class_replacements(calendar.group(1))
    holidays = re.search(r'<div id="clubHolidayHoursBlock"[^>]*>(.*?)(?=<div class="club-info-actions">)', html, re.S)
    exceptions, closures, seen = [], [], set()
    if holidays:
        parts = _html_text(holidays[1]).split('Special Club Hours - ')
        if parts[0] or len(parts) == 1:
            raise DirectSourceError('Unrecognized City Sports holiday block')
        for part in parts[1:]:
            match = re.fullmatch(r"([A-Za-z '’]+) Date (\d{2}/\d{2}/\d{4}) Club Hours (.+)", part.strip())
            if not match:
                raise DirectSourceError('Incomplete City Sports holiday hours')
            reason, printed, hours = match.groups()
            day = datetime.strptime(printed, '%m/%d/%Y').date()
            _add_club_holiday(day, reason, hours, first, observed_on, seen, exceptions, closures)
    holiday_classes = set()
    if holidays and legend:
        reasons = _html_text(legend[1])
        if re.fullmatch(r"Cancellation Reason\(s\):(?: [1-9] (?:Holiday|Christmas(?: Eve)?|New Year['’]s (?:Day|Eve)))+", reasons):
            holiday_classes = set(re.findall(r" ([1-9]) ", reasons))
    cancelled = []
    for cell in re.findall(r'<td\b[^>]*>(.*?)</td>', calendar_text, re.I | re.S):
        if not re.search(r'cancelled|canceled|maintenance|closure|closed', _html_text(cell), re.I):
            continue
        if not re.search(r'<a href="/Pages/ClassDescription.aspx\?id=\d+">', cell):
            raise DirectSourceError('City Sports cancellation is not bound to a named class')
        if re.search(r'\b(?:pool|aqua|aquatic|swim|facility|club)\b', _html_text(cell), re.I):
            _club_hold('City Sports aquatic or facility cancellation requires review', _html_text(cell))
        if holiday_classes:
            cancellation = re.search(r'Cancelled\s*<br\s*/?>\s*(\d{1,2})/(\d{1,2}) only<sup>([1-9])</sup>', cell)
            if (not cancellation or cancellation[3] not in holiday_classes
                    or (int(cancellation[1]), int(cancellation[2])) not in {(day.month, day.day) for day in seen}):
                raise DirectSourceError('Unsupported City Sports holiday class cancellation')
        elif not re.search(r'Cancelled\s*<br\s*/?>\s*\d{1,2}/\d{1,2} only<sup>1</sup>', cell):
            raise DirectSourceError('Unsupported City Sports class cancellation scope')
        cancelled.append(cell)
    remaining_calendar = calendar_text
    for cell in cancelled:
        remaining_calendar = remaining_calendar.replace(cell, '')
    if re.search(r'closed|closure|maintenance|cancelled|canceled|unavailable|special hours', _html_text(remaining_calendar), re.I):
        _club_hold('Unaccounted notice in City Sports class schedule', _html_text(remaining_calendar))
    if cancelled and not holiday_classes and (not legend or _html_text(legend.group(1)) not in {
        'Cancellation Reason(s): 1 Maintenance', 'Cancellation Reason(s): 1 -',
    }):
        raise DirectSourceError('City Sports class cancellation has an unknown legend')
    if legend and not cancelled:
        raise DirectSourceError('City Sports maintenance legend has no matching class cancellation')
    kids = re.search(r'<table\b[^>]*>\s*<thead>\s*<tr>\s*<th\b[^>]*>Kids Klub Hours:(.*?)</table>', html, re.I | re.S)
    if kids and _html_text(kids.group(0)) != 'Kids Klub Hours: ( Holiday hours may vary.) Monday - Sunday Closed':
        raise DirectSourceError('Unsupported City Sports Kids Klub notice')
    spans = [primary.span(), repeated.span(), calendar.span()]
    if holidays:
        spans.append(holidays.span())
    if legend:
        spans.append(legend.span())
    if kids:
        spans.append(kids.span())
    remainder = html
    for start, end in sorted(spans, reverse=True):
        remainder = remainder[:start] + remainder[end:]
    remainder = remainder.replace('Some facilities and amenities may be temporarily closed or subject to occupancy limits or other restrictions.', '')
    _check_remaining_club_notices(remainder)
    return _payload('facility_hours', [], access_hours=first, access_exceptions=exceptions, closures=closures)


def _club_hold(issue: str, text: str) -> None:
    raise HtmlClosureReviewRequired(issue, {'lines': [{'id': 'club-notice', 'section': 'Holiday Hours', 'scope': 'facility', 'text': text}]})


def _equinox_clock(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d(?::00)?', value):
        raise DirectSourceError('Invalid Equinox structured clock')
    return value[:5]


def _equinox_structured_week(rows: list[dict]) -> list[dict]:
    hours = []
    seen = set()
    for row in rows:
        start, end = _equinox_clock(row['opens']), _equinox_clock(row['closes'])
        if start >= end or not isinstance(row['dayOfWeek'], list) or not row['dayOfWeek']:
            raise DirectSourceError('Unsupported Equinox structured hours interval')
        for raw_day in row['dayOfWeek']:
            day = raw_day.lower()
            if day not in DAY_ORDER or day in seen:
                raise DirectSourceError('Unknown or duplicate Equinox structured weekday')
            seen.add(day)
            hours.append(_access_hour(day, start, end, 'Club hours', f'{raw_day}: {start}–{end}'))
    if seen != set(DAY_ORDER):
        raise DirectSourceError('Equinox structured hours omit a weekday')
    return sorted(hours, key=lambda row: DAY_ORDER.index(row['day']))


def _equinox_service_week(hours: dict) -> list[dict]:
    rows = []
    for day, ranges in hours.items():
        if len(ranges) != 1 or len(_expand_days(day)) != 1:
            raise DirectSourceError('Unsupported Equinox service hours ranges')
        rows.append({'dayOfWeek': [_expand_days(day)[0]], 'opens': ranges[0]['startTime'], 'closes': ranges[0]['endTime']})
    return _equinox_structured_week(rows)


def _check_equinox_visible_week(rows: list[tuple[str, str]], week: list[dict], *,
                               observed: date, exceptions=(), closures=()) -> None:
    labels = [label.lower() for label, _ in rows]
    if 'today' in labels:
        named = [_expand_days(label)[0] for label in labels if label != 'today']
        missing = set(DAY_ORDER) - set(named)
        if labels.count('today') != 1 or len(rows) != 7 or len(missing) != 1:
            raise DirectSourceError('Ambiguous Equinox Today weekday')
        rows = [(next(iter(missing)) if label.lower() == 'today' else label, hours) for label, hours in rows]
        days = [_expand_days(label)[0] for label, _ in rows]
        if any((DAY_ORDER.index(right) - DAY_ORDER.index(left)) % 7 != 1 for left, right in zip(days, days[1:])):
            raise DirectSourceError('Equinox visible weekday order conflicts with Today')
    expected = {row['day']: (row['start'], row['end']) for row in week}
    seen = set()
    for label, (days, raw) in zip(labels, rows):
        for day in _expand_days(days):
            if day not in DAY_ORDER or day in seen:
                raise DirectSourceError('Unknown or duplicate Equinox visible weekday')
            seen.add(day)
            target = expected[day]
            if label == 'today':
                if day != DAY_ORDER[observed.weekday()]:
                    raise DirectSourceError('Equinox Today weekday disagrees with the observed date')
                target = _club_hours_on(week, observed, exceptions, closures)
            actual = None if raw.lower() == 'closed' else _club_range(raw)
            if actual != target:
                raise DirectSourceError('Equinox primary and repeated visible hours disagree')
    if seen != set(DAY_ORDER):
        raise DirectSourceError('Equinox visible hours omit a weekday')


def _equinox_holidays(groups: list[dict], week: list[dict], observed: date) -> tuple[list[dict], list[dict]]:
    if not isinstance(groups, list):
        raise DirectSourceError('Invalid Equinox holiday inventory')
    exceptions, closures, seen = [], [], set()
    fields = {'id', 'startDay', 'startHour', 'startMinutes', 'endDay', 'endHour', 'endMinutes',
              'startTime', 'endTime', 'holidayType', 'closed'}
    for group in groups:
        if (not isinstance(group, dict) or set(group) != {'name', 'holidayHours'} or not isinstance(group['name'], str)
                or not re.fullmatch(r"[A-Z ']+HOURS", group['name'])
                or not isinstance(group['holidayHours'], list) or not group['holidayHours']):
            _club_hold('Unrecognized Equinox holiday group', json.dumps(group))
        for row in group['holidayHours']:
            if (not isinstance(row, dict) or set(row) != fields or row['holidayType'] != 'Club'
                    or type(row['closed']) is not bool):
                _club_hold('Unsupported Equinox holiday scope or fields', json.dumps(group))
            try:
                holiday = datetime.strptime(row['startDay'], '%m/%d/%Y').date()
                if row['endDay'] != row['startDay'] or holiday in seen:
                    raise ValueError('Duplicate or multiday holiday')
                seen.add(holiday)
                times = []
                for prefix in ('start', 'end'):
                    hour, minute = row[prefix + 'Hour'], row[prefix + 'Minutes']
                    if type(hour) is not int or type(minute) is not int or not 0 <= hour <= 23 or not 0 <= minute < 60:
                        raise ValueError('Invalid clock')
                    clock = f'{hour:02d}:{minute:02d}'
                    if row[prefix + 'Time'] != f'{holiday.isoformat()}T{clock}:00':
                        raise ValueError('Conflicting holiday timestamps')
                    times.append(clock)
            except (TypeError, ValueError) as error:
                raise DirectSourceError('Invalid or conflicting Equinox holiday date/time') from error
            if row['closed']:
                if times != ['00:00', '00:00']:
                    raise DirectSourceError('Closed Equinox holiday has nonzero hours')
                if observed <= holiday < observed + timedelta(days=14):
                    closures.append({'start': holiday.isoformat(), 'end': holiday.isoformat(), 'reason': group['name'], 'reason_code': 'holiday'})
            else:
                exception = _club_access_exception(holiday, *times, group['name'], week, observed)
                if exception:
                    exceptions.append(exception)
    return exceptions, closures


def _extract_equinox(html: str, *, observed_on: date | None = None) -> dict:
    observed_on = observed_on or pacific_today()
    url = 'https://www.equinox.com/clubs/northern-california/sportsclubsanfrancisco'
    name = 'Equinox Sports Club San Francisco'
    if len(html.encode('utf-8')) > 4 * 1024 * 1024:
        raise DirectSourceError('Club source exceeds four MiB')
    try:
        canonical = [re.search(r'\bhref="([^"]+)"', tag, re.I)[1]
            for tag in re.findall(r'<link\b[^>]*>', html, re.I)
            if re.search(r'\brel="canonical"', tag, re.I)]
        if canonical != [url]:
            raise DirectSourceError('Equinox canonical source URL does not match')
        structured = [json.loads(raw) for raw in re.findall(r'<script\b[^>]*type="application/ld\+json"[^>]*>(.*?)</script>', html, re.I | re.S)]
        clubs = [node for document in structured for node in document.get('@graph', []) if node.get('@type') == 'HealthClub' and node.get('url') == url]
        if len(clubs) != 1:
            raise DirectSourceError('Missing or duplicate primary Equinox structured identity')
        club = clubs[0]
        if club.get('name') != name or club.get('@id') != url + '#healthclub' or club['address'].get('streetAddress') != '747 Market Street' or club['address'].get('addressLocality') != 'San Francisco':
            raise DirectSourceError('Equinox primary club identity does not match')
        if club.get('specialOpeningHoursSpecification'):
            _club_hold('Equinox has structured special hours', json.dumps(club['specialOpeningHoursSpecification']))
        primary = _equinox_structured_week(club['openingHoursSpecification'])
        documents = re.findall(r'<script\b[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.I | re.S)
        if len(documents) != 1:
            raise DirectSourceError('Missing or duplicate Equinox facility data')
        page = json.loads(documents[0])['props']['pageProps']
        facility = page['facility']
        if facility.get('name') != name or page.get('slug') != 'clubs/northern-california/sportsclubsanfrancisco':
            raise DirectSourceError('Equinox facility data is for another club')
        exceptions, closures = _equinox_holidays(facility['holidays'], primary, observed_on)
        for field in ('banner', 'statusMessage', 'clubHTMLContent'):
            if facility.get(field):
                _club_hold('Equinox has a structured facility notice requiring review', json.dumps({field: facility[field]}))
        if (facility.get('clubMessageTitle'), facility.get('clubMessageBody')) != (
            'Destination Club', 'This club is only accessible to Equinox Destination Members.',
        ):
            _club_hold('Equinox has an unrecognized facility message', json.dumps({key: facility.get(key) for key in ('clubMessageTitle', 'clubMessageBody')}))
        banner = page['club']['fields'].get('notificationBanner') or {}
        _check_remaining_club_notices(json.dumps(banner.get('fields', {})))
        services = facility['facilityServiceHours']
        if sorted(service['serviceType'] for service in services) != ['Appointment Hours', 'Club', 'Spa']:
            raise DirectSourceError('Unsupported or duplicate Equinox service hours scope')
        for service in services:
            _equinox_service_week(service['hours'])
        club_services = [service for service in services if service['serviceType'] == 'Club']
        spa_services = [service for service in services if service['serviceType'] == 'Spa']
        if len(club_services) != 1 or len(spa_services) != 1:
            raise DirectSourceError('Missing or duplicate Equinox Club or Spa hours')
        repeated = [
            _equinox_service_week(club_services[0]['hours']),
            _equinox_service_week(facility['facilityFormattedServiceHours']['hours']),
            _club_week([(row['days'], row['hours']) for row in facility['serviceHours']]),
        ]
        if any(_club_identity(group) != _club_identity(primary) for group in repeated):
            raise DirectSourceError('Equinox primary and repeated club hours disagree')
        spa = _equinox_service_week(spa_services[0]['hours'])
        if _club_identity(spa) != _club_identity(_club_week([(row['days'], row['hours']) for row in facility['spaServiceHours']])):
            raise DirectSourceError('Equinox repeated spa hours disagree')
    except (KeyError, TypeError, AttributeError, ValueError) as error:
        raise DirectSourceError('Malformed or incomplete Equinox structured source') from error
    primary_html = html
    for heading in re.finditer(r'<h[1-6]\b[^>]*>(.*?)</h[1-6]>', html, re.I | re.S):
        if _html_text(heading[1]).startswith('Other locations near '):
            primary_html = html[:heading.start()]
            break
    primary_text = _html_text(primary_html)
    _require_text(primary_text, '747 Market Street')
    if not re.search(r'\bindoor(?: saline lap)? pool\b', primary_text, re.I):
        raise DirectSourceError('Equinox primary source does not establish the indoor pool amenity')
    groups = [(match, re.findall(r'<dt\b[^>]*>(.*?)</dt>\s*<dd\b[^>]*>(.*?)</dd>', match[1], re.I | re.S))
        for match in re.finditer(r'<dl\b[^>]*>(.*?)</dl>', primary_html, re.I | re.S)]
    for match in re.finditer(r'<ul\b[^>]*>(.*?)</ul>', primary_html, re.I | re.S):
        rows = re.findall(r'<li\b[^>]*>\s*<span>([^<]+)</span>\s*<span>([^<]+)</span>\s*</li>', match[1], re.I | re.S)
        if rows and any(label.lower() == 'today' or label.lower()[:3] in {day[:3] for day in DAY_ORDER} for label, _ in rows):
            groups.append((match, rows))
    for notice in re.finditer(r'<div\b[^>]*class="[^"]*holiday-exception[^"]*"[^>]*>(.*?)</div>', primary_html, re.I | re.S):
        if notice[1].strip():
            _club_hold('Equinox has populated holiday hours', _html_text(notice[1]) or 'Holiday-hours media')
    consumed = []
    found = {'club': 0, 'spa': 0}
    for match, rows in sorted(groups, key=lambda group: group[0].start()):
        row_pattern = (r'<dt\b[^>]*>.*?</dt>\s*<dd\b[^>]*>.*?</dd>' if match.group(0).lower().startswith('<dl')
                       else r'<li\b[^>]*>\s*<span>[^<]+</span>\s*<span>[^<]+</span>\s*</li>')
        if not rows or _html_text(re.sub(row_pattern, '', match[1], flags=re.I | re.S)) or re.search(r'<(?:img|iframe|object|svg|canvas)\b', match[1], re.I):
            raise DirectSourceError('Unaccounted Equinox hours-group content')
        prefix = _html_text(primary_html[:match.start()]).lower()
        scope = 'spa' if prefix.rfind('spa hours') > max(prefix.rfind('club hours'), prefix.rfind('hours today')) else 'club'
        _check_equinox_visible_week([(_html_text(day), _html_text(hours)) for day, hours in rows],
            spa if scope == 'spa' else primary, observed=observed_on,
            exceptions=exceptions if scope == 'club' else (), closures=closures if scope == 'club' else ())
        consumed.append(match.span())
        found[scope] += 1
    if not all(found.values()):
        raise DirectSourceError('Missing complete Equinox visible Club or Spa hours')
    remainder = primary_html
    notices = html
    for start, end in sorted(consumed, reverse=True):
        remainder = remainder[:start] + remainder[end:]
        notices = notices[:start] + notices[end:]
    if re.search(r'\b(?:closed|closure|closes|reopen|unavailable|maintenance|cancelled|canceled|special hours|holiday hours)\b', _html_text(notices), re.I):
        _club_hold('Equinox has an unaccounted whole-page closure or special-hours notice', _html_text(notices))
    summaries = re.findall(r'Hours today\s+(.+?)(?=\s+Join Now|\s+Schedule a Visit|$)', _html_text(remainder), re.I)
    for summary in summaries:
        if _club_range(summary) != _club_hours_on(primary, observed_on, exceptions, closures):
            raise DirectSourceError('Equinox daily summary disagrees with weekly hours')
    _check_remaining_club_notices(remainder)
    return _payload('facility_hours', [], access_hours=primary, access_exceptions=exceptions, closures=closures)
