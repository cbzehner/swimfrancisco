// Pure helpers for the Swim Francisco board.
//
// Schedule and board decisions run without a DOM. The board.js adapter
// decodes the catalog once and renders snapshots from these functions.

import { isDropInType } from "./programs.mjs";
import { pacificWallClockDate } from "./pacific.mjs";

const DAY_KEYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

const PLACEHOLDER = "\u2014"; // em dash
const MIN_USEFUL_WINDOW_OVERLAP_MINUTES = 45;

const HORIZON_DEFINITIONS = Object.freeze([
  { id: "this-morning", label: "This Morning", dayOffset: 0, start: "06:00", end: "12:00" },
  { id: "this-afternoon", label: "This Afternoon", dayOffset: 0, start: "12:00", end: "17:00" },
  { id: "this-evening", label: "This Evening", dayOffset: 0, start: "17:00", end: "21:00" },
  { id: "tomorrow-morning", label: "Tomorrow Morning", dayOffset: 1, start: "06:00", end: "12:00" },
  { id: "tomorrow-afternoon", label: "Tomorrow Afternoon", dayOffset: 1, start: "12:00", end: "17:00" },
  { id: "tomorrow-evening", label: "Tomorrow Evening", dayOffset: 1, start: "17:00", end: "21:00" },
]);

export function parseHHMM(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function formatHHMM(totalMinutes) {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const hours = Math.floor(normalized / 60);
  const minutes = normalized % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function formatISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function dateWithDayOffset(now, offset) {
  const date = new Date(now);
  date.setDate(date.getDate() + offset);
  return date;
}

function horizonFromDefinition(def, now) {
  const date = dateWithDayOffset(now, def.dayOffset);
  const rawStart = parseHHMM(def.start);
  const end = parseHHMM(def.end);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const start = rawStart === null
    ? null
    : (def.dayOffset === 0 ? Math.max(rawStart, nowMinutes) : rawStart);
  return {
    id: def.id,
    label: def.label,
    kind: "window",
    dayOffset: def.dayOffset,
    date: formatISODate(date),
    day: DAY_KEYS[date.getDay()],
    start,
    end,
  };
}

export function getHorizonOptions(now = pacificWallClockDate()) {
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const options = [{ id: "now", label: "Now", kind: "point" }];
  for (const def of HORIZON_DEFINITIONS) {
    const horizon = horizonFromDefinition(def, now);
    if (horizon.start === null || horizon.end === null) continue;
    if (def.dayOffset === 0 && horizon.end <= nowMinutes) continue;
    options.push(horizon);
  }
  return options;
}

export function resolveHorizon(id, now = pacificWallClockDate()) {
  const options = getHorizonOptions(now);
  return options.find((option) => option.id === id) ?? options[0];
}



function formatISODateHuman(isoDate) {
  if (typeof isoDate !== "string") return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return isoDate;
  const [, year, month, day] = match;
  const monthLabels = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const monthIndex = Number(month) - 1;
  if (monthIndex < 0 || monthIndex >= monthLabels.length) return isoDate;
  return `${monthLabels[monthIndex]} ${Number(day)}, ${year}`;
}

function nowSortRank(status) {
  if (status === "OPEN" || status === "ACCESS") return 0;
  if (status === "CHECK" || status === PLACEHOLDER) return 2;
  return 1;
}

function boardResult({
  status,
  next,
  nextKind = "",
  nextArgs = {},
  sortRank,
  openOffset = Number.POSITIVE_INFINITY,
  bestWindow = null,
}) {
  return {
    status,
    next,
    nextKind,
    nextArgs,
    sortRank: sortRank === undefined ? nowSortRank(status) : sortRank,
    openOffset,
    bestWindow,
  };
}

function statusResult(status, next, nextKind = "", nextArgs = {}, extra = {}) {
  return boardResult({ status, next, nextKind, nextArgs, ...extra });
}

function scheduleInWindow(schedule, dateISO) {
  if (!schedule || typeof schedule !== "object") return false;
  // The macro emits effective_start / effective_end as strings — either an
  // ISO date or "" when missing. Truthiness alone is enough to distinguish.
  const start = schedule.effective_start || null;
  const end = schedule.effective_end || null;
  if (start && dateISO < start) return false;
  if (end && dateISO > end) return false;
  return true;
}

// Display-time predicate: pick the active schedule from an envelope of the
// shape `{schedules: [...]}` for `dateISO`. Selection order:
//   1. in-window — if multiple match, the latest effective_start.
//   2. earliest upcoming (start > dateISO).
//   3. most recent past (end < dateISO).
//   4. null if no schedules at all.
//
// Must stay in sync with `pick_active_schedule` in
// schedule-tools/src/schedules/merge.py. The detail template renders every
// window; detail.js uses this predicate to select the initially open one.
function resolveScheduleForDate(schedule, dateISO) {
  if (!schedule || typeof schedule !== "object") return null;
  // Accept either an envelope (`{schedules: [...]}`) or a flat schedule
  // (sessions/closures/effective_start at root). The latter is what tests
  // and callers that already hold a resolved schedule pass.
  if (!Array.isArray(schedule.schedules)) {
    return schedule;
  }
  const schedules = schedule.schedules;
  if (schedules.length === 0) return null;
  const inWindow = schedules.filter((s) => scheduleInWindow(s, dateISO));
  if (inWindow.length > 0) {
    inWindow.sort((a, b) => (b.effective_start || "").localeCompare(a.effective_start || ""));
    return inWindow[0];
  }
  const upcoming = schedules.filter((s) => s.effective_start && s.effective_start > dateISO);
  if (upcoming.length > 0) {
    upcoming.sort((a, b) => (a.effective_start || "").localeCompare(b.effective_start || ""));
    return upcoming[0];
  }
  const past = schedules.filter((s) => s.effective_end && s.effective_end < dateISO);
  if (past.length > 0) {
    past.sort((a, b) => (b.effective_end || "").localeCompare(a.effective_end || ""));
    return past[0];
  }
  return null;
}

export function resolveActiveSchedule(schedule, now = pacificWallClockDate()) {
  const dateISO = typeof now === "string" ? now : formatISODate(now);
  return resolveScheduleForDate(schedule, dateISO);
}

function hasNonEmptyArray(schedule, key) {
  return Boolean(
    schedule
    && typeof schedule === "object"
    && Array.isArray(schedule[key])
    && schedule[key].length > 0,
  );
}

// Both helpers take the schedule envelope (current + optional upcoming) and
// the date to evaluate. They resolve internally so callers don't have to —
// passing the unresolved envelope and getting back-of-the-active-schedule's
// answer was a known footgun on gap days.
export function scheduleHasSessions(schedule, now = pacificWallClockDate()) {
  return hasNonEmptyArray(resolveActiveSchedule(schedule, now), "sessions");
}

export function scheduleHasAccessHours(schedule, now = pacificWallClockDate()) {
  return hasNonEmptyArray(resolveActiveSchedule(schedule, now), "access_hours");
}

export function scheduleHasAccessSchedule(schedule, now = pacificWallClockDate()) {
  const active = resolveActiveSchedule(schedule, now);
  return hasNonEmptyArray(active, "access_hours") || hasNonEmptyArray(active, "access_exceptions");
}

// Parse the JSON schedule from a `data-schedule` attribute on the given DOM
// element (a table row on the board, the detail-page root, etc.). Returns
// null on missing attribute or malformed JSON.
export function readScheduleAttribute(element) {
  const raw = element?.getAttribute?.("data-schedule");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_err) {
    return null;
  }
}

// Parse a numeric data-* attribute; null when absent or non-finite.
export function readNumberAttribute(element, attr) {
  const raw = element.getAttribute(attr);
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

// Return the active closure (if any) covering `now`.
export function findActiveClosure(closures, now) {
  if (!Array.isArray(closures) || closures.length === 0) return null;
  const today = formatISODate(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  for (const closure of closures) {
    if (!closure || typeof closure !== "object" || closure.physical_pool) continue;
    const start = typeof closure.start === "string" ? closure.start : null;
    const end = typeof closure.end === "string" ? closure.end : null;
    if (!start || !end) continue;
    if (today < start || today > end) continue;
    // Partial-day closures (single-date with start_time/end_time) only block
    // during their explicit window. Outside that window the pool is open
    // even though a closure entry "exists" for the day.
    const startMin = parseHHMM(closure.start_time);
    const endMin = parseHHMM(closure.end_time);
    if (startMin !== null && endMin !== null) {
      if (nowMinutes < startMin || nowMinutes >= endMin) continue;
    }
    return closure;
  }
  return null;
}

// Human-readable copy for an active closure. The end date is inclusive, so
// the pool is closed THROUGH that date (not "until" it — that reads as an
// exclusive upper bound).
function closureCopy(closure) {
  // Synthetic POST_SEASON closures end in year 9999 — a "closed through"
  // line for that is nonsense. The reason field carries the fallback
  // transition message. PRE_SEASON uses the same reason path so schedule
  // transitions read as "Schedule starts <date>" instead of a generic closed
  // line for the day before. Single-day closures with reasons surface the
  // reason; multi-day closures keep the inclusive "Closed through <end>" copy.
  if ((closure.kind === "PRE_SEASON" || closure.kind === "POST_SEASON") && typeof closure.reason === "string") {
    return closure.reason;
  }
  // Partial-day closures show their time window since "Closed through
  // <date>" at 11 AM is misleading when the pool reopens at 3 PM.
  const startMin = parseHHMM(closure.start_time);
  const endMin = parseHHMM(closure.end_time);
  if (startMin !== null && endMin !== null) {
    return `Closed ${formatHHMM(startMin)}–${formatHHMM(endMin)}`;
  }
  if (closure.start === closure.end && typeof closure.reason === "string" && closure.reason) {
    return closure.reason;
  }
  return `Closed through ${formatISODateHuman(closure.end)}`;
}

function closureNext(closure) {
  const startMin = parseHHMM(closure.start_time);
  const endMin = parseHHMM(closure.end_time);
  if (closure.kind === "PRE_SEASON" && typeof closure.transition_date === "string") {
    return { nextKind: "schedule_starts", nextArgs: { iso: closure.transition_date } };
  }
  if (closure.kind === "POST_SEASON" && typeof closure.transition_date === "string") {
    return { nextKind: "schedule_ended", nextArgs: { iso: closure.transition_date } };
  }
  if (startMin !== null && endMin !== null) {
    return { nextKind: "closed_window", nextArgs: { start: formatHHMM(startMin), end: formatHHMM(endMin) } };
  }
  if (closure.start === closure.end && typeof closure.reason === "string" && closure.reason) {
    return {
      nextKind: "closure_reason",
      nextArgs: {
        reason: closure.reason,
        reasonCode: typeof closure.reason_code === "string" ? closure.reason_code : "",
      },
    };
  }
  return { nextKind: "closed_through", nextArgs: { iso: closure.end } };
}

function normalizeAllowedTypes(allowedTypes) {
  if (allowedTypes == null) return null;
  const values = allowedTypes instanceof Set
    ? Array.from(allowedTypes)
    : Array.isArray(allowedTypes)
      ? allowedTypes
      : null;
  if (!values) return null;
  const normalized = new Set(
    values.filter((value) => typeof value === "string" && value.length > 0),
  );
  return normalized;
}

// Scan up to 7 days ahead (today + offset) for the earliest available
// {start, end}-shaped window on each day, cutting each day's candidate
// windows down to the segments closures leave open. `windowsForDate(date)`
// supplies that day's raw candidate windows (already carrying whatever
// extra fields the caller wants echoed back, e.g. `type` or `label`) — it
// alone encodes the source-specific day-selection/override logic; segment
// splitting, the same-day "must start after now" filter, and the
// earliest-first sort are identical for every caller.
function scanForNextWindow(now, closures, windowsForDate) {
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  for (let offset = 0; offset <= 7; offset += 1) {
    const date = new Date(now);
    date.setDate(date.getDate() + offset);
    const dateISO = formatISODate(date);

    const candidates = windowsForDate(date)
      .flatMap((w) => availableSegmentsAfterClosures(w.start, w.end, closures, dateISO, w)
        .map((segment) => ({ ...w, start: segment.start, end: segment.end })))
      .filter((w) => offset > 0 || w.start > nowMinutes)
      .sort((a, b) => a.start - b.start);
    if (candidates.length > 0) {
      return { offset, window: candidates[0] };
    }
  }
  return null;
}

// Sessions may omit `end` (malformed input); `computeNextOpenOffset`/
// `computeStatus` treat that as a 1-minute session rather than dropping it.
// Access windows are pre-validated by normalizeAccessHours/
// normalizeAccessExceptions (both require end > start), so no such fallback
// is needed there.
function findNextSession(normalized, closures, now) {
  const best = scanForNextWindow(now, closures, (date) => {
    const dayKey = DAY_KEYS[date.getDay()];
    return normalized
      .filter((session) => session.day === dayKey)
      // On a tie, lead with the swim that is open to everyone.
      .toSorted((a, b) => Boolean(a.audience) - Boolean(b.audience))
      .map((session) => ({
        ...session,
        end: typeof session.end === "number" ? session.end : session.start + 1,
      }));
  });
  return best ? { offset: best.offset, session: best.window } : null;
}

function dateMatchesException(accessException, dateISO) {
  return Boolean(
    accessException &&
    typeof accessException === "object" &&
    accessException.date === dateISO,
  );
}

function normalizeAccessExceptions(accessExceptions) {
  if (!Array.isArray(accessExceptions)) return [];
  const out = [];
  for (const accessException of accessExceptions) {
    if (!accessException || typeof accessException !== "object") continue;
    const date = typeof accessException.date === "string" ? accessException.date : null;
    const start = parseHHMM(accessException.start);
    const end = parseHHMM(accessException.end);
    const label = typeof accessException.label === "string" ? accessException.label : "Access";
    const reason = typeof accessException.reason === "string" ? accessException.reason : "";
    if (!date || start === null || end === null) continue;
    if (end <= start) continue;
    out.push({ date, start, end, label, reason });
  }
  return out;
}

function accessWindowsForDate(schedule, date) {
  const dateISO = formatISODate(date);
  const exceptions = normalizeAccessExceptions(schedule.access_exceptions)
    .filter((accessException) => dateMatchesException(accessException, dateISO))
    .sort((a, b) => a.start - b.start);
  if (exceptions.length > 0) return exceptions;

  const dayKey = DAY_KEYS[date.getDay()];
  return normalizeAccessHours(schedule.access_hours)
    .filter((access) => access.day === dayKey)
    .sort((a, b) => a.start - b.start);
}

function findNextAccessWindow(schedule, closures, now) {
  const best = scanForNextWindow(now, closures, (date) => accessWindowsForDate(schedule, date));
  return best ? { offset: best.offset, access: best.window } : null;
}

function closureOverlapsWindow(closure, dateISO, windowStart, windowEnd) {
  if (!closure || typeof closure !== "object") return false;
  const start = typeof closure.start === "string" ? closure.start : null;
  const end = typeof closure.end === "string" ? closure.end : null;
  if (!start || !end) return false;
  if (dateISO < start || dateISO > end) return false;

  const closureStart = parseHHMM(closure.start_time);
  const closureEnd = parseHHMM(closure.end_time);
  if (closureStart === null || closureEnd === null) return true;
  return closureEnd > windowStart && closureStart < windowEnd;
}

function availableSegmentsAfterClosures(start, end, closures, dateISO, session = {}) {
  if (session.excluded_dates?.includes(dateISO)) return [];
  if (end <= start) return [];
  let segments = [{ start, end }];
  for (const closure of closures) {
    if (closure.physical_pool && closure.physical_pool !== session.physical_pool) continue;
    if (!closureOverlapsWindow(closure, dateISO, start, end)) continue;
    const closureStart = parseHHMM(closure.start_time);
    const closureEnd = parseHHMM(closure.end_time);
    if (closureStart === null || closureEnd === null) return [];
    segments = segments.flatMap((segment) => {
      if (closureEnd <= segment.start || closureStart >= segment.end) return [segment];
      const next = [];
      if (segment.start < closureStart) {
        next.push({ start: segment.start, end: Math.min(closureStart, segment.end) });
      }
      if (closureEnd < segment.end) {
        next.push({ start: Math.max(closureEnd, segment.start), end: segment.end });
      }
      return next.filter((candidate) => candidate.end > candidate.start);
    });
    if (segments.length === 0) return [];
  }
  return segments;
}

function currentWindows(windows, closures, now) {
  const dateISO = formatISODate(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return windows.flatMap((window) => (
    availableSegmentsAfterClosures(window.start, window.end, closures, dateISO, window)
      .filter((segment) => (
        segment.start <= nowMinutes
        && (segment.end === 23 * 60 + 59 ? nowMinutes <= segment.end : nowMinutes < segment.end)
      ))
      .map((segment) => ({ ...window, ...segment }))
  ));
}

// Return the next drop-in session (lap / family / senior) that starts strictly
// after `now`, scanning up to 7 days ahead. Skips facility-wide closed days.
// Returns `{ program, day, start }` (start in minutes-of-day) or null if none
// found within the window.
export function findNextDropIn(schedule, now, allowedTypes = null) {
  schedule = resolveActiveSchedule(schedule, now);
  if (!schedule || typeof schedule !== "object") return null;
  const sessions = Array.isArray(schedule.sessions) ? schedule.sessions : [];
  // Pull in derived closures so pre-season pools skip days that fall
  // outside the schedule's effective window when looking for the next
  // session. Without this, a pre-season pool would surface a session in
  // its yet-to-start schedule as "today" or a same-week day.
  const closures = allClosures(schedule);
  if (sessions.length === 0) return null;
  const allowed = normalizeAllowedTypes(allowedTypes);

  const normalized = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    if (!isDropInType(session.type)) continue;
    if (allowed && !allowed.has(session.type)) continue;
    const day = typeof session.day === "string" ? session.day.toLowerCase() : null;
    const start = parseHHMM(session.start);
    const end = parseHHMM(session.end);
    if (!day || !DAY_KEYS.includes(day) || start === null || end === null || end <= start) continue;
    normalized.push({ ...session, program: session.type, day, start, end });
  }
  if (normalized.length === 0) return null;

  const best = findNextSession(normalized, closures, now);
  if (!best) return null;
  return {
    program: best.session.program,
    day: best.session.day,
    start: best.session.start,
    ...(best.session.audience ? { audience: best.session.audience } : {}),
  };
}

// Block availability outside the verified date window. These internal
// boundaries must display as unverified, not as facility closures.
function derivedClosures(schedule) {
  const out = [];
  const start = schedule.effective_start || null;
  const end = schedule.effective_end || null;
  if (start) {
    const dayBefore = previousISODate(start);
    out.push({
      start: "0001-01-01",
      end: dayBefore,
      reason: `Schedule starts ${formatISODateHuman(start)}`,
      kind: "PRE_SEASON",
      transition_date: start,
    });
  }
  if (end) {
    const dayAfter = nextISODate(end);
    out.push({
      start: dayAfter,
      end: "9999-12-31",
      reason: `Schedule ended ${formatISODateHuman(end)}`,
      kind: "POST_SEASON",
      transition_date: end,
    });
  }
  return out;
}

function isScheduleBoundary(closure) {
  return closure?.kind === "PRE_SEASON" || closure?.kind === "POST_SEASON";
}

function shiftISODate(iso, delta) {
  // iso is "YYYY-MM-DD". Returns the date `delta` days away in the same
  // shape. All math is done in UTC so the runtime's local TZ never shifts
  // the calendar day (formatISODate reads local-time getters, so we must
  // not round-trip through it here).
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  const t = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) + delta * 86400000;
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function previousISODate(iso) {
  return shiftISODate(iso, -1);
}

function nextISODate(iso) {
  return shiftISODate(iso, 1);
}

function allClosures(schedule) {
  const explicit = Array.isArray(schedule.closures) ? schedule.closures : [];
  return [...explicit, ...derivedClosures(schedule)];
}

function nextOpenOffset(normalized, closures, now) {
  const todayKey = DAY_KEYS[now.getDay()];
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = normalized.filter((session) => session.day === todayKey);
  if (currentWindows(today, closures, now).length) return 0;
  const best = findNextSession(normalized, closures, now);
  if (!best) return Number.POSITIVE_INFINITY;
  return best.offset * 1440 + best.session.start - nowMinutes;
}

export function computeStatus(schedule, now, allowedTypes = null) {
  schedule = resolveActiveSchedule(schedule, now);
  const empty = statusResult(PLACEHOLDER, PLACEHOLDER);
  if (!schedule || typeof schedule !== "object") return empty;

  const sessions = Array.isArray(schedule.sessions) ? schedule.sessions : [];
  const allowed = normalizeAllowedTypes(allowedTypes);
  const closures = allClosures(schedule);
  const normalized = normalizeSessions(sessions, allowed);
  const openOffset = sessions.length === 0 || normalized.length === 0
    ? Number.POSITIVE_INFINITY
    : nextOpenOffset(normalized, closures, now);

  const activeClosure = findActiveClosure(closures, now);
  if (activeClosure) {
    const { nextKind, nextArgs } = closureNext(activeClosure);
    return statusResult(isScheduleBoundary(activeClosure) ? "CHECK" : "CLOSED", closureCopy(activeClosure), nextKind, nextArgs, { openOffset });
  }

  if (sessions.length === 0) {
    return statusResult("CHECK", "Schedule not yet verified", "not_verified", {}, { openOffset });
  }

  const todayKey = DAY_KEYS[now.getDay()];

  if (normalized.length === 0) return statusResult(PLACEHOLDER, PLACEHOLDER, "", {}, { openOffset });

  const running = currentWindows(normalized.filter((session) => session.day === todayKey), closures, now);
  const current = running.find((session) => !session.audience) ?? running[0];
  if (current) {
    return statusResult("OPEN", `Closes ${formatHHMM(current.end)}`, "closes", {
      time: formatHHMM(current.end),
    }, { openOffset: 0, bestWindow: { ...current, offset: 0 } });
  }

  const best = findNextSession(normalized, closures, now);
  if (!best) return statusResult("CLOSED", PLACEHOLDER, "", {}, { openOffset });

  const label = best.offset === 0
    ? `Opens ${formatHHMM(best.session.start)}`
    : `Opens ${best.session.day.slice(0, 3).toUpperCase()} ${formatHHMM(best.session.start)}`;

  return statusResult(
    "CLOSED",
    label,
    best.offset === 0 ? "opens_today" : "opens_day",
    { day: best.session.day, time: formatHHMM(best.session.start) },
    { openOffset, bestWindow: { ...best.session, offset: best.offset } },
  );
}

export function computeAccessStatus(schedule, now) {
  schedule = resolveActiveSchedule(schedule, now);
  const empty = statusResult(PLACEHOLDER, PLACEHOLDER);
  if (!schedule || typeof schedule !== "object") return empty;

  const hasAccessHours = normalizeAccessHours(schedule.access_hours).length > 0;
  const hasAccessExceptions = normalizeAccessExceptions(schedule.access_exceptions).length > 0;
  if (!hasAccessHours && !hasAccessExceptions) return empty;

  const closures = allClosures(schedule);
  const activeClosure = findActiveClosure(closures, now);
  if (activeClosure) {
    const { nextKind, nextArgs } = closureNext(activeClosure);
    return statusResult(isScheduleBoundary(activeClosure) ? "CHECK" : "CLOSED", closureCopy(activeClosure), nextKind, nextArgs);
  }

  const todayWindows = accessWindowsForDate(schedule, now);
  const current = currentWindows(todayWindows, closures, now)[0];
  if (current) {
    return statusResult("ACCESS", `Until ${formatHHMM(current.end)}`, "until", {
      time: formatHHMM(current.end),
    });
  }

  // An exception-only schedule doesn't establish hours on other dates.
  const status = hasAccessHours || todayWindows.length ? "CLOSED" : "CHECK";
  const best = findNextAccessWindow(schedule, closures, now);
  if (!best) return status === "CLOSED"
    ? statusResult(status, PLACEHOLDER)
    : statusResult(status, "OFFICIAL SITE", "official_site");
  const label = best.offset === 0
    ? `Access ${formatHHMM(best.access.start)}`
    : `Access ${DAY_KEYS[dateWithDayOffset(now, best.offset).getDay()].slice(0, 3).toUpperCase()} ${formatHHMM(best.access.start)}`;
  return statusResult(
    status,
    label,
    best.offset === 0 ? "access_today" : "access_day",
    { day: DAY_KEYS[dateWithDayOffset(now, best.offset).getDay()], time: formatHHMM(best.access.start) },
  );
}

export function computeNextOpenOffset(schedule, now, allowedTypes = null) {
  return computeStatus(schedule, now, allowedTypes).openOffset;
}

// A closure "blocks" a plan-ahead window only when it has no explicit
// start_time/end_time (i.e. it closes the whole day, not a partial-day
// slice) — partial-day closures instead carve segments out of the windows
// below via availableSegmentsAfterClosures.
function findBlockingWindowClosure(closures, dateISO, windowStart, windowEnd) {
  return closures.find((closure) => (
    !closure.physical_pool && closureOverlapsWindow(closure, dateISO, windowStart, windowEnd) &&
    (parseHHMM(closure.start_time) === null || parseHHMM(closure.end_time) === null)
  )) ?? null;
}

// Cut `windows` (each an object carrying at least {start, end}, in
// minutes-of-day) down to the segments closures leave open on `dateISO`,
// and attach how many of those minutes overlap [horizonStart, horizonEnd).
// `overlap > 0` is exactly the "end > horizonStart && start < horizonEnd"
// boundary check, so this also serves as the window-overlap filter.
function windowSegmentsWithOverlap(windows, closures, dateISO, horizonStart, horizonEnd) {
  return windows
    .flatMap((w) => availableSegmentsAfterClosures(w.start, w.end, closures, dateISO, w)
      .map((segment) => ({
        ...w,
        start: segment.start,
        end: segment.end,
        overlap: Math.min(segment.end, horizonEnd) - Math.max(segment.start, horizonStart),
      })))
    .filter((w) => w.overlap > 0);
}

export function computeWindowAvailability(schedule, horizon, allowedTypes = null) {
  if (horizon?.date) schedule = resolveActiveSchedule(schedule, horizon.date);
  if (!horizon || horizon.kind !== "window") {
    return boardResult({
      status: PLACEHOLDER,
      next: PLACEHOLDER,
      sortRank: Number.POSITIVE_INFINITY,
      openOffset: Number.POSITIVE_INFINITY,
      bestWindow: null,
    });
  }
  if (!schedule || typeof schedule !== "object") {
    return boardResult({
      status: "NO SESSION",
      next: PLACEHOLDER,
      sortRank: 3,
      openOffset: 3,
      bestWindow: null,
    });
  }

  const sessions = Array.isArray(schedule.sessions) ? schedule.sessions : [];
  const closures = allClosures(schedule);
  const blockingClosure = findBlockingWindowClosure(closures, horizon.date, horizon.start, horizon.end);

  if (isScheduleBoundary(blockingClosure)) {
    return boardResult({ status: "CHECK", next: closureCopy(blockingClosure), ...closureNext(blockingClosure),
      sortRank: 4, openOffset: 4, bestWindow: null });
  }
  if (blockingClosure) {
    return boardResult({
      status: "CLOSED",
      next: typeof blockingClosure.reason === "string"
        ? blockingClosure.reason.toUpperCase()
        : PLACEHOLDER,
      nextKind: typeof blockingClosure.reason === "string" ? "closure_reason" : "",
      nextArgs: typeof blockingClosure.reason === "string"
        ? {
          reason: blockingClosure.reason,
          reasonCode: typeof blockingClosure.reason_code === "string" ? blockingClosure.reason_code : "",
        }
        : {},
      sortRank: 4,
      openOffset: 4,
      bestWindow: null,
    });
  }

  if (sessions.length === 0) {
    return boardResult({
      status: "NO SESSION",
      next: "Schedule not verified",
      nextKind: "not_verified",
      nextArgs: {},
      sortRank: 3,
      openOffset: 3,
      bestWindow: null,
    });
  }

  const candidateSessions = normalizeSessions(sessions, allowedTypes)
    .filter((session) => isDropInType(session.type))
    .filter((session) => session.day === horizon.day);
  const normalized = windowSegmentsWithOverlap(
    candidateSessions,
    closures,
    horizon.date,
    horizon.start,
    horizon.end,
  ).sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return b.overlap - a.overlap;
  });

  if (normalized.length === 0) {
    return boardResult({
      status: "NO SESSION",
      next: PLACEHOLDER,
      sortRank: 3,
      openOffset: 3,
      bestWindow: null,
    });
  }

  const bestSession = normalized.find((session) => session.overlap >= MIN_USEFUL_WINDOW_OVERLAP_MINUTES) ?? normalized[0];
  const limited = bestSession.overlap < MIN_USEFUL_WINDOW_OVERLAP_MINUTES;
  return boardResult({
    status: limited ? "LIMITED" : "AVAILABLE",
    next: PLACEHOLDER,
    sortRank: limited ? 1 : 0,
    openOffset: limited ? 1 : 0,
    bestWindow: bestSession,
  });
}

export function computeAccessWindowAvailability(schedule, horizon) {
  if (horizon?.date) schedule = resolveActiveSchedule(schedule, horizon.date);
  if (!horizon || horizon.kind !== "window" || !schedule || typeof schedule !== "object") {
    return boardResult({ status: PLACEHOLDER, next: PLACEHOLDER, sortRank: 3, openOffset: 3 });
  }
  const accessHours = normalizeAccessHours(schedule.access_hours);
  const accessExceptions = normalizeAccessExceptions(schedule.access_exceptions);
  if (accessHours.length === 0 && accessExceptions.length === 0) {
    return boardResult({
      status: "CHECK",
      next: "OFFICIAL SITE",
      nextKind: "official_site",
      nextArgs: {},
      sortRank: 3,
      openOffset: 3,
    });
  }
  const closures = allClosures(schedule);
  const blockingClosure = findBlockingWindowClosure(closures, horizon.date, horizon.start, horizon.end);
  if (isScheduleBoundary(blockingClosure)) {
    return boardResult({ status: "CHECK", next: closureCopy(blockingClosure), ...closureNext(blockingClosure),
      sortRank: 4, openOffset: 4 });
  }
  if (blockingClosure) {
    return boardResult({ status: "CLOSED", next: PLACEHOLDER, sortRank: 4, openOffset: 4 });
  }

  const horizonDate = new Date(`${horizon.date}T00:00:00`);
  const horizonWindows = accessWindowsForDate(schedule, horizonDate);
  const overlaps = windowSegmentsWithOverlap(
    horizonWindows,
    closures,
    horizon.date,
    horizon.start,
    horizon.end,
  ).sort((a, b) => a.start - b.start);
  if (overlaps.length === 0) {
    const status = accessHours.length > 0 || horizonWindows.length > 0 ? "CLOSED" : "CHECK";
    return boardResult({ status, next: PLACEHOLDER, sortRank: 3, openOffset: 3 });
  }
  const access = overlaps[0];
  return boardResult({
    status: "ACCESS",
    next: `${formatHHMM(access.start)}-${formatHHMM(access.end)}`,
    sortRank: 2,
    openOffset: 2,
    bestWindow: access,
  });
}

export { PLACEHOLDER };

// Positive swim statuses exclude posted facility access (not swim sessions).
export const OPEN_STATUSES = new Set(["OPEN", "AVAILABLE", "LIMITED"]);

export function isBoardOpen(status, horizon) {
  return OPEN_STATUSES.has(status) || (status === "OCEAN" && horizon.kind === "point");
}

const EMPTY_DETAIL = Object.freeze({
  kind: "NOT_VERIFIED",
  activePrograms: [],
  activeSessions: [],
  activeUntil: null,
  nextDropIn: null,
  closureReason: null,
  is_drop_in: false,
});

// Normalize the session list into { day, type, start, end } with minute-of-day
// ints and lowercased day names. Skips malformed rows.
function normalizeSessions(sessions, allowedTypes = null) {
  const out = [];
  const allowed = normalizeAllowedTypes(allowedTypes);
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    const day = typeof session.day === "string" ? session.day.toLowerCase() : null;
    const type = typeof session.type === "string" ? session.type : null;
    if (allowed && !allowed.has(type)) continue;
    const start = parseHHMM(session.start);
    const end = parseHHMM(session.end);
    if (!day || !DAY_KEYS.includes(day) || !type || start === null || end === null) continue;
    if (end <= start) continue;
    out.push({ ...session, day, type, start, end });
  }
  return out;
}

function normalizeAccessHours(accessHours) {
  if (!Array.isArray(accessHours)) return [];
  const out = [];
  for (const access of accessHours) {
    if (!access || typeof access !== "object") continue;
    const day = typeof access.day === "string" ? access.day.toLowerCase() : null;
    const start = parseHHMM(access.start);
    const end = parseHHMM(access.end);
    const label = typeof access.label === "string" ? access.label : "Access";
    if (!day || !DAY_KEYS.includes(day) || start === null || end === null) continue;
    if (end <= start) continue;
    out.push({ day, start, end, label });
  }
  return out;
}

export function computeDetailStatus(schedule, now) {
  schedule = resolveActiveSchedule(schedule, now);
  if (!schedule || typeof schedule !== "object") return { ...EMPTY_DETAIL };

  const sessions = Array.isArray(schedule.sessions) ? schedule.sessions : [];
  // Date boundaries prevent stale hours from opening the pool, but do not
  // establish a facility closure.
  const closures = allClosures(schedule);

  const activeClosure = findActiveClosure(closures, now);
  if (activeClosure) {
    return {
      ...EMPTY_DETAIL,
      kind: isScheduleBoundary(activeClosure) ? "NOT_VERIFIED" : "CLOSED_TODAY",
      closureReason: typeof activeClosure.reason === "string" ? activeClosure.reason : null,
      closureReasonCode: typeof activeClosure.reason_code === "string" ? activeClosure.reason_code : null,
      closureKind: typeof activeClosure.kind === "string" ? activeClosure.kind : null,
      closureTransitionDate: typeof activeClosure.transition_date === "string" ? activeClosure.transition_date : null,
      closureStart: typeof activeClosure.start === "string" ? activeClosure.start : null,
      closureEnd: typeof activeClosure.end === "string" ? activeClosure.end : null,
      closureStartTime: typeof activeClosure.start_time === "string" ? activeClosure.start_time : null,
      closureEndTime: typeof activeClosure.end_time === "string" ? activeClosure.end_time : null,
      nextDropIn: activeClosure.kind === "POST_SEASON" ? null : findNextDropIn(schedule, now),
    };
  }

  const normalized = normalizeSessions(sessions);
  if (normalized.length === 0) {
    return { ...EMPTY_DETAIL, kind: "NOT_VERIFIED" };
  }

  const todayKey = DAY_KEYS[now.getDay()];
  const todayAll = normalized.filter((s) => s.day === todayKey);
  const todayDropIn = todayAll.filter((s) => isDropInType(s.type));

  const activeDropIn = currentWindows(todayDropIn, closures, now);
  if (activeDropIn.length > 0) {
    return {
      ...EMPTY_DETAIL,
      kind: "OPEN",
      activePrograms: [...new Set(activeDropIn.map((s) => s.type))],
      activeSessions: activeDropIn
        .map(({ type, audience }) => ({ type, audience }))
        .filter((a, index, all) => index === all.findIndex((b) => b.type === a.type && b.audience === a.audience)),
      activeUntil: Math.min(...activeDropIn.map((s) => s.end)),
      is_drop_in: true,
      nextDropIn: findNextDropIn(schedule, now),
    };
  }

  if (todayDropIn.length === 0 && todayAll.length > 0) {
    return {
      ...EMPTY_DETAIL,
      kind: "NO_DROPIN_TODAY",
      nextDropIn: findNextDropIn(schedule, now),
    };
  }

  const anyDropInThisWeek = normalized.some((s) => isDropInType(s.type));
  if (!anyDropInThisWeek) {
    return { ...EMPTY_DETAIL, kind: "NO_DROPIN_WEEK" };
  }

  return {
    ...EMPTY_DETAIL,
    kind: "CLOSED_HOURS",
    nextDropIn: findNextDropIn(schedule, now),
  };
}


export function sessionsForDate(schedule, now) {
  const active = resolveActiveSchedule(schedule, now);
  if (!active) return [];
  const dateISO = formatISODate(now);
  const normalized = normalizeSessions(active.sessions || []).filter((session) => session.day === DAY_KEYS[now.getDay()]);
  return normalized
    .flatMap((session) => availableSegmentsAfterClosures(session.start, session.end, allClosures(active), dateISO, session)
      .map((segment) => ({ ...session, ...segment })))
    .sort((left, right) => left.start - right.start);
}

// What one calendar date offers. "unverified" means no reviewed schedule
// covers the date, which is different from a closure or a day without swims.
// "access" is facility hours only; it never counts as swimming.
export function dayOutlook(schedule, date) {
  const active = resolveActiveSchedule(schedule, date);
  const sessions = sessionsForDate(schedule, date).filter((session) => isDropInType(session.type));
  const outlook = { state: "unverified", sessions, access: [], closure: null };
  if (sessions.length > 0) return { ...outlook, state: "swims" };
  if (!active) return outlook;
  const dateISO = formatISODate(date);
  const closures = allClosures(active);
  // Announced closures come before the schedule's own date boundaries.
  const closure = findBlockingWindowClosure(closures, dateISO, 0, 1440);
  if (closure) return isScheduleBoundary(closure) ? outlook : { ...outlook, state: "closed", closure };
  if (hasNonEmptyArray(active, "sessions")) return { ...outlook, state: "no_swims" };
  const access = accessWindowsForDate(active, date).flatMap((window) => (
    availableSegmentsAfterClosures(window.start, window.end, closures, dateISO, window)
      .map((segment) => ({ ...window, ...segment }))
  ));
  if (access.length > 0) return { ...outlook, state: "access", access };
  // Weekly facility hours that skip this day mean the facility is closed.
  return hasNonEmptyArray(active, "access_hours") ? { ...outlook, state: "closed" } : outlook;
}

// Swims most visitors can join. Senior and Parent and Tot swims have limits.
function generalSwimsLeft(schedule, now) {
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return sessionsForDate(schedule, now)
    .filter(({ type, audience, end }) => (type === "lap_swim" || type === "family_swim") && !audience && end > nowMinutes)
    .map((swim) => ({ swim, open: swim.start <= nowMinutes }));
}

export function generalSwimNow(schedule, now) {
  return generalSwimsLeft(schedule, now).some(({ open }) => open);
}

// Other pools with a verified lap or family swim left today: open ones first,
// then the nearest. Pools without verified hours are left out, so an empty
// list never means that everything is closed.
export function swimsNearby(pools, here, now, limit = 3) {
  const origin = { latitude: here.lat, longitude: here.lng };
  return pools
    .filter(({ slug }) => slug !== here.slug)
    .flatMap((pool) => {
      const [best] = generalSwimsLeft(pool, now).sort((a, b) => b.open - a.open
        || (a.open ? Number(b.swim.type === "lap_swim") - Number(a.swim.type === "lap_swim") : 0)
        || a.swim.start - b.swim.start);
      return best ? [{ slug: pool.slug, name: pool.name, miles: distanceMiles(origin, pool), ...best }] : [];
    })
    .sort((a, b) => b.open - a.open || a.miles - b.miles)
    .slice(0, limit);
}

// What a pool page told its visitor, for analytics. Each field answers one
// question; a combined status could not separate "expired" from "closed".
export function describeAnswer(schedule, now) {
  const active = resolveActiveSchedule(schedule, now);
  const today = formatISODate(now);
  const end = active?.effective_end || null;
  const trust = !active ? "unverified"
    : end && end < today ? "expired"
      : active.effective_start && active.effective_start > today ? "not_started"
        : "verified";
  const answer = {
    schedule: trust,
    days_left: end ? Math.round((Date.parse(end) - Date.parse(today)) / 86_400_000) : null,
  };
  const tomorrow = dayOutlook(schedule, dateWithDayOffset(now, 1)).state;
  if (!scheduleHasSessions(schedule, now) && scheduleHasAccessSchedule(schedule, now)) {
    const swim = { ACCESS: "access_open", CLOSED: "access_closed" }[computeAccessStatus(schedule, now).status] || "unknown";
    return { ...answer, basis: "access", swim, tomorrow };
  }
  const outlook = dayOutlook(schedule, now);
  return { ...answer, basis: "swim", swim: swimAnswer(outlook, schedule, now), tomorrow };
}

function swimAnswer(outlook, schedule, now) {
  if (outlook.state === "unverified") return "unknown";
  if (outlook.state !== "swims") return outlook.state;
  if (generalSwimNow(schedule, now)) return "open_now";
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  if (outlook.sessions.some(({ start, end }) => start <= nowMinutes && nowMinutes < end)) return "restricted_now";
  return outlook.sessions.some(({ start }) => start > nowMinutes) ? "later_today" : "done_today";
}

function distanceMiles(origin, spot) {
  if (!Number.isFinite(spot.lat) || !Number.isFinite(spot.lng)) return Infinity;
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitude = radians(spot.lat - origin.latitude);
  const longitude = radians(spot.lng - origin.longitude);
  const arc = Math.sin(latitude / 2) ** 2
    + Math.cos(radians(origin.latitude)) * Math.cos(radians(spot.lat)) * Math.sin(longitude / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

function evaluateSpot(spot, horizon, now, allowedTypes) {
  if (spot.type === "open_water") {
    const window = horizon.kind === "window";
    return { status: "OCEAN", next: window ? "CHECK CONDITIONS" : PLACEHOLDER,
      sortRank: window ? 2 : 0, openOffset: window ? 2 : 0 };
  }
  const asOf = horizon.kind === "window" ? horizon.date : now;
  const hasSwimStatus = scheduleHasSessions(spot.schedule, asOf)
    || resolveActiveSchedule(spot.schedule, asOf)?.schedule_basis === "temporarily_closed";
  if (horizon.kind === "window") {
    return hasSwimStatus
      ? computeWindowAvailability(spot.schedule, horizon, allowedTypes)
      : computeAccessWindowAvailability(spot.schedule, horizon);
  }
  if (hasSwimStatus) return computeStatus(spot.schedule, now, allowedTypes);
  if (scheduleHasAccessSchedule(spot.schedule, asOf)) return computeAccessStatus(spot.schedule, now);
  return spot.accessMode !== "public"
    ? { status: "CHECK", next: "OFFICIAL SITE", nextKind: "official_site", sortRank: 2, openOffset: Infinity }
    : { status: PLACEHOLDER, next: PLACEHOLDER, sortRank: 2, openOffset: Infinity };
}

// A board decision is derived from a decoded catalog, query, and absolute
// instant. DOM renderers, map markers, and the hero count share this snapshot.
// The schedule helpers still own date-window selection and closure policy.
export function evaluateBoard(spots, query, instant) {
  const now = pacificWallClockDate(instant);
  const horizon = resolveHorizon(query.horizon, now);
  const asOf = horizon.kind === "window" ? horizon.date : now;
  const allowedTypes = isDropInType(query.type) ? [query.type] : null;
  const baseline = spots.map((spot, index) => {
    const active = resolveActiveSchedule(spot.schedule, asOf);
    const matchesType = !query.type || (query.type === "open_water"
      ? spot.type === "open_water"
      : spot.type === "pool" && isDropInType(query.type)
        && Array.isArray(active?.sessions) && active.sessions.some((session) => session?.type === query.type));
    const result = evaluateSpot({ accessMode: "public", ...spot }, horizon, now, allowedTypes);
    return {
      ...spot, result, index,
      sessionBased: scheduleHasSessions(spot.schedule, asOf),
      hidden: !matchesType || (!query.includeMemberships && (spot.accessMode || "public") !== "public"),
    };
  });
  const poolFirst = (left, right) => Number(left.type !== "pool") - Number(right.type !== "pool");
  baseline.sort((left, right) => {
    const group = poolFirst(left, right);
    if (group) return group;
    if (left.result.sortRank !== right.result.sortRank) return left.result.sortRank - right.result.sortRank;
    const a = (left.label || left.name || "").toUpperCase();
    const b = (right.label || right.name || "").toUpperCase();
    return a < b ? -1 : a > b ? 1 : left.index - right.index;
  });
  const ranked = baseline.map((entry, baselineRank) => ({ ...entry, baselineRank }));
  const visible = ranked.filter((entry) => !entry.hidden);
  if (query.sort?.kind === "distance") {
    visible.sort((left, right) => poolFirst(left, right)
      || distanceMiles(query.sort.coords, left) - distanceMiles(query.sort.coords, right)
      || left.baselineRank - right.baselineRank);
  } else if (query.sort?.kind === "open") {
    visible.sort((left, right) => poolFirst(left, right)
      || left.result.openOffset - right.result.openOffset
      || left.baselineRank - right.baselineRank);
  }
  return {
    instant, horizon,
    entries: [...visible, ...ranked.filter((entry) => entry.hidden)],
    summary: {
      visibleCount: visible.length,
      openCount: visible.filter(({ result }) => isBoardOpen(result.status, horizon)).length,
    },
  };
}
