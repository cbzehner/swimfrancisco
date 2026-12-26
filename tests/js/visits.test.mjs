import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountVisits } from "../../static/js/visits.js";
import { generateAgentData, visitorFacts } from "../../scripts/generate-agent-data.mjs";
import { expectedSpotRecords, verifySpotRecords } from "../../scripts/smoke-production.mjs";

// Just enough of a page for mountVisits.
function page() {
  const listeners = [];
  const group = { dataset: { through: "2027-01-07" }, hidden: false };
  const dates = ["2026-12-25", "2027-01-01"].map((dateTime) => ({ dateTime, hidden: false }));
  const line = { hidden: false, querySelectorAll: () => dates };
  const root = { addEventListener: (_, run) => listeners.push(run), querySelectorAll: (selector) => (selector === "[data-through]" ? [group] : [line]) };
  return { root, group, line, dates, wake: () => listeners.forEach((run) => run()) };
}

test("facts show through their last day in San Francisco, then hide without a rebuild", (t) => {
  const { root, group, line, dates, wake } = page();
  let time = "2026-12-26T18:00:00Z";
  t.mock.timers.enable({ apis: ["setInterval"] });
  const visits = mountVisits(root, { now: () => new Date(time) });
  assert.deepEqual([group.hidden, line.hidden, dates.map((date) => date.hidden)], [false, false, [true, false]], "a past closed day is dropped");
  time = "2027-01-08T07:59:00Z"; // 11:59 PM on January 7 in San Francisco.
  wake();
  assert.deepEqual([group.hidden, line.hidden], [false, true]);
  time = "2027-01-08T08:01:00Z";
  t.mock.timers.tick(60_000);
  assert.equal(group.hidden, true, "a page left open past midnight updates by itself");
  visits.dispose();
});

test("a page without visitor facts mounts nothing", () => {
  assert.equal(mountVisits({ querySelectorAll: () => [] }), null);
});

test("agents get the same facts, with the day each group ends", () => {
  const visits = { "south-end": { fees: { through: "2027-01-07" } } };
  assert.deepEqual(visitorFacts({ clubs: [{ visit: "south-end" }, { name: "Other" }] }, visits), { visitor_facts: { "south-end": visits["south-end"] } });
  assert.deepEqual(visitorFacts({}, visits), {});
});

test("the production check expects exactly what the build writes", async (t) => {
  const outputDir = await mkdtemp(join(tmpdir(), "swim-agent-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  await generateAgentData({ outputDir });
  const read = async (name) => JSON.parse(await readFile(join(outputDir, name), "utf8"));
  // Stands in for git, reading this working tree.
  const repo = new URL("../../", import.meta.url);
  const git = async ([command, ...rest]) => (command === "show" ? readFile(new URL(rest[0].split(":")[1], repo), "utf8")
    : rest.at(-1) === "data/visits.json" ? rest.at(-1)
    : (await readdir(new URL("content/spots/", repo))).map((name) => `content/spots/${name}`).join("\n"));
  const expected = await expectedSpotRecords("HEAD", git);
  await verifySpotRecords(await read("index.json"), expected, (slug) => read(`spots/${slug}.json`));
  // A rollback checks a commit from before the data file existed.
  const older = await expectedSpotRecords("HEAD", (args) => (args.at(-1).includes("visits.json") ? (args[0] === "show" ? Promise.reject(new Error("no such path")) : "") : git(args)));
  assert.ok(older.length > 0 && older.every((spot) => !spot.visitor_facts));
});
