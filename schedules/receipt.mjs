// Lists what a page update changes for a swimmer, from today forward.
// Both sides are read the way the site reads them, and no page text is copied.
import { PROGRAMS, addDays, datesBetween, minutes } from "./calendar.mjs";
import { MAX_DAYS } from "./decide.mjs";
import { siteByPool, siteTimes } from "./pages.mjs";

const NAMES = { lap: "Lap", family: "Family", parent_tot: "Parent & tot", senior: "Senior", access: "Access" };
const programOf = (key) => key.split(" ")[0];
const byProgram = (a, b) => PROGRAMS.indexOf(programOf(a)) - PROGRAMS.indexOf(programOf(b)) || a.localeCompare(b);

/** A date's swims by program and physical pool, plus access. Null when unverified. */
function shown(extra, date) {
  const times = siteTimes(extra, date);
  if (!times) return null;
  const all = { ...siteByPool(extra, date), ...(times.access ? { access: times.access } : {}) };
  return Object.fromEntries(Object.keys(all).filter((key) => PROGRAMS.includes(programOf(key))).sort(byProgram).map((key) => [key, all[key]]));
}

const covers = (spans = [], from, to) => spans.some(([a, b]) => minutes(a) <= from && to <= minutes(b));

/** Whether at any time fewer pools offer a program. A move between pools is not a loss. */
function lost(before, after) {
  return PROGRAMS.some((program) => {
    const [old, next] = [before, after].map((state) => Object.keys(state).filter((key) => programOf(key) === program).map((key) => state[key]));
    const turns = [...new Set([...old, ...next].flat(2).map(minutes))].sort((a, b) => a - b);
    return turns.slice(1).some((to, index) => {
      const count = (pools) => pools.filter((spans) => covers(spans, turns[index], to)).length;
      return count(old) > count(next);
    });
  });
}

function kindOf(before, after) {
  if (!after) return "withdrawn";
  if (!before) return "added";
  if (lost(before, after)) return "reduced";
  const kept = Object.entries(before).every(([key, spans]) => spans.every(([from, to]) => covers(after[key], minutes(from), minutes(to))));
  return kept ? "added" : "changed";
}

function words(state, keys) {
  if (!state) return "Unverified";
  if (!Object.keys(state).length) return "Closed";
  return keys.map((key) => {
    const [program, pool] = key.split(" ");
    const times = state[key]?.map(([from, to]) => `${from}–${to}`).join(", ") ?? "none";
    return `${NAMES[program]}${pool ? ` (${pool} pool)` : ""} ${times}`;
  }).join("; ");
}

/** The last date either page can say something about, at most MAX_DAYS away. */
function lastDate(pages, today) {
  const limit = addDays(today, MAX_DAYS);
  const ends = pages.flatMap((extra) => extra.schedules ?? []).flatMap((window) => (window.effective_end
    ? [window.effective_end, ...(window.closures ?? []).map(({ end }) => end), ...(window.access_exceptions ?? []).map(({ date }) => date)]
    : [limit]));
  const last = ends.filter(Boolean).sort().at(-1) ?? today;
  return last > limit ? limit : last;
}

/** [{ kind, first, last, days, before, after }], one for each distinct difference. */
export function scheduleChanges(before, after, today) {
  const groups = new Map();
  for (const date of datesBetween(today, lastDate([before, after], today))) {
    const [old, next] = [shown(before, date), shown(after, date)];
    if (JSON.stringify(old) === JSON.stringify(next)) continue;
    const keys = [...new Set([...Object.keys(old ?? {}), ...Object.keys(next ?? {})])]
      .filter((key) => !old || !next || JSON.stringify(old[key]) !== JSON.stringify(next[key])).sort(byProgram);
    const change = { kind: kindOf(old, next), before: words(old, keys), after: words(next, keys) };
    const id = JSON.stringify(change);
    const group = groups.get(id);
    if (group) Object.assign(group, { last: date, days: group.days + 1 });
    else groups.set(id, { kind: change.kind, first: date, last: date, days: 1, before: change.before, after: change.after });
  }
  return [...groups.values()];
}
