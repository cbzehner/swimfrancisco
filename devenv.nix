{ pkgs, lib, config, inputs, ... }:

{
  packages = [
    pkgs.git
    pkgs.just
    pkgs.zola
    pkgs.watchexec
    pkgs.terraform
    inputs.operator-tools.legacyPackages.${pkgs.stdenv.hostPlatform.system}.secretspec
    # Node ≥22.18 — unflagged TS type stripping for `node --test` against
    # `worker/src/*.ts`. nixpkgs currently ships 22.22+, which clears the bar.
    pkgs.nodejs_22
    # pdftotext and pdftoppm, for the agents that read schedule PDFs.
    pkgs.poppler-utils
  ];

  languages.python.enable = true;
  languages.python.package = pkgs.python3.withPackages (ps: [ ps.pytest ]);

  languages.javascript.enable = true;
  languages.javascript.npm.enable = true;
  # Resolve task credentials explicitly; ordinary shells do not load secrets.
  dotenv.enable = false;
  dotenv.disableHint = true;

  enterTest = ''
    just check
  '';

  # Pre-push gate: fast suite (~7s) plus the real-browser integration tests
  # (~20s, WebKit + Chromium — the engine-behavior regressions nothing else
  # catches; see docs/testing-webkit.md). One-time per machine: `just
  # browsers`. Bypass deliberately with `git push --no-verify`.
  git-hooks.hooks.integration-tests = {
    enable = true;
    entry = "just test test-browser";
    pass_filenames = false;
    stages = [ "pre-push" ];
  };

  # Dev watchers target `public/` and :8787, colliding with `just check`'s build.
  processes.zola.start.enable = !config.devenv.isTesting;
  processes.worker.start.enable = !config.devenv.isTesting;
  processes.seed-conditions.start.enable = !config.devenv.isTesting;

  # Agent JSON and localized pages are gitignored build artifacts derived from
  # content/spots and i18n/, so regenerate them before each Zola build.
  processes.zola.exec = ''
    watchexec --no-vcs-ignore \
      --watch content --watch i18n --watch templates --watch static --watch config.toml \
      --ignore 'static/agent/**' --ignore 'content/*.*.md' --ignore 'content/**/*.*.md' \
      -- sh -c 'node scripts/generate-i18n.mjs materialize && node scripts/generate-agent-data.mjs && zola build --base-url http://localhost:8787'
  '';
  # Wrangler dev snapshots `public/` at startup and doesn't hot-reload static
  # assets. Wrap it in a watchexec that restarts the server whenever the Zola
  # watcher rewrites public/, so template/CSS edits are picked up without a
  # manual `devenv up` restart. Debounce swallows Zola's multi-file write burst.
  processes.worker.exec = ''
    mkdir -p public
    watchexec --no-vcs-ignore --restart --debounce 500ms --watch public \
      -- npm --prefix worker run dev -- --ip "''${SWIMFRANCISCO_DEV_HOST:-127.0.0.1}"
  '';
  # Seed KV on startup so /api/conditions returns data instead of 503 on a
  # fresh `devenv up`. Polls until wrangler is listening, then fires the
  # cron handler once. Offline-safe (swallows curl failures). Ends with
  # `sleep infinity` because devenv flags exited processes as crashed;
  # idling is cheaper than that noise.
  processes.seed-conditions.exec = ''
    set -u
    echo "seed-conditions: waiting for wrangler on :8787..."
    # Poll for ANY HTTP response. Drop `-f` so curl returns 0 on 503 and
    # writes the code to stdout via `-w`. `-o /dev/null` discards the body.
    until code=$(curl -sS -o /dev/null -w "%{http_code}" http://localhost:8787/api/conditions 2>/dev/null) \
          && [ -n "$code" ] && [ "$code" != "000" ]; do
      sleep 1
    done
    echo "seed-conditions: wrangler up (got $code), firing /__scheduled"
    curl -sS http://localhost:8787/__scheduled > /dev/null 2>&1 \
      && echo "seed-conditions: KV populated" \
      || echo "seed-conditions: skipped (offline or worker error)"
    # Idle so devenv doesn't flag us as crashed.
    sleep infinity
  '';
}
