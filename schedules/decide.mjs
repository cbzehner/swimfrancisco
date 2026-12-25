// Decides which dates publish. Agents answer; only this code says yes, and every
// rule here can only turn a date into CHECK. It never adds or edits hours.
import { PROGRAMS, addDays, changesOn, closedAllDay, datesBetween, holidayStated, hoursDisagree, label, minutes, openByPool, openTimes, weekday } from "./calendar.mjs";
import { cityCutoff, unexplained } from "./notices.mjs";
import { namesProgram } from "./programs.mjs";
import { quoted } from "./sources.mjs";

/** Pages without a printed window are trusted for two weeks after they were read. */
export const UNDATED_DAYS = 14;

const nth = (year, month, day, count) => {
  const first = new Date(Date.UTC(year, month - 1, 1, 12));
  return addDays(first.toISOString().slice(0, 10), ((day - first.getUTCDay() + 7) % 7) + 7 * (count - 1));
};
const lastMonday = (year, month) => {
  const last = new Date(Date.UTC(year, month, 0, 12));
  return addDays(last.toISOString().slice(0, 10), -((last.getUTCDay() + 6) % 7));
};

/** Days when a pool's usual hours often do not apply. */
export function holidayOn(date) {
  const year = Number(date.slice(0, 4));
  const thanksgiving = nth(year, 11, 4, 4);
  // Weekend holidays can also affect the nearest weekday. December 31
  // already needs an explicit statement, even when New Year's Day is Saturday.
  const fixed = {
    [`${year}-01-01`]: "New Year's Day", [`${year}-06-19`]: "Juneteenth", [`${year}-07-04`]: "Independence Day",
    [`${year}-11-11`]: "Veterans Day", [`${year}-12-25`]: "Christmas Day",
  };
  const adjacent = weekday(date) === "friday" ? addDays(date, 1) : weekday(date) === "monday" ? addDays(date, -1) : null;
  return {
    ...fixed,
    [nth(year, 1, 1, 3)]: "Martin Luther King Jr. Day", [nth(year, 2, 1, 3)]: "Presidents' Day",
    [lastMonday(year, 5)]: "Memorial Day", [nth(year, 9, 1, 1)]: "Labor Day",
    [nth(year, 10, 1, 2)]: "Indigenous Peoples' Day", [thanksgiving]: "Thanksgiving",
    [addDays(thanksgiving, 1)]: "the day after Thanksgiving", [`${year}-12-24`]: "Christmas Eve", [`${year}-12-31`]: "New Year's Eve",
  }[date] ?? (fixed[adjacent] ? `${fixed[adjacent]} (observed)` : null);
}

/** No printed date is trusted further out than this, and none is expanded past it. */
export const MAX_DAYS = 370;

// `expires` is set on each undated entry by schedulesAsOf.
const covers = (entry, date) => entry.basis !== "unknown"
  && !(entry.window.start && date < entry.window.start) && !(entry.window.end && date > entry.window.end) && !(entry.expires && date > entry.expires);

const identity = ({ start_date, end_date, effect, program, from, to, pool }) => JSON.stringify([start_date, end_date, effect, program, from, to, pool]);

/** One pool's schedules, where a closure printed on any of them binds them all. */
export function combine(entries) {
  return entries.map((entry) => {
    const known = new Set(entry.changes.map(identity));
    const others = entries.filter((other) => other !== entry && other.basis !== "unknown")
      .flatMap((other) => other.changes.filter((change) => change.effect === "closed" && !known.has(identity(change))));
    return others.length ? { ...entry, changes: [...entry.changes, ...others] } : entry;
  });
}

/** An open-ended schedule is trusted for two weeks, even alongside a dated season. */
export function schedulesAsOf(entries, today) {
  const expires = addDays(today, UNDATED_DAYS - 1);
  return combine(entries).map((entry) => entry.basis === "unknown" || entry.window.end ? entry : { ...entry, expires });
}

/** An agent's answer as { poolId: schedules }. */
export function byPool(facts) {
  return Object.fromEntries(Object.entries(Object.groupBy(facts.pools, (entry) => entry.pool)).map(([id, entries]) => [id, combine(entries)]));
}

/** The entry that answers for a date, or null when none or more than one does. */
export function entryFor(entries, date) {
  const matching = entries.filter((entry) => covers(entry, date));
  const dated = matching.filter((entry) => entry.window.start || entry.window.end);
  // A schedule can also name a closure just past its last date.
  const chosen = dated.length ? dated : matching.length ? matching : entries.filter((entry) => entry.basis !== "unknown" && closedAllDay(entry, date)).slice(0, 1);
  return chosen.length === 1 ? chosen[0] : null;
}

export function answer(entries, date) {
  const entry = entryFor(entries, date);
  return entry && openTimes(entry, date);
}

/** Dates to decide: every printed date from today, or two weeks for undated pages. */
export function horizon(readings, today) {
  const ends = datesEnding(readings, today).map((end) => (end > addDays(today, MAX_DAYS) ? addDays(today, MAX_DAYS) : end)).filter((end) => end >= today).sort();
  return ends.length ? datesBetween(today, ends.at(-1)) : [];
}

const datesEnding = (readings, today) => readings.flat().filter((entry) => entry.basis !== "unknown")
  .flatMap((entry) => [entry.window.end ?? addDays(today, UNDATED_DAYS - 1),
    ...entry.changes.filter((change) => entry.window.end && closedAllDay(entry, change.end_date)).map((change) => change.end_date)]);

/** Why a publisher is held when a schedule reaches further than the bound, or null. */
const tooFar = (readings, today) => {
  const end = datesEnding(readings, today).find((date) => date > addDays(today, MAX_DAYS));
  return end ? `A schedule runs to ${end}, more than ${MAX_DAYS} days away` : null;
};

// One spelling for clock ranges, so a range in a quote can be found on its page.
const clockText = (text) => text.normalize("NFKC").toLowerCase().replace(/\bnoon\b/g, "12:00pm").replace(/\bmidnight\b/g, "12:00am")
  .replace(/([ap])\.\s?m\b\.?/g, "$1m").replace(/[‐-―]/g, "-").replace(/\s*-\s*/g, "-").replace(/\s+/g, " ").replace(/(\d) (?=[ap]m\b)/g, "$1");
// "12p-2pm": a marker attached to the start of a range whose end is spelled out.
const SHORT = /(?<![\d:./])((?:1[0-2]|0?[1-9])(?::[0-5]\d)?) ?([ap])(?= ?(?:-|to|until|till) ?(?:1[0-2]|0?[1-9])(?::[0-5]\d)?[ap]m\b)/g;

// In that spelling: a range whose end says am or pm, and a closing time.
const RANGE = /(?<![\d:./])(?:1[0-2]|0?[1-9])(?::[0-5]\d)?(?:[ap]m)?(?:-| (?:to|until|till) )(?:1[0-2]|0?[1-9])(?::[0-5]\d)?[ap]m\b/;
const AT_CLOCK = /\bat (?:1[0-2]|[1-9])(?::[0-5]\d)?[ap]m\b/;

/**
 * Whether the pages print a range bare at least once, and nowhere continue it with
 * other digits, am, pm or another end. `half` ("a" or "p") also allows that same
 * suffix to be spelled out elsewhere.
 */
const endsThere = (range, pages, half) => {
  const same = half && new RegExp(`^ ?${half}m(?![a-z])`);
  let bare = false;
  for (const text of pages.map(clockText)) {
    for (let at = text.indexOf(range); at >= 0; at = text.indexOf(range, at + range.length)) {
      if (/[\d:]/.test(text[at - 1] ?? "")) return false;
      const after = text.slice(at + range.length, at + range.length + 8);
      if (same && same.test(after)) continue;
      if (/^(?: ?[ap](?![a-z])| ?[ap]m|[:.]?\d|-| ?(?:to|until|till)\b)/.test(after)) return false;
      bare = true;
    }
  }
  return bare;
};

const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
// A day of the month, never a number that carries a clock or an a/p marker.
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?(?![a-z\\d]|[:.]\\d|\\s*[ap](?:\\.?\\s?m)?\\b)";
const YEAR = "(?:,?\\s*20\\d\\d(?![a-z\\d]|:))?";
const DATE = new RegExp(`(?:\\b(?:${MONTH})(?![a-z])\\.?\\s*|(?<![\\d/])(?:1[0-2]|0?[1-9])/)${DAY}(?:/(?:20)?\\d\\d(?!\\d|:))?${YEAR}`);
const NEXT_DAY = new RegExp(`^\\s*(?:,\\s*(?:and\\b|&)?|and\\b|&|-|to\\b|through\\b|thru\\b)\\s*${DAY}(?!/)${YEAR}`);

/**
 * Whether a text has a number that is not part of a date, so it may be a time.
 * A following day must be later than the one before: "January 28, 12-2" is not a list of days.
 */
function mayPrintTime(text) {
  let rest = text.normalize("NFKC").toLowerCase().replace(/[‐-―]/g, "-");
  for (let date = DATE.exec(rest); date; date = DATE.exec(rest)) {
    let end = date.index + date[0].length;
    let last = Number(date[1]);
    for (let next = NEXT_DAY.exec(rest.slice(end)); next && Number(next[1]) > last; next = NEXT_DAY.exec(rest.slice(end))) {
      last = Number(next[1]);
      end += next[0].length;
    }
    rest = `${rest.slice(0, date.index)} ${rest.slice(end)}`;
  }
  // "4th Thursday" counts weeks, not hours.
  return /\d/.test(rest.replace(/\b[1-5](?:st|nd|rd|th)\b/g, " "));
}

/**
 * Every clock time a text prints, as minutes. A time without am or pm takes it from
 * the end of its range: "1:30-3pm" starts at 13:30, and "11:30-1pm" at 11:30. If
 * neither end says, both readings are possible.
 */
function printedTimes(text, { closure = false, session = false, pages = [] } = {}) {
  const source = closure ? clockText(text).replace(SHORT, "$1$2m") : clockText(text);
  const found = [...source.matchAll(/(?<![\d/:]|\d\.)(\d{1,2})(?:[:.]([0-5]\d))?(?!\d|[/:]\d)\s*(?:([ap])\.?\s*m\b\.?)?/g)]
    .map((match) => ({ hour: Number(match[1]), minute: Number(match[2] ?? 0), half: match[3], clock: Boolean(match[2] || match[3]), start: match.index, end: match.index + match[0].length }))
    .filter(({ hour }) => hour <= 24);
  const at = ({ hour, minute }, half) => (hour % 12) * 60 + minute + (half === "p" ? 720 : 0);
  // The end of a day is 24:00, 23:59 or midnight.
  const alias = (value) => (value === 0 ? [0, 24 * 60] : value === 24 * 60 - 1 ? [value, 24 * 60] : [value]);
  const joined = (one, other) => one && other && /^\s*(?:-|–|—|to|until|till)\s*$/.test(source.slice(one.end, other.start));
  // A lone "a" or "p" says which half, but is not a spelling read here: guess neither.
  const lone = (time) => !time.half && /^[ap](?![a-z])/.test(source.slice(time.end));
  const options = found.map((time, index) => {
    const next = joined(time, found[index + 1]) ? found[index + 1] : null;
    if (lone(time) || (next && lone(next))) return [];
    if (!time.clock && !next && !joined(found[index - 1], time)) return null; // A date or a lane count.
    if (time.hour > 12) return alias(time.hour * 60 + time.minute);
    if (time.half) return alias(at(time, time.half));
    // "8am-9" stops short of the page's end time. Its end is not printed, whatever half of the day is guessed.
    // A full clock reading, later in the same half of the day and printed that way on the page, is an end.
    const start = found[index - 1];
    if (joined(start, time) && start.half) {
      const full = /^\d{1,2}:\d\d/.test(source.slice(time.start, time.end)) && at(time, start.half) > at(start, start.half);
      return session && full && endsThere(source.slice(start.start, time.end).trim(), pages, start.half) ? alias(at(time, start.half)) : [];
    }
    if (next?.half) return alias(at(time, next.half) < at(next, next.half) ? at(time, next.half) : at(time, next.half === "p" ? "a" : "p"));
    return [...alias(at(time, "a")), ...alias(at(time, "p"))];
  });
  // `ranges` keeps each printed range's two ends together: one session, not two.
  const ranges = options.flatMap((from, index) => (from && options[index + 1] && joined(found[index], found[index + 1])
    && (!closure || found[index].clock || found[index + 1].clock) ? [[new Set(from), new Set(options[index + 1])]] : []));
  return { times: new Set(options.flat().filter((value) => value !== undefined && value !== null)), ranges };
}

/** Problems that make a fact unusable, whoever read it. */
export function factIssues(entry, bundle) {
  const issues = [];
  const texts = new Map(bundle.sources.map((source) => [source.id, [source.text, source.flow ?? ""]]));
  const printed = (fact, name) => {
    const pages = texts.get(fact.source);
    if (!pages) return issues.push({ fact, issue: `${name} cites an unknown page` });
    if (!pages.some((text) => quoted(text, fact.quote))) issues.push({ fact, issue: `${name} quotes words that are not on the page` });
  };
  const timed = (fact, name) => {
    const { times, ranges } = printedTimes(fact.quote, { closure: fact.effect === "closed", session: "day" in fact || fact.effect === "added", pages: texts.get(fact.source) ?? [] });
    // "Opens 30 minutes after, closes 30 minutes before" moves the printed times.
    const [, later] = /(\d+)\s*min\w*\s*after/i.exec(fact.quote) ?? [];
    const [, earlier] = /(\d+)\s*min\w*\s*before/i.exec(fact.quote) ?? [];
    const [startShift, endShift] = [-Number(later ?? 0), Number(earlier ?? 0)];
    const has = (set, time, shift) => set.has(minutes(time)) || (entry.basis === "pool_hours" && shift && set.has(minutes(time) + shift));
    // A cancelled session may end where the session that replaces it begins, or begin where it ends.
    const bridged = (time) => fact.effect === "closed" && entry.changes.some((change) => change.effect === "added" && (change.from === time || change.to === time)
      && change.program === fact.program && label(change.pool) === label(fact.pool)
      && change.start_date <= fact.start_date && fact.end_date <= change.end_date);
    let missing = false;
    for (const [time, shift] of [[fact.from, startShift], [fact.to, endShift]]) {
      if (time && !has(times, time, shift) && !bridged(time)) { missing = true; issues.push({ fact, issue: `${name} uses ${time}, which its quote does not print` }); }
    }
    if (fact.effect === "closed" && !fact.from && !fact.to && ranges.length) {
      issues.push({ fact, issue: `${name} claims an all-day closure from a printed time range` });
    }
    // Both ends must belong to one printed range, or the hours between sessions would be claimed.
    if (fact.from && fact.to && !missing && !bridged(fact.from) && !bridged(fact.to) && !ranges.some(([a, b]) => has(a, fact.from, startShift) && has(b, fact.to, endShift))) {
      issues.push({ fact, issue: `${name} uses ${fact.from}-${fact.to}, which its quote does not print as one range` });
    }
    if (fact.from && fact.to && minutes(fact.from) >= minutes(fact.to)) issues.push({ fact, issue: `${name} ends before it starts` });
  };
  // Both agents may pick the same program label, so the quote itself must print that program.
  const labeled = (fact, name) => {
    if (PROGRAMS.includes(fact.program) && fact.program !== "access" && !namesProgram(fact.quote, fact.program, printedTimes(fact.quote).ranges.length)) {
      issues.push({ fact, issue: `${name} is filed as ${fact.program}, which its quote does not print as public swim` });
    }
  };
  for (const row of entry.weekly) {
    printed(row, "A session");
    labeled(row, "A session");
    timed(row, "A session");
    if ((entry.basis === "swim_schedule") === (row.program === "access")) issues.push({ fact: row, issue: "Open hours and swim sessions are mixed" });
  }
  for (const closed of entry.closed_days ?? []) printed(closed, "A closed day");
  for (const change of entry.changes) {
    printed(change, "A change");
    if (change.effect === "added") labeled(change, "An added session");
    timed(change, "A change");
    // Checked here too: an all-day closure leaves nothing open for a missed notice to hold.
    const cutoff = change.effect === "closed" ? cityCutoff(change.quote) : null;
    if (cutoff === 0) {
      issues.push({ fact: change, issue: "A midnight cutoff needs confirmation of the closing date" });
    } else if (cutoff !== null && !(change.from && minutes(change.from) === cutoff)) {
      issues.push({ fact: change, issue: "A closure of all pools does not start at its printed time" });
    }
    if (change.end_date < change.start_date) issues.push({ fact: change, issue: "A change ends before it starts" });
    if (change.effect === "added" && !(change.program && change.from && change.to)) issues.push({ fact: change, issue: "An added session has no program or times" });
    if (change.effect === "hours" && !(change.from && change.to)) issues.push({ fact: change, issue: "Special hours have no times" });
  }
  return issues;
}

const applies = (fact, date) => ("start_date" in fact ? fact.start_date <= date && date <= fact.end_date : fact.day === weekday(date));

/**
 * One pool's decision for each date.
 * `readings` are the reader's and the checker's entries. `suspected(date)` is Jev's
 * veto. `blocked` is set when the capture was incomplete. `only` is true when every
 * page the publisher prints is about this pool.
 */
export function decidePool({ readings: answersGiven, bundle, today, suspected = () => null, blocked = null, only = true, names = [], others = [] }) {
  const readings = answersGiven.map((entries) => schedulesAsOf(entries, today));
  blocked ??= tooFar(readings, today);
  const issues = readings.map((entries) => new Map(entries.map((entry) => [entry, factIssues(entry, bundle)])));
  const dates = horizon(readings, today);
  // Match the complete notice, including citywide scope supplied by its heading.
  // It may print one range or one cutoff. Any other number that could be a time holds it.
  const coversWindow = (text, change) => {
    const source = clockText(text.replace(/\b12(?::00)? ?(?=noon|midnight)/gi, "")).replace(SHORT, "$1$2m");
    const range = RANGE.exec(source)?.[0];
    const cutoff = !range && cityCutoff(text) !== null ? AT_CLOCK.exec(source)?.[0] : undefined;
    // Keep the boundary so "January 2 [window] and 3 to 5" cannot become a date list.
    if (mayPrintTime(source.replace(range ?? cutoff ?? "", "|"))) return false;
    // notices.mjs checks that the change starts at the cutoff.
    if (!range) return Boolean(cutoff) || (!change.from && !change.to);
    return printedTimes(range, { closure: true }).ranges
      .some(([from, to]) => change.from && change.to && from.has(minutes(change.from)) && to.has(minutes(change.to)));
  };
  const invalidClosures = new Set();
  const missed = unexplained({ coversWindow, readings, sources: bundle.sources, today, only, names, others, entryFor, horizon: dates, invalidClosures });
  const everyPool = publisherClosures(readings);
  return dates.map((date) => {
    const answers = readings.map((entries) => answer(entries, date));
    const reasons = [];
    if (blocked) reasons.push(blocked);
    if (answers.some((times) => !times)) reasons.push("No single schedule covers this date");
    else if (new Set(readings.map((entries) => JSON.stringify(openByPool(entryFor(entries, date), date)))).size > 1) reasons.push("The two readings differ");
    readings.forEach((entries, index) => {
      const entry = entryFor(entries, date);
      // On a day the pool is closed throughout, only the closure needs its evidence.
      const relevant = (fact) => applies(fact, date) && !(entry && "day" in fact && closedAllDay(entry, date));
      for (const { fact, issue } of issues[index].get(entry) ?? []) if (relevant(fact)) reasons.push(issue);
    });
    for (const entries of readings) {
      const entry = entryFor(entries, date);
      if (!entry || closedAllDay(entry, date)) continue;
      const weekly = entry.weekly.filter((row) => row.day === weekday(date));
      const added = changesOn(entry, date).filter(({ effect }) => effect === "added");
      const sessions = [...weekly, ...added];
      if (sessions.some(({ program }) => !PROGRAMS.includes(program))) reasons.push("A session is for a program we do not publish");
      // Two sessions of one program in one pool cannot overlap. One of them is misread.
      // The one exception is an added session that moves a weekly one: a closure of the
      // weekly time it no longer offers, outside the added session, must be printed.
      const cuts = changesOn(entry, date).filter(({ effect }) => effect === "closed");
      const moves = (session, extra) => {
        const supports = cuts.filter((cut) => (!cut.program || cut.program === extra.program) && (!cut.pool || label(cut.pool) === label(extra.pool))
          && !(minutes(cut.from ?? "00:00") < minutes(extra.to) && minutes(extra.from) < (cut.to ? minutes(cut.to) : 24 * 60)));
        let left = [[minutes(session.from), Math.min(minutes(session.to), minutes(extra.from))], [Math.max(minutes(session.from), minutes(extra.to)), minutes(session.to)]].filter(([a, b]) => a < b);
        for (const cut of supports) left = left.flatMap(([a, b]) => [[a, Math.min(b, cut.from ? minutes(cut.from) : 0)], [Math.max(a, cut.to ? minutes(cut.to) : 24 * 60), b]].filter(([x, y]) => x < y));
        // An added session that holds all of the weekly one extends it: nothing is left to close.
        return left.length === 0;
      };
      const groups = Object.values(Object.groupBy(sessions.filter(({ from, to }) => from && to), ({ program, pool }) => `${program}|${label(pool) ?? ""}`));
      const clash = (one, other) => minutes(one.from) < minutes(other.to) && minutes(other.from) < minutes(one.to)
        && (weekly.includes(one) === weekly.includes(other) || !moves(weekly.includes(one) ? one : other, weekly.includes(one) ? other : one));
      if (groups.some((group) => group.some((one, index) => group.slice(index + 1).some((other) => clash(one, other))))) {
        reasons.push("Two sessions in the same pool overlap");
      }
      // Among short lap sessions, one of over ten hours is likely two read as one. A schedule
      // that only prints long hours is left alone.
      const lasts = ({ from, to }) => (from && to ? minutes(to) - minutes(from) : NaN);
      if (sessions.some((row) => row.program === "lap" && lasts(row) > 10 * 60) && entry.weekly.some((row) => row.program === "lap" && lasts(row) <= 4 * 60)) {
        reasons.push("A lap swim session is implausibly long beside the short ones");
      }
      // A notice for one named part cannot be applied to sessions that name no part.
      const unnamed = sessions.filter((row) => !label(row.pool));
      const parts = new Set([...entry.weekly, ...changesOn(entry, date).filter(({ effect }) => effect === "added")].map((row) => label(row.pool)).filter(Boolean));
      const partial = changesOn(entry, date).filter((change) => change.pool && ["closed", "hours"].includes(change.effect));
      if (partial.some((change) => unnamed.some((row) => !change.program || change.program === row.program))) {
        reasons.push("A notice names one part of the building, but some sessions name none");
      }
      // A part that no session names cannot be matched to any of them.
      if (partial.some((change) => !parts.has(label(change.pool)) && sessions.some((row) => !change.program || change.program === row.program))) {
        reasons.push("A notice names a part of the building that no session names");
      }
    }
    const times = answers[0];
    const open = times && Object.keys(times).length > 0;
    const holiday = holidayOn(date);
    if (readings.some((entries) => entryFor(entries, date) && hoursDisagree(entryFor(entries, date), date))) reasons.push("Two notices disagree about this day's hours");
    if (open && holiday && !readings.every((entries) => entryFor(entries, date) && holidayStated(entryFor(entries, date), date))) {
      reasons.push(`${holiday}: the source does not state this day's hours`);
    }
    // Open hours that skip a weekday do not say the pool is closed then.
    const silent = times && !open && readings.some((entries) => {
      const entry = entryFor(entries, date);
      return entry && ["pool_hours", "facility_hours"].includes(entry.basis) && !changesOn(entry, date).length
        && !entry.weekly.some((row) => row.day === weekday(date)) && !entry.closed_days.some(({ day }) => day === weekday(date));
    });
    if (silent) reasons.push("The source does not say whether the pool opens on this weekday");
    // A closure of every pool is checked even when it leaves no hours: it may only be a timed one.
    if ((open || invalidClosures.has(date)) && missed.has(date)) reasons.push(`The checks could not verify the notice: "${missed.get(date)}"`);
    if (closuresConflict(everyPool, date)) reasons.push(CONFLICT);
    const suspicion = open && !reasons.length && suspected(date);
    if (suspicion) reasons.push(suspicion);
    return { date, times, publish: reasons.length === 0, reasons: [...new Set(reasons)] };
  });
}

/**
 * Closures that name every pool, from any page either agent read. A pool whose own
 * sheet leaves one out must still be shut then.
 */
export function publisherClosures(readings) {
  return readings.flatMap((pools) => Object.values(pools).flat())
    .flatMap((entry) => entry.changes)
    .filter((change) => change.effect === "closed" && !change.program && /\ball\b[^.]{0,40}\bpools\b/i.test(change.quote));
}

const CONFLICT = "Notices for all pools disagree: a timed closure and an all-day one";
const wholeDay = ({ from, to }) => [null, undefined, "00:00"].includes(from) && [null, undefined, "23:59", "24:00"].includes(to);
const closuresConflict = (closures, date) => {
  const on = closures.filter((change) => change.start_date <= date && date <= change.end_date);
  return on.some(wholeDay) && !on.every(wholeDay);
};

const overlaps = (times, change) => {
  const [from, to] = [change.from ? minutes(change.from) : 0, change.to ? minutes(change.to) : 24 * 60];
  return Object.values(times).flat().some(([a, b]) => minutes(a) < to && from < minutes(b));
};

/**
 * Every pool's decisions. `readings` is [reader, checker], each { poolId: entries }.
 * `missing` lists expected pages that were not captured and pages the checker found
 * that nobody reads yet. Either one leaves the publisher's evidence incomplete.
 */
export function decidePublisher({ publisher, readings, bundle, today, suspected = () => null, missing = [] }) {
  const shared = publisherClosures(readings);
  // One pool's runaway end date holds the whole publisher.
  const far = tooFar(readings.flatMap((pools) => Object.values(pools)), today);
  return Object.fromEntries(publisher.pools.map(({ id, name }) => {
    const days = decidePool({ readings: readings.map((pools) => pools[id] ?? []), bundle, today,
      only: publisher.pools.length === 1, names: name ? [name] : [], others: publisher.pools.filter((pool) => pool.id !== id && pool.name).map((pool) => pool.name), suspected: (date) => suspected(id, date), blocked: missing.length ? `Evidence is incomplete: ${missing.join(", ")}` : far });
    for (const day of days) {
      // The two closures may come from different pools' readings.
      if (closuresConflict(shared, day.date) && !day.reasons.includes(CONFLICT)) {
        day.publish = false;
        day.reasons.push(CONFLICT);
      }
      const ignored = day.times && shared.find((change) => change.start_date <= day.date && day.date <= change.end_date && overlaps(day.times, change));
      if (!ignored) continue;
      day.publish = false;
      day.reasons.push(`A notice for all pools closes this pool then: "${ignored.quote}"`);
    }
    return [id, days];
  }));
}

/** A short, readable form of one day's answer. */
export const describe = (times) => (times
  ? PROGRAMS.filter((program) => times[program]).map((program) => `${program} ${times[program].map((pair) => pair.join("-")).join(", ")}`).join("; ") || "closed"
  : "no answer");
