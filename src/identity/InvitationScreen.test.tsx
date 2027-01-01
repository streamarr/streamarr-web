import { screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { leaveTheConfirmation, type WayOut } from '../test/focus'
import { invitationPreviewFixture } from '../test/invitationFixtures'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { InvitationScreen } from './InvitationScreen'

const CODE = 'pub-1234.super-secret'
const PREVIEW = invitationPreviewFixture()
const TOO_LONG = 'This name is too long. It can have at most 100 characters.'
const TOKENS = { accessTokenExpiresAt: '2026-08-20T12:10:00Z', scope: 'account' }

function serverKnowsTheCode(preview = PREVIEW) {
  server.use(
    http.post('/api/auth/invitation/lookup', async ({ request }) => {
      expect(await request.json()).toEqual({ code: CODE })
      return HttpResponse.json(preview)
    }),
  )
}

/** Has the server accept the invitation, and records the name of each new account, in order. */
function serverAcceptsTheInvitation() {
  const names: string[] = []
  server.use(
    http.post<never, { displayName: string }>(
      '/api/auth/invitation/accept',
      async ({ request }) => {
        names.push((await request.json()).displayName)
        return HttpResponse.json(TOKENS, { status: 201 })
      },
    ),
  )
  return names
}

async function reviewTheInvitation() {
  serverKnowsTheCode()
  const onAccepted = vi.fn()
  const { user } = renderWithProviders(<InvitationScreen onAccepted={onAccepted} />)
  await user.type(screen.getByLabelText(/^invitation code/i), CODE)
  await user.click(screen.getByRole('button', { name: 'Look up invitation' }))
  await screen.findByRole('heading', { name: 'Create your account' })
  return { user, onAccepted }
}

async function choosePassword(user: UserEvent) {
  await user.type(screen.getByLabelText(/^choose a password/i), 'a strong passphrase')
  await user.type(screen.getByLabelText(/^confirm password/i), 'a strong passphrase')
}

/** Answers each decline with `answer`, and records the codes, in order. */
function answerDeclinesWith(answer: () => Response | Promise<Response>) {
  const declines = { codes: [] as string[] }
  server.use(
    http.post<never, { code: string }>('/api/auth/invitation/decline', async ({ request }) => {
      declines.codes.push((await request.json()).code)
      return answer()
    }),
  )
  return declines
}

async function confirmDecline(user: UserEvent) {
  await user.click(await screen.findByRole('button', { name: 'Decline' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))
}

const CONNECT_PREVIEW = invitationPreviewFixture({
  mode: 'LINK',
  profileName: 'Grandpa Joe',
  remainingManagers: ['Nina'],
  householdsLosingProfileAccess: ['Cabin', 'Lake House'],
  householdsToRequestAgain: ['Cabin'],
})

describe('InvitationScreen', () => {
  it('shouldPreviewThenCreateTheAccountFromThePastedCode', async () => {
    serverKnowsTheCode()
    server.use(
      http.post('/api/auth/invitation/accept', async ({ request }) => {
        expect(await request.json()).toMatchObject({
          code: CODE,
          displayName: 'Kai H',
          password: 'a strong passphrase',
        })
        return HttpResponse.json(TOKENS, { status: 201 })
      }),
    )
    const onAccepted = vi.fn()
    const { user } = renderWithProviders(<InvitationScreen onAccepted={onAccepted} />)

    await user.type(screen.getByLabelText(/^invitation code/i), CODE)
    await user.click(screen.getByRole('button', { name: 'Look up invitation' }))

    expect(
      await screen.findByText('You were invited to the “Smith Family” Household.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Kai')).toBeInTheDocument()
    expect(screen.getByText(/kai@example.com/)).toBeInTheDocument()

    await user.type(screen.getByLabelText(/^your name/i), 'Kai H')
    await user.type(screen.getByLabelText(/^choose a password/i), 'a strong passphrase')
    await user.type(screen.getByLabelText(/^confirm password/i), 'a strong passphrase')
    await user.click(screen.getByRole('button', { name: 'Create my account' }))

    await waitFor(() => expect(onAccepted).toHaveBeenCalledWith(TOKENS))
  })

  it('shouldKeepAPastedNameWholeAndSayThatItIsTooLongWhenItHasMoreThan100Characters', async () => {
    const accepted = serverAcceptsTheInvitation()
    const { user } = await reviewTheInvitation()
    await choosePassword(user)
    const field = screen.getByRole('textbox', { name: 'Your name' })
    const create = screen.getByRole('button', { name: 'Create my account' })

    await user.click(field)
    await user.paste('N'.repeat(101))

    expect(field).toHaveValue('N'.repeat(101))
    expect(field).toHaveAccessibleDescription(TOO_LONG)
    expect(screen.getByRole('alert')).toHaveTextContent(TOO_LONG)
    expect(create).toBeDisabled()
    await user.keyboard('{Enter}')
    expect(accepted).toEqual([])

    await user.keyboard('{Backspace}')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(create).toBeEnabled()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(accepted).toEqual(['N'.repeat(100)]))
  })

  it('shouldSendANameOf100CharactersWithoutTheSpacesAroundIt', async () => {
    const longest = '\u{1F98A}'.repeat(100)
    const accepted = serverAcceptsTheInvitation()
    const { user, onAccepted } = await reviewTheInvitation()
    await choosePassword(user)

    await user.click(screen.getByRole('textbox', { name: 'Your name' }))
    await user.paste(`  ${longest} `)
    await user.click(screen.getByRole('button', { name: 'Create my account' }))

    await waitFor(() => expect(onAccepted).toHaveBeenCalledWith(TOKENS))
    expect(accepted).toEqual([longest])
  })

  it('shouldCreateNoAccountWhenThePasswordsDiffer', async () => {
    const accepted = serverAcceptsTheInvitation()
    const { user } = await reviewTheInvitation()
    const confirm = screen.getByLabelText(/^confirm password/i)
    await user.type(screen.getByRole('textbox', { name: 'Your name' }), 'Robin')
    await user.type(screen.getByLabelText(/^choose a password/i), 'a strong passphrase')

    await user.type(confirm, 'a strong passphrasf{Enter}')

    expect(confirm).toHaveAccessibleDescription("Passwords don't match")
    expect(screen.getByRole('button', { name: 'Create my account' })).toBeDisabled()
    expect(accepted).toEqual([])

    await user.type(confirm, '{Backspace}e{Enter}')

    await waitFor(() => expect(accepted).toEqual(['Robin']))
  })

  it('shouldSayHowThePersonSignsInAndWhenToAcceptByInTheirOwnTimeWhenAnInvitationIsReviewed', async () => {
    const expiresAt = new Date(2027, 0, 1, 9, 39, 12).toISOString()
    server.use(
      http.post('/api/auth/invitation/lookup', () =>
        HttpResponse.json(invitationPreviewFixture({ expiresAt })),
      ),
    )
    renderWithProviders(<InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />)

    expect(
      await screen.findByText(
        "You'll sign in with kai@example.com. Accept this invitation by January 1, 2027 at 9:39 AM.",
      ),
    ).toBeInTheDocument()
  })

  it('shouldReadEveryMissTheSameWay', async () => {
    server.use(
      http.post('/api/auth/invitation/lookup', () =>
        HttpResponse.json(
          { code: 'INVALID_CODE', message: 'That code is not redeemable.' },
          { status: 404 },
        ),
      ),
    )
    const { user } = renderWithProviders(<InvitationScreen onAccepted={vi.fn()} />)

    await user.type(screen.getByLabelText(/^invitation code/i), 'pub-9999.wrong')
    await user.click(screen.getByRole('button', { name: 'Look up invitation' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not redeemable.')
    expect(screen.getByLabelText(/^invitation code/i)).toBeInTheDocument()
  })

  it('shouldSayHowLongToWaitWhenLookupsAreThrottled', async () => {
    server.use(
      http.post('/api/auth/invitation/lookup', () =>
        HttpResponse.json(
          {
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Too many failed credential attempts. Try again later.',
          },
          { status: 429, headers: { 'Retry-After': '900' } },
        ),
      ),
    )
    const { user } = renderWithProviders(<InvitationScreen onAccepted={vi.fn()} />)

    await user.type(screen.getByLabelText(/^invitation code/i), CODE)
    await user.click(screen.getByRole('button', { name: 'Look up invitation' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 15 minutes.',
    )
  })

  it('shouldShowTheServersRefusalWhenTheEmailIsAlreadyTaken', async () => {
    serverKnowsTheCode()
    server.use(
      http.post('/api/auth/invitation/accept', () =>
        HttpResponse.json(
          {
            code: 'INVITATION_EMAIL_ALREADY_USED',
            message: 'The invitation email is already in use.',
          },
          { status: 409 },
        ),
      ),
    )
    const onAccepted = vi.fn()
    const { user } = renderWithProviders(
      <InvitationScreen initialCode={CODE} onAccepted={onAccepted} />,
    )

    await user.type(await screen.findByLabelText(/^your name/i), 'Kai H')
    await user.type(screen.getByLabelText(/^choose a password/i), 'a strong passphrase')
    await user.type(screen.getByLabelText(/^confirm password/i), 'a strong passphrase')
    await user.click(screen.getByRole('button', { name: 'Create my account' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The invitation email is already in use.',
    )
    expect(onAccepted).not.toHaveBeenCalled()
  })

  it('shouldShowTheHouseholdRoleInSentenceCaseWhenAnInvitationIsReviewed', async () => {
    serverKnowsTheCode()
    renderWithProviders(<InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />)

    const invited = await screen.findByRole('region', { name: 'Kai' })
    expect(within(invited).getByText('Member')).toBeInTheDocument()
    expect(within(invited).queryByText('MEMBER')).not.toBeInTheDocument()
  })

  it('shouldNameAKidsProfileAsThePickerDoesWhenAnInvitationIsReviewed', async () => {
    serverKnowsTheCode(invitationPreviewFixture({ profileKind: 'KID' }))
    renderWithProviders(<InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />)

    expect(await screen.findByText('Kids')).toBeVisible()
  })

  it('shouldNameTheConnectingSectionWhenAnExistingProfileIsLinked', async () => {
    server.use(http.post('/api/auth/invitation/lookup', () => HttpResponse.json(CONNECT_PREVIEW)))
    renderWithProviders(<InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />)

    expect(
      await screen.findByRole('region', {
        name: "Connecting Grandpa Joe's Profile to your new account",
      }),
    ).toBeInTheDocument()
  })

  it('shouldSpellOutWhatConnectingMeansBeforeConsent', async () => {
    server.use(http.post('/api/auth/invitation/lookup', () => HttpResponse.json(CONNECT_PREVIEW)))
    renderWithProviders(<InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />)

    expect(
      await screen.findByText("Connecting Grandpa Joe's Profile to your new account"),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        "Grandpa Joe's Profile becomes your Personal Profile. Its history, progress, and preferences come with it.",
      ),
    ).toBeInTheDocument()
    expect(screen.getByText('Your existing Profile')).toBeInTheDocument()
    expect(screen.getByText('· Nina')).toBeInTheDocument()
    expect(screen.getByText('· Lake House')).toBeInTheDocument()
    expect(screen.getByText('These Households get a new share request')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create my account' })).toBeInTheDocument()
  })

  it('shouldSayNoHouseholdGetsANewShareRequestWhenTheServerListsNone', async () => {
    server.use(
      http.post('/api/auth/invitation/lookup', () =>
        HttpResponse.json({ ...CONNECT_PREVIEW, householdsToRequestAgain: [] }),
      ),
    )
    renderWithProviders(<InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />)

    expect(await screen.findByText('No Household gets a new share request.')).toBeVisible()
  })

  it.each<WayOut>(['Cancel', 'Escape'])(
    'shouldSayWhatFollowsAndDeclineNothingWhenThePersonLeavesTheConfirmationWith%s',
    async (way) => {
      serverKnowsTheCode()
      const declines = answerDeclinesWith(() => new HttpResponse(null, { status: 204 }))
      const { user } = renderWithProviders(
        <InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />,
      )
      const decline = await screen.findByRole('button', { name: 'Decline' })

      await user.click(decline)

      const dialog = screen.getByRole('dialog', {
        name: 'Decline your invitation to the “Smith Family” Household?',
      })
      expect(
        within(dialog).getByText(
          'No account is created for you, and your invitation code stops working. To join the “Smith Family” Household later, you need a new invitation code from a server admin.',
        ),
      ).toBeVisible()
      await leaveTheConfirmation(user, way)
      await waitFor(() => expect(decline).toHaveFocus())
      expect(declines.codes).toEqual([])
      expect(screen.getByRole('button', { name: 'Create my account' })).toBeEnabled()
    },
  )

  it('shouldDeclineWithoutCreatingAnythingWhenThePersonConfirms', async () => {
    serverKnowsTheCode()
    const declines = answerDeclinesWith(() => new HttpResponse(null, { status: 204 }))
    const { user } = renderWithProviders(
      <InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />,
    )

    await confirmDecline(user)

    const heading = await screen.findByRole('heading', { name: 'Invitation declined' })
    expect(heading).toHaveFocus()
    expect(screen.getByText('Nothing was created. You can close this page.')).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(declines.codes).toEqual([CODE])
  })

  it('shouldKeepTheFailureInTheConfirmationWhenDecliningFails', async () => {
    serverKnowsTheCode()
    answerDeclinesWith(() =>
      HttpResponse.json(
        { code: 'INVALID_CODE', message: 'This code cannot be used.' },
        { status: 404 },
      ),
    )
    const { user } = renderWithProviders(
      <InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />,
    )

    await confirmDecline(user)

    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This code cannot be used.')
    expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled()
    await leaveTheConfirmation(user, 'Cancel')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Decline' }))
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldHoldTheConfirmationOpenWhenTheServerHasNotAnswered', async () => {
    serverKnowsTheCode()
    answerDeclinesWith(() => new Promise<Response>(() => {}))
    const { user } = renderWithProviders(
      <InvitationScreen initialCode={CODE} onAccepted={vi.fn()} />,
    )

    await confirmDecline(user)
    await user.keyboard('{Escape}')

    const dialog = screen.getByRole('dialog')
    for (const name of ['Decline', 'Cancel']) {
      expect(within(dialog).getByRole('button', { name })).toBeDisabled()
    }
  })
})
