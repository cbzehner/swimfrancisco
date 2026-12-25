import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduleChanges } from "../../schedules/receipt.mjs";

// A Friday. The synthetic season starts the next Monday and holds two Mondays.
const TODAY = "2026-12-25";
const lap = (start = "07:00", end = "09:00", rest = {}) => ({ day: "monday", type: "lap_swim", start, end, ...rest });
const page = (sessions, rest = {}) => ({ schedules: [{ effective_start: "2026-12-28", effective_end: "2027-01-10", sessions, closures: [], ...rest }] });
const changes = (before, after) => scheduleChanges(before, after, TODAY);
const mondays = (kind, before, after) => [{ kind, first: "2026-12-28", last: "2027-01-04", days: 2, before, after }];

test("metadata alone is not a change", () => {
  const before = page([lap()], { last_verified_at: "2026-12-01", schedule_basis: "swim_schedule" });
  const after = page([lap()], { last_verified_at: TODAY, schedule_basis: "other" });
  assert.deepEqual(changes(before, { ...after, pricing: [{ label: "Adult" }] }), []);
  assert.deepEqual(changes({}, { schedules: [] }), []);
});

test("changes that have expired are ignored", () => {
  const window = { effective_start: "2026-12-01", effective_end: "2026-12-24" };
  assert.deepEqual(changes(page([lap()], window), page([lap("10:00", "11:00")], window)), []);
});

test("a shortened weekly session is one reduced group", () => {
  assert.deepEqual(changes(page([lap()]), page([lap("07:00", "08:30")])), mondays("reduced", "Lap 07:00–09:00", "Lap 07:00–08:30"));
});

test("longer and new sessions are additions", () => {
  assert.deepEqual(changes(page([lap()]), page([lap("07:00", "10:00")])), mondays("added", "Lap 07:00–09:00", "Lap 07:00–10:00"));
  const family = lap("12:00", "13:00", { type: "family_swim" });
  assert.deepEqual(changes(page([lap()]), page([lap(), family])), mondays("added", "Family none", "Family 12:00–13:00"));
});

test("a one-day closure says closed and copies no reason", () => {
  const after = page([lap()], { closures: [{ start: "2026-12-28", end: "2026-12-28", reason: "<b>Call 555</b>" }] });
  assert.deepEqual(changes(page([lap()]), after), [
    { kind: "reduced", first: "2026-12-28", last: "2026-12-28", days: 1, before: "Lap 07:00–09:00", after: "Closed" },
  ]);
});

test("losing and gaining verification are told apart from closing", () => {
  const withdrawn = changes(page([lap()]), { schedules: [] });
  const added = changes({ schedules: [] }, page([lap()]));
  assert.ok(withdrawn.length > 0 && withdrawn.every((item) => item.kind === "withdrawn" && item.after === "Unverified"));
  assert.ok(added.length > 0 && added.every((item) => item.kind === "added" && item.before === "Unverified"));
  assert.ok(withdrawn.some((item) => item.before === "Closed"));
});

test("a move to the other physical pool is a change", () => {
  const at = (physical_pool) => page([lap("07:00", "09:00", { physical_pool })]);
  assert.deepEqual(changes(at("cool"), at("warm")), mondays("changed",
    "Lap (cool pool) 07:00–09:00; Lap (warm pool) none", "Lap (cool pool) none; Lap (warm pool) 07:00–09:00"));
});

test("losing one of two pools at the same time is a reduction", () => {
  const cool = lap("07:00", "09:00", { physical_pool: "cool" });
  const warm = lap("07:00", "09:00", { physical_pool: "warm" });
  assert.deepEqual(changes(page([cool, warm]), page([cool])), mondays("reduced", "Lap (warm pool) 07:00–09:00", "Lap (warm pool) none"));
});

test("facility access is compared", () => {
  const access = (start) => page([], { access_hours: [{ day: "monday", start, end: "20:00", label: "Pool hours" }] });
  assert.deepEqual(changes(access("06:00"), access("08:00")), mondays("reduced", "Access 06:00–20:00", "Access 08:00–20:00"));
});

test("a schedule without an end is scanned only to the bound", () => {
  const open = { effective_end: undefined };
  assert.deepEqual(changes(page([lap()], open), page([lap("07:00", "08:00")], open)), [
    { kind: "reduced", first: "2026-12-28", last: "2027-12-27", days: 53, before: "Lap 07:00–09:00", after: "Lap 07:00–08:00" },
  ]);
});
