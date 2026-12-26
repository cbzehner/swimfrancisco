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
const STRENGTH = ["check", "avoid", "shelter", "leave"];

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
