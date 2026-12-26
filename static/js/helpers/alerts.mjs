// Which National Weather Service alerts matter to swimmers, and what to do.
// Advice is ours, fixed and translated; the alerts are the Weather Service's.

const EVENTS = {
  "Tsunami Warning": ["tsunami", "leave"],
  "Tsunami Advisory": ["tsunami", "avoid"],
  "Tsunami Watch": ["tsunami", "check"],
  "Beach Hazards Statement": ["beach_hazards", "avoid"],
  "High Surf Warning": ["high_surf", "avoid"],
  "High Surf Advisory": ["high_surf", "avoid"],
  "Rip Current Statement": ["rip_currents", "avoid"],
  "Coastal Flood Warning": ["coastal_flooding", "avoid"],
  "Coastal Flood Advisory": ["coastal_flooding", "check"],
  "Coastal Flood Watch": ["coastal_flooding", "check"],
  "Special Marine Warning": ["marine_weather", "avoid"],
  "Severe Thunderstorm Warning": ["thunderstorm", "avoid"],
  "Severe Thunderstorm Watch": ["thunderstorm", "check"],
  "Storm Warning": ["strong_wind", "avoid"],
  "Gale Warning": ["strong_wind", "avoid"],
  "Extreme Wind Warning": ["strong_wind", "avoid"],
  "High Wind Warning": ["strong_wind", "avoid"],
  "High Wind Watch": ["strong_wind", "check"],
  "Wind Advisory": ["strong_wind", "check"],
};
const STRENGTH = ["check", "avoid", "leave"];

const instant = (value) => (value ? Date.parse(value) : NaN);

// Alerts that are in force or still to come, soonest first, with the strongest
// advice among those in force. An alert that has not started only earns "check".
// One without a known end stays until the Weather Service withdraws it.
export function swimAlerts(alerts, now) {
  const time = now.getTime();
  const all = (Array.isArray(alerts) ? alerts : []).flatMap(({ event, onset, ends }) => {
    if (!Object.hasOwn(EVENTS, event) || instant(ends) <= time) return [];
    const [hazard, action] = EVENTS[event];
    const started = !(instant(onset) > time);
    return [{ event, hazard, onset: started ? null : onset, ends: ends || null, action: started ? action : "check" }];
  }).sort((a, b) => (instant(a.onset) || 0) - (instant(b.onset) || 0)
    || STRENGTH.indexOf(b.action) - STRENGTH.indexOf(a.action));
  // The bay and the coast often carry the same alert.
  const same = (a, b) => a.hazard === b.hazard && a.onset === b.onset && a.ends === b.ends;
  const items = all.filter((item, index) => all.findIndex((other) => same(item, other)) === index);
  const advice = STRENGTH[Math.max(-1, ...items.map(({ action }) => STRENGTH.indexOf(action)))] || null;
  return { items, advice };
}
