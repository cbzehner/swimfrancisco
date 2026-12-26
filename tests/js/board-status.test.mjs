// Pure helpers for the board. Node's built-in node:test runner —
// no Vitest, no Jest, no jsdom. DOM-mutating logic is kept in board.js; the branching that matters lives in board.mjs and is tested
// against plain arrays.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { splitFrontMatter } from "../../scripts/lib/spot-frontmatter.mjs";

import {
  computeStatus,
  sessionsForDate,
  computeAccessStatus,
  computeAccessWindowAvailability,
  computeDetailStatus,
  computeWindowAvailability,
  computeNextOpenOffset,
  dayOutlook,
  describeAnswer,
  findActiveClosure,
  findNextDropIn,
  formatHHMM,
  generalSwimNow,
  getHorizonOptions,
  PLACEHOLDER,
  resolveActiveSchedule,
  resolveHorizon,
  swimsNearby,
} from "../../static/js/helpers/board.mjs";

const koretPath = new URL("../../content/spots/koret-center.md", import.meta.url);
const { front: koretFront } = splitFrontMatter(readFileSync(koretPath, "utf8"), koretPath.pathname);
function assertWithdrawnKoretHours(schedules) {
  // A reviewed successor may legitimately prune every old window.
  const history = { schedules: schedules.filter((window) => window.effective_start < "2026-10-22") };
  for (const window of history.schedules) {
    assert.ok(window.effective_end && window.effective_end <= "2026-10-21", "Withdrawn Koret hours must end by October 21");
    assert.equal(new Date(window.effective_end).toISOString().slice(0, 10), window.effective_end);
  }
  // just pins TZ=America/Los_Angeles for these wall-clock fixtures.
  for (const dateTime of [
    "2026-11-07T10:00:00", "2026-10-22T00:00:00", "2026-11-09T10:00:00",
    "2027-01-01T10:00:00", "2027-01-30T10:00:00", "2027-06-05T10:00:00",
  ]) {
    const now = new Date(dateTime);
    const board = computeStatus(history, now);
    assert.equal(board.status, history.schedules.length ? "CHECK" : PLACEHOLDER, dateTime);
    if (history.schedules.length) {
      assert.equal(board.nextKind, "schedule_ended");
      assert.deepEqual(board.nextArgs, { iso: resolveActiveSchedule(history, now).effective_end });
    }
    const detail = computeDetailStatus(history, now);
    assert.equal(detail.kind, "NOT_VERIFIED");
    assert.equal(detail.nextDropIn, null);
    assert.equal(findNextDropIn(history, now), null);
    const horizon = { kind: "window", date: dateTime.slice(0, 10),
      day: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][now.getDay()],
      start: 0, end: 24 * 60 };
    const planned = computeWindowAvailability(history, horizon);
    assert.equal(planned.status, history.schedules.length ? "CHECK" : "NO SESSION");
    assert.equal(planned.bestWindow, null);
  }
}

test("Koret's withdrawn hours never supply swimming after the closure observation", () => {
  assertWithdrawnKoretHours(koretFront.extra.schedules);
});

test("Koret's withdrawal permits reopening after pruning but rejects stale hours", () => {
  // Synthetic fixtures, not official reopening dates or hours.
  const reopening = { effective_start: "2027-01-09", effective_end: "2027-01-22",
    sessions: [{ day: "saturday", type: "lap_swim", start: "09:00", end: "11:00" }] };
  assertWithdrawnKoretHours([reopening]);
  assert.equal(computeStatus({ schedules: [reopening] }, new Date("2027-01-09T10:00:00")).status, "OPEN");
  assertWithdrawnKoretHours([{ ...reopening, effective_start: "2026-08-12", effective_end: "2026-10-21" }]);
  for (const end of [undefined, "2027-01-08"]) {
    assert.throws(() => assertWithdrawnKoretHours([{ ...reopening, effective_start: "2026-08-12", effective_end: end }]), /Withdrawn Koret hours must end/);
  }
});

function boardShape(partial) {
  return {
    nextKind: "",
    nextArgs: {},
    bestWindow: null,
    openOffset: partial.sortRank,
    ...partial,
  };
}

test("computeStatus uses 'Closed through' for inclusive end dates", () => {
  // Closure spans 2026-04-15..2026-04-20 inclusive. Today is 2026-04-17.
  // The pool is closed today and reopens on 2026-04-21, so the end date
  // in the copy describes the last closed day, not the first open day.
  const now = new Date("2026-04-17T10:00:00");
  const schedule = {
    sessions: [],
    closures: [
      { start: "2026-04-15", end: "2026-04-20", reason: "maintenance" },
    ],
  };
  const { status, next } = computeStatus(schedule, now);
  assert.equal(status, "CLOSED");
  assert.equal(
    next,
    "Closed through Apr 20, 2026",
    "inclusive end date must read 'through', not 'until'",
  );
});

test("current session and access end times stop at the next partial closure", () => {
  const schedule = {
    sessions: [{ day: "thursday", type: "lap_swim", start: "11:00", end: "15:00" }],
    access_hours: [{ day: "thursday", start: "09:00", end: "17:00" }],
    closures: [{ start: "2026-09-24", end: "2026-09-24", start_time: "12:00", end_time: "14:00" }],
  };
  const before = new Date("2026-09-24T11:59:00");
  assert.equal(computeStatus(schedule, before).next, "Closes 12:00");
  assert.equal(computeDetailStatus(schedule, before).activeUntil, 12 * 60);
  assert.equal(computeAccessStatus(schedule, before).next, "Until 12:00");

  const during = new Date("2026-09-24T12:00:00");
  assert.equal(computeStatus(schedule, during).status, "CLOSED");
  assert.equal(computeDetailStatus(schedule, during).kind, "CLOSED_TODAY");
  assert.equal(computeAccessStatus(schedule, during).status, "CLOSED");

  const reopened = new Date("2026-09-24T14:00:00");
  assert.equal(computeStatus(schedule, reopened).next, "Closes 15:00");
  assert.equal(computeDetailStatus(schedule, reopened).activeUntil, 15 * 60);
  assert.equal(computeAccessStatus(schedule, reopened).next, "Until 17:00");
});

test("computeAccessStatus reports facility access without verified swim sessions", () => {
  const now = new Date("2026-04-14T06:00:00"); // Tuesday
  const schedule = {
    sessions: [],
    access_hours: [
      { day: "tuesday", start: "05:30", end: "20:30", label: "Facility hours" },
    ],
    closures: [],
  };
  const result = computeAccessStatus(schedule, now);
  assert.equal(result.status, "ACCESS");
  assert.equal(result.next, "Until 20:30");
  assert.equal(result.nextKind, "until");
});

test("computeAccessStatus lets date-specific access exceptions override weekly hours", () => {
  const schedule = {
    sessions: [],
    access_hours: [
      { day: "monday", start: "06:00", end: "20:30", label: "Pool hours" },
    ],
    access_exceptions: [
      { date: "2026-05-25", start: "07:30", end: "13:30", label: "Holiday pool hours", reason: "Memorial Day" },
    ],
    closures: [],
  };

  const beforeHolidayWindow = computeAccessStatus(schedule, new Date("2026-05-25T07:00:00"));
  assert.equal(beforeHolidayWindow.status, "CLOSED");
  assert.equal(beforeHolidayWindow.next, "Access 07:30");
  assert.equal(beforeHolidayWindow.nextKind, "access_today");

  const afterHolidayWindow = computeAccessStatus(schedule, new Date("2026-05-25T14:00:00"));
  assert.equal(afterHolidayWindow.status, "CLOSED");
  assert.equal(afterHolidayWindow.next, "Access MON 06:00");
  assert.equal(afterHolidayWindow.nextKind, "access_day");
});

test("posted access is closed after the last window while the schedule is still valid", () => {
  const schedule = {
    effective_start: "2026-04-14", effective_end: "2026-04-14",
    access_hours: [{ day: "tuesday", start: "09:00", end: "12:00" }],
  };
  assert.equal(computeAccessStatus(schedule, new Date("2026-04-14T12:00:00")).status, "CLOSED");
  assert.equal(computeAccessStatus(schedule, new Date("2026-04-15T12:00:00")).status, "CHECK");
  const afternoon = resolveHorizon("this-afternoon", new Date("2026-04-14T10:00:00"));
  assert.equal(computeAccessWindowAvailability(schedule, afternoon).status, "CLOSED");
});

test("midnight-closing access encoded as 23:59 stays open through 23:59", () => {
  const schedule = { access_hours: [{ day: "tuesday", start: "05:00", end: "23:59" }] };
  assert.equal(computeAccessStatus(schedule, new Date("2026-04-14T23:59:00")).status, "ACCESS");
  assert.equal(computeAccessStatus(schedule, new Date("2026-04-15T00:00:00")).status, "CLOSED");
});

test("plan-ahead includes an 11:00 session, clamps in-progress horizons to now, and has contiguous windows", () => {
  const now = new Date("2026-04-14T11:00:00");
  const schedule = { sessions: [{ day: "tuesday", type: "lap_swim", start: "11:00", end: "12:00" }] };
  assert.equal(computeWindowAvailability(schedule, resolveHorizon("this-morning", now)).status, "AVAILABLE");
  for (const day of ["this", "tomorrow"]) {
    const [morning, afternoon, evening] = ["morning", "afternoon", "evening"].map((part) => resolveHorizon(`${day}-${part}`, now));
    assert.equal(morning.end, afternoon.start);
    assert.equal(afternoon.end, evening.start);
  }
  const at1130 = new Date("2026-04-14T11:30:00");
  const endedMorning = { sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:00" }] };
  assert.equal(computeWindowAvailability(endedMorning, resolveHorizon("this-morning", at1130)).status, "NO SESSION");
  const mixedMorning = {
    sessions: [
      { day: "tuesday", type: "lap_swim", start: "07:30", end: "09:00" },
      { day: "tuesday", type: "lap_swim", start: "11:15", end: "13:30" },
    ],
  };
  const picked = computeWindowAvailability(mixedMorning, resolveHorizon("this-morning", at1130));
  assert.equal(picked.bestWindow.start, 11 * 60 + 15);
  const at1325 = new Date("2026-04-14T13:25:00");
  const tailAndFullAfternoon = {
    sessions: [
      { day: "tuesday", type: "lap_swim", start: "12:00", end: "13:30" },
      { day: "tuesday", type: "lap_swim", start: "14:00", end: "15:30" },
    ],
  };
  const afternoonPicked = computeWindowAvailability(tailAndFullAfternoon, resolveHorizon("this-afternoon", at1325));
  assert.equal(afternoonPicked.status, "AVAILABLE");
  assert.equal(afternoonPicked.bestWindow.start, 14 * 60);
});

test("computeAccessWindowAvailability uses access hours for plan-ahead windows", () => {
  const horizon = {
    kind: "window",
    day: "tuesday",
    date: "2026-04-14",
    start: 6 * 60,
    end: 11 * 60,
  };
  const schedule = {
    sessions: [],
    access_hours: [
      { day: "tuesday", start: "05:30", end: "20:30", label: "Facility hours" },
    ],
    closures: [],
  };
  const weekly = computeAccessWindowAvailability(schedule, horizon);
  assert.equal(weekly.status, "ACCESS");
  assert.equal(weekly.next, "05:30-20:30");
  assert.equal(weekly.sortRank, 2);
  assert.equal(weekly.openOffset, 2);
  assert.equal(weekly.bestWindow.start, 5 * 60 + 30);
});

test("computeAccessWindowAvailability uses access exceptions for plan-ahead windows", () => {
  const horizon = {
    kind: "window",
    day: "monday",
    date: "2026-05-25",
    start: 6 * 60,
    end: 11 * 60,
  };
  const schedule = {
    sessions: [],
    access_hours: [
      { day: "monday", start: "06:00", end: "20:30", label: "Pool hours" },
    ],
    access_exceptions: [
      { date: "2026-05-25", start: "07:30", end: "13:30", label: "Holiday pool hours", reason: "Memorial Day" },
    ],
    closures: [],
  };
  const holiday = computeAccessWindowAvailability(schedule, horizon);
  assert.equal(holiday.status, "ACCESS");
  assert.equal(holiday.next, "07:30-13:30");
  assert.equal(holiday.sortRank, 2);
  assert.equal(holiday.openOffset, 2);
  assert.equal(holiday.bestWindow.start, 7 * 60 + 30);
});

test("computeStatus honors closures", () => {
  const now = new Date("2026-04-17T10:00:00");
  const schedule = {
    sessions: [
      { day: "friday", type: "lap_swim", start: "09:00", end: "11:00" },
    ],
    closures: [
      { start: "2026-04-17", end: "2026-04-17", reason: "training", reason_code: "staff_training" },
    ],
  };
  const { status, next, nextKind, nextArgs } = computeStatus(schedule, now);
  assert.equal(status, "CLOSED");
  assert.equal(next, "training");
  assert.equal(nextKind, "closure_reason");
  assert.deepEqual(nextArgs, { reason: "training", reasonCode: "staff_training" });
});

const DROP_IN_SCHEDULE = {
  sessions: [
    { day: "tuesday",  type: "lap_swim",    start: "07:00", end: "08:00" },
    { day: "tuesday",  type: "family_swim", start: "14:30", end: "15:30" },
    { day: "wednesday",type: "lap_swim",    start: "09:00", end: "10:15" },
  ],
  closures: [],
};

test("findNextDropIn returns the next drop-in later today", () => {
  const now = new Date("2026-04-14T10:00:00"); // Tuesday 10:00 local
  const next = findNextDropIn(DROP_IN_SCHEDULE, now);
  assert.deepEqual(next, { program: "family_swim", day: "tuesday", start: 14 * 60 + 30 });
});

test("findNextDropIn honors allowed program types", () => {
  const now = new Date("2026-04-14T10:00:00"); // Tuesday 10:00 local
  const next = findNextDropIn(DROP_IN_SCHEDULE, now, ["lap_swim"]);
  assert.deepEqual(next, { program: "lap_swim", day: "wednesday", start: 9 * 60 });
});

test("findNextDropIn rolls to tomorrow after today's last drop-in", () => {
  const now = new Date("2026-04-14T17:00:00"); // Tuesday 17:00, after all Tue drop-ins
  const next = findNextDropIn(DROP_IN_SCHEDULE, now);
  assert.deepEqual(next, { program: "lap_swim", day: "wednesday", start: 9 * 60 });
});

test("findNextDropIn skips facility-wide closed days", () => {
  const withClosure = {
    sessions: [
      { day: "tuesday", type: "lap_swim", start: "07:00", end: "08:00" },
      { day: "wednesday", type: "lap_swim", start: "09:00", end: "10:15" },
    ],
    closures: [
      { start: "2026-04-14", end: "2026-04-14", reason: "training" }, // Tuesday
    ],
  };
  const now = new Date("2026-04-14T06:00:00");
  const next = findNextDropIn(withClosure, now);
  assert.deepEqual(next, { program: "lap_swim", day: "wednesday", start: 9 * 60 });
});

test("findNextDropIn rolls to the same weekday one week away", () => {
  // Only drop-in on Wednesday; today is Wednesday and the session has
  // ended. Must not return null — must roll to next Wednesday.
  const wednesdayOnly = {
    sessions: [
      { day: "wednesday", type: "lap_swim", start: "09:00", end: "10:15" },
    ],
    closures: [],
  };
  const now = new Date("2026-04-15T11:00:00"); // Wed after session ended
  const next = findNextDropIn(wednesdayOnly, now);
  assert.deepEqual(next, { program: "lap_swim", day: "wednesday", start: 9 * 60 });
});

const BASIC_SCHEDULE = {
  sessions: [
    { day: "tuesday", type: "lap_swim",    start: "07:00", end: "08:00" },
    { day: "tuesday", type: "lap_swim",    start: "12:30", end: "14:00" },
    { day: "tuesday", type: "family_swim", start: "14:30", end: "15:30" },
    { day: "wednesday", type: "lap_swim", start: "09:00", end: "10:15" },
  ],
  closures: [],
};

const FILTERED_STATUS_SCHEDULE = {
  sessions: [
    { day: "tuesday", type: "lap_swim", start: "07:00", end: "08:00" },
    { day: "tuesday", type: "family_swim", start: "14:30", end: "15:30" },
    { day: "wednesday", type: "lap_swim", start: "09:00", end: "10:15" },
    { day: "wednesday", type: "family_swim", start: "13:00", end: "14:00" },
  ],
  closures: [],
};

test("computeStatus honors a family-only filter", () => {
  const now = new Date("2026-04-14T15:40:00"); // Tue after family ended
  const { status, next } = computeStatus(FILTERED_STATUS_SCHEDULE, now, ["family_swim"]);
  assert.equal(status, "CLOSED");
  assert.equal(next, "Opens WED 13:00");
});

test("computeStatus honors a lap-only filter", () => {
  const now = new Date("2026-04-14T14:40:00"); // Tue during family, no lap active
  const { status, next } = computeStatus(FILTERED_STATUS_SCHEDULE, now, ["lap_swim"]);
  assert.equal(status, "CLOSED");
  assert.equal(next, "Opens WED 09:00");
});

test("computeStatus treats multiple active program filters as a union", () => {
  const now = new Date("2026-04-14T14:40:00"); // Tue during family
  const { status, next } = computeStatus(FILTERED_STATUS_SCHEDULE, now, ["lap_swim", "family_swim"]);
  assert.equal(status, "OPEN");
  assert.equal(next, "Closes 15:30");
});

test("computeStatus rolls filtered programs to the same weekday one week away", () => {
  const wednesdayFamilyOnly = {
    sessions: [
      { day: "wednesday", type: "family_swim", start: "14:00", end: "15:00" },
    ],
    closures: [],
  };
  const now = new Date("2026-04-15T16:00:00"); // Wed after the family block ended
  const { status, next } = computeStatus(wednesdayFamilyOnly, now, ["family_swim"]);
  assert.equal(status, "CLOSED");
  assert.equal(next, "Opens WED 14:00");
});

test("computeNextOpenOffset returns zero for a currently open session", () => {
  const now = new Date("2026-04-14T13:00:00"); // Tuesday
  assert.equal(computeNextOpenOffset(BASIC_SCHEDULE, now), 0);
});

test("computeNextOpenOffset returns minutes until the next session", () => {
  const now = new Date("2026-04-14T08:30:00"); // Tuesday
  assert.equal(computeNextOpenOffset(BASIC_SCHEDULE, now), 4 * 60);
});

test("computeNextOpenOffset honors allowed program types", () => {
  const now = new Date("2026-04-14T13:00:00"); // Tuesday during lap
  assert.equal(computeNextOpenOffset(BASIC_SCHEDULE, now, ["family_swim"]), 90);
});

test("computeNextOpenOffset puts schedules without upcoming sessions at the tail", () => {
  const now = new Date("2026-04-14T13:00:00");
  assert.equal(
    computeNextOpenOffset({ sessions: [], closures: [] }, now),
    Number.POSITIVE_INFINITY,
  );
});

test("computeNextOpenOffset respects effective-window closures", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
    effective_start: "2026-05-12",
    effective_end: "2026-06-06",
  };

  const before = new Date("2026-05-05T08:00:00");
  assert.equal(computeNextOpenOffset(schedule, before), 7 * 1440 - 30);

  const after = new Date("2026-06-09T08:00:00");
  assert.equal(computeNextOpenOffset(schedule, after), Number.POSITIVE_INFINITY);
});

test("computeDetailStatus OPEN during a single drop-in session", () => {
  const now = new Date("2026-04-14T13:00:00"); // Tue 13:00 — inside lap 12:30-14:00
  const r = computeDetailStatus(BASIC_SCHEDULE, now);
  assert.equal(r.kind, "OPEN");
  assert.deepEqual(r.activePrograms, ["lap_swim"]);
  assert.equal(r.activeUntil, 14 * 60);
  assert.equal(r.is_drop_in, true);
  assert.equal(r.closureReason, null);
});

test("computeDetailStatus CLOSED_HOURS between sessions with next drop-in today", () => {
  const now = new Date("2026-04-14T08:30:00"); // Tue 08:30 — after 07-08 lap, before 12:30 lap
  const r = computeDetailStatus(BASIC_SCHEDULE, now);
  assert.equal(r.kind, "CLOSED_HOURS");
  assert.deepEqual(r.activePrograms, []);
  assert.equal(r.activeUntil, null);
  assert.equal(r.is_drop_in, false);
  assert.deepEqual(r.nextDropIn, { program: "lap_swim", day: "tuesday", start: 12 * 60 + 30 });
});

test("computeDetailStatus CLOSED_TODAY for facility-wide closure", () => {
  const withClosure = {
    sessions: BASIC_SCHEDULE.sessions,
    closures: [{ start: "2026-04-14", end: "2026-04-14", reason: "In-service training", reason_code: "in_service_training" }],
  };
  const now = new Date("2026-04-14T10:00:00");
  const r = computeDetailStatus(withClosure, now);
  assert.equal(r.kind, "CLOSED_TODAY");
  assert.equal(r.closureReason, "In-service training");
  assert.equal(r.closureReasonCode, "in_service_training");
  assert.equal(r.is_drop_in, false);
  assert.equal(r.nextDropIn.day, "wednesday");
});

test("computeDetailStatus boundary: now === start is OPEN", () => {
  // Tue 07:00 exactly — first minute of the 07:00-08:00 lap session.
  const now = new Date("2026-04-14T07:00:00");
  const r = computeDetailStatus(BASIC_SCHEDULE, now);
  assert.equal(r.kind, "OPEN");
  assert.deepEqual(r.activePrograms, ["lap_swim"]);
});

test("computeDetailStatus boundary: now === end is CLOSED_HOURS", () => {
  // Tue 08:00 exactly — the 07:00-08:00 session has ended (half-open
  // interval). Next session is 12:30 same day.
  const now = new Date("2026-04-14T08:00:00");
  const r = computeDetailStatus(BASIC_SCHEDULE, now);
  assert.equal(r.kind, "CLOSED_HOURS");
  assert.deepEqual(r.nextDropIn, { program: "lap_swim", day: "tuesday", start: 12 * 60 + 30 });
});

test("computeDetailStatus surfaces an active closure even when sessions are empty", () => {
  // Sava (closed for repairs, no sessions on file) should render its
  // closure reason — not the generic "SCHEDULE NOT YET VERIFIED" that
  // hides the actual signal. NOT_VERIFIED is reserved for pools with
  // no sessions AND no active closure.
  const closedForRepairs = {
    sessions: [],
    closures: [{ start: "2026-04-14", end: "2026-04-14", reason: "training", reason_code: "staff_training" }],
  };
  const now = new Date("2026-04-14T10:00:00");
  const r = computeDetailStatus(closedForRepairs, now);
  assert.equal(r.kind, "CLOSED_TODAY");
  assert.equal(r.closureReason, "training");
  assert.equal(r.closureReasonCode, "staff_training");
});

test("computeDetailStatus NOT_VERIFIED when sessions array is empty", () => {
  const schedule = { sessions: [], closures: [] };
  const now = new Date("2026-04-14T10:00:00");
  const r = computeDetailStatus(schedule, now);
  assert.equal(r.kind, "NOT_VERIFIED");
  assert.equal(r.nextDropIn, null);
});

test("computeDetailStatus concurrent drop-in (Balboa Wednesday case)", () => {
  const balboaWed = {
    sessions: [
      { day: "wednesday", type: "lap_swim",    start: "12:30", end: "15:00" },
      { day: "wednesday", type: "family_swim", start: "14:00", end: "15:00" },
    ],
    closures: [],
  };
  const now = new Date("2026-04-15T14:30:00"); // Wed 14:30 — both active
  const r = computeDetailStatus(balboaWed, now);
  assert.equal(r.kind, "OPEN");
  assert.deepEqual(r.activePrograms.sort(), ["family_swim", "lap_swim"]);
  assert.equal(r.activeUntil, 15 * 60);
  assert.equal(r.is_drop_in, true);
});

test("computeDetailStatus respects local wall-clock across DST transitions", () => {
  const schedule = {
    sessions: [
      { day: "sunday", type: "lap_swim", start: "10:00", end: "11:00" },
    ],
    closures: [],
  };
  // 2026-03-08 is the US "spring forward" Sunday. At 10:30 LOCAL time the
  // session should be active regardless of the UTC offset shift.
  const springForward = new Date("2026-03-08T10:30:00");
  const r1 = computeDetailStatus(schedule, springForward);
  assert.equal(r1.kind, "OPEN", "spring-forward Sunday 10:30 should be OPEN");

  // 2026-11-01 is "fall back" Sunday; 10:30 local again.
  const fallBack = new Date("2026-11-01T10:30:00");
  const r2 = computeDetailStatus(schedule, fallBack);
  assert.equal(r2.kind, "OPEN", "fall-back Sunday 10:30 should be OPEN");
});

test("getHorizonOptions omits same-day windows that have already ended", () => {
  const now = new Date("2026-04-14T12:00:00"); // Tuesday noon local
  const ids = getHorizonOptions(now).map((option) => option.id);
  assert.deepEqual(ids, [
    "now",
    "this-afternoon",
    "this-evening",
    "tomorrow-morning",
    "tomorrow-afternoon",
    "tomorrow-evening",
  ]);
});

test("resolveHorizon falls back to Now when a URL horizon is no longer available", () => {
  const now = new Date("2026-04-14T21:30:00"); // all same-day windows ended
  assert.equal(resolveHorizon("this-evening", now).id, "now");
});

test("computeWindowAvailability marks a useful overlapping session available", () => {
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeWindowAvailability(BASIC_SCHEDULE, horizon, ["lap_swim"]);
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.bestWindow.type, "lap_swim");
  assert.equal(result.bestWindow.start, 12 * 60 + 30);
});

test("computeWindowAvailability marks short overlaps limited", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "16:30", end: "17:10" }],
    closures: [],
  };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeWindowAvailability(schedule, horizon, ["lap_swim"]);
  assert.equal(result.status, "LIMITED");
  assert.equal(result.status, "LIMITED");
});

test("computeWindowAvailability returns no session when filters exclude the overlap", () => {
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeWindowAvailability(BASIC_SCHEDULE, horizon, ["senior_swim"]);
  assert.equal(result.status, "NO SESSION");
  assert.equal(result.status, "NO SESSION");
});

test("computeWindowAvailability treats all-day closures as closed", () => {
  const schedule = {
    sessions: BASIC_SCHEDULE.sessions,
    closures: [{ start: "2026-04-14", end: "2026-04-14", reason: "maintenance" }],
  };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeWindowAvailability(schedule, horizon);
  assert.equal(result.status, "CLOSED");
  assert.equal(result.status, "CLOSED");
});

test("computeWindowAvailability skips sessions blocked by partial closures", () => {
  const schedule = {
    sessions: [
      { day: "tuesday", type: "lap_swim", start: "12:30", end: "14:00" },
      { day: "tuesday", type: "lap_swim", start: "15:00", end: "16:00" },
    ],
    closures: [{
      start: "2026-04-14",
      end: "2026-04-14",
      start_time: "12:00",
      end_time: "14:30",
      reason: "training",
    }],
  };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeWindowAvailability(schedule, horizon);
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.bestWindow.start, 15 * 60);
});

test("computeWindowAvailability trims sessions around partial closures", () => {
  const schedule = {
    sessions: [
      { day: "saturday", type: "lap_swim", start: "12:00", end: "14:00" },
    ],
    closures: [{
      start: "2026-06-06",
      end: "2026-06-06",
      start_time: "09:00",
      end_time: "13:00",
      reason: "Inservice Training",
    }],
  };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-06-06T11:00:00"));
  const result = computeWindowAvailability(schedule, horizon, ["lap_swim"]);
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.bestWindow.start, 13 * 60);
  assert.equal(result.bestWindow.end, 14 * 60);
});

test("computeAccessWindowAvailability trims access around partial closures", () => {
  const schedule = {
    access_hours: [
      { day: "saturday", start: "10:00", end: "16:00", label: "Facility hours" },
    ],
    access_exceptions: [],
    closures: [{
      start: "2026-06-06",
      end: "2026-06-06",
      start_time: "12:00",
      end_time: "13:00",
      reason: "Staff training",
    }],
  };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-06-06T11:00:00"));
  const result = computeAccessWindowAvailability(schedule, horizon);
  assert.equal(result.status, "ACCESS");
  assert.equal(result.next, "13:00-16:00");
});

test("computeWindowAvailability reports unverified when a schedule has no sessions", () => {
  // Distinct from the "no schedule at all" (NO SESSION/no bestWindow key
  // change) and "no overlapping session" paths: an explicit empty sessions
  // array surfaces its own copy/nextKind so the board can tell "never
  // verified" apart from "nothing scheduled in this window".
  const schedule = { sessions: [], closures: [] };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeWindowAvailability(schedule, horizon);
  assert.deepEqual(result, boardShape({
    status: "NO SESSION",
    next: "Schedule not verified",
    nextKind: "not_verified",
    nextArgs: {},
    sortRank: 3,
    bestWindow: null,
  }));
});

test("computeWindowAvailability returns a placeholder for non-window horizons regardless of schedule", () => {
  // Pinned separately from computeAccessWindowAvailability's equivalent
  // branch below: the pool variant ranks this Infinity (below even CLOSED)
  // and always includes a null bestWindow, while the access variant ranks
  // it 3 and omits bestWindow entirely.
  const horizon = { id: "now", kind: "point" };
  const result = computeWindowAvailability(BASIC_SCHEDULE, horizon);
  assert.deepEqual(result, boardShape({
    status: PLACEHOLDER,
    next: PLACEHOLDER,
    sortRank: Number.POSITIVE_INFINITY,
    openOffset: Number.POSITIVE_INFINITY,
    bestWindow: null,
  }));
});

test("computeAccessWindowAvailability reports CHECK/OFFICIAL SITE when a schedule has no access hours or exceptions", () => {
  const schedule = { sessions: [], access_hours: [], access_exceptions: [], closures: [] };
  const horizon = resolveHorizon("this-afternoon", new Date("2026-04-14T11:00:00"));
  const result = computeAccessWindowAvailability(schedule, horizon);
  assert.deepEqual(result, boardShape({
    status: "CHECK",
    next: "OFFICIAL SITE",
    nextKind: "official_site",
    nextArgs: {},
    sortRank: 3,
  }));
});

test("computeAccessWindowAvailability returns a placeholder for non-window horizons without a bestWindow key", () => {
  const horizon = { id: "now", kind: "point" };
  const schedule = {
    access_hours: [{ day: "tuesday", start: "05:30", end: "20:30", label: "Facility hours" }],
    closures: [],
  };
  const result = computeAccessWindowAvailability(schedule, horizon);
  assert.deepEqual(result, boardShape({ status: PLACEHOLDER, next: PLACEHOLDER, sortRank: 3 }));
});

test("computeDetailStatus does not claim closure before the verified schedule starts", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
    effective_start: "2026-05-12",
    effective_end: "2026-06-06",
  };
  const before = new Date("2026-05-05T15:00:00");
  const result = computeDetailStatus(schedule, before);
  assert.equal(result.kind, "NOT_VERIFIED");
  assert.equal(result.closureKind, "PRE_SEASON");
  assert.match(result.closureReason, /Schedule starts/);
});

test("computeDetailStatus does not claim closure after the verified schedule ends", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
    effective_start: "2026-05-12",
    effective_end: "2026-06-06",
  };
  const after = new Date("2026-06-09T08:00:00");
  const result = computeDetailStatus(schedule, after);
  assert.equal(result.kind, "NOT_VERIFIED");
  assert.equal(result.closureKind, "POST_SEASON");
  assert.match(result.closureReason, /Schedule ended/);
  // Post-season has no known reopen, so we don't compute a nextDropIn.
  assert.equal(result.nextDropIn, null);
});

test("computeStatus dashboard line for pre-season points at schedule start", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
    effective_start: "2026-05-12",
    effective_end: "2026-06-06",
  };
  const before = new Date("2026-05-05T15:00:00");
  const { status, next, nextKind, nextArgs } = computeStatus(schedule, before);
  assert.equal(status, "CHECK");
  assert.equal(next, "Schedule starts May 12, 2026");
  assert.equal(nextKind, "schedule_starts");
  assert.deepEqual(nextArgs, { iso: "2026-05-12" });
});

test("computeStatus dashboard line for same-day closure surfaces the reason", () => {
  const schedule = {
    sessions: [{ day: "saturday", type: "lap_swim", start: "09:00", end: "10:30" }],
    closures: [{ start: "2026-06-06", end: "2026-06-06", reason: "Inservice Training", reason_code: "in_service_training" }],
  };
  const during = new Date("2026-06-06T13:25:00");
  const { status, next, nextKind, nextArgs } = computeStatus(schedule, during);
  assert.equal(status, "CLOSED");
  assert.equal(next, "Inservice Training");
  assert.equal(nextKind, "closure_reason");
  assert.deepEqual(nextArgs, { reason: "Inservice Training", reasonCode: "in_service_training" });
});

test("computeStatus dashboard line for post-season uses 'Schedule ended'", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
    effective_start: "2026-05-12",
    effective_end: "2026-06-06",
  };
  const after = new Date("2026-06-09T08:00:00");
  const { status, next, nextKind, nextArgs } = computeStatus(schedule, after);
  assert.equal(status, "CHECK");
  assert.equal(next, "Schedule ended Jun 6, 2026");
  assert.equal(nextKind, "schedule_ended");
  assert.deepEqual(nextArgs, { iso: "2026-06-06" });
});

test("findActiveClosure respects start_time/end_time on partial-day closures", () => {
  const closures = [{
    start: "2026-05-21",
    end: "2026-05-21",
    start_time: "11:00",
    end_time: "14:00",
    reason: "Aquatics training",
  }];
  // 10:00 AM — before the closure window — pool is open.
  const before = new Date("2026-05-21T10:00:00");
  assert.equal(findActiveClosure(closures, before), null);
  // 12:00 PM — inside the window — closed.
  const during = new Date("2026-05-21T12:00:00");
  const active = findActiveClosure(closures, during);
  assert.ok(active);
  assert.equal(active.reason, "Aquatics training");
  // 14:00 — boundary — open (end is exclusive).
  const after = new Date("2026-05-21T14:00:00");
  assert.equal(findActiveClosure(closures, after), null);
});

test("computeStatus dashboard line for partial-day closure shows the time window", () => {
  const schedule = {
    sessions: [{ day: "thursday", type: "lap_swim", start: "11:30", end: "13:30" }],
    closures: [{
      start: "2026-05-21",
      end: "2026-05-21",
      start_time: "11:00",
      end_time: "14:00",
      reason: "Aquatics training",
    }],
  };
  const during = new Date("2026-05-21T12:00:00");
  const { status, next, nextKind, nextArgs } = computeStatus(schedule, during);
  assert.equal(status, "CLOSED");
  // No "through DATE" copy when a partial window is present — just the
  // time range, since the pool reopens later that same day.
  assert.equal(next, "Closed 11:00–14:00");
  assert.equal(nextKind, "closed_window");
  assert.deepEqual(nextArgs, { start: "11:00", end: "14:00" });
});

test("findNextSession skips sessions inside a partial-day closure", () => {
  const schedule = {
    sessions: [
      { day: "thursday", type: "lap_swim", start: "11:30", end: "13:30" },
      { day: "thursday", type: "lap_swim", start: "16:00", end: "18:00" },
    ],
    closures: [{
      start: "2026-05-21",
      end: "2026-05-21",
      start_time: "11:00",
      end_time: "14:00",
      reason: "Aquatics training",
    }],
  };
  // Tuesday morning, looking ahead. The 11:30 Thursday lap swim falls in
  // the partial closure and must be skipped; the 16:00 Thursday session
  // is the real next slot.
  const now = new Date("2026-05-19T10:00:00");
  const next = findNextDropIn(schedule, now);
  assert.ok(next);
  assert.equal(next.day, "thursday");
  assert.equal(next.start, 16 * 60);
});

test("computeStatus surfaces 'Schedule not yet verified' on bare schedules", () => {
  // No sessions, no closures, no effective window — the canonical
  // "we have no idea what this pool is doing" state.
  const empty = { sessions: [], closures: [] };
  const t = new Date("2026-05-05T15:00:00");
  const { status, next } = computeStatus(empty, t);
  assert.equal(status, "CHECK");
  assert.equal(next, "Schedule not yet verified");
});

test("computeDetailStatus runs normal logic inside the effective window", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
    effective_start: "2026-05-12",
    effective_end: "2026-06-06",
  };
  const inside = new Date("2026-05-19T08:00:00");
  const result = computeDetailStatus(schedule, inside);
  assert.equal(result.kind, "OPEN");
});

test("computeDetailStatus ignores effective_start when missing", () => {
  const schedule = {
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    closures: [],
  };
  const t = new Date("2026-05-19T08:00:00");
  const result = computeDetailStatus(schedule, t);
  assert.equal(result.kind, "OPEN");
});

const NORTH_BEACH_TRANSITION_SCHEDULE = {
  schedules: [
    {
      sessions: [
        { day: "saturday", type: "lap_swim", start: "12:00", end: "14:00", pool: "cool" },
        { day: "saturday", type: "family_swim", start: "13:45", end: "15:00", pool: "warm" },
      ],
      closures: [{
        start: "2026-06-06",
        end: "2026-06-06",
        start_time: "09:00",
        end_time: "13:00",
        reason: "In- Service Training: Pool Closed 9:00-1:00pm",
      }],
      effective_start: "2026-03-17",
      effective_end: "2026-06-06",
    },
    {
      sessions: [
        { day: "tuesday", type: "lap_swim", start: "07:00", end: "08:00", pool: "c/w/t" },
      ],
      closures: [],
      effective_start: "2026-06-09",
      effective_end: "2026-08-15",
    },
  ],
};

test("queued schedule keeps North Beach current schedule active on June 6", () => {
  const duringClosure = new Date("2026-06-06T10:00:00");
  const closed = computeStatus(NORTH_BEACH_TRANSITION_SCHEDULE, duringClosure);
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.next, "Closed 09:00–13:00");
  assert.equal(closed.nextKind, "closed_window");

  const afterClosure = new Date("2026-06-06T13:01:00");
  const open = computeStatus(NORTH_BEACH_TRANSITION_SCHEDULE, afterClosure);
  assert.equal(open.status, "OPEN");
  assert.equal(open.next, "Closes 14:00");
});

test("queued schedule surfaces start date during gap before summer schedule", () => {
  const gap = new Date("2026-06-07T10:00:00");
  const status = computeStatus(NORTH_BEACH_TRANSITION_SCHEDULE, gap);
  assert.equal(status.status, "CHECK");
  assert.equal(status.next, "Schedule starts Jun 9, 2026");
  assert.equal(status.nextKind, "schedule_starts");
  assert.deepEqual(status.nextArgs, { iso: "2026-06-09" });
});

test("queued schedule becomes active on its effective date", () => {
  const startDay = new Date("2026-06-09T07:30:00");
  const active = resolveActiveSchedule(NORTH_BEACH_TRANSITION_SCHEDULE, startDay);
  assert.equal(active.effective_start, "2026-06-09");
  const status = computeStatus(NORTH_BEACH_TRANSITION_SCHEDULE, startDay);
  assert.equal(status.status, "OPEN");
  assert.equal(status.next, "Closes 08:00");
});

test("expired access and plan-ahead windows do not imply a facility closure", () => {
  const schedule = {
    effective_start: "2026-05-12", effective_end: "2026-06-06", closures: [],
    sessions: [{ day: "tuesday", type: "lap_swim", start: "07:30", end: "09:30" }],
    access_hours: [{ day: "tuesday", start: "07:30", end: "09:30", label: "Public access" }],
  };
  const now = new Date("2026-06-09T08:00:00");
  const horizon = { kind: "window", date: "2026-06-09", start: 8 * 60, end: 9 * 60 };
  for (const result of [computeAccessStatus(schedule, now), computeWindowAvailability(schedule, horizon), computeAccessWindowAvailability(schedule, horizon)]) {
    assert.equal(result.status, "CHECK");
    assert.equal(result.nextKind, "schedule_ended");
    assert.deepEqual(result.nextArgs, { iso: "2026-06-06" });
  }
});

test("queued reopening schedule handles Sava repair closure through June 8", () => {
  const schedule = {
    schedules: [
      {
        sessions: [],
        closures: [{
          start: "2026-04-16",
          end: "2026-06-08",
          reason: "Closed for repairs; reopening June 9, 2026",
        }],
        effective_start: "2026-01-06",
        effective_end: "2026-06-08",
      },
      {
        sessions: [{ day: "tuesday", type: "lap_swim", start: "06:30", end: "10:30" }],
        closures: [],
        effective_start: "2026-06-09",
        effective_end: "2026-06-27",
      },
    ],
  };
  const before = computeStatus(schedule, new Date("2026-06-08T12:00:00"));
  assert.equal(before.status, "CLOSED");
  assert.equal(before.next, "Closed through Jun 8, 2026");

  const reopened = computeStatus(schedule, new Date("2026-06-09T07:00:00"));
  assert.equal(reopened.status, "OPEN");
  assert.equal(reopened.next, "Closes 10:30");
});


test("paired pools preserve simultaneous sessions, exclusion dates, and closure scope", () => {
  const schedule = {
    effective_start: "2026-09-01", effective_end: "2026-12-12",
    sessions: [
      { day: "thursday", type: "lap_swim", start: "11:00", end: "14:00", physical_pool: "cool", excluded_dates: ["2026-09-24"] },
      { day: "thursday", type: "lap_swim", start: "11:15", end: "14:00", physical_pool: "warm", excluded_dates: ["2026-09-24"] },
      { day: "thursday", type: "lap_swim", start: "14:15", end: "15:15", physical_pool: "cool" },
      { day: "thursday", type: "lap_swim", start: "14:15", end: "15:15", physical_pool: "warm" },
    ],
    closures: [{ start: "2026-09-24", end: "2026-09-24", start_time: "12:00", end_time: "14:00", reason: "Training" }],
  };
  assert.equal(computeStatus(schedule, new Date("2026-09-24T11:30:00")).status, "CLOSED");
  assert.equal(computeDetailStatus(schedule, new Date("2026-09-24T11:30:00")).kind, "CLOSED_HOURS");
  assert.equal(computeStatus(schedule, new Date("2026-09-24T12:30:00")).status, "CLOSED");
  assert.equal(sessionsForDate(schedule, new Date("2026-09-24T14:30:00")).length, 2);
  const partial = { ...schedule, closures: [{ start: "2026-09-24", end: "2026-09-24", physical_pool: "cool", reason: "Cool closed" }] };
  assert.equal(computeStatus(partial, new Date("2026-09-24T14:30:00")).status, "OPEN");
  assert.equal(computeDetailStatus(partial, new Date("2026-09-24T14:30:00")).kind, "OPEN");
  assert.deepEqual(sessionsForDate(partial, new Date("2026-09-24T14:30:00")).map((session) => session.physical_pool), ["warm"]);
  assert.equal(computeStatus(partial, new Date("2026-12-13T14:30:00")).status, "CHECK");
  assert.equal(computeStatus(partial, new Date("2026-08-31T14:30:00")).status, "CHECK");
  const horizon = { kind: "window", date: "2026-09-24", day: "thursday", start: 14 * 60, end: 16 * 60 };
  assert.equal(computeWindowAvailability(partial, horizon).status, "AVAILABLE");
});


test("single-document session cancellation applies before a narrower facility closure", () => {
  const schedule = {
    effective_start: "2026-08-18", effective_end: "2026-10-17",
    sessions: [
      { day: "thursday", type: "lap_swim", start: "11:15", end: "13:30", excluded_dates: ["2026-09-24"] },
      { day: "thursday", type: "lap_swim", start: "14:00", end: "15:30" },
    ],
    closures: [{ start: "2026-09-24", end: "2026-09-24", start_time: "12:00", end_time: "14:00", reason: "Training" }],
  };
  assert.equal(computeStatus(schedule, new Date("2026-09-24T11:30:00")).status, "CLOSED");
  assert.equal(computeDetailStatus(schedule, new Date("2026-09-24T11:30:00")).kind, "CLOSED_HOURS");
  assert.deepEqual(sessionsForDate(schedule, new Date("2026-09-24T11:30:00")).map((row) => row.start), [840]);
  assert.equal(computeStatus(schedule, new Date("2026-09-24T14:00:00")).status, "OPEN");
  assert.equal(sessionsForDate(schedule, new Date("2026-09-17T11:30:00")).length, 2);
  assert.equal(computeStatus(schedule, new Date("2026-10-22T11:30:00")).status, "CHECK");
});

const SEPTEMBER_14_ANSWER_CASES = [
  {
    name: "a full-day closure overrides the 07:00-08:00 lap session",
    closures: [{
      start: "2026-09-14",
      end: "2026-09-14",
      reason: "Staff training",
      reason_code: "staff_training",
    }],
    expectedBoard: "CLOSED",
    expectedDetail: "CLOSED_TODAY",
  },
  {
    name: "the same independently specified session is open without the closure",
    closures: [],
    expectedBoard: "OPEN",
    expectedDetail: "OPEN",
  },
];

for (const answerCase of SEPTEMBER_14_ANSWER_CASES) {
  test(`Monday 2026-09-14 07:30 Pacific: ${answerCase.name}`, () => {
    // Synthetic answer fixture: the expected result is stated above rather
    // than derived from a source artifact or from the helper under test.
    const schedule = {
      effective_start: "2026-09-01",
      effective_end: "2026-12-12",
      sessions: [{ day: "monday", type: "lap_swim", start: "07:00", end: "08:00" }],
      closures: answerCase.closures,
    };
    const now = new Date("2026-09-14T07:30:00");

    assert.equal(computeStatus(schedule, now).status, answerCase.expectedBoard);
    assert.equal(computeDetailStatus(schedule, now).kind, answerCase.expectedDetail);
  });
}

test("detail rows clip ordinary sessions to the day's actual swim times", () => {
  const schedule = {
    sessions: [{ day: "thursday", type: "lap_swim", start: "12:30", end: "15:45" }],
    closures: [{ start: "2026-12-24", end: "2026-12-24", start_time: "12:00", end_time: "14:00" }],
  };
  const rows = sessionsForDate(schedule, new Date("2026-12-24T10:00:00"));
  assert.deepEqual(rows.map(({ start, end }) => [start, end]), [[840, 945]]);
});

test("an excluded session cannot sort as open before the next swim", () => {
  const schedule = { sessions: [
    { day: "thursday", type: "lap_swim", start: "12:30", end: "15:30", excluded_dates: ["2026-12-24"] },
    { day: "thursday", type: "lap_swim", start: "15:30", end: "17:30" },
  ] };
  assert.equal(computeNextOpenOffset(schedule, new Date("2026-12-24T14:30:00")), 60);
});

test("Rossi's training exception shortens only December 13 lap swim", () => {
  const schedule = {
    schedules: [{
      effective_start: "2026-12-01",
      effective_end: "2026-12-31",
      sessions: [
        { day: "sunday", type: "lap_swim", start: "07:30", end: "09:00", excluded_dates: ["2026-12-20", "2026-12-27"] },
        { day: "sunday", type: "lap_swim", start: "07:30", end: "09:30", excluded_dates: ["2026-12-13"] },
      ],
      closures: [],
    }],
  };
  for (const [day, end] of [[13, 540], [20, 570], [27, 570]]) {
    const morning = new Date(2026, 11, day, 8);
    assert.equal(computeDetailStatus(schedule, morning).activeUntil, end);
  }
});

test("simultaneous lap swim in two pools lists the program once and keeps both rows", () => {
  const schedule = { sessions: ["cool", "warm"].map(physical_pool => ({
    day: "thursday", type: "lap_swim", start: "11:15", end: "14:00", physical_pool,
  })) };
  const now = new Date(2026, 11, 31, 13);
  assert.deepEqual(computeDetailStatus(schedule, now).activePrograms, ["lap_swim"]);
  assert.deepEqual(sessionsForDate(schedule, now).map(row => row.physical_pool), ["cool", "warm"]);
});

test("the next session keeps its audience and stays in the family filter", () => {
  const schedule = { sessions: [
    { day: "wednesday", type: "family_swim", start: "16:30", end: "17:30", audience: "parent_tot" },
  ] };
  const now = new Date(2026, 11, 23, 12);
  assert.equal(findNextDropIn(schedule, now, ["family_swim"]).audience, "parent_tot");
  assert.equal("audience" in findNextDropIn({ sessions: [{ day: "wednesday", type: "lap_swim", start: "16:30", end: "17:30" }] }, now), false);
});

test("an open pool reports who each running session is for", () => {
  const session = (audience) => ({ day: "sunday", type: "family_swim", start: "11:00", end: "12:00", ...(audience ? { audience } : {}) });
  const now = new Date(2026, 11, 27, 11, 30);
  const active = (...sessions) => computeDetailStatus({ sessions }, now).activeSessions;
  assert.deepEqual(active(session("parent_tot")), [{ type: "family_swim", audience: "parent_tot" }]);
  assert.deepEqual(active(session("parent_tot"), session(), session()),
    [{ type: "family_swim", audience: "parent_tot" }, { type: "family_swim", audience: undefined }]);
});

test("the board prefers a swim open to everyone over a restricted one at the same time", () => {
  const now = new Date(2026, 11, 30, 19);
  const session = (type, audience) => ({ day: "wednesday", type, start: "18:30", end: "20:00", ...(audience ? { audience } : {}) });
  const best = (...sessions) => computeStatus({ sessions }, now).bestWindow;
  assert.equal(best(session("family_swim", "parent_tot"), session("lap_swim")).type, "lap_swim");
  assert.equal(best(session("family_swim", "parent_tot")).audience, "parent_tot");
  const before = new Date(2026, 11, 30, 18);
  const next = computeStatus({ sessions: [session("family_swim", "parent_tot"), session("lap_swim")] }, before);
  assert.equal(next.status, "CLOSED");
  assert.equal(next.bestWindow.type, "lap_swim");
});

// --- Pool page: the day view, nearby swims, and what the page told someone ---

const holidayWeek = {
  schedules: [{
    effective_start: "2026-12-22",
    effective_end: "2027-01-02",
    sessions: [
      { day: "thursday", type: "lap_swim", start: "12:00", end: "14:00" },
      { day: "thursday", type: "family_swim", start: "16:00", end: "18:00" },
      { day: "friday", type: "lap_swim", start: "09:00", end: "11:00" },
      { day: "saturday", type: "senior_swim", start: "09:00", end: "10:00" },
      { day: "saturday", type: "lap_swim", start: "10:00", end: "12:00" },
      { day: "sunday", type: "lap_swim", start: "10:00", end: "12:00" },
    ],
    closures: [
      { start: "2026-12-31", end: "2026-12-31", start_time: "17:00", end_time: "23:59", reason: "Holiday Hours" },
      { start: "2027-01-01", end: "2027-01-01", reason: "Holiday Closure", reason_code: "holiday_closure" },
    ],
  }],
};
const at = (text) => new Date(`${text}:00`);
const hours = (sessions) => sessions.map(({ start, end }) => `${formatHHMM(start)}-${formatHHMM(end)}`);

test("a day outlook tells swims, closures, swimless days and unverified dates apart", () => {
  const eve = dayOutlook(holidayWeek, at("2026-12-31T08:00"));
  assert.equal(eve.state, "swims");
  assert.deepEqual(hours(eve.sessions), ["12:00-14:00", "16:00-17:00"], "an early close cuts the last swim short");

  const newYear = dayOutlook(holidayWeek, at("2027-01-01T08:00"));
  assert.equal(newYear.state, "closed");
  assert.equal(newYear.closure.reason, "Holiday Closure");
  assert.deepEqual(newYear.sessions, []);

  assert.equal(dayOutlook(holidayWeek, at("2026-12-29T08:00")).state, "no_swims");
  // Sunday, January 3 has a weekly session but no verified schedule.
  const lapsed = dayOutlook(holidayWeek, at("2027-01-03T08:00"));
  assert.equal(lapsed.state, "unverified");
  assert.deepEqual(lapsed.sessions, []);
  assert.equal(dayOutlook(null, at("2027-01-03T08:00")).state, "unverified");
});

test("a facility-hours-only pool answers with access hours and closures, never swims", () => {
  const club = { schedules: [{
    effective_start: "2026-12-01", effective_end: "2027-01-09",
    access_hours: [{ day: "saturday", start: "07:30", end: "16:30", label: "Pool hours" }, { day: "monday", start: "06:00", end: "20:30" }],
    closures: [
      { start: "2026-12-28", end: "2027-01-03", reason: "Pool Closed" },
      { start: "2027-01-09", end: "2027-01-09", start_time: "12:00", end_time: "23:59", reason: "Early close" },
    ],
  }] };
  const open = dayOutlook(club, at("2026-12-26T08:00"));
  assert.equal(open.state, "access");
  assert.deepEqual(open.sessions, []);
  assert.deepEqual(hours(open.access), ["07:30-16:30"]);
  assert.deepEqual(hours(dayOutlook(club, at("2027-01-09T08:00")).access), ["07:30-12:00"]);
  const shut = dayOutlook(club, at("2026-12-28T08:00"));
  assert.equal(shut.state, "closed");
  assert.equal(shut.closure.reason, "Pool Closed");
  assert.equal(dayOutlook(club, at("2027-01-05T08:00")).state, "closed", "no posted hours on a Tuesday");
  assert.equal(dayOutlook(club, at("2027-01-11T08:00")).state, "unverified");
  assert.equal(describeAnswer(club, at("2026-12-27T08:00")).tomorrow, "closed");
});

test("a closure announced past the end of a schedule is still a closure", () => {
  const schedule = structuredClone(holidayWeek);
  schedule.schedules[0].closures.push({ start: "2027-01-18", end: "2027-01-18", reason: "Holiday Closure" });
  assert.equal(dayOutlook(schedule, at("2027-01-18T08:00")).state, "closed");
});

test("nearby swims are verified lap or family swims left today, open ones first, then nearest", () => {
  const pool = (slug, lat, sessions, extra = {}) => ({
    slug, name: slug, lat, lng: -122.45,
    schedules: [{ effective_start: "2026-12-01", effective_end: "2026-12-31", sessions: sessions.map(([type, start, end, more]) => ({ day: "tuesday", type, start, end, ...more })), ...extra }],
  });
  const pools = [
    pool("here", 37.75, [["lap_swim", "09:00", "12:00"]]),
    pool("later-near", 37.751, [["lap_swim", "13:00", "14:00"]]),
    pool("open-far", 37.80, [["family_swim", "09:00", "11:00"]]),
    pool("open-near", 37.76, [["family_swim", "09:00", "10:30"], ["lap_swim", "09:30", "11:30"]]),
    pool("senior-only", 37.752, [["senior_swim", "09:00", "12:00"]]),
    pool("tots-only", 37.752, [["family_swim", "09:00", "12:00", { audience: "parent_tot" }]]),
    pool("finished", 37.752, [["lap_swim", "07:00", "09:00"]]),
    pool("expired", 37.752, [["lap_swim", "09:00", "12:00"]], { effective_end: "2026-12-15" }),
    pool("closed", 37.752, [["lap_swim", "09:00", "12:00"]], { closures: [{ start: "2026-12-29", end: "2026-12-29", reason: "Maintenance" }] }),
    pool("closing-early", 37.77, [["lap_swim", "09:00", "12:00"]], { closures: [{ start: "2026-12-29", end: "2026-12-29", start_time: "11:00", end_time: "23:59" }] }),
  ];
  const here = { slug: "here", lat: 37.75, lng: -122.45 };
  const found = swimsNearby(pools, here, at("2026-12-29T10:00"), 10);
  assert.deepEqual(
    found.map(({ slug, open, swim }) => [slug, open, swim.type, formatHHMM(swim.start), formatHHMM(swim.end)]),
    [
      ["open-near", true, "lap_swim", "09:30", "11:30"],
      ["closing-early", true, "lap_swim", "09:00", "11:00"],
      ["open-far", true, "family_swim", "09:00", "11:00"],
      ["later-near", false, "lap_swim", "13:00", "14:00"],
    ],
  );
  assert.ok(found[0].miles > 0.6 && found[0].miles < 0.8, String(found[0].miles));
  assert.equal(swimsNearby(pools, here, at("2026-12-29T10:00")).length, 3);
  assert.deepEqual(swimsNearby(pools, here, at("2026-12-29T22:00")), []);
});

test("a senior-only or tots-only swim does not count as open to most visitors", () => {
  const senior = { sessions: [{ day: "tuesday", type: "senior_swim", start: "09:00", end: "11:00" }] };
  const tots = { sessions: [{ day: "tuesday", type: "family_swim", audience: "parent_tot", start: "09:00", end: "11:00" }] };
  const lap = { sessions: [{ day: "tuesday", type: "lap_swim", start: "09:00", end: "11:00" }] };
  assert.equal(generalSwimNow(senior, at("2026-12-29T10:00")), false);
  assert.equal(generalSwimNow(tots, at("2026-12-29T10:00")), false);
  assert.equal(generalSwimNow(lap, at("2026-12-29T10:00")), true);
  assert.equal(generalSwimNow(lap, at("2026-12-29T11:00")), false);
});

test("the recorded answer keeps schedule trust, today's swims and tomorrow apart", () => {
  const answer = (when, schedule = holidayWeek) => describeAnswer(schedule, at(when));
  assert.deepEqual(answer("2026-12-31T08:00"),
    { basis: "swim", schedule: "verified", swim: "later_today", tomorrow: "closed", days_left: 2 });
  assert.equal(answer("2026-12-31T12:30").swim, "open_now");
  assert.equal(answer("2026-12-31T17:30").swim, "done_today");
  assert.deepEqual(answer("2027-01-01T08:00"),
    { basis: "swim", schedule: "verified", swim: "closed", tomorrow: "swims", days_left: 1 });
  assert.equal(answer("2027-01-02T09:30").swim, "restricted_now");
  assert.deepEqual(answer("2027-01-02T13:00"),
    { basis: "swim", schedule: "verified", swim: "done_today", tomorrow: "unverified", days_left: 0 });
  assert.deepEqual(answer("2027-01-04T13:00"),
    { basis: "swim", schedule: "expired", swim: "unknown", tomorrow: "unverified", days_left: -2 });
  assert.equal(answer("2026-12-20T13:00").schedule, "not_started");
  assert.equal(answer("2026-12-29T13:00").swim, "no_swims");
  assert.deepEqual(answer("2026-12-29T13:00", { schedules: [] }),
    { basis: "swim", schedule: "unverified", swim: "unknown", tomorrow: "unverified", days_left: null });
  const club = { schedules: [{ access_hours: [{ day: "tuesday", start: "06:00", end: "20:00" }] }] };
  assert.deepEqual(answer("2026-12-29T13:00", club),
    { basis: "access", schedule: "verified", swim: "access_open", tomorrow: "closed", days_left: null });
  assert.equal(answer("2026-12-29T21:00", club).swim, "access_closed");
});
