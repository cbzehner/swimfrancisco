// Decides which visitor hours and prices publish, and writes data/visits.json. An hour or a
// price needs both readings to agree. A warning, such as a closed day, needs only one.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DAYS, addDays, datesBetween, minutes, weekday } from "./calendar.mjs";
import { UNDATED_DAYS } from "./decide.mjs";
import { quoted } from "./sources.mjs";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a text names a day of the year, given as MM-DD: "May 1", "Dec. 25" or "12/25". */
function printsDay(text, monthDay) {
  const [month, day] = monthDay.split("-").map(Number);
  return new RegExp(`\\b(?:${MONTHS[month - 1].slice(0, 3)}[a-z]*\\.?\\s*|0?${month}/)0?${day}(?:st|nd|rd|th)?(?!\\d)`, "i").test(text);
}
/** Whether a text prints a date. If it prints a year, it must print that one. */
const printsDate = (text, date) => printsDay(text, date.slice(5)) && (!/\b20\d\d\b/.test(text) || text.includes(date.slice(0, 4)));
/** The end of "December 25-27" prints no month of its own. */
const printsEnd = (text, start, end) => printsDate(text, end)
  || (start.slice(0, 7) === end.slice(0, 7) && printsDate(text, start) && new RegExp(`(?:-|–|to|through|thru|and|&)\\s*${Number(end.slice(8))}(?:st|nd|rd|th)?(?![\\d:]|\\s*[ap]\\.?m)`, "i").test(text));
const printsWeekday = (text, day) => new RegExp(`\\b(?:${day}|${day.slice(0, 3)}(?:s|rs|rsday|nesday)?)s?\\b`, "i").test(text);
const clockTimes = (text) => [...text.matchAll(/(?<![\d:.])(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?\s?m\b/gi)]
  .map(([, hour, minute, half]) => (Number(hour) % 12) * 60 + Number(minute ?? 0) + (half.toLowerCase() === "p" ? 720 : 0));
const amounts = (text) => [...text.matchAll(/\$\s?(\d[\d,]*)(?:\.(\d\d))?(?!\d)/g)].map(([, whole, cents]) => Number(whole.replaceAll(",", "")) * 100 + Number(cents ?? 0));

const PAYS = { cash_or_check: [/\bcash\b/i, /\bchecks?\b/i], card: [/\bcards?\b/i], square: [/\bsquare\b/i], cash: [/\bcash\b/i], exact_cash: [/\bexact cash\b/i], check: [/\bchecks?\b/i] };
const WHO = { child: /\b(?:child|youth)/i, adult: /\badult/i, senior: /\bsenior/i, medi_cal: /medi-?cal/i };
const FOR_VISITORS = /\bpublic\b|\bvisitors?\b|\bnon-?members?\b/i;
const NOT_ONE_VISIT = /(?<!non-?)\bmembers?\b|\bpass(?:es)?\b|water exercise/i;

/**
 * Whether the parts of a price-list quote belong together: the heading comes first, and no
 * other age group's heading sits between it and the price.
 */
function underHeading(text, quote) {
  const squash = (value) => value.replace(/\s+/g, " ").toLowerCase();
  const [heading, row] = quote.split(/\s*(?:…|\.{3})\s*/).map(squash);
  if (!row) return true;
  const page = squash(text);
  for (let at = page.indexOf(heading); at >= 0; at = page.indexOf(heading, at + 1)) {
    const end = page.indexOf(row, at + heading.length);
    if (end >= 0 && !/\(\s*\d+\s*(?:-|–|\+)|medi-?cal/.test(page.slice(at + heading.length, end))) return true;
  }
  return false;
}

/** Whether a sentence with two prices names them in the same order as the ways to pay. */
function pricesInOrder(quote, one, other) {
  const at = ({ how, cents }) => [quote.search(PAYS[how][0]), [...quote.matchAll(/\$\s?[\d,]+(?:\.\d\d)?/g)].find(([text]) => amounts(text)[0] === cents)?.index ?? -1];
  const [[method, price], [otherMethod, otherPrice]] = [at(one), at(other)];
  return [method, price, otherMethod, otherPrice].includes(-1) || (method < otherMethod) === (price < otherPrice);
}

/** What is wrong with one reading's evidence, for each group. */
function problems(reading, visit, bundle) {
  const found = { hours: [], fees: [], payment: [] };
  const pages = new Map(bundle.sources.map(({ id, text, flow }) => [id, [text, flow ?? ""]]));
  const evidence = (group, { quote, source }, name) => {
    if (!pages.get(source)?.some((text) => quoted(text, quote))) found[group].push(`${name} quotes words that are not on the page`);
    if (visit.not && quote.toLowerCase().includes(visit.not)) found[group].push(`${name} quotes a sentence about another place`);
  };
  for (const group of reading.unclear) found[group].push("The source is unclear");
  for (const row of reading.hours) {
    evidence("hours", row, "An hours row");
    const times = clockTimes(row.quote);
    if (![row.from, row.to].every((time) => times.includes(minutes(time)))) found.hours.push("An hours row uses a time its quote does not print");
    if (minutes(row.from) >= minutes(row.to)) found.hours.push("An hours row ends before it starts");
    if (!printsWeekday(row.quote, row.day)) found.hours.push("An hours row uses a weekday its quote does not print");
    if (!FOR_VISITORS.test(row.quote)) found.hours.push("An hours row does not quote that the hours are for visitors");
    const season = [row.season_start, row.season_end].filter(Boolean);
    if (season.length === 1 || !season.every((day) => printsDay(row.quote, day))) found.hours.push("A season's dates are not in the quote");
  }
  if (reading.holidays_closed) {
    evidence("hours", reading.holidays_closed, "The holiday rule");
    if (!/holiday/i.test(reading.holidays_closed.quote)) found.hours.push("The holiday rule does not mention holidays");
  }
  for (const row of reading.exceptions) {
    evidence("hours", row, "An exception");
    const { quote, start_date: start, end_date: end } = row;
    if (!printsDate(quote, start) || (end && end !== start && (end < start || !printsEnd(quote, start, end)))) found.hours.push("An exception's dates do not match its quote");
  }
  for (const change of [reading.fees_from, reading.next_fees_from].filter(Boolean)) {
    evidence("fees", change, "A price list's start date");
    if (!printsDate(change.quote, change.date)) found.fees.push("A price list's start date is not in its quote");
  }
  for (const row of reading.fees) {
    evidence("fees", row, "A price");
    if (!amounts(row.quote).includes(row.cents)) found.fees.push("A price is not in its quote");
    if (NOT_ONE_VISIT.test(row.quote)) found.fees.push("A price is for a member, a pass or a class");
    if (!(PAYS[row.how] ?? []).every((word) => word.test(row.quote))) found.fees.push("A price does not quote how to pay it");
    if (row.who === "day_use") continue;
    const texts = pages.get(row.source) ?? [];
    if (!WHO[row.who].test(row.quote) || !/drop-?in/i.test(row.quote) || !texts.some((text) => underHeading(text, row.quote))) found.fees.push("A price does not quote its group and the drop-in line under it");
    if ([row.age_min, row.age_max].some((age) => age !== null && !new RegExp(`(?<![\\d$])${age}(?!\\d)`).test(row.quote))) found.fees.push("An age is not in its quote");
  }
  // Every price in a quote must be read, so "$12 cash or $13 by card" cannot give two prices of $12.
  if (reading.fees.some((row) => amounts(row.quote).some((cents) => !reading.fees.some((other) => other.cents === cents)))) found.fees.push("A quote prints a price that was not read");
  const tiers = reading.fees.filter(({ how }) => how !== "any");
  if (tiers.some((row) => tiers.some((other) => other.who === row.who && other.how !== row.how && other.cents !== row.cents && !pricesInOrder(row.quote, row, other)))) found.fees.push("A price is matched to the wrong way to pay");
  // The page itself may print a card price that neither quote includes.
  const tiered = [...pages.values()].some(([text]) => /\$\d+(?:\.\d\d)?[^.\n]{0,60}\b(?:square|cards?)\b|\bcards?\b[^.\n]{0,20}\$\d/i.test(text));
  if (reading.fees.length && tiered && !reading.fees.some(({ how }) => ["card", "square"].includes(how))) found.fees.push("The page prints a card price that was not read");
  for (const row of reading.payment) {
    evidence("payment", row, "A way to pay");
    if (!PAYS[row.how].every((word) => word.test(row.quote))) found.payment.push("A way to pay is not in its quote");
  }
  return found;
}

const inSeason = ({ season_start: start, season_end: end }, day) => !start || (start <= end ? start <= day && day <= end : day >= start || day <= end);
const sorted = (rows) => [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/** Only the facts, in one order, so that different but valid quotes do not count as a difference. */
const facts = {
  hours: ({ hours }) => sorted(hours.map(({ day, from, to, season_start, season_end }) => ({ day, from, to, season_start, season_end }))),
  fees: ({ fees }) => {
    const rows = sorted(fees.map(({ who, age_min, age_max, how, cents }) => ({ who, age_min, age_max, how, cents })));
    // A page may repeat one of its prices without saying how to pay.
    return rows.filter((row) => row.how !== "any" || !rows.some((other) => other.how !== "any" && other.who === row.who && other.cents === row.cents));
  },
  payment: ({ payment }) => sorted(payment.map(({ how }) => ({ how }))),
};

const build = {
  hours({ rows, readings, today, through }) {
    const now = rows.filter((row) => inSeason(row, today.slice(5)));
    if (!now.length) return { reason: "No hours cover today" };
    if (new Set(now.map(({ day }) => day)).size < now.length) return { reason: "One weekday has two sets of hours" };
    // The season's last day is the last day these hours are true.
    const last = now.map(({ season_end: end }) => end && `${Number(today.slice(0, 4)) + (end < today.slice(5) ? 1 : 0)}-${end}`).filter(Boolean).sort()[0];
    const until = last && last < through ? last : through;
    const open = [...new Set(now.map(({ from, to }) => `${from} ${to}`))].map((times) => {
      const [from, to] = times.split(" ");
      return { days: DAYS.filter((day) => now.some((row) => row.day === day && row.from === from && row.to === to)), from, to };
    }).sort((a, b) => DAYS.indexOf(a.days[0]) - DAYS.indexOf(b.days[0]));
    // Only a notice that says so has no end. Otherwise a missing end is a one-day notice.
    const exceptions = readings.flatMap((reading) => reading.exceptions)
      .map(({ start_date, end_date, quote }) => ({ start_date, end_date: end_date ?? (/further notice|indefinite/i.test(quote) ? null : start_date) }));
    return { value: { through: until, open,
      closed_on_holidays: readings.some((reading) => reading.holidays_closed),
      exceptions: datesBetween(today, until).filter((date) => now.some(({ day }) => day === weekday(date))
        && exceptions.some(({ start_date, end_date }) => start_date <= date && (!end_date || date <= end_date))) } };
  },
  fees({ rows, readings, today, through }) {
    if (new Set(rows.map(({ who, how }) => `${who} ${how}`)).size < rows.length || (rows.some(({ how }) => how === "any") && rows.some(({ how }) => how !== "any"))) return { reason: "One visitor has two prices" };
    const [from, other] = readings.map((reading) => reading.fees_from?.date);
    if (from !== other) return { reason: "The two readings give different start dates" };
    if (from > today) return { waiting: `New prices start on ${from}` };
    // One reading is enough here, because a later price list only shortens what is shown.
    const next = readings.map((reading) => reading.next_fees_from?.date).filter((date) => date && (!from || date > from)).sort()[0];
    if (next <= today) return { reason: "New prices have started" };
    return { value: { through: next && addDays(next, -1) < through ? addDays(next, -1) : through, ...(next && { changes_on: next }), prices: rows.toSorted((a, b) => a.cents - b.cents || (a.age_min ?? 0) - (b.age_min ?? 0)) } };
  },
  payment: ({ rows, through }) => ({ value: { through, how: rows.map(({ how }) => how) } }),
};

/**
 * What may be shown for one place: { shown: { group: value }, held: { group: reasons },
 * waiting }. Each shown group ends on its `through` date.
 */
export function decideVisit({ visit, record, today }) {
  const readings = [record.reader, record.checker].map((answer) => answer.pools.find(({ pool }) => pool === visit.id));
  const issues = readings.map((reading) => problems(reading, visit, record.bundle));
  const result = { shown: {}, held: {}, waiting: [] };
  for (const group of visit.groups) {
    const reasons = issues.flatMap((found) => found[group]);
    const [rows, other] = readings.map(facts[group]);
    if (!same(rows, other)) reasons.push("The two readings differ");
    else if (!rows.length) reasons.push("Nothing was found");
    const { value, reason, waiting } = reasons.length ? {} : build[group]({ rows, readings, today, through: addDays(today, UNDATED_DAYS - 1) });
    if (reason) reasons.push(reason);
    if (reasons.length) result.held[group] = [...new Set(reasons)];
    else if (waiting) result.waiting.push(waiting);
    else result.shown[group] = { checked: today, ...value };
  }
  return result;
}

/** What a reader sees of a group from today to a date, whenever it was checked. */
const seen = ({ checked, through, exceptions, ...rest }, today, until) => ({ ...rest, exceptions: exceptions?.filter((date) => date >= today && date <= until) });

/**
 * The value to keep for a group. The old one stays while it says the same thing and has a
 * week left, so quiet days make no commits.
 */
export function settle(old, next, today) {
  if (!old || !next || old.through < today) return next;
  const until = old.through < next.through ? old.through : next.through;
  const unchanged = same(seen(old, today, until), seen(next, today, until)) && old.through <= next.through;
  return unchanged && (old.through >= addDays(today, 7) || old.through === next.through) ? old : next;
}

const PAY = { any: "", cash_or_check: "cash or check", card: "card", square: "Square", exact_cash: "exact cash", cash: "cash", check: "check" };
const VISITOR = { day_use: "", adult: "Adult", senior: "Senior", child: "Child", medi_cal: "Medi-Cal" };
const short = (day) => day[0].toUpperCase() + day.slice(1, 3);
const ages = ({ age_min: from, age_max: to }) => (to ? `${from ?? 0}–${to}` : from ? `${from}+` : "");
// Plain words for the owner. Everything here is a checked date, time, amount or fixed word.
const WORDS = {
  hours: ({ open, exceptions, closed_on_holidays: holidays }) => [...open.map(({ days, from, to }) => `${days.map(short).join(", ")} ${from}–${to}`),
    ...(holidays ? ["closed on holidays"] : []), ...(exceptions.length ? [`usual hours do not apply ${exceptions.join(", ")}`] : [])].join("; "),
  fees: ({ prices, changes_on: date }) => [...prices.map((row) => [VISITOR[row.who], ages(row), `$${(row.cents / 100).toFixed(2)}`, PAY[row.how]].filter(Boolean).join(" ")),
    ...(date ? [`new prices start ${date}`] : [])].join("; "),
  payment: ({ how }) => how.map((way) => PAY[way]).join(", "),
};

/** What changed for one place, in plain words. Dates that only moved on are not a change. */
export function visitChanges(before, after, today) {
  const words = (group, value) => (value ? WORDS[group](group === "hours" ? { ...value, exceptions: value.exceptions.filter((date) => date >= today) } : value) : "Unverified");
  return Object.keys(WORDS).flatMap((group) => {
    const [old, next] = [before?.[group], after?.[group]];
    const [was, is] = [words(group, old), words(group, next)];
    return was === is ? [] : [{ kind: !next ? "withdrawn" : old ? "changed" : "added", group, before: was, after: is }];
  });
}

/** One place's next entry in the data file, and its line in the run's results. */
export function publishVisit({ visit, record, state, old = {}, today }) {
  const result = { publisher: visit.id, visit: true, live: Boolean(visit.live), status: state.status, missing: state.missing ?? [], unread: [], notes: [], pools: {}, errors: [...state.errors ?? []] };
  // Nobody saw the source today, so what was confirmed before stands until it runs out.
  if (["unreachable", "failed"].includes(state.status)) return { result, entry: Object.fromEntries(Object.entries(old).filter(([, { through }]) => through >= today)) };
  // The source changed and nobody has read it, so what it used to say comes down.
  if (state.status === "unread" || !record) return { result, entry: {} };
  const { shown, held, waiting } = decideVisit({ visit, record, today });
  result.errors.push(...Object.entries(held).map(([group, reasons]) => `${visit.id} ${group}: ${reasons.join(". ")}`));
  const entry = Object.fromEntries(Object.entries(shown).map(([group, value]) => [group, settle(old[group], value, today)]));
  result.notes.push(...waiting, ...Object.entries(entry).map(([group, value]) => `${group} through ${value.through}: ${WORDS[group](value)}`));
  return { result, entry };
}

export async function loadVisits(file) {
  return JSON.parse(await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return "{}"; throw error; }));
}

export async function saveVisits(file, entries) {
  const text = `${JSON.stringify(entries, null, 1)}\n`;
  if (text === await readFile(file, "utf8").catch(() => null)) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
