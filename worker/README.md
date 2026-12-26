# Swim Francisco Conditions Worker

Cloudflare Worker that fetches water conditions (USGS, NOAA CO-OPS, NDBC, ERDDAP, MUR SST), assembles per-spot records, and serves them as JSON. It also serves the built site from `../public` and reverse-proxies PostHog at `/ingest/*`.

## Routes

- `GET` / `HEAD /api/conditions` — slug-keyed record for every spot
- `GET /api/map-config` — public CARTO basemap configuration for the browser;
  returns `503` when `CARTO_BASEMAP_API_KEY` is not bound

Conditions responses use `cache-control: public, max-age=900, s-maxage=900`
(15 min in the browser and at the edge; scheduled refreshes also purge the
same-colo edge cache on a best-effort basis). The API is same-origin and sends no
CORS headers. Map configuration uses `cache-control: no-store`.

- `POST /api/schedule-receipt` accepts [schedule updates](../schedules/README.md#schedule-update-emails)
  from the `schedules.yml` workflow on main. The Worker verifies GitHub’s signed
  identity against the repository, workflow, event and request body. It uses
  the same owner address as the digest. KV records each successful send for
  seven days by run, stage and commit. Duplicate suppression is best effort.

## Scheduled trigger

A cron trigger runs hourly (`0 * * * *`, see `wrangler.toml`). The scheduled handler calls `assembleAndPersist`, which fetches upstream data and writes the `conditions` key to KV. With `REVIEW_TO` set, a separate task can email [schedule questions](../schedules/README.md#questions-for-the-city) to the owner and save sent IDs in the `review` key. Static schedule pages do not depend on the calendar day of the build, so the cron has no build side effect.

Temperature selection rejects station observations that are 24 hours old
and daily MUR satellite observations that are 72 hours old. Missing,
invalid, future, or expired readings fall through to the next source.
Temperature timestamps include a UTC offset; NOAA temperatures use GMT,
while tide predictions retain station-local times. Cached observations
must also meet the source age limit before reuse. KV failures remain failed
scheduled tasks after logging.

The analytics proxy buffers at most 1 MiB per event request and returns
HTTP 413 for larger payloads, including requests without Content-Length.

## Deploy prereqs

KV namespace IDs are already in `wrangler.toml`. Recreate them only if you rebuild the Terraform-managed namespaces; then paste the new `id` / `preview_id` into `[[kv_namespaces]]`.

Bind `CARTO_BASEMAP_API_KEY` in each deployed environment that serves the map.
The `/api/map-config` response is never cached, so key rotation takes effect on
the next request.

See [`../docs/deploy.md`](../docs/deploy.md) for the end-to-end Workers Builds + Terraform runbook.

## First-deploy bootstrap

After the initial deploy, KV is empty and `/api/conditions` returns `503 conditions not yet available` until the first cron tick that collects at least one usable temperature or tide reading (up to an hour later).

To populate immediately:

```sh
wrangler triggers deploy         # register the cron
```

Running the cron can also send the daily schedule email. To run it, open Workers & Pages → `swimfrancisco` → Triggers → Cron Triggers → **Run**. Wrangler 4 has no `wrangler cron trigger` command.

## Local dev

```sh
npm run dev        # wrangler dev
npm run typecheck  # tsc --noEmit
```
