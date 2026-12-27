import { HttpResponse, graphql, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { createApolloClient } from '../graphql/client'
import { server } from '../test/server'
import { createSessionStore, probeSession } from './session'
import { meFixture } from '../test/meFixture'

const ME = meFixture({ scope: 'account' })

describe('session store', () => {
  it('shouldProbeOnceAndShareTheAnswerAcrossConcurrentCallers', async () => {
    const probe = vi.fn().mockResolvedValue('authenticated' as const)
    const store = createSessionStore(probe)

    const answers = await Promise.all([store.ensure(), store.ensure()])

    expect(answers).toEqual(['authenticated', 'authenticated'])
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('shouldExposeTheCachedAnswerWithoutProbing', async () => {
    const probe = vi.fn().mockResolvedValue('authenticated' as const)
    const store = createSessionStore(probe)

    expect(store.peek()).toBeNull()
    await store.ensure()

    expect(store.peek()).toBe('authenticated')
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('shouldNotProbeAgainOnceTheAnswerIsKnown', async () => {
    const probe = vi.fn().mockResolvedValue('anonymous' as const)
    const store = createSessionStore(probe)

    await store.ensure()
    await store.ensure()

    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('shouldRetryTheProbeAfterAnIndeterminateAnswer', async () => {
    const probe = vi
      .fn()
      .mockRejectedValueOnce(new Error('server unreachable'))
      .mockResolvedValue('authenticated' as const)
    const store = createSessionStore(probe)

    await expect(store.ensure()).rejects.toThrow('server unreachable')
    await expect(store.ensure()).resolves.toBe('authenticated')
  })

  it('shouldTrustASignInOverAStaleProbeAnswer', async () => {
    const probe = vi.fn().mockResolvedValue('anonymous' as const)
    const store = createSessionStore(probe)
    await store.ensure()

    store.markAuthenticated()

    await expect(store.ensure()).resolves.toBe('authenticated')
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('shouldTrustASignOutWithoutProbing', async () => {
    const store = createSessionStore(vi.fn())

    store.markAnonymous()

    await expect(store.ensure()).resolves.toBe('anonymous')
  })
})

describe('expired sign-in', () => {
  function storeWithListener() {
    const store = createSessionStore(vi.fn())
    store.markAuthenticated()
    const changed = vi.fn()
    const stopListening = store.onExpiryChange(changed)
    return { store, changed, stopListening }
  }

  it('shouldReportAnExpiryOnceAndKeepIt', () => {
    const { store, changed } = storeWithListener()
    expect(store.isExpired()).toBe(false)

    store.followRequest().markExpired()
    store.followRequest().markExpired()

    expect(store.isExpired()).toBe(true)
    expect(changed).toHaveBeenCalledOnce()
  })

  it.each(['markAuthenticated', 'markAnonymous'] as const)(
    'shouldForgetTheExpiryWhenAuthFlowsCall %s',
    (replaceSession) => {
      const { store, changed } = storeWithListener()
      store.followRequest().markExpired()

      store[replaceSession]()

      expect(store.isExpired()).toBe(false)
      expect(changed).toHaveBeenCalledTimes(2)
    },
  )

  it('shouldForgetTheExpiryOnceALaterRequestIsAccepted', () => {
    const { store } = storeWithListener()
    store.followRequest().markExpired()

    store.followRequest().markAccepted()

    expect(store.isExpired()).toBe(false)
  })

  it('shouldKeepTheExpiryWhenARequestSentBeforeItIsAccepted', () => {
    const { store } = storeWithListener()
    const sentBefore = store.followRequest()
    store.followRequest().markExpired()

    sentBefore.markAccepted()

    expect(sentBefore.isCurrent()).toBe(false)
    expect(store.isExpired()).toBe(true)
  })

  it('shouldNotCallTheNextSignInExpiredForARequestOfTheEarlierOne', () => {
    const { store } = storeWithListener()
    const ofEarlierSignIn = store.followRequest()
    store.markAuthenticated()

    ofEarlierSignIn.markExpired()

    expect(store.isExpired()).toBe(false)
  })

  it('shouldNotCallASignInExpiredForARequestSentBeforeItWorkedAgain', () => {
    const { store } = storeWithListener()
    store.followRequest().markExpired()
    const sentWhileExpired = store.followRequest()
    store.followRequest().markAccepted()

    sentWhileExpired.markExpired()

    expect(store.isExpired()).toBe(false)
  })

  it('shouldNotCallASignInExpiredForARequestSentAfterItEnded', () => {
    const { store, changed } = storeWithListener()
    store.markAnonymous()

    store.followRequest().markExpired()

    expect(store.isExpired()).toBe(false)
    expect(changed).not.toHaveBeenCalled()
  })

  it('shouldStopReportingToAListenerThatLeft', () => {
    const { store, changed, stopListening } = storeWithListener()

    stopListening()
    store.followRequest().markExpired()

    expect(changed).not.toHaveBeenCalled()
  })
})

describe('probeSession', () => {
  it('shouldAnswerAuthenticatedWhenTheServerAnswersMe', async () => {
    server.use(graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })))

    await expect(probeSession(createApolloClient(vi.fn()))).resolves.toBe('authenticated')
  })

  it('shouldAnswerAnonymousWhenTheServerRejectsTheSession', async () => {
    server.use(
      http.post('/graphql', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )

    await expect(probeSession(createApolloClient(vi.fn()))).resolves.toBe('anonymous')
  })

  it('shouldAnswerAnonymousWhenTheServerRejectsTheSessionAsAGraphqlError', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          errors: [{ message: 'sign in', extensions: { code: 'AUTHENTICATION_REQUIRED' } }],
        }),
      ),
    )

    await expect(probeSession(createApolloClient(vi.fn()))).resolves.toBe('anonymous')
  })

  it('shouldAnswerAnonymousWhenTheAccessTokenExpiredUnrenewed', async () => {
    server.use(
      http.post('/graphql', () => HttpResponse.json({ code: 'EXPIRED_TOKEN' }, { status: 401 })),
    )

    await expect(probeSession(createApolloClient(vi.fn()))).resolves.toBe('anonymous')
  })

  it('shouldAnswerAuthenticatedWhenOnlyAProfileChoiceIsMissing', async () => {
    // The server issues PROFILE_REQUIRED only for a session it recognizes.
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          errors: [{ message: 'profile required', extensions: { code: 'PROFILE_REQUIRED' } }],
        }),
      ),
    )

    await expect(probeSession(createApolloClient(vi.fn()))).resolves.toBe('authenticated')
  })

  it('shouldThrowWhenTheServerCannotAnswer', async () => {
    server.use(http.post('/graphql', () => HttpResponse.json({}, { status: 500 })))

    await expect(probeSession(createApolloClient(vi.fn()))).rejects.toThrow()
  })

  it('shouldNotTriggerTheAuthRedirectWhileProbing', async () => {
    server.use(
      http.post('/graphql', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )
    const onAuthRoute = vi.fn()

    await probeSession(createApolloClient(onAuthRoute))

    expect(onAuthRoute).not.toHaveBeenCalled()
  })
})
