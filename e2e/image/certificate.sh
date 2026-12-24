#!/usr/bin/env bash
set -euo pipefail
cd "$1"
openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 -days 1 \
  -subj /CN=Streamarr-Test -keyout ca.key -out ca.crt
openssl req -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 -subj /CN=localhost \
  -keyout tls.key -out tls.csr
echo 'subjectAltName=DNS:localhost,IP:127.0.0.1' > extensions
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 \
  -extfile extensions -out tls.crt
# Only the two leaf files are mounted. Their private parent directory stays mode 0700.
chmod 444 tls.key tls.crt
