import { test } from "node:test";
import assert from "node:assert/strict";
import { openTimes, weekday, datesBetween } from "../../schedules/calendar.mjs";

const row = (day, program, from, to) => ({ day, program, from, to });
const change = (effect, start_date, rest = {}) => ({ effect, start_date, end_date: start_date, program: null, from: null, to: null, ...rest });
const facts = (weekly, changes = [], window = { start: "2026-12-22", end: "2027-01-02" }) => ({ window, weekly, changes });

test("a date outside the printed window has no answer, and a closed day has an empty one", () => {
  const pool = facts([row("thursday", "lap", "07:00", "08:00")]);
  assert.equal(openTimes(pool, "2027-01-07"), null);
  assert.equal(openTimes(pool, "2026-12-21"), null);
  assert.deepEqual(openTimes(pool, "2026-12-25"), {});
  assert.deepEqual(openTimes(pool, "2026-12-31"), { lap: [["07:00", "08:00"]] });
});

test("a closure named just past the last printed date is still an answer", () => {
  const pool = facts([row("thursday", "lap", "07:00", "08:00")], [change("closed", "2027-01-01"), change("closed", "2027-01-04", { from: "12:00" })], { start: "2026-12-13", end: "2026-12-31" });
  assert.deepEqual(openTimes(pool, "2027-01-01"), {});
  assert.equal(openTimes(pool, "2027-01-04"), null, "a partial closure says nothing about the rest of the day");
});

test("Sava on December 24: a moved session, a training closure and a citywide early close", () => {
  const pool = facts([row("thursday", "lap", "12:30", "15:00"), row("thursday", "lap", "15:30", "17:30")], [
    change("closed", "2026-12-24", { from: "11:00", to: "14:00" }),
    change("closed", "2026-12-24", { program: "lap", from: "12:30", to: "14:30" }),
    change("added", "2026-12-24", { program: "lap", from: "14:30", to: "17:30" }),
    change("closed", "2026-12-24", { from: "17:00" }),
  ]);
  assert.deepEqual(openTimes(pool, "2026-12-24"), { lap: [["14:30", "17:00"]] });
  assert.deepEqual(openTimes(pool, "2026-12-31"), { lap: [["12:30", "15:00"], ["15:30", "17:30"]] });
});

test("holiday hours replace access hours but never lengthen a swim", () => {
  const pool = facts([row("thursday", "access", "06:00", "20:30"), row("thursday", "lap", "08:00", "10:00"), row("thursday", "lap", "13:00", "15:00")],
    [change("hours", "2026-12-24", { from: "07:30", to: "13:30" })]);
  assert.deepEqual(openTimes(pool, "2026-12-24"), { lap: [["08:00", "10:00"], ["13:00", "13:30"]], access: [["07:30", "13:30"]] });
});

test("holiday access hours apply on a day that is normally closed", () => {
  const pool = facts([row("monday", "access", "06:00", "20:00")], [change("hours", "2026-12-27", { from: "10:00", to: "14:00" })]);
  assert.deepEqual(openTimes(pool, "2026-12-27"), { access: [["10:00", "14:00"]] });
});

test("a closure wins over hours and added sessions, in any order", () => {
  const changes = [change("closed", "2026-12-24"), change("hours", "2026-12-24", { from: "10:00", to: "14:00" }), change("added", "2026-12-24", { program: "lap", from: "10:00", to: "11:00" })];
  for (const order of [changes, changes.toReversed()]) {
    assert.deepEqual(openTimes(facts([row("thursday", "access", "06:00", "20:00")], order), "2026-12-24"), {});
  }
});

test("two encodings of the same day give the same answer", () => {
  const weekly = [row("thursday", "access", "07:00", "14:00")];
  const hours = facts(weekly, [change("hours", "2026-12-24", { from: "07:00", to: "13:30" })]);
  const closed = facts(weekly, [change("closed", "2026-12-24", { from: "13:30", to: "14:00" })]);
  const split = facts([row("thursday", "access", "07:00", "10:00"), row("thursday", "access", "10:00", "13:30")]);
  assert.deepEqual(openTimes(hours, "2026-12-24"), openTimes(closed, "2026-12-24"));
  assert.deepEqual(openTimes(split, "2026-12-24"), openTimes(closed, "2026-12-24"));
});

test("one program's closure leaves the others open, and bad times are refused", () => {
  const pool = facts([row("thursday", "lap", "18:00", "19:00"), row("thursday", "family", "18:00", "19:00")], [change("closed", "2026-12-24", { program: "lap" })]);
  assert.deepEqual(openTimes(pool, "2026-12-24"), { family: [["18:00", "19:00"]] });
  assert.throws(() => openTimes(facts([row("thursday", "lap", "7:00", "8:00")]), "2026-12-24"), /Invalid time/);
});

test("dates do not depend on the computer's clock or time zone", () => {
  assert.equal(weekday("2026-12-24"), "thursday");
  assert.deepEqual(datesBetween("2027-03-13", "2027-03-15"), ["2027-03-13", "2027-03-14", "2027-03-15"]);
});

test("a closure for an added small-pool session leaves main-pool lap swim alone", () => {
  const date = "2026-12-29";
  const answer = openTimes(facts([{ ...row("tuesday", "lap", "07:00", "09:00"), pool: "main" }], [
    change("added", date, { program: "family", pool: "small", from: "08:00", to: "09:00" }),
    change("closed", date, { pool: "small" }),
  ]), date);
  assert.deepEqual(answer, {lap: [["07:00", "09:00"]]});
});
