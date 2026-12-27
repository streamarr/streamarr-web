import { act, waitFor } from '@testing-library/react'
import { HttpResponse, type GraphQLQuery, type GraphQLResponseBody } from 'msw'
import { expect } from 'vitest'
import { deferred } from './deferred'
import { operationNameOf } from './operationNames'
import { server } from './server'

/** The server's answer to a read that needs a selected Profile, while the session has none. */
export const PROFILE_REQUIRED = {
  errors: [
    {
      message: 'A profile must be selected for this operation.',
      extensions: { code: 'PROFILE_REQUIRED' },
    },
  ],
}

/** The server's answer to an id it cannot parse, reported on the query's `rootField`. */
export function invalidIdResponse(rootField: string) {
  return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({
    errors: [
      {
        message: 'Invalid ID format: abc',
        path: [rootField],
        extensions: { errorType: 'BAD_REQUEST', code: 'INVALID_INPUT' },
      },
    ],
    data: null,
  })
}

/** A resolver that fails the first request without a code and answers `data` after that. */
export function failsOnceThen(data: GraphQLQuery) {
  const handler = {
    calls: 0,
    resolver: () => {
      handler.calls += 1
      return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>(
        handler.calls === 1 ? { errors: [{ message: 'boom' }] } : { data },
      )
    },
  }
  return handler
}

/**
 * A resolver that answers `first` at once, then holds every later request until `release` and
 * answers it with `next`, so a test can look at the screen while a read is in flight.
 */
export function answersThenHolds(first: GraphQLQuery, next: GraphQLQuery) {
  const later = deferred()
  const handler = {
    calls: 0,
    release: later.resolve,
    resolver: async () => {
      handler.calls += 1
      if (handler.calls === 1) {
        return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({ data: first })
      }
      await later.promise
      return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({ data: next })
    },
  }
  return handler
}

/** Brings the browser back online, which reads every active query again. */
export function comeBackOnline() {
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
}

type Answer = () => Response | Promise<Response>

/** The server's answer with `data`. */
export function answerWith(data: GraphQLQuery): Answer {
  return () => HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({ data })
}

/** The server's answer with `data`, held until `release`. */
export function heldAnswer(data: GraphQLQuery) {
  const later = deferred()
  return {
    release: later.resolve,
    answer: async () => {
      await later.promise
      return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({ data })
    },
  }
}

/**
 * A resolver that answers each read with `data()` as it stands when the read arrives. `holdNext`
 * keeps the next read from answering until released, so that a test can change the server and
 * publish that change while the answer is on its way.
 */
export function readsThatCanBeHeld(data: () => GraphQLQuery) {
  let holding: { arrived: () => void; release: Promise<void> } | null = null
  return {
    resolver: async () => {
      const answer = data()
      const held = holding
      holding = null
      if (held) {
        held.arrived()
        await held.release
      }
      return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({ data: answer })
    },
    /** Holds the next read; `arrived` settles once the server has read the list for it. */
    holdNext() {
      const arrived = deferred()
      const release = deferred()
      holding = { arrived: arrived.resolve, release: release.promise }
      return { arrived: arrived.promise, release: release.resolve }
    },
  }
}

/** A request that never reaches the server, as during a flaky reconnect. */
export function networkFailure(): Response {
  return HttpResponse.error()
}

/** What the server answers a request once the session has ended. */
export function sessionEnded(): Response {
  return HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 })
}

/** A request the server, or a proxy before it, fails with a 5xx. */
export function serverFailure(): Response {
  return new HttpResponse('Internal Server Error', { status: 500 })
}

/** A request the server refuses with a code, and with `sentence` for the person to read. */
export function refusedWith(sentence: string): Response {
  return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({
    errors: [{ message: sentence, extensions: { code: 'FORBIDDEN' } }],
  })
}

/** What the server says of a change that would succeed a moment later. */
export const SERVER_BUSY = 'Another change is in progress; try again shortly.'

/** A change the server refuses for now: what it was to change stays as it is. */
export function serverBusy(): Response {
  return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({
    errors: [{ message: SERVER_BUSY, extensions: { code: 'RESOURCE_BUSY' } }],
  })
}

/** A resolver that gives each request the next of `answers`, then repeats the last. */
export function answersInTurn(...answers: Answer[]) {
  const handler = {
    calls: 0,
    resolver: () => {
      const answer = answers[Math.min(handler.calls, answers.length - 1)]
      handler.calls += 1
      return answer()
    },
  }
  return handler
}

/**
 * Brings the browser back online until `handler` has seen `calls` requests. A read in flight
 * absorbs each return, so the next request proves the earlier read settled.
 */
export async function comeBackOnlineUntil(handler: { calls: number }, calls: number) {
  await waitFor(() => {
    if (handler.calls < calls) window.dispatchEvent(new Event('online'))
    expect(handler.calls).toBe(calls)
  })
}

/** Settles once the server has answered the next request named `operationName`. */
export function answerDelivered(operationName: string): Promise<void> {
  return new Promise((resolve) => {
    const delivered = async ({ requestId }: { requestId: string }) => {
      if ((await operationNameOf(requestId)) === operationName) {
        server.events.removeListener('response:mocked', delivered)
        resolve()
      }
    }
    server.events.on('response:mocked', delivered)
  })
}
