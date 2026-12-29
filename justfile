set positional-arguments

default:
    @just --list

# Disposable Linux workspace and browser. Keep project credentials on the operator Mac.
sandbox name="swimfrancisco" agent="codex" template="":
    python3 scripts/sandbox.py create "$1" --agent "$2" --template "$3"

sandbox-attach name="swimfrancisco":
    python3 scripts/sandbox.py attach "$1"

sandbox-exec name="swimfrancisco" *command:
    sandbox_name="$1"; shift; python3 scripts/sandbox.py exec "$sandbox_name" -- "$@"

sandbox-export name="swimfrancisco":
    python3 scripts/sandbox.py export "$1"

# Export first; then delete the guest and its scoped credentials.
sandbox-remove name="swimfrancisco":
    python3 scripts/sandbox.py remove "$1"

# Same pipeline Cloudflare Workers Builds runs; package.json is the one
# definition of the build steps.
build:
    npm run build

# Refresh tracked generated artifacts (config.toml, English pages, bulletin)
# before the full gate, so `test-i18n` checks the regenerated tree.
release:
    npm run generate-i18n
    npm run generate-bulletin
    just check

dev:
    devenv up

serve:
    npm run generate-i18n
    npm run generate-bulletin
    npm run generate-agent-data
    zola serve --interface 127.0.0.1 --port 1111

# Materialize gitignored localization build outputs without touching tracked files.
i18n-artifacts:
    node scripts/generate-i18n.mjs materialize

# The site, the worker, and every schedule are Pacific; pinning TZ keeps a
# test that reads the local clock from passing only on a Pacific machine.
test-python: i18n-artifacts
    TZ=America/Los_Angeles pytest tests

test-js: i18n-artifacts
    TZ=America/Los_Angeles node --test tests/js/*.test.mjs tests/schedules/*.test.mjs

typecheck-worker:
    npm --prefix worker run typecheck

test-i18n:
    npm run check-i18n

# Real-browser integration tests (WebKit + Chromium) and user journeys through
# a fresh local Worker. One-time setup per machine: `just browsers`.
test-browser: i18n-artifacts
    TZ=America/Los_Angeles node --test tests/browser/*.test.mjs

browsers:
    node node_modules/playwright-core/cli.js install webkit chromium

test: test-i18n test-python test-js typecheck-worker

check: test test-browser build

# What a commit of published schedules must pass. CI runs this instead of
# `check` when only generated schedule data changed.
check-data: test-i18n
    npm run build

smoke-production *args:
    node scripts/smoke-production.mjs {{args}}

refresh-conditions:
    curl -fsS "http://localhost:8787/__scheduled" && echo
    @echo "cron handler invoked; fetch with: curl -s http://localhost:8787/api/conditions | jq"

# Read every publisher with the agents and decide what the site shows.
# See schedules/README.md. Add --preview to change no page.
schedules-agents *args:
    unset CODEX_API_KEY ANTHROPIC_API_KEY CLOUDFLARE_BROWSER_API_TOKEN TYPESAFE_API_KEY CLOUDFLARE_API_TOKEN AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; node schedules/run.mjs "$@"

# Explicit operator tasks. Jev can charge even in preview.
schedules-jev *args:
    bash scripts/operator.sh jev "$@"

infra +args:
    bash scripts/operator.sh infra "$@"
