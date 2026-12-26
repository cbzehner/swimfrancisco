// Swim Francisco conditions Worker.
// - Cron (hourly): walk each open-water spot's temp-source chain (USGS,
//   NOAA, NDBC, ERDDAP, MUR SST) and NOAA tide predictions; assemble
//   per-spot records; write KV.
// - Cron (hourly): where configured, email new pool schedule questions.
// - HTTP: GET /api/conditions → slug-keyed bulk record from KV.
// - HTTP: GET /api/map-config → public browser map configuration.
// - HTTP: GET /api/alerts → current National Weather Service alerts.
// - HTTP: POST /api/feedback → email a visitor's message to the owner.
// - HTTP: /ingest/* → PostHog reverse proxy.

import recParkRecord from "../../schedules/record/rec-park/record.json" with { type: "json" };
import { alerts } from "./alerts.ts";
import { assembleAndPersist } from "./assemble.ts";
import { feedback } from "./feedback.ts";
import { readConditionsRaw } from "./kv.ts";
import { handlePosthog, isPosthogPath } from "./posthog.ts";
import { receipt } from "./receipts.ts";
import { sendReview } from "./review.ts";

export interface Env {
  CONDITIONS: KVNamespace;
  CARTO_BASEMAP_API_KEY?: string;
  // Production-only secret; without it no digest is sent.
  REVIEW_TO?: string;
  EMAIL?: SendEmail;
  FEEDBACK_LIMIT: RateLimit;
}

// Data refreshes hourly via cron. The Worker writes successful conditions
// responses to caches.default on miss, so most fetches in a given colo are
// served straight from the edge without re-reading KV. Bounding s-maxage to
// 900s limits cross-colo staleness because caches.default.delete() only purges
// the colo running the cron.
const JSON_CACHE_CONTROL = "public, max-age=900, s-maxage=900";
const NEGATIVE_CACHE_CONTROL = "public, max-age=60";

// Canonical URL used as the Cache API key. Decouples the cache key from the
// incoming request's URL shape (trailing slashes, etc.).
const CONDITIONS_CACHE_KEY_URL = "https://swimfrancisco.com/api/conditions";

// `cacheControl` is explicit per call site: the miss responses are worth
// caching briefly at the edge, a rejected method is not.
function errorResponse(status: number, message: string, cacheControl?: string): Response {
  const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
  if (cacheControl) headers["cache-control"] = cacheControl;
  return new Response(message, { status, headers });
}

async function handleConditions(env: Env, ctx: ExecutionContext): Promise<Response> {
  const cache = caches.default;
  const cacheKey = new Request(CONDITIONS_CACHE_KEY_URL);

  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  let raw: string | null;
  try {
    raw = await readConditionsRaw(env.CONDITIONS);
  } catch (err) {
    console.error("KV read failed:", err);
    return errorResponse(503, "conditions temporarily unavailable", NEGATIVE_CACHE_CONTROL);
  }
  if (!raw) return errorResponse(503, "conditions not yet available", NEGATIVE_CACHE_CONTROL);

  const response = new Response(raw, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": JSON_CACHE_CONTROL,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

function handleMapConfig(request: Request, env: Env): Response {
  const headers = { "cache-control": "no-store" };
  if (request.method !== "GET") {
    return Response.json(
      { error: "method not allowed" },
      { status: 405, headers: { ...headers, allow: "GET" } },
    );
  }

  const cartoBasemapKey = env.CARTO_BASEMAP_API_KEY?.trim();
  if (!cartoBasemapKey) {
    return Response.json(
      { error: "map configuration unavailable" },
      { status: 503, headers },
    );
  }

  return Response.json({ carto_basemap_key: cartoBasemapKey }, { headers });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Analytics proxy is same-origin and forwards every method (POST for
    // ingestion, GET for the library), so it runs before the GET gate
    // below, which only governs the JSON API.
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    if (isPosthogPath(url.pathname)) {
      return handlePosthog(request, ctx);
    }

    if (path === "/api/schedule-receipt") return receipt(request, env);

    if (path === "/api/alerts") return alerts(request, ctx);

    if (path === "/api/feedback") return feedback(request, env);

    if (path === "/api/conditions") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" } });
      }
      const response = await handleConditions(env, ctx);
      return request.method === "HEAD" ? new Response(null, response) : response;
    }

    if (path === "/api/map-config") {
      return handleMapConfig(request, env);
    }

    return errorResponse(404, "not found", NEGATIVE_CACHE_CONTROL);
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Its own task, so neither job can fail or delay the other.
    if (env.REVIEW_TO && env.EMAIL) {
      ctx.waitUntil(
        sendReview(env, recParkRecord, new Date(event.scheduledTime)).catch((err) => {
          console.error("sendReview failed:", err);
          throw err;
        }),
      );
    }

    // Every hourly tick refreshes conditions. Static schedule pages are
    // date-independent, so this path has no build or calendar-day side effect.
    ctx.waitUntil(
      assembleAndPersist(env.CONDITIONS)
        .then(() =>
          caches.default
            .delete(new Request(CONDITIONS_CACHE_KEY_URL))
            .catch((err) => {
              // Best-effort same-colo purge; never fail a completed KV refresh.
              console.warn("conditions cache invalidation failed:", err);
            }),
        )
        .catch((err) => {
          console.error("assembleAndPersist failed:", err);
          throw err;
        }),
    );
  },
} satisfies ExportedHandler<Env>;
