// GET /api/alerts: current National Weather Service alerts for San Francisco,
// read on demand so that a new or cancelled alert is at most a few minutes
// late. Nothing is stored. A failure is an error, never an empty list.

// San Francisco as a forecast zone and as a county (thunderstorm warnings are
// issued by county), then the bay and the coastal waters beside it.
const SOURCE = "https://api.weather.gov/alerts/active?status=actual&zone=CAZ006,CAC075,PZZ530,PZZ545";
const CACHE_KEY = "https://swimfrancisco.com/api/alerts";

export interface Alert {
  event: string;
  severity: string | null;
  onset: string | null;
  // Null when the hazard has no known end. The message's own expiry is not one.
  ends: string | null;
}

interface Options {
  fetcher?: typeof fetch;
  cache?: Pick<Cache, "match" | "put">;
  now?: () => Date;
}

// Date.parse alone would read "5" as a day in 2001.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// A missing time is normal. An unreadable one is not: it could start a warning
// early or make it look endless.
function time(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("alerts response has an unreadable time");
  return value;
}

export function readAlerts(body: unknown): Alert[] {
  const features = (body as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) throw new Error("alerts response has no features");
  return features.flatMap((feature) => {
    const { event, severity, status, messageType, onset, effective, ends } = feature?.properties ?? {};
    // Skipping a record we cannot read could hide a warning.
    if (typeof event !== "string" || typeof status !== "string") throw new Error("alerts response has an unreadable alert");
    if (status !== "Actual" || messageType === "Cancel") return [];
    return [{ event, severity: typeof severity === "string" ? severity : null, onset: time(onset) ?? time(effective), ends: time(ends) }];
  });
}

export async function alerts(request: Request, ctx: Pick<ExecutionContext, "waitUntil">, {
  fetcher = fetch, cache = caches.default, now = () => new Date(),
}: Options = {}): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
  const key = new Request(CACHE_KEY);
  const cached = await cache.match(key);
  if (cached) return cached;
  try {
    // The service refuses requests that do not name a client.
    const response = await fetcher(SOURCE, {
      headers: { accept: "application/geo+json", "user-agent": "beach-conditions-page" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`alerts HTTP ${response.status}`);
    const result = Response.json(
      { checked_at: now().toISOString(), alerts: readAlerts(await response.json()) },
      { headers: { "cache-control": "public, max-age=60, s-maxage=300" } },
    );
    ctx.waitUntil(cache.put(key, result.clone()));
    return result;
  } catch (err) {
    console.error("alerts unavailable:", err);
    return new Response(null, { status: 502, headers: { "cache-control": "no-store" } });
  }
}
