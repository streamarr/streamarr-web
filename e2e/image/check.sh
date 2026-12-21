#!/usr/bin/env bash
set -euo pipefail
: "${WEB_IMAGE:?Set the local web image}"
TEST_TLS=$(mktemp -d)
export TEST_TLS
trap 'rm -rf "$TEST_TLS"' EXIT
bash e2e/image/certificate.sh "$TEST_TLS"
export NODE_EXTRA_CA_CERTS=$TEST_TLS/ca.crt
node --test --test-concurrency=1 e2e/image/*.test.mjs
