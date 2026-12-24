from __future__ import annotations

from datetime import date

import jsonschema

from .models import ValidationResult, Violation
from .schema import EXTRACTION_SCHEMA

_SCHEMA_VALIDATOR = jsonschema.Draft202012Validator(EXTRACTION_SCHEMA)


def _schema_violations(payload: dict) -> list[Violation]:
    violations: list[Violation] = []
    for error in _SCHEMA_VALIDATOR.iter_errors(payload):
        json_path = "$" + "".join(
            f"[{part!r}]" if isinstance(part, int) else f".{part}" for part in error.absolute_path
        )
        violations.append(Violation(
            code="schema_violation",
            message=f"{json_path}: {error.message}",
        ))
    return violations


def validate(payload: dict, *, prior_sessions_count: int | None = None) -> ValidationResult:
    sessions = payload.get("sessions") if isinstance(payload.get("sessions"), list) else []
    closures = payload.get("closures") if isinstance(payload.get("closures"), list) else []
    access_hours = payload.get("access_hours") if isinstance(payload.get("access_hours"), list) else []
    access_exceptions = payload.get("access_exceptions") if isinstance(payload.get("access_exceptions"), list) else []
    violations: list[Violation] = _schema_violations(payload)
    catastrophic = False
    schedule_basis = payload.get("schedule_basis")

    if schedule_basis == "temporarily_closed":
        if not closures:
            violations.append(Violation(
                code="closure_notice_missing_dates",
                message="temporarily_closed requires an explicit dated closure",
            ))
        if sessions or access_hours or access_exceptions:
            violations.append(Violation(
                code="closure_notice_has_open_hours",
                message="temporarily_closed must not contain sessions or access windows",
            ))

    if (
        prior_sessions_count
        and len(sessions) == 0
        and schedule_basis != "temporarily_closed"
    ):
        violations.append(Violation(
            code="sessions_dropped_to_zero",
            message="sessions_count dropped to 0 from a previously non-zero state",
        ))
        catastrophic = True

    if len(sessions) < 5 and not access_hours and schedule_basis not in {"amenity_only", "temporarily_closed", "unknown"}:
        violations.append(Violation(
            code="too_few_weekly_sessions",
            message="fewer than 5 weekly sessions extracted",
        ))

    session_keys: set[tuple[str | None, ...]] = set()
    for index, session in enumerate(sessions, start=1):
        if not isinstance(session, dict):
            continue
        key = tuple(session.get(field) for field in ("day", "type", "start", "end", "pool", "physical_pool"))
        if all(value is None or isinstance(value, str) for value in key):
            if key in session_keys:
                violations.append(Violation(
                    code="duplicate_session",
                    message=f"session #{index} repeats the same day, type, time range, and pool",
                ))
            session_keys.add(key)
        if session.get("audience") and session.get("type") != "family_swim":
            violations.append(Violation(
                code="audience_requires_family_swim",
                message=f"session #{index} limits a program other than family swim to parents and tots",
            ))
        start = session.get("start")
        end = session.get("end")
        if not isinstance(start, str) or not isinstance(end, str) or start >= end:
            violations.append(Violation(
                code="invalid_session_time_range",
                message=f"session #{index} has an invalid time range",
            ))

    for session in sessions:
        if not isinstance(session, dict) or not isinstance(session.get("excluded_dates", []), list):
            continue
        for value in session.get("excluded_dates", []):
            try:
                parsed = date.fromisoformat(value)
                if parsed.strftime("%A").lower() != session.get("day") or not payload["effective_start"] <= value <= (payload.get("effective_end") or value):
                    raise ValueError("Exclusion outside the session's dates")
            except (ValueError, TypeError, KeyError):
                violations.append(Violation("schema_violation", "Invalid session exclusion date"))

    for index, access_hour in enumerate(access_hours, start=1):
        if not isinstance(access_hour, dict):
            continue
        start = access_hour.get("start")
        end = access_hour.get("end")
        if not isinstance(start, str) or not isinstance(end, str) or start >= end:
            violations.append(Violation(
                code="invalid_session_time_range",
                message=f"access_hour #{index} has an invalid time range",
            ))

    for index, access_exception in enumerate(access_exceptions, start=1):
        if not isinstance(access_exception, dict):
            continue
        exception_date = access_exception.get("date")
        try:
            if not isinstance(exception_date, str):
                raise ValueError("date must be a string")
            date.fromisoformat(exception_date)
        except ValueError:
            violations.append(Violation(
                code="invalid_access_exception_date",
                message=f"access_exception #{index} has an invalid date",
            ))

        start = access_exception.get("start")
        end = access_exception.get("end")
        if not isinstance(start, str) or not isinstance(end, str) or start >= end:
            violations.append(Violation(
                code="invalid_access_exception_time_range",
                message=f"access_exception #{index} has an invalid time range",
            ))

    for index, closure in enumerate(closures, start=1):
        if not isinstance(closure, dict):
            continue
        start = closure.get("start")
        end = closure.get("end")
        try:
            if not isinstance(start, str) or not isinstance(end, str):
                raise ValueError("closure dates must be strings")
            start_date = date.fromisoformat(start)
            end_date = date.fromisoformat(end)
            if start_date > end_date:
                raise ValueError("closure start must not follow end")
        except ValueError:
            violations.append(Violation(
                code="invalid_closure_date_range",
                message=f"closure #{index} has an invalid date range",
            ))
            continue

        start_time = closure.get("start_time")
        end_time = closure.get("end_time")
        if start_time is None and end_time is None:
            continue
        if start_time is None or end_time is None:
            violations.append(Violation(
                code="incomplete_closure_time_range",
                message=f"closure #{index} must have both start_time and end_time when either is present",
            ))
            continue
        if not isinstance(start_time, str) or not isinstance(end_time, str) or start_time >= end_time:
            violations.append(Violation(
                code="invalid_closure_time_range",
                message=f"closure #{index} has an invalid time range",
            ))
            continue
        if start != end:
            violations.append(Violation(
                code="multi_day_closure_with_time_range",
                message=f"closure #{index} cannot have start_time/end_time on a multi-day range; expand to one entry per day",
            ))

    effective_start = payload.get("effective_start")
    parsed_effective_start: date | None = None
    try:
        if not isinstance(effective_start, str):
            raise ValueError("effective_start must be a string")
        parsed_effective_start = date.fromisoformat(effective_start)
    except ValueError:
        violations.append(Violation(
            code="invalid_schedule_effective_date",
            message="effective_start is not a valid ISO date",
        ))

    effective_end = payload.get("effective_end")
    parsed_effective_end: date | None = None
    if effective_end is not None:
        try:
            if not isinstance(effective_end, str):
                raise ValueError("effective_end must be a string")
            parsed_effective_end = date.fromisoformat(effective_end)
        except ValueError:
            violations.append(Violation(
                code="invalid_schedule_effective_end_date",
                message="effective_end is not a valid ISO date",
            ))

    if (
        parsed_effective_start is not None
        and parsed_effective_end is not None
        and parsed_effective_end < parsed_effective_start
    ):
        violations.append(Violation(
            code="invalid_schedule_effective_date_range",
            message="effective_end is before effective_start",
        ))

    return ValidationResult(
        ok=not violations,
        violations=violations,
        stats={
            "sessions": len(sessions),
            "closures": len(closures),
            "access_hours": len(access_hours),
            "access_exceptions": len(access_exceptions),
        },
        catastrophic=catastrophic,
    )
