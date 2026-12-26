import { test } from "node:test";
import assert from "node:assert/strict";
import { swimAlerts } from "../../static/js/helpers/alerts.mjs";
import { alerts, readAlerts } from "../../worker/src/alerts.ts";

const now = new Date("2026-12-26T00:00:00Z");
const alert = (event, overrides = {}) => ({ event, onset: "2026-12-25T21:32:00Z", ends: "2026-12-27T00:00:00Z", ...overrides });
const pick = (list) => { const { items, advice } = swimAlerts(list, now); return [advice, items.map(({ hazard }) => hazard)]; };

test("the strongest alert in force decides the advice", () => {
  assert.deepEqual(pick([alert("Wind Advisory"), alert("Beach Hazards Statement")]), ["avoid", ["beach_hazards", "strong_wind"]]);
  assert.deepEqual(pick([alert("High Surf Advisory"), alert("Tsunami Warning")]), ["leave", ["tsunami", "high_surf"]]);
  assert.deepEqual(pick([alert("Wind Advisory")]), ["check", ["strong_wind"]]);
  assert.deepEqual(pick([alert("Special Marine Warning")]), ["avoid", ["marine_weather"]]);
  assert.deepEqual(pick([alert("Hurricane Force Wind Warning")]), ["avoid", ["strong_wind"]]);
  assert.deepEqual(pick([alert("High Surf Warning"), alert("Tornado Warning")]), ["shelter", ["tornado", "high_surf"]]);
  assert.deepEqual(pick([alert("Severe Thunderstorm Warning")]), ["shelter", ["thunderstorm"]]);
  assert.deepEqual(pick([alert("Tornado Warning"), alert("Tsunami Warning")])[0], "leave");
  assert.deepEqual(pick([alert("Dense Fog Advisory")]), [null, []]);
  assert.deepEqual(pick([]), [null, []]);
});

test("advice never disappears when an alert is upgraded", () => {
  const ladders = [
    ["Tsunami Watch", "Tsunami Advisory", "Tsunami Warning"],
    ["Severe Thunderstorm Watch", "Tornado Watch", "Severe Thunderstorm Warning", "Tornado Warning"],
    ["Coastal Flood Watch", "Coastal Flood Advisory", "Coastal Flood Warning"],
    ["Storm Surge Watch", "Storm Surge Warning"],
    ["High Surf Advisory", "High Surf Warning"],
    ["Hazardous Seas Watch", "Hazardous Seas Warning"],
    ["High Wind Watch", "Wind Advisory", "High Wind Warning", "Extreme Wind Warning"],
    ["Gale Watch", "Gale Warning", "Storm Watch", "Storm Warning", "Hurricane Force Wind Watch", "Hurricane Force Wind Warning"],
    ["Tropical Storm Watch", "Tropical Storm Warning"],
    ["Hurricane Watch", "Hurricane Warning"],
  ];
  const strength = { check: 0, avoid: 1, shelter: 2, leave: 3 };
  for (const ladder of ladders) {
    for (const event of ladder) {
      const [advice] = pick([alert(event)]);
      assert.ok(advice in strength, `${event} must give advice`);
      if (event.endsWith("Warning")) assert.ok(strength[advice] >= strength.avoid, `${event} must say to stay out`);
    }
  }
});

test("a serious alert we have no wording for still shows, under its official name", () => {
  const { items, advice } = swimAlerts([alert("Extreme Heat Warning", { severity: "Extreme" })], now);
  assert.equal(advice, "check");
  assert.deepEqual([items[0].hazard, items[0].event], [null, "Extreme Heat Warning"]);
  assert.equal(pick([alert("Rip Current Statement"), alert("Extreme Heat Warning", { severity: "Severe" })])[0], "avoid");
  for (const severity of ["Moderate", "Minor", "Unknown", undefined]) assert.deepEqual(pick([alert("Dense Fog Advisory", { severity })]), [null, []]);
});

test("a renamed water or wind alert still shows, whatever its rating", () => {
  assert.deepEqual(pick([alert("Dangerous Surf Warning", { severity: "Moderate" })]), ["avoid", [null]]);
  assert.deepEqual(pick([alert("Rough Surf Advisory")]), ["check", [null]]);
  assert.deepEqual(pick([alert("Rip Current Advisory", { severity: "Minor" })]), ["check", [null]]);
  // These inform; they do not warn. One is issued to say there is no tsunami.
  for (const event of ["Tsunami Information Statement", "Marine Weather Statement", "Hazardous Weather Outlook", "Small Craft Advisory"]) {
    assert.deepEqual(pick([alert(event, { severity: "Minor" })]), [null, []], event);
  }
});

test("the same alert for the bay and the coast is listed once", () => {
  assert.deepEqual(pick([alert("Gale Warning"), alert("Gale Warning"), alert("Small Craft Advisory")]), ["avoid", ["strong_wind"]]);
  const later = alert("Gale Warning", { ends: "2026-12-28T00:00:00Z" });
  assert.equal(swimAlerts([alert("Gale Warning"), later], now).items.length, 2);
});

test("an alert that has not started is listed with its start and only says check", () => {
  const { items, advice } = swimAlerts([alert("High Surf Advisory", { onset: "2026-12-27T00:00:00Z", ends: "2026-12-28T00:00:00Z" })], now);
  assert.equal(advice, "check");
  assert.equal(items[0].onset, "2026-12-27T00:00:00Z");
});

test("an alert ends when the hazard does, and one without an end stays", () => {
  const open = swimAlerts([alert("Tsunami Advisory", { ends: null })], now);
  assert.equal(open.advice, "avoid");
  assert.equal(open.items[0].ends, null, "no end time is shown when none is known");
  assert.deepEqual(pick([alert("High Surf Warning", { ends: "2026-12-26T00:00:00Z" })]), [null, []]);
  // Issued to say that there is no threat.
  assert.deepEqual(pick([alert("Tsunami Information Statement")]), [null, []]);
});

test("only real, current alerts are read, and a malformed reply is an error", () => {
  const feature = (properties) => ({ properties: { event: "High Surf Advisory", severity: "Moderate", status: "Actual", messageType: "Update", effective: "2026-12-25T21:32:00Z", ...properties } });
  assert.deepEqual(readAlerts({ features: [feature({}), feature({ status: "Test" }), feature({ messageType: "Cancel" })] }),
    [{ event: "High Surf Advisory", severity: "Moderate", onset: "2026-12-25T21:32:00Z", ends: null }]);
  assert.deepEqual(readAlerts({ features: [] }), []);
  for (const body of [null, {}, { features: "x" }, { features: [{}] }, { features: [feature({}), feature({ event: undefined })] }, { features: [feature({ status: undefined })] },
    { features: [feature({ onset: "soon" })] }, { features: [feature({ ends: 5 })] },
    { features: [feature({ ends: "5" })] }, { features: [feature({ ends: "2026-12-27T00:00:00" })] }, { features: [feature({ onset: "2026-13-40T00:00:00Z" })] }]) assert.throws(() => readAlerts(body));
});

test("an outage is reported and never cached or shown as no alerts", async (t) => {
  t.mock.method(console, "error", () => {});
  const stored = [];
  const waits = [];
  const options = (fetcher) => ({ fetcher, now: () => now, cache: { match: async () => undefined, put: async (key, value) => { stored.push(await value.json()); } } });
  const ctx = { waitUntil: (promise) => waits.push(promise) };
  const request = new Request("https://swimfrancisco.com/api/alerts");
  for (const fetcher of [async () => new Response("", { status: 503 }), async () => Response.json({}), async () => { throw new Error("timeout"); }]) {
    const response = await alerts(request, ctx, options(fetcher));
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(stored.length, 0);
  let headers;
  let source;
  const good = await alerts(request, ctx, options(async (url, init) => { headers = init.headers; source = new URL(url); return Response.json({ features: [] }); }));
  await Promise.all(waits);
  assert.deepEqual(await good.json(), { checked_at: now.toISOString(), alerts: [] });
  assert.equal(stored.length, 1);
  // Land zone, county (thunderstorms), bay and coastal waters.
  assert.deepEqual(source.searchParams.get("zone").split(","), ["CAZ006", "CAC075", "PZZ530", "PZZ545"]);
  assert.ok(headers["user-agent"], "the service refuses anonymous clients");
  assert.equal((await alerts(new Request(request, { method: "POST" }), ctx, options(fetch))).status, 405);
});
