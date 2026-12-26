// Weather alerts on open-water pages. The block always links to the Weather
// Service and never says that there are no alerts or that it is safe to swim.
import { swimAlerts } from "./helpers/alerts.mjs";
import { t } from "./helpers/i18n.mjs";
import { formatPacificDate, formatPacificTime } from "./helpers/pacific.mjs";

const REFRESH_MS = 5 * 60_000;
const HAZARDS = {
  tsunami: () => t("alert_tsunami", "Tsunami"),
  beach_hazards: () => t("alert_beach_hazards", "Dangerous beach conditions"),
  high_surf: () => t("alert_high_surf", "High surf"),
  rip_currents: () => t("alert_rip_currents", "Rip currents"),
  coastal_flooding: () => t("alert_coastal_flooding", "Coastal flooding"),
  tornado: () => t("alert_tornado", "Tornado"),
  thunderstorm: () => t("alert_thunderstorm", "Severe thunderstorm"),
  marine_weather: () => t("alert_marine_weather", "Dangerous weather on the water"),
  strong_wind: () => t("alert_strong_wind", "Strong wind"),
};
const ADVICE = {
  leave: () => t("alert_advice_leave", "Leave the beach and move to high ground now."),
  shelter: () => t("alert_advice_shelter", "Get out of the water and take shelter indoors now."),
  avoid: () => t("alert_advice_avoid", "Stay out of the water."),
  check: () => t("alert_advice_check", "Check the latest forecast before you swim."),
};

const moment = (iso) => `${formatPacificDate(new Date(iso))}, ${formatPacificTime(new Date(iso))}`;

function when({ onset, ends }) {
  return [
    onset && t("alert_from", "from %{time}").replace("%{time}", moment(onset)),
    ends && t("alert_until", "until %{time}").replace("%{time}", moment(ends)),
  ].filter(Boolean).join(" ");
}

export function mountAlerts(document, { now = () => new Date() } = {}) {
  const root = document.querySelector("[data-alerts]");
  if (!root) return null;
  const controller = new AbortController();
  const advice = root.querySelector("[data-alerts-advice]");
  const list = root.querySelector("[data-alerts-list]");
  const checked = root.querySelector("[data-alerts-checked]");
  let latest = null;
  let requestedAt = -Infinity;
  let failed = false;

  function render() {
    // An outage must never look like a quiet day.
    const notice = failed ? t("alerts_unavailable", "Alerts could not be loaded.") : "";
    if (!latest) {
      checked.hidden = !failed;
      checked.textContent = notice;
      return;
    }
    const { items, advice: strongest } = swimAlerts(latest.alerts, now());
    root.classList.toggle("has-alerts", items.length > 0);
    advice.hidden = !strongest;
    advice.textContent = strongest ? ADVICE[strongest]() : "";
    list.hidden = items.length === 0;
    list.replaceChildren(...items.map((item) => {
      const row = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = item.hazard ? HAZARDS[item.hazard]() : item.event;
      if (!item.hazard) name.lang = "en";
      const times = when(item);
      row.append(name, times && ` ${times}`);
      return row;
    }));
    const checkedAt = items.length > 0 ? t("alerts_checked", "Checked %{time}.").replace("%{time}", moment(latest.checked_at)) : "";
    checked.textContent = [notice, checkedAt].filter(Boolean).join(" ");
    checked.hidden = !checked.textContent;
  }

  async function refresh() {
    if (controller.signal.aborted || document.hidden) return;
    render();
    if (now().getTime() - requestedAt < REFRESH_MS) return;
    requestedAt = now().getTime();
    try {
      const response = await fetch("/api/alerts", { signal: controller.signal });
      const body = response.ok ? await response.json() : null;
      failed = !Array.isArray(body?.alerts);
      if (!failed) latest = body;
    } catch {
      failed = true;
      // Keep the last alerts, with the time they were checked, and try again.
    }
    if (!controller.signal.aborted) render();
  }

  const timer = setInterval(refresh, 60_000);
  document.addEventListener("visibilitychange", refresh, { signal: controller.signal });
  refresh();
  return { refresh, dispose() { controller.abort(); clearInterval(timer); } };
}
