import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "smol-toml";
import { DAYS, addDays, clock, datesBetween } from "../../schedules/calendar.mjs";
import { pageErrors, schedulesFor, siteTimes, updatePage } from "../../schedules/pages.mjs";

const row = (day, program, from, to, pool = null) => ({ day, program, from, to, pool, quote: "", source: "p" });
const change = (effect, start_date, rest = {}) => ({ effect, start_date, end_date: start_date, program: null, from: null, to: null, pool: null, quote: "", source: "p", ...rest });
const entry = (basis, weekly, changes = [], window = { start: "2026-12-22", end: "2027-01-02" }) => ({ basis, window, weekly, changes });
const days = (start, end, held = []) => datesBetween(start, end).map((date) => ({ date, publish: !held.includes(date) }));
const PAGE = `+++
title = "Sava Pool"

[extra]
type = "pool"

[[extra.pricing]]
label = "Adult"

[[extra.schedules]]
effective_start = "2026-08-01"

[[extra.schedules.sessions]]
day = "monday"

[extra.schedules.note]
text = "old"
+++

An indoor pool.
`;
const extraOf = (text) => parse(/^\+\+\+\n([\s\S]*?)\n\+\+\+/.exec(text)[1]).extra;
const render = (entries, decided) => extraOf(updatePage(PAGE, schedulesFor(entries, decided, "2026-12-23")));

test("Sava's winter week shows its holiday changes exactly", () => {
  const sava = entry("swim_schedule", [row("thursday", "lap", "12:30", "15:00"), row("thursday", "lap", "15:30", "17:30"), row("friday", "family", "17:30", "19:30"), row("saturday", "parent_tot", "09:00", "10:00", "Small")], [
    change("closed", "2026-12-24", { from: "11:00", to: "14:00", quote: "All pools closed 11am-2pm" }),
    change("closed", "2026-12-24", { program: "lap", from: "12:30", to: "14:30" }),
    change("added", "2026-12-24", { program: "lap", from: "14:30", to: "17:30" }),
    change("closed", "2026-12-24", { from: "17:00" }), change("closed", "2026-12-31", { from: "17:00" }),
    change("closed", "2026-12-25"), change("closed", "2027-01-01"),
  ]);
  const decided = days("2026-12-23", "2027-01-02");
  const extra = render([sava], decided);
  assert.deepEqual(pageErrors(extra, [sava], decided), []);
  assert.deepEqual(siteTimes(extra, "2026-12-24"), { lap: [["14:30", "17:00"]] });
  assert.deepEqual(siteTimes(extra, "2026-12-26"), { parent_tot: [["09:00", "10:00"]] });
  assert.equal(extra.schedules.length, 1);
  assert.equal(extra.schedules[0].sessions.find((session) => session.audience).pool, "small");
  assert.ok(extra.schedules[0].closures.some((item) => item.start === "2026-12-25" && item.reason_code === "holiday_closure"));
});

test("a date on CHECK is the only date that loses its hours", () => {
  const pool = entry("facility_hours", DAYS.map((day) => row(day, "access", "06:00", "21:00")), [change("hours", "2026-12-24", { from: "06:00", to: "14:00" }), change("closed", "2026-12-25")], { start: null, end: null });
  const decided = days("2026-12-23", "2027-01-05", ["2026-12-31", "2027-01-01"]);
  const extra = render([pool], decided);
  assert.deepEqual(pageErrors(extra, [pool], decided), []);
  assert.equal(siteTimes(extra, "2026-12-31"), null);
  assert.deepEqual(siteTimes(extra, "2026-12-24"), { access: [["06:00", "14:00"]] });
  assert.deepEqual(siteTimes(extra, "2027-01-02"), { access: [["06:00", "21:00"]] });
});

test("a pool closed for the whole period says closed, not unknown", () => {
  const pool = entry("closed", [], [change("closed", "2026-12-22", { end_date: "2027-01-02", quote: "Closed for maintenance" })]);
  const decided = days("2026-12-23", "2027-01-02");
  const extra = render([pool], decided);
  assert.deepEqual(pageErrors(extra, [pool], decided), []);
  assert.equal(extra.schedules[0].schedule_basis, "temporarily_closed");
});

test("a club open until midnight shows exactly that", () => {
  const club = entry("facility_hours", [row("wednesday", "access", "05:00", "23:59")], [change("closed", "2026-12-30", { from: "20:00" })]);
  const decided = days("2026-12-23", "2027-01-02");
  const extra = render([club], decided);
  assert.deepEqual(pageErrors(extra, [club], decided), []);
  assert.deepEqual(siteTimes(extra, "2026-12-23"), { access: [["05:00", "23:59"]] });
  assert.deepEqual(siteTimes(extra, "2026-12-30"), { access: [["05:00", "20:00"]] });
});

test("an opening at any minute is checked exactly, and so is which pool it is in", () => {
  const pool = entry("swim_schedule", [row("tuesday", "lap", "07:03", "08:41", "Cool"), row("tuesday", "lap", "07:03", "09:00", "Warm")]);
  const decided = days("2026-12-23", "2027-01-02");
  const extra = render([pool], decided);
  assert.deepEqual(pageErrors(extra, [pool], decided), []);
  assert.deepEqual(siteTimes(extra, "2026-12-29"), { lap: [["07:03", "09:00"]] });
  const swapped = structuredClone(extra);
  for (const session of swapped.schedules[0].sessions) session.physical_pool = session.physical_pool === "cool" ? "warm" : "cool";
  assert.equal(pageErrors(swapped, [pool], decided).length, 1);
});

test("this season and the next each show their own hours", () => {
  const winter = entry("swim_schedule", [row("tuesday", "lap", "07:00", "08:00")]);
  const spring = entry("swim_schedule", [row("tuesday", "lap", "09:00", "10:00")], [], { start: "2027-01-05", end: "2027-02-20" });
  const decided = days("2026-12-23", "2027-02-20", ["2027-01-03", "2027-01-04"]);
  const extra = render([winter, spring], decided);
  assert.deepEqual(pageErrors(extra, [winter, spring], decided), []);
  assert.equal(extra.schedules.length, 2);
});

test("only the schedules on a page may change", () => {
  const updated = updatePage(PAGE, []);
  assert.match(updated, /\[\[extra\.pricing\]\]\nlabel = "Adult"/);
  assert.ok(updated.endsWith("\n+++\n\nAn indoor pool.\n"));
  assert.doesNotMatch(updated, /old|effective_start/);
  assert.equal(updatePage(updated, []), updated);
  assert.throws(() => updatePage("no front matter", []), /front matter/);
});

test("the site shows exactly what was decided for randomized schedules", () => {
  let seed = 7;
  const random = (count) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % count; };
  const span = () => { const from = 72 + random(150); return [clock(from * 5), clock((from + 6 + random(40)) * 5)]; };
  for (let run = 0; run < 150; run += 1) {
    const access = run % 3 === 0;
    const programs = access ? ["access"] : ["lap", "family", "parent_tot", "senior"];
    const weekly = Array.from({ length: 2 + random(10) }, () => row(DAYS[random(7)], programs[random(programs.length)], ...span()));
    const changes = Array.from({ length: random(6) }, () => {
      const date = addDays("2026-12-22", random(12));
      const [from, to] = span();
      const program = random(2) ? null : programs[random(programs.length)];
      return [change("closed", date), change("closed", date, { from, to, program }), change("closed", date, { from }), change("hours", date, { from, to }),
        change("added", date, { from, to, program: programs[random(programs.length)] })][random(5)];
    });
    const pool = entry(access ? "pool_hours" : "swim_schedule", weekly, changes);
    const held = Array.from({ length: random(3) }, () => addDays("2026-12-22", random(12)));
    const decided = days("2026-12-22", "2027-01-02", held);
    const errors = pageErrors(render([pool], decided), [pool], decided);
    assert.deepEqual(errors, [], `run ${run}: ${JSON.stringify({ weekly, changes, held })}`);
  }
});

test("a non-holiday change to open access hours never tells swimmers the pool is closed", () => {
  const pool = entry("facility_hours", [row("tuesday", "access", "06:00", "20:00")],
    [change("hours", "2026-12-29", { from: "08:00", to: "16:00", quote: "Break hours" })]);
  const [window] = schedulesFor([pool], days("2026-12-29", "2026-12-29"), "2026-12-29");
  assert.notEqual(window.access_exceptions[0].reason_code, "other");
});

test("the page and verification use the same expiry for open-ended schedules", () => {
  const current = entry("swim_schedule", [], [], { start: "2026-12-01", end: null });
  const next = entry("swim_schedule", [row("wednesday", "lap", "07:00", "09:00")], [], { start: "2027-03-03", end: "2027-03-03" });
  const decided = [{ date: "2026-12-23", publish: false }, { date: "2027-03-03", publish: true }];
  const extra = render([current, next], decided);
  assert.deepEqual(siteTimes(extra, "2027-03-03"), { lap: [["07:00", "09:00"]] });
  assert.deepEqual(pageErrors(extra, [current, next], decided), []);
});
