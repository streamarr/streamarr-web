#!/usr/bin/env bash
set -euo pipefail
: "${DEPLOYMENT_ORIGIN:?Supply a disposable HTTPS origin with an empty database}"
: "${NODE_EXTRA_CA_CERTS:?Supply the PEM test CA}"
export PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}
home=$(mktemp -d)
export HOME=$home
trap 'rm -rf "$home"' EXIT
for db in "$HOME/.pki/nssdb" "$HOME/.local/share/pki/nssdb"; do
  mkdir -p "$db"
  certutil -N -d "sql:$db" --empty-password
  certutil -A -d "sql:$db" -n Streamarr -t 'C,,' -i "$NODE_EXTRA_CA_CERTS"
done
node_modules/.bin/playwright test -c e2e/playwright.deployment.config.ts
