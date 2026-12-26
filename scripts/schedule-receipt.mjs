// Only the schedules.yml publish job can call this; the read job is isolated
// and neither job chooses the recipient.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { splitFrontMatter } from "./lib/spot-frontmatter.mjs";
import { scheduleChanges } from "../schedules/receipt.mjs";
import { loadPublishers, loadVisitPlaces, pacificToday } from "../schedules/run.mjs";
import { visitChanges } from "../schedules/visits.mjs";

const endpoint = "https://swimfrancisco.com/api/schedule-receipt";
const file = "tmp/schedule-run/receipt.json";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const dateTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" });
const priority = ["withdrawn", "reduced", "changed", "added"];
const compare = (a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind);

export function sourcePage(id, pages, website) {
  if (pages.includes(website)) return website;
  return pages.find((url) => url.toLowerCase().includes(id)) ?? pages[0];
}

export function citySheet({ review }, id, changes, readings) {
  const next = review?.find((row) => row.pool === id && row.kind === "next");
  if (!next?.document) return;
  // The latest agreed sheet can be for a future season. In that case
  // use the facility page unless both readings cover every changed date.
  const covers = readings.every(({ pools }) => {
    const entries = pools.filter((e) => e.pool === id && e.basis === "swim_schedule" && e.window.end === next.date);
    return entries.length === 1 && entries[0].window.start && changes.every(({ first, last }) =>
      first >= entries[0].window.start && last <= next.date);
  });
  if (covers) return next.document;
}

/** Club hours and prices that changed, shaped like the pools in the same email. */
export function visitReceipts(places, before, after, today) {
  return places.map(({ id, name, page, pages: [source] }) => ({ id: page, name, source, changes: visitChanges(before[id], after[id], today).sort(compare) }))
    .filter(({ changes }) => changes.length);
}

export async function prepare(today, commit = git("rev-parse", "HEAD")) {
  const publishers = await loadPublishers();
  const pools = [];
  let city;
  for (const path of git("diff", "--name-only", commit + "^", commit, "--", "content/spots").split("\n")) {
    const id = /^content\/spots\/([a-z0-9-]+)\.md$/.exec(path)?.[1];
    if (!id) continue;
    const publisher = publishers.find((p) => p.pools.some((pool) => pool.id === id));
    if (!publisher) continue;
    const pages = [commit + "^", commit].map((ref) => splitFrontMatter(git("show", ref + ":" + path), path).front);
    const changes = scheduleChanges(pages[0].extra, pages[1].extra, today).sort(compare);
    if (!changes.length) continue;
    // Use authored publisher links and confirmed numeric city sheet IDs only.
    let source = sourcePage(id, publisher.pages, pages[0].extra.website);
    if (publisher.id === "rec-park") {
      const read = (name) => JSON.parse(git("show", commit + ":schedules/record/rec-park/" + name + ".json"));
      city ??= { record: read("record"), readings: [read("reader"), read("checker")] };
      const sheet = citySheet(city.record, id, changes, city.readings);
      if (/^\d{1,10}$/.test(sheet)) source = "https://recpark.sf.gov/DocumentCenter/View/" + sheet;
    }
    pools.push({ id, name: pages[0].title, source, changes });
  }
  // A commit from before the data file existed has none.
  const visits = (ref) => (git("ls-tree", "--name-only", ref, "--", "data/visits.json") ? JSON.parse(git("show", ref + ":data/visits.json")) : {});
  pools.push(...visitReceipts(await loadVisitPlaces(), visits(commit + "^"), visits(commit), today));
  return { commit, processed: git("show", "-s", "--format=%cI", commit), pools: pools.sort((a, b) => compare(a.changes[0], b.changes[0])) };
}

const GROUPS = { hours: "Hours", fees: "Fees", payment: "How to pay" };

function describe({ group, first, last, days, before, after }) {
  if (group) return `${GROUPS[group]}\n  ${before} → ${after}`;
  const dates = days === 1 ? first : `${days} dates from ${first} to ${last}`;
  return `${dates}\n  ${before} → ${after}`;
}

export function message({ commit, processed, pools }, stage, now = new Date()) {
  const attention = stage === "attention";
  const selected = pools.filter(({ changes }) => !attention || changes.some(({ kind }) => ["withdrawn", "reduced"].includes(kind)));
  if (!selected.length) return null;
  const title = selected.length === 1 ? selected[0].name : `${selected.length} places`;
  const lines = [
    attention ? "This update removes hours or prices, or marks dates unverified. It may go live before you check the source."
      : stage === "live" ? "The site is serving the update and production checks passed."
      : "Publication failed or timed out. Check the workflow before assuming these changes are live.",
    `Processed ${dateTime.format(new Date(processed))} Pacific`,
    stage === "live" ? `Verified live ${dateTime.format(now)} Pacific` : `Checked ${dateTime.format(now)} Pacific`,
  ];
  if (selected.some(({ changes }) => changes.some(({ kind }) => kind === "withdrawn"))) {
    lines.push("Unverified means we could not confirm it. The place may still be open.");
  }
  for (const { id, name, source, changes } of selected) {
    const rows = attention ? changes.filter(({ kind }) => ["withdrawn", "reduced"].includes(kind)) : changes;
    lines.push("", name, ...rows.slice(0, 5).map(describe));
    if (rows.length > 5) lines.push(`Plus ${rows.length - 5} more changes. See receipt.json in the workflow run’s artifacts.`);
    lines.push(`https://swimfrancisco.com/spots/${id}/`, `Source  ${source}`);
  }
  if (stage === "live") lines.push("", `https://github.com/cbzehner/swimfrancisco/commit/${commit}`);
  return { stage, commit, title, text: lines.join("\n") };
}

export async function deliver(payload, env = process.env, request = fetch) {
  const body = JSON.stringify(payload);
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", endpoint + "/" + createHash("sha256").update(body).digest("hex"));
  const options = { redirect: "error", signal: AbortSignal.timeout(20_000) };
  const identity = await request(url, { ...options, headers: { Authorization: "Bearer " + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } });
  if (!identity.ok) throw new Error("Identity unavailable");
  const { value } = await identity.json();
  if (!value) throw new Error("No identity token");
  const response = await request(endpoint, { ...options, method: "POST", body,
    headers: { Authorization: "Bearer " + value, "Content-Type": "application/json" } });
  if (response.status !== 204) throw new Error("Receipt rejected");
}

async function main(stage) {
  if (stage === "probe") return deliver({ stage });
  if (stage === "attention") {
    const { today } = JSON.parse(readFileSync("tmp/schedule-run/results.json", "utf8"));
    writeFileSync(file, JSON.stringify(await prepare(today), null, 2));
  }
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (data.commit !== git("rev-parse", "HEAD")) throw new Error("Unexpected commit");
  const payload = message(data, stage);
  if (payload) await deliver(payload);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(() => {
    // Do not log request details or let a mail outage prevent publication.
    console.log("::warning::Schedule notification failed. Check Worker email and GitHub identity configuration.");
  });
}
