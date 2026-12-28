# Swim Francisco

A "departure board" for San Francisco swim spots — 9 public city pools, 5 open-water locations, and membership or limited-access pools behind a toggle — with live open/closed status, water temperatures, and tide predictions.

Pool hours are derived from official facility sources and may be wrong. The board marks unverified rows; treat it as a starting point, not a guarantee.

## Operator entry point

Use [`schedules/README.md`](schedules/README.md) for the current schedule runbook:
`content/spots/*.md` is the canonical schedule data, while `schedules/record/<publisher>/`
retains captured sources and dual-agent readings. Run `just schedules-agents --preview`
to preview decisions without editing pages (it still invokes agents when readings need
refreshing), and run `just check` before publishing code changes. Historical pre-retirement
snapshots from the retired Python extractor are preserved at Git tag `legacy-schedules-archive`.
[`docs/deploy.md`](docs/deploy.md) is the deployment boundary.

## Architecture

A [Zola](https://www.getzola.org/) static site served by a single Cloudflare Worker in the Workers Builds model. The Worker serves the built Zola assets, handles `/api/*`, reverse-proxies PostHog analytics at `/ingest/*` so the same origin serves both, fetches NOAA and NDBC conditions on an hourly cron, and caches them in KV. The frontend is plain vanilla JS (no bundler, no framework). The UI uses an amber-on-navy departure-board aesthetic with split-flap row animations on load. Only map pages load Leaflet.

## Repo layout

```
content/spots/   one .md per spot (TOML frontmatter)
i18n/            source translation catalogs and locale registry
data/i18n/       generated runtime/Zola localization artifacts
templates/       Zola/Tera templates (base, index, spots/page)
static/          plain JS (app, board, conditions, detail, map), main.css
worker/          Cloudflare Worker source (TypeScript)
schedules/       Dual-agent JS schedule pipeline and publisher records
scripts/         generators and smoke checks run by just/npm
terraform/       Cloudflare KV, DNS, and custom-domain state
tests/           Python, node:test, and real-browser suites
docs/            spec.md, deploy.md, testing-webkit.md, …
```

## Local development

Requires [Nix](https://nixos.org/download/) and [devenv](https://devenv.sh/). After a clone:

```sh
devenv shell          # enter the Nix-managed dev environment
just serve            # run the site with live reload at http://127.0.0.1:1111
just build            # materialize i18n, refresh bulletin, and produce public/
just test-i18n        # verify translation catalogs and tracked generated artifacts
zola check            # validate links and content (after `just build` or `just i18n-artifacts`)
```

Production-parity local preview:

```sh
just dev              # Zola build watcher + wrangler dev at http://localhost:8787
just refresh-conditions # trigger /__scheduled to populate local KV
```

Worker development:

```sh
cd worker
npm install
npm run dev           # wrangler dev
npm run typecheck     # tsc --noEmit
```

For a disposable Linux workspace with a shared browser and optional Cloudflare
access, see [Project sandboxes](docs/sandboxes.md). The sandbox uses this
repository's devenv and dependency lockfiles.

## Tests

```sh
just test-python      # site-render, Worker mapping, CI and sandbox contract tests
just test-js          # pure rules/controllers + isolated Worker HTTP contracts (node:test)
just typecheck-worker # Worker TypeScript
just test-browser     # WebKit + Chromium regressions and local-Worker user journeys
just check            # tests + browser regressions/journeys + build
```

`just test-browser` drives a freshly built site through a local Cloudflare
Worker in real browser engines — catching both WebKit-only regressions (see
`docs/testing-webkit.md`) and end-to-end user journeys. One-time setup per
machine: `just browsers`.
A devenv-managed pre-push hook runs `just test test-browser`; bypass
deliberately with `git push --no-verify`.

## Deploy

Pushes to `main` auto-deploy through Cloudflare Workers Builds after CI passes for that exact commit; [`docs/deploy.md`](docs/deploy.md) is the full runbook.

## Adding or updating spots

Create a new file at `content/spots/<slug>.md` with TOML frontmatter, add matching entries to `i18n/spots/*.toml`, and rebuild with `just build`. See `docs/spec.md` for the full schema (fields differ between `type = "pool"` and `type = "open_water"`).

For new **open-water** spots, regenerate the committed Worker station mapping with `node scripts/generate-worker-spots.mjs` (also run by `just typecheck-worker`); `tests/test_worker_spots.py` fails if it drifts. Pools do not need worker changes.

For pool schedule refreshes, use the dual-agent pipeline in [`schedules/README.md`](schedules/README.md). `npm run build` and `just build` refresh `data/bulletin.json`; when published pool schedules in `content/spots/` change, the visible bulletin number bumps automatically.

## Adding or updating translations

Localization is catalog-driven. Edit the source catalogs under `i18n/`, then regenerate artifacts:

```sh
npm run generate-i18n
npm run check-i18n
```

Source of truth:

- `i18n/locales.toml` defines supported locales, labels, OG locale codes, titles, and descriptions.
- `i18n/ui/<locale>.toml` defines UI, status, SEO, and runtime JS strings.
- `i18n/spots/<locale>.toml` defines translated spot metadata and body copy.
- `i18n/sections/<locale>.toml` defines translated section page frontmatter.
- `i18n/dynamic-labels.toml` maps stable display codes and canonical labels to UI translation keys.

Generated artifacts:

- Tracked: `config.toml` Zola language/translation blocks and canonical English section/spot pages under `content/`.
- Gitignored build outputs (materialized by `npm run build` and `just i18n-artifacts`): `data/i18n/*` and localized `content/**/*.<locale>.md` pages.

Do not hand-edit generated localized pages for translation changes. Run `npm run generate-i18n` after catalog edits, and keep `npm run check-i18n` green so locale lists, keys, placeholders, dynamic labels, and tracked generated files do not drift.

## Tech stack

Zola, plain JS (no build step for frontend), Leaflet (map pages only), Cloudflare Workers Builds + KV, devenv/Nix for the dev shell, Node.js for the dual-agent schedule pipeline.

## Known gaps

- Lat/lng for all spots are best-estimate geocodes; re-verify before any distance-critical UX work.
- Worker bootstrap: after first deploy `/api/conditions` returns 503 until the first hourly cron tick collects at least one usable reading or the dashboard cron trigger is run manually — see `docs/deploy.md`.

Issues and pull requests are welcome.

## License

Copyright (C) 2026 Chris Zehner.

GPL-3.0-only. See [`LICENSE`](LICENSE). Leaflet and the bundled fonts keep their own licenses; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

## Links

- [`docs/spec.md`](docs/spec.md) — product spec and content schema
- [`schedules/README.md`](schedules/README.md) — dual-agent pool schedule workflow
- [`docs/schedules-decision-log.md`](docs/schedules-decision-log.md) — dated evidence behind schedule rules
- [`docs/deploy.md`](docs/deploy.md) — deploy runbook
- [`worker/README.md`](worker/README.md) — Worker-specific notes
