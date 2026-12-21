#!/usr/bin/env bash
set -euo pipefail
web=$(<web.digest)
server=$(<server.digest)
revision=$(<server.revision)
[[ $web =~ ^sha256:[0-9a-f]{64}$ && $server =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ && $revision =~ ^[0-9a-f]{40}$ ]] || exit 1
cat <<JSON
{
  "webRevision": "$GITHUB_SHA",
  "serverRevision": "$revision",
  "webImage": "ghcr.io/streamarr/streamarr-web@$web",
  "serverManifest": "$server"
}
JSON
