// Writes decided dates into content/spots/<pool>.md, in the format the site shows.
// siteTimes() asks the site's own code what a page would say, so a run can prove
// that every page shows exactly the decided times before anything is committed.
import { parse } from "smol-toml";
import { DAYS, PROGRAMS, addDays, changesOn, clock, label, openByPool, openRows, openTimes, physicalPool, weekday } from "./calendar.mjs";
import { schedulesAsOf, entryFor, holidayOn } from "./decide.mjs";
import { computeAccessStatus, computeDetailStatus, sessionsForDate } from "../static/js/helpers/board.mjs";

const TYPES = { lap: { type: "lap_swim" }, family: { type: "family_swim" }, parent_tot: { type: "family_swim", audience: "parent_tot" }, senior: { type: "senior_swim" } };
const LABELS = { pool_hours: "Pool hours", facility_hours: "Facility hours" };
// Only the reviewed labels reach a page. Any other label the reader printed is dropped.
function part(pool) {
  if (physicalPool(pool)) return { physical_pool: physicalPool(pool) };
  const name = label(pool);
  return ["small", "main", "waterslide", "shallow", "lap", "rec", "small/main", "lap/therapy"].includes(name) ? { pool: name } : {};
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Display labels the site already translates.
function reasonFor(date, quotes, wholeDay) {
  if (holidayOn(date)) return wholeDay ? { reason: "Holiday", reason_code: "holiday_closure" } : { reason: "Holiday Hours", reason_code: "holiday_hours" };
  if (/train|in-?service/i.test(quotes)) return { reason: "Training", reason_code: "training" };
  if (/maint|repair|renovat/i.test(quotes)) return { reason: "Maintenance", reason_code: "maintenance" };
  return { reason: "Scheduled closure", reason_code: "other" };
}

// Runs of published dates read by the same entry. A date on CHECK splits a run,
// and the site shows CHECK for any date outside every window.
function runs(entries, days) {
  const result = [];
  for (const { date } of days.filter((day) => day.publish)) {
    const entry = entryFor(entries, date);
    const last = result.at(-1);
    if (last?.entry === entry && addDays(last.dates.at(-1), 1) === date) last.dates.push(date);
    else result.push({ entry, dates: [date] });
  }
  return result;
}

function swimWindow(entry, dates) {
  const sessions = [];
  const closures = [];
  const rows = entry.weekly.filter((row) => dates.some((date) => weekday(date) === row.day)).map((row) => ({
    day: row.day, ...TYPES[row.program], start: row.from, end: row.to, ...part(row.pool), excluded_dates: [],
  }));
  for (const date of dates) {
    const target = openRows(entry, date);
    const facility = changesOn(entry, date).filter((change) => change.effect === "closed" && !change.program && !change.pool);
    for (const change of facility) {
      const wholeDay = !change.from && !change.to;
      closures.push({ start: date, end: date, ...(wholeDay ? {} : { start_time: change.from ?? "00:00", end_time: change.to ?? "23:59" }), ...reasonFor(date, change.quote, wholeDay) });
    }
    if (same(openRows({ ...entry, changes: facility }, date), target)) continue;
    // Something else changed this day, such as one moved session. Replace the day.
    for (const row of rows) if (row.day === weekday(date)) row.excluded_dates.push(date);
    const others = dates.filter((other) => other !== date && weekday(other) === weekday(date));
    for (const { program, pool, from, to } of target) sessions.push({ day: weekday(date), ...TYPES[program], start: from, end: to, ...part(pool), excluded_dates: others });
  }
  return { sessions: [...rows, ...sessions], closures };
}

function accessWindow(entry, dates) {
  const label = LABELS[entry.basis];
  const window = { sessions: [], access_hours: [], access_exceptions: [], closures: [] };
  window.access_hours = entry.weekly.filter((row) => dates.some((date) => weekday(date) === row.day)).map((row) => ({ day: row.day, start: row.from, end: row.to, label }));
  for (const date of dates) {
    const target = openTimes(entry, date);
    if (window.access_hours.length && same(openTimes({ ...entry, changes: [] }, date), target)) continue;
    const quotes = [
      ...changesOn(entry, date).map((change) => change.quote),
      ...(entry.closed_days ?? []).filter(({ day }) => day === weekday(date)).map(({ quote }) => quote),
    ].join(" ");
    if (!target.access) window.closures.push({ start: date, end: date, ...reasonFor(date, quotes, true) });
    const reason = holidayOn(date) ? reasonFor(date, quotes, false) : { reason: "Access hours change", reason_code: "access_change" };
    for (const [start, end] of target.access ?? []) window.access_exceptions.push({ date, start, end, label, ...reason });
  }
  return window;
}

const byTime = (a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || a.start.localeCompare(b.start) || a.type?.localeCompare(b.type) || 0;
const byDate = (a, b) => a.start.localeCompare(b.start) || (a.start_time ?? "").localeCompare(b.start_time ?? "");

/** The page's schedule windows for one pool. */
export function schedulesFor(entries, days, today) {
  return runs(schedulesAsOf(entries, today), days).map(({ entry, dates }) => {
    const open = dates.some((date) => Object.keys(openTimes(entry, date)).length);
    const access = entry.basis in LABELS;
    const window = access ? accessWindow(entry, dates) : swimWindow(entry, dates);
    // A run without one open day is a closure, so say so for all of it.
    if (!open) Object.assign(window, { sessions: [], access_hours: [], access_exceptions: [], closures: [{ start: dates[0], end: dates.at(-1), ...(window.closures.length === 1 ? { reason: window.closures[0].reason, reason_code: window.closures[0].reason_code } : { reason: "Scheduled closure", reason_code: "other" }) }] });
    return {
      effective_start: dates[0], effective_end: dates.at(-1), schedule_basis: open ? entry.basis : "temporarily_closed", last_verified_at: today,
      sessions: window.sessions.toSorted(byTime).map(({ excluded_dates, ...row }) => (excluded_dates.length ? { ...row, excluded_dates } : row)),
      ...(window.access_hours?.length ? { access_hours: window.access_hours.toSorted(byTime) } : {}),
      ...(window.access_exceptions?.length ? { access_exceptions: window.access_exceptions } : {}),
      closures: window.closures.filter((item, index, all) => index === all.findIndex((other) => same(other, item))).toSorted(byDate),
    };
  });
}

const value = (item) => (Array.isArray(item) ? `[${item.map(value).join(", ")}]` : JSON.stringify(item));
const table = (header, fields) => `${header}\n${Object.entries(fields).filter(([, item]) => !Array.isArray(item) || typeof item[0] === "string").map(([key, item]) => `${key} = ${value(item)}`).join("\n")}\n`;

/** Replace the page's schedules and leave every other byte alone. */
export function updatePage(text, schedules) {
  const [, front, body] = /^\+\+\+\n([\s\S]*?)\n\+\+\+\n?([\s\S]*)$/.exec(text) ?? [];
  if (front === undefined) throw new Error("Page has no front matter");
  const kept = front.split(/\n(?=\[)/).filter((block) => !/^\[\[?extra\.schedules[\].]/.test(block)).join("\n").trimEnd();
  const blocks = schedules.map((window) => [table("[[extra.schedules]]", { ...window, sessions: [], access_hours: [], access_exceptions: [], closures: [] }),
    ...["sessions", "access_hours", "access_exceptions", "closures"].flatMap((key) => (window[key] ?? []).map((row) => table(`[[extra.schedules.${key}]]`, row)))].join("\n"));
  const updated = `+++\n${[kept, ...blocks].join("\n\n").trimEnd()}\n+++\n${body}`;
  const strip = (source) => { const page = parse(/^\+\+\+\n([\s\S]*?)\n\+\+\+/.exec(source)[1]); delete page.extra.schedules; return JSON.stringify(page); };
  if (strip(updated) !== strip(text)) throw new Error("Only the schedules may change");
  return updated;
}

const programOf = ({ type, audience }) => PROGRAMS.find((program) => TYPES[program] && TYPES[program].type === type && TYPES[program].audience === audience);

/** What the site would show on a date, or null when it shows CHECK. */
export function siteTimes(extra, date) {
  const schedule = { schedules: extra.schedules ?? [] };
  const [year, month, day] = date.split("-").map(Number);
  // The answer can only change at a time the page mentions.
  const turns = [...new Set([0, ...[...JSON.stringify(schedule).matchAll(/"([0-2]\d):([0-5]\d)"/g)].map(([, hour, minute]) => Number(hour) * 60 + Number(minute))])].filter((minute) => minute < 24 * 60).sort((a, b) => a - b);
  const open = Object.fromEntries(PROGRAMS.map((program) => [program, []]));
  let verified = false;
  turns.forEach((minute, index) => {
    const now = new Date(year, month - 1, day, Math.floor(minute / 60), minute % 60);
    const detail = computeDetailStatus(schedule, now);
    const access = computeAccessStatus(schedule, now);
    if (detail.kind !== "NOT_VERIFIED" || access.status === "ACCESS" || (access.status === "CLOSED" && access.next !== "Schedule not yet verified")) verified = true;
    const running = new Set(detail.activeSessions.map(programOf));
    if (access.status === "ACCESS") running.add("access");
    const until = turns[index + 1] ?? 24 * 60;
    for (const program of running) {
      const last = open[program].at(-1);
      if (last?.[1] === minute) last[1] = until;
      else open[program].push([minute, until]);
    }
  });
  if (!verified) return null;
  return Object.fromEntries(PROGRAMS.map((program) => [program, open[program].map((pair) => pair.map((minute) => (minute === 1439 ? "23:59" : clock(minute))))]).filter(([, spans]) => spans.length));
}

/** The page's own list of a day's swims, keeping two separate pools apart. */
export function siteByPool(extra, date) {
  const [year, month, day] = date.split("-").map(Number);
  const rows = sessionsForDate({ schedules: extra.schedules ?? [] }, new Date(year, month - 1, day)).map((session) => ({
    day: weekday(date), program: programOf(session), pool: session.physical_pool ?? null, from: clock(session.start), to: session.end >= 1439 ? "23:59" : clock(session.end) }));
  return openByPool({ window: {}, weekly: rows, changes: [] }, date);
}

/** Dates where the page would show something other than what was decided. */
export function pageErrors(extra, given, days) {
  if (!days.length) return [];
  const entries = schedulesAsOf(given, days[0].date);
  return days.flatMap(({ date, publish }) => {
    const entry = publish ? entryFor(entries, date) : null;
    const expected = entry && openTimes(entry, date);
    const swims = entry && Object.fromEntries(Object.entries(openByPool(entry, date)).filter(([key]) => key !== "access"));
    const shown = siteTimes(extra, date);
    return same(shown, expected) && (!entry || same(siteByPool(extra, date), swims)) ? [] : [{ date, expected, shown }];
  });
}
