import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL, doubts, question } from "../../schedules/jev.mjs";

const pool = { id: "mlk", name: "MLK Pool" };
const entry = (changes = []) => ({ basis: "swim_schedule", window: { start: "2026-12-22", end: "2027-01-02" }, changes, weekly: ["wednesday", "thursday"].map((day) => ({ day, program: "lap", from: "07:00", to: "08:00", pool: null, quote: "", source: "p" })) });
const bundle = { sources: [{ id: "page", kind: "page", text: "Menu\nAbout us\nAll pools close at 5pm on December 24" }, { id: "sheet", kind: "pdf", text: "Lap Swim 7:00am-8:00am" }] };
const ask = (chances, readings = [{ mlk: [entry()] }, { mlk: [entry()] }]) => {
  const sent = [];
  const request = async (url, { body }) => {
    const { questions, state, model } = JSON.parse(body);
    sent.push({ url, questions, state });
    return Response.json({ model, answers: Object.fromEntries(Object.keys(questions).filter((date) => chances[date] !== undefined).map((date) => [date, { type: "noul", noul: chances[date] }])) });
  };
  return doubts({ publisher: { pools: [pool] }, bundle, today: "2026-12-23", readings, key: "k", request }).then((found) => ({ found, sent }));
};
const DATES = { "2026-12-23": 0.02, "2026-12-24": 0.9, "2026-12-30": 0.29, "2026-12-31": 0.3 };

test("only dates both agents call open are asked, and doubt starts at 30%", async () => {
  const { found, sent } = await ask(DATES);
  assert.deepEqual(Object.keys(sent[0].questions), Object.keys(DATES));
  assert.deepEqual(Object.keys(found.mlk), ["2026-12-24", "2026-12-31"]);
  assert.match(found.mlk["2026-12-24"], /90%/);
});

test("a date an agent already changed is not a missed closure", async () => {
  const known = entry([{ effect: "closed", start_date: "2026-12-24", end_date: "2026-12-24", program: null, from: "17:00", to: null }]);
  const { sent } = await ask(DATES, [{ mlk: [known] }, { mlk: [known] }]);
  assert.equal("2026-12-24" in sent[0].questions, false);
});

test("menus stay out of the question, and code says which Thursday it is", async () => {
  const { sent } = await ask(DATES);
  assert.deepEqual(sent[0].state.pages, { page: "All pools close at 5pm on December 24", sheet: "Lap Swim 7:00am-8:00am" });
  assert.match(question(pool, "2026-12-24").instructions, /Thursday, December 24, 2026\? That date is the fourth Thursday of December/);
  assert.match(question(pool, "2026-12-31").instructions, /fifth Thursday/);
});

test("a missing answer, an error or another model is a failure, never a pass", async () => {
  await assert.rejects(ask({ "2026-12-23": 0.1 }), /unanswered/);
  const call = (request) => doubts({ publisher: { pools: [pool] }, bundle, today: "2026-12-23", readings: [{ mlk: [entry()] }, { mlk: [entry()] }], key: "k", request });
  await assert.rejects(call(async () => new Response("", { status: 429 })), /HTTP 429/);
  await assert.rejects(call(async () => Response.json({ model: `${MODEL}-next`, answers: {} })), /another model/);
});

test("the closure check sees the dated schedule after an open-ended one expires", async () => {
  const current = { ...entry(), weekly: [], window: { start: "2026-12-01", end: null } };
  const next = { ...entry(), window: { start: "2027-03-03", end: "2027-03-03" } };
  const answers = { mlk: [current, next] };
  const { found } = await ask({ "2027-03-03": 0.9 }, [answers, answers]);
  assert.ok(found.mlk?.["2027-03-03"]);
});
