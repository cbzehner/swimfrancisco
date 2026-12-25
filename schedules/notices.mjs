// Finds closure notices in what a publisher printed, without asking an agent. Both
// agents can miss the same line, so every notice must be used or explained.
import { addDays, datesBetween, minutes, weekday } from "./calendar.mjs";

const CLOSING = /\b(?:holiday hours|early closing)\s*[:–—-]\s*(?:pool\s+)?clos(?:ed|es?)\b|\bclos(?:ed|es?|ing|ures?)\b|\bcancel\w*|\bno (?:\w+ )?swim\w*|\bholiday hours\b|\b(?:special|modified|reduced|revised|adjusted|temporary|limited|altered|changed|shortened|extended)\s+hours\b|\bshut\b/gi;
const EVERYWHERE = /\ball (?:\w+ ){0,3}(?:pools|gyms|clubs|facilities)\b/i;
// What follows one of these is the end of a closure, or something else on the page.
const CLOSE = new RegExp(CLOSING.source, "i");
const ENDS = /•|\b(?:effective|re-?opens?|resumes?|opens?|hours \()|\n\s*[-*–]\.?\s*[A-Za-z]|\n\s*(?:lap|family|rec|senior|parent|learn|water|self|rentals?|swim|cost|notes)\b/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// Every spelling of a weekday a publisher prints: Tue, Tues, Weds, Thur, Thurs, Wednesday.
const WEEKDAY = "(?:mon|tues?|wed(?:nes)?s?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const WEEKDAYS = new RegExp(`\\b${WEEKDAY}\\b\\.?`, "g");
// A year printed after a date or after the last day of a list or range: "January 12 - 15, 2027".
const YEAR = "(?:,?\\s+(20\\d\\d)(?!\\d|:\\d))?";
const NAMED = new RegExp(`\\b(${MONTHS.join("|")})[a-z]*\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?(?!\\d|:\\d|\\s*[ap]\\.?m)${YEAR}`, "g");
const NUMERIC = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d/]| of\b)/g;
// More days of the same month after a date: ", 12", ", and 19", ", & 19", "- 15", "through 15".
const MORE = new RegExp(`^\\s*(,\\s*(?:&|and)|,|&|and|-|to|through|thru)\\s*(\\d{1,2})(?:st|nd|rd|th)?(?!\\d|:\\d|/|\\s*[ap]\\.?m)${YEAR}`);
// What may sit between two dates of one list or range, and between the ends of a range.
const LIST = /^\s*,\s*$|^[\s,]*(?:-|to|through|thru|&|and)[\s,]*$/;
const SPAN = /^[\s,]*(?:-|to|through|thru)[\s,]*$/;
// A period ends a sentence unless it follows an abbreviation: "Thurs. December 24", "Sept. 5", "Martin Luther King Jr. Pool", "5 p.m.".
const ci = (word) => [...word].map((letter) => `[${letter}${letter.toUpperCase()}]`).join("");
const SENTENCE = new RegExp(`[.!](?=\\s+[A-Z])(?<!\\b(?:[A-Za-z]{3}|${["thur", "thurs", "tues", "weds", "wednes", "sept", "jr", "sr", "st", "mt", "dr"].map(ci).join("|")})\\.|[aApP]\\.\\s?[mM]\\.)`);

const iso = (year, month, day) => {
  const date = new Date(Date.UTC(year, month, day, 12));
  return date.getUTCMonth() === month && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
};
// A date without a year means the one nearest today, looking mostly ahead.
const resolve = (today, month, day, year) => (year ? iso(Number(year), month, day)
  : [-1, 0, 1].map((offset) => iso(Number(today.slice(0, 4)) + offset, month, day)).find((date) => date && date >= addDays(today, -60)) ?? null);

/** Every date a text names, including lists and ranges. */
export function datesIn(text, today) {
  const source = text.normalize("NFKC").toLowerCase().replace(/[‐-―]/g, "-").replace(/\s+/g, " ");
  // One parse for every format: a date, then the days of the same month that follow it in a list or range.
  const found = [];
  const run = (month, day, year, start, end) => {
    found.push({ month, day: Number(day), year: year ? Number(year) : null, start, end });
    for (let more = MORE.exec(source.slice(end)); more; more = MORE.exec(source.slice(end))) {
      found.push({ month, day: Number(more[2]), year: more[3] ? Number(more[3]) : null, start: end + more[0].indexOf(more[2]), end: end + more[0].length });
      end += more[0].length;
    }
  };
  for (const match of source.matchAll(NAMED)) run(MONTHS.indexOf(match[1]), match[2], match[3], match.index, match.index + match[0].length);
  for (const match of source.matchAll(NUMERIC)) {
    if (Number(match[1]) <= 12) run(Number(match[1]) - 1, match[2], match[3] && `20${match[3].slice(-2)}`, match.index, match.index + match[0].length);
  }
  found.sort((a, b) => a.start - b.start);
  // A year printed once, at either end of a list or range, is the year of all of it. Dates run forward,
  // so a month that comes earlier in the year than its neighbor is the next year ("December 28 - January 3, 2027").
  const gap = (one, other) => source.slice(one.end, other.start).replace(WEEKDAYS, "");
  const joined = (one, other) => LIST.test(gap(one, other));
  const order = ({ month, day }) => month * 32 + day;
  for (let index = found.length - 2; index >= 0; index -= 1) {
    const [one, other] = [found[index], found[index + 1]];
    if (!one.year && other.year && joined(one, other)) one.year = other.year - (order(one) > order(other) ? 1 : 0);
  }
  found.forEach((other, index) => {
    const one = found[index - 1];
    if (one && !other.year && one.year && joined(one, other)) other.year = one.year + (order(other) < order(one) ? 1 : 0);
  });
  const dates = new Set();
  // The dates that can be decided: a little before today, and as far ahead as decide.mjs trusts a date (MAX_DAYS).
  const [low, high] = [addDays(today, -60), addDays(today, 370)];
  const known = found.map((item) => ({ ...item, date: resolve(today, item.month, item.day, item.year) })).filter(({ date }) => date);
  known.forEach((item, index) => {
    dates.add(item.date);
    const next = known[index + 1];
    if (next && SPAN.test(gap(item, next)) && next.date > item.date) {
      // A short range is every day of it. A long one is only the part that can matter, so it can
      // neither drop its interior dates nor expand without bound.
      const long = next.date >= addDays(item.date, 130);
      const [from, to] = long ? [item.date > low ? item.date : low, next.date < high ? next.date : high] : [item.date, next.date];
      if (from <= to) for (const day of datesBetween(from, to)) dates.add(day);
    }
  });
  return dates;
}

// A line that is only a date or a range of dates, however long: "Tuesday, January 12, 2027 through Thursday, January 14, 2027".
const MONTH_WORD = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DATE_WORDS = new RegExp(`^(?:\\d+(?:st|nd|rd|th)?|${MONTH_WORD}|${WEEKDAY}s?|and|to|through|thru)$`);
const dateOnly = (line, today) => datesIn(line, today).size > 0 && (line.toLowerCase().match(/[a-z0-9]+/g) ?? []).every((word) => DATE_WORDS.test(word));

// A generic label over a list. It names no subject, unlike "Sava Pool Closures".
const LABEL = /^\s*(?:(?:upcoming|facility|holiday|scheduled)\s+)?closures?\s*:?\s*$/i;
// A whole line that closes one subject for maintenance, and says nothing else.
const MAINTENANCE = /^\s*(.+?)\s+(?:is |will be )?closed (?:on |from )?(.+?) for (?:annual |scheduled )?(?:maintenance|repairs?)[.!]?\s*$/i;
// A notice that names every pool and closing anywhere is taken as closing them all. Dismissing one does not explain it.
const EVERY_POOL = /\b(?:all (?:[\w'-]+,? ){0,3}pools|every (?:(?:city|public) )?pool)\b/i;
const SHUTS = /\b(?:close[sd]?|closing|closures?|shut\w*)\b/i;
const allClosed = (text) => EVERY_POOL.test(text) && SHUTS.test(text);

// The whole of "All pools close at 5pm on <dates>", or of a known pool's copy of it.
// Any other word could restrict it, so none is allowed.
const TIME = "(1[0-2]|[1-9])(?::([0-5]\\d))? ?([ap])\\.? ?m\\.?";
const CLOSING_AT = new RegExp(`^(.+?) (?:will )?(?:close|be closed) at ${TIME} on ([^:]+)$`);
// The whole of "CLOSED (<dates>) 6pm - 7pm".
const CLOSED_WINDOW = new RegExp(`^closed \\(([^():]+)\\) ${TIME} ?- ?${TIME}$`);
const plainly = (text) => text.normalize("NFKC").toLowerCase().replace(/[‐-―]/g, "-").replace(/\s+/g, " ").replace(/^[-•*. ]+|[.! ]+$/g, "")
  .replace(/\b(?:12(?::00)? ?)?noon\b/g, "12:00pm").replace(/\b(?:12(?::00)? ?)?midnight\b/g, "12:00am");
const minuteOf = (hour, minute, half) => (Number(hour) % 12) * 60 + Number(minute ?? 0) + (half === "p" ? 720 : 0);
const CUTOFF = new RegExp(`\\b(?:close[sd]?|closing|shut)(?: \\w+){0,2}? at ${TIME}`);
const toDayEnd = (to) => [null, undefined, "23:59", "24:00"].includes(to);
/** The minute from which a text says every pool closes, or null. */
export const cityCutoff = (text) => {
  const match = allClosed(text) && CUTOFF.exec(plainly(text));
  return match ? minuteOf(...match.slice(1)) : null;
};
/** When such a notice closes, and whether it says every pool; null for any other wording. */
const closingAt = (text, today) => {
  const match = CLOSING_AT.exec(plainly(text));
  return match && dateOnly(match[5], today) ? { at: minuteOf(match[2], match[3], match[4]), subject: match[1] } : null;
};
/** The start of a closed window that is all the notice says, or -1. */
const windowFrom = (text, today) => {
  const match = CLOSED_WINDOW.exec(plainly(text));
  if (!match || !dateOnly(match[1], today)) return -1;
  const from = minuteOf(...match.slice(2, 5));
  return from < minuteOf(...match.slice(5, 8)) ? from : -1;
};
// "every Thursday", "weekly on Mondays", "every 4th Thursday", "the second and fourth Monday of each month".
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "last"];
const ORDINAL = `(?:[1-5](?:st|nd|rd|th)|${ORDINALS.join("|")})`;
const AND = "(?:\\s*,\\s*(?:(?:and\\b|&)\\s*)?|\\s*(?:and\\b|&)\\s*)";
const ORDS = `${ORDINAL}(?:${AND}${ORDINAL})*`;
const DAYS = `${WEEKDAY}s?\\b(?:${AND}${WEEKDAY}s?\\b)*`;
const OF_MONTH = "(?:\\s+(?:(?:(?:of|in)\\s+(?:the|every|each|a)|every|each)\\s+month|monthly)\\b)";
// A recognized recurrence states its own days, and takes none from a neighbor.
const RECURRENCE = new RegExp([
  `\\b(?:(?:every|each)(?:\\s+month(?:\\s+on)?)?|monthly(?:\\s+on)?)(?:\\s+the)?\\s+${ORDS}\\s+${DAYS}${OF_MONTH}?`,
  `\\b${ORDS}\\s+${DAYS}${OF_MONTH}`,
  `\\b(?:(?:every|each)(?:\\s+(?:other|week(?:\\s+on)?))?|weekly(?:\\s+on)?)\\s+${DAYS}`,
  `\\b${DAYS}\\s+(?:weekly|(?:every|each)\\s+week)\\b`,
].join("|"), "gi");
const recurs = (text) => text.search(RECURRENCE) >= 0;

/** The dates of `horizon` that a recurrence in the text falls on. */
const recurringIn = (text, horizon) => [...text.normalize("NFKC").toLowerCase().matchAll(RECURRENCE)].flatMap(([phrase]) => {
  const wanted = (phrase.match(new RegExp(`\\b${ORDINAL}\\b`, "g")) ?? []).map((word) => parseInt(word, 10) || ORDINALS.indexOf(word) + 1);
  const days = phrase.match(new RegExp(`\\b${WEEKDAY}s?\\b`, "g")).map((day) => day.slice(0, 3));
  return horizon.filter((date) => days.some((day) => weekday(date).startsWith(day))
    && (!wanted.length || wanted.includes(Math.ceil(Number(date.slice(8)) / 7)) || (wanted.includes(6) && addDays(date, 7).slice(0, 7) !== date.slice(0, 7))));
});

// What may sit between a recurrence and the list of its occurrences. Any other word may make a date a boundary.
const BEFORE_LIST = /^(?: from [\d: apm.-]+?[ap]\.?m\.?)?(?: for (?:staff |in-service )?(?:training|maintenance|cleaning))?(?: on)? ?[:,-]? ?/;
/** Whether the printed dates are the occurrences themselves: a list that ends the notice, or one in parentheses. */
const enumerated = (text, today) => {
  const source = plainly(text);
  const [match, more] = source.matchAll(RECURRENCE);
  if (!match || more) return false;
  const rest = source.slice(match.index + match[0].length).replace(BEFORE_LIST, "");
  const inner = /^\((.+)\)$/.exec(rest)?.[1];
  const list = inner ?? rest;
  if (/-|\b(?:to|through|thru)\b/.test(list) || !dateOnly(list, today)) return false;
  const dates = [...datesIn(list, today)];
  return dates.length >= (inner ? 1 : 2) && recurringIn(match[0], dates).length === dates.length;
};

/** Closure notices as { text, dates, everywhere, inherited }. A recurrence is dated within `horizon`, a list of dates. */
export function notices(text, today, horizon = []) {
  const raw = [...text.matchAll(CLOSING)].flatMap((match) => {
    const start = text.lastIndexOf("\n", match.index) + 1;
    // A notice names its dates earlier on the same line, or just after the word.
    const line = text.slice(start, match.index).split(CLOSE).at(-1).split(new RegExp(`•|${SENTENCE.source}`)).at(-1).slice(-160);
    const after = text.slice(match.index + match[0].length, match.index + 160);
    const [tail, dated, below] = after.split("\n");
    // "UPCOMING CLOSURES" over a date over a closing line is a heading: the date is the next notice's,
    // unless that line has dates of its own. Then the date belongs to the heading.
    const listed = /^closures?$/i.test(match[0]) && !tail.trim() && line.trim().split(/\s+/).length <= 2 && dateOnly(dated ?? "", today);
    if (listed && CLOSE.test(below ?? "") && !/closures?\s*$/i.test(below) && !datesIn(below, today).size) return [];
    // A dated line ending in CLOSED is complete. The next line may be open.
    const complete = !tail.trim() && datesIn(line, today).size;
    // A second closing word is another notice, even without punctuation.
    const next = after.search(CLOSE);
    const end = complete ? 0 : Math.min(ENDS.exec(after)?.index ?? after.length, next < 0 ? after.length : next);
    let head = `${line}${match[0]}`;
    let rest = after.slice(0, end).split(SENTENCE)[0];
    // A date alone on the line above belongs to a notice that names none.
    const above = text.slice(0, start).split("\n").at(-2) ?? "";
    let borrowed = false;
    // A bullet's recurrence takes no date from the end of an earlier bullet or sentence.
    const bulleted = /^\s*[•*–-]/.test(text.slice(start, match.index));
    const ownDays = bulleted && recurs(`${head}${rest}`) && (/[.!]$/.test(above.trim()) || /^\s*[•*–-]/m.test(text.slice(0, start)));
    if (!datesIn(`${head}${rest}`, today).size && dateOnly(above, today) && !ownDays) { head = `${above} ${head}`; borrowed = true; }
    // Cut at the next closing word, what is left over is that notice's subject. The
    // notice keeps its own closing words, which may be several, and any number after them.
    if (!complete && next >= 0 && end === next) {
      // "Holiday hours:" alone only introduces the closing that follows it.
      if (/^(?:holiday|special|modified|reduced|revised|adjusted|temporary|limited|altered|changed|shortened|extended)\s+hours$/i.test(match[0]) && !/\d/.test(`${head}${rest}`)) return [];
      const trimmed = rest.trim().replace(/\s+/g, " ");
      const words = trimmed.split(" ");
      const numbered = words.slice(0, words.findLastIndex((word) => /\d/.test(word)) + 1).join(" ");
      const last = [...trimmed.matchAll(RECURRENCE)].at(-1);
      const recurring = last ? trimmed.slice(0, last.index + last[0].length) : "";
      rest = ` ${recurring.length > numbered.length ? recurring : numbered}`;
    }
    // A heading with its dates directly below is one notice: "Closures", then "January 12".
    if (listed) {
      const lines = text.slice(match.index + match[0].length).trimStart().split("\n");
      const stop = lines.findIndex((row) => !dateOnly(row, today) && !/^\s*\d{1,2}(:\d\d)?\s*[ap]\.?m\.?\s*[-–—]/i.test(row));
      rest = " " + lines.slice(0, stop < 0 ? lines.length : stop).join(" ");
    }
    let passage = `${head}${rest}`;
    passage = passage.replace(/\s+/g, " ").trim();
    // A short line above that is not itself a notice names what the notice below it is about.
    // The date line above, when it became part of the notice, is not its heading: the line above that is.
    const rows = text.slice(0, start).split("\n").slice(0, -1);
    if (borrowed) rows.pop();
    const heading = rows.findLast((row) => row.trim() && !LABEL.test(row))?.trim() ?? "";
    const titled = heading.length <= 60 && !CLOSE.test(heading) && !datesIn(heading, today).size ? heading : "";
    // The subject is kept only when nothing around the line could add another one.
    const source = text.slice(start, start + 320).split("\n")[0];
    const bare = (value) => value.replace(/\s+/g, " ").trim().replace(/[.!]$/, "");
    // The PDF may wrap a complete bullet across lines. Require its actual end.
    const bullet = /^\s*•/.test(source) && text.slice(start, start + 320).replace(/^\s*•\s*/, "").replace(/\s+/g, " ").startsWith(bare(passage) + ".");
    const alone = MAINTENANCE.exec(passage);
    const subject = alone && dateOnly(alone[2], today) && (bullet || (bare(passage) === bare(source) && /(?:^|[.!])$/.test(above.trim()))) ? alone[1] : null;
    return [{ text: passage, dates: datesIn(passage, today), everywhere: EVERYWHERE.test(passage) || EVERY_POOL.test(passage), heading: titled, subject, label: LABEL.test(source) && !borrowed, at: match.index, to: match.index + match[0].length }];
  });
  // Adjacent cancellations in a sentence, a list or the next sentence share a date printed once, before or after.
  // Only the same sentence shares "all pools".
  // A date or a bullet between two notices does not separate them when the date is one the donor
  // notice already prints ("Lessons cancelled January 12. Pool closed.", "January 12: Lessons cancelled • Pool closed").
  // A date the donor does not own, or one that is not printed at all, still does.
  const near = (one, other, donor = null) => {
    const gap = text.slice(one.to, other.at);
    if (gap.length >= 100) return false;
    if (!donor) return !/•/.test(gap) && !datesIn(gap, today).size;
    return [...datesIn(gap, today)].every((date) => donor.dates.has(date));
  };
  const sentence = (one, other) => /[.!](?=\s+[A-Z])|[.!]$/.test(text.slice(one.to, other.at));
  raw.forEach((item, index) => {
    const previous = raw[index - 1];
    if (!previous) return;
    if (!item.dates.size && !recurs(item.text) && previous.dates.size && near(previous, item, previous)) { item.dates = previous.dates; item.inherited = true; }
    if (previous.everywhere && !sentence(previous, item) && near(previous, item)) item.everywhere = true;
  });
  for (let index = raw.length - 2; index >= 0; index -= 1) if (!raw[index].dates.size && !recurs(raw[index].text) && raw[index + 1].dates.size && near(raw[index], raw[index + 1], raw[index + 1])) { raw[index].dates = raw[index + 1].dates; raw[index].inherited = true; }
  // Calculated dates are added only now, so no neighbor can take them.
  for (const item of raw) {
    // Unless the notice lists its occurrences, a date it has may only start or bound them, or be borrowed. When unsure, hold both.
    if (recurs(item.text) && !enumerated(item.text, today)) item.dates = new Set([...item.dates, ...recurringIn(item.text, horizon)]);
  }
  // A generic label that only took its dates from the notice on the very next line adds nothing to it.
  const repeated = (item, next) => item.label && item.inherited && next && !next.inherited && [...item.dates].every((date) => next.dates.has(date))
    && !text.slice(item.to, next.at).replace(/^\s*:?/, "").trim().includes("\n");
  return raw.filter((item, index) => item.dates.size && !repeated(item, raw[index + 1]))
    .map(({ text: passage, dates, everywhere, heading, subject, inherited }) => ({ text: passage, dates, everywhere, ...(inherited && { inherited }), ...(heading && { heading }), ...(subject && { subject }) }));
}

// "5p.m.", "5 p.m.", "5 pm" and "5:00pm" are one token.
const tokens = (text) => text.normalize("NFKC").toLowerCase().replace(/(\d)\s*([ap])\.\s?m\b\.?/g, "$1$2m").replace(/\b([ap])\.\s?m\b\.?/g, "$1m").replace(/(\d)\s+([ap]m)\b/g, "$1$2")
  .replace(/\b(\d{1,2}):00(?=[ap]m)/g, "$1").replace(/(\d)(?:st|nd|rd|th)\b/g, "$1").match(/[\p{L}\p{N}]+/gu) ?? [];
const find = (words, wanted) => (wanted.length ? words.findIndex((_, start) => wanted.every((word, offset) => words[start + offset] === word)) : -1);
const count = (words, wanted) => words.filter((_, start) => wanted.length && wanted.every((word, offset) => words[start + offset] === word)).length;
// Words that only join one clause to the next, and what may follow a closure in the same sentence.
const trim = (words) => {
  const [first, last] = [words.findIndex((word) => !/^(?:and|or)$/.test(word)), words.findLastIndex((word) => !/^(?:and|or)$/.test(word))];
  return first < 0 ? [] : words.slice(first, last + 1);
};
const AFTER = new Set(["re", "reopen", "reopens", "resume", "resumes", "open", "opens", "effective"]);

/**
 * Notices one pool's agents left unexplained, by date. A notice counts for a pool when
 * it is on a page the agents used for that pool, when it names every pool or this one,
 * or when it is on a web page and does not clearly belong to another pool (`others`),
 * since a pool may be printed under an alias we do not know. A document no reader used
 * counts only when it names this pool. `entryFor(entries, date)` picks the schedule that
 * answers for a date, so a change on another schedule explains nothing.
 */
export function unexplained({ coversWindow = () => true, readings, sources, today, only, names = [], others = [], entryFor = null, horizon = [], invalidClosures = new Set() }) {
  // Every page a reader relied on or dismissed a notice from, and the page that links a used document.
  const used = new Set(readings.flat().flatMap((entry) => [...entry.weekly, ...(entry.closed_days ?? []), ...entry.changes, ...(entry.not_applied ?? [])].map(({ source }) => source)));
  for (const source of sources) if (source.page && used.has(source.id)) used.add(source.page);
  const named = (text, list = names) => list.some((name) => { const core = tokens(name).filter((word) => word !== "pool"); return find(tokens(text), core) >= 0; });
  const relevant = (source, notice) => {
    const heading = notice.heading ?? "";
    if (only || notice.everywhere || EVERYWHERE.test(heading) || EVERY_POOL.test(`${heading} ${notice.text}`) || named(notice.text) || named(heading)) return true;
    // Even a page this pool uses may report another pool's maintenance, and only that.
    if (notice.subject && others.some((other) => plainly(other) === plainly(notice.subject))) return false;
    return used.has(source.id) || (source.kind !== "pdf" && !named(`${heading} ${notice.text}`, others));
  };
  // A quote answers for exactly one notice: it has one closing word, a date or at least
  // three words, and it is the whole notice, so its subject, action, dates and times all
  // match. Only session facts printed just before it, ending in a number, may be left out.
  // The quote may also carry the rest of its table cell before the notice ("Lap Swim 9am-11am (CLOSED 12/24)"),
  // or "and reopens ..." after it, but never a second closing word, and never less than the notice.
  // A notice whose date was inherited from a neighbor may be quoted without a date when its words are unique on the page.
  const same = (notice, quote, page) => {
    const whole = (candidate) => {
      const [words, wanted] = [trim(tokens(notice.text)), trim(tokens(candidate))];
      if ([...notice.text.matchAll(CLOSING)].length !== 1 || [...candidate.matchAll(CLOSING)].length !== 1 || !words.length || !wanted.length) return false;
      if (!datesIn(candidate, today).size && !(notice.inherited ? wanted.length > 1 && count(page, wanted) === 1 : wanted.length > 2)) return false;
      const inside = find(wanted, words);
      if (inside >= 0) {
        const after = trim(wanted.slice(inside + words.length));
        if (inside > 0 && (!/\d/.test(wanted[inside - 1]) || count(page, words) !== 1)) return false;
        return !after.length || AFTER.has(after[0]);
      }
      const at = find(words, wanted);
      return at >= 0 && at + wanted.length === words.length && (at === 0 || /\d/.test(words[at - 1]));
    };
    // A bare "Holiday hours:" before one action only introduces it.
    return whole(quote) || whole(quote.replace(/^\s*(?:holiday hours|early closing)\s*[:–—-]?\s*/i, ""));
  };
  // One reader explains a notice on a date with a change from the same source covering
  // that date, or with a dismissal from the same source that names the date (or, for a
  // notice that shares a date, is exactly that notice). Each notice needs its own, from every reader.
  // The same words under different headings are different notices, and a quote without the heading
  // cannot say which one it is. Such a notice is explained only by a quote that carries its own heading.
  // A quote that carries a notice's own heading is the whole notice, even when the heading is unique.
  const matches = (notice, ambiguous, quote, page) => {
    const headed = Boolean(notice.heading) && same({ ...notice, text: `${notice.heading} ${notice.text}` }, quote, page);
    return ambiguous ? headed : headed || same(notice, quote, page);
  };
  const textOf = (source) => (source.kind === "pdf" ? (source.flow ?? source.text) : source.text);
  const scanned = new Map();
  const printedBy = (source) => {
    if (!scanned.has(source)) scanned.set(source, notices(textOf(source), today, horizon));
    return scanned.get(source);
  };
  // A notice that adds nothing to an applied closure: an unrestricted closure to the end of the
  // day, whose quote and own page both print the cutoff on this date for this pool.
  // The notice repeats that time, or is a closed window that starts no earlier.
  const city = (subject) => subject === "all pools" || subject === "all city pools";
  const own = names.map(plainly);
  const known = [...own, ...others.map(plainly)];
  const sameClosing = (notice, change, date) => {
    if (notice.inherited || change.effect !== "closed" || change.program || change.pool || !change.from
      || !toDayEnd(change.to)) return false;
    const at = minutes(change.from);
    const target = closingAt(notice.text, today);
    if (target ? target.at !== at || !(city(target.subject) || known.includes(target.subject)) : windowFrom(notice.text, today) < at) return false;
    const origin = sources.find(({ id }) => id === change.source);
    if (!origin || !datesIn(change.quote, today).has(date)) return false;
    const proof = closingAt(change.quote, today);
    if (proof && proof.at === at && (city(proof.subject) || own.includes(proof.subject))) {
      return printedBy(origin).some((printed) => !printed.inherited && printed.dates.has(date)
        && plainly(printed.text) === plainly(change.quote));
    }
    // An end to all programs corroborates a printed citywide cutoff for this pool only.
    const quote = plainly(change.quote);
    return quote.startsWith("programs will end at ") && closingAt(quote.replace(/^programs will end/, "all pools close"), today)?.at === at
      && textOf(origin).split("\n").some((line, i, lines) => plainly(lines.slice(i, i + 2).join(" ")) === quote || plainly(line) === quote);
  };
  // For dismissed copies only, accept the same citywide wording with a short AM/PM marker.
  const cityCopy = (text) => tokens(plainly(text).replace(/^all city pools /, "all pools ")
    .replace(/(\d)([ap])(?= *- *\d{1,2}(?::\d\d)? *[ap]m\b)/g, "$1$2m")).join(" ");
  const explained = (entries, source, notice, date, page, ambiguous) => {
    const applied = (accepts) => (entryFor ? [entryFor(entries, date)].filter(Boolean) : entries).some((entry) => entry.changes
      .some((change) => change.start_date <= date && date <= change.end_date && accepts(change)));
    const quotes = (change) => matches(notice, ambiguous, change.quote, page);
    // A closure of every pool is answered only by closing the whole pool to everyone.
    const headed = `${notice.heading ?? ""} ${notice.text}`;
    const everyPool = allClosed(headed);
    // A heading's clocks count only when it is what names every pool.
    const scope = EVERY_POOL.test(notice.text) ? notice.text : headed;
    const unrestricted = (change) => change.effect === "closed" && !change.program && !change.pool;
    // "All pools close at 5pm" runs from that time onward, never only up to it.
    const cutoff = cityCutoff(headed);
    const onward = (change) => !everyPool || (coversWindow(scope, change)
      && (cutoff === null || (cutoff !== 0 && toDayEnd(change.to) && Boolean(change.from) && minutes(change.from) === cutoff)));
    // A second, correct citation must not excuse an invalid change on the same notice.
    if (everyPool && applied((change) => change.source === source.id && quotes(change) && !onward(change))) {
      invalidClosures.add(date);
      return false;
    }
    const answers = (change) => (!everyPool || unrestricted(change)) && onward(change) && quotes(change);
    if (applied((change) => change.source === source.id && answers(change))) return true;
    // A strict repeat needs no dismissal. The same words under two headings do, except a closed
    // window, which the closure holds under any heading.
    const repeats = (change) => onward(change) && sameClosing(notice, change, date);
    if ((!ambiguous || windowFrom(notice.text, today) >= 0) && applied(repeats)) return true;
    // A closure of every pool may be dismissed only as a repeat of one this reader applied from another page.
    const copy = (change) => {
      if (ambiguous || notice.inherited || !unrestricted(change) || !onward(change)
        || cityCopy(notice.text) !== cityCopy(change.quote)) return false;
      const origin = sources.find(({ id }) => id === change.source);
      return origin && printedBy(origin).some((printed) => !printed.inherited && printed.dates.has(date)
        && plainly(printed.text) === plainly(change.quote));
    };
    if (everyPool && !applied((change) => answers(change) || repeats(change) || copy(change))) {
      // A partial quote may close the entire day. Check the printed window
      // even when the change left no hours and its citation did not match.
      if (!onward({}) && applied((change) => change.effect === "closed")) invalidClosures.add(date);
      return false;
    }
    return entries.some((entry) => (entry.not_applied ?? []).some(({ quote, source: from }) => from === source.id
      && (datesIn(quote, today).has(date) || recurringIn(quote, horizon).includes(date) || (notice.inherited && !datesIn(quote, today).size)) && matches(notice, ambiguous, quote, page)));
  };
  const found = new Map();
  for (const source of sources) {
    const page = tokens(textOf(source));
    const printed = printedBy(source);
    const key = (notice) => tokens(notice.text).join(" ");
    const headings = Map.groupBy(printed, key);
    for (const notice of printed.filter((item) => relevant(source, item))) {
      const ambiguous = new Set(headings.get(key(notice)).map((other) => other.heading ?? "")).size > 1;
      for (const date of notice.dates) {
        if (found.has(date) && !allClosed(`${notice.heading ?? ""} ${notice.text}`)) continue;
        const checked = readings.map((entries) => explained(entries, source, notice, date, page, ambiguous));
        if (!checked.every(Boolean)
          && (!found.has(date) || invalidClosures.has(date))) found.set(date, notice.text);
      }
    }
  }
  return found;
}
