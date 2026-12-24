#!/usr/bin/env bash
set -euo pipefail
: "${WEB_IMAGE:?Set the local web image}" "${SERVER_IMAGE:?Set the pinned server image}"
TEST_TLS=$(mktemp -d)
export TEST_TLS
trap 'rm -rf "$TEST_TLS"' EXIT
bash e2e/image/certificate.sh "$TEST_TLS"
export NODE_EXTRA_CA_CERTS=$TEST_TLS/ca.crt
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 \
  | openssl pkcs8 -topk8 -nocrypt -outform DER | openssl base64 -A > "$TEST_TLS/AUTH_TOKEN_SIGNING_KEY"
chmod 444 "$TEST_TLS/AUTH_TOKEN_SIGNING_KEY"
node --test e2e/image/server.mjs
