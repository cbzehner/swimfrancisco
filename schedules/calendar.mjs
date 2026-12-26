// Turns one pool's facts into the times it is open on a given date. The
// comparison, the rules and the site all read the same answer from here.

export const PROGRAMS = ["lap", "family", "parent_tot", "senior", "access"];
export const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** The site has no 24:00, so the end of a day is written 23:59 everywhere. */
export const minutes = (clock) => {
  if (clock === "23:59") return 24 * 60;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock ?? "");
  if (!match) throw new Error(`Invalid time: ${clock}`);
  return Number(match[1]) * 60 + Number(match[2]);
};
export const clock = (value) => value >= 24 * 60 ? "23:59" : `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;

export function addDays(date, count) {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + count);
  return day.toISOString().slice(0, 10);
}
export const weekday = (date) => DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
export function datesBetween(start, end) {
  if (end > addDays(start, 800)) throw new RangeError(`Refusing to expand ${start} to ${end}`);
  const dates = [];
  for (let date = start; date <= end; date = addDays(date, 1)) dates.push(date);
  return dates;
}

const span = (change) => [change.from ? minutes(change.from) : 0, change.to ? minutes(change.to) : 24 * 60];

function subtract(intervals, from, to) {
  return intervals.flatMap(([a, b]) => [[a, Math.min(b, from)], [Math.max(a, to), b]].filter(([x, y]) => x < y));
}

function merge(intervals) {
  const merged = [];
  for (const [from, to] of intervals.filter(([a, b]) => a < b).sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** Changes that cover a date, whichever program they affect. */
export const changesOn = (facts, date) => facts.changes.filter((change) => change.start_date <= date && date <= change.end_date);

export const closedAllDay = (facts, date) => changesOn(facts, date)
  .some((change) => change.effect === "closed" && !change.program && !change.pool && !change.from && !change.to);

export const label = (pool) => (pool ? pool.toLowerCase().replace(/\bpool\b/g, "").trim() : null);
/** North Beach prints separate sheets for two pools. Other parts of a building are only a label. */
export const physicalPool = (pool) => (["cool", "warm"].includes(label(pool)) ? label(pool) : null);

/**
 * Open times on a date, one row for each program and part of the building:
 * [{ program, pool, from, to }]. Returns null outside the printed window, where the
 * source says nothing, unless it names a closure there: December's sheet can say the
 * pool is closed January 1.
 *
 * Order matters. "added" sessions and "hours" set the day's shape, then every
 * "closed" change removes time. A closure always wins over an opening.
 */
export function openRows(facts, date) {
  if ((facts.window.start && date < facts.window.start) || (facts.window.end && date > facts.window.end)) return closedAllDay(facts, date) ? [] : null;
  const changes = changesOn(facts, date);
  let rows = facts.weekly.filter((row) => row.day === weekday(date))
    .map(({ program, pool, from, to }) => ({ program, pool: label(pool), times: [[minutes(from), minutes(to)]] }));
  for (const change of changes.filter(({ effect }) => effect === "added")) rows.push({ program: change.program, pool: label(change.pool), times: [span(change)] });
  // A notice about one part of the building leaves the others alone. If no session
  // names that part, the notice counts for all of them.
  const named = new Set([...facts.weekly.map((row) => label(row.pool)), ...rows.map((row) => row.pool)]);
  const affects = (change, row) => (!change.program || change.program === row.program)
    && (!change.pool || !named.has(label(change.pool)) || label(change.pool) === row.pool);
  const hours = changes.filter(({ effect }) => effect === "hours");
  // Posted hours replace open hours. They only limit swim sessions, because a
  // building that opens longer does not add a swim.
  const access = (["pool_hours", "facility_hours"].includes(facts.basis) || facts.weekly.some((row) => row.program === "access"))
    ? hours.filter((change) => !change.program || change.program === "access")
    : [];
  if (access.length) rows = [...rows.filter((row) => row.program !== "access"), ...access.map((change) => ({ program: "access", pool: label(change.pool), times: [span(change)] }))];
  for (const row of rows.filter(({ program }) => program !== "access")) {
    const limits = hours.filter((change) => affects(change, row)).map(span);
    if (limits.length) row.times = limits.flatMap(([from, to]) => row.times.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]));
  }
  for (const change of changes.filter(({ effect }) => effect === "closed")) {
    for (const row of rows) if (affects(change, row)) row.times = subtract(row.times, ...span(change));
  }
  const groups = Object.groupBy(rows, ({ program, pool }) => `${PROGRAMS.indexOf(program)}|${pool ?? ""}`);
  return Object.keys(groups).sort().flatMap((key) => merge(groups[key].flatMap(({ times }) => times))
    .map(([from, to]) => ({ program: groups[key][0].program, pool: groups[key][0].pool, from: clock(from), to: clock(to) })));
}

/** The same answer without parts of the building: { lap: [["07:00", "08:00"]] }. */
export function openTimes(facts, date) {
  const rows = openRows(facts, date);
  return rows && Object.fromEntries(PROGRAMS
    .map((program) => [program, merge(rows.filter((row) => row.program === program).map(({ from, to }) => [minutes(from), minutes(to)])).map((pair) => pair.map(clock))])
    .filter(([, intervals]) => intervals.length));
}

/** Open times that keep two separate pools apart: { "lap cool": [["07:00", "08:00"]] }. */
export function openByPool(facts, date) {
  const rows = openRows(facts, date);
  if (!rows) return null;
  const groups = Object.groupBy(rows, ({ program, pool }) => [program, physicalPool(pool)].filter(Boolean).join(" "));
  return Object.fromEntries(Object.keys(groups).sort().map((key) => [key, merge(groups[key].map(({ from, to }) => [minutes(from), minutes(to)])).map((pair) => pair.map(clock))]));
}

/**
 * Whether the source says what happens to each opening on a holiday. Special hours, a
 * late opening or an early closing do. A gap for training or one cancelled class does not.
 */
export function holidayStated(facts, date) {
  const stated = changesOn(facts, date).filter((change) => !change.program && (change.effect === "hours" || (change.effect === "closed" && !(change.from && change.to))));
  return openRows(facts, date)?.every((row) => stated.some((change) => !change.pool || label(change.pool) === row.pool)) ?? false;
}

/** Special hours that contradict each other. Separate openings in one day do not. */
export function hoursDisagree(facts, date) {
  const hours = changesOn(facts, date).filter(({ effect }) => effect === "hours");
  return hours.some((one, index) => hours.slice(index + 1).some((other) => {
    if ((one.program ?? other.program) !== (other.program ?? one.program) || (label(one.pool) ?? label(other.pool)) !== (label(other.pool) ?? label(one.pool))) return false;
    const [[a, b], [c, d]] = [span(one), span(other)];
    return (a !== c || b !== d) && a < d && c < b;
  }));
}
