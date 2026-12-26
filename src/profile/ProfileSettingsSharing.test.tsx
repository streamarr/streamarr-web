import { act, screen, waitFor, within } from '@testing-library/react'
import { delay, graphql, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import type {
  ProfileSharesQueryVariables,
  RequestProfileShareMutationVariables,
} from '../graphql/generated/graphql'
import {
  comeBackOnline,
  heldAnswer,
  networkFailure,
  PROFILE_REQUIRED,
  refusedWith,
} from '../test/graphqlResponses'
import { serveHouseholdSession } from '../test/householdSession'
import { HOUSEHOLD_ID } from '../test/meFixture'
import { share, sharesData, type ShareNode } from '../test/profileShareFixtures'
import { renderAppAt } from '../test/render'
import { managedProfilesFixture, server } from '../test/server'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'
import {
  refusedShareCodeFixture,
  serveShareCodeQuestions,
  SHARE_CODE,
  SHARE_CODE_REFUSED,
  shareCodeLookUpFixture,
} from '../test/shareCodeFixtures'

const SHARING = '/settings/profile/sharing'
const sharingOf = ({ id }: TestProfile) => `${SHARING}?profile=${id}`
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const control = () => screen.findByRole('button', { name: /, choose another Profile$/ })

const intoSmithFamily = (overrides: Partial<ShareNode> = {}) =>
  share({
    id: 'share-into-smith-family',
    householdId: HOUSEHOLD_ID,
    status: 'ACTIVE',
    household: { __typename: 'HouseholdSummary', id: HOUSEHOLD_ID, name: 'Smith Family' },
    ...overrides,
  })

/** Serves each Profile's shares and the requests sent, and records which Profile each is for. */
function serveShares(shares: [TestProfile, ShareNode[]][] = []) {
  const asked = { reads: new Set<string>(), shareRequests: [] as unknown[], ends: [] as unknown[] }
  const waiting = new Map<string, ShareNode[]>()
  const names = new Map([ALEX, ROBIN, SAM].map(({ id, name }) => [id, name]))
  const codes = serveShareCodeQuestions()
  server.use(
    graphql.query<object, ProfileSharesQueryVariables>('ProfileShares', ({ variables }) => {
      const profileId = String(variables.profileId)
      asked.reads.add(names.get(profileId) ?? profileId)
      const live = shares.find(([{ id }]) => id === profileId)?.[1] ?? []
      const sent = waiting.get(profileId) ?? []
      return HttpResponse.json({ data: sharesData([...sent, ...live]) })
    }),
    graphql.mutation<object, RequestProfileShareMutationVariables>(
      'RequestProfileShare',
      ({ variables }) => {
        asked.shareRequests.push(variables)
        waiting.set(String(variables.input.profileId), [share({ id: 'requested' })])
        return HttpResponse.json({
          data: {
            requestProfileShare: {
              __typename: 'RequestProfileSharePayload',
              share: { __typename: 'ProfileShare', id: 'requested', status: 'PENDING' },
              userErrors: [],
            },
          },
        })
      },
    ),
  )
  return { ...asked, codes }
}

async function choose(user: ReturnType<typeof renderAppAt>['user'], name: string) {
  await user.click(await control())
  await user.click(screen.getByRole('button', { name }))
}

describe('Sharing the chosen Profile', () => {
  it('shouldSayWhichProfileItIsAndReadThatOnesShares', async () => {
    serveSettingsProfiles()
    const asked = serveShares()
    renderAppAt(sharingOf(ROBIN))

    expect(await heading("Sharing Robin's Profile")).toBeVisible()
    expect(
      await screen.findByRole('region', { name: "Where Robin's Profile is shared" }),
    ).toHaveTextContent("Robin's Profile isn't shared with another Household.")
    expect([...asked.reads]).toEqual(['Robin'])
  })

  it('shouldShareTheWatchedProfileAndNotThePersonsOwn', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const asked = serveShares()
    const { user } = renderAppAt(SHARING)

    await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
    await user.type(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
      `${SHARE_CODE}{Enter}`,
    )
    await screen.findByRole('heading', { name: "Share Robin's Profile with Cabin?" })
    await user.click(screen.getByRole('button', { name: 'Share Profile' }))

    await waitFor(() =>
      expect(asked.shareRequests).toEqual([
        { input: { profileId: ROBIN.id, shareCode: SHARE_CODE.replace('-', '') } },
      ]),
    )
    expect([...asked.reads]).toEqual(['Robin'])
  })

  it('shouldStayOnSharingWhenThePersonChoosesAnotherProfile', async () => {
    serveSettingsProfiles()
    const asked = serveShares()
    const { router, user } = renderAppAt(SHARING)
    expect(await heading('Sharing your Profile')).toBeVisible()

    await choose(user, 'Sam, Belongs to Cabin')

    expect(await heading("Sharing Sam's Profile")).toBeVisible()
    expect(router.state.location.href).toBe(sharingOf(SAM))
    expect([...asked.reads]).toEqual(['Alex', 'Sam'])
  })

  // A manager ends only shares into the Household that they are a member of (ADR 0024).
  it('shouldOfferToStopSharingOnlyWithThePersonsOwnHouseholdWhenTheProfileIsNotTheirOwn', async () => {
    serveSettingsProfiles()
    serveShares([[ROBIN, [share({ status: 'ACTIVE' }), intoSmithFamily()]]])
    const { user } = renderAppAt(sharingOf(ROBIN))

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Smith Family' }))

    expect(
      screen.queryByRole('button', { name: 'Stop sharing with Cabin' }),
    ).not.toBeInTheDocument()
    const dialog = screen.getByRole('dialog', {
      name: "Stop sharing Robin's Profile with Smith Family?",
    })
    expect(
      within(dialog).getByText(
        "Robin's Profile stops being available in Smith Family, and anyone using it there returns to the Profile picker. You still manage it. To share Robin's Profile with Smith Family again, get a new share code from Smith Family and send a new request. An admin of Smith Family must accept it.",
      ),
    ).toBeVisible()
  })

  it('shouldSayWhatStoppingTakesFromThePersonWhosePersonalProfileItIs', async () => {
    serveSettingsProfiles({ managed: [ALEX, { ...SAM, personalProfile: true, restricted: true }] })
    serveShares([[SAM, [intoSmithFamily()]]])
    const { user } = renderAppAt(sharingOf(SAM))

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Smith Family' }))

    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      expect.stringContaining(
        "This is someone's Personal Profile, so that person can no longer use Smith Family, and the TVs they linked there are unlinked.",
      ),
    )
  })

  it('shouldSayWhichOfTheHouseholdsTheProfileBelongsTo', async () => {
    serveSettingsProfiles()
    serveShares([[ROBIN, [share({ status: 'ACTIVE' }), intoSmithFamily()]]])
    renderAppAt(sharingOf(ROBIN))

    const [cabin, smithFamily] = await screen.findAllByRole('listitem')
    expect(smithFamily).toHaveTextContent("Robin's Profile belongs to Smith Family")
    expect(cabin).not.toHaveTextContent('belongs to')
  })

  // The Personal Profile of someone else's Account stays shared with that Account's Household.
  it('shouldListTheHouseholdThatAManagedPersonalProfileBelongsToWithoutAWayToStop', async () => {
    serveSettingsProfiles({
      managed: [ALEX, { ...ROBIN, personalProfile: true, restricted: true }],
    })
    serveShares([[ROBIN, [intoSmithFamily({ requiredByAccountMembership: true })]]])
    renderAppAt(sharingOf(ROBIN))

    expect(await screen.findByRole('listitem')).toHaveTextContent(
      "Robin's Profile belongs to Smith Family",
    )
    expect(screen.queryByRole('button', { name: /^Stop sharing/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/isn't shared with another Household/)).not.toBeInTheDocument()
  })

  it('shouldOfferToCancelOnlyTheRequestsThatThePersonMade', async () => {
    serveSettingsProfiles()
    serveShares([
      [
        ROBIN,
        [
          share({ requestedByReader: true }),
          share({
            id: 'share-into-lake-house',
            householdId: 'lake-house',
            household: { __typename: 'HouseholdSummary', id: 'lake-house', name: 'Lake House' },
          }),
        ],
      ],
    ])
    renderAppAt(sharingOf(ROBIN))

    expect(await screen.findByRole('button', { name: 'Cancel request to Cabin' })).toBeEnabled()
    expect(screen.getByText('Waiting for an admin of Lake House to accept')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Lake House' }),
    ).not.toBeInTheDocument()
  })

  // Only its own Account or a ServerAdmin may request to share an unrestricted Personal Profile
  // (ADR 0024).
  it('shouldNotOfferToShareSomeoneElsesUnrestrictedPersonalProfile', async () => {
    serveSettingsProfiles({ managed: [ALEX, { ...SAM, personalProfile: true }] })
    serveShares()
    renderAppAt(sharingOf(SAM))

    await screen.findByText("Sam's Profile isn't shared with another Household.")
    expect(
      screen.queryByRole('button', { name: 'Share with another Household' }),
    ).not.toBeInTheDocument()
  })
})

describe('Sharing without the right to it', () => {
  it('shouldBeAbsentWhenTheAccountDoesNotManageTheWatchedProfile', async () => {
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    const { router } = renderAppAt(sharingOf(ROBIN))

    expect(await heading('Robin')).toBeVisible()
    expect(router.state.location.pathname).toBe('/settings/profile/details')
    const menu = screen.getByRole('navigation', { name: 'Profile settings' })
    expect(within(menu).queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
  })

  it('shouldOpenTheProfileSectionWhenThePersonChoosesAProfileWithoutSharing', async () => {
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    serveShares()
    const { router, user } = renderAppAt(sharingOf(ALEX))
    await heading('Sharing your Profile')

    await choose(user, 'Robin, Watching now')

    expect(await heading('Robin')).toBeVisible()
    act(() => router.history.back())
    expect(await heading('Sharing your Profile')).toBeVisible()
  })

  it('shouldOpenThePersonsOwnWhenTheAddressNamesNoneAndTheWatchedOneHasNoSharing', async () => {
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    const asked = serveShares()
    const { router } = renderAppAt(SHARING)

    expect(await heading('Sharing your Profile')).toBeVisible()
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ALEX.id }))
    expect([...asked.reads]).toEqual(['Alex'])
  })

  it('shouldGiveWayToTheProfileSectionAndSaySoWhenTheAccountStopsManagingTheWatchedProfile', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    serveShares([[ROBIN, [intoSmithFamily()]]])
    server.use(
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({
          data: {
            endProfileShare: {
              __typename: 'EndProfileSharePayload',
              share: null,
              userErrors: [{ __typename: 'ShareNotFoundError', message: 'Share not found.' }],
            },
          },
        }),
      ),
    )
    const { user } = renderAppAt(SHARING)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Smith Family' }))
    state.managed = [ALEX, SAM]

    await user.click(screen.getByRole('button', { name: 'Stop sharing' }))

    expect(await heading('Robin')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
  })

  it('shouldGiveWayWhenTheServerPreviewsNoShareOfAProfileThatTheAccountNoLongerManages', async () => {
    const state = serveSettingsProfiles()
    serveShares()
    serveShareCodeQuestions({ preview: { profileSharePreview: null } })
    const { user } = renderAppAt(sharingOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
    state.managed = [ALEX, SAM]

    await user.type(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
      `${SHARE_CODE}{Enter}`,
    )

    expect(await heading('Sharing your Profile')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  it.each([
    ['lost', [ALEX, SAM]],
    ['unknown', [ALEX]],
  ])('shouldOpenTheWatchedProfileAndNotThePersonsOwnWhenTheNamedOneIs(%s)', async (_, managed) => {
    const state = serveSettingsProfiles({ managed, watching: ROBIN })
    serveShares()
    const { router } = renderAppAt(sharingOf(SAM))
    if (managed.includes(SAM)) {
      await heading("Sharing Sam's Profile")
      state.managed = [ALEX]
      comeBackOnline()
    }

    expect(await heading('Robin')).toBeVisible()
    await waitFor(() =>
      expect(router.state.location.href).toBe(`/settings/profile/details?profile=${ROBIN.id}`),
    )
    expect(screen.getByRole('status')).not.toBeEmptyDOMElement()
  })

  // Any manager could share it while it was restricted, and only its own Account can after that.
  it('shouldOfferNoShareAnyMoreWhenTheServerRefusesOneForAnUnrestrictedPersonalProfile', async () => {
    const restricted = { ...SAM, personalProfile: true, restricted: true }
    const state = serveSettingsProfiles({ managed: [ALEX, restricted] })
    serveShares()
    server.use(graphql.mutation('RequestProfileShare', () => refusedWith('Not allowed.')))
    const { user } = renderAppAt(sharingOf(SAM))
    await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
    await user.type(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
      `${SHARE_CODE}{Enter}`,
    )
    await screen.findByRole('heading', { name: "Share Sam's Profile with Cabin?" })
    state.managed = [ALEX, { ...restricted, restricted: false }]

    await user.click(screen.getByRole('button', { name: 'Share Profile' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Share Profile' })).not.toBeInTheDocument(),
    )
    expect(
      screen.queryByRole('button', { name: 'Share with another Household' }),
    ).not.toBeInTheDocument()
    expect(await screen.findByText('Not allowed.')).toBeVisible()
  })

  // A manager ends a share into the Household that they are a member of. A ServerAdmin who manages
  // the Profile no more can still read it, and so learns that they may not.
  it('shouldGiveWayWhenTheServerForbidsAServerAdminTheEndOfAShareOfAProfileTheyNoLongerManage', async () => {
    const authority = { serverAdmin: true, householdRole: 'MEMBER' } as const
    const state = serveSettingsProfiles({ authority })
    serveShares([[ROBIN, [intoSmithFamily()]]])
    server.use(graphql.mutation('EndProfileShare', () => refusedWith('Not allowed.')))
    const { user } = renderAppAt(sharingOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Smith Family' }))
    state.managed = [ALEX, SAM]

    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  // The Account of a supervised Profile manages none, and the server lists it no shares.
  it('shouldClaimNothingAndOfferNothingWhenOnlyTheListCouldTellThatThePersonIsSupervised', async () => {
    serveSettingsProfiles({ managed: [] })
    const asked = serveShares()
    server.use(graphql.query('ManagedProfiles', networkFailure, { once: true }))
    const { user } = renderAppAt(`${SHARING}?code=${SHARE_CODE}`)

    expect(await screen.findByText("Couldn't load the Profiles you manage.")).toBeVisible()
    await waitFor(() => expect([...asked.reads]).toEqual(['Alex']))
    expect(
      await screen.findByRole('region', { name: 'Where your Profile is shared' }),
    ).toBeVisible()
    expect(screen.queryByText(/isn't shared with another Household/)).not.toBeInTheDocument()
    expect(asked.codes.lookUps).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await heading('Alex')).toBeVisible()
    expect(asked.codes.lookUps).toEqual([])
    await noticed(ASK_A_MANAGER)
  })

  it('shouldWaitForTheListBeforeItSaysWhereAWatchedProfileIsShared', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const asked = serveShares()
    server.use(graphql.query('ManagedProfiles', () => delay('infinite')))
    renderAppAt(SHARING)

    expect(await screen.findByRole('status', { name: 'Loading Profile settings' })).toBeVisible()
    expect([...asked.reads]).toEqual([])
  })

  it('shouldShowThePersonsOwnSharesWhenTheListCannotBeRead', async () => {
    serveSettingsProfiles()
    serveShares([[ALEX, [share({ status: 'ACTIVE' })]]])
    server.use(graphql.query('ManagedProfiles', networkFailure))
    renderAppAt(SHARING)

    expect(await screen.findByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
    expect(await screen.findByText("Couldn't load the Profiles you manage.")).toBeVisible()
  })

  it('shouldOfferRetryWhenOnlyTheListCouldTellWhetherTheWatchedProfileHasSharing', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    serveShares()
    server.use(graphql.query('ManagedProfiles', networkFailure, { once: true }))
    const { user } = renderAppAt(SHARING)

    expect(await screen.findByText("Couldn't load the Profiles you manage.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await heading("Sharing Robin's Profile")).toBeVisible()
  })
})

const LINK = `${SHARING}?code=${SHARE_CODE}`
const ASK_A_MANAGER =
  'Only someone who manages this Profile can share it. Ask them to open the link.'
/** The page's own notice, which a screen reader hears. */
const noticed = async (words: string) =>
  expect((await screen.findByText(words)).closest('output')).toBeVisible()

describe('the share code that a link carries', () => {
  it('shouldTellAPersonWhoMayNotShareWhoCanOpenTheLink', async () => {
    serveSettingsProfiles({ managed: [] })
    const { codes } = serveShares()
    const { router } = renderAppAt(LINK)

    expect(await heading('Alex')).toBeVisible()

    await noticed(ASK_A_MANAGER)
    await waitFor(() =>
      expect(router.state.location.href).toBe(`/settings/profile/details?profile=${ALEX.id}`),
    )
    expect(codes.lookUps).toEqual([])
  })

  it('shouldTellThemTooWhenTheyWatchAsAProfileThatTheyDoNotManage', async () => {
    serveSettingsProfiles({ managed: [], watching: ROBIN })
    const { router } = renderAppAt(LINK)

    expect(await heading('Robin')).toBeVisible()

    await noticed(ASK_A_MANAGER)
    expect(router.state.location.href).toBe(`/settings/profile/details?profile=${ROBIN.id}`)
  })

  // Someone who has just signed in watches as nobody, and the top bar's reads open the picker.
  describe('before the person has picked a Profile', () => {
    function serveUntilOneIsPicked(options: Parameters<typeof serveSettingsProfiles>[0]) {
      const state = serveSettingsProfiles({ ...options, watching: null })
      const { codes } = serveShares()
      server.use(
        graphql.query('Libraries', () =>
          HttpResponse.json(state.watching ? { data: { libraries: [] } } : PROFILE_REQUIRED),
        ),
        http.post('/api/auth/select-profile', async ({ request }) => {
          const { profileId } = (await request.json()) as { profileId: string }
          state.watching = [ALEX, ROBIN].find(({ id }) => id === profileId) ?? null
          return HttpResponse.json({
            accessTokenExpiresAt: '2026-08-05T12:00:00Z',
            scope: 'profile',
          })
        }),
      )
      return codes
    }

    it('shouldBeForTheOneThatThePersonPicks', async () => {
      const codes = serveUntilOneIsPicked({})
      const { router, user } = renderAppAt(LINK)

      await user.click(await screen.findByRole('button', { name: 'Robin' }))

      expect(
        await screen.findByRole('heading', { name: "Share Robin's Profile with Cabin?" }),
      ).toBeVisible()
      expect(codes.lookUps).toHaveLength(1)
      await waitFor(() => expect(router.state.location.search).toEqual({ profile: ROBIN.id }))
      expect(router.history).toHaveLength(1)
    })

    it('shouldTellAPersonWhoMayNotShareWhoCanOpenTheLink', async () => {
      const codes = serveUntilOneIsPicked({ managed: [] })
      const { user } = renderAppAt(LINK)

      await user.click(await screen.findByRole('button', { name: 'Alex' }))

      expect(await heading('Alex')).toBeVisible()
      await noticed(ASK_A_MANAGER)
      expect(codes.lookUps).toEqual([])
    })
  })

  // Managing Sam's Personal Profile doesn't let anyone but Sam share it while it is unrestricted.
  it('shouldBeForThePersonsOwnProfileWhenTheWatchedOneIsNotTheirsToShare', async () => {
    const sam = { ...SAM, personalProfile: true }
    serveSettingsProfiles({ managed: [ALEX, sam], watching: sam, selectable: [ALEX, sam] })
    serveShares()
    const { router } = renderAppAt(LINK)

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ALEX.id }))
  })

  it('shouldSayNothingOfALinkWhenThePersonOpensSharingWithoutACode', async () => {
    serveSettingsProfiles({ managed: [] })
    renderAppAt(SHARING)

    expect(await heading('Alex')).toBeVisible()
    await screen.findByText("Your Profile's managers change these settings.")

    expect(screen.queryByText(ASK_A_MANAGER)).not.toBeInTheDocument()
  })

  // The link has led to Sharing, so what comes later has nothing to do with it.
  it('shouldSayNothingOfTheLinkWhenThePersonLeavesSharingLater', async () => {
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    serveShares()
    const { user } = renderAppAt(LINK)
    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })

    await choose(user, 'Robin, Watching now')

    expect(await heading('Robin')).toBeVisible()
    await screen.findByText("Robin's managers change these settings.")
    expect(screen.queryByText(ASK_A_MANAGER)).not.toBeInTheDocument()
  })

  it('shouldWaitForTheListWhenTheWatchedProfileTurnsOutNotToBeManaged', async () => {
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    serveShares()
    server.use(graphql.query('ManagedProfiles', networkFailure, { once: true }))
    const { router, user } = renderAppAt(LINK)
    await screen.findByText("Couldn't load the Profiles you manage.")
    await user.click(screen.getByRole('link', { name: 'Profile' }))
    await screen.findByText("Robin's managers change these settings.")

    act(() => router.history.back())
    await waitFor(() => expect(router.state.location.pathname).toBe(SHARING))
    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(router.state.location.search).toEqual({ profile: ALEX.id })
  })

  it('shouldBeForTheWatchedProfileWhenTheAccountManagesIt', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    serveShares()
    const { router } = renderAppAt(LINK)

    expect(
      await screen.findByRole('heading', { name: "Share Robin's Profile with Cabin?" }),
    ).toBeVisible()
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ROBIN.id }))
  })

  // The link can't say whom it is for, so the person may have to choose first.
  it('shouldGoWithThePersonWhoChoosesAnotherProfileToShare', async () => {
    serveSettingsProfiles()
    const { codes } = serveShares()
    const { user } = renderAppAt(LINK)
    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })

    await choose(user, 'Robin')

    expect(
      await screen.findByRole('heading', { name: "Share Robin's Profile with Cabin?" }),
    ).toBeVisible()
    expect(codes.previews).toEqual(
      [ALEX, ROBIN].map(({ id }) => ({
        profileId: id,
        shareCode: SHARE_CODE.replace('-', ''),
      })),
    )
  })

  it.each([
    ['sent', 'Share Profile'],
    ['left', 'Cancel'],
  ])('shouldBeOverForEveryProfileOnceTheRequestIs(%s)', async (_done, button) => {
    serveSettingsProfiles()
    serveShares()
    const { user } = renderAppAt(LINK)
    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    await user.click(screen.getByRole('button', { name: button }))
    await screen.findByRole('button', { name: 'Share with another Household' })

    await choose(user, 'Robin')

    await heading("Sharing Robin's Profile")
    expect(
      await screen.findByRole('button', { name: 'Share with another Household' }),
    ).toBeVisible()
    expect(screen.queryByTestId('share-form')).not.toBeInTheDocument()
  })
})

describe('a share code whose request was sent and never answered', () => {
  // The request may have been made and the code spent, so it is nobody else's to use, and nothing
  // can say that the request hasn't been sent.
  it.each([
    ['a link', `${sharingOf(ALEX)}&code=${SHARE_CODE}`],
    ['the person', sharingOf(ALEX)],
  ])('shouldGoToNoOtherProfileAndAskNothingWhenItCameFrom(%s)', async (_, address) => {
    serveSettingsProfiles()
    const { codes } = serveShares()
    server.use(graphql.mutation('RequestProfileShare', networkFailure))
    const { user } = renderAppAt(address)
    if (address === sharingOf(ALEX)) {
      await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
      await user.type(
        screen.getByRole('textbox', { name: 'Share code from the other Household' }),
        `${SHARE_CODE}{Enter}`,
      )
    }
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
    await screen.findByText(/^We couldn't tell whether your request was sent\./)

    await choose(user, 'Robin')

    expect(await heading("Sharing Robin's Profile")).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(
      await screen.findByRole('button', { name: 'Share with another Household' }),
    ).toBeVisible()
    expect(codes.lookUps).toHaveLength(1)
  })
})

describe('a share code that the person typed and did not send', () => {
  const QUESTION = { name: 'Discard the share code?' }

  async function typeACode() {
    serveSettingsProfiles()
    const asked = serveShares()
    const rendered = renderAppAt(sharingOf(ROBIN))
    await rendered.user.click(
      await screen.findByRole('button', { name: 'Share with another Household' }),
    )
    const field = screen.getByRole('textbox', { name: 'Share code from the other Household' })
    await rendered.user.type(field, SHARE_CODE)
    return { ...rendered, asked, field }
  }

  it('shouldNotBeLostWithoutAQuestionWhenThePersonChoosesAnotherProfile', async () => {
    const { router, user, field } = await typeACode()

    await choose(user, 'Sam, Belongs to Cabin')
    const question = await screen.findByRole('dialog', QUESTION)
    expect(
      within(question).getByText("Your request to share Robin's Profile hasn't been sent."),
    ).toBeVisible()
    await user.click(within(question).getByRole('button', { name: 'Keep editing' }))

    await waitFor(() => expect(screen.queryByRole('dialog', QUESTION)).not.toBeInTheDocument())
    expect(field).toHaveValue(SHARE_CODE)
    await waitFor(() => expect(field).toHaveFocus())
    expect(router.state.location.search).toEqual({ profile: ROBIN.id })
  })

  it.each([
    [
      'the review',
      shareCodeLookUpFixture(),
      { role: 'heading', name: "Share Robin's Profile with Cabin?" },
    ],
    [
      'a refusal',
      refusedShareCodeFixture(),
      {
        role: 'textbox',
        name: 'Share code from the other Household',
        description: new RegExp(SHARE_CODE_REFUSED),
      },
    ],
  ])(
    'shouldLeaveFocusInTheQuestionWhenTheServerAnswersAboutTheCodeWith(%s)',
    async (_what, answer, { role, ...shown }) => {
      const { user } = await typeACode()
      const lookUp = heldAnswer(answer)
      server.use(graphql.mutation('LookUpShareCode', lookUp.answer))
      await user.keyboard('{Enter}')
      await user.click(screen.getByRole('link', { name: 'Languages' }))
      const question = await screen.findByRole('dialog', QUESTION)
      const keepEditing = within(question).getByRole('button', { name: 'Keep editing' })
      await waitFor(() => expect(keepEditing).toHaveFocus())

      lookUp.release()
      const next = await screen.findByRole(role, { ...shown, hidden: true })

      expect(keepEditing).toHaveFocus()
      await user.click(keepEditing)
      await waitFor(() => expect(next).toHaveFocus())
    },
  )

  it('shouldNotHoldThePersonBackWhenTheSessionHasLostItsProfile', async () => {
    const { router } = await typeACode()
    server.use(graphql.query('Libraries', () => HttpResponse.json(PROFILE_REQUIRED)))

    comeBackOnline()

    await waitFor(() => expect(router.state.location.pathname).toBe('/select-profile'))
    expect(screen.queryByRole('dialog', QUESTION)).not.toBeInTheDocument()
  })

  it('shouldGoWhenThePersonDiscardsIt', async () => {
    const { user } = await typeACode()

    await choose(user, 'Sam, Belongs to Cabin')
    await user.click(
      within(await screen.findByRole('dialog', QUESTION)).getByRole('button', { name: 'Discard' }),
    )

    expect(await heading("Sharing Sam's Profile")).toBeVisible()
    expect(
      await screen.findByRole('button', { name: 'Share with another Household' }),
    ).toBeVisible()
    expect(screen.queryByTestId('share-form')).not.toBeInTheDocument()
  })

  it.each([
    ['opens another section', () => screen.getByRole('link', { name: 'Languages' })],
    ['leaves Profile settings', () => screen.getByRole('link', { name: 'Home' })],
  ])('shouldBeAskedAboutWhenThePerson(%s)', async (_what, wayOut) => {
    const { user, field } = await typeACode()

    await user.click(wayOut())

    expect(await screen.findByRole('dialog', QUESTION)).toBeVisible()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', QUESTION)).not.toBeInTheDocument())
    expect(field).toHaveValue(SHARE_CODE)
  })

  it('shouldNotBeAskedAboutOnceTheRequestIsSent', async () => {
    const { user, asked } = await typeACode()
    await user.keyboard('{Enter}')
    await screen.findByRole('heading', { name: "Share Robin's Profile with Cabin?" })
    await user.click(screen.getByRole('button', { name: 'Share Profile' }))
    await screen.findByText('Request sent to Cabin for an admin to review.')

    await choose(user, 'Sam, Belongs to Cabin')

    expect(await heading("Sharing Sam's Profile")).toBeVisible()
    expect(screen.queryByRole('dialog', QUESTION)).not.toBeInTheDocument()
    expect(asked.shareRequests).toHaveLength(1)
  })

  it('shouldNotHoldThePageWhenTheAccountNoLongerManagesTheProfile', async () => {
    const state = serveSettingsProfiles()
    serveShares()
    const { user } = renderAppAt(sharingOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
    await user.type(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
      'BCDF',
    )
    state.managed = [ALEX, SAM]

    comeBackOnline()

    expect(await heading('Sharing your Profile')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
    expect(screen.queryByRole('dialog', QUESTION)).not.toBeInTheDocument()
  })

  // The session that the code was typed for is over, so nothing could send the code any more.
  describe('once the session is another one', () => {
    const signIn = () => screen.findByRole('heading', { name: 'Sign in' })
    const pinOfAlex = () => screen.findByRole('heading', { name: /^Enter Alex.s PIN$/ })
    const openMenu = async ({ user }: ReturnType<typeof renderAppAt>) =>
      user.click(await screen.findByRole('button', { name: /^Profile menu/ }))

    async function typeHalfACode(watchingAs: 'p-alex' | 'p-leo' = 'p-alex') {
      const session = serveHouseholdSession({ alex: { pinConfigured: true }, watchingAs })
      serveShares()
      server.use(
        graphql.query('ManagedProfiles', () =>
          HttpResponse.json({
            data: managedProfilesFixture([
              { ...ALEX, id: 'p-alex', personalProfile: true },
              { ...ROBIN, id: 'p-leo', name: 'Leo' },
            ]),
          }),
        ),
        http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
      )
      const app = renderAppAt(SHARING)
      await app.user.click(
        await screen.findByRole('button', { name: 'Share with another Household' }),
      )
      const field = screen.getByRole('textbox', { name: 'Share code from the other Household' })
      await app.user.type(field, 'BCDF')
      expect(field).toHaveValue('BCDF')
      return { app, session }
    }

    it('shouldOpenSignInWithoutAQuestionWhenThePersonSignsOut', async () => {
      const { app } = await typeHalfACode()
      await openMenu(app)

      await app.user.click(screen.getByRole('button', { name: /sign out/i }))

      expect(await signIn()).toBeVisible()
      expect(app.router.state.location.pathname).toBe('/login')
    })

    it('shouldAskForThePinWithoutAQuestionWhenThePersonSwitchesTheHousehold', async () => {
      const { app, session } = await typeHalfACode()
      await openMenu(app)
      await app.user.click(screen.getByRole('button', { name: 'Switch Household' }))

      await app.user.click(screen.getByRole('button', { name: /^Cabin/ }))

      expect(await pinOfAlex()).toBeVisible()
      expect(session.requests).toEqual(['select-household Cabin'])
    })

    it('shouldAskForThePinWithoutAQuestionWhenThePersonSwitchesTheProfile', async () => {
      const { app } = await typeHalfACode('p-leo')
      await openMenu(app)

      await app.user.click(screen.getByRole('button', { name: /^Alex/ }))

      expect(await pinOfAlex()).toBeVisible()
      expect(screen.queryByRole('dialog', QUESTION)).not.toBeInTheDocument()
    })
  })
})
