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

Serve the contents of `dist/` over HTTPS. Return `index.html` for app routes such as
`/login` and `/link`. Proxy `/api` and `/graphql` on the same origin, including WebSocket
upgrades on `/graphql`.

The build writes the [ADR 0068](https://github.com/streamarr/streamarr-adr/blob/main/adr/0068-each-client-carries-session-tokens-the-way-it-can-protect-them.adoc)
Content Security Policy to `dist/_headers`. If your host does not read `_headers`, configure
the host or reverse proxy to send the file's `Content-Security-Policy` header on every web
response, including fallback routes and worker scripts. Check the response headers on
`/link` and `/sw.js` after deploying. The HTML also enforces the page policy on its own.
Only the response header can prevent other pages from framing the app and set the policy
inside workers served as separate files. Update the header with every release. Browsers
apply both policies, so an older header can still block a resource the new HTML allows.

For example, with [Caddy](https://caddyserver.com/docs/caddyfile/patterns), set
`STREAMARR_CSP` to the value after `Content-Security-Policy:` in the current build’s
`_headers` file and reload Caddy when you deploy. The reverse proxy handles the
[WebSocket upgrade](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming).

```caddyfile
streamarr.example.com {
    @api path /api /api/* /graphql
    handle @api {
        reverse_proxy localhost:8080
    }
    handle {
        root * /srv/streamarr/dist
        header Content-Security-Policy "{$STREAMARR_CSP}"
        try_files {path} /index.html
        file_server
    }
}
```

The policy allows inline CSS for Mantine and WebAssembly for subtitles. It blocks inline
JavaScript. Vite's development server keeps hot reload separate from the production policy.
Run `npx playwright test -c e2e/playwright.production.config.ts` to check the built app
with the header in Vite preview and the HTML fallback on its own.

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
