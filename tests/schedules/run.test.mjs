import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { publishPublisher, readPublisher, report, unreadPages, worthWriting } from "../../schedules/run.mjs";
import { schedulesFor, siteTimes } from "../../schedules/pages.mjs";
import { datesBetween } from "../../schedules/calendar.mjs";
import { scheduleProblem } from "../../schedules/alert.mjs";

const TODAY = "2027-01-11";
const page = (hours = "6:00am-9:00pm") => ({ id: "hours", url: "https://example.org/hours", kind: "page", sha256: hours, text: `Pool hours every Tuesday ${hours}` });
const facts = (from = "06:00", to = "21:00", quote = "Pool hours every Tuesday 6:00am-9:00pm") => ({
  pools: [{ pool: "test-pool", basis: "pool_hours", window: { start: null, end: null }, weekly: [{ day: "tuesday", program: "access", from, to, pool: null, quote, source: "hours" }], closed_days: ["monday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => ({ day, quote: "every Tuesday", source: "hours" })), changes: [], not_applied: [], uncertain: [] }], other_pages: [],
});

async function setup(t, { live = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "swim-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "content/spots"), { recursive: true });
  const path = join(root, "content/spots/test-pool.md");
  await writeFile(path, '+++\ntitle = "Test"\n\n[extra]\ntype = "pool"\n+++\n');
  const calls = [];
  const state = { sources: [page()], missing: [], reader: facts(), checker: facts() };
  const agent = (name) => async () => { calls.push(name); if (state[name] instanceof Error) throw state[name]; return structuredClone(state[name]); };
  const publisher = { id: "test", name: "Test", live, pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
  const run = async (today = TODAY, { captureWith, preview, asked = async () => "playbook 1" } = {}) => publishPublisher({ publisher, today, root, preview, state: await readPublisher({
    publisher, today, root, asked, agents: { read: agent("reader"), check: agent("checker") }, captureWith: captureWith ?? (async () => ({ sources: state.sources, missing: state.missing })) }) });
  const shown = async (date) => siteTimes(parse(/^\+\+\+\n([\s\S]*?)\n\+\+\+/.exec(await readFile(path, "utf8"))[1]).extra, date);
  return { root, path, state, calls, run, shown };
}
const OPEN = { access: [["06:00", "21:00"]] };

test("a new source is read by both agents and published for two weeks", async (t) => {
  const { run, calls, shown } = await setup(t);
  const result = await run();
  assert.deepEqual([result.status, result.errors], ["read", []]);
  assert.deepEqual(calls.sort(), ["checker", "reader"]);
  assert.deepEqual(await shown("2027-01-12"), OPEN);
  assert.equal(await shown("2027-01-25"), null, "nothing is claimed past two weeks");
});

test("an unchanged source calls no agent, and rewrites its page only when time is short", async (t) => {
  const { run, calls, path, shown } = await setup(t);
  await run();
  const first = await readFile(path, "utf8");
  assert.equal((await run("2027-01-14")).status, "unchanged");
  assert.equal(await readFile(path, "utf8"), first);
  await run("2027-01-19");
  assert.notEqual(await readFile(path, "utf8"), first);
  assert.deepEqual(await shown("2027-01-26"), OPEN);
  assert.equal(calls.length, 2);
});

test("a new playbook makes both agents read again", async (t) => {
  const { run, calls } = await setup(t);
  await run();
  assert.equal((await run("2027-01-12", { asked: async () => "playbook 2" })).status, "read");
  assert.equal(calls.length, 4);
});

test("a changed source nobody can read takes its hours down", async (t) => {
  const { run, state, shown } = await setup(t);
  await run();
  state.sources = [page("7:00am-8:00pm")];
  state.checker = new Error("claude failed (1)");
  const result = await run("2027-01-12");
  assert.equal(result.status, "unread");
  assert.match(result.errors.join(), /checker: claude failed/);
  assert.equal(await shown("2027-01-12"), null);
  state.reader = state.checker = facts("07:00", "20:00", "Pool hours every Tuesday 7:00am-8:00pm");
  assert.equal((await run("2027-01-12")).status, "read");
  assert.deepEqual(await shown("2027-01-12"), { access: [["07:00", "20:00"]] });
});

test("a page that loses dates or gains a CHECK is rewritten at once", async (t) => {
  const { root, path, shown } = await setup(t);
  const publisher = { id: "test", name: "Test", live: true, pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
  const answer = facts();
  const read = (suspected) => readPublisher({ publisher, today: TODAY, root, asked: async () => JSON.stringify(suspected), veto: async () => suspected, agents: { read: async () => answer, check: async () => answer }, captureWith: async () => ({ sources: [page()], missing: [] }) });
  await publishPublisher({ publisher, today: TODAY, root, state: await read({}) });
  assert.deepEqual(await shown("2027-01-19"), OPEN);
  // The same weekly rows, but the last open Tuesday is now in doubt.
  await read({ "test-pool": { "2027-01-19": "Possible closure" } });
  await publishPublisher({ publisher, today: TODAY, root, state: { status: "unchanged" } });
  assert.equal(await shown("2027-01-19"), null);
  assert.deepEqual(await shown("2027-01-12"), OPEN);
  assert.ok(path);
});

test("one page changed while another is down: the old hours come off", async (t) => {
  const { run, state, shown } = await setup(t);
  // The holidays page was captured in the first reading, so its outage is not a new page.
  state.sources = [page(), { id: "holidays", url: "https://example.org/holidays", kind: "page", sha256: "holidays", text: "Holiday hours" }];
  await run();
  state.sources = [page()];
  state.missing = [{ url: "https://example.org/holidays", error: "HTTP 504" }];
  assert.equal((await run("2027-01-12")).status, "unreachable");
  assert.deepEqual(await shown("2027-01-12"), OPEN, "nothing that was captured has changed");
  state.sources = [page("Closed for repairs")];
  const result = await run("2027-01-12");
  assert.equal(result.status, "unread");
  assert.match(result.errors.join(), /holidays/);
  assert.equal(await shown("2027-01-12"), null);
});

test("a page the checker named once is not forgotten when it forgets", async (t) => {
  const { run, state, shown } = await setup(t);
  const found = Array.from({ length: 6 }, (_, index) => ({ url: `https://example.org/notice-${index}`, why: "" }));
  let asked = 0;
  const captureWith = async ({ publisher }) => { asked += 1; if (asked === 2) state.checker = facts(); return { sources: [page(), ...publisher.pages.map((url) => ({ ...page(), id: url, url }))], missing: [] }; };
  state.checker = { ...facts(), other_pages: found };
  assert.deepEqual((await run(TODAY, { captureWith })).unread, ["https://example.org/notice-5"]);
  assert.equal(await shown("2027-01-12"), null);
});

test("dates the page cannot show correctly come down instead of keeping old hours", async (t) => {
  const { root, shown, state } = await setup(t);
  const publisher = { id: "test", name: "Test", live: true, pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
  const read = (answer, asked) => readPublisher({ publisher, today: TODAY, root, asked: async () => asked, agents: { read: async () => answer, check: async () => answer }, captureWith: async () => state });
  await publishPublisher({ publisher, today: TODAY, root, state: await read(facts(), "1") });
  const broken = await publishPublisher({ publisher, today: TODAY, root, state: { status: "unchanged" }, errorsOn: (extra, entries, days) => days.filter((day) => day.publish && day.date === "2027-01-12") });
  assert.match(broken.errors.join(), /2027-01-12/);
  assert.equal(await shown("2027-01-12"), null);
  assert.deepEqual(await shown("2027-01-19"), OPEN);
});

test("an unreachable site keeps verified hours until they run out, and does not extend them", async (t) => {
  const { run, state, shown, calls } = await setup(t);
  await run();
  state.sources = [];
  state.missing = [{ url: "https://example.org/hours", error: "HTTP 504" }];
  assert.equal((await run("2027-01-20")).status, "unreachable");
  assert.equal(calls.length, 2);
  assert.equal(await shown("2027-01-26"), null);
});

test("a page the checker finds is captured and read before anything publishes", async (t) => {
  const { run, state, shown, calls, root } = await setup(t);
  const holiday = { id: "holiday", url: "https://example.org/holiday-hours", kind: "page", sha256: "h", text: "Holiday hours" };
  state.checker = { ...facts(), other_pages: [{ url: holiday.url, why: "Holiday hours" }] };
  const captureWith = async ({ publisher }) => ({ sources: publisher.pages.includes(holiday.url) ? [page(), holiday] : [page()], missing: [] });
  const result = await run(TODAY, { captureWith });
  assert.deepEqual([result.status, result.unread, calls.length], ["read", [], 4]);
  assert.deepEqual(await shown("2027-01-12"), OPEN);
  assert.deepEqual(JSON.parse(await readFile(join(root, "schedules/record/test/record.json"), "utf8")).extra_pages, [holiday.url]);
  assert.equal((await run("2027-01-12", { captureWith })).status, "unchanged", "the found page is now part of every run");
});

test("a found page that cannot be captured, or is on another site, stops publication", async (t) => {
  for (const url of ["https://example.org/holiday-hours", "https://elsewhere.com/hours"]) {
    const { run, state, shown } = await setup(t);
    state.checker = { ...facts(), other_pages: [{ url, why: "Holiday hours" }] };
    const captureWith = async ({ publisher }) => ({ sources: [page()], missing: publisher.pages.length ? [{ url, error: "HTTP 404" }] : [] });
    assert.deepEqual((await run(TODAY, { captureWith })).unread, [url]);
    assert.equal(await shown("2027-01-12"), null);
  }
});

test("a page already captured is not reported as unread", () => {
  const sources = [{ url: "https://www.example.org/Hours/" }];
  assert.deepEqual(unreadPages({ other_pages: [{ url: "http://example.org/Hours" }, { url: "https://example.org/other" }] }, sources), ["https://example.org/other"]);
  assert.deepEqual(unreadPages({ other_pages: [{ url: "https://example.org/other/" }] }, sources, ["https://example.org/other"]), []);
  assert.deepEqual(unreadPages({ other_pages: [{ url: "https://example.org/hours" }] }, sources), ["https://example.org/hours"], "paths can differ by case");
});

test("a publisher that is not live is decided and recorded, but its page is untouched", async (t) => {
  const { run, path, root } = await setup(t, { live: false });
  const before = await readFile(path, "utf8");
  assert.equal((await run()).pools["test-pool"].published > 0, true);
  assert.equal(await readFile(path, "utf8"), before);
  await access(join(root, "schedules/record/test/reader.json"));
});

test("the closure double-check can hold a date, and its outage is reported but not fatal", async (t) => {
  for (const [veto, expected, notes] of [
    [async () => ({ "test-pool": { "2027-01-12": "Possible closure" } }), null, 0],
    [async () => { throw new Error("HTTP 529"); }, OPEN, 1],
  ]) {
    const { root, shown, state } = await setup(t);
    const publisher = { id: "test", name: "Test", live: true, pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
    const read = await readPublisher({ publisher, today: TODAY, root, veto, agents: { read: async () => facts(), check: async () => facts() }, captureWith: async () => state });
    const result = await publishPublisher({ publisher, today: TODAY, root, state: read });
    assert.deepEqual(await shown("2027-01-12"), expected);
    assert.deepEqual(await shown("2027-01-19"), OPEN);
    assert.equal(result.notes.length, notes);
  }
});

test("a preview decides and reports without touching the page", async (t) => {
  const { run, path } = await setup(t);
  const before = await readFile(path, "utf8");
  assert.ok((await run(TODAY, { preview: true })).pools["test-pool"].published > 0);
  assert.equal(await readFile(path, "utf8"), before);
});

test("the reading phase never changes a page", async (t) => {
  const { root, path, state } = await setup(t);
  const before = await readFile(path, "utf8");
  await readPublisher({ publisher: { id: "test", live: true, pools: [{ id: "test-pool" }] }, today: TODAY, root, agents: { read: async () => facts(), check: async () => facts() }, captureWith: async () => state });
  assert.equal(await readFile(path, "utf8"), before);
});

// Regression tests for the Astra, Carbon and Opus review findings. Synthetic data only.
const LIVE = { id: "test", name: "Test", live: true, pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
const HOLIDAY = { id: "holiday", url: "https://example.org/holiday-hours", kind: "page", sha256: "h", text: "Holiday hours" };

test("a live publisher with hours on its page but no record takes them down when its first reading fails", async (t) => {
  const { run, state, root, shown } = await setup(t);
  await run();
  assert.deepEqual(await shown("2027-01-12"), OPEN);
  // As if the publisher were switched on after a failed shadow run, or added with hours already published.
  await rm(join(root, "schedules/record"), { recursive: true, force: true });
  state.sources = [page("7:00am-8:00pm")];
  state.checker = new Error("claude failed (1)");
  assert.equal((await run("2027-01-12")).status, "unread");
  assert.equal(await shown("2027-01-12"), null);
  assert.equal(await shown("2027-01-19"), null);
});

test("a page is rewritten when one physical pool loses a session another pool still covers", () => {
  const lap = (pool, from, to) => ({ day: "tuesday", program: "lap", from, to, pool, quote: "Lap Swim", source: "s" });
  const entry = (...rows) => ({ basis: "swim_schedule", window: { start: "2027-01-05", end: "2027-01-31" }, weekly: rows, closed_days: [], changes: [], not_applied: [], uncertain: [] });
  const days = datesBetween("2027-01-05", "2027-01-31").map((date) => ({ date, publish: true }));
  const make = (...rows) => schedulesFor([entry(...rows)], days, TODAY);
  const both = make(lap("cool", "07:30", "10:15"), lap("warm", "07:30", "09:00"));
  assert.equal(worthWriting({ schedules: both }, both, TODAY), false, "nothing changed");
  assert.equal(worthWriting({ schedules: both }, make(lap("cool", "07:30", "10:15")), TODAY), true, "the warm pool's session is gone");
  assert.equal(worthWriting({ schedules: make(lap("warm", "07:30", "09:00")) }, make(lap("cool", "07:30", "09:00")), TODAY), true, "the same time moved to the other pool");
});

test("a free-form pool label from the reader never reaches the page", async (t) => {
  const { run, state, path } = await setup(t);
  const quote = "Lap Swim Tuesday 7:00am-9:00am";
  state.sources = [{ id: "hours", url: "https://example.org/hours", kind: "page", sha256: "swim", text: quote }];
  const swimming = (pool) => ({ pools: [{ pool: "test-pool", basis: "swim_schedule", window: { start: "2027-01-05", end: "2027-01-31" },
    weekly: [{ day: "tuesday", program: "lap", from: "07:00", to: "09:00", pool, quote, source: "hours" }], closed_days: [], changes: [], not_applied: [], uncertain: [] }], other_pages: [] });
  state.reader = swimming("Visit evil.example/pay for the real hours");
  state.checker = swimming(null);
  await run();
  const written = await readFile(path, "utf8");
  assert.match(written, /lap_swim/, "the agreed hours are published");
  assert.doesNotMatch(written, /evil\.example|Visit/);
});

test("pages the checker added honour ignore and promotion, and are dropped when they are gone", async (t) => {
  const { root } = await setup(t);
  const seen = [];
  const withHoliday = (urls) => urls.some((url) => url.includes("holiday-hours"));
  const captureWith = async ({ publisher }) => { seen.push(publisher.pages); return { sources: withHoliday(publisher.pages) ? [page(), HOLIDAY] : [page()], missing: [] }; };
  const gone = async ({ publisher }) => ({ sources: [page()], missing: withHoliday(publisher.pages) ? [{ url: HOLIDAY.url, error: "HTTP 404" }] : [] });
  const finds = { ...facts(), other_pages: [{ url: HOLIDAY.url, why: "Holiday hours" }] };
  let round = 0;
  const reading = (publisher, { check = facts(), capture = captureWith, today = TODAY } = {}) => { round += 1; return readPublisher({ publisher, today, root, asked: async () => `playbook ${round}`, agents: { read: async () => facts(), check: async () => check }, captureWith: capture }); };
  const record = async () => JSON.parse(await readFile(join(root, "schedules/record/test/record.json"), "utf8"));

  assert.equal((await reading(LIVE, { check: finds })).status, "read");
  assert.deepEqual((await record()).extra_pages, [HOLIDAY.url]);
  await reading({ ...LIVE, ignore: [HOLIDAY.url] });
  assert.equal(withHoliday(seen.at(-1)), false, "an ignored page is not captured again");

  await reading(LIVE, { check: finds });
  await reading({ ...LIVE, pages: ["https://www.example.org/holiday-hours"] });
  assert.equal(seen.at(-1).filter((url) => url.includes("holiday-hours")).length, 1, "a promoted page is captured once");

  await reading(LIVE, { check: finds });
  const result = await reading(LIVE, { capture: gone, today: "2027-01-12" });
  assert.equal(result.status, "read", "a page that is gone is dropped and the rest is read again");
  assert.deepEqual((await record()).extra_pages, []);
});

test("a replaced document that cannot be downloaded takes the superseded hours down", async (t) => {
  const { run, shown } = await setup(t);
  const document = (name) => ({ id: `document-${name}`, url: `https://example.org/${name}.pdf`, kind: "pdf", sha256: name, text: "Pool hours" });
  await run(TODAY, { captureWith: async () => ({ sources: [page(), document("winter")], missing: [] }) });
  assert.deepEqual(await shown("2027-01-12"), OPEN);
  // The page text is unchanged, but its link now points at a new file that will not download.
  const result = await run("2027-01-12", { captureWith: async () => ({ sources: [page()], missing: [{ url: "https://example.org/spring.pdf", error: "not a PDF" }] }) });
  assert.equal(result.status, "unread");
  assert.equal(await shown("2027-01-12"), null);
});

test("an agent outage during a routine reread of an unchanged source keeps the hours and reports it", async (t) => {
  const { run, state, shown } = await setup(t);
  await run();
  state.checker = new Error("claude failed (1)");
  const result = await run("2027-01-13", { asked: async () => "playbook 2" });
  assert.notEqual(result.status, "unread");
  assert.match(result.errors.join(), /checker: claude failed/);
  assert.deepEqual(await shown("2027-01-12"), OPEN);
  assert.deepEqual(await shown("2027-01-19"), OPEN);
});

// Unfamiliar public swim programs: alert-only, never mapped, never printed raw.
const DOC = (text) => ({ id: "document-summer", url: "https://example.org/summer.pdf", kind: "pdf", sha256: text, text, flow: text });
const FLAGGED = (pool = "test-pool") => ({ ...facts(), pools: [{ ...facts().pools[0], pool, uncertain: ["UNFAMILIAR PUBLIC SWIM document-summer: Adaptive Swim evil.example/pay"] }] });
const unfamiliar = async (t, text, { reader = facts(), checker = facts() } = {}) => {
  const env = await setup(t);
  Object.assign(env.state, { sources: [page(), DOC(text)], reader, checker });
  const result = await env.run();
  const problem = scheduleProblem({ results: [result], today: TODAY, jobs: { read: "success", publish: "success" }, runUrl: "https://example.org/run" });
  return { ...env, result, problem, written: await readFile(env.path, "utf8"), text: report([result], TODAY) };
};

test("known swims, Parent and Tot, lessons and other non-swim labels raise nothing", async (t) => {
  const { result, problem, shown } = await unfamiliar(t, "LapSwim 6:00am-7:00am\nRecSwim 7am-8am\nParentandTot Swim\n9:00am-10:00am\n Learn to Swim 9am-10am    Swim Lessons 10:00am-11:00am   Swim Team 5pm-7pm\nFamily Swim 1-2pm");
  assert.deepEqual(result.programs, []);
  assert.equal(problem, null);
  assert.deepEqual(await shown("2027-01-12"), OPEN);
});

test("the scan alone finds a time-bearing label even when both agents missed it, and never prints it", async (t) => {
  for (const text of ["Adaptive Swim 10:00am-11:00am evil.example/pay", "Lap Swim 6am-7am     Adaptive Swim\n10:00am-11:00am", "Adaptive Swim\n\n10 a.m. to noon"]) {
    const { result, problem, written, text: markdown, shown } = await unfamiliar(t, text);
    assert.deepEqual(result.programs, ["document-summer"]);
    assert.match(problem.alert, /unfamiliar public swim.*test\/document-summer/i);
    assert.deepEqual(problem.state.unfamiliar, ["test/document-summer"]);
    assert.match(markdown, /document-summer/);
    for (const output of [written, markdown, problem.alert, problem.lines.join("\n")]) assert.doesNotMatch(output, /Adaptive|evil\.example/);
    assert.deepEqual(await shown("2027-01-12"), OPEN, "known hours still display");
  }
});

test("a label with no time is not flagged, and a PDF with no text is", async (t) => {
  assert.deepEqual((await unfamiliar(t, "Adaptive Swim, ask at the desk")).result.programs, []);
  assert.deepEqual((await unfamiliar(t, "  \n")).result.programs, ["document-summer"]);
});

test("one agent flag is enough, and agents plus scan make one alert item", async (t) => {
  const one = await unfamiliar(t, "Lap Swim 6:00am-7:00am", { reader: FLAGGED() });
  assert.deepEqual(one.result.programs, ["document-summer"]);
  assert.doesNotMatch(one.problem.alert + one.text + one.written, /Adaptive|evil\.example/);
  const all = await unfamiliar(t, "Adaptive Swim 10:00am-11:00am", { reader: FLAGGED(), checker: FLAGGED() });
  assert.deepEqual(all.result.programs, ["document-summer"]);
  assert.deepEqual(all.problem.state.unfamiliar, ["test/document-summer"]);
  const vague = await unfamiliar(t, "Lap Swim 6:00am-7:00am", { checker: { ...FLAGGED(), pools: [{ ...FLAGGED().pools[0], uncertain: ["UNFAMILIAR PUBLIC SWIM no-such-source: evil.example"] }] } });
  assert.deepEqual(vague.result.programs, ["unspecified"]);
});

test("a crash stays inside its publisher and appears in the report", async (t) => {
  const { run } = await setup(t);
  const result = await run(TODAY, { captureWith: async () => { throw new Error("browser closed"); } });
  assert.equal(result.status, "failed");
  assert.match(report([result], TODAY), /## test: failed\n\n- Error: browser closed/);
});

test("an additional document that cannot be read makes the old schedule unsafe", async (t) => {
  const { run, state, shown } = await setup(t);
  state.sources.push({ ...page(), kind: "pdf", id: "winter", url: "https://example.org/winter.pdf" });
  await run();
  state.missing = [{ url: "https://example.org/holiday.pdf", error: "HTTP 504" }];
  assert.equal((await run()).status, "unread");
  assert.equal(await shown("2027-01-12"), null);
});

test("an incomplete first capture withdraws the old page", async (t) => {
  const { run, shown, root, state } = await setup(t);
  await run();
  await rm(join(root, "schedules/record"), {recursive:true, force:true});
  state.missing = [{url:"https://example.org/new.pdf", error:"HTTP 504"}];
  await run();
  assert.equal(await shown("2027-01-12"), null);
});

test("changed bytes that no longer parse at the same document URL withdraw old hours", async (t) => {
  const { run, shown, state } = await setup(t);
  const pdf = DOC("Hours");
  state.sources.push(pdf);
  await run();
  state.sources = [page()];
  state.missing = [{url:pdf.url, sha256:"new", error:"extraction failed"}];
  await run();
  assert.equal(await shown("2027-01-12"), null);
});

test("a failed reread retains a newly discovered page and withdraws old hours", async (t) => {
  const {run, state, shown} = await setup(t);
  await run();
  state.reader = new Error("offline");
  state.checker.other_pages = [{url:HOLIDAY.url,why:"closure"}];
  const result = await run(TODAY,{asked:async()=>"new"});
  assert.equal(await shown("2027-01-12"),null);
  assert.match(report([result],TODAY), /holiday-hours/);
  state.reader = facts();
  state.checker = facts();
  const again = await run();
  assert.equal(await shown("2027-01-12"),null, "cache cannot erase unresolved discovery");
});

test("a failed second read keeps the first discovery until both agents read it", async (t) => {
  const { run, state, shown } = await setup(t);
  await run();
  state.checker.other_pages = [{ url: HOLIDAY.url, why: "closure" }];
  const captureWith = async ({ publisher }) => {
    if (!publisher.pages.includes(HOLIDAY.url)) return { sources: [page()], missing: [] };
    state.checker = new Error("offline");
    return { sources: [page(), HOLIDAY], missing: [] };
  };
  await run(TODAY, { asked: async () => "new", captureWith });
  state.checker = facts();
  await run();
  assert.equal(await shown("2027-01-12"), null);
  state.sources.push(HOLIDAY);
  await run();
  assert.deepEqual(await shown("2027-01-12"), OPEN);
});

test("a checker cannot inject Markdown into the run summary through an unread page", async (t) => {
  const { run, state } = await setup(t);
  state.checker.other_pages = [{url: "https://example.org/path\n@someone [click](https://invalid.example)", why: "closure"}];
  const result = await run();
  assert.equal(result.unread.length, 1);
  assert.doesNotMatch(report([result], TODAY), /@someone|\[click\]/);
});

test("the first capture remembers a discovery even without an earlier record", async (t) => {
  const { run, state, shown } = await setup(t);
  state.checker.other_pages = [{ url: HOLIDAY.url, why: "closure" }];
  const captureWith = async ({ publisher }) => {
    if (!publisher.pages.includes(HOLIDAY.url)) return { sources: [page()], missing: [] };
    state.checker = new Error("offline");
    return { sources: [page(), HOLIDAY], missing: [] };
  };
  await run(TODAY, { asked: async () => "new", captureWith });
  state.checker = facts();
  await run();
  assert.equal(await shown("2027-01-12"), null);
  state.sources.push(HOLIDAY);
  await run();
  assert.deepEqual(await shown("2027-01-12"), OPEN);
});

test("a failed checker group still reports new pages and withdraws old hours", async (t) => {
  const { run, state, shown } = await setup(t);
  await run();
  state.checker = Object.assign(new Error("another group failed"), { other_pages: [{ url: HOLIDAY.url, why: "closure" }] });
  const result = await run(TODAY, { asked: async () => "new" });
  assert.deepEqual(result.unread, [HOLIDAY.url]);
  assert.equal(await shown("2027-01-12"), null);
});

test("the optional closure check retries without rereading unchanged sources", async (t) => {
  const { root, state } = await setup(t);
  const publisher = { id: "test", pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
  let tries = 0;
  const agent = async () => { tries++; return facts(); };
  const check = (veto) => readPublisher({ publisher, today: TODAY, root, veto, agents: { read: agent, check: agent }, captureWith: async () => state });
  await check(async () => { throw new Error("offline"); });
  const retry = await check(async () => ({ "test-pool": { "2027-01-12": "Possible closure" } }));
  const result = await publishPublisher({ publisher, today: TODAY, root, state: retry });
  assert.equal(tries, 2);
  assert.deepEqual(result.notes, []);
  assert.ok(result.pools["test-pool"].held.some(({date}) => date === "2027-01-12"));
});

test("an unchanged record still reports a disabled closure check", async (t) => {
  const { root, state } = await setup(t);
  const publisher = { id: "test", pages: [], domains: ["example.org"], pools: [{ id: "test-pool", name: "Test" }] };
  const options = { publisher, today: TODAY, root, agents: {read: async () => facts(), check: async () => facts()}, captureWith: async () => state };
  await readPublisher({ ...options, veto: async () => ({}) });
  const cached = await readPublisher(options);
  const result = await publishPublisher({ publisher, today: TODAY, root, state: cached });
  assert.equal(result.status, "unchanged");
  assert.match(result.notes.join(), /disabled/);
});

test("an unchanged index that loses every PDF withdraws stale hours", async (t) => {
  const { run, state, shown } = await setup(t);
  state.sources.push(DOC("Hours"));
  await run();
  state.sources = [page()];
  state.missing = [{ url: page().url, error: "document index links no PDFs", changed: true }];
  assert.equal((await run()).status, "unread");
  assert.equal(await shown("2027-01-12"), null);
});
