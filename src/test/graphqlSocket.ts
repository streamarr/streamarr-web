import { ws, type WebSocketHandlerConnection } from 'msw'
import { server } from './server'

/** The socket URL the app derives from the jsdom origin. */
export const GRAPHQL_SOCKET_URL = 'wss://streamarr.test/graphql'

/** How long a test waits for a reconnect. A closed socket waits up to a second before it tries. */
export const SOCKET_RECONNECT_DEADLINE_MS = 3_000

// The server's default. It refuses the next operation without closing the connection.
const MAX_OPERATIONS_PER_CONNECTION = 32

type SocketClient = WebSocketHandlerConnection['client']
type PayloadError = { message: string; path?: readonly (string | number)[]; extensions?: object }
type Payload = { data: unknown; errors?: PayloadError[] } | { errors: PayloadError[] }

interface Operation {
  client: SocketClient
  operationName: string
  variables: unknown
}

const graphqlSocket = ws.link(GRAPHQL_SOCKET_URL)

/**
 * Plays the server's half of graphql-transport-ws for one test. A test publishes to the live
 * operations of a name, or of that name with `variables`. `documents` and `variables` hold what a
 * name last subscribed with, and `refused` the operations past the limit of a connection.
 */
export function serveGraphqlSocket() {
  const operations = new Map<string, Operation>()
  const clients = new Set<SocketClient>()
  let accessExpired = false
  const state = {
    /** Every connection that the page tried to open. */
    connections: 0,
    subscribes: [] as string[],
    refused: [] as string[],
    documents: new Map<string, string>(),
    variables: new Map<string, unknown>(),
  }

  const send = (client: SocketClient, frame: object) => client.send(JSON.stringify(frame))
  const live = (operationName: string, variables?: object) =>
    [...operations].filter(
      ([, operation]) =>
        operation.operationName === operationName &&
        (!variables || JSON.stringify(operation.variables) === JSON.stringify(variables)),
    )
  const operationsOf = (client: SocketClient) =>
    [...operations].filter(([, operation]) => operation.client === client)
  const forget = (client: SocketClient) => {
    clients.delete(client)
    for (const [id] of operationsOf(client)) operations.delete(id)
  }

  server.use(
    graphqlSocket.addEventListener('connection', ({ client }) => {
      state.connections++
      if (accessExpired) {
        client.close(4100, 'Access token expired')
        return
      }
      clients.add(client)
      client.addEventListener('close', () => forget(client))
      client.addEventListener('message', ({ data }) => {
        // graphql-ws sends every frame as text.
        if (typeof data !== 'string') return
        const frame = JSON.parse(data) as {
          type: string
          id?: string
          payload?: { operationName?: string; query?: string; variables?: unknown }
        }
        if (frame.type === 'connection_init') send(client, { type: 'connection_ack' })
        if (frame.type === 'ping') send(client, { type: 'pong' })
        if (frame.type === 'complete') operations.delete(frame.id!)
        if (frame.type === 'subscribe') {
          const operationName = frame.payload?.operationName ?? ''
          if (operationsOf(client).length >= MAX_OPERATIONS_PER_CONNECTION) {
            state.refused.push(operationName)
            const errors = [{ message: 'Too many.', extensions: { code: 'TOO_MANY_OPERATIONS' } }]
            send(client, { type: 'next', id: frame.id, payload: { errors } })
            send(client, { type: 'complete', id: frame.id })
            return
          }
          operations.set(frame.id!, { client, operationName, variables: frame.payload?.variables })
          state.subscribes.push(operationName)
          state.documents.set(operationName, frame.payload?.query ?? '')
          state.variables.set(operationName, frame.payload?.variables)
        }
      })
    }),
  )

  const closeAll = (code: number, reason = '') => {
    for (const client of [...clients]) {
      client.close(code, reason)
      // The close event arrives a microtask later, and a wait that began before it would still
      // find the closed socket's operations live.
      forget(client)
    }
  }

  return {
    state,
    liveOperations: () => [...operations.values()].map(({ operationName }) => operationName),
    isLive: (operationName: string, variables?: object) =>
      live(operationName, variables).length > 0,
    publish(operationName: string, payload: Payload, variables?: object) {
      for (const [id, { client }] of live(operationName, variables))
        send(client, { type: 'next', id, payload })
    },
    reject(operationName: string, error: PayloadError, variables?: object) {
      for (const [id, { client }] of live(operationName, variables)) {
        operations.delete(id)
        send(client, { type: 'error', id, payload: [error] })
      }
    },
    complete(operationName: string, variables?: object) {
      for (const [id, { client }] of live(operationName, variables)) {
        operations.delete(id)
        send(client, { type: 'complete', id })
      }
    },
    closeAll,
    /** Closes every socket as the access token expires, and gets no later one as far as an ack. */
    expireAccess() {
      accessExpired = true
      closeAll(4100, 'Access token expired')
    },
    /** Accepts sockets again, as after a sign-in. */
    renewAccess() {
      accessExpired = false
    },
    openSockets: () => clients.size,
  }
}
