# Swim Francisco (`cbzehner/swimfrancisco`)

- Brand: `cbzehner` (Linear team: `CBZ`).
- Check: `devenv test` (wraps `just check`: i18n, Python, JS, Worker typecheck, browser, and build).
- Preview mode: `provider` (Cloudflare Workers Builds branch previews; locally run `devenv up` for `http://localhost:8787`).
- Global principles & blueprint (workstation-local): `~/Developer/cbzehner/config/PRINCIPLES.md` and `~/Developer/cbzehner/config/docs/repo-blueprint.md`.

Local secrets: keep [live tasks](docs/secrets.md) on a trusted operator Mac.
`./operator infra init|output` uses the infrastructure profile and backend
scope. `bootstrap-plan`, `plan` and `apply` use the infrastructure scope.
`show` needs no vault access. Review the exact saved plan and obtain approval
before applying. `./operator jev [--preview] [--only publisher-list]` uses
the jev profile and requires spending approval even for previews.
Guest checks use no project credentials.

Zola static site with plain JavaScript, a Cloudflare Worker, and a Node.js dual-agent schedule pipeline. See [README.md](README.md) for layout and commands.

- Keep tools in `devenv.nix` and dependencies in project lockfiles. Use TOML for authored config and JSON for generated data.
- Edit spot content in `content/spots/` and translations in `i18n/`. Regenerate localized pages instead of editing generated files.
- Derive schedules from reviewed official sources ([spec](docs/spec.md), [schedules](schedules/README.md)). Keep facility access hours separate from swim sessions, and keep membership-only spots opt-in.
- Publish a fact that can change only if it updates itself from its source or takes itself down when it cannot be confirmed. Otherwise link to the source. Do not rely on someone rechecking it. Standing safety warnings on spot pages stay up.
- Use the [project sandbox](docs/sandboxes.md) when outside it, and do not nest sandboxes.
- Run focused checks while editing and `devenv test` (`just check`) before delivering code. For UI changes, run `devenv up` and inspect `http://localhost:8787` in the shared guest browser so the Worker is included.
- Let the user enter passwords and MFA directly in the browser. Report what actually ran and any unavailable prerequisites.
- Validate devenv, sandbox, or dependency changes with a [fresh sandbox](docs/sandboxes.md#validate-sandbox-changes) and export guest changes before removal. Follow [docs/deploy.md](docs/deploy.md) only when deployment is requested.
