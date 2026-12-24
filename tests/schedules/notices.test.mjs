import { test } from "node:test";
import assert from "node:assert/strict";
import { datesIn, notices, unexplained } from "../../schedules/notices.mjs";

const today = "2026-12-24";
const dates = (text) => [...datesIn(text, today)].sort();
const closed = (text) => [...new Set(notices(text, today).flatMap((notice) => [...notice.dates]))].sort();

test("dates are read as people print them", () => {
  assert.deepEqual(dates("December 24TH & 31ST"), ["2026-12-24", "2026-12-31"]);
  assert.deepEqual(dates("December 28 - January 3"), ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"]);
  assert.deepEqual(dates("Monday, August 30 – Thursday, September 2, 2027").length, 4);
  assert.deepEqual(dates("12/24, 12/31 and 1/4/27"), ["2026-12-24", "2026-12-31", "2027-01-04"]);
  assert.deepEqual(dates("Jan. 5th, 12th and 19th"), ["2027-01-05", "2027-01-12", "2027-01-19"]);
  assert.deepEqual(dates("February 30, 13/45, May 5:30pm, 1/3 of the locker room, 24/7"), []);
});

test("real notices name the dates they close", () => {
  assert.deepEqual(closed("All city pools will be CLOSED at 5 p.m. on December 24TH & 31ST"), ["2026-12-24", "2026-12-31"]);
  assert.equal(closed("The pool is closed this year from December 21, 2026, to January 4, 2027.").length, 15);
  assert.deepEqual(closed("Lap Swim (8)\nCLOSED (12/24, 12/31)\n6:00pm – 7:00pm"), ["2026-12-24", "2026-12-31"]);
  assert.deepEqual(closed("Friday, December 25 (Christmas Day) CLOSED"), ["2026-12-25"]);
});

test("a neighbouring cell, a reopening and a fraction are not closures", () => {
  assert.deepEqual(closed("Lap Swim 9:00am-11:00am\n(CLOSED 12/24)\nLap Swim 10:15 am-12:00pm (12/23 & 12/30)"), ["2026-12-24"]);
  assert.deepEqual(closed("Facility Closure (1/2/2027 - 1/3/2027) Winter Break Hours (effective 1/4/2027)"), ["2027-01-02", "2027-01-03"]);
  assert.deepEqual(closed("Closed for the season. We reopen January 9"), []);
  assert.deepEqual(closed("The space will remain open, but 1/3 of the locker room will be closed at a time"), []);
  assert.deepEqual(closed("Holiday Schedule (December 15 - January 2)\nTuesday Wednesday"), []);
});

// Two notices on one date are separate notices: explaining one must not excuse the other.
const LESSONS = "Swim lessons cancelled January 12";
const CLOSURE = "Pool closed January 12";
const reading = ({ explained = [], changes = [] } = {}) => [{ weekly: [], closed_days: [], changes, not_applied: explained.map((quote) => ({ quote, source: "s", reason: "Not public swim" })) }];
const missed = (readings, order = [LESSONS, CLOSURE]) => unexplained({ readings, sources: [{ id: "s", kind: "page", text: order.map((quote) => `${quote}.`).join(" ") }], today: "2027-01-05", only: true });

test("a notice on the same date as an explained one is still unexplained, in either order", () => {
  for (const order of [[LESSONS, CLOSURE], [CLOSURE, LESSONS]]) {
    const found = missed([reading({ explained: [LESSONS] }), reading({ explained: [LESSONS] })], order);
    assert.match(found.get("2027-01-12") ?? "", /Pool closed/, order.join(" / "));
  }
});

test("a reported change on the same date does not hide another notice", () => {
  const change = { effect: "closed", start_date: "2027-01-12", end_date: "2027-01-12", program: "lap", from: "08:00", to: "08:30", pool: null, quote: "Lap swim closed 8:00-8:30am January 12", source: "s" };
  const found = missed([reading({ changes: [change] }), reading({ changes: [change] })], ["Lap swim closed 8:00-8:30am January 12", CLOSURE]);
  assert.match(found.get("2027-01-12") ?? "", /Pool closed/);
});

test("every notice needs an explanation from both readers", () => {
  for (const order of [[LESSONS, CLOSURE], [CLOSURE, LESSONS]]) {
    assert.ok(missed([reading({ explained: [LESSONS, CLOSURE] }), reading({ explained: [LESSONS] })], order).has("2027-01-12"), "one reader explained the closure");
    assert.ok(missed([reading({ explained: [LESSONS] }), reading({ explained: [LESSONS, CLOSURE] })], order).has("2027-01-12"));
    assert.ok(missed([reading({ explained: [CLOSURE] }), reading({ explained: [CLOSURE, LESSONS] })], order).has("2027-01-12"), "one reader never explained the lessons");
    assert.equal(missed([reading({ explained: [LESSONS, CLOSURE] }), reading({ explained: [CLOSURE, LESSONS] })], order).size, 0);
  }
});

test("only words about every pool reach every pool", () => {
  assert.equal(notices("All city pools closed January 12", today)[0].everywhere, true);
  assert.equal(notices("View All Locations Embarcadero YMCA Pool Closed December 28", today)[0].everywhere, false);
});

test("a date or a generic word alone cannot discharge a separate closure", () => {
  for (const quote of ["January 12", "closed", "Pool closed January 12 for invented reason"]) {
    const answers = [reading({ explained: [quote] }), reading({ explained: [quote] })];
    assert.ok(missed(answers, [CLOSURE]).has("2027-01-12"), quote);
  }
});

test("closure headings do not borrow dates from the notices below", () => {
  assert.deepEqual(notices("UPCOMING CLOSURES\nJAN 12, 2027\nSwim School is closed for break", today),
    [{ text: "JAN 12, 2027 Swim School is closed for break", dates: new Set(["2027-01-12"]), everywhere: false }]);
  assert.equal(notices("Facility Closures\n- All pools close January 12.\n- Sava pool closed January 13.", today).filter(n => n.everywhere && n.dates.has("2027-01-13")).length, 0);
  const real = notices("Facility Closures\n- All Pools will close at 5 PM on Thursday Dec 24 and 31.\n-.Sava Pool is closed for Annual Maintenance Dec 2 and reopening on Dec 22.", today);
  assert.deepEqual(real.filter((n) => n.everywhere).flatMap((n) => [...n.dates]).sort(), ["2026-12-24", "2026-12-31"]);
  assert.equal(real.find((n) => /Sava/.test(n.text))?.everywhere, false);
});

test("a closures heading with dates and no notice of its own keeps them", () => {
  assert.deepEqual(closed("Closures\nJanuary 12\nJanuary 13"), ["2027-01-12", "2027-01-13"]);
});

test("a closed holiday does not borrow the next day's opening", () => {
  assert.deepEqual(closed("December 24 (Christmas Eve): Closed\nDecember 25 (Christmas Day): Closed\nDecember 26-31 (Winter Holiday): 8:00 am-2:00 pm"), ["2026-12-24", "2026-12-25"]);
});

test("adjacent lines without punctuation still describe distinct closures", () => {
  const quote = "Lessons cancelled January 12";
  const entries = reading({ explained: [quote] });
  for (const text of [CLOSURE + "\n" + quote, quote + "\n" + CLOSURE, CLOSURE + " " + quote, quote + " " + CLOSURE]) {
    const missing = unexplained({ readings: [entries, entries], sources: [{id: "s", text}], today: "2027-01-01", only: true });
    assert.match(missing.get("2027-01-12") ?? "", /Pool closed/);
  }
});

test("a shorter cancellation cannot account for a broader one", () => {
  const quote = "Lap swim cancelled January 12";
  const change = { source: "s", start_date: "2027-01-12", end_date: "2027-01-12", quote, program: "lap", effect: "closed" };
  const entries = reading({ changes: [change] });
  for (const text of ["Family and lap swim cancelled January 12", quote + "\nFamily and lap swim cancelled January 12"]) {
    assert.ok(unexplained({ readings: [entries, entries], sources: [{id: "s", text}], today: "2027-01-01", only: true }).has("2027-01-12"));
  }
});

test("a shared date applies to both adjacent cancellations", () => {
  const entries = reading({ explained: ["January 12: Swim lessons cancelled"] });
  for (const text of ["January 12: Swim lessons cancelled. Pool closed.", "January 12: Swim lessons cancelled and pool closed.", "January 12\nSwim lessons cancelled\nPool closed"]) {
    assert.ok(unexplained({ readings: [entries, entries], sources: [{id: "s", text}], today: "2027-01-01", only: true }).has("2027-01-12"));
  }
});

test("citywide scope survives a holiday heading and a second closing word", () => {
  const text = "All city pools — Holiday hours: closes at 5pm on January 18";
  const found = notices(text, today);
  assert.ok(found.some((notice) => notice.everywhere && notice.dates.has("2027-01-18")));
  const change = {source: "s", start_date: "2027-01-18", end_date: "2027-01-18", quote: text, effect:"closed", from:"17:00"};
  const entries = reading({changes:[change]});
  assert.equal(unexplained({readings:[entries,entries],sources:[{id:"s", text}],today,only:true}).size,0);
});

test("a closure list keeps standalone dates before another dated notice", () => {
  assert.deepEqual(closed("Pool Closures\nJanuary 12\nJanuary 19: Closes at 5pm"), ["2027-01-12", "2027-01-19"]);
});

test("a long closure range above a separate description counts in full", () => {
  assert.deepEqual(closed("Upcoming Closures\nTuesday, January 12, 2027 through Thursday, January 14, 2027\nPool closed for annual maintenance"), ["2027-01-12", "2027-01-13", "2027-01-14"]);
});

test("multiword cancellation clauses retain their subjects", () => {
  const clauses = notices("No lap swim and no family swim January 12", today);
  assert.equal(clauses.length, 2);
  assert.match(clauses[0].text, /no lap swim/i);
  assert.match(clauses[1].text, /no family swim/i);
});

test("both dismissed activities can share one date", () => {
  const entries = reading({ explained: ["January 12: Swim lessons cancelled", "childcare closed"] });
  assert.equal(missed([entries, entries], ["January 12: Swim lessons cancelled and childcare closed"]).size, 0);
});

for (const [text, quote] of [
  ["Holiday hours: All pools closed January 12"],
  ["Lap Swim 9:00am-11:00am\n(CLOSED 12/24)", "Lap Swim 9:00am-11:00am (CLOSED 12/24)"],
  ["Pool closed Dec 24 and reopens Dec 26"],
  ["Pool closes at 5p.m. Dec 24", "Pool closes at 5 p.m. Dec 24"],
]) test("readers can explain " + text.replace("\n", " "), () => {
  const entries = reading({ changes: [{ source: "s", start_date: "2026-12-24", end_date: "2027-01-12", quote: quote ?? text, effect: "closed" }] });
  const found = unexplained({ readings: [entries, entries], sources: [{ id: "s", text }], today, only: true });
  assert.ok(closed(text).length);
  assert.deepEqual([...found], []);
});

test("repeated words under different headings need more than one dismissal", () => {
  const entries = reading({ explained: ["Closed January 12"] });
  assert.ok(missed([entries, entries], ["Lessons\nClosed January 12\nPool\nClosed January 12"]).has("2027-01-12"));
});

test("a trailing date or a bullet can introduce a second cancellation", () => {
  for (const quote of ["Lessons cancelled January 12", "January 12: Swim lessons cancelled"]) {
    const entries = reading({ explained: [quote] });
    for (const separator of [". ", " • ", "\n"]) {
      assert.ok(missed([entries, entries], [quote + separator + "Pool closed."]).has("2027-01-12"), quote + separator);
    }
  }
});

test("consecutive closure lists keep their own dates and printed hours", () => {
  assert.deepEqual(closed("Training Closures\nJanuary 12, 2027\nHoliday Closures\nJanuary 18, 2027"), ["2027-01-12", "2027-01-18"]);
  const quote = "Training Closures\nDecember 24, 2026\n12:00 PM – 2:30 PM";
  const entries = reading({ changes: [{ source: "s", start_date: today, end_date: today, quote, effect: "closed" }] });
  assert.equal(unexplained({ readings: [entries, entries], sources: [{ id: "s", text: quote }], today, only: true }).size, 0);
});

test("compact city dates and shared numeric months hold every closure day", () => {
  assert.deepEqual(closed("Pool closed 1/11-13"), ["2027-01-11", "2027-01-12", "2027-01-13"]);
  assert.deepEqual(closed("Pool closed 1/11 & 13"), ["2027-01-11", "2027-01-13"]);
  assert.deepEqual(closed("Pool closed January12"), ["2027-01-12"]);
});

test("abbreviations inside closure notices preserve the date and subject", () => {
  for (const weekday of ["Tues.", "Weds.", "Thurs."]) assert.deepEqual(closed("Closed " + weekday + " January 12"), ["2027-01-12"]);
  assert.match(notices("Martin Luther King Jr. Pool closes at 5pm January 12", today)[0].text, /^Martin Luther King/);
});

test("lists and ranges follow the year the publisher prints", () => {
  assert.deepEqual(closed("Pool closed January 5, 12, and 19"), ["2027-01-05", "2027-01-12", "2027-01-19"]);
  assert.deepEqual(closed("Pool closed January 12 - 14, 2026"), ["2026-01-12", "2026-01-13", "2026-01-14"]);
  assert.deepEqual(closed("Closed November 29 – December 2, 2027"), ["2027-11-29", "2027-11-30", "2027-12-01", "2027-12-02"]);
  assert.deepEqual(closed("Closed 11/25 - 11/27/2027"), ["2027-11-25", "2027-11-26", "2027-11-27"]);
  assert.deepEqual(closed("Closed December 31 to January 2, 2028"), ["2027-12-31", "2028-01-01", "2028-01-02"]);
});

test("closures longer than a season still cover interior dates", () => {
  assert.ok(closed("Closed January 1 through June 1, 2027").includes("2027-01-12"));
});

test("a heading can explain its notice even when the heading is unique", () => {
  const quote = "Swim Lessons\nCancelled January 12";
  const entries = reading({ explained: [quote] });
  assert.equal(missed([entries, entries], [quote]).size, 0);
});

test("different headings over identical date lines are separate notices", () => {
  const entries = reading({ explained: ["January 12, 2027 Closed"] });
  assert.ok(missed([entries, entries], ["Swim Lessons\nJanuary 12, 2027\nClosed\nMain Pool\nJanuary 12, 2027\nClosed"]).has("2027-01-12"));
});
