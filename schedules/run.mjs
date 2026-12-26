#!/usr/bin/env node
// Two phases, so the agents never share a job with the token that can publish.
//
//   node schedules/run.mjs read       capture every publisher, and read what changed
//   node schedules/run.mjs publish    decide from the record and write the live pages
//   node schedules/run.mjs            both, for local use
//   ... --only rec-park,ymca          some publishers
//   ... --preview                     decide and report, but write no page
//
// schedules/record/<id>/ holds what a publisher printed and what both agents read.
// Decisions and pages are worked out from it every time. Publishers never affect
// each other.
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { CHECKER, READER, check, instructions, proveLocked, read } from "./agents.mjs";
import { addDays, datesBetween } from "./calendar.mjs";
import { allowed, browsers, capture, fingerprint } from "./capture.mjs";
import { byPool, decidePublisher, describe } from "./decide.mjs";
import { askEscalation, candidatesFor } from "./escalation.mjs";
import { doubts } from "./jev.mjs";
import { detail } from "./alert.mjs";
import { unfamiliar } from "./programs.mjs";
import { reviewQuestions } from "./review-mail.mjs";
import { decideVisit, loadVisits, publishVisit, saveVisits } from "./visits.mjs";
import { pageErrors, schedulesFor, siteByPool, siteTimes, updatePage } from "./pages.mjs";
import { splitFrontMatter } from "../scripts/lib/spot-frontmatter.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Undated pages move forward while they stay the same, but never far past a reading. */
const REREAD_DAYS = 14;

export const pacificToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
export const loadPublishers = async (root = ROOT) => parse(await readFile(join(root, "schedules/publishers.toml"), "utf8")).publisher;
/** Places read for visitor hours and prices, in the shape the read phase takes. */
export const loadVisitPlaces = async (root = ROOT) => (parse(await readFile(join(root, "schedules/publishers.toml"), "utf8")).visit ?? [])
  .map((place) => ({ ...place, visit: true, pools: [{ id: place.id, name: place.name }] }));
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const save = (path, value) => writeFile(path, `${JSON.stringify(value, null, 1)}\n`);

export async function loadRecord(directory) {
  try {
    const [record, reader, checker] = await Promise.all(["record", "reader", "checker"].map((name) => json(join(directory, `${name}.json`))));
    return { ...record, reader, checker };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** What an unfinished first read kept: the checker's answer alone. Anything unreadable counts as nothing. */
async function loadChecker(directory) {
  try {
    const checker = await json(join(directory, "checker.json"));
    return Array.isArray(checker?.other_pages) ? checker : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

// The new record replaces the old one whole, so a crash never mixes the two.
async function saveRecord(directory, work, { reader, checker, ...record }) {
  const next = `${directory}.next`;
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  for (const name of await readdir(work)) if (name.endsWith(".pdf")) await cp(join(work, name), join(next, name));
  await save(join(next, "record.json"), record);
  await save(join(next, "reader.json"), reader);
  await save(join(next, "checker.json"), checker);
  await rm(directory, { recursive: true, force: true });
  await rename(next, directory);
}

const bare = (url) => {
  if (!URL.canParse(url)) return url;
  const { hostname, pathname, search } = new URL(url);
  return `${hostname.replace(/^www\./, "")}${pathname.replace(/\/+$/, "")}${search}`;
};

/** Pages the checker found that were not read and that nobody has ruled out. */
export const unreadPages = (checker, sources, ignore = []) => {
  const known = new Set([...sources.map(({ url }) => url), ...ignore].map(bare));
  return [...new Set(checker.other_pages.map(({ url }) => url).filter((url) => !known.has(bare(url))))];
};

/** How many pages the checker may add in one run before a person should look. */
const EXTRA_PAGES = 5;

/**
 * Phase one. Saves a new record when both agents read a changed source, and returns
 * the state phase two needs. Holds no permission to change a page. `again(record)` asks for
 * a new reading of an unchanged source.
 */
export async function readPublisher({ publisher, browser, today, root = ROOT, agents = { read, check }, asked = instructions, veto = null, captureWith = capture, again = () => false }) {
  const directory = join(root, "schedules/record", publisher.id);
  const work = await mkdtemp(join(tmpdir(), `swim-${publisher.id}-`));
  try {
    const previous = await loadRecord(directory);
    // Pages the checker added stay only while nobody has ruled them out or promoted them.
    const settled = new Set([...(publisher.ignore ?? []), ...publisher.pages].map(bare));
    let extra = [...new Set(previous?.extra_pages ?? [])].filter((url) => !settled.has(bare(url)));
    // Pages an earlier checker found that nobody has read yet are captured again until they are read or ruled out.
    const unresolved = (checker, sources) => {
      const urls = new Set(unreadPages(checker, sources, publisher.ignore));
      return checker.other_pages.filter(({ url }) => urls.delete(url));
    };
    // With no complete record, a checker.json left by an earlier unfinished read is all there is.
    const stored = previous ? null : await loadChecker(directory);
    const pending = previous ? unresolved(previous.checker, previous.bundle.sources) : stored ? unresolved(stored, publisher.pages.map((url) => ({ url }))) : [];
    // Persist discoveries before another capture or read can fail, with or without an earlier
    // record. Only a successful replacement record can establish that both agents saw the new
    // evidence, and it replaces this file along with the rest.
    let held = previous?.checker ?? stored;
    const remember = async (answer, current) => {
      // One checker group may fail after another found a page.
      const checker = answer.status === "fulfilled" ? answer.value : { other_pages: answer.reason?.other_pages ?? [] };
      const known = new Set(pending.map(({ url }) => bare(url)));
      const added = unresolved(checker, previous ? previous.bundle.sources : current).filter(({ url }) => !known.has(bare(url)));
      if (!added.length) return;
      pending.push(...added);
      held ??= { pools: [], other_pages: [] };
      held.other_pages.push(...added);
      await mkdir(directory, { recursive: true });
      const file = join(directory, "checker.json");
      await save(`${file}.next`, held);
      await rename(`${file}.next`, file);
    };
    const retry = [...new Set(pending.map(({ url }) => url))].filter((url) => allowed(url, publisher) && !settled.has(bare(url)) && !extra.some((page) => bare(page) === bare(url))).slice(0, EXTRA_PAGES);
    extra = [...extra, ...retry];
    const gather = () => captureWith({ publisher: { ...publisher, pages: [...publisher.pages, ...extra] }, directory: work, browser });
    const ask = (sources) => Promise.allSettled([agents.read, agents.check].map((agent) => agent({ publisher, bundle: { sources }, today })));
    const failures = (answers) => answers.flatMap((answer, index) => (answer.status === "rejected" ? [`${["reader", "checker"][index]}: ${answer.reason.message}`] : []));
    let { sources, missing } = await gather();
    // An added page that is gone is dropped, and the rest is read again.
    const gone = missing.filter(({ url, error }) => extra.some((page) => bare(page) === bare(url)) && !retry.some((page) => bare(page) === bare(url)) && /\b(404|410)\b/.test(error));
    if (gone.length) {
      extra = extra.filter((page) => !gone.some(({ url }) => bare(url) === bare(page)));
      ({ sources, missing } = await gather());
    }
    if (missing.length) {
      // A page we could read has changed, but not all of the evidence is in. The old
      // hours may be wrong. If nothing we could read changed, they still stand.
      const before = new Map(previous?.bundle.sources.map(({ url, sha256 }) => [url, sha256]));
      const seen = new Set([...sources, ...missing].map(({ url }) => url));
      // A recorded document that is no longer linked was replaced by one we could not get.
      // If a page that links documents is itself down, nothing is known about its links.
      const replaced = previous?.bundle.sources.some(({ kind, url }) => kind === "pdf" && !seen.has(url))
        && !previous.bundle.sources.some(({ kind, url }) => kind !== "pdf" && missing.some((item) => item.url === url));
      // A page that was never in the old record is new evidence, even if the old document is still linked.
      const fresh = missing.some(({ url, sha256, changed }) => changed || !before.has(url) || (sha256 && before.get(url) !== sha256));
      // With no record, nothing was ever verified, so any gap in the evidence is unread.
      const changed = !previous || sources.some(({ url, sha256 }) => before.get(url) !== sha256) || replaced || fresh;
      return changed ? { status: "unread", missing, errors: [`a page changed while others could not be captured: ${missing.map(({ url }) => url).join(", ")}`] }
        : { status: "unreachable", missing };
    }
    const instructed = await asked(publisher);
    const doubleCheck = async (record) => {
      if (!veto) return {};
      try {
        const suspected = await veto({ publisher, bundle: record.bundle, today, readings: [byPool(record.reader), byPool(record.checker)] });
        return { suspected, notes: [] };
      } catch (error) {
        return { notes: [`The closure double-check did not run: ${error.message}`] };
      }
    };
    if (previous?.fingerprint === fingerprint(sources) && previous.instructions === instructed && addDays(previous.read_on, REREAD_DAYS) > today && !pending.length && !again(previous)) {
      if (veto && !previous.suspected) {
        // A retry never extends the reading or requires the two readers again.
        const { reader, checker, ...metadata } = previous;
        const file = join(directory, "record.json");
        await save(`${file}.next`, { ...metadata, ...await doubleCheck(previous) });
        await rename(`${file}.next`, file);
      }
      return { status: "unchanged", checkDisabled: !veto };
    }
    let answers = await ask(sources);
    // The source changed and nobody has read it, so old hours may now be wrong.
    // An unchanged source with a failed reread keeps its hours. A changed one has none to keep.
    await remember(answers[1], sources);
    if (failures(answers).length) return { status: pending.length || previous?.fingerprint !== fingerprint(sources) ? "unread" : "failed", errors: failures(answers) };
    // The checker found a page nobody gave it. Capture it, and both agents read again.
    const named = [...answers[1].value.other_pages, ...pending];
    const found = unreadPages(answers[1].value, sources, publisher.ignore).filter((url) => allowed(url, publisher)).slice(0, EXTRA_PAGES);
    if (found.length) {
      const before = { sources, extra };
      extra = [...extra, ...found];
      ({ sources, missing } = await gather());
      if (missing.length) ({ sources, extra } = before);
      else {
        answers = await ask(sources);
        await remember(answers[1], sources);
        if (failures(answers).length) return { status: "unread", errors: failures(answers) };
      }
    }
    // A page named in either round counts until it is read or ruled out.
    answers[1].value.other_pages = [...new Map([...named, ...answers[1].value.other_pages].map((page) => [bare(page.url), page])).values()];
    const current = fingerprint(sources);
    // Images are only for reading. The record keeps the text and the original PDFs.
    const bundle = { sources: sources.map(({ images, ...source }) => source) };
    const record = { publisher: publisher.id, fingerprint: current, instructions: instructed, read_on: today, extra_pages: extra, models: { reader: READER.model, checker: CHECKER.model }, bundle, reader: answers[0].value, checker: answers[1].value,
      // Each decision is keyed by its evidence, so a new reading cannot inherit a stale one.
      ...(previous?.escalations && { escalations: previous.escalations }) };
    await saveRecord(directory, work, { ...record, ...await doubleCheck(record) });
    return { status: "read", checkDisabled: !veto };
  } catch (error) {
    return { status: "failed", errors: [error.message.split("\n")[0]] };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Phase two. Decides every date from the record and updates the pages that are live. */
export async function publishPublisher({ publisher, state, today, root = ROOT, preview = false, errorsOn = pageErrors }) {
  const result = { publisher: publisher.id, live: Boolean(publisher.live), status: state.status, missing: state.missing ?? [], unread: [], programs: [], notes: [], pools: {}, errors: [...state.errors ?? []] };
  try {
    const record = await loadRecord(join(root, "schedules/record", publisher.id));
    if (!record) {
      // Nothing was ever read, so any hours already on the page are unverified.
      if (publisher.live && !preview) for (const { id } of publisher.pools) {
        const page = join(root, "content/spots", `${id}.md`);
        const text = await readFile(page, "utf8");
        if (worthWriting(splitFrontMatter(text, id).front.extra, [], today)) await writeFile(page, updatePage(text, []));
        result.pools[id] = { published: 0, held: [], last: null };
      }
      return result;
    }
    result.unread = unreadPages(record.checker, record.bundle.sources, publisher.ignore);
    result.notes = state.checkDisabled ? ["Optional closure check disabled. No Jev key configured."] : record.notes ?? [];
    result.programs = unfamiliar({ sources: record.bundle.sources, readings: [record.reader, record.checker] });
    const decided = decidePublisher({
      publisher, readings: [byPool(record.reader), byPool(record.checker)], bundle: record.bundle, today,
      suspected: (pool, date) => record.suspected?.[pool]?.[date] ?? null,
      missing: [...result.unread, ...(state.status === "unread" ? ["the page changed and has not been read"] : [])],
    });
    for (const { id } of publisher.pools) {
      const entries = byPool(record.reader)[id] ?? [];
      const days = decided[id];
      let schedules = schedulesFor(entries, days, today);
      // If the page cannot show a decision exactly, its dates come down. Leaving the
      // old page up could keep an opening the source no longer prints.
      const wrong = new Set(errorsOn({ schedules }, entries, days).map(({ date }) => date));
      if (wrong.size) {
        result.errors.push(`${id}: the page would not show what was decided on ${[...wrong].join(", ")}`);
        for (const day of days) if (wrong.has(day.date)) Object.assign(day, { publish: false, reasons: [...day.reasons, "The page could not show this day exactly"] });
        schedules = schedulesFor(entries, days, today);
        if (pageErrors({ schedules }, entries, days).length) schedules = [];
      }
      result.pools[id] = { published: days.filter((day) => day.publish).length, held: days.filter((day) => !day.publish).map(({ date, reasons, times }) => ({ date, reasons, times: describe(times) })), last: days.findLast((day) => day.publish)?.date ?? null };
      if (preview || !publisher.live) continue;
      const page = join(root, "content/spots", `${id}.md`);
      const text = await readFile(page, "utf8");
      const { extra } = splitFrontMatter(text, id).front;
      // Nobody saw the source today, so leave the verified dates to run out, and
      // report the dates the page really shows, not the ones just calculated.
      if (["unreachable", "failed"].includes(state.status)) result.pools[id] = displayed(extra, today);
      else if (worthWriting(extra, schedules, today)) await writeFile(page, updatePage(text, schedules));
    }
  } catch (error) {
    result.status = "failed";
    result.errors.push(error.message.split("\n")[0]);
  }
  return result;
}

/** A disagreement is read again the next day, not reused for two weeks. */
export const unsettled = (visit, today) => (record) => {
  if (record.read_on >= today) return false;
  try { return Object.keys(decideVisit({ visit, record, today }).held).length > 0; } catch { return true; }
};

/** Phase two for visitor hours and prices. They share one data file, so they are saved together. */
export async function publishVisits({ visits, states, today, root = ROOT, preview = false }) {
  const file = join(root, "data/visits.json");
  const before = await loadVisits(file);
  const entries = { ...before };
  const results = [];
  for (const visit of visits) {
    const { [visit.id]: old = {} } = before;
    const state = states[visit.id] ?? { status: "failed", errors: ["nothing was read"] };
    const { result, entry } = await loadRecord(join(root, "schedules/record", visit.id))
      .then((record) => publishVisit({ visit, record, state, old, today }))
      // A source we saw but cannot decide from comes down. One nobody saw runs out.
      .catch((error) => publishVisit({ visit, record: null, state: { ...state, errors: [error.message.split("\n")[0]] }, old, today }));
    results.push(result);
    if (visit.live) entries[visit.id] = entry;
  }
  if (!preview && visits.some(({ live }) => live)) await saveVisits(file, entries);
  return results;
}

const UNCHECKED = "The review escalation check did not run or its evidence changed. Unchecked questions were not queued, and the next run retries.";

/**
 * Part of the read phase, which may call agents. Previews what publishing would ask
 * the city, and adds decisions on the questions not yet cached to the state.
 */
export async function escalationState({ publisher, state, today, root = ROOT, agent }) {
  if (publisher.id !== "rec-park") return state;
  try {
    const result = await publishPublisher({ publisher, state, today, root, preview: true });
    const record = await loadRecord(join(root, "schedules/record", publisher.id)).catch(() => null);
    const uncached = candidatesFor(record, result, reviewQuestions(record, result, today)).filter(({ key }) => typeof record.escalations?.[key] !== "boolean");
    if (!uncached.length) return state;
    return { ...state, escalation: { decisions: await askEscalation(uncached, { agent }) } };
  } catch {
    // The cause can quote the prompt or the answer, so none of it is passed on.
    return { ...state, escalation: { error: UNCHECKED } };
  }
}

/** Replaces the city's questions in its record, so an unsound run leaves none behind. */
export async function saveReview(result, { root = ROOT, today, escalation } = {}) {
  if (result.publisher !== "rec-park") return;
  const directory = join(root, "schedules/record", result.publisher);
  const file = join(directory, "record.json");
  let metadata;
  try {
    metadata = await json(file);
  } catch (error) {
    // No record, or one nothing can read: there are no questions in it to clear.
    if (error.code === "ENOENT" || error instanceof SyntaxError) return;
    throw error;
  }
  // The publish result already reports a reading that cannot be loaded.
  const record = await loadRecord(directory).catch(() => null);
  const rows = reviewQuestions(record, result, today);
  const candidates = candidatesFor(record, result, rows);
  // Added only now: an earlier error would have dropped every question.
  // Only a decision on exactly this evidence counts.
  const known = { ...metadata.escalations, ...escalation?.decisions };
  const decided = Object.fromEntries(candidates.filter(({ key }) => typeof known[key] === "boolean").map(({ key }) => [key, known[key]]));
  if (escalation?.error || Object.keys(decided).length !== candidates.length) result.errors.push(UNCHECKED);
  const refused = new Set(candidates.filter(({ key }) => decided[key] !== true).map(({ question }) => question));
  const review = rows.filter((row) => !refused.has(row));
  // The Worker filters expired questions. A date rolling off alone needs no deploy.
  const current = (list) => list.filter(({ date }) => !today || date >= today);
  const learned = Object.keys(decided).some((key) => metadata.escalations?.[key] !== decided[key]);
  if (!learned && Array.isArray(metadata.review) && JSON.stringify(current(metadata.review)) === JSON.stringify(current(review))) return;
  await save(`${file}.next`, { ...metadata, review, ...(candidates.length && { escalations: decided }) });
  await rename(`${file}.next`, file);
}

const answers = (extra, dates) => dates.map((date) => JSON.stringify([siteTimes(extra, date), siteByPool(extra, date)]));
const lastDate = (windows) => (windows ?? []).map((window) => window.effective_end).sort().at(-1) ?? "";

/** What a page shows from today on, in the shape of a pool result. */
function displayed(extra, today) {
  const end = lastDate(extra.schedules);
  const dates = end >= today ? datesBetween(today, end) : [];
  const open = dates.filter((date) => siteTimes(extra, date));
  return { published: open.length, held: dates.filter((date) => !open.includes(date)).map((date) => ({ date, reasons: ["The page shows CHECK"], times: "nothing shown" })), last: open.at(-1) ?? null };
}
/**
 * Whether a page needs rewriting, judged by what swimmers would see on each date.
 * Any date whose answer changes or disappears is rewritten at once. A page that would
 * only gain later dates waits until a week is left, so quiet days make no commits.
 */
export function worthWriting(extra, schedules, today) {
  const [shown, ends] = [lastDate(extra.schedules), lastDate(schedules)];
  const last = shown > ends ? shown : ends;
  if (last < today) return false;
  const dates = datesBetween(today, last);
  const [before, after] = [answers(extra, dates), answers({ schedules }, dates)];
  const differs = dates.filter((_, index) => before[index] !== after[index]);
  return differs.some((date) => date <= shown) || (differs.length > 0 && shown < addDays(today, 7));
}

export function report(results, today) {
  const lines = [`# Schedule run, ${today}`, ""];
  for (const result of results) {
    const pools = Object.entries(result.pools);
    lines.push(`## ${result.publisher}: ${result.status}${result.live ? "" : " (not live)"}`, "");
    for (const { url, error } of result.missing) lines.push(`- Not captured: ${detail(url)} (${detail(error)})`);
    for (const url of result.unread) lines.push(`- Found by the checker but not read: ${detail(url)}`);
    for (const source of result.programs ?? []) lines.push(`- Possible unmapped public swim program in ${source}. Read the source.`);
    for (const error of result.errors) lines.push(`- Error: ${detail(error)}`);
    for (const note of result.notes) lines.push(`- ${detail(note)}`);
    for (const [id, { published, held, last }] of pools) {
      lines.push(`- ${id}: ${published} dates verified${last ? ` through ${last}` : ""}${held.length ? `, ${held.length} on CHECK` : ""}`);
      for (const { date, reasons, times } of held.slice(0, 12)) lines.push(`  - ${date}: ${detail(reasons.join("; "))} (read as: ${detail(times)})`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  const only = args.includes("--only") ? args[args.indexOf("--only") + 1]?.split(",") : null;
  const phase = ["read", "publish"].includes(args[0]) ? args[0] : "both";
  const wanted = ({ id }) => !only || only.includes(id);
  const [publishers, visits] = [(await loadPublishers()).filter(wanted), (await loadVisitPlaces()).filter(wanted)];
  if (only ? publishers.length + visits.length !== only.length : !publishers.length) throw new Error("Unknown publisher");
  const directory = join(ROOT, "tmp/schedule-run");
  await mkdir(directory, { recursive: true });
  if (phase !== "publish") {
    const today = pacificToday();
    const browser = browsers();
    const key = process.env.TYPESAFE_API_KEY;
    const veto = key ? (job) => doubts({ ...job, key }) : null;
    let locked;
    const agents = { check, read: async (job) => { await (locked ??= proveLocked()); return read(job); } };
    try {
      const states = await Promise.all([
        ...publishers.map(async (publisher) => [publisher.id,
          await escalationState({ publisher, today, state: await readPublisher({ publisher, browser, today, agents, veto }) })]),
        ...visits.map(async (visit) => [visit.id, await readPublisher({ publisher: visit, browser, today, agents, again: unsettled(visit, today) })]),
      ]);
      await save(join(directory, "state.json"), { today, publishers: Object.fromEntries(states) });
    } finally {
      await browser.close();
    }
  }
  if (phase === "read") return;
  const { today, publishers: states } = await json(join(directory, "state.json"));
  if (today !== pacificToday()) throw new Error("The reading is from another day");
  const results = await Promise.all(publishers.map((publisher) => publishPublisher({
    publisher, state: states[publisher.id] ?? { status: "failed", errors: ["nothing was read"] }, today, preview: args.includes("--preview") })));
  if (!args.includes("--preview")) for (const result of results) await saveReview(result, { today, escalation: states[result.publisher]?.escalation });
  results.push(...await publishVisits({ visits, states, today, preview: args.includes("--preview") }));
  await save(join(directory, "results.json"), { today, results });
  await writeFile(join(directory, "report.md"), report(results, today));
  console.log(report(results, today));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
