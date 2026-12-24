// Use a published day for navigation tests. Seasonal closures and retention
// can remove every session from a previously usable pool or date.
import { readFileSync } from "node:fs";
import { splitFrontMatter } from "../../scripts/lib/spot-frontmatter.mjs";
import { formatHHMM, sessionsForDate } from "../../static/js/helpers/board.mjs";
import { isDropInType, TYPE_TO_TOKEN } from "../../static/js/helpers/programs.mjs";

export function scheduledDay(weekday) {
  const path = "content/spots/balboa-pool.md";
  const { front } = splitFrontMatter(readFileSync(path, "utf8"), path);
  for (const window of front.extra.schedules.toReversed()) {
    const day = new Date(window.effective_start + "T12:00:00Z");
    for (let i = 0; i < 21; i++, day.setUTCDate(day.getUTCDate() + 1)) {
      if (day.getUTCDay() !== weekday) continue;
      const iso = day.toISOString().slice(0, 10);
      if (iso > window.effective_end) break;
      const rows = sessionsForDate(front.extra, new Date(iso + "T12:00:00")).filter(row => isDropInType(row.type));
      if (!rows.length || rows[0].type !== "lap_swim") continue;
      return {
        iso,
        times: rows.map(row => formatHHMM(row.start) + "–" + formatHHMM(row.end)),
        programs: rows.map(row => TYPE_TO_TOKEN[row.type]),
        firstLap: formatHHMM(rows[0].start),
      };
    }
  }
  throw new Error("Missing a published Balboa day starting with lap swim");
}
