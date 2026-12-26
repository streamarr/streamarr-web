<p align="center">

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/streamarr-lockup-on-dark.svg">
  <img src="./docs/assets/streamarr-lockup-on-light.svg" width="425" alt="Streamarr logo">
</picture>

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

Home follows the Recently added shelf of each movie and TV Library with two operations: its changes
and its deletions. They stay open while a title is open, and any other page ends them. Every
signed-in page runs three more operations, and up to three others: one for the count of unread
Notifications, one for the count of pending share requests while a Household administrator watches in
their own Household, and one for a server administrator. So a server with N of these Libraries needs
`2N + 3` to `2N + 6` operations on the one WebSocket.

The server allows 32 operations by default, which is enough for 13 Libraries. Past that it refuses
the last shelves. They stay on Home, but each is only as recent as Home's last read. Every visit,
return to the browser tab and reconnect reads Home again, and follows a waiting shelf once there is
room. For more Libraries, raise `GRAPHQL_SUBSCRIPTION_MAX_OPERATIONS_PER_CONNECTION` on the server.

Each of these shelves opens with its 18 newest titles and grows with every arrival. When Home reads
again, it reads a grown shelf in pages of at most 100 until it reaches the last title on screen. So
the shelf gets shorter only when the server has fewer titles. The shelf keeps its cards until the
last of these pages comes, then changes in one step. The rest of Home does not wait for it.

Home's Continue Watching preview stays capped at 12. Removal leaves a shorter shelf without a
backfill read, as proposed in [ADR 0046](https://github.com/streamarr/streamarr-adr/pull/57).
Successful watched/unwatched actions retain their explicit detail reread; refused actions do not.
The delivery and recovery contract is [ADR 0042](https://github.com/streamarr/streamarr-adr/blob/main/adr/0042-graphql-subscriptions-run-over-websocket-until-token-expiry.adoc).

## Serve the web app

Select a published web release in [GitHub Releases](https://github.com/streamarr/streamarr-web/releases)
and set `VERSION` to its Git tag, including the leading `v`. Download its `images.json` in a
fresh directory. The Docker Hub repository is `streamarr/streamarr-web`. A Git tag
`vX.Y.Z` maps to image tag `X.Y.Z`. Deploy the recorded index digest so the client, Caddy
configuration and policy change together. Docker verifies the digest on pull.

```sh
gh release download "$VERSION" -R streamarr/streamarr-web -p images.json
WEB_IMAGE=$(jq -er '.webImage | select(test("^streamarr/streamarr-web@sha256:[0-9a-f]{64}$"))' images.json)
docker pull "$WEB_IMAGE"
docker image inspect "$WEB_IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'
jq -r '.webRevision, .serverRevision' images.json
```

Check the revision label against `webRevision` and check API compatibility with `serverRevision`.
The index contains native Linux amd64 and arm64 images. The host needs no Node installation.
Use the same `webImage` for Compose and Kubernetes. Keep snapshot, preview and moving
`latest` tags out of deployment pins.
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
The container checks require Docker, jq, tar, sha256sum and awk. They create temporary certificates
and use loopback ports.

```sh
export WEB_IMAGE=streamarr-web:local
docker build --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" -t "$WEB_IMAGE" .
bash e2e/image/check.sh
```

The stub-backed Caddy Chromium suite runs once with no retries. Each failed case keeps a
trace under `e2e/test-results/caddy/`. Open one locally with
`npx playwright show-trace e2e/test-results/caddy/<case>/trace.zip` after replacing `<case>`
with the failing test directory. The next Caddy run clears that directory. Native and preview
image jobs upload only those trace ZIPs as `caddy-traces-<arch>-<attempt>` for three days.
This step runs before the pinned server starts. The separate HTTPS deployment suite disables
tracing because it handles authentication and pairing. Keep its output private.

The [image checks](.github/actions/check-image/action.yml) also build the pinned server with
Java 25 and run `bash e2e/image/check-server.sh` with `WEB_IMAGE` and `SERVER_IMAGE`.
The image action uses `timeout` to bound the pinned Maven bootstrap at 90 seconds. A failure reports
the exit code, identifies a timeout at 124 and stops the build. The diagnostic filter
allows HTTP status codes and DNS or TLS error categories. Raw wrapper output stays private.
The required CI build includes both architectures. Each `web-compatibility-<arch>` artifact
records the web revision, tested archive checksum, pinned server revision and that platform's
test server manifest. The release record uses the amd64 manifest for `serverManifest`.
The test server stays local to the build.

### Maintainer setup and publication

- Install the organization release GitHub App on `streamarr/streamarr-web` with write access
  to contents, issues and pull requests. Keep branch rules in force, including an up-to-date
  release PR and the required `build` check. Grant the repository access to
  `ORG_STREAMARR_RELEASE_CLIENT_ID` and `ORG_STREAMARR_RELEASE_PRIVATE_KEY`.
- Ensure the public `streamarr/streamarr-web` Docker Hub repository is readable
  anonymously. A repository-level 404 blocks publication, even on the first release. Configure
  `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` for publishing and preview tag cleanup.
  Allow Actions to attach release assets and to react and comment on preview requests.
  CI also uses `ORG_SONAR_TOKEN` and `STREAMARR_UX_TOKEN`. Never commit secret values.
- [Release Please](.github/workflows/release-please.yml) maintains one Node release PR on
  `main`. The initial version is `0.1.0`. The starting manifest value `0.0.0` means no
  previous release. The first changelog starts after the last pre-CSP commit on main,
  `b9b1ffe076b132a2c4bd346bbb891519018eb127`. Add earlier milestones to the draft by hand
  if useful. Subsequent versions follow commit history. Review the package and lockfile
  versions and generated changelog, then squash-merge the current release PR after checks pass.
- Release Please creates a tag and **draft** release. Curate the draft notes, then publish
  the stable release. Only `release.released` and an explicit retry start the
  [stable publisher](.github/workflows/release.yml). Shared validation checks the published
  stable tag, its revision on `main` and the package version. Both native builds run the image
  and pinned-server tests. Isolated jobs load the verified archives, publish their immutable
  receipts through [streamarr-workflows](https://github.com/streamarr/streamarr-workflows)
  and attach `images.json`. Only the index digest crosses the publication job boundary.
  The record job constructs `streamarr/streamarr-web@sha256:…` and checks the full image,
  revision and version against `image.json` from this run's `published-image-<revision>`
  artifact. Only the current stable release moves `latest`.
- If Release Please creates the tag without its draft, confirm the tag resolves to the
  merged release PR. Create a draft for that existing tag using the approved changelog,
  rerun Release Please to adopt it, and curate the notes before publication.
- After the first release, verify the recorded digest pulls anonymously on both platforms.
  Keep the publisher as the only writer of stable tags. A release and its retries share
  one queue. The preflight checks the GitHub assets, the
  [public repository](https://docs.docker.com/reference/api/hub/latest/operations/GetRepository/)
  and the [exact version tag](https://docs.docker.com/reference/api/hub/latest/operations/headV2NamespacesByNamespaceRepositoriesByRepositoryTagsByTag/).
  Publication requires a readable repository, HTTP 404 for that tag and no `images.json`.

Successful `main` pushes publish `sha-<full commit>` and a moving snapshot. With manifest
`0.0.0` the snapshot uses the configured initial version (`0.1.0-SNAPSHOT`). After the
release PR records `0.1.0`, it uses `0.1.1-SNAPSHOT`. This next-patch label leaves the
package unchanged. Release Please chooses the next stable version. Tags and drafts alone
never publish stable images.

### Recover a failed release

- **No stable tag or record exists.** Resolve any access or service failure first. Start
  a fresh **Release Publisher** run from `main` with the same published `vX.Y.Z` tag.
  It validates the release again and tests both platforms before publication.
- **The index succeeded and only the attachment failed.** Check that the original run's
  `published-image-<revision>` and both `web-compatibility-<arch>` artifacts still exist.
  Verify the version tag still points to the recorded index. If a failed upload left a
  [zero-byte asset in the `starter` state](https://docs.github.com/en/rest/releases/assets#upload-a-release-asset),
  a maintainer can delete that incomplete `images.json` after checking both its size and
  state. Leave any completed or nonempty asset untouched. When `images.json` is absent,
  [rerun only the original `record` job](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs#re-running-a-specific-job-in-a-workflow)
  with `gh run rerun --repo streamarr/streamarr-web --job RECORD_JOB_ID` within GitHub's
  rerun window. That job uses the original validation and publication outputs, compares the
  index receipt and both server receipts, and uploads without replacement. It has no build
  steps or Docker Hub credentials. Do not choose **Re-run all jobs**. Its preflight
  will reject the existing tag and the resulting attempt may lack the earlier outputs
  needed for recovery. A skipped publisher or record fails the final `complete` check.
- **A tag exists and publication is incomplete or uncertain.** Do not rerun the publisher
  or move the version or `latest`. Inspect the original evidence. If the attachment
  already exists, compare all four fields. Stop on conflicts, missing or expired evidence,
  an incomplete index job or any uncertainty about which bytes shipped. Document the
  incomplete release and cut a new version.

### Preview a pull request

An owner, member or collaborator with write access or higher can comment exactly
`/deploy-preview` on an open pull request from this repository. A shared read-only job
checks the command, permission and source repository, then returns the full head SHA.
Forks and read-only commenters cannot start a build.

The Linux amd64 runner checks out the approved SHA under `web` and the default branch's
image action at the event revision under `trusted`. It builds and tests the PR code and
its pinned server with read-only repository access and no Docker Hub credentials.
Preview and release image jobs use no Actions caches, including automatic npm caching.
The build runs code supplied by repository writers on a disposable runner. Review the
head before requesting a preview. A revision label records which head was built and
cannot establish that the code is trustworthy.

The shared publisher loads the archive without checking out PR code. It rechecks the
open PR and its head against the image's revision label before publishing only
`streamarr/streamarr-web:pr-<number>`, then posts the pull command. If the head moved,
request a new preview. Retry the entire run because the archive's image name includes
the run attempt. Closing a same-repository PR removes its preview tag. Cleanup skips
fork closures and needs a Docker Hub token with deletion rights.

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
