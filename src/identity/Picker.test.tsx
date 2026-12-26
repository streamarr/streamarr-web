import { screen, waitFor } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { deferred } from '../test/deferred'
import { failsOnceThen } from '../test/graphqlResponses'
import { HOUSEHOLD_ID, meFixture, PROFILE_ID, profileFixture } from '../test/meFixture'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { Picker } from './Picker'
import { useState } from 'react'
import type { AuthTokens } from '../auth/api'

// Stands in for the route, which keeps the gate's Profile in the URL.
function PickerHarness({
  onProfileSelected,
  onUnauthenticated = () => {},
}: {
  onProfileSelected: (tokens: AuthTokens) => void
  onUnauthenticated?: () => void
}) {
  const [pinProfileId, setPinProfileId] = useState<string | undefined>()
  return (
    <Picker
      pinProfileId={pinProfileId}
      onPinRequested={setPinProfileId}
      onPinDismissed={() => setPinProfileId(undefined)}
      onProfileSelected={onProfileSelected}
      onUnauthenticated={onUnauthenticated}
    />
  )
}

const OTHER_HOUSEHOLD_ID = '55555555-5555-5555-5555-555555555555'
const TWO_HOUSEHOLDS = [
  { id: HOUSEHOLD_ID, name: 'Smith Family', membership: true },
  { id: OTHER_HOUSEHOLD_ID, name: 'Cabin', membership: false },
]
const TOKENS = { accessTokenExpiresAt: '2026-08-20T12:10:00Z', scope: 'profile' }

describe('Picker', () => {
  it('shouldSelectAnUnprotectedProfileDirectly', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture() } })),
      http.post('/api/auth/select-profile', async ({ request }) => {
        expect(await request.json()).toEqual({ profileId: PROFILE_ID })
        return HttpResponse.json(TOKENS)
      }),
    )
    const onProfileSelected = vi.fn()
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={onProfileSelected} />)

    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await waitFor(() => expect(onProfileSelected).toHaveBeenCalledWith(TOKENS))
  })

  it('shouldTakeNoOtherChoiceWhileOneIsOnItsWay', async () => {
    const answer = deferred()
    onTestFinished(answer.resolve)
    const chosen: string[] = []
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture(),
                profileFixture({ id: 'p-mara', name: 'Mara', personal: false }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                }),
              ],
              usableHouseholds: [
                { id: HOUSEHOLD_ID, name: 'Smith Family', membership: true },
                { id: OTHER_HOUSEHOLD_ID, name: 'Cabin', membership: false },
              ],
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', async ({ request }) => {
        chosen.push(((await request.json()) as { profileId: string }).profileId)
        await answer.promise
        return HttpResponse.json(TOKENS)
      }),
      http.post('/api/auth/select-household', () => {
        chosen.push('Cabin')
        return HttpResponse.json(TOKENS)
      }),
    )
    const onProfileSelected = vi.fn()
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={onProfileSelected} />)
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.click(screen.getByRole('button', { name: /Mara/ }))
    await user.click(screen.getByText('Cabin'))
    await user.click(screen.getByRole('button', { name: /Toni/ }))

    expect(screen.queryByLabelText('PIN')).not.toBeInTheDocument()
    answer.resolve()
    await waitFor(() => expect(onProfileSelected).toHaveBeenCalledOnce())
    expect(chosen).toEqual([PROFILE_ID])
  })

  it('shouldGateAProtectedProfileBehindItsPin', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: { me: meFixture({ profiles: [profileFixture({ pinConfigured: true })] }) },
        }),
      ),
      http.post('/api/auth/select-profile', async ({ request }) => {
        const body = (await request.json()) as { pin?: string }
        if (body.pin !== '4242') {
          return HttpResponse.json(
            { code: 'INVALID_PROFILE_PIN', message: 'The PIN is incorrect.' },
            { status: 401 },
          )
        }
        return HttpResponse.json(TOKENS)
      }),
    )
    const onProfileSelected = vi.fn()
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={onProfileSelected} />)

    await user.click(await screen.findByRole('button', { name: /Alex/ }))
    const pinInput = await screen.findByTestId('pin-input')

    await user.type(pinInput, '1111')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The PIN is incorrect.')
    expect(onProfileSelected).not.toHaveBeenCalled()

    await user.type(screen.getByTestId('pin-input'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(onProfileSelected).toHaveBeenCalledWith(TOKENS))
  })

  it('shouldSendADeadSessionToSignInInsteadOfBlamingThePin', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: { me: meFixture({ profiles: [profileFixture({ pinConfigured: true })] }) },
        }),
      ),
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json(
          { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' },
          { status: 401 },
        ),
      ),
    )
    const onUnauthenticated = vi.fn()
    const { user } = renderWithProviders(
      <PickerHarness onProfileSelected={vi.fn()} onUnauthenticated={onUnauthenticated} />,
    )
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.type(await screen.findByTestId('pin-input'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(onUnauthenticated).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shouldSayHowLongToWaitWhenThePinIsThrottled', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: { me: meFixture({ profiles: [profileFixture({ pinConfigured: true })] }) },
        }),
      ),
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json(
          {
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Too many failed credential attempts. Try again later.',
          },
          { status: 429, headers: { 'Retry-After': '900' } },
        ),
      ),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.type(await screen.findByTestId('pin-input'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 15 minutes.',
    )
  })

  it('shouldShowTheServersThrottleSentenceWhenNoRetryAfterIsGiven', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: { me: meFixture({ profiles: [profileFixture({ pinConfigured: true })] }) },
        }),
      ),
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json(
          {
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Too many failed credential attempts. Try again later.',
          },
          { status: 429 },
        ),
      ),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.type(await screen.findByTestId('pin-input'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many failed credential attempts. Try again later.',
    )
  })

  it('shouldSubmitThePinWithEnter', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [profileFixture({ name: 'Alex', pinConfigured: true })],
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', () => HttpResponse.json(TOKENS)),
    )
    const onProfileSelected = vi.fn()
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={onProfileSelected} />)
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.type(await screen.findByTestId('pin-input'), '4242{Enter}')

    await waitFor(() => expect(onProfileSelected).toHaveBeenCalledWith(TOKENS))
  })

  it('shouldIgnoreEnterWhileThePinIsShort', async () => {
    const selectProfile = vi.fn()
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [profileFixture({ name: 'Alex', pinConfigured: true })],
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', () => {
        selectProfile()
        return HttpResponse.json(TOKENS)
      }),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.type(await screen.findByTestId('pin-input'), '42{Enter}')

    expect(selectProfile).not.toHaveBeenCalled()
  })

  it('shouldShowALockedProfileWithoutLettingItBeChosen', async () => {
    const selectProfile = vi.fn()
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [profileFixture({ name: 'Kids', kind: 'KID', locked: true })],
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', () => {
        selectProfile()
        return HttpResponse.json(TOKENS)
      }),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

    const locked = await screen.findByRole('button', { name: /Kids \(locked\)/ })
    expect(locked).toBeDisabled()
    await user.click(locked)

    expect(screen.queryByTestId('pin-input')).not.toBeInTheDocument()
    expect(selectProfile).not.toHaveBeenCalled()
  })

  it('shouldShowTheServersRefusalWhenAProfileCannotBeSelected', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture() } })),
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json(
          {
            code: 'PROFILE_LOCKED',
            message: 'This profile needs a PIN before it can be selected here.',
          },
          { status: 409 },
        ),
      ),
    )
    const onProfileSelected = vi.fn()
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={onProfileSelected} />)

    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This profile needs a PIN before it can be selected here.',
    )
    expect(onProfileSelected).not.toHaveBeenCalled()
  })

  it('shouldExplainAProfileThatCouldNotBeSelectedWithoutAskingToTryAgain', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture() } })),
      http.post('/api/auth/select-profile', () => HttpResponse.error()),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't select that Profile\.$/)
  })

  it('shouldExplainAnUnlockThatCouldNotReachTheServerWithoutAskingToTryAgain', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: { me: meFixture({ profiles: [profileFixture({ pinConfigured: true })] }) },
        }),
      ),
      http.post('/api/auth/select-profile', () => HttpResponse.error()),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await user.type(await screen.findByTestId('pin-input'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't select that Profile\.$/)
  })

  it('shouldSendADeadSessionToSignInFromTheGrid', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture() } })),
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json(
          { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' },
          { status: 401 },
        ),
      ),
    )
    const onUnauthenticated = vi.fn()
    const { user } = renderWithProviders(
      <PickerHarness onProfileSelected={vi.fn()} onUnauthenticated={onUnauthenticated} />,
    )

    await user.click(await screen.findByRole('button', { name: /Alex/ }))

    await waitFor(() => expect(onUnauthenticated).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shouldShowTheServersRefusalWhenAHouseholdCannotBeSwitchedTo', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({ usableHouseholds: TWO_HOUSEHOLDS }),
          },
        }),
      ),
      http.post('/api/auth/select-household', () =>
        HttpResponse.json(
          {
            code: 'HOUSEHOLD_ACCESS_DENIED',
            message: 'The requested household is not accessible to this account.',
          },
          { status: 403 },
        ),
      ),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

    await user.click(await screen.findByRole('radio', { name: 'Cabin' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The requested household is not accessible to this account.',
    )
    expect(screen.getByRole('button', { name: /Alex/ })).toBeInTheDocument()
  })

  it('shouldExplainAHouseholdThatCouldNotBeSwitchedToWithoutAskingToTryAgain', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({ usableHouseholds: TWO_HOUSEHOLDS }),
          },
        }),
      ),
      http.post('/api/auth/select-household', () => HttpResponse.error()),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

    await user.click(await screen.findByRole('radio', { name: 'Cabin' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't switch Households\.$/)
  })

  it('shouldSwitchHouseholdsAndReloadTheirProfiles', async () => {
    let switched = false
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: switched
              ? meFixture({
                  usableHouseholds: TWO_HOUSEHOLDS,
                  contextHouseholdId: OTHER_HOUSEHOLD_ID,
                  contextHouseholdName: 'Cabin',
                  profiles: [
                    profileFixture({
                      id: '66666666-6666-6666-6666-666666666666',
                      name: 'Visiting Alex',
                    }),
                  ],
                })
              : meFixture({ usableHouseholds: TWO_HOUSEHOLDS }),
          },
        }),
      ),
      http.post('/api/auth/select-household', async ({ request }) => {
        expect(await request.json()).toEqual({ householdId: OTHER_HOUSEHOLD_ID })
        switched = true
        return HttpResponse.json({ ...TOKENS, scope: 'account' })
      }),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

    await user.click(await screen.findByRole('radio', { name: 'Cabin' }))

    expect(await screen.findByRole('button', { name: /Visiting Alex/ })).toBeInTheDocument()
  })

  // The server keeps the session of a linked Device in its Household and refuses every switch.
  it('shouldNameTheHouseholdAndOfferNoOtherWhenTheSessionBelongsToALinkedDevice', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              usableHouseholds: TWO_HOUSEHOLDS,
              contextHouseholdId: OTHER_HOUSEHOLD_ID,
              contextHouseholdName: 'Cabin',
              deviceBound: true,
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', () => HttpResponse.json(TOKENS)),
    )
    const onProfileSelected = vi.fn()
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={onProfileSelected} />)
    const alex = await screen.findByRole('button', { name: /Alex/ })

    expect(screen.getByText('Cabin')).toBeVisible()
    expect(screen.getByText('Cabin')).toHaveTextContent(/^Household: Cabin$/)
    expect(screen.queryByText('Smith Family')).not.toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()

    await user.click(alex)
    await waitFor(() => expect(onProfileSelected).toHaveBeenCalledWith(TOKENS))
  })

  it.each([{ deviceBound: true }, { deviceBound: false }])(
    'shouldNameNoHouseholdWhenTheAccountMayUseOnlyOne(%o)',
    async ({ deviceBound }) => {
      server.use(
        graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture({ deviceBound }) } })),
      )
      renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

      expect(await screen.findByRole('button', { name: /Alex/ })).toBeVisible()
      expect(screen.queryByText('Smith Family')).not.toBeInTheDocument()
    },
  )

  it('shouldRetryLoadingProfilesAfterAFailure', async () => {
    server.use(graphql.query('Me', failsOnceThen({ me: meFixture() }).resolver))
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your profiles.")

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: "Who's watching?" })).toBeInTheDocument()
  })

  it('shouldOfferSignOutWhenProfilesFailToLoad', async () => {
    let revoked = false
    server.use(
      graphql.query('Me', () => HttpResponse.json({ errors: [{ message: 'boom' }] })),
      http.post('/api/auth/refresh/revoke', () => {
        revoked = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { user } = renderWithProviders(<PickerHarness onProfileSelected={vi.fn()} />)
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(revoked).toBe(true))
  })
})
