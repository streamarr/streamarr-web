<p align="center">

<br />

<img src="./docs/assets/streamarr-logo.svg" width="425" alt="Streamarr logo">

<br />
<br />
<br />

<a href="LICENSE">
<img alt="GPL 3.0 License" src="https://img.shields.io/badge/license-GPL--3.0-orange.svg"/>
</a>

<a href="https://github.com/streamarr/streamarr-server/commit/0d33b22cf3dbb7efef179d48c1d9163698a5062e">
<img alt="Streamarr since 2022" src="https://img.shields.io/badge/since-2022-blue"/>
</a>

<a href="https://sonarcloud.io/summary/new_code?id=streamarr_streamarr-web">
<img alt="Code Coverage" src="https://sonarcloud.io/api/project_badges/measure?project=streamarr_streamarr-web&metric=coverage"/>
</a>

<a href="https://sonarcloud.io/summary/new_code?id=streamarr_streamarr-web">
<img alt="Security Rating" src="https://sonarcloud.io/api/project_badges/measure?project=streamarr_streamarr-web&metric=security_rating"/>
</a>

</p>

# streamarr-web

Browser client for [streamarr-server](https://github.com/streamarr/streamarr-server): a CSR-only React SPA (no SSR).
Authentication and session security follow server ADRs 0015/0016 — `httpOnly` cookies plus a
service worker that owns silent token renewal.

Server admins can manage libraries through **Profile menu → Server settings**.

## Live updates

Library and Home screens apply subscription payloads from the shared WebSocket. Library
insertions within the loaded range grow the list; removals shrink it without replacement reads.
The Library consumer stays active through detail navigation. Leaving it releases only that
Library connection, preserving Home's cached shelves.

Reconnect, online return, tab visibility return, and incomplete payloads trigger shared query
recovery. Recovery restores pagination boundaries from the fresh result. Temporary outages keep
established content usable; access refusals hide it until a successful retry. A terminal Library
subscription refusal displays the server's message and requires explicit Retry or a new selection.
Normal completion marks the Library unavailable.

Web and Apple treat each Library item's card data and list membership as one update. If that
payload has field errors, both preserve the existing card and membership until shared recovery
succeeds, even when its position is usable. This avoids normalizing failure-null fields or inserting
an incomplete card; it deliberately delays a usable move or removal. Watch-state batches still
apply their other usable items. This is the clients' documented exception to applying every usable
field immediately.

Home's Continue Watching preview stays capped at 12. Removal leaves a shorter shelf without a
backfill read, as proposed in [ADR 0046](https://github.com/streamarr/streamarr-adr/pull/57).
Successful watched/unwatched actions retain their explicit detail reread; refused actions do not.
The delivery and recovery contract is [ADR 0042](https://github.com/streamarr/streamarr-adr/blob/main/adr/0042-graphql-subscriptions-run-over-websocket-until-token-expiry.adoc).

## Serve the web app

For a published web release, download `images.json` from its
[release assets](https://github.com/streamarr/streamarr-web/releases). The version tag selects
a release. Deploy the digest in the record so an update or rollback selects the exact files,
Caddy configuration and Content Security Policy tested together. Docker verifies the digest on pull.

```sh
gh release download "$VERSION" -R streamarr/streamarr-web -p images.json
WEB_IMAGE=$(jq -er .webImage images.json)
docker pull "$WEB_IMAGE"
docker image inspect "$WEB_IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'
jq -r '.webRevision, .serverRevision' images.json
```

Check the revision label against `webRevision` and check API compatibility with `serverRevision`.
The release targets Linux amd64. It requires no Node installation on the host.
Keep the previous record. Replace the container with the next digest to update or the previous
digest to roll back. Reload open tabs if a previous page still needs a removed chunk.

### HTTPS with Caddy

Use a private Docker network shared with the server. Set `STREAMARR_BASE_URL` on the server
to the public HTTPS origin, including any nonstandard port. Leave off the default port 443.
The certificate must cover the public host and chain to a CA your clients trust. Mount the PEM
chain and matching unencrypted key read-only, readable by UID or GID 1000. Restart after rotation.

```sh
docker run --rm --network streamarr --read-only --cap-drop ALL \
  --security-opt no-new-privileges -p 443:8443 \
  -v "$PWD/fullchain.pem:/tls/tls.crt:ro" -v "$PWD/key.pem:/tls/tls.key:ro" \
  -e API_UPSTREAM=streamarr-server:8080 "$WEB_IMAGE"
```

Caddy defaults to HTTPS over TCP on 8443 (HTTP/1.1 and HTTP/2) and the upstream above.
It forwards `/api` and descendants,
`/graphql` (HTTP and WebSocket), `/.well-known/jwks.json` and `/actuator/health` and descendants.
Other management endpoints stay private. Check `/link`, `/sw.js` and `/renewal-worker.js` for
the full `Content-Security-Policy` header. The image generates it from the build's `dist/_headers`.
Keep the HTTP policy and the embedded page policy together. A second proxy policy can block
resources the app requires.

### Terminate TLS before Caddy

- Use `WEB_MODE=http` for a private proxy listener on 8080. Omit the certificate mounts and
  forward only from a trusted HTTPS proxy. Preserve Host (including the public port), Origin,
  cookies, requests and WebSocket upgrades. Caddy sends the public scheme as HTTPS. Keep this
  private port off the public network.
- Use `WEB_MODE=static` on 8080 behind Istio. No upstream or certificate is needed. Route the
  public server paths listed above directly to the server instances, preserving playback
  affinity by `ps`. Caddy rejects the four server namespaces in this mode.

Keep request URLs, queries and cookies out of gateway logs. Caddy access logging is off.
The image excludes HTTP request logs and reverse proxy logs, including warnings for interrupted
streams. Run as 1000:1000, drop every capability,
use the runtime default seccomp profile and disallow privilege escalation.

### Test a deployment or prepare a release

Use a clean checkout at `webRevision` on Linux with Node 24, OpenSSL, Chromium and NSS tools
(`libnss3-tools` on Ubuntu). Use a **disposable, empty** deployment. The suite creates its first
ServerAdmin, adds one Library and pairs a synthetic device. Discard the database afterwards.
Set `AUTH_ACCESS_TOKEN_TTL=45s` for the test so the normal worker renews during the run. Supply
an empty, readable directory under the server's media root on all instances. Use the same
public origin as `STREAMARR_BASE_URL` and a matching test certificate. The runner trusts the PEM
CA in a temporary browser profile and in Node. It starts neither Vite nor the API stub.

```sh
nvm use
npm ci --ignore-scripts
npm run build
npx playwright install --with-deps chromium
DEPLOYMENT_ORIGIN=https://streamarr.example.test \
  NODE_EXTRA_CA_CERTS="$PWD/test-ca.pem" DEPLOYMENT_LIBRARY=/media/test \
  bash e2e/image/deployment.sh
```

For a local image, use the same build and run the following from the repository root.
The container checks require Docker. They create temporary certificates and use loopback ports.

```sh
export WEB_IMAGE=streamarr-web:local
docker build --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" -t "$WEB_IMAGE" .
bash e2e/image/check.sh
```

The [image checks](.github/actions/check-image/action.yml) also build the pinned server with
Java 25 and run `bash e2e/image/check-server.sh` with `WEB_IMAGE` and `SERVER_IMAGE`.
`serverManifest` identifies the test server's OCI manifest in the Docker export.
The web project does not distribute that server image.

To publish, the repository must allow Actions to write its GHCR package and release assets.
Publish a stable release directly with a new Docker-compatible tag. The
[publication workflow](.github/workflows/release.yml) listens only for a published release
and skips drafts and prereleases. Use a fresh release for a stable image after a prerelease.
The workflow tests the tagged build before uploading that same archive to GHCR and attaching
`images.json` to the release. After the first publication, verify the package is public and
the digest can be pulled without signing in.

## Development

Requires the server running on :8080 (`docker compose up -d && ./mvnw spring-boot:run`).

```
npm install
npm run dev    # Vite dev server; proxies /graphql and /api to :8080
npm test       # vitest
npm run test:coverage # critical session-renewal coverage (95% minimum gate)
npm run lint   # ESLint
npm run format # Prettier; format:check is the CI gate
npm run build  # production bundle
```

### Pointing at a server elsewhere

The dev proxy defaults to `localhost:8080`. To develop against a server on another
machine — a home box running the packaged image, say — override the target:

```
STREAMARR_API_TARGET=http://10.0.0.5:8080 npm run dev
```

### Safari

Auth cookies are `Secure`, and Safari refuses to store or send those over plain HTTP
even on localhost, so cookie-mode login silently leaves every later request
unauthenticated. Chrome and Firefox treat localhost as a trustworthy origin and work
as-is. To develop in Safari, run the server with `AUTH_COOKIES_ALLOW_INSECURE=true`
under a `dev` or `test` profile.

## SonarCloud analysis

CI analyzes `main` and pull requests from this repository after `npm run test:coverage`, using
the LCOV report that run writes. A missing token, failed analysis, or failed quality gate fails
the `build` check. Fork and Dependabot pull requests run the build without SonarCloud
credentials; their code is analyzed after it reaches `main`.

The project is `streamarr_streamarr-web` in the `streamarr` organization, under the same
"Streamarr Default Gate" as the server and the transcode worker. Select GitHub Actions analysis
in SonarCloud (Automatic Analysis cannot import coverage and conflicts with CI analysis) and
grant this repository access to the organization's `ORG_SONAR_TOKEN` Actions secret. Project
settings live in `sonar-project.properties`. Never put the token in a command argument, source
file, or log.
