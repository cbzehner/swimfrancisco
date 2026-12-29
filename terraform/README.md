# Swim Francisco Terraform

Manages the Cloudflare infrastructure around the `swimfrancisco` Worker:
KV namespaces, the `www` CNAME + redirect, and the apex→Worker custom-domain
binding. State lives in a Cloudflare R2 bucket (`swimfrancisco-tfstate`).

## One-time bootstrap

1. **Create the R2 state bucket.** Dashboard → R2 → Create bucket:
   `swimfrancisco-tfstate`, automatic location, no public access.
2. **Create an R2 API token** scoped to that bucket, permissions "Object
   Read & Write". Store `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the SecretSpec
   `infrastructure` profile; see [Task credentials](../docs/secrets.md).
3. **Create a Cloudflare API token** with:
   - Account: `Workers Scripts:Edit`, `Workers KV Storage:Edit`,
     `Workers Routes:Edit`, `Account Settings:Read`
   - Zone: `DNS:Edit`, `Single Redirect:Edit`, `Zone:Read`, scoped to
     `swimfrancisco.com`

   Store it as `CLOUDFLARE_API_TOKEN` in that same profile.
4. **Use the operator Mac.** Follow [Task credentials](../docs/secrets.md).
   Work from the reviewed repository root. Run `terraform version` for a
   credential-free tool check. Never forward signing keys to a sandbox.

## Saved plans

Run `./operator infra plan` to create `terraform/changes.tfplan`.
The operator refuses to replace an existing file. Review the plan privately
with `./operator infra show`. Keep the plan and its output out of Git,
logs and agent workspaces. Do not change the file after review.

Obtain approval for that exact plan before running `./operator infra apply`.
Terraform applies it without another prompt. Treat the plan as spent after
any apply attempt. If interrupted, check remote state before planning again.
Once you no longer need the file for recovery, remove it from the operator
Mac before creating another plan. Review and approve each new plan.

## First apply (two phases)

`cloudflare_workers_custom_domain.apex` requires the Worker script to exist
before it can bind the apex. The Worker is created by the first Workers
Builds deploy (dashboard-connected to the GitHub repo). Apply in two phases:

1. Run `./operator infra init` and `./operator infra bootstrap-plan`.
   Run `./operator infra show` and verify the plan targets only the two KV
   namespaces, the www DNS record and the redirect. Follow the
   [saved plan procedure](#saved-plans) to apply it after approval.
2. Run `./operator infra output`. Paste the KV IDs into `worker/wrangler.toml`.
   Commit and obtain release approval before pushing to main. That push
   triggers the first Workers Builds deploy.
3. After the Worker deploys, retire the bootstrap plan and follow the
   [saved plan procedure](#saved-plans) to attach the apex. Stop if the
   plan proposes other changes.

## Outputs

- `kv_namespace_id` — production KV binding id for `worker/wrangler.toml`.
- `kv_preview_namespace_id` — preview KV binding id for
  `worker/wrangler.toml` (used by `wrangler dev`).

## Not managed here

- **Workers Builds project + git integration.** The Cloudflare provider does
  not yet expose Workers Builds git source (see
  [cloudflare/terraform-provider-cloudflare#6924]). Created once in the
  dashboard; see `docs/deploy.md` for the field values.
- **Worker code, cron triggers.** `wrangler deploy` and
  `wrangler triggers deploy` own these.

[cloudflare/terraform-provider-cloudflare#6924]: https://github.com/cloudflare/terraform-provider-cloudflare/issues/6924
