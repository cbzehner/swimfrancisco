// Swim Francisco pool detail page.
// Reads the schedule embedded in .detail-root[data-schedule], hydrates the
// status slab, today's sessions, and the current weekday marker. Pure
// computation lives in ./helpers/board.mjs (exercised by node:test).

import {
  computeAccessStatus,
  computeDetailStatus,
  dateWithDayOffset,
  dayOutlook,
  describeAnswer,
  formatHHMM,
  formatISODate,
  generalSwimNow,
  readNumberAttribute,
  readScheduleAttribute,
  resolveActiveSchedule,
  scheduleHasAccessSchedule,
  scheduleHasSessions,
  sessionsForDate,
  swimsNearby,
} from "./helpers/board.mjs";
import {
  closedHoursLabel,
  closureReasonLabel,
  dayFullLabel,
  dayShortLabel,
  formatLocalizedISODate,
  sessionLabel,
  statusLabel,
  statusNextLabel,
  t,
} from "./helpers/i18n.mjs";
import { pacificWallClockDate } from "./helpers/pacific.mjs";
import { isDropInType } from "./helpers/programs.mjs";
import { capture } from "./helpers/analytics.mjs";

// The catalog labels an unexplained closure "Closed", which adds nothing
// after a status that already says so.
function closureReasonCaps(code, reason) {
  const label = closureReasonLabel(code, reason).toUpperCase();
  return label === t("status_closed", "CLOSED").toUpperCase() ? "" : label;
}

function formatClosureSuffix(result) {
  if (result.closureKind === "PRE_SEASON" && result.closureTransitionDate) {
    return `${t("status_schedule_starts", "Schedule starts")} ${formatLocalizedISODate(result.closureTransitionDate)}`.toUpperCase();
  }
  if (result.closureKind === "POST_SEASON" && result.closureTransitionDate) {
    return `${t("status_schedule_ended", "Schedule ended")} ${formatLocalizedISODate(result.closureTransitionDate)}`.toUpperCase();
  }
  if (result.closureStartTime && result.closureEndTime) {
    return closedHoursLabel(result.closureStartTime, result.closureEndTime).toUpperCase();
  }
  return result.closureReason ? closureReasonCaps(result.closureReasonCode, result.closureReason) : "";
}

function formatStatusLine(result) {
  switch (result.kind) {
    case "OPEN": {
      const programs = result.activeSessions.map(sessionLabel).join(" + ");
      return `${t("status_open", "OPEN")} — ${programs} ${t("status_until", "UNTIL")} ${formatHHMM(result.activeUntil)}`;
    }
    case "CLOSED_TODAY": {
      const suffix = formatClosureSuffix(result);
      if (result.closureStartTime && result.closureEndTime) return suffix;
      return suffix
        ? `${t("status_closed_today", "CLOSED TODAY")} — ${suffix}`
        : t("status_closed_today", "CLOSED TODAY");
    }
    case "CLOSED_HOURS":
      return t("status_closed", "CLOSED");
    case "NO_DROPIN_TODAY":
      return t("status_no_drop_in_today", "NO DROP-IN TODAY");
    case "NOT_VERIFIED":
      return t("status_not_verified", "SCHEDULE NOT YET VERIFIED");
    case "NO_DROPIN_WEEK":
      return t("status_no_drop_in_week", "NO DROP-IN THIS WEEK");
    default:
      return "—";
  }
}

function formatNextLine(result) {
  if (result.kind === "NOT_VERIFIED" && result.closureTransitionDate) return formatClosureSuffix(result);
  if (!result.nextDropIn) return "—";
  const program = sessionLabel({ type: result.nextDropIn.program, audience: result.nextDropIn.audience });
  const day = dayShortLabel(result.nextDropIn.day);
  return `${program} · ${day} ${formatHHMM(result.nextDropIn.start)}`;
}

function presentDetail(schedule, now) {
  if (scheduleHasSessions(schedule, now) || !scheduleHasAccessSchedule(schedule, now)) {
    const result = computeDetailStatus(schedule, now);
    return {
      statusText: formatStatusLine(result),
      nextText: formatNextLine(result),
    };
  }
  const result = computeAccessStatus(schedule, now);
  return {
    statusText: statusLabel(result.status),
    nextText: statusNextLabel(result),
  };
}

function applyStatusSlab(root, schedule, now) {
  const view = presentDetail(schedule, now);
  const statusEl = root.querySelector('[data-field="status"]');
  const nextEl = root.querySelector('[data-field="next"]');
  if (statusEl) statusEl.textContent = view.statusText;
  if (nextEl) nextEl.textContent = view.nextText;
}

function renderTodayBlock(root, schedule, now, day) {
  const block = root.querySelector(".today-block");
  if (!block) return;
  const sessions = sessionsForDate(schedule, now).filter((session) => isDropInType(session.type));
  block.dataset.day = day;
  block.hidden = sessions.length === 0;
  const list = block.querySelector(".today-block-list");
  list.replaceChildren();
  if (block.hidden) return;
  const heading = block.querySelector(".today-block-heading");
  if (heading) heading.textContent = `${t("today_caps", "TODAY")} · ${dayFullLabel(day)}`;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const nextSession = sessions.find(({ start }) => start > nowMinutes);
  for (const session of sessions) {
    const { start, end } = session;
    const label = start <= nowMinutes && nowMinutes < end
      ? t("status_now", "NOW")
      : session === nextSession ? t("next", "NEXT") : "";
    list.append(sessionRow(session, label));
  }
}

function sessionRow(session, label = "") {
  const { start, end, type } = session;
  const row = document.createElement("li");
  row.dataset.start = formatHHMM(start);
  row.dataset.end = formatHHMM(end);
  row.dataset.program = type;
  if (session.physical_pool) row.dataset.pool = session.physical_pool;
  row.append(
    textSpan("time", `${formatHHMM(start)}–${formatHHMM(end)}`),
    textSpan("program", sessionLabel(session) + (session.physical_pool ? ` (${session.physical_pool})` : "")),
    textSpan("row-label", label),
  );
  return row;
}

function accessRow({ start, end }) {
  const row = document.createElement("li");
  row.append(
    textSpan("time", `${formatHHMM(start)}–${formatHHMM(end)}`),
    textSpan("program", t("status_access", "ACCESS")),
    textSpan("row-label", ""),
  );
  return row;
}

function textSpan(className, text) {
  const span = document.createElement("span");
  span.className = className;
  span.textContent = text;
  return span;
}

function dayNote({ state, closure }) {
  if (state === "closed") {
    const reason = closure ? closureReasonCaps(closure.reason_code, closure.reason) : "";
    return reason ? `${t("status_closed", "CLOSED")} — ${reason}` : t("status_closed", "CLOSED");
  }
  return state === "unverified"
    ? t("status_not_verified", "SCHEDULE NOT YET VERIFIED")
    : t("no_drop_in_hours", "NO DROP-IN HOURS");
}

const DAYS_AHEAD = 6;

// The rest of the week, one day at a time, starting on tomorrow. Today has its
// own block above. Each day is resolved on its own date, so a schedule that
// ends sooner never lends its weekly hours to a later day.
function createDayPicker(root, signal) {
  const block = root?.querySelector(".day-block");
  if (!block) return { render() {} };
  const picker = block.querySelector(".day-picker");
  const heading = block.querySelector(".day-block-heading");
  const note = block.querySelector(".day-block-note");
  const list = block.querySelector(".day-block-list");
  let chosen = null; // An ISO date; null follows tomorrow.
  let latest;

  // The buttons stay in place across refreshes, so focus does too.
  const buttons = Array.from({ length: DAYS_AHEAD }, (_, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.addEventListener("click", () => {
      chosen = button.dataset.date;
      render(...latest);
      capture("pool_day_selected", { slug: spotSlug(), days_ahead: index + 1, state: button.dataset.state });
    }, { signal });
    return button;
  });
  picker.replaceChildren(...buttons);

  function render(schedule, now) {
    latest = [schedule, now];
    const days = buttons.map((button, index) => {
      const date = dateWithDayOffset(now, index + 1);
      const day = { iso: formatISODate(date), name: DAYS[date.getDay()], outlook: dayOutlook(schedule, date) };
      button.dataset.date = day.iso;
      button.dataset.state = day.outlook.state;
      button.textContent = dayShortLabel(day.name);
      return day;
    });
    const selected = days.find(({ iso }) => iso === chosen) ?? days[0];
    days.forEach((day, index) => buttons[index].setAttribute("aria-pressed", String(day === selected)));

    const nothingKnown = [dayOutlook(schedule, now), ...days.map(({ outlook }) => outlook)].every(({ state }) => state === "unverified");
    block.hidden = nothingKnown;
    heading.textContent = selected === days[0]
      ? `${t("tomorrow_caps", "TOMORROW")} · ${dayFullLabel(selected.name)}`
      : `${dayFullLabel(selected.name)} · ${formatLocalizedISODate(selected.iso)}`;
    const { state, sessions, access } = selected.outlook;
    list.replaceChildren(...sessions.map((session) => sessionRow(session)), ...access.map(accessRow));
    note.hidden = state === "swims" || state === "access";
    note.textContent = note.hidden ? "" : dayNote(selected.outlook);
  }

  return { render };
}

// Suggest other pools only while this one has no swim that most visitors can
// join. The list loads on first need and stays hidden if it cannot load.
function createNearby(root, signal) {
  const block = root?.querySelector(".nearby-block");
  if (!block) return { render() {} };
  const here = { slug: root.dataset.slug, lat: readNumberAttribute(root, "data-lat"), lng: readNumberAttribute(root, "data-lng") };
  let pools = null;
  let loading = null;
  let latest;

  async function load() {
    try {
      const response = await fetch("/agent/public-pools.json", { signal });
      const loaded = response.ok ? await response.json() : null;
      if (Array.isArray(loaded)) pools = loaded;
    } catch {
      // The rest of the page answers without this list; the next tick retries.
    }
    loading = null;
    if (pools && !signal.aborted) render(...latest);
  }

  function render(schedule, now) {
    latest = [schedule, now];
    if (generalSwimNow(schedule, now)) {
      block.hidden = true;
      return;
    }
    if (!pools) {
      loading ||= load();
      return;
    }
    const swims = swimsNearby(pools, here, now);
    block.hidden = swims.length === 0;
    block.querySelector(".nearby-block-list").replaceChildren(...swims.map(({ slug, name, miles, open, swim }) => {
      const row = document.createElement("li");
      const link = document.createElement("a");
      link.href = `${root.dataset.spotsUrl}${slug}/`;
      link.textContent = name;
      link.addEventListener("click", () => {
        capture("spot_opened", { slug, spot_type: "pool", source: "nearby", status_at_click: open ? "OPEN" : "CLOSED" });
      });
      const when = open
        ? `${t("status_open", "OPEN")} ${t("status_until", "UNTIL")} ${formatHHMM(swim.end)}`
        : `${formatHHMM(swim.start)}–${formatHHMM(swim.end)}`;
      row.append(link, textSpan("program", `${sessionLabel(swim)} · ${when}`), textSpan("miles", `${miles.toFixed(1)} mi`));
      return row;
    }));
  }

  return { render };
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const REFRESH_INTERVAL_MS = 60_000;

function setScheduleWindowExpanded(scheduleWindow, expanded) {
  const toggle = scheduleWindow.querySelector(".schedule-window-summary");
  const content = scheduleWindow.querySelector(".schedule-window-content");
  if (toggle) toggle.setAttribute("aria-expanded", String(expanded));
  if (content) content.hidden = !expanded;
}

function selectScheduleWindow(root, active, now) {
  const key = `${active?.effective_start || ""}/${active?.effective_end || ""}`;
  // An old timetable is more convincing than the warning above it, so it
  // collapses when it lapses, including in a tab left open past its last day.
  const lapsed = describeAnswer(active, now).schedule === "expired";
  const state = lapsed ? `${key} lapsed` : key;
  if (root.dataset.activeScheduleWindow === state) return;
  root.dataset.activeScheduleWindow = state;
  const windows = [...root.querySelectorAll("[data-schedule-window]")];
  const selected = windows.find((window) => window.dataset.scheduleWindow === key);
  if (selected && windows[0] !== selected) windows[0].before(selected);
  for (const window of windows) {
    setScheduleWindowExpanded(window, !lapsed && window.dataset.scheduleWindow === key);
  }
}

function refreshWindowDates(root, active, now) {
  const isoDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const today = isoDate(now);
  const windowEnd = new Date(now);
  windowEnd.setDate(windowEnd.getDate() + 14);
  const activeKey = `${active?.effective_start || ""}/${active?.effective_end || ""}`;
  for (const scheduleWindow of root.querySelectorAll("[data-schedule-window]")) {
    const isActive = scheduleWindow.dataset.scheduleWindow === activeKey;
    const end = scheduleWindow.dataset.scheduleWindow.split("/")[1];
    const expired = Boolean(end && end < today);
    scheduleWindow.classList.toggle("is-expired", expired);
    const existingNotice = scheduleWindow.querySelector(".schedule-expired-notice");
    if (expired && !existingNotice) {
      const notice = root.ownerDocument.createElement("p");
      notice.className = "schedule-expired-notice";
      notice.textContent = `${t("status_schedule_ended", "Schedule ended")} ${formatLocalizedISODate(end)}`;
      scheduleWindow.prepend(notice);
      if (isActive) explainLapse(root, notice);
    } else if (!expired) {
      existingNotice?.remove();
    }
    for (const section of scheduleWindow.querySelectorAll("[data-dated-notices]")) {
      if (!isActive) {
        section.hidden = false;
        for (const notice of section.querySelectorAll("[data-notice-start]")) notice.hidden = false;
        continue;
      }
    for (const notice of section.querySelectorAll("[data-notice-start]")) {
      const { noticeStart: start, noticeEnd: end } = notice.dataset;
      notice.hidden = start > isoDate(windowEnd) || end < today
        || end < (active?.effective_start || "0001-01-01") || start > (active?.effective_end || "9999-12-31");
    }
    section.hidden = ![...section.children].some((notice) => !notice.hidden);
    }
  }
  const effective = root.querySelector(".meta-effective");
  const verified = root.querySelector(".meta-verified");
  if (verified) {
    verified.hidden = !active?.last_verified_at;
    verified.textContent = active?.last_verified_at
      ? `${t("last_verified", "Last verified")} ${formatLocalizedISODate(active.last_verified_at.slice(0, 10))}` : "";
  }
  if (effective && active?.effective_start) {
    effective.textContent = `${t("schedule_effective_from", "Schedule effective from")} ${formatLocalizedISODate(active.effective_start)}`
      + (active.effective_end ? ` ${t("to", "to")} ${formatLocalizedISODate(active.effective_end)}` : "");
    effective.hidden = false;
  } else if (effective) {
    effective.hidden = true;
  }
}

// With no newer schedule to show, say so and point to the source.
function explainLapse(root, notice) {
  notice.prepend(`${t("schedule_unconfirmed", "We haven't confirmed new hours yet.")} `);
  if (!root.dataset.officialUrl) return;
  const link = root.ownerDocument.createElement("a");
  link.href = root.dataset.officialUrl;
  link.target = "_blank";
  link.rel = "noopener";
  link.dataset.outbound = "official_site";
  link.textContent = t("official_page", "OFFICIAL PAGE");
  notice.append(" · ", link);
}

function refresh(root, schedule, now) {
  const active = resolveActiveSchedule(schedule, now);
  selectScheduleWindow(root, active, now);
  refreshWindowDates(root, active, now);
  const day = DAYS[now.getDay()];
  applyStatusSlab(root, schedule, now);
  renderTodayBlock(root, schedule, now, day);
  const activeKey = `${active?.effective_start || ""}/${active?.effective_end || ""}`;
  for (const cell of root.querySelectorAll("[data-schedule-window] .weekly-grid [data-day]")) {
    const scheduleWindow = cell.closest("[data-schedule-window]");
    if (scheduleWindow.dataset.scheduleWindow === activeKey && !scheduleWindow.classList.contains("is-expired") && cell.dataset.day === day) {
      cell.dataset.today = "true";
    }
    else delete cell.dataset.today;
  }
}

export function mountDetail(document = globalThis.document, { now = () => new Date() } = {}) {
  const controller = new AbortController();
  const root = document.querySelector(".detail-root");
  const schedule = readScheduleAttribute(root);
  for (const scheduleWindow of root?.querySelectorAll("[data-schedule-window]") || []) {
    const toggle = scheduleWindow.querySelector(".schedule-window-summary");
    toggle?.addEventListener("click", () => {
      setScheduleWindowExpanded(scheduleWindow, toggle.getAttribute("aria-expanded") !== "true");
    }, { signal: controller.signal });
  }
  initPrintWindows(document, controller.signal);
  const dayPicker = createDayPicker(root, controller.signal);
  const nearby = createNearby(root, controller.signal);
  const update = () => {
    if (controller.signal.aborted || !root || !schedule) return;
    const wallClock = pacificWallClockDate(now());
    refresh(root, schedule, wallClock);
    dayPicker.render(schedule, wallClock);
    nearby.render(schedule, wallClock);
  };
  update();
  // Once per page view: what this visitor was told.
  if (root && schedule) capture("pool_answer_shown", { slug: spotSlug(), ...describeAnswer(schedule, pacificWallClockDate(now())) });
  const timer = root && schedule ? setInterval(update, REFRESH_INTERVAL_MS) : null;
  document.addEventListener("visibilitychange", () => { if (!document.hidden) update(); }, { signal: controller.signal });
  initOutboundTracking(document, controller.signal);
  return {
    refresh: update,
    dispose() { controller.abort(); if (timer !== null) clearInterval(timer); },
  };
}

function initPrintWindows(document, signal) {
  let windowStates = [];
  let noticeStates = [];
  window.addEventListener("beforeprint", () => {
    const windows = [...document.querySelectorAll("[data-schedule-window]")];
    windowStates = windows.map((window) => {
      const toggle = window.querySelector(".schedule-window-summary");
      const content = window.querySelector(".schedule-window-content");
      return [toggle, toggle?.getAttribute("aria-expanded"), content, content?.hidden];
    });
    for (const [toggle, , content] of windowStates) {
      toggle?.setAttribute("aria-expanded", "true");
      if (content) content.hidden = false;
    }
    const notices = [...document.querySelectorAll("[data-schedule-window] [data-dated-notices], [data-schedule-window] [data-notice-start]")];
    noticeStates = notices.map((notice) => [notice, notice.hidden]);
    for (const notice of notices) notice.hidden = false;
  }, { signal });
  window.addEventListener("afterprint", () => {
    for (const [toggle, expanded, content, hidden] of windowStates) {
      if (toggle) toggle.setAttribute("aria-expanded", expanded ?? "true");
      if (content) content.hidden = hidden;
    }
    windowStates = [];
    for (const [notice, hidden] of noticeStates) notice.hidden = hidden;
    noticeStates = [];
  }, { signal });
}

// Outbound link tracking — the clearest signal that a visit "converted" into
// action (booking on the official site, getting directions). Independent of
// the schedule slab so it still fires on spots with no schedule. `destination`
// uses the template's explicit data-outbound where present, then a maps-URL
// sniff, then "external". Slug comes from the path so we don't depend on any
// one element being rendered.
function spotSlug() {
  const match = window.location.pathname.match(/\/spots\/([^/]+)\//);
  return match ? match[1] : "";
}

function classifyOutbound(link) {
  const explicit = link.getAttribute("data-outbound");
  if (explicit) return explicit;
  const href = link.getAttribute("href") || "";
  if (/maps\.apple\.com|google\.[^/]+\/maps/.test(href)) return "directions";
  return "external";
}

function initOutboundTracking(document, signal) {
  const slug = spotSlug();
  document.addEventListener("click", (event) => {
    const link = event.target.closest('a[target="_blank"]');
    if (!link) return;
    capture("outbound_click", {
      slug,
      destination: classifyOutbound(link),
      href: link.getAttribute("href") || "",
    });
  }, { signal });
}
