import { screen, waitFor, within } from '@testing-library/react'
import { graphql } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { comeBackOnline, networkFailure } from '../test/graphqlResponses'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import {
  followingNotificationChanges,
  notificationEdge,
  notificationsChanged,
} from '../test/notificationFixtures'
import {
  ALEX_MANAGES,
  KIM_MANAGES,
  managerInvitation,
  type ManagerNode,
} from '../test/profileManagersFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'

const HOUR = 60 * 60 * 1000

const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const row = () => screen.findByRole('region', { name: 'Managers' })
/** The text of each card in the row. */
const listed = async () =>
  within(await row())
    .getAllByRole('listitem')
    .map(({ textContent }) => textContent)
const card = (name: string) =>
  waitFor(async () => {
    const cards = within(await row()).queryAllByRole('listitem')
    const found = cards.find((each) => within(each).queryByText(name))
    if (!found) throw new Error(`No card is about ${name}.`)
    return within(found)
  })

const SAM_MANAGES: ManagerNode = {
  ...KIM_MANAGES,
  accountId: '99999999-1111-1111-1111-111111111111',
  displayName: 'Sam Jones',
  source: 'DERIVED',
}

describe('who manages a Profile', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shouldListTheManagersInTheServersOrderAndMarkTheReader', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    renderAppAt(detailsOf(ROBIN))

    expect(await row()).toHaveTextContent(
      "A manager can change the settings of Robin's Profile and invite other managers.",
    )
    await card('Kim')
    expect(await listed()).toEqual([
      expect.stringContaining('AlexYou'),
      expect.stringMatching(/Kim$/),
    ])
  })

  it('shouldSayWhoseOwnAccountAManagerIs', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, { ...SAM, personalProfile: true }] })
    state.managers.set(SAM.id, [SAM_MANAGES, ALEX_MANAGES])
    renderAppAt(detailsOf(SAM))

    expect((await card('Sam Jones')).getByText("Sam's own Account")).toBeVisible()
    expect((await card('Alex')).queryByText(/own Account/)).not.toBeInTheDocument()
  })

  it('shouldSayWhatAManagerOfThePersonsOwnProfileCanDo', async () => {
    serveSettingsProfiles()
    renderAppAt(detailsOf(ALEX))

    expect(await row()).toHaveTextContent(
      'A manager can change the settings of your Profile and invite other managers.',
    )
  })

  it('shouldShowEachInvitationThatWaitsWithWhoSentItAndTheTimeLeft', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    state.invitations = [
      managerInvitation(),
      managerInvitation({
        id: 'invitation-to-lee',
        recipientEmail: 'lee@example.com',
        inviterAccountId: KIM_MANAGES.accountId,
        inviterDisplayName: 'Kim',
        expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(),
      }),
      managerInvitation({ id: 'to-another-profile', profileId: SAM.id, recipientEmail: 'x@y.zz' }),
    ]
    renderAppAt(detailsOf(ROBIN))

    const jo = await card('jo@example.com')
    expect(jo.getByText('You invited this person')).toBeVisible()
    expect(jo.getByText('Waiting for an answer')).toBeVisible()
    expect(jo.getByText('Expires in 7 days')).toBeVisible()
    const lee = await card('lee@example.com')
    expect(lee.getByText('Kim invited this person')).toBeVisible()
    expect(lee.getByText('Expires in 5 hours')).toBeVisible()
    expect(await listed()).toHaveLength(4)
  })

  it('shouldTakeAnInvitationOutOfTheListWhenItsTimeRunsOut', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    const state = serveSettingsProfiles()
    state.invitations = [
      managerInvitation({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
    ]
    renderAppAt(detailsOf(ROBIN))
    await card('jo@example.com')

    await vi.advanceTimersByTimeAsync(HOUR)

    await waitFor(() => expect(screen.queryByText('jo@example.com')).not.toBeInTheDocument())
  })

  it('shouldShowTheNewManagerOnceSomeoneAcceptsAnInvitation', async () => {
    const socket = serveGraphqlSocket()
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    renderAppAt(detailsOf(ROBIN))
    await card('jo@example.com')
    await followingNotificationChanges(socket)
    state.invitations = []
    state.managers.set(ROBIN.id, [ALEX_MANAGES, { ...KIM_MANAGES, displayName: 'Jo' }])

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([
        notificationEdge(
          {
            __typename: 'ProfileManagerInvitationAnsweredNotification',
            id: 'jo-accepted',
            message: '“Jo” now manages “Robin”.',
            latestEventAt: new Date().toISOString(),
            unread: true,
          },
          1,
        ),
      ]),
    )

    await card('Jo')
    expect(screen.queryByText('jo@example.com')).not.toBeInTheDocument()
  })

  it('shouldOfferRetryWhenTheManagersCannotBeRead', async () => {
    serveSettingsProfiles()
    server.use(graphql.query('ProfileManagers', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))

    expect(await within(await row()).findByRole('alert')).toHaveTextContent(
      "Couldn't load who manages Robin's Profile.",
    )
    await user.click(within(await row()).getByRole('button', { name: 'Retry' }))

    await card('Alex')
    expect(within(await row()).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldKeepTheLastListWhenAReadInTheBackgroundFails', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    renderAppAt(detailsOf(ROBIN))
    await card('Kim')
    const failed = vi.fn(networkFailure)
    server.use(graphql.query('ProfileManagers', failed))

    comeBackOnline()

    await waitFor(() => expect(failed).toHaveBeenCalled())
    await card('Kim')
  })

  it.each([
    ['only watches as it', { ...ROBIN, authority: undefined }],
    ['supervises it', { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }],
  ])('shouldNotNameTheManagersToSomeoneWho(%s)', async (_, robin) => {
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: robin,
      selectable: [ALEX, robin],
    })
    state.managers.set(ROBIN.id, [KIM_MANAGES])
    renderAppAt(detailsOf(ROBIN))

    await screen.findByRole('region', { name: 'Name' })
    await screen.findByRole('heading', { level: 1, name: 'Robin' })
    expect(screen.queryByRole('region', { name: 'Managers' })).not.toBeInTheDocument()
  })
})
