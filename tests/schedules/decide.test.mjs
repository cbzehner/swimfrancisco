import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePool, decidePublisher, factIssues, holidayOn } from "../../schedules/decide.mjs";

const page = { id: "sava", url: "https://example.org/sava", text: `SAVA WINTER (DECEMBER 22 - JANUARY 2)
Lap Swim 7:30 a.m. - 9:30 a.m.
Lap Swim 3:30-5:30pm
All city pools will be CLOSED at 5 p.m. on December 24TH & 31ST
All city pools will be CLOSED December 25TH for Christmas & January 1ST New Years` };
const bundle = { sources: [page] };
const row = (from, to, quote, day = "thursday") => ({ day, program: "lap", from, to, pool: null, quote, source: "sava" });
const change = (start_date, rest) => ({ start_date, end_date: start_date, effect: "closed", program: null, from: null, to: null, pool: null, source: "sava", ...rest });
const morning = row("07:30", "09:30", "Lap Swim 7:30 a.m. - 9:30 a.m.");
const evening = row("15:30", "17:30", "Lap Swim 3:30-5:30pm");
const early = (date) => change(date, { from: "17:00", quote: "All city pools will be CLOSED at 5 p.m. on December 24TH & 31ST" });
const shut = (date) => change(date, { quote: "All city pools will be CLOSED December 25TH for Christmas & January 1ST New Years" });
const entry = (weekly = [morning, evening], changes = [early("2026-12-24"), early("2026-12-31"), shut("2026-12-25"), shut("2027-01-01")]) => ({
  basis: "swim_schedule", window: { start: "2026-12-22", end: "2027-01-02" }, weekly, changes, not_applied: [], uncertain: [],
});
const decide = (a, b, rest = {}) => Object.fromEntries(decidePool({ readings: [[a], [b]], bundle, today: "2026-12-23", ...rest }).map((day) => [day.date, day]));

test("dates publish when both agents agree and the source backs every fact", () => {
  const days = decide(entry(), entry());
  assert.equal(Object.keys(days).length, 11);
  assert.ok(Object.values(days).every((day) => day.publish), JSON.stringify(days));
  assert.deepEqual(days["2026-12-24"].times, { lap: [["07:30", "09:30"], ["15:30", "17:00"]] });
  assert.deepEqual(days["2026-12-25"].times, {});
});

test("one missing session withholds only the dates it affects", () => {
  const days = decide(entry(), entry([morning]));
  assert.deepEqual(Object.values(days).filter((day) => !day.publish).map((day) => day.date), ["2026-12-24", "2026-12-31"]);
  assert.deepEqual(days["2026-12-31"].reasons, ["The two readings differ"]);
});

test("agreement is not enough when the page does not say it", () => {
  const invented = row("07:30", "09:30", "Lap Swim 7:30 a.m. - 9:45 a.m.");
  const wrongTime = row("07:30", "10:30", "Lap Swim 7:30 a.m. - 9:30 a.m.");
  for (const [bad, reason] of [[invented, /not on the page/], [wrongTime, /does not print/]]) {
    const days = decide(entry([bad]), entry([bad]));
    assert.equal(days["2026-12-31"].publish, false);
    assert.match(days["2026-12-31"].reasons.join(), reason);
    assert.equal(days["2026-12-29"].publish, true, "other weekdays are unaffected");
  }
});

test("a holiday needs its own statement from both agents", () => {
  const silent = entry([morning, evening], []);
  const days = decide(silent, silent);
  for (const date of ["2026-12-24", "2026-12-31"]) assert.match(days[date].reasons.join(), /does not state this day's hours/);
  assert.equal(days["2026-12-29"].publish, true);
  assert.equal(decide(silent, silent)["2026-12-25"].publish, true, "a day with no sessions is closed either way");
});

test("incomplete evidence, a suspected closure and an unread date all stop publication", () => {
  assert.ok(Object.values(decide(entry(), entry(), { blocked: "Evidence is incomplete" })).every((day) => !day.publish));
  const suspected = decide(entry(), entry(), { suspected: (date) => (date === "2026-12-31" ? "Possible closure" : null) });
  assert.deepEqual(Object.values(suspected).filter((day) => !day.publish).map((day) => day.date), ["2026-12-31"]);
  const unread = { ...entry(), basis: "unknown" };
  assert.ok(Object.values(decide(entry(), unread)).every((day) => !day.publish));
});

test("two overlapping schedules for one pool give no answer", () => {
  const days = decidePool({ readings: [[entry(), entry()], [entry()]], bundle, today: "2026-12-23" });
  assert.ok(days.every((day) => !day.publish));
});

test("a notice for all pools binds a pool whose own sheet leaves it out, even if both agents miss it", () => {
  const mlk = { ...entry([morning, evening], [change("2026-12-24", { from: "12:00", to: "14:00", quote: "SAVA" }), change("2026-12-31", { from: "12:00", to: "14:00", quote: "SAVA" }), shut("2026-12-25"), shut("2027-01-01")]) };
  const reading = { sava: [entry()], mlk: [mlk] };
  const decided = decidePublisher({ publisher: { pools: [{ id: "sava" }, { id: "mlk" }] }, readings: [reading, reading], bundle, today: "2026-12-23" });
  assert.ok(decided.sava.every((day) => day.publish));
  assert.deepEqual(decided.mlk.filter((day) => !day.publish).map((day) => day.date), ["2026-12-24", "2026-12-31"]);
  assert.match(decided.mlk.find((day) => day.date === "2026-12-24").reasons.join(), /all pools/);
});

test("a missing page stops the whole publisher", () => {
  const reading = { sava: [entry()] };
  const decided = decidePublisher({ publisher: { pools: [{ id: "sava" }] }, readings: [reading, reading], bundle, today: "2026-12-23", missing: ["https://example.org/holiday-hours"] });
  assert.ok(decided.sava.every((day) => !day.publish && /incomplete/.test(day.reasons[0])));
});

test("a weekday the page never mentions is unknown, not closed", () => {
  const source = { id: "ymca", text: "Saturday 8:00 am - 3:45 pm 8:00 am - 3:45 pm Monday Closed" };
  const saturday = { day: "saturday", program: "access", from: "08:00", to: "15:45", pool: null, quote: "Saturday 8:00 am - 3:45 pm", source: "ymca" };
  const hours = { basis: "pool_hours", window: { start: null, end: null }, weekly: [saturday], closed_days: [{ day: "monday", quote: "Monday Closed", source: "ymca" }], changes: [] };
  const days = Object.fromEntries(decidePool({ readings: [[hours], [hours]], bundle: { sources: [source] }, today: "2027-01-09" }).map((day) => [day.date, day]));
  assert.equal(days["2027-01-09"].publish, true);
  assert.match(days["2027-01-10"].reasons.join(), /does not say whether the pool opens/);
  assert.equal(days["2027-01-11"].publish, true, "a stated closed day is an answer");
});

test("quotes match across line breaks and dashes, and offsets apply only to pool hours", () => {
  const source = { id: "ymca", text: "Facility: Monday\n5:30 am – 9:00 pm\nPool opens 30 min after, closes 30 min before facility" };
  const access = { day: "monday", program: "access", from: "06:00", to: "20:30", pool: null, quote: "Monday 5:30 am - 9:00 pm … opens 30 min after, closes 30 min before facility", source: "ymca" };
  const hours = (basis) => factIssues({ basis, window: { start: null, end: null }, weekly: [access], changes: [] }, { sources: [source] });
  assert.deepEqual(hours("pool_hours"), []);
  assert.equal(hours("facility_hours").length, 2);
});

test("holidays land on the right dates", () => {
  assert.deepEqual(["2026-11-26", "2026-11-27", "2027-01-18", "2027-02-15", "2027-05-31", "2027-09-06", "2027-10-11"].map(holidayOn),
    ["Thanksgiving", "the day after Thanksgiving", "Martin Luther King Jr. Day", "Presidents' Day", "Memorial Day", "Labor Day", "Indigenous Peoples' Day"]);
  assert.equal(holidayOn("2026-12-30"), null);
});

// Each case below published a wrong opening in review.
const sheet = { id: "s", text: "" };
const facts = (weekly, changes = [], rest = {}) => ({ basis: "swim_schedule", window: { start: "2027-01-05", end: "2027-01-31" }, weekly, closed_days: [], changes, ...rest });
const on = (date, entries, text) => decidePool({ readings: [entries, structuredClone(entries)], bundle: { sources: [{ ...sheet, text }] }, today: "2027-01-05" }).find((day) => day.date === date);
const swim = (from, to, quote, rest = {}) => ({ day: "tuesday", program: "lap", from, to, pool: null, quote, source: "s", ...rest });
const notice = (effect, date, quote, rest = {}) => ({ effect, start_date: date, end_date: date, program: null, from: null, to: null, pool: null, quote, source: "s", ...rest });

test("a closure on the old sheet binds the first days of the new one", () => {
  const text = "Pool closed January 12 Lap Swim 7:00am-9:00am";
  const old = facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [notice("closed", "2027-01-12", "Pool closed January 12")], { window: { start: "2026-12-01", end: "2027-01-09" } });
  const next = facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [], { window: { start: "2027-01-10", end: "2027-02-20" } });
  assert.deepEqual(on("2027-01-12", [old, next], text).times, {});
  assert.deepEqual(on("2027-01-19", [old, next], text).times, { lap: [["07:00", "09:00"]] });
});

test("a change needs its own times in its quote", () => {
  const text = "Pool closed January 12 Lap Swim 7:00am-9:00am";
  const invented = notice("added", "2027-01-12", "Pool closed January 12", { program: "lap", from: "12:00", to: "16:00" });
  assert.match(on("2027-01-12", [facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [invented])], text).reasons.join(), /does not print/);
  const backwards = notice("hours", "2027-01-12", "Open 9am-5pm January 12", { from: "17:00", to: "09:00" });
  assert.match(on("2027-01-12", [facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [backwards])], `${text} Open 9am-5pm January 12`).reasons.join(), /ends before it starts/);
});

test("morning is not evening, and a shifted time needs a printed rule", () => {
  const text = "Lap Swim 7am-9am Senior 1:30-3pm Monday 5:30 am - 9:00 pm";
  const said = (from, to, quote, program = "lap") => on("2027-01-12", [facts([swim(from, to, quote, { program })])], text).publish;
  assert.equal(said("07:00", "09:00", "Lap Swim 7am-9am"), true);
  assert.equal(said("19:00", "21:00", "Lap Swim 7am-9am"), false);
  assert.equal(said("13:30", "15:00", "Senior 1:30-3pm", "senior"), true, "one pm covers the range");
  assert.equal(said("01:30", "15:00", "Senior 1:30-3pm", "senior"), false);
  const hours = (from, to, quote, page) => factIssues({ basis: "pool_hours", window: {}, weekly: [{ ...swim(from, to, quote), program: "access" }], closed_days: [], changes: [] }, { sources: [{ id: "s", text: page }] }).length;
  const rule = "Monday 5:30 am - 9:00 pm Opens 30 min after, closes 30 min before facility.";
  assert.equal(hours("06:00", "20:30", "Monday 5:30 am - 9:00 pm … Opens 30 min after, closes 30 min before facility.", rule), 0);
  assert.notEqual(hours("06:00", "20:30", "Monday 5:30 am - 9:00 pm", rule), 0);
  assert.notEqual(hours("05:00", "21:30", "Monday 5:30 am - 9:00 pm … Opens 30 min after, closes 30 min before facility.", rule), 0);
});

test("two notices that disagree about a day's hours hold the day; separate openings do not", () => {
  const text = "January 12 8am-5pm January 12 10am-3pm January 12 6pm-8pm Tuesday 6am-9pm";
  const usual = { ...swim("06:00", "21:00", "Tuesday 6am-9pm"), program: "access" };
  const hours = (from, to, quote) => notice("hours", "2027-01-12", quote, { from, to });
  const day = (...changes) => on("2027-01-12", [facts([usual], changes, { basis: "facility_hours" })], text);
  assert.match(day(hours("08:00", "17:00", "January 12 8am-5pm"), hours("10:00", "15:00", "January 12 10am-3pm")).reasons.join(), /disagree/);
  assert.deepEqual(day(hours("08:00", "17:00", "January 12 8am-5pm"), hours("18:00", "20:00", "January 12 6pm-8pm")).times, { access: [["08:00", "17:00"], ["18:00", "20:00"]] });
});

test("a training gap or one cancelled class says nothing about a holiday's other hours", () => {
  const text = "Lap Swim 7:00am-9:00am";
  const monday = swim("07:00", "09:00", "Lap Swim 7:00am-9:00am", { day: "monday" });
  const day = (change) => on("2027-01-18", [facts([monday], [change])], text + "\n" + change.quote);
  assert.match(day(notice("closed", "2027-01-18", "Pool closed 12pm-2pm for training 1/18", { from: "12:00", to: "14:00" })).reasons.join(), /does not state this day's hours/);
  assert.equal(day(notice("closed", "2027-01-18", "All pools close at 5pm on January 18", { from: "17:00" })).publish, true);
});

test("a stated full closure does not depend on the evidence for a usual session", () => {
  const text = "Pool closed January 12";
  const day = on("2027-01-12", [facts([swim("07:00", "09:00", "not printed 7:00am-9:00am")], [notice("closed", "2027-01-12", "Pool closed January 12")])], text);
  assert.deepEqual([day.publish, day.times], [true, {}]);
  assert.equal(on("2027-01-12", [facts([swim("07:00", "09:00", "Pool")], [notice("closed", "2027-01-12", "not printed")])], text).publish, false);
});

test("a warm-pool closure leaves the cool pool open", () => {
  const text = "Lap Swim 7:00am-9:00am Lap Swim 7:00am-10:00am Warm pool closed January 12";
  const pools = [swim("07:00", "09:00", "Lap Swim 7:00am-9:00am", { pool: "cool" }), swim("07:00", "10:00", "Lap Swim 7:00am-10:00am", { pool: "warm" })];
  const day = on("2027-01-12", [facts(pools, [notice("closed", "2027-01-12", "Warm pool closed January 12", { pool: "warm" })])], text);
  assert.deepEqual([day.publish, day.times], [true, { lap: [["07:00", "09:00"]] }]);
});

test("the agents must agree which of two pools a session is in", () => {
  const text = "Lap Swim 7:00am-9:00am";
  const inPool = (pool) => [facts([swim("07:00", "09:00", text, { pool })])];
  const day = (a, b) => decidePool({ readings: [inPool(a), inPool(b)], bundle: { sources: [{ id: "s", text }] }, today: "2027-01-05" }).find(({ date }) => date === "2027-01-12");
  assert.equal(day("cool", "warm").publish, false);
  assert.equal(day("Cool", "cool pool").publish, true);
  assert.equal(day("Main", "main pool lanes").publish, true, "wording for other parts of a building may vary");
});

test("a closure notice that neither agent reported holds its dates", () => {
  const usual = "Lap Swim 7:00am-9:00am";
  const day = (text, date = "2027-01-12", entry = facts([swim("07:00", "09:00", usual)])) => on(date, [entry], `${usual}\n${text}`);
  for (const text of ["Pool closed January 12", "The pool will be CLOSED on Jan. 5th and 12th for training", "No lap swim 1/12", "Closed January 10 - January 15 for maintenance", "Holiday hours: January 11, 2027, to January 13, 2027"]) {
    assert.match(day(text).reasons.join(), /neither agent used/, text);
  }
  assert.equal(day("Pool closed January 13").publish, true, "another date");
  assert.equal(day("Pool closed January 12, 2026").publish, true, "another year");
  assert.equal(day("Registration opens January 12").publish, true, "not a closure");
  const seen = facts([swim("07:00", "09:00", usual)], [], { not_applied: [{ quote: "Swim School is closed January 12", source: "s", reason: "Lessons only" }] });
  assert.equal(day("Swim School is closed January 12", "2027-01-12", seen).publish, true, "an agent read it and said why it does not count");
});

test("a notice on one pool's sheet does not hold another pool", () => {
  const pool = (source) => ({ basis: "swim_schedule", window: { start: "2027-01-05", end: "2027-01-31" }, weekly: [{ ...swim("07:00", "09:00", "Lap Swim 7:00am-9:00am"), source }], closed_days: [], changes: [], not_applied: [] });
  const reading = { rossi: [pool("rossi")], sava: [pool("sava")] };
  const sources = (notice) => ({ sources: [{ id: "rossi", kind: "pdf", text: "Lap Swim 7:00am-9:00am" }, { id: "sava", kind: "pdf", text: `Lap Swim 7:00am-9:00am\n${notice}` }] });
  const held = (notice) => Object.entries(decidePublisher({ publisher: { pools: [{ id: "rossi" }, { id: "sava" }] }, readings: [reading, reading], bundle: sources(notice), today: "2027-01-05" }))
    .filter(([, days]) => !days.find(({ date }) => date === "2027-01-12").publish).map(([id]) => id);
  assert.deepEqual(held("Pool closed January 12"), ["sava"]);
  assert.deepEqual(held("All city pools closed January 12"), ["rossi", "sava"]);
});

// Regression tests for the Astra, Carbon and Opus review findings. Synthetic data only.
const TODAY = "2027-01-05";
const decideAll = (readings, text, today = TODAY) => decidePool({ readings, bundle: { sources: [{ id: "s", text }] }, today });
const dayOf = (days, date) => days.find((day) => day.date === date);

test("a notice explained for one cause does not excuse a second notice on the same date, in either order", () => {
  const lessons = "Swim lessons cancelled January 12";
  const closure = "Pool closed January 12";
  const explain = (quote) => ({ quote, source: "s", reason: "Lessons are not public swim" });
  for (const order of [[lessons, closure], [closure, lessons]]) {
    const text = `Lap Swim 7:00am-9:00am\n${order.map((quote) => `${quote}.`).join(" ")}`;
    const day = on("2027-01-12", [facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [], { not_applied: [explain(lessons)] })], text);
    assert.equal(day.publish, false, order.join(" / "));
    assert.match(day.reasons.join(), /neither agent used[\s\S]*Pool closed/);
  }
  // A reported change on the same date explains its own notice and nothing else.
  const gap = notice("closed", "2027-01-12", "Lap swim closed 8:00-8:30am January 12", { program: "lap", from: "08:00", to: "08:30" });
  const text = "Lap Swim 7:00am-9:00am\nLap swim closed 8:00-8:30am January 12. Pool closed January 12.";
  assert.equal(on("2027-01-12", [facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [gap])], text).publish, false);
});

test("each notice needs an explanation from both readers", () => {
  const lessons = "Swim lessons cancelled January 12";
  const closure = "Pool closed January 12";
  const text = `Lap Swim 7:00am-9:00am\n${lessons}. ${closure}.`;
  const reading = (...quotes) => [facts([swim("07:00", "09:00", "Lap Swim 7:00am-9:00am")], [], { not_applied: quotes.map((quote) => ({ quote, source: "s", reason: "Not public swim" })) })];
  const publishes = (a, b) => dayOf(decideAll([a, b], text), "2027-01-12").publish;
  assert.equal(publishes(reading(lessons, closure), reading(lessons)), false, "the second reader never mentioned the closure");
  assert.equal(publishes(reading(lessons), reading(lessons, closure)), false);
  assert.equal(publishes(reading(closure, lessons), reading(closure)), false, "the second reader never mentioned the lessons");
  assert.equal(publishes(reading(lessons, closure), reading(closure, lessons)), true, "both readers accounted for both notices");
});

test("an undated reading is trusted for two weeks even when the pool also has a later dated schedule", () => {
  const usual = "Lap Swim 7:00am-9:00am";
  const undated = { basis: "swim_schedule", window: { start: null, end: null }, weekly: [swim("07:00", "09:00", usual)], closed_days: [], changes: [], not_applied: [] };
  const march = facts([swim("07:00", "09:00", usual)], [], { window: { start: "2027-03-01", end: "2027-03-31" } });
  const days = decideAll([[undated, march], [undated, march]], usual, "2027-01-12");
  assert.equal(dayOf(days, "2027-01-19").publish, true, "inside the two weeks");
  assert.equal(dayOf(days, "2027-02-23").publish, false, "six weeks after an undated reading");
  assert.equal(dayOf(days, "2027-03-09").publish, true, "the dated schedule answers for itself");
});

test("a time range needs its two ends in the same printed session", () => {
  const quote = "Lap Swim 7am-9am, 5pm-7pm";
  const publishes = (from, to) => on("2027-01-12", [facts([swim(from, to, quote)])], quote).publish;
  assert.equal(publishes("07:00", "09:00"), true);
  assert.equal(publishes("17:00", "19:00"), true);
  assert.equal(publishes("07:00", "19:00"), false, "the pool is shut between the sessions");
});

test("a distant end date holds the pool and never expands into years of dates", () => {
  const usual = "Lap Swim 7:00am-9:00am";
  const entry = (end) => facts([swim("07:00", "09:00", usual)], [], { window: { start: TODAY, end } });
  const bundle = { sources: [{ id: "s", text: usual }] };
  const decided = (...pools) => decidePublisher({ publisher: { pools: pools.map(([id]) => ({ id })) }, bundle, today: TODAY,
    readings: [0, 1].map((reader) => Object.fromEntries(pools.map(([id, ...ends]) => [id, [entry(ends[reader])]]))) });
  // About two years out: enough to prove the bound without a large allocation in unfixed code.
  for (const ends of [["2029-01-05", "2029-01-05"], ["2029-01-05", "2027-02-02"], ["2027-02-02", "2029-01-05"]]) {
    const days = decided(["far", ...ends]).far;
    assert.ok(days.every((day) => !day.publish), ends.join(" / "));
  }
  assert.equal(dayOf(decided(["mid", "2027-05-04", "2027-05-04"]).mid, "2027-05-04").publish, true, "a normal season is still published");
});

test("sessions in one pool, program and day that overlap are held, including on a holiday", () => {
  // "8:30 PM" for "8:30 AM" is a plausible typo. The union would advertise 8:30 AM to 3:30 PM.
  const text = "Lap Swim 8:30 AM-11:30 AM\nLap Swim 11:00 AM-3:30 PM\nLap Swim 9:00 AM-11:00 AM\nMLK Day Hours January 18 8am-4pm";
  const [first, second] = ["Lap Swim 8:30 AM-11:30 AM", "Lap Swim 11:00 AM-3:30 PM"];
  const sessions = (day, pools = [null, null]) => [swim("08:30", "11:30", first, { day, pool: pools[0] }), swim("11:00", "15:30", second, { day, pool: pools[1] })];
  const hours = notice("hours", "2027-01-18", "MLK Day Hours January 18 8am-4pm", { from: "08:00", to: "16:00" });
  assert.equal(on("2027-01-12", [facts(sessions("tuesday"))], text).publish, false);
  assert.equal(on("2027-01-18", [facts(sessions("monday"), [hours])], text).publish, false, "stated holiday hours do not settle an overlap");
  assert.equal(on("2027-01-12", [facts(sessions("tuesday", ["cool", "warm"]))], text).publish, true, "two pools may overlap");
  assert.equal(on("2027-01-12", [facts([swim("07:00", "09:00", "Lap Swim 7am-9am"), swim("09:00", "11:00", "Lap Swim 9am-11am")])], "Lap Swim 7am-9am Lap Swim 9am-11am").publish, true, "sessions that touch are fine");
});

test("a weekly or added session of a program we do not publish is never published", () => {
  const text = "Lap Swim 7:00am-9:00am Aqua Fit 7:00am-9:00am Aqua Fit 7:00am-9:00am January 12";
  const lap = swim("07:00", "09:00", "Lap Swim 7:00am-9:00am");
  for (const program of ["aqua_fit", "unknown", null]) {
    assert.equal(on("2027-01-12", [facts([{ ...swim("07:00", "09:00", "Aqua Fit 7:00am-9:00am"), program }])], text).publish, false, `only ${program}`);
    assert.equal(on("2027-01-12", [facts([lap, { ...swim("07:00", "09:00", "Aqua Fit 7:00am-9:00am"), program }])], text).publish, false, `with lap and ${program}`);
  }
  const added = notice("added", "2027-01-12", "Aqua Fit 7:00am-9:00am January 12", { program: "aqua_fit", from: "07:00", to: "09:00" });
  assert.equal(on("2027-01-12", [facts([lap], [added])], text).publish, false, "an added session");
});

test("a notice for one named part of a building holds the date while unlabeled sessions exist", () => {
  const rows = [swim("07:00", "09:00", "Lap Swim (Main Pool) 7:00am-9:00am", { pool: "main" }), swim("12:00", "13:00", "Lap Swim 12:00pm-1:00pm")];
  for (const [pool, quote] of [["Main Pool", "Main Pool closed January 12"], ["Waterslide", "Waterslide closed January 12"]]) {
    const text = `Lap Swim (Main Pool) 7:00am-9:00am Lap Swim 12:00pm-1:00pm ${quote}`;
    const day = on("2027-01-12", [facts(rows, [notice("closed", "2027-01-12", quote, { pool })])], text);
    assert.equal(day.publish, false, quote);
  }
});

test("one pool's holiday notice says nothing about the other pool", () => {
  const text = "Lap Swim 7:00am-9:00am Warm pool closes at 5pm on January 18 Cool pool closes at 5pm on January 18";
  const monday = (pool) => swim("07:00", "09:00", "Lap Swim 7:00am-9:00am", { day: "monday", pool });
  const early = (pool) => notice("closed", "2027-01-18", `${pool} pool closes at 5pm on January 18`, { from: "17:00", pool });
  assert.match(on("2027-01-18", [facts([monday("cool"), monday("warm")], [early("warm")])], text).reasons.join(), /does not state this day's hours/);
  assert.equal(on("2027-01-18", [facts([monday("cool"), monday("warm")], [early("warm"), early("cool")])], text).publish, true);
});

test("an unnamed extra swim cannot override a named pool closure", () => {
  const date = "2027-01-12";
  const changes = [notice("closed", date, "Warm pool closed January 12", { pool: "warm" }),
    notice("added", date, "Extra Lap Swim January 12 7am-9am", { program: "lap", from: "07:00", to: "09:00" })];
  const weekly = [swim("07:00", "09:00", "Lap Swim 7am-9am", { day: "friday", pool: "warm" })];
  assert.equal(on(date, [facts(weekly, changes)], "Warm pool closed January 12. Extra Lap Swim January 12 7am-9am. Lap Swim 7am-9am").publish, false);
});

test("a closure for an unknown part cannot close the whole facility", () => {
  const date = "2027-01-12";
  const sessions = [swim("07:00", "09:00", "Main lap swim 7am-9am", { pool: "main" })];
  const changes = [notice("closed", date, "Waterslide closed January 12", { pool: "waterslide" })];
  assert.equal(on(date, [facts(sessions, changes)], "Main lap swim 7am-9am. Waterslide closed January 12").publish, false);
});

test("a pool notice on a shared or linking page matters even if neither reading cites the page", () => {
  const factsByPool = { balboa: [facts([swim("07:00", "09:00", "Lap swim 7am-9am")])] };
  for (const [id, text] of [["index", "Balboa Pool closed January 12"], ["index", "All city pools\nClosed January 12"], ["index", "Balboa Pool\nClosed January 12"], ["link", "Pool closed January 12"]]) {
    const result = decidePublisher({ publisher: {pools: [{id: "balboa", name: "Balboa Pool"}, {id: "other", name: "Other Pool"}]}, readings: [factsByPool, factsByPool], today: "2027-01-05",
      bundle: {sources: [{id: "s", page: "link", kind: "pdf", text:"Lap swim 7am-9am"}, {id, kind:"page", text}]} });
    assert.equal(dayOf(result.balboa,"2027-01-12").publish,false);
  }
});

test("special hours on a previous schedule cannot clear the current schedule", () => {
  const quote = "Holiday hours January 12: 8am-4pm";
  const old = facts([], [notice("hours", "2027-01-12", quote, {from:"08:00", to:"16:00"})], {window:{start:"2027-01-05",end:"2027-01-11"}});
  const current = facts([swim("17:00","19:00","Lap swim 5pm-7pm")], [], {window:{start:"2027-01-12",end:"2027-01-20"}});
  assert.equal(on("2027-01-12", [old,current], "Lap swim 5pm-7pm\n" + quote).publish, false);
});

test("a printed replacement lap session can bridge the usual gap at Sava", () => {
  const date = "2026-12-24";
  const noon = row("12:30", "15:00", "Lap Swim 12:30-3:00pm");
  const moved = change(date, { effect: "added", program: "lap", from: "14:30", to: "17:30", quote: "December 24 Lap Swim 2:30-5:30pm" });
  const cut = change(date, { program: "lap", from: "12:30", to: "14:30", quote: noon.quote });
  const schedule = entry([noon, evening], [cut, moved, early(date)]);
  const source = { ...page, text: [page.text, noon.quote, moved.quote].join("\n") };
  const day = decide(schedule, schedule, { bundle: { sources: [source] } })[date];
  assert.deepEqual(day.times, { lap: [["14:30", "17:00"]] });
  assert.deepEqual(day.reasons, []);
});

test("a published program needs evidence beyond two matching classifications", () => {
  for (const [name, program] of [["Adaptive Swim", "lap"], ["Senior Lap Swim", "lap"], ["Parent/Tot Lessons", "parent_tot"], ["Parent and Tot", "family"], ["Lap Swim", "family"]]) {
    const quote = name + " 8am-9am";
    const day = (entry) => on("2027-01-12", [entry], quote);
    assert.equal(day(facts([swim("08:00", "09:00", quote, { program })])).publish, false, name);
    assert.equal(day(facts([], [notice("added", "2027-01-12", quote, {program, from:"08:00", to:"09:00"})])).publish, false, name);
  }
});

test("an explicit change of hours can prevent a morning opening", () => {
  const session = "Lap Swim 8am-9am";
  for (const heading of ["Special hours", "Modified hours", "Reduced hours"]) {
    assert.equal(on("2027-01-12", [facts([swim("08:00", "09:00", session)])], session + "\n" + heading + " January 12: 1pm-4pm").publish, false);
  }
});

test("a class or other swim cannot borrow the lap label from the same quote", () => {
  for (const quote of ["Lap Swim 6am-7am Adaptive Swim 8am-9am", "Lap Swim 6am-7am Family Swim 8am-9am", "Lap Swim Lessons 8am-9am"]) {
    assert.equal(on("2027-01-12", [facts([swim("08:00", "09:00", quote)])], quote).publish, false, quote);
  }
});

test("one printed range can serve concurrent public programs", () => {
  for (const [label, programs] of [
    ["Family/Lap Swim (Small/Main)", ["lap", "family"]],
    ["Lap Swim (Main Pool) Rec/Family Swim (Small Pool)", ["lap", "family"]],
    ["Senior Swim / Self-Guided Exercise", ["senior"]],
  ]) {
    const quote = label + " 8am-9am";
    const rows = programs.map((program) => swim("08:00", "09:00", quote, { program }));
    assert.equal(on("2027-01-12", [facts(rows)], quote).publish, true, quote);
  }
});

test("observed holidays require explicit hours too", () => {
  for (const date of ["2027-07-05", "2027-06-18"]) assert.ok(holidayOn(date), date);
});

test("an unfamiliar swim in another range cannot borrow lap swim's label", () => {
  const quote = "Lap Swim 8am-9am Open Swim 10am-11am";
  assert.equal(on("2027-01-12", [facts([swim("10:00", "11:00", quote)])], quote).publish, false);
});

test("compact program labels retain their audience", () => {
  for (const [label, program] of [["FamilySwim", "family"], ["RecSwim", "family"], ["SeniorSwim", "senior"], ["TherapySwim", "senior"], ["ParentandTotSwim", "parent_tot"]]) {
    const quote = label + " 8am-9am";
    assert.equal(on("2027-01-12", [facts([swim("08:00", "09:00", quote, {program})])], quote).publish, true, label);
  }
});

test("a printed extension or earlier replacement need not invent a time range", () => {
  const date = "2027-01-12";
  const usual = "Lap Swim 2pm-4pm";
  const session = swim("14:00", "16:00", usual);
  for (const to of ["16:00", "14:30"]) {
    const quote = "January 12 Lap Swim 12pm-" + (to === "16:00" ? "4pm" : "2:30pm");
    const changes = [notice("added", date, quote, {program: "lap", from: "12:00", to})];
    if (to !== "16:00") changes.push(notice("closed", date, usual, {program: "lap", from: to, to: "16:00"}));
    assert.deepEqual(on(date, [facts([session], changes)], usual + "\n" + quote).reasons, []);
  }
});

test("a compact unknown label cannot borrow an adjacent lap range", () => {
  const quote = "LapSwim 8am-9am OpenSwim 10am-11am";
  assert.equal(on("2027-01-12", [facts([swim("10:00", "11:00", quote)])], quote).publish, false);
});

test("a replacement boundary requires the same pool, program and dates", () => {
  const date = "2027-01-12";
  const quote = "Lap Swim 2pm-4pm";
  const moved = notice("added", date, "Lap Swim 12pm-2:30pm", {program: "lap", from: "12:00", to: "14:30"});
  for (const change of [{pool:"small"}, {program:"family"}, {end_date:"2027-01-15"}]) {
    const closed = notice("closed", date, quote, { program:"lap", from:"14:30", to:"16:00", ...change });
    const issues = factIssues(facts([], [closed, moved]), {sources:[{id:"s", text:quote + "\n" + moved.quote}]});
    assert.ok(issues.some(({fact}) => fact === closed));
  }
});
