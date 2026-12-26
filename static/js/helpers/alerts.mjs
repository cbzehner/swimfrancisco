// Which National Weather Service alerts matter to swimmers, and what to do.
// Advice is ours, fixed and translated; the alerts are the Weather Service's.

// Official names, from api.weather.gov/alerts/types. A stronger alert replaces a
// weaker one in the feed, so a missing step would clear the advice as things
// get worse. Keep every step of each ladder.
const EVENTS = {
  "Tsunami Warning": ["tsunami", "leave"],
  "Tsunami Advisory": ["tsunami", "avoid"],
  "Tsunami Watch": ["tsunami", "check"],
  "Tornado Warning": ["tornado", "shelter"],
  "Tornado Watch": ["tornado", "check"],
  "Severe Thunderstorm Warning": ["thunderstorm", "shelter"],
  "Severe Thunderstorm Watch": ["thunderstorm", "check"],
  "Beach Hazards Statement": ["beach_hazards", "avoid"],
  "Rip Current Statement": ["rip_currents", "avoid"],
  "High Surf Warning": ["high_surf", "avoid"],
  "High Surf Advisory": ["high_surf", "avoid"],
  "Storm Surge Warning": ["coastal_flooding", "avoid"],
  "Storm Surge Watch": ["coastal_flooding", "check"],
  "Coastal Flood Warning": ["coastal_flooding", "avoid"],
  "Coastal Flood Advisory": ["coastal_flooding", "check"],
  "Coastal Flood Watch": ["coastal_flooding", "check"],
  "Special Marine Warning": ["marine_weather", "avoid"],
  "Hazardous Seas Warning": ["marine_weather", "avoid"],
  "Hazardous Seas Watch": ["marine_weather", "check"],
  "Hurricane Warning": ["strong_wind", "avoid"],
  "Hurricane Watch": ["strong_wind", "check"],
  "Tropical Storm Warning": ["strong_wind", "avoid"],
  "Tropical Storm Watch": ["strong_wind", "check"],
  "Hurricane Force Wind Warning": ["strong_wind", "avoid"],
  "Hurricane Force Wind Watch": ["strong_wind", "check"],
  "Storm Warning": ["strong_wind", "avoid"],
  "Storm Watch": ["strong_wind", "check"],
  "Gale Warning": ["strong_wind", "avoid"],
  "Gale Watch": ["strong_wind", "check"],
  "Extreme Wind Warning": ["strong_wind", "avoid"],
  "High Wind Warning": ["strong_wind", "avoid"],
  "High Wind Watch": ["strong_wind", "check"],
  "Wind Advisory": ["strong_wind", "check"],
};
// For names outside the list. An alert shows under its official English name if
// its name has one of these words, or if the Weather Service rates it Severe or
// Extreme. A statement or an outlook needs that rating. Small Craft Advisory has
// none of these words, so it needs that rating too. The list gives translated names and
// more exact advice.
const WATER_OR_WIND = /surf|rip current|tsunami|beach|coastal|marine|seas|surge|gale|wind|storm|tornado|hurricane|typhoon/i;
const SERIOUS = new Set(["Severe", "Extreme"]);
function match({ event, severity }) {
  if (Object.hasOwn(EVENTS, event)) return EVENTS[event];
  if (typeof event !== "string") return null;
  const relevant = WATER_OR_WIND.test(event) && !/(statement|outlook)$/i.test(event);
  if (relevant && /warning$/i.test(event)) return [null, "avoid"];
  return relevant || SERIOUS.has(severity) ? [null, "check"] : null;
}
const STRENGTH = ["check", "avoid", "shelter", "leave"];

const instant = (value) => (value ? Date.parse(value) : NaN);

// Alerts that are in force or still to come, soonest first, with the strongest
// advice among those in force. An alert that has not started only earns "check".
// One without a known end stays until the Weather Service withdraws it.
export function swimAlerts(alerts, now) {
  const time = now.getTime();
  const all = (Array.isArray(alerts) ? alerts : []).flatMap((alert) => {
    const { event, onset, ends } = alert;
    const found = match(alert);
    if (!found || instant(ends) <= time) return [];
    const [hazard, action] = found;
    const started = !(instant(onset) > time);
    return [{ event, hazard, onset: started ? null : onset, ends: ends || null, action: started ? action : "check" }];
  }).sort((a, b) => (instant(a.onset) || 0) - (instant(b.onset) || 0)
    || STRENGTH.indexOf(b.action) - STRENGTH.indexOf(a.action));
  // The bay and the coast often carry the same alert.
  const same = (a, b) => (a.hazard ?? a.event) === (b.hazard ?? b.event) && a.onset === b.onset && a.ends === b.ends;
  const items = all.filter((item, index) => all.findIndex((other) => same(item, other)) === index);
  const advice = STRENGTH[Math.max(-1, ...items.map(({ action }) => STRENGTH.indexOf(action)))] || null;
  return { items, advice };
}
