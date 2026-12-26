// Deterministic API stub for the browser specs: just enough of the server's auth contract to drive
// the service worker's renewal decisions. It records each playback session a page destroys because
// Playwright does not report the keepalive request a page sends while it unloads.
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'

const port = Number(process.env.STUB_PORT ?? 5198)

let mode = 'renewable'
let accessValid = false
// Set by a spec about an expired sign-in: other specs open sockets without signing in.
let signInExpired = false
let away = false
// Set by a spec: as on the server, a sign-in then leaves the Profile to choose.
let signInLeavesProfileToChoose = false
let profileSelected = true
// Set by a spec: two GraphQL requests wait here until the session ends, which then refuses them. A
// browser opens at most six connections to a server, and the sign-out needs one to end the session.
let heldRequests = null
let destroyedPlaybackSessions = []
let publicLoginLimitUsedUp = false
let received = []

const accountId = '5f0c1a52-6d3b-4c0e-9a77-2f1b8d4e6c90'
const knownClientCookie = `streamarr_known_client_${accountId}`
const csrfCookie = '__Host-XSRF-TOKEN'

const household = { __typename: 'HouseholdSummary', id: 'household-1', name: 'Dev Household' }
const profile = {
  __typename: 'SelectableProfile',
  id: 'profile-1',
  name: 'Dev',
  picture: null,
  kind: 'ADULT',
  personal: true,
  pinConfigured: false,
  locked: false,
  selected: true,
}
const me = {
  __typename: 'Me',
  accountId,
  email: 'dev@streamarr.test',
  displayName: 'Dev Admin',
  serverAdmin: true,
  scope: 'profile',
  deviceBound: false,
  householdRole: 'ADMIN',
  household,
  contextHousehold: household,
  usableHouseholds: {
    __typename: 'UsableHouseholdConnection',
    edges: [
      {
        __typename: 'UsableHouseholdEdge',
        node: { __typename: 'UsableHousehold', membership: true, household },
      },
    ],
  },
  selectableProfiles: {
    __typename: 'SelectableProfileConnection',
    edges: [{ __typename: 'SelectableProfileEdge', node: profile }],
  },
  selectedProfile: profile,
}

// Every title, and the Profile, has English audio and Forced only subtitles from the Profile. A
// season's series is series-1, the id the specs give it: another id would replace the series the
// season page shows.
const profileLanguages = {
  __typename: 'ProfileLanguagePreferences',
  audioLanguages: ['EN'],
  subtitleLanguage: null,
  subtitleMode: 'FORCED',
}
const languagePreference = {
  __typename: 'LanguagePreference',
  audioLanguages: ['EN'],
  subtitleLanguage: null,
  subtitleMode: 'FORCED',
  audioSource: 'PROFILE',
  subtitleSource: 'PROFILE',
}

function languageTabs({ id, movie, series, season }) {
  const title = (typename) => ({
    __typename: typename,
    id,
    selectedProfileState: { __typename: 'SelectedProfileState', languagePreference },
  })
  return {
    ...(movie && { movie: title('Movie') }),
    ...(series && { series: title('Series') }),
    ...(season && {
      season: { ...title('Season'), series: { ...title('Series'), id: 'series-1' } },
    }),
    me: { __typename: 'Me', languagePreferences: profileLanguages },
  }
}

// The Account manages only its own Profile, unless a spec says otherwise.
const managedProfiles = {
  me: {
    __typename: 'Me',
    managedProfiles: {
      __typename: 'ManagedProfileConnection',
      edges: [
        {
          node: {
            __typename: 'ManagedProfile',
            profile: {
              __typename: 'ProfileAdministration',
              id: profile.id,
              name: profile.name,
              personalProfile: true,
              restricted: false,
              household,
            },
          },
        },
      ],
      pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: profile.id },
    },
  },
}

// Every Profile that a page of Profile settings asks about is one that the Account manages.
function languageSettings({ profileId }) {
  return {
    me: {
      __typename: 'Me',
      selectedProfile: { __typename: 'SelectableProfile', id: profile.id },
      languagePreferences: profileLanguages,
    },
    profileAdministration: {
      __typename: 'ProfileAdministration',
      id: profileId,
      readerAuthority: 'MANAGES',
      languagePreferences: profileLanguages,
    },
  }
}

const profileDetails = {
  profileAdministration: {
    __typename: 'ProfileAdministration',
    id: profile.id,
    name: profile.name,
    pinConfigured: false,
    restricted: false,
    readerAuthority: 'MANAGES',
  },
}

// The person alone manages their own Profile, which is shared nowhere else.
const profileManagers = {
  profileManagers: {
    __typename: 'ProfileManagerConnection',
    edges: [
      {
        __typename: 'ProfileManagerEdge',
        cursor: 'first',
        orderKey: '0',
        node: {
          __typename: 'ProfileManagerDetails',
          accountId: 'account-1',
          displayName: profile.name,
          source: 'DERIVED',
          reader: true,
        },
      },
    ],
    pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: 'first' },
  },
  pendingManagerInvitationsForProfile: {
    __typename: 'ManagerInvitationConnection',
    edges: [],
    pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
  },
}

// The player reads the episode's or movie's subtitle mode, and the wider levels' for Subtitles Off.
function playerSubtitleModes({ id, movie }) {
  const title = (typename, titleId) => ({
    __typename: typename,
    id: titleId,
    selectedProfileState: { __typename: 'SelectedProfileState', languagePreference },
  })
  const me = { __typename: 'Me', languagePreferences: profileLanguages }
  if (movie) return { movie: title('Movie', id), me }
  return { episode: { ...title('Episode', id), season: title('Season', 'season-1') }, me }
}

const libraries = [
  { __typename: 'Library', id: 'movies', name: 'Movies', type: 'MOVIE' },
  { __typename: 'Library', id: 'series', name: 'TV Series', type: 'SERIES' },
]

const emptyShelf = {
  __typename: 'RecentlyAddedConnection',
  edges: [],
  pageInfo: {
    __typename: 'PageInfo',
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: null,
    endCursor: null,
  },
}

const json = (response, status, body) => {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

// Every request body is drained before responding: leaving it unread kills the keep-alive
// socket the dev proxy pools, which stalls the request the worker replays on it.
const server = createServer((request, response) => {
  request.setEncoding('utf8')
  let raw = ''
  request.on('data', (chunk) => (raw += chunk))
  request.on('end', () => route(request, response, raw))
})
server.on('error', (error) => {
  console.error(`stub server failed on port ${port}:`, error)
  process.exit(1)
})
server.on('upgrade', acceptGraphqlSocket)
server.listen(port)

const graphqlSockets = new WebSocketServer({ noServer: true })
const upgrades = []
const operations = new Map()

function cookiesOf(request) {
  const pairs = (request.headers.cookie ?? '').split('; ').map((pair) => pair.split('='))
  return new Map(pairs)
}

function record(request, pathname) {
  received.push({
    request: `${request.method} ${pathname}`,
    knownClient: cookiesOf(request).has(knownClientCookie),
  })
}

function acceptGraphqlSocket(request, socket, head) {
  if (new URL(request.url, `http://localhost:${port}`).pathname !== '/graphql') {
    socket.destroy()
    return
  }
  record(request, '/graphql')
  const refusal = handshakeRefusal()
  if (refusal) {
    socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    return
  }
  upgrades.push({
    host: request.headers.host ?? null,
    origin: request.headers.origin ?? null,
    cookie: request.headers.cookie ?? null,
  })
  graphqlSockets.handleUpgrade(request, socket, head, (client) => {
    client.on('message', (data) => answerFrame(client, JSON.parse(String(data))))
    client.on('close', () => {
      for (const [id, operation] of operations) {
        if (operation.client === client) operations.delete(id)
      }
    })
  })
}

function handshakeRefusal() {
  if (away) return '503 Service Unavailable'
  return signInExpired && !accessValid ? '401 Unauthorized' : null
}

// Like the server, closes each socket when the access token that opened it expires.
function expireSignIn() {
  signInExpired = true
  accessValid = false
  for (const client of graphqlSockets.clients) client.close(4100, 'Access token expired')
}

// Drops the sockets without a closing handshake, as a server that stops does.
function goAway() {
  away = true
  for (const client of graphqlSockets.clients) client.terminate()
}

function answerHeldRequests() {
  const answers = heldRequests ?? []
  heldRequests = null
  for (const answer of answers) answer()
}

function answerFrame(client, frame) {
  if (frame.type === 'connection_init') client.send(JSON.stringify({ type: 'connection_ack' }))
  if (frame.type === 'ping') client.send(JSON.stringify({ type: 'pong' }))
  if (frame.type === 'complete') operations.delete(frame.id)
  if (frame.type === 'subscribe') {
    const { operationName, variables } = frame.payload ?? {}
    operations.set(frame.id, { client, operationName, variables })
  }
}

function publish({ operationName, payload }) {
  for (const [id, operation] of operations) {
    if (operation.operationName === operationName) {
      operation.client.send(JSON.stringify({ type: 'next', id, payload }))
    }
  }
}

const passwordRoutes = {
  '/api/auth/login': logIn,
  '/api/auth/password-reset/redeem': redeemPasswordReset,
  '/api/auth/refresh/revoke': signOut,
}

// The CSRF cookie lives for 30 days and the known-client cookie for a year, so a browser can come
// back with only the second. The password routes, refusals included, and the status request renew
// the first or create it.
function renewCsrfCookie(request, response) {
  const csrf = cookiesOf(request).get(csrfCookie) ?? randomUUID()
  response.appendHeader(
    'Set-Cookie',
    `${csrfCookie}=${csrf}; Path=/; Max-Age=2592000; Secure; SameSite=Lax`,
  )
}

// Like the server, checks CSRF only when the request carries a Streamarr cookie.
function answerPasswordRoute(request, response, { pathname, raw }) {
  renewCsrfCookie(request, response)
  const cookies = cookiesOf(request)
  const csrf = cookies.get(csrfCookie)
  const carriesCookie = cookies.has(csrfCookie) || cookies.has(knownClientCookie)
  const echoesToken = csrf !== undefined && request.headers['x-xsrf-token'] === csrf
  if (carriesCookie && !echoesToken) {
    return json(response, 403, {
      code: 'CSRF_TOKEN_REQUIRED',
      message: 'The CSRF token is missing or invalid.',
    })
  }
  return passwordRoutes[pathname](request, response, raw)
}

// Like the server, uses cookies only in cookie mode. Otherwise the tokens travel in the bodies.
function logIn(request, response, raw) {
  const { email, password, cookieMode } = JSON.parse(raw || '{}')
  if (!email || !password) return json(response, 400, { status: 400, error: 'Bad Request' })

  const knownClient = cookieMode && cookiesOf(request).has(knownClientCookie)
  if (publicLoginLimitUsedUp && !knownClient) {
    response.setHeader('Retry-After', '900')
    return json(response, 429, {
      code: 'TOO_MANY_ATTEMPTS',
      message: 'Too many failed login attempts. Try again later.',
    })
  }
  if (!cookieMode) return json(response, 200, { accessToken: 'native', knownClientToken: 'native' })
  mode = 'renewable'
  profileSelected = !signInLeavesProfileToChoose
  rememberKnownClient(response)
  return answerWithSession(response)
}

function redeemPasswordReset(_request, response, raw) {
  endSession()
  if (!JSON.parse(raw).cookieMode) return json(response, 200, { knownClientToken: 'native' })
  rememberKnownClient(response)
  return json(response, 200, {})
}

function signOut(_request, response) {
  endSession()
  response.writeHead(204).end()
}

function rememberKnownClient(response) {
  response.appendHeader(
    'Set-Cookie',
    `${knownClientCookie}=${randomUUID()}; Path=/api/auth/login; Max-Age=31536000; Secure; HttpOnly; SameSite=Strict`,
  )
}

function answerWithSession(response) {
  accessValid = true
  return json(response, 200, {
    accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    scope: sessionScope(),
  })
}

const sessionScope = () => (profileSelected ? 'profile' : 'account')

function currentMe() {
  const edges = [
    { __typename: 'SelectableProfileEdge', node: { ...profile, selected: profileSelected } },
  ]
  return {
    ...me,
    scope: sessionScope(),
    selectableProfiles: { ...me.selectableProfiles, edges },
    selectedProfile: profileSelected ? profile : null,
  }
}

function endSession() {
  mode = 'rejected'
  accessValid = false
  answerHeldRequests()
}

let rangeResponse

function route(request, response, raw) {
  if (
    request.url === '/api/stream/test/source.mp4?ps=test&t=synthetic%2Bvalue' &&
    request.headers.range === 'bytes=1-4'
  ) {
    response.writeHead(206, { 'Content-Range': 'bytes 1-4/6', 'Content-Length': 4 })
    response.write('12')
    rangeResponse = response
    return
  }
  if (request.url === '/api/finish' && rangeResponse) {
    rangeResponse.end('34')
    rangeResponse = undefined
    response.writeHead(204).end()
    return
  }
  if (request.url === '/api/interrupt' && rangeResponse) {
    rangeResponse.destroy()
    rangeResponse = undefined
    response.writeHead(204).end()
    return
  }
  const { pathname } = new URL(request.url, `http://localhost:${port}`)

  if (request.headers['x-image-probe'] === 'echo') {
    const { host, cookie, origin } = request.headers
    response.setHeader('Set-Cookie', 'session=changed; Secure; HttpOnly')
    return json(response, 409, {
      path: request.url,
      method: request.method,
      host,
      cookie,
      origin,
      body: raw,
      proto: request.headers['x-forwarded-proto'],
      forwardedHost: request.headers['x-forwarded-host'],
    })
  }

  if (request.method === 'POST' && pathname === '/__test/mode') {
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return json(response, 400, { code: 'BAD_JSON' })
    }
    const next = body?.mode
    if (next !== 'renewable' && next !== 'rejected') {
      return json(response, 400, { code: 'BAD_MODE' })
    }
    mode = next
    accessValid = false
    signInExpired = false
    away = false
    signInLeavesProfileToChoose = false
    profileSelected = true
    answerHeldRequests()
    publicLoginLimitUsedUp = false
    received = []
    return json(response, 200, { mode })
  }
  if (request.method === 'POST' && pathname === '/__test/expire-sign-in') {
    expireSignIn()
    return json(response, 200, {})
  }
  if (request.method === 'POST' && pathname === '/__test/leave-the-profile-to-choose') {
    signInLeavesProfileToChoose = true
    return json(response, 200, {})
  }
  if (request.method === 'POST' && pathname === '/__test/go-away') {
    goAway()
    return json(response, 200, {})
  }
  if (request.method === 'POST' && pathname === '/__test/come-back') {
    away = false
    return json(response, 200, {})
  }
  if (
    request.method === 'POST' &&
    pathname === '/__test/hold-two-requests-until-the-session-ends'
  ) {
    heldRequests ??= []
    return json(response, 200, {})
  }
  if (request.method === 'GET' && pathname === '/__test/held-requests') {
    return json(response, 200, { held: heldRequests?.length ?? 0 })
  }
  if (request.method === 'POST' && pathname === '/__test/end-session') {
    endSession()
    return json(response, 200, {})
  }
  if (request.method === 'POST' && pathname === '/__test/use-up-public-login-limit') {
    publicLoginLimitUsedUp = true
    return json(response, 200, {})
  }
  if (request.method === 'GET' && pathname === '/__test/received') {
    return json(response, 200, { received })
  }
  if (request.method === 'GET' && pathname === '/__test/socket') {
    const live = [...operations.values()].map((operation) => operation.operationName)
    const subscriptions = [...operations.values()].map(({ operationName, variables }) => ({
      operationName,
      variables,
    }))
    return json(response, 200, { upgrades, live, subscriptions })
  }
  if (request.method === 'POST' && pathname === '/__test/socket/publish') {
    publish(JSON.parse(raw))
    return json(response, 200, {})
  }
  if (pathname === '/__test/destroyed-playback-sessions') {
    if (request.method === 'DELETE') destroyedPlaybackSessions = []
    return json(response, 200, { destroyedPlaybackSessions })
  }
  if (heldRequests?.length < 2 && request.method === 'POST' && pathname === '/graphql') {
    heldRequests.push(() => route(request, response, raw))
    return
  }
  record(request, pathname)
  if (away) {
    response.writeHead(503).end()
    return
  }
  if (request.method === 'POST' && pathname in passwordRoutes) {
    return answerPasswordRoute(request, response, { pathname, raw })
  }
  if (request.method === 'GET' && pathname === '/api/auth/status') {
    renewCsrfCookie(request, response)
    return json(response, 200, { setupComplete: true, devicePairingEnabled: false })
  }
  if (request.method === 'POST' && pathname === '/api/auth/refresh') {
    if (mode === 'rejected') {
      return json(response, 401, {
        code: 'INVALID_REFRESH_TOKEN',
        message: 'The refresh token is unknown or expired.',
      })
    }
    return answerWithSession(response)
  }
  if (request.method === 'POST' && pathname === '/api/auth/select-profile') {
    profileSelected = true
    return answerWithSession(response)
  }
  if (request.method === 'POST' && pathname === '/graphql') {
    if (!accessValid) {
      return json(response, 401, { code: 'EXPIRED_TOKEN', message: 'Authentication is required.' })
    }
    const { operationName, variables } = JSON.parse(raw)
    if (operationName === 'Me') return json(response, 200, { data: { me: currentMe() } })
    if (!profileSelected) {
      const extensions = { code: 'PROFILE_REQUIRED' }
      return json(response, 200, {
        errors: [{ message: 'A profile must be selected.', extensions }],
      })
    }
    if (operationName === 'DestroyPlaybackSession') {
      const { playbackSessionId } = variables.input
      destroyedPlaybackSessions.push(playbackSessionId)
      return json(response, 200, {
        data: { destroyPlaybackSession: { playbackSessionId, userErrors: [] } },
      })
    }
    if (operationName === 'Libraries') return json(response, 200, { data: { libraries } })
    if (operationName === 'ManagedProfiles') {
      return json(response, 200, { data: managedProfiles })
    }
    if (operationName === 'LanguageSettings') {
      return json(response, 200, { data: languageSettings(variables) })
    }
    if (operationName === 'ProfileDetails') {
      return json(response, 200, { data: profileDetails })
    }
    if (operationName === 'ProfileManagers') {
      return json(response, 200, { data: profileManagers })
    }
    if (operationName === 'ProfileShares') {
      return json(response, 200, {
        data: {
          profileShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
          },
        },
      })
    }
    if (operationName === 'LanguageTabs') {
      return json(response, 200, { data: languageTabs(variables) })
    }
    if (operationName === 'PlayerSubtitleModes') {
      return json(response, 200, { data: playerSubtitleModes(variables) })
    }
    if (operationName === 'PlaybackSubtitleExtraction') {
      return json(response, 200, { data: { playbackSession: null } })
    }
    // The Profile menu's counts, on every page: nothing unread and no share request pending.
    if (operationName === 'UnreadNotificationCount') {
      return json(response, 200, { data: { unreadNotificationCount: 0 } })
    }
    if (operationName === 'PendingShareRequestCount') {
      return json(response, 200, {
        data: {
          householdAdministration: {
            __typename: 'HouseholdAdministration',
            pendingShareRequestCount: 0,
          },
        },
      })
    }
    if (operationName === 'PendingShareRequests') {
      return json(response, 200, {
        data: {
          householdShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      })
    }
    if (operationName === 'Notifications') {
      return json(response, 200, {
        data: {
          notifications: {
            __typename: 'NotificationConnection',
            edges: [],
            pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
          },
        },
      })
    }
    if (operationName === 'MarkNotificationsRead') {
      return json(response, 200, {
        data: {
          markNotificationsRead: {
            __typename: 'MarkNotificationsReadPayload',
            unreadNotificationCount: 0,
            userErrors: [],
          },
        },
      })
    }
    if (operationName === 'Home') {
      return json(response, 200, {
        data: {
          continueWatching: { edges: [] },
          libraries: libraries.map((library) => ({ ...library, recentlyAdded: emptyShelf })),
        },
      })
    }
    return json(response, 200, {
      errors: [{ message: `Unhandled test operation: ${operationName}` }],
    })
  }
  json(response, 404, { code: 'NOT_FOUND', message: pathname })
}
