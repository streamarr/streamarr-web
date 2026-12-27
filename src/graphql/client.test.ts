import { gql, type NormalizedCacheObject } from '@apollo/client'
import { HttpResponse, graphql, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { CSRF_HEADER, readCsrfCookie } from '../auth/csrf'
import { issueCsrfToken, refuseCsrfToken, refuseCsrfTokenLate } from '../test/csrfCookie'
import { server } from '../test/server'
import { deferred } from '../test/deferred'
import { beginIdentitySwitch, boundToCurrentIdentity, createApolloClient } from './client'
import { MarkWatchedDocument, MeDocument } from './generated/graphql'
import { meFixture } from '../test/meFixture'

const ME = meFixture({ scope: 'profile' })

describe('apollo client', () => {
  it('shouldOmitCsrfHeaderWhenNoTokenCookieIssuedYet', async () => {
    let header: string | null = 'unset'
    server.use(
      graphql.query('Me', ({ request }) => {
        header = request.headers.get(CSRF_HEADER)
        return HttpResponse.json({ data: { me: ME } })
      }),
    )

    await createApolloClient(vi.fn()).query({ query: MeDocument })

    expect(header).toBeNull()
  })

  it('shouldNotRouteAuthErrorsForOperationsThatOptOut', async () => {
    server.use(
      http.post('/graphql', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )
    const onAuthRoute = vi.fn()
    const client = createApolloClient(onAuthRoute)

    await client.query({ query: MeDocument, context: { skipAuthRouting: true } }).catch(() => {})

    expect(onAuthRoute).not.toHaveBeenCalled()
  })

  it('shouldAttachCsrfHeaderMatchingTheCookieOnEveryOperation', async () => {
    issueCsrfToken('csrf-graphql')
    const headers: (string | null)[] = []
    server.use(
      graphql.query('Me', ({ request }) => {
        headers.push(request.headers.get(CSRF_HEADER))
        return HttpResponse.json({ data: { me: ME } })
      }),
    )
    const client = createApolloClient(vi.fn())

    await client.query({ query: MeDocument })
    issueCsrfToken('csrf-replaced')
    await client.query({ query: MeDocument, fetchPolicy: 'network-only' })

    expect(headers).toEqual(['csrf-graphql', 'csrf-replaced'])
  })

  it('shouldRetryOnceWithTheRemintedTokenWhenCsrfIsRejected', async () => {
    issueCsrfToken('stale-token')
    const headers: (string | null)[] = []
    server.use(
      http.post('/graphql', ({ request }) => {
        headers.push(request.headers.get(CSRF_HEADER))
        if (headers.length === 1) return refuseCsrfToken()
        return HttpResponse.json({ data: { me: ME } })
      }),
    )

    await expect(createApolloClient(vi.fn()).query({ query: MeDocument })).resolves.toMatchObject({
      data: { me: ME },
    })
    expect(headers).toEqual(['stale-token', readCsrfCookie()])
  })

  it.each([
    ['ItReadNoneBefore', null],
    ['ItReadAnotherOneBefore', 'stale-token'],
  ])('shouldRetryWithTheNewTokenThatThePageReadsLateWhen%s', async (_case, earlier) => {
    if (earlier) issueCsrfToken(earlier)
    const headers: (string | null)[] = []
    server.use(
      http.post('/graphql', ({ request }) => {
        headers.push(request.headers.get(CSRF_HEADER))
        if (headers.length === 1) return refuseCsrfTokenLate('fresh-token')
        return HttpResponse.json({ data: { me: ME } })
      }),
    )

    await createApolloClient(vi.fn()).query({ query: MeDocument })

    expect(headers).toEqual([earlier, 'fresh-token'])
  })

  it('shouldSendNothingWhileASwitchIsUnderwayWhenTheSwitchBeginsAsAnOperationStarts', async () => {
    const switchUnderwayAtSend: boolean[] = []
    let switchUnderway = false
    const networkFetch = globalThis.fetch
    vi.stubGlobal('fetch', (...request: Parameters<typeof fetch>) => {
      switchUnderwayAtSend.push(switchUnderway)
      return networkFetch(...request)
    })
    server.use(graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })))
    const client = createApolloClient(vi.fn())

    const query = client.query({ query: MeDocument })
    const identitySwitch = beginIdentitySwitch(client)
    switchUnderway = true
    // Every promise continuation already queued runs before this timer fires.
    await new Promise((resolve) => setTimeout(resolve))
    switchUnderway = false
    identitySwitch.failed()

    await expect(query).resolves.toMatchObject({ data: { me: ME } })
    expect(switchUnderwayAtSend).toEqual([false])
  })

  it('shouldSendAnOperationBoundToAnIdentityWhenThatIdentityIsStillCurrent', async () => {
    const reads = { me: 0 }
    server.use(
      graphql.query('Me', () => {
        reads.me += 1
        return HttpResponse.json({ data: { me: ME } })
      }),
    )
    const client = createApolloClient(vi.fn())

    const identity = boundToCurrentIdentity(client)

    await expect(client.query({ query: MeDocument, context: identity })).resolves.toMatchObject({
      data: { me: ME },
    })
    expect(reads.me).toBe(1)
  })

  it('shouldSendNoOperationBoundToAnIdentityWhenASignInOrSignOutHasClearedTheStoreSince', async () => {
    const reads = { me: 0 }
    server.use(
      graphql.query('Me', () => {
        reads.me += 1
        return HttpResponse.json({ data: { me: ME } })
      }),
    )
    const client = createApolloClient(vi.fn())
    const identity = boundToCurrentIdentity(client)

    await client.clearStore()

    await expect(client.query({ query: MeDocument, context: identity })).rejects.toMatchObject({
      name: 'OperationOfEarlierIdentityError',
    })
    expect(reads.me).toBe(0)
  })

  it('shouldStopAfterOneRetryWhenCsrfIsRejectedAgain', async () => {
    let attempts = 0
    server.use(
      http.post('/graphql', () => {
        attempts += 1
        return refuseCsrfToken()
      }),
    )

    await expect(createApolloClient(vi.fn()).query({ query: MeDocument })).rejects.toBeDefined()
    expect(attempts).toBe(2)
  })

  it('shouldNotRetryUnrelatedForbiddenResponses', async () => {
    let attempts = 0
    server.use(
      http.post('/graphql', () => {
        attempts += 1
        return HttpResponse.json({ code: 'FORBIDDEN' }, { status: 403 })
      }),
    )

    await expect(createApolloClient(vi.fn()).query({ query: MeDocument })).rejects.toBeDefined()
    expect(attempts).toBe(1)
  })

  it.each(['resetStore', 'clearStore'] as const)(
    'shouldKeepAResponseSentBeforeAStoreResetOutOfTheCacheWhenCalling %s',
    async (reset) => {
      const requested = deferred()
      const answer = deferred()
      server.use(
        graphql.mutation('MarkWatched', async () => {
          requested.resolve()
          await answer.promise
          return HttpResponse.json({
            data: {
              markWatched: {
                item: {
                  __typename: 'Movie',
                  id: 'm1',
                  selectedProfileState: {
                    __typename: 'SelectedProfileState',
                    watchState: {
                      __typename: 'WatchState',
                      watchStatus: 'WATCHED',
                      watchProgress: null,
                    },
                  },
                },
                userErrors: [],
              },
            },
          })
        }),
      )
      const client = createApolloClient(vi.fn())
      const mark = client.mutate({
        mutation: MarkWatchedDocument,
        variables: { input: { itemId: 'm1' } },
      })
      await requested.promise

      await client[reset]()
      const nextIdentityMovie = {
        __typename: 'Movie',
        id: 'm1',
        selectedProfileState: {
          __typename: 'SelectedProfileState',
          watchState: { __typename: 'WatchState', watchStatus: 'UNWATCHED', watchProgress: null },
        },
      }
      client.cache.writeFragment({
        fragment: gql`
          fragment NextIdentityMovie on Movie {
            id
            selectedProfileState {
              watchState {
                watchStatus
                watchProgress {
                  positionSeconds
                }
              }
            }
          }
        `,
        data: nextIdentityMovie,
      })
      answer.resolve()

      const outcome = await mark.then(
        () => 'saved',
        () => 'discarded',
      )

      expect((client.cache.extract() as NormalizedCacheObject)['Movie:m1']).toMatchObject(
        nextIdentityMovie,
      )
      expect(outcome).toBe('discarded')
    },
  )

  it('shouldKeepTheWatchStateFieldsEachQueryReadWhenAnotherQueryWritesOtherFields', () => {
    const client = createApolloClient(vi.fn())
    const posterFields = gql`
      fragment PosterFields on Movie {
        id
        selectedProfileState {
          watchState {
            watchStatus
            lastWatchedAt
          }
        }
      }
    `
    const detailFields = gql`
      fragment DetailFields on Movie {
        id
        selectedProfileState {
          watchState {
            watchStatus
            watchProgress {
              positionSeconds
            }
          }
        }
      }
    `
    client.cache.writeFragment({
      fragment: posterFields,
      data: {
        __typename: 'Movie',
        id: 'm1',
        selectedProfileState: {
          __typename: 'SelectedProfileState',
          watchState: {
            __typename: 'WatchState',
            watchStatus: 'IN_PROGRESS',
            lastWatchedAt: '2026-10-16T10:00:00Z',
          },
        },
      },
    })

    client.cache.writeFragment({
      fragment: detailFields,
      data: {
        __typename: 'Movie',
        id: 'm1',
        selectedProfileState: {
          __typename: 'SelectedProfileState',
          watchState: {
            __typename: 'WatchState',
            watchStatus: 'IN_PROGRESS',
            watchProgress: { __typename: 'WatchProgress', positionSeconds: 600 },
          },
        },
      },
    })

    expect(client.cache.readFragment({ fragment: posterFields, id: 'Movie:m1' })).toMatchObject({
      selectedProfileState: {
        watchState: { watchStatus: 'IN_PROGRESS', lastWatchedAt: '2026-10-16T10:00:00Z' },
      },
    })
    expect(client.cache.readFragment({ fragment: detailFields, id: 'Movie:m1' })).toMatchObject({
      selectedProfileState: {
        watchState: { watchProgress: { positionSeconds: 600 } },
      },
    })
  })

  it('shouldKeepACachedLanguagePreferenceWhenAMarkAnswersWithTheWatchStateOnly', async () => {
    server.use(
      graphql.mutation('MarkWatched', () =>
        HttpResponse.json({
          data: {
            markWatched: {
              item: {
                __typename: 'Movie',
                id: 'm1',
                selectedProfileState: {
                  __typename: 'SelectedProfileState',
                  watchState: {
                    __typename: 'WatchState',
                    watchStatus: 'WATCHED',
                    watchProgress: null,
                  },
                },
              },
              userErrors: [],
            },
          },
        }),
      ),
    )
    const client = createApolloClient(vi.fn())
    const languageFields = gql`
      fragment LanguageFields on Movie {
        id
        selectedProfileState {
          languagePreference {
            audioLanguages
            subtitleMode
          }
        }
      }
    `
    client.cache.writeFragment({
      fragment: languageFields,
      data: {
        __typename: 'Movie',
        id: 'm1',
        selectedProfileState: {
          __typename: 'SelectedProfileState',
          languagePreference: {
            __typename: 'LanguagePreference',
            audioLanguages: ['JA'],
            subtitleMode: 'FORCED',
          },
        },
      },
    })

    await client.mutate({ mutation: MarkWatchedDocument, variables: { input: { itemId: 'm1' } } })

    expect(client.cache.readFragment({ fragment: languageFields, id: 'Movie:m1' })).toMatchObject({
      selectedProfileState: {
        languagePreference: { audioLanguages: ['JA'], subtitleMode: 'FORCED' },
      },
    })
  })

  // The server works out EXPIRED as it reads, so a withdrawal on its way can still come after it.
  it('shouldKeepTheLatestEndOfAShareCodeWhenAReadStillSaysItIsLive', () => {
    const { cache } = createApolloClient(vi.fn())
    const fragment = gql`
      fragment CodeStatus on ShareCode {
        id
        status
      }
    `
    const known = ['EXPIRED', 'WITHDRAWN', 'LIVE'].map((status) => {
      cache.writeFragment({ fragment, data: { __typename: 'ShareCode', id: 'c1', status } })
      return cache.readFragment<{ status: string }>({ fragment, id: 'ShareCode:c1' })?.status
    })

    expect(known).toEqual(['EXPIRED', 'WITHDRAWN', 'WITHDRAWN'])
  })
})
