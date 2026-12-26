// What the owner should hear about, and what can wait for the report.
import { addDays, datesBetween } from "./calendar.mjs";

// Keep checker output and capture errors out of GitHub Markdown. The decision
// artifact has the original values. Show ordinary URLs as inert text.
export function detail(value) {
  if (/[`@<>\\\[\]\r\n]/.test(value)) return "(see decision artifact)";
  return /https?:/i.test(value) ? "\x60" + value + "\x60" : value;
}

/** A pool on CHECK this many days in a row, starting today, needs a person. */
const CHECK_DAYS = 3;

export function scheduleProblem({ results, today, jobs, runUrl }) {
  const stopped = Object.entries(jobs).filter(([, result]) => result !== "success").map(([name]) => name);
  const live = results.filter((result) => result.live);
  const soon = datesBetween(today, addDays(today, CHECK_DAYS - 1));
  const pools = live.flatMap((result) => Object.entries(result.pools).map(([id, pool]) => ({ id, ...pool })));
  const dark = pools.filter(({ held, last }) => soon.every((date) => !last || date > last || held.some((day) => day.date === date))).map(({ id }) => id).sort();
  const ending = pools.filter(({ id, last }) => !dark.includes(id) && last && last < addDays(today, 7)).map(({ id }) => id).sort();
  const broken = live.filter((result) => result.errors.length || result.missing.length || result.unread.length || (!result.visit && !Object.keys(result.pools).length)).map((result) => result.publisher).sort();
  // Source ids only. Whatever the source printed stays out of the issue.
  const unfamiliar = live.flatMap((result) => (result.programs ?? []).map((source) => `${result.publisher}/${source}`)).sort();
  if (!stopped.length && !dark.length && !ending.length && !broken.length && !unfamiliar.length) return null;
  const alert = [
    // Reading changes nothing. Publishing can fail after the site has moved.
    stopped.length ? `The schedule run stopped (${stopped.join(", ")}). ${stopped.includes("read") ? "Published hours are unchanged." : "Published hours may or may not have changed, so check the site."}` : "",
    dark.length ? `These pools show CHECK for the next ${CHECK_DAYS} days: ${dark.join(", ")}.` : "",
    broken.length ? `These publishers could not be fully read: ${broken.join(", ")}.` : "",
    unfamiliar.length ? `Unfamiliar public swim programs need review (publisher/source): ${unfamiliar.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
  return {
    state: { stopped, dark, ending, broken, unfamiliar },
    alert,
    lines: [alert || "Some verified hours end within a week.", "",
      ...ending.map((id) => `- ${id}: verified hours end within a week`),
      ...unfamiliar.map((item) => `- ${item}: possible public swim program nobody has mapped. Read the source; known hours still show.`),
      ...live.flatMap((result) => [
        ...result.missing.map(({ url, error }) => `- ${result.publisher}: could not capture ${detail(url)} (${detail(error)})`),
        ...result.unread.map((url) => `- ${result.publisher}: the checker found a page nobody reads: ${detail(url)}. Add it to schedules/publishers.toml if it matters.`),
        ...result.errors.map((error) => `- ${result.publisher}: ${detail(error)}`),
      ]), "", `[Run and full report](${runUrl})`],
  };
}
