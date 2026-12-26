import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadVisitPlaces, publishVisits, readPublisher, report, unsettled } from "../../schedules/run.mjs";
import { decideVisit, settle, visitChanges } from "../../schedules/visits.mjs";
import { message, visitReceipts } from "../../scripts/schedule-receipt.mjs";
import { scheduleProblem } from "../../schedules/alert.mjs";

// The words each page printed on 2026-12-25.
const DOLPHIN = `Holiday Hours: The club will be closed for public swim on Friday, December 25 for Christmas. We look forward to welcoming you back on Monday, December 28.
If you aren’t a guest of a member, you are welcome to visit the club on a day-basis during our public access hours, Monday/Wednesday/Friday between the hours of 9 a.m. and 5 p.m from November 1 to April 30 (‘Winter Season’) and the hours of 8:00 a.m. and 5 p.m. from May 1 to October 31 (‘Summer Season’). Our neighbors at the South End Rowing Club have public day-use hours on Tuesdays, Thursdays, and Saturdays.
All non-members must read and sign the waiver and pay the day-use fee. The fee can be paid either in cash or by check ($12.00), or by credit card ($12.67.)
Note, the Club is closed for public access day-use on federal and state holidays.`;
const [CLOSED, HOURS, , FEE] = [DOLPHIN.split(". We look")[0], ...DOLPHIN.split("\n").slice(1, 2), "", "The fee can be paid either in cash or by check ($12.00), or by credit card ($12.67.)"];
const SEASONS = HOURS.split(" Our neighbors")[0];
const HOLIDAYS = DOLPHIN.split("\n")[3];
const FEES = `EFFECTIVE JULY 1, 2026
Children - (0-17)
Rec Swim and Lap Swim Drop-in $2
Monthly Pass - not including lessons $27
Adult - (18-64)
Rec Swim and Lap Swim Drop-in $8
Recreation Swim Pass - 10 visits $76
Seniors (65+)
Rec Swim and Lap Swim Drop-in $7
Economic Need (Medi-Cal recipients)
Rec Swim and Lap Swim Drop-in $7`;
const DROP_IN = "Rec Swim and Lap Swim Drop-in";
const PAY = "Drop-in visitors can pay the entry fee with exact cash or credit card at the pool entrance.";

const cite = (quote, source = "page") => ({ quote, source });
const empty = { hours: [], holidays_closed: null, exceptions: [], fees: [], fees_from: null, next_fees_from: null, payment: [], unclear: [] };
const row = (day, from, to, season_start, season_end, quote = SEASONS) => ({ day, from, to, season_start, season_end, ...cite(quote) });
const dolphin = () => ({ pool: "dolphin-club", ...empty,
  hours: ["monday", "wednesday", "friday"].flatMap((day) => [row(day, "09:00", "17:00", "11-01", "04-30"), row(day, "08:00", "17:00", "05-01", "10-31")]),
  holidays_closed: cite(HOLIDAYS), exceptions: [{ start_date: "2026-12-25", end_date: "2026-12-25", ...cite(CLOSED) }],
  fees: [["cash_or_check", 1200], ["card", 1267]].map(([how, cents]) => ({ who: "day_use", age_min: null, age_max: null, how, cents, ...cite(FEE) })) });
const price = (who, age_min, age_max, cents, heading) => ({ who, age_min, age_max, how: "any", cents, ...cite(`${heading} … ${DROP_IN} $${cents / 100}`) });
const city = () => ({ pool: "city-pools", ...empty, fees_from: { date: "2026-07-01", ...cite("EFFECTIVE JULY 1, 2026") },
  fees: [price("child", 0, 17, 200, "Children - (0-17)"), price("adult", 18, 64, 800, "Adult - (18-64)"), price("senior", 65, null, 700, "Seniors (65+)"), price("medi_cal", null, null, 700, "Economic Need (Medi-Cal recipients)")],
  payment: ["exact_cash", "card"].map((how) => ({ how, ...cite(PAY) })) });
const PLACES = {
  "dolphin-club": { visit: { id: "dolphin-club", groups: ["hours", "fees"], not: "south end", live: true }, answer: dolphin, text: DOLPHIN },
  "city-pools": { visit: { id: "city-pools", groups: ["fees", "payment"], live: true }, answer: city, text: `${FEES}\n${PAY}` },
};
const TODAY = "2026-12-25";

/** Decide with one change to the reader's answer, the checker's, or both. */
function decide(id, { reader = () => {}, checker = () => {}, both = () => {}, text, today = TODAY } = {}) {
  const { visit, answer, text: page } = PLACES[id];
  const pools = [reader, checker].map((edit) => { const given = answer(); both(given); edit(given); return { pools: [given], other_pages: [] }; });
  return decideVisit({ visit, today, record: { reader: pools[0], checker: pools[1], bundle: { sources: [{ id: "page", text: text ?? page }] } } });
}
const held = (id, options) => decide(id, options).held;

test("a club shows this season's hours, its closed day and both prices", () => {
  const { shown, held: nothing } = decide("dolphin-club");
  assert.deepEqual(nothing, {});
  assert.deepEqual(shown.hours, { checked: TODAY, through: "2027-01-07", open: [{ days: ["monday", "wednesday", "friday"], from: "09:00", to: "17:00" }], closed_on_holidays: true, exceptions: ["2026-12-25"] });
  assert.deepEqual(shown.fees.prices.map(({ how, cents }) => [how, cents]), [["cash_or_check", 1200], ["card", 1267]]);
});

test("the hours end with the season, and the next day brings the new ones", () => {
  assert.equal(decide("dolphin-club", { today: "2027-04-25" }).shown.hours.through, "2027-04-30");
  const summer = decide("dolphin-club", { today: "2027-05-01" }).shown.hours;
  assert.deepEqual([summer.open[0].from, summer.through], ["08:00", "2027-05-14"]);
});

test("city prices show each age group, and how to pay", () => {
  const { shown, held: nothing } = decide("city-pools");
  assert.deepEqual(nothing, {});
  assert.deepEqual(shown.fees.prices.map(({ who, cents }) => [who, cents]), [["child", 200], ["medi_cal", 700], ["senior", 700], ["adult", 800]]);
  assert.deepEqual(shown.payment.how, ["card", "exact_cash"]);
});

test("readings that differ hold their own group and no other", () => {
  const result = decide("dolphin-club", { checker: (answer) => { answer.fees[0].cents = 1267; } });
  assert.deepEqual(Object.keys(result.held), ["fees"]);
  assert.deepEqual(Object.keys(result.shown), ["hours"]);
});

test("different quotes for the same facts agree", () => {
  assert.deepEqual(held("dolphin-club", { checker: (answer) => { for (const fee of answer.fees) fee.quote = `All non-members must read and sign the waiver and pay the day-use fee. ${FEE}`; } }), {});
});

test("one reader is enough to warn of a closed day, and none to invite", () => {
  const one = decide("dolphin-club", { reader: (answer) => { answer.exceptions = []; answer.holidays_closed = null; } }).shown.hours;
  assert.deepEqual([one.exceptions, one.closed_on_holidays], [["2026-12-25"], true]);
  // Only usual visitor days are listed, so a range over the weekend adds just its Friday.
  const weekend = "Closed to the public December 25-27.";
  const range = decide("dolphin-club", { text: `${DOLPHIN}\n${weekend}`, checker: (answer) => { answer.exceptions = [{ start_date: "2026-12-25", end_date: "2026-12-27", ...cite(weekend) }]; } }).shown.hours;
  assert.deepEqual(range.exceptions, ["2026-12-25"]);
  // A reader once left out the end of this one-day notice, which closed every later day.
  const noEnd = decide("dolphin-club", { reader: (answer) => { answer.exceptions[0].end_date = null; } }).shown.hours;
  assert.deepEqual(noEnd.exceptions, ["2026-12-25"]);
  for (const oneDay of ["Holiday notice: closed to the public December 25.", "Open to the public until 1 p.m. on December 25."]) {
    const { shown } = decide("dolphin-club", { text: `${DOLPHIN}\n${oneDay}`, reader: (answer) => { answer.exceptions = [{ start_date: "2026-12-25", end_date: null, ...cite(oneDay) }]; } });
    assert.deepEqual(shown.hours.exceptions, ["2026-12-25"], oneDay);
  }
  const notice = "Closed to the public from December 25 until further notice.";
  const until = decide("dolphin-club", { text: `${DOLPHIN}\n${notice}`, reader: (answer) => { answer.exceptions = [{ start_date: "2026-12-25", end_date: null, ...cite(notice) }]; } }).shown.hours;
  assert.deepEqual(until.exceptions, ["2026-12-25", "2026-12-28", "2026-12-30", "2027-01-01", "2027-01-04", "2027-01-06"]);
  assert.ok(held("dolphin-club", { reader: (answer) => { answer.hours.pop(); } }).hours);
});

// Both agents can make the same mistake, so each of these must be refused on its evidence.
const wrong = {
  "words that are not on the page": ["dolphin-club", "fees", (a) => { a.fees[0].quote = "Visitors pay $12.00 in cash or check"; }],
  "a price its quote does not print": ["dolphin-club", "fees", (a) => { a.fees[0].cents = 1100; }],
  "cash and card prices the wrong way round": ["dolphin-club", "fees", (a) => { [a.fees[0].cents, a.fees[1].cents] = [1267, 1200]; }],
  "a rounded price": ["dolphin-club", "fees", (a) => { a.fees[1].cents = 1200; }],
  "only the cheaper of two prices": ["dolphin-club", "fees", (a) => { a.fees = [{ ...a.fees[0], how: "any" }]; }],
  "another club's days": ["dolphin-club", "hours", (a) => { a.hours = [row("tuesday", "09:00", "17:00", null, null, HOURS)]; }],
  "a time its quote does not print": ["dolphin-club", "hours", (a) => { a.hours[0].to = "18:00"; }],
  "a weekday its quote does not print": ["dolphin-club", "hours", (a) => { a.hours[0].day = "sunday"; }],
  "a season its quote does not print": ["dolphin-club", "hours", (a) => { a.hours[0].season_end = "04-15"; }],
  "a closed day its quote does not print": ["dolphin-club", "hours", (a) => { a.exceptions[0].start_date = a.exceptions[0].end_date = "2026-12-23"; }],
  "a closure that runs past its quote": ["dolphin-club", "hours", (a) => { a.exceptions[0].end_date = "2027-01-07"; }],
  "a closure in another year": ["dolphin-club", "hours", (a) => { Object.assign(a.exceptions[0], { start_date: "2027-12-25", end_date: "2027-12-25", quote: "Christmas Day: December 25, 2026" }); }, `${DOLPHIN}\nChristmas Day: December 25, 2026`],
  "a start date the price list does not print": ["city-pools", "fees", (a) => { a.fees_from.date = "2027-07-01"; }],
  "a pass": ["city-pools", "fees", (a) => { a.fees[1] = { ...a.fees[1], cents: 7600, quote: "Adult - (18-64) … Recreation Swim Pass - 10 visits $76" }; }],
  "another age group's price": ["city-pools", "fees", (a) => { a.fees[0] = { ...a.fees[0], cents: 800, quote: `Children - (0-17) … ${DROP_IN} $8` }; }],
  "an age its quote does not print": ["city-pools", "fees", (a) => { a.fees[1].age_max = 65; }],
  "a way to pay its quote does not print": ["city-pools", "payment", (a) => { a.payment[0].how = "check"; }],
  "a source it calls unclear": ["city-pools", "fees", (a) => { a.unclear = ["fees"]; }],
};
for (const [name, [id, group, both, text]] of Object.entries(wrong)) test(`both agents giving ${name} is held`, () => assert.deepEqual(Object.keys(held(id, { both, text })), [group]));

test("a price before its way to pay is matched too", () => {
  const text = "Public day users pay $12 in cash/check and deposit it in the safe OR pay $13 by Square.";
  const tiers = (cash, square) => (answer) => { answer.fees = [["cash_or_check", cash], ["square", square]].map(([how, cents]) => ({ ...answer.fees[0], how, cents, quote: text })); };
  assert.equal(held("dolphin-club", { text: `${DOLPHIN.split("\nAll non")[0]}\n${HOLIDAYS}\n${text}`, both: tiers(1200, 1300) }).fees, undefined);
  assert.ok(held("dolphin-club", { text: `${DOLPHIN.split("\nAll non")[0]}\n${HOLIDAYS}\n${text}`, both: tiers(1300, 1200) }).fees);
});

test("ways to pay can share a price, and age groups can each have their own", () => {
  const club = DOLPHIN.split("\nAll non")[0];
  const shared = "Visitors pay $12 by cash or check, or $13 by card or Square.";
  const three = (answer) => { answer.fees = [["cash_or_check", 1200], ["card", 1300], ["square", 1300]].map(([how, cents]) => ({ ...answer.fees[0], how, cents, quote: shared })); };
  assert.equal(held("dolphin-club", { text: `${club}\n${shared}`, both: three }).fees, undefined);
  const lines = { senior: "Senior drop-in: $8 cash or check, $10 card", adult: "Adult drop-in: $10 cash or check, $12 card" };
  const groups = (answer) => { answer.fees_from = null; answer.fees = [["senior", 800, 1000], ["adult", 1000, 1200]].flatMap(([who, cash, card]) => [["cash_or_check", cash], ["card", card]].map(([how, cents]) => ({ who, age_min: null, age_max: null, how, cents, ...cite(lines[who]) }))); };
  assert.equal(held("city-pools", { text: `${lines.senior}\n${lines.adult}\n${PAY}`, both: groups }).fees, undefined);
});

test("member hours are not visitor hours", () => {
  const text = `${DOLPHIN}\nThe club is open every Monday 5 a.m.-10 p.m. to members.`;
  assert.ok(held("dolphin-club", { text, both: (answer) => { answer.hours = [row("monday", "05:00", "22:00", null, null, "The club is open every Monday 5 a.m.-10 p.m. to members.")]; } }).hours);
});

test("a repeated price without a way to pay adds nothing, and a different one holds them all", () => {
  const repeat = (cents) => (answer) => { answer.fees.push({ ...answer.fees[0], how: "any", cents, quote: `There is a day-use fee of $${cents / 100}.` }); };
  const text = `${DOLPHIN}\nThere is a day-use fee of $12.\nThere is a day-use fee of $15.`;
  assert.equal(decide("dolphin-club", { text, reader: repeat(1200) }).shown.fees.prices.length, 2);
  assert.ok(held("dolphin-club", { text, both: repeat(1500) }).fees);
});

test("a later price list waits for its date, without an alert", () => {
  const early = decide("city-pools", { today: "2026-06-20" });
  assert.deepEqual([Object.keys(early.shown), early.held, early.waiting], [["payment"], {}, ["New prices start on 2026-07-01"]]);
  assert.ok(decide("city-pools", { today: "2026-07-01" }).shown.fees);
});

test("prices end the day before a printed increase, and are read again when it starts", () => {
  const next = "New fees start July 1, 2027.";
  const later = (answer) => { answer.next_fees_from = { date: "2027-07-01", ...cite(next) }; };
  const text = `${FEES}\n${PAY}\n${next}`;
  // One reader is enough: it only shortens what is shown.
  const before = decide("city-pools", { text, reader: later, today: "2027-06-25" });
  assert.equal(before.shown.fees.through, "2027-06-30");
  // Months ahead, it is already recorded, and that rewrites the file on a quiet day.
  const early = decide("city-pools", { text, reader: later, today: "2027-02-01" }).shown.fees;
  assert.deepEqual([early.through, early.changes_on], ["2027-02-14", "2027-07-01"]);
  const { changes_on, ...unannounced } = early;
  assert.equal(settle(unannounced, early, "2027-02-01"), early);
  const started = decide("city-pools", { text, reader: later, today: "2027-07-01" });
  assert.deepEqual(started.held, { fees: ["New prices have started"] });
  // The same page, read again that day, still prints only the old prices.
  const late = decide("city-pools", { text, both: later, today: "2027-07-01" });
  assert.deepEqual(late.held, { fees: ["New prices have started"] });
});

test("readings that disagree on when prices start are held", () => {
  assert.ok(held("city-pools", { reader: (answer) => { answer.fees_from = null; } }).fees);
});

test("a heading printed twice still leads to its own price", () => {
  const text = `Swim lessons\nChildren - (0-17)\nLesson $30\nAdult - (18-64)\nLesson $50\n${FEES}\n${PAY}`;
  assert.deepEqual(held("city-pools", { text }), {});
});

async function place(t) {
  const root = await mkdtemp(join(tmpdir(), "swim-visits-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { visit: base, answer } = PLACES["dolphin-club"];
  const visit = { ...base, visit: true, name: "Dolphin Club", pages: [], domains: ["example.org"], pools: [{ id: base.id, name: "Dolphin Club" }] };
  const world = { text: DOLPHIN, missing: [], reader: answer(), checker: answer(), calls: 0 };
  const agent = (name) => async () => { world.calls += 1; return structuredClone({ pools: [world[name]], other_pages: [] }); };
  const run = async (today, options = {}) => {
    const state = await readPublisher({ publisher: visit, today, root, asked: async () => "1", agents: { read: agent("reader"), check: agent("checker") },
      captureWith: async () => ({ sources: world.missing.length ? [] : [{ id: "page", url: "https://example.org/", kind: "page", sha256: world.text, text: world.text }], missing: world.missing }),
      again: unsettled(visit, today) });
    const [result] = await publishVisits({ visits: [{ ...visit, ...options }], states: { [visit.id]: state }, today, root });
    return result;
  };
  const file = () => readFile(join(root, "data/visits.json"), "utf8").then(JSON.parse);
  return { world, run, file };
}

test("quiet days change nothing until a week is left, and call no agent", async (t) => {
  const { world, run, file } = await place(t);
  await run(TODAY);
  const first = await file();
  const quiet = await run("2026-12-31");
  assert.deepEqual(await file(), first);
  assert.match(report([quiet], "2026-12-31"), /fees through 2027-01-07/, "the report shows what the file holds");
  await run("2027-01-01");
  assert.equal((await file())["dolphin-club"].fees.through, "2027-01-14");
  assert.equal(world.calls, 2);
});

test("a changed page nobody could read takes its facts down, and an unreachable one lets them run out", async (t) => {
  const { world, run, file } = await place(t);
  await run(TODAY);
  world.missing = [{ url: "https://example.org/", error: "HTTP 503" }];
  assert.equal((await run("2026-12-26")).status, "unreachable");
  assert.equal((await file())["dolphin-club"].fees.checked, TODAY);
  await run("2027-01-08");
  assert.deepEqual((await file())["dolphin-club"], {});
  world.missing = [];
  await run("2027-01-09");
  world.missing = [{ url: "https://example.org/", changed: true, error: "HTTP 503" }];
  assert.equal((await run("2027-01-10")).status, "unread");
  assert.deepEqual((await file())["dolphin-club"], {});
});

test("a disagreement comes down, alerts, and is read again the next day", async (t) => {
  const { world, run, file } = await place(t);
  world.checker.fees[0].cents = 1267;
  const result = await run(TODAY);
  assert.deepEqual(Object.keys((await file())["dolphin-club"]), ["hours"]);
  assert.match(report([result], TODAY), /dolphin-club fees/);
  assert.match(report([result], TODAY), /closed on holidays; usual hours do not apply 2026-12-25/);
  const alert = (results) => scheduleProblem({ results, today: TODAY, jobs: { read: "success" }, runUrl: "https://example.org/run" });
  assert.deepEqual(alert([result]).state.broken, ["dolphin-club"]);
  await run(TODAY);
  assert.equal(world.calls, 2);
  world.checker.fees[0].cents = 1200;
  const settled = await run("2026-12-26");
  const printed = report([settled], "2026-12-26");
  for (const part of ["Mon, Wed, Fri 09:00–17:00", "$12.00 cash or check", "$12.67 card"]) assert.ok(printed.includes(part), part);
  assert.deepEqual([world.calls, settled.errors, alert([settled])], [4, [], null]);
  assert.deepEqual(Object.keys((await file())["dolphin-club"]), ["hours", "fees"]);
});

test("a reading nothing can use comes down and is read again", async (t) => {
  const { world, run, file } = await place(t);
  await run(TODAY);
  world.text += " ";
  const good = world.checker.exceptions;
  world.checker.exceptions = null;
  await run("2026-12-26");
  assert.deepEqual((await file())["dolphin-club"], {});
  world.checker.exceptions = good;
  assert.deepEqual((await run("2026-12-27")).errors, []);
  assert.equal(world.calls, 6);
});

test("a place that is not live writes nothing", async (t) => {
  const { run, file } = await place(t);
  assert.equal((await run(TODAY, { live: false })).live, false);
  await assert.rejects(file(), { code: "ENOENT" });
});

test("every configured place names known groups and its own pages", async () => {
  const places = await loadVisitPlaces();
  assert.deepEqual(places.map(({ id }) => id), ["south-end", "dolphin-club", "city-pools"]);
  for (const { groups, pages, domains, pools, id } of places) {
    assert.ok(groups.every((group) => ["hours", "fees", "payment"].includes(group)));
    assert.ok(pages.every((page) => domains.some((domain) => new URL(page).hostname.endsWith(domain))));
    assert.equal(pools[0].id, id);
  }
});

const club = (edit = () => {}) => {
  const entry = { hours: { checked: "2026-12-25", through: "2027-01-07", open: [{ days: ["monday", "friday"], from: "09:00", to: "17:00" }], closed_on_holidays: true, exceptions: ["2026-12-25"] },
    fees: { checked: "2026-12-25", through: "2027-01-07", prices: [{ who: "day_use", age_min: null, age_max: null, how: "cash_or_check", cents: 1200 }, { who: "day_use", age_min: null, age_max: null, how: "card", cents: 1267 }] } };
  edit(entry);
  return entry;
};

test("an email names what changed, and stays quiet about dates that only moved on", () => {
  const changes = (edit, today = "2026-12-28") => visitChanges(club(), club(edit), today);
  assert.deepEqual(changes((next) => { for (const group of Object.values(next)) Object.assign(group, { checked: "2027-01-01", through: "2027-01-14" }); next.hours.exceptions = []; }), []);
  assert.deepEqual(changes((next) => { next.fees.prices[0].cents = 1500; }), [{ kind: "changed", group: "fees", before: "$12.00 cash or check; $12.67 card", after: "$15.00 cash or check; $12.67 card" }]);
  assert.deepEqual(changes((next) => { next.hours.open[0].from = "08:00"; next.hours.exceptions = ["2027-01-01"]; }), [{ kind: "changed", group: "hours",
    before: "Mon, Fri 09:00–17:00; closed on holidays", after: "Mon, Fri 08:00–17:00; closed on holidays; usual hours do not apply 2027-01-01" }]);
  assert.deepEqual(changes((next) => { delete next.fees; }).map(({ kind, after }) => [kind, after]), [["withdrawn", "Unverified"]]);
  assert.deepEqual(visitChanges({}, club(), "2026-12-28").map(({ kind, group }) => [kind, group]), [["added", "hours"], ["added", "fees"]]);
});

test("every closed day is news when it comes into view, even right after another", () => {
  const until = (through, exceptions) => club((entry) => Object.assign(entry.hours, { through, exceptions }));
  const [change] = visitChanges(until("2027-01-07", ["2027-01-04"]), until("2027-01-14", ["2027-01-04", "2027-01-08"]), "2027-01-01");
  assert.match(change.after, /do not apply 2027-01-04, 2027-01-08$/);
});

test("an increase announced early is news before it starts", () => {
  const [change] = visitChanges(club(), club((next) => { next.fees.changes_on = "2027-07-01"; }), "2026-12-28");
  assert.deepEqual([change.kind, change.after], ["changed", "$12.00 cash or check; $12.67 card; new prices start 2027-07-01"]);
});

test("a city price names each group", () => {
  const prices = [{ who: "adult", age_min: 18, age_max: 64, how: "any", cents: 800 }, { who: "senior", age_min: 65, age_max: null, how: "any", cents: 700 }, { who: "medi_cal", age_min: null, age_max: null, how: "any", cents: 700 }];
  const [change] = visitChanges({}, { fees: { through: "2027-01-07", prices } }, TODAY);
  assert.equal(change.after, "Adult 18–64 $8.00; Senior 65+ $7.00; Medi-Cal $7.00");
});

test("price and club changes join the schedule email, with their page and source", async () => {
  const before = { "dolphin-club": club() };
  const places = await loadVisitPlaces();
  const raised = visitReceipts(places, before, { "dolphin-club": club((next) => { next.fees.prices[0].cents = 1500; }) }, TODAY);
  const receipt = (pools) => ({ commit: "a".repeat(40), processed: "2026-12-25T14:00:00Z", pools });
  const live = message(receipt(raised), "live");
  assert.equal(live.title, "Dolphin Club");
  for (const part of ["Fees", "$12.00 cash or check; $12.67 card → $15.00 cash or check; $12.67 card", "https://swimfrancisco.com/spots/aquatic-park/", "Source  https://dolphinclub.org/swimming/"]) assert.ok(live.text.includes(part), part);
  assert.equal(message(receipt(raised), "attention"), null, "a new price is not an early warning");
  const gone = visitReceipts(places, before, { "dolphin-club": {} }, TODAY);
  assert.match(message(receipt(gone), "attention").text, /Dolphin Club\nHours\n.* → Unverified/);
  assert.deepEqual(visitReceipts(places, before, before, TODAY), []);
});
