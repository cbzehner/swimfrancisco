#!/usr/bin/env bash
# Only run from a reviewed checkout on the operator Mac.
set +x
set -eu
umask 077
if [[ $(uname -s) != Darwin ]]; then
  echo 'Run this task on the operator Mac.' >&2
  exit 1
fi

unset OP_SERVICE_ACCOUNT_TOKEN OP_CONNECT_HOST OP_CONNECT_TOKEN
unset SECRETSPEC_FILE SECRETSPEC_PROVIDER SECRETSPEC_SCOPE
unset CODEX_API_KEY ANTHROPIC_API_KEY CLOUDFLARE_BROWSER_API_TOKEN
unset TYPESAFE_API_KEY CLOUDFLARE_API_TOKEN AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN

task=$1
shift
if [[ $task == jev ]]; then
  # Expand the key check only in the SecretSpec child.
  # shellcheck disable=SC2016
  exec secretspec run --profile jev --reason "Check Swim Francisco closures with Jev" -- bash -c '
    set +x
    : "${TYPESAFE_API_KEY:?Missing Jev key}"
    exec node schedules/run.mjs "$@"
  ' jev "$@"
fi

usage() {
  echo 'Use just infra init, output, plan -out=NAME.tfplan or apply NAME.tfplan.' >&2
  exit 2
}

[[ $task == infra ]] || usage
case "${1:-}" in
  init|output) [[ $# == 1 ]] || usage; scope=backend ;;
  plan) [[ ${2:-} =~ ^-out=[a-zA-Z0-9_][a-zA-Z0-9_-]*\.tfplan$ ]] || usage
    for arg in "${@:3}"; do [[ $arg == -target=* ]] || usage; done
    scope=infrastructure ;;
  apply) [[ $# == 2 && $2 =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*\.tfplan$ ]] || usage
    scope=infrastructure ;;
  *) usage ;;
esac
unset TF_LOG TF_LOG_PATH TF_LOG_CORE TF_LOG_PROVIDER TF_CLI_ARGS TF_CLI_ARGS_plan TF_CLI_ARGS_apply TF_CLI_ARGS_init TF_CLI_ARGS_output
export TF_INPUT=0
# Expand credential checks only in the SecretSpec child.
# shellcheck disable=SC2016
exec secretspec run --profile infrastructure --scope "$scope" --reason "Swim Francisco Terraform $1" -- bash -c '
  set +x
  : "${AWS_ACCESS_KEY_ID:?Missing R2 access key}" "${AWS_SECRET_ACCESS_KEY:?Missing R2 secret key}"
  case "$1" in
    plan|apply) : "${CLOUDFLARE_API_TOKEN:?Missing Cloudflare token}" ;;
  esac
  exec terraform -chdir=terraform "$@"
' infra "$@"
