// Visitor hours and prices end on a set day. Hide them after it, so that a page nobody has
// rebuilt never shows old facts. The link to the official page stays.
import { pacificWallClockDate } from "./helpers/pacific.mjs";
import { formatISODate } from "./helpers/board.mjs";

export function mountVisits(root, { now = () => new Date() } = {}) {
  const groups = [...root.querySelectorAll("[data-through]")];
  if (!groups.length) return null;
  const controller = new AbortController();
  function refresh() {
    const today = formatISODate(pacificWallClockDate(now()));
    for (const group of groups) group.hidden = group.dataset.through < today;
    for (const line of root.querySelectorAll("[data-visit-dates]")) {
      const dates = [...line.querySelectorAll("time")];
      for (const date of dates) date.hidden = date.dateTime < today;
      line.hidden = dates.every((date) => date.hidden);
    }
  }
  refresh();
  // The day can end while the page is open.
  const timer = setInterval(refresh, 60_000);
  root.addEventListener("visibilitychange", refresh, { signal: controller.signal });
  return { refresh, dispose() { controller.abort(); clearInterval(timer); } };
}
