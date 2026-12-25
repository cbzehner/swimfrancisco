// Questions for the city, kept in the Rec & Park record for the Worker's digest.
// A row holds a pool id, a kind, a date and at most a document number. No text a
// publisher or a model wrote is ever copied into one.
import { addDays } from "./calendar.mjs";
import { FLAG } from "./programs.mjs";

const DOCUMENT = /^https:\/\/recpark\.sf\.gov\/DocumentCenter\/View\/(\d{1,10})$/;
const ACCESS_SWIM = /senior\s*\/\s*therapy\s*\/\s*access\s+swim/i;
/** Held reasons the city can settle. Anything else is our own problem, not a question. */
const ASKABLE = [
  /^The two readings differ$/,
  /^No single schedule covers this date$/,
  /^Two notices disagree /,
  /^Notices for all pools disagree:/,
  /^A notice for all pools closes this pool then:/,
  /^The checks could not verify the notice:/,
  /^A midnight cutoff needs confirmation /,
  /^A closure of all pools does not start /,
  / claims an all-day closure from a printed time range$/,
  /^Two sessions in the same pool overlap$/,
  /^A lap swim session is implausibly long /,
  /^A notice names /,
  /: the source does not state this day's hours$/,
  /^The source does not say whether the pool opens /,
];

const healthy = (result) => result.publisher === "rec-park" && result.live && ["read", "unchanged"].includes(result.status)
  && ![result.errors, result.missing, result.unread].some((list) => list.length)
  && !result.notes.some((note) => note.startsWith("The closure double-check did not run"));

/** Rows of { pool, kind, date, document? }. Empty unless the run was sound. */
export function reviewQuestions(record, result, today = record?.read_on) {
  if (!record || !healthy(result)) return [];
  const askThrough = addDays(today, 14); // Same horizon as the Worker digest.
  const sources = new Map(record.bundle.sources.map((source) => [source.id, source]));
  const readings = [record.reader, record.checker];
  const flags = readings.flatMap(({ pools }) => pools.flatMap(({ uncertain }) => uncertain ?? [])).flatMap((note) => {
    const text = note.trim();
    const match = text.startsWith(FLAG) && /^\s*([a-z0-9-]+):([\s\S]*)$/.exec(text.slice(FLAG.length));
    return match ? [{ source: match[1], access: /\baccess\b/i.test(match[2]) }] : [];
  });
  const cited = (entries) => [...new Set(entries.flatMap(({ weekly }) => weekly.map(({ source }) => source)))];
  const documentOf = (id) => (sources.get(id)?.kind === "pdf" ? DOCUMENT.exec(sources.get(id).url)?.[1] : undefined);
  // A link is only offered when every row cites the same sheet.
  const onlyDocument = (entries) => {
    const ids = cited(entries);
    return ids.length === 1 ? documentOf(ids[0]) : undefined;
  };

  const rows = new Map();
  const add = (pool, kind, date, document) => rows.set(`${pool} ${kind} ${date} ${document ?? ""}`, { pool, kind, date, ...(document && { document }) });
  for (const [pool, { held }] of Object.entries(result.pools)) {
    const dated = readings.map(({ pools }) => pools.filter((entry) => entry.pool === pool && entry.basis === "swim_schedule" && entry.window.end));
    if (dated.some((entries) => !entries.length)) continue;

    const [end, other] = dated.map((entries) => entries.map(({ window }) => window.end).sort().at(-1));
    const covered = readings.every(({ pools }) => pools.some((entry) =>
      entry.pool === pool && entry.basis === "swim_schedule" && !entry.window.end &&
      (!entry.window.start || entry.window.start <= addDays(end, 1))));
    if (!covered && end === other && end >= record.read_on) {
      add(pool, "next", end, onlyDocument(dated.flat().filter(({ window }) => window.end === end)));
    }

    for (const { date, reasons } of held) {
      if (date < today || date > askThrough) continue;
      const covering = dated.map((entries) => entries.filter(({ window }) => !(window.start && date < window.start) && date <= window.end));
      if (covering.every((entries) => entries.length) && reasons.some((reason) => ASKABLE.some((pattern) => pattern.test(reason)))) {
        add(pool, "hours", date, onlyDocument(covering.flat()));
      }
    }

    for (const entry of dated.flat().filter(({ window }) => window.end >= record.read_on)) {
      for (const id of cited([entry])) {
        const source = sources.get(id);
        if (source?.kind !== "pdf") continue;
        for (const flag of flags.filter((item) => item.source === id)) {
          add(pool, flag.access && ACCESS_SWIM.test(source.flow ?? "") ? "access" : "program", entry.window.end, documentOf(id));
        }
      }
    }
  }
  return [...rows.values()];
}
