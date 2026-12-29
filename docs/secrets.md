# Task credentials

Development, checks and builds require no project credentials. Use a fresh
[project sandbox](sandboxes.md) for that work. Keep live tasks on a trusted
operator Mac. Review the checkout, including any exported changes, before
granting access. Never run a guest patch with credentials before review.

## Operator setup

Install the 1Password desktop app and CLI on the Mac. Enable the desktop
app’s CLI integration. Enter `devenv shell` from the reviewed repository
root. Check `op --version` and `secretspec --version` there. The shell
provides SecretSpec 0.21.1. Confirm the account and `cbzehner` vault.

Use a trusted PATH and home directory. `./operator` passes only HOME and
PATH to SecretSpec and disables interactive input for Terraform. It
selects this repo’s manifest, vault and task profile explicitly. Programs
can still read your home directory and signed-in sessions. Never run
these tasks in an agent workspace.

Before setting a value, confirm ownership, the account and the destination
item. Obtain approval for that credential. To enter a new value, run
`secretspec set --provider onepassword://cbzehner --profile PROFILE --reason "Configure Swim Francisco" KEY`
using the profile and key from `secretspec.toml`. Enter the value at the
prompt. Moving an existing Keychain or dotenv value requires separate
approval. Restart any shell that inherited old values from direnv.
Verify the destination and recovery path before retiring the old
entry. If a key is lost, restore access to the vault or arrange replacement
with the provider.

## Schedule checks

Use `just schedules-agents --preview` for a [local schedule run](../schedules/README.md)
without Jev. This recipe clears any inherited Jev key. It still runs the
signed-in agent CLIs.

**Jev can charge even in preview.** Obtain spending approval first. Run
`./operator jev --preview` to use the `jev` profile. Append
`--only rec-park,ymca` to limit the publishers. Preview skips page updates.
It can still replace tracked publisher records and writes a local report.
Protect any local changes before running it.

Calling `node schedules/run.mjs` directly with a TypeSafe key in the
environment also enables Jev. The protected schedule workflow uses its
own credentials.

## Terraform

Follow the [operator runbook](../terraform/README.md) for token permissions,
bootstrap and saved plans. The `infrastructure` profile has two scopes.
`./operator infra init` and `./operator infra output` request only the R2
backend pair. Both plan commands and apply also request the Cloudflare
token. `./operator infra show` reads the saved plan without a vault lookup.
Keep state and plan files private. Plan approval does not authorize an apply.

## Existing guests

Removing the previous launch commands does not revoke grants. Export work
first. Check global and sandbox registrations on the host and arrange
approved retirement separately. Use a new guest on a host without global
grants. Never copy credentials or saved plans into it.

## Owner email

Set the production Worker secret `REVIEW_TO` to one verified owner address with
`wrangler secret put REVIEW_TO --config worker/wrangler.toml`. Enter it at the
prompt. Keep it out of Git, local development and preview configuration.
Removing the secret stops the schedule digest, schedule update emails and visitor
feedback. The feedback form then tells visitors that their message did not send.
The `schedules.yml` publish job has `id-token: write` and requests a short-lived
GitHub identity for each notification. No email address or persistent notification
token is stored in GitHub. Cloudflare Email Service manages the sending subdomain
`review.swimfrancisco.com`. The Worker uses its native `EMAIL` binding and needs no
email API token.
