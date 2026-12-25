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

// Public pool archive review. Synthetic pages only.
const ALL_POOLS = "All Pools will close at 5 PM on Thursday Dec 24 and 31.";
const leftOver = (text, quotes) => {
  const entries = reading({ changes: quotes.flatMap(([quote, ...days]) => days.map((date) => ({ source: "s", start_date: date, end_date: date, effect: "closed", from: "17:00", quote }))) });
  return unexplained({ readings: [entries, entries], sources: [{ id: "s", kind: "page", text }], today, only: false });
};

test("an undated closures label does not hold dates its quoted notice already explains", () => {
  assert.deepEqual([...leftOver(`Facility Closures\n- ${ALL_POOLS}`, [[ALL_POOLS, "2026-12-24", "2026-12-31"]])], []);
});

test("the notice under a closures label still holds when nobody quotes it", () => {
  assert.deepEqual([...leftOver(`Facility Closures\n- ${ALL_POOLS}`, []).keys()].sort(), ["2026-12-24", "2026-12-31"]);
});

test("a dated closures heading is not explained by the notice below it", () => {
  const quote = "All Pools close at 5 PM December 31";
  assert.deepEqual([...leftOver(`Holiday Closures December 24\n- ${quote}`, [[quote, "2026-12-31"]]).keys()], ["2026-12-24"]);
});

const CITY_CLOSING = "All city pools will close at 5pm on December 24 and 31.";
const REPEATS = [ALL_POOLS, "All Pools will be closed at 5pm on Thursdays 12/24/26 and 12/31/26"];
const heldRepeat = (repeat, change = {}, printed = CITY_CLOSING) => {
  const entries = reading({ explained: [repeat], changes: ["2026-12-24", "2026-12-31"].map((date) => ({
    source: "s", start_date: date, end_date: date, effect: "closed", program: null, pool: null, from: "17:00", to: null, quote: CITY_CLOSING, ...change })) });
  return [...unexplained({ readings: [entries, entries], sources: [{ id: "s", text: printed }, { id: "index", text: repeat }], today, only: true }).keys()].sort();
};

test("a differently worded closing time repeats an applied all-pools closure", () => {
  for (const repeat of REPEATS) {
    for (const to of [null, "23:59", "24:00"]) assert.deepEqual(heldRepeat(repeat, { to }), [], `${repeat} ${to}`);
  }
});

test("only an unrestricted, grounded closure from the same time proves a repeat", () => {
  const both = ["2026-12-24", "2026-12-31"];
  for (const repeat of REPEATS) {
    for (const change of [{ effect: "hours", to: "23:59" }, { effect: "added" }, { program: "lap" }, { pool: "warm" }, { from: "16:00" }, { from: null }, { to: "19:00" },
      { quote: "All city pools will close at 4pm on December 24 and 31." }, { quote: "All city pools closed December 24 and 31." }, { source: "gone" }]) {
      assert.deepEqual(heldRepeat(repeat, change), both, `${repeat} ${JSON.stringify(change)}`);
    }
    assert.deepEqual(heldRepeat(repeat, {}, "Lap Swim 9am-11am"), both, "the applied page does not print the closure");
  }
  for (const repeat of [
    "All Pools will close at 4 PM on Thursday Dec 24 and 31.",
    "All Pools will close at 5 on Thursday Dec 24 and 31.",
    "All Pools will close at 5 PM for lessons on Thursday Dec 24 and 31.",
    "All Pools will close at 5 PM on Thursday Dec 24 and 31 for lap swim.",
  ]) assert.deepEqual(heldRepeat(repeat), both, repeat);
});

const BOTH = ["2026-12-24", "2026-12-31"];
// Nobody dismisses anything on the "index" page: each reader only applied the citywide closure.
const unaccounted = (printed, { second = {}, quote = CITY_CLOSING } = {}) => {
  const applied = (change) => [{ weekly: [], closed_days: [], not_applied: [], changes: BOTH.map((date) => ({
    source: "s", start_date: date, end_date: date, effect: "closed", program: null, pool: null, from: "17:00", to: null, quote, ...change })) }];
  return [...unexplained({ readings: [applied(), applied(second)], names: ["Harbor Pool"], others: ["North Beach Pool", "Balboa Pool"], sources: [{ id: "s", text: quote }, { id: "index", text: printed }], today, only: true }).keys()].sort();
};

test("an unaccounted strict repeat needs no dismissal", () => {
  for (const repeat of [...REPEATS,
    "North Beach Pool will be CLOSED at 5:00pm on December 24 and December 31.",
    "Balboa pool will close at 5pm on Dec. 24th and Dec. 31st",
  ]) assert.deepEqual(unaccounted(repeat), [], repeat);
});

test("both readers need the applied closure to cover a repeat", () => {
  for (const second of [{ program: "lap" }, { from: "18:00" }, { effect: "hours" }]) {
    assert.deepEqual(unaccounted(ALL_POOLS, { second }), BOTH, JSON.stringify(second));
  }
});

test("a known pool's copy is a target, never the proof", () => {
  assert.deepEqual(unaccounted(ALL_POOLS, { quote: "Balboa pool will close at 5pm on December 24 and 31." }), BOTH);
  assert.deepEqual(unaccounted("Sava pool will close at 5pm on December 24 and 31."), BOTH);
  assert.deepEqual(unaccounted("Balboa pool will close at 4pm on December 24 and 31."), BOTH);
});

const windows = (hours) => `Lap Swim (8)\nCLOSED (12/24, 12/31)\n${hours}\nFamily Swim (4)\nCLOSED (12/24, 12/31)\n${hours}`;

test("a closed window inside the closure is covered under any heading", () => {
  assert.deepEqual(unaccounted(windows("6:00pm – 7:00pm")), []);
  assert.deepEqual(unaccounted(windows("5:00pm - 6:00pm")), []);
});

test("an earlier or unclear window is not covered", () => {
  for (const hours of ["4:00pm – 7:00pm", "6:00 – 7:00pm", "6:00pm – 7:00", "6:00am – 7:00am", "6:00pm – 5:30pm"]) {
    assert.deepEqual(unaccounted(windows(hours)), BOTH, hours);
  }
});

test("the same repeat under different headings gets no bypass", () => {
  const repeat = "All pools close at 5pm on December 24 and 31.";
  assert.deepEqual(unaccounted(`Lessons\n${repeat}\nDeck\n${repeat}`), BOTH);
});

test("a recurring notice does not inherit its neighbor's dates", () => {
  const first = "• All City Pools will be CLOSED at\n5:00pm on December 24 and\nDecember 31.";
  const text = `${first}\n• All city pools will be CLOSED\nevery 4th\nThursday of the month\nfrom 12pm-2pm for Aquatics\nDivision Training`;
  const found = notices(text, today, [...BOTH, "2027-01-28"]);
  assert.equal(found.length, 2);
  assert.deepEqual([...found[1].dates], [today, "2027-01-28"]);
  assert.deepEqual([...found[0].dates].sort(), BOTH);
  assert.deepEqual(unaccounted("Balboa pool will close at 5pm on Dec. 24th and Dec. 31st", { quote: text.split("\n• ")[0] }), []);
});

// Rossi cites the shared page for its citywide closure. That does not make every notice there Rossi's.
const CITYWIDE = "All city pools closed January 5";
const heldAtRossi = (other) => {
  const entries = reading({ changes: [{ source: "index", start_date: "2027-01-05", end_date: "2027-01-05", effect: "closed", quote: CITYWIDE }] });
  return [...unexplained({ readings: [entries, entries], sources: [{ id: "index", kind: "page", text: `${CITYWIDE}.\n${other}.` }],
    today: "2027-01-05", only: false, names: ["Rossi Pool"], others: ["Sava Pool"] }).keys()];
};

test("another pool's named maintenance on a used shared page does not hold this pool", () => {
  assert.deepEqual(heldAtRossi("Sava Pool closed January 12 for annual maintenance"), []);
});

test("a mention of another pool that leaves the subject open still holds", () => {
  for (const notice of [
    "Sava Pool and Rossi closed January 12 for annual maintenance",
    "Sava Pool closed January 12 for annual maintenance and so is every other site",
    "Sava Pool closed January 12 for annual maintenance\nalong with our other site",
    "Our warm pool and\nSava Pool closed January 12 for annual maintenance",
    "Rossi Pool\nSava Pool closed January 12 for annual maintenance",
    "Sava Pool closed January 12",
  ]) assert.deepEqual(heldAtRossi(notice), ["2027-01-12"], notice);
});

test("a subject heading over a closure is not skipped as a label", () => {
  const found = leftOver(`Sava Pool Closures\n- ${ALL_POOLS}`, [[ALL_POOLS, "2026-12-24", "2026-12-31"]]);
  assert.deepEqual([...found.keys()].sort(), ["2026-12-24", "2026-12-31"]);
});

test("citywide, unnamed and own-name notices on a used shared page still hold", () => {
  for (const notice of ["All city pools closed January 12", "Pool closed January 12 for annual maintenance", "Rossi Pool closed January 12 for annual maintenance"]) {
    assert.deepEqual(heldAtRossi(notice), ["2027-01-12"], notice);
  }
});


test("a pool's own closing time can confirm the same citywide cutoff", () => {
  for (const quote of ["Harbor Pool will be closed at 5pm on December 24 and 31.", "Programs will end at 5 pm on 12/24 and 12/31"]) {
    assert.deepEqual(unaccounted(ALL_POOLS, { quote }), []);
    assert.deepEqual(unaccounted("All pools close at 4pm on 12/24 and 12/31", { quote }), BOTH);
  }
  assert.deepEqual(unaccounted(ALL_POOLS, { quote: "Other programs will end at 5 pm on 12/24 and 12/31" }), BOTH);
});

test("a wrapped PDF maintenance bullet only closes the named pool", () => {
  const quote = "All pools closed January 5";
  const entries = reading({ changes: [{ source: "s", start_date: "2027-01-05", end_date: "2027-01-05", effect: "closed", quote }] });
  const flow = quote + ".\n• Harbor Pool will be CLOSED\n1/12-1/19 for annual\nmaintenance.\nPool Info:";
  const days = (name, other) => unexplained({ readings: [entries, entries], sources: [{ id: "s", kind: "pdf", flow, text: flow }],
    today, only: false, names: [name], others: [other] });
  assert.equal(days("East Pool", "Harbor Pool").size, 0);
  assert.equal(days("Harbor Pool", "East Pool").size, 8);
});

test("an explicit heading can still date a recurring notice", () => {
  assert.deepEqual(closed("January 12\nPool closed every Tuesday for training"), ["2027-01-12"]);
});

test("every city pool includes pools that did not cite that PDF", () => {
  const flow = "Every city pool is closed January 12";
  const entries = reading({ changes: [] });
  const held = unexplained({ readings: [entries, entries], sources: [{ id: "other", kind: "pdf", flow, text: flow }], today });
  assert.ok(held.has("2027-01-12"));
});

test("a monthly closure listing its dates stops at the printed dates", () => {
  const [notice] = notices("Closed every 4th Thursday of the month for training 8/27, 9/24, 10/22", "2026-08-01", ["2026-09-24", "2026-12-24"]);
  assert.deepEqual([...notice.dates], ["2026-08-27", "2026-09-24", "2026-10-22"]);
});

test("a dismissed training copy must match the applied citywide closure", () => {
  const proof = "All city pools will be closed every 4th Thursday of the month from 12pm-2pm for training";
  const held = (quote) => {
    const entries = [{ weekly: [], changes: [{ source: "s", start_date: today, end_date: today, effect: "closed", from: "12:00", to: "14:00", quote: proof }],
      not_applied: [{ source: "other", quote, reason: "Repeated" }] }];
    return unexplained({ readings: [entries, entries], sources: [{ id: "s", text: proof }, { id: "other", text: quote }], today, horizon: [today] }).has(today);
  };
  assert.equal(held(proof.replace("12pm", "12p")), false);
  assert.equal(held(proof.replace("city ", "").replace("12pm-", "12 pm – ")), false);
  assert.equal(held(proof.replace("12pm-", "11am-")), true);
});

test("a starting date does not suppress later weekly closures", () => {
  const [notice] = notices("All pools closed every Thursday starting January 7", today, ["2027-01-28"]);
  assert.ok(notice.dates.has("2027-01-28"));
});

test("citywide scope can wrap across a line on an unused sheet", () => {
  const entries = reading({});
  const sources = [{ id: "other", kind: "pdf", text: "All city\npools closed January 28" }];
  assert.ok(unexplained({ readings: [entries, entries], sources, today, only: false }).has("2027-01-28"));
});

test("a dash bullet keeps its own recurrence after a wrapped date", () => {
  const text = "- All pools close at 5pm on Dec 24 and\nDec 31.\n- All city pools will be closed every 4th Thursday";
  const found = notices(text, today, [...BOTH, "2027-01-28"]);
  assert.deepEqual([...found.at(-1).dates], [today, "2027-01-28"]);
});

test("a list label cannot hide the subject of an unused PDF closure", () => {
  const entries = reading({});
  for (const subject of ["All Pools", "Rossi Pool"]) {
    const sources = [{ id: "other", kind: "pdf", text: subject + "\nFacility Closures:\n- Closed January 12 12pm-2pm" }];
    assert.ok(unexplained({ readings: [entries, entries], sources, names: ["Rossi Pool"], today, only: false }).has("2027-01-12"), subject);
  }
});
