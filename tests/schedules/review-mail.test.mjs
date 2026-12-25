import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askEscalation, candidatesFor } from "../../schedules/escalation.mjs";
import { reviewQuestions } from "../../schedules/review-mail.mjs";
import { saveReview } from "../../schedules/run.mjs";
import { sendReview } from "../../worker/src/review.ts";

const URL_BASE = "https://recpark.sf.gov/DocumentCenter/View/";
const sheet = (id, number, flow = "Lap Swim 7:00am-8:00am") => ({ id, url: `${URL_BASE}${number}`, kind: "pdf", flow });
const entry = ({ end = "2026-12-31", basis = "swim_schedule", source = "sheet", uncertain = [] } = {}) => ({
  pool: "balboa-pool", basis, changes: [], window: { start: "2026-12-01", end }, weekly: [{ source, quote: "PRIVATE QUOTE" }], uncertain,
});
const record = ({ reader = [entry()], checker = [entry()], sources = [sheet("sheet", 111)] } = {}) => ({
  publisher: "rec-park", read_on: "2026-12-25", bundle: { sources }, reader: { pools: reader }, checker: { pools: checker },
});
const result = (held = [], extra = {}) => ({
  publisher: "rec-park", live: true, status: "read", errors: [], missing: [], unread: [], notes: [], pools: { "balboa-pool": { held } }, ...extra,
});
const held = (date, ...reasons) => ({ date, reasons });
const row = (kind, date, document) => ({ pool: "balboa-pool", kind, date, ...(document && { document }) });
const flagged = (note, flow) => record({ reader: [entry({ uncertain: [`UNFAMILIAR PUBLIC SWIM sheet: ${note}`] })], sources: [sheet("sheet", 111, flow)] });

test("an expiring schedule is asked about only when both readings agree on its end", () => {
  assert.deepEqual(reviewQuestions(record(), result()), [row("next", "2026-12-31", "111")]);
  assert.deepEqual(reviewQuestions(record({ checker: [entry({ end: "2026-12-30" })] }), result()), []);
});

test("a posted open-ended successor already answers the next schedule question", () => {
  const successor = { ...entry(), window: { start: "2027-01-01", end: null } };
  const pools = [entry(), successor];
  assert.deepEqual(reviewQuestions(record({ reader: pools, checker: pools }), result()), []);
});

test("rolling, closed and one-sided schedules give no questions", () => {
  const asked = result([held("2026-12-28", "The two readings differ")]);
  for (const other of [entry({ end: null }), entry({ basis: "closed" }), entry({ basis: "pool_hours" })]) {
    assert.deepEqual(reviewQuestions(record({ checker: [other] }), asked), []);
  }
});

test("only dates the city can settle are asked about", () => {
  const asked = result([
    held("2026-12-26", "The two readings differ", "The two readings differ"),
    held("2026-12-27", "The checks could not verify the notice: \"PRIVATE NOTICE\""),
    held("2026-12-28", "A session quotes words that are not on the page"),
    held("2027-01-02", "The two readings differ"),
  ]);
  const rows = reviewQuestions(record(), asked);
  assert.deepEqual(rows.filter(({ kind }) => kind === "hours"), [row("hours", "2026-12-26", "111"), row("hours", "2026-12-27", "111")]);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test("two sheets or an unofficial address give no document", () => {
  const two = record({ checker: [entry({ source: "other" })], sources: [sheet("sheet", 111), sheet("other", 222)] });
  assert.deepEqual(reviewQuestions(two, result()), [row("next", "2026-12-31")]);
  for (const url of [`${URL_BASE}111/slug`, "https://example.org/DocumentCenter/View/111"]) {
    assert.deepEqual(reviewQuestions(record({ sources: [{ ...sheet("sheet", 111), url }] }), result()), [row("next", "2026-12-31")]);
  }
});

test("a flag asks about access only when the sheet and the note both name it", () => {
  const kinds = (value) => reviewQuestions(value, result()).map(({ kind }) => kind).filter((kind) => kind !== "next");
  const flow = "Senior/Therapy/ Access\nSwim 10:30am-Noon";
  assert.deepEqual(kinds(flagged("who may join Access?", flow)), ["access"]);
  assert.deepEqual(kinds(flagged("an Adult Swim row", flow)), ["program"]);
  assert.deepEqual(kinds(flagged("who may join Access?", "Adult Swim 1:00pm-2:00pm")), ["program"]);
  const waiver = record({ reader: [entry({ uncertain: ["UNFAMILIAR PUBLIC SWIM waiver: swim"] })], sources: [sheet("sheet", 111), sheet("waiver", 222)] });
  assert.deepEqual(kinds(waiver), []);
});

test("an unsound run gives no questions", () => {
  for (const extra of [
    { live: false }, { status: "failed" }, { status: "unread" }, { status: "unreachable" }, { errors: ["broke"] },
    { missing: [{}] }, { unread: ["page"] }, { notes: ["The closure double-check did not run: timeout"] }, { publisher: "ymca" },
  ]) assert.deepEqual(reviewQuestions(record(), result([], extra)), []);
});

test("questions go from the record to the mail, and a failed run clears them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "swim-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "schedules/record/rec-park");
  await mkdir(directory, { recursive: true });
  const { reader, checker, ...metadata } = record();
  for (const [name, value] of Object.entries({ record: metadata, reader, checker })) await writeFile(join(directory, `${name}.json`), JSON.stringify(value));
  const saved = async () => JSON.parse(await readFile(join(directory, "record.json"), "utf8"));

  const differing = result([held("2026-12-28", "The two readings differ")]);
  await saveReview(structuredClone(differing), { root });
  assert.deepEqual((await saved()).review, [row("next", "2026-12-31", "111")], "no hours question without a decision");

  const decisions = await askEscalation(candidatesFor(record(), differing), { agent: async () => ({ answers: [{ id: "q1", material: true }] }) });
  await saveReview(differing, { root, escalation: { decisions } });
  const written = await saved();
  assert.deepEqual(written, { ...metadata, review: [row("next", "2026-12-31", "111"), row("hours", "2026-12-28", "111")], escalations: decisions });
  await saveReview(structuredClone(differing), { root });
  assert.deepEqual(await saved(), written, "a cached decision is reused");

  const sent = [];
  const env = { REVIEW_TO: "owner@example.com", EMAIL: { send: async (message) => sent.push(message) }, CONDITIONS: { get: async () => null, put: async () => {} } };
  await sendReview(env, written, new Date("2026-12-25T20:00:00Z"));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Balboa Pool on December 28, 2026/);
  assert.match(sent[0].text, /next Balboa Pool schedule after December 31, 2026/);

  await saveReview(result([], { status: "unchanged" }), { root, today: "2026-12-29" });
  assert.deepEqual(await saved(), written, "an expired question alone requires no deploy");

  await saveReview(result([], { publisher: "ymca" }), { root });
  assert.deepEqual(await saved(), written);
  await saveReview(result([], { status: "failed", errors: ["broke"] }), { root });
  assert.deepEqual((await saved()).review, []);

  await writeFile(join(directory, "record.json"), JSON.stringify(written));
  await writeFile(join(directory, "reader.json"), "{");
  await saveReview(result(), { root });
  assert.deepEqual((await saved()).review, []);
});

test("hours enter screening only when the digest can ask about them", () => {
  const asked = result([held("2026-12-31", "The two readings differ")]);
  const hours = (today) => reviewQuestions(record(), asked, today).filter((row) => row.kind === "hours");
  assert.equal(hours("2026-12-16").length, 0);
  assert.equal(hours("2026-12-17").length, 1);
});
