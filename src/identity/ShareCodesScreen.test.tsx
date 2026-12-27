import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { parse, valueFromASTUntyped, visit } from 'graphql'
import { delay, graphql, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HouseholdShareCodesQuery, IssueShareCodeMutation } from '../graphql/generated/graphql'
import {
  answerDelivered,
  answersInTurn,
  answerWith,
  comeBackOnline,
  failsOnceThen,
  heldAnswer,
  networkFailure,
  refusedWith,
} from '../test/graphqlResponses'
import { HOUSEHOLD_ID, meFixture, profileFixture } from '../test/meFixture'
import { renderAppAt, renderWithProviders } from '../test/render'
import { leaveForHomeAndReturn, type SettingsPage } from '../test/returnVisits'
import { server } from '../test/server'
import { SHARE_CODE } from '../test/shareCodeFixtures'
import { ShareCodesScreen } from './ShareCodesScreen'

type ShareCodeNode = HouseholdShareCodesQuery['householdShareCodes']['edges'][number]['node'] & {
  __typename: 'ShareCode'
}
type IssueRefusal = NonNullable<IssueShareCodeMutation['issueShareCode']>['userErrors'][number]

const CODES = '/settings/household/codes'
const SHARE_CODES: SettingsPage = {
  area: 'Smith Family settings',
  heading: 'Share codes',
  section: 'Share codes',
}
const CODE_ID = '99999999-9999-9999-9999-999999999999'
const ANOTHER_CODE_ID = '88888888-8888-8888-8888-888888888888'
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
// A local time, so that the page's date reads the same in every time zone.
const ISSUED_AT = new Date(2026, 10, 11, 9, 15)
// ADR 0024 lets a ServerAdmin set a Household's limit on live codes between 1 and 100.
const MOST_LIVE_CODES = 100
// The number of codes the server answers with when a read does not say how many it wants.
const SERVER_PAGE_SIZE = 100

function liveCode(overrides: Partial<ShareCodeNode> = {}): ShareCodeNode {
  return {
    __typename: 'ShareCode',
    id: CODE_ID,
    householdId: HOUSEHOLD_ID,
    status: 'LIVE',
    issuedAt: ISSUED_AT.toISOString(),
    expiresAt: new Date(Date.now() + 6 * DAY + HOUR).toISOString(),
    issuedByDisplayName: 'Sam',
    ...overrides,
  }
}

function codesData(codes: ShareCodeNode[] = []) {
  return {
    householdShareCodes: {
      __typename: 'ShareCodeConnection',
      edges: codes.map((node) => ({ __typename: 'ShareCodeEdge', node })),
    },
  }
}

function issued({ shareCode = liveCode() }: { shareCode?: ShareCodeNode } = {}) {
  return {
    issueShareCode: {
      __typename: 'IssueShareCodePayload',
      issued: { __typename: 'IssuedShareCode', code: SHARE_CODE, shareCode },
      userErrors: [],
    },
  }
}

function issueRefused(refusal: IssueRefusal) {
  return {
    issueShareCode: { __typename: 'IssueShareCodePayload', issued: null, userErrors: [refusal] },
  }
}

function withdrawn(shareCodeId = CODE_ID) {
  return {
    withdrawShareCode: {
      __typename: 'WithdrawShareCodePayload',
      shareCode: { __typename: 'ShareCode', id: shareCodeId, status: 'WITHDRAWN' },
      userErrors: [],
    },
  }
}

function withdrawRefused(message: string) {
  return {
    withdrawShareCode: {
      __typename: 'WithdrawShareCodePayload',
      shareCode: null,
      userErrors: [{ __typename: 'ShareCodeNotLiveError', message }],
    },
  }
}

function watchingAdmin() {
  return meFixture({ scope: 'profile', profiles: [profileFixture({ selected: true })] })
}

function serve(codes: ShareCodeNode[] = []) {
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: watchingAdmin() } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('IssuedShareCodeStatus', ({ variables }) =>
      HttpResponse.json({ data: { shareCode: liveCode({ id: variables.shareCodeId as string }) } }),
    ),
    graphql.query('HouseholdShareCodes', ({ variables }) => {
      expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
      return HttpResponse.json({ data: codesData(codes) })
    }),
  )
}

// Answers each read of the codes with the next list, and the last list from then on.
function serveInTurn(...lists: ShareCodeNode[][]) {
  serve()
  const handler = answersInTurn(...lists.map((codes) => answerWith(codesData(codes))))
  server.use(graphql.query('HouseholdShareCodes', handler.resolver))
  return handler
}

// Answers each read of the codes as the server does: the newest codes first, and only as many as
// the read's `first` asks for. An issue adds the issued code as the newest code. A withdrawal takes
// the withdrawn code out.
function serveHouseholdHolding(codes: ShareCodeNode[]) {
  let live = codes
  serve()
  server.use(
    graphql.query('HouseholdShareCodes', ({ query, variables }) => {
      let pageSize = SERVER_PAGE_SIZE
      visit(parse(query), {
        Argument({ name, value }) {
          if (name.value === 'first') pageSize = Number(valueFromASTUntyped(value, variables))
        },
      })
      return HttpResponse.json({ data: codesData(live.slice(0, pageSize)) })
    }),
    graphql.mutation('IssueShareCode', () => {
      live = [liveCode(), ...live]
      return HttpResponse.json({ data: issued() })
    }),
    graphql.mutation('WithdrawShareCode', ({ variables }) => {
      const shareCodeId = withdrawnCodeId(variables)
      live = live.filter((code) => code.id !== shareCodeId)
      return HttpResponse.json({ data: withdrawn(shareCodeId) })
    }),
  )
}

function serveIssue(answer: Parameters<typeof issued>[0] = {}) {
  server.use(
    graphql.query('IssuedShareCodeStatus', () =>
      HttpResponse.json({ data: { shareCode: answer.shareCode ?? liveCode() } }),
    ),
    graphql.mutation('IssueShareCode', ({ variables }) => {
      expect(variables).toEqual({ input: { householdId: HOUSEHOLD_ID } })
      return HttpResponse.json({ data: issued(answer) })
    }),
  )
}

function serveWithdraw() {
  server.use(
    graphql.mutation('WithdrawShareCode', ({ variables }) =>
      HttpResponse.json({ data: withdrawn(withdrawnCodeId(variables)) }),
    ),
  )
}

function withdrawnCodeId(variables: unknown): string {
  return (variables as { input: { shareCodeId: string } }).input.shareCodeId
}

// Issuing waits for the first read of the codes, so a test presses the button once the list loads.
async function pressIssue(user: ReturnType<typeof renderAppAt>['user']) {
  await screen.findByRole('region', { name: 'Live codes' })
  await user.click(screen.getByRole('button', { name: 'Issue a share code' }))
}

async function issue(user: ReturnType<typeof renderAppAt>['user']) {
  await pressIssue(user)
  return screen.findByText(SHARE_CODE)
}

// A change waits for the change before it, so a test presses Withdraw once the button allows it.
async function withdrawWhenAllowed(
  user: ReturnType<typeof renderAppAt>['user'],
  description: RegExp,
) {
  const live = screen.getByRole('region', { name: 'Live codes' })
  const withdraw = await within(live).findByRole('button', { name: 'Withdraw', description })
  await waitFor(() => expect(withdraw).toBeEnabled())
  await user.click(withdraw)
}

// Issues a code and holds the read after the issue, which keeps the issue button disabled until
// the test releases the read.
async function issueAndHoldTheReadAfterTheIssue() {
  const afterIssue = heldAnswer(codesData([liveCode()]))
  serve()
  const codes = answersInTurn(answerWith(codesData([])), afterIssue.answer)
  server.use(graphql.query('HouseholdShareCodes', codes.resolver))
  serveIssue()
  const { user } = renderAppAt(CODES)
  await issue(user)
  await waitFor(() => expect(codes.calls).toBe(2))
  return { user, release: afterIssue.release }
}

// The issued code takes the issue button's place, and the code's Withdraw button stays disabled
// until the read after the issue lands.
async function waitForTheReadAfterTheIssueToListTheCode() {
  const live = screen.getByRole('region', { name: 'Live codes' })
  const withdraw = await within(live).findByRole('button', { name: 'Withdraw' })
  await waitFor(() => expect(withdraw).toBeEnabled())
}

function failingClipboard(cause: Error) {
  return { writeText: () => Promise.reject(cause) }
}

/**
 * Gives the page the browser's older way to copy, which jsdom lacks, and answers what it copied. A
 * browser copies nothing without a selection, and copies the selection unless the page gives a text.
 */
function olderCopying({ refuses = false } = {}) {
  const clipboard = { text: '' }
  const execCommand = (command: string) => {
    const selected = document.getSelection()?.toString() ?? ''
    if (refuses || command !== 'copy' || selected === '') return false
    let given = ''
    const event = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), {
      clipboardData: { setData: (_type: string, text: string) => (given = text) },
    })
    clipboard.text = document.dispatchEvent(event) ? selected : given
    return true
  }
  Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })
  onTestFinished(() => void Reflect.deleteProperty(document, 'execCommand'))
  return clipboard
}

describe('Share codes', () => {
  it.each([
    [
      'SPENT',
      'Someone used this code to request sharing a Profile with Smith Family. Accept or decline it in Pending share requests.',
    ],
    ['WITHDRAWN', 'This share code was withdrawn. To share again, issue a new share code.'],
    ['EXPIRED', 'This share code expired. To share again, issue a new share code.'],
    [
      'INVALIDATED',
      'This share code was withdrawn because its issuer can no longer issue codes for Smith Family. To share again, issue a new share code.',
    ],
  ] as const)(
    'shouldKeepThePanelAndExplainItsEndWhenTheServerReports%s',
    async (status, message) => {
      const codes = serveInTurn([], [liveCode()], [])
      serveIssue()
      let currentStatus: ShareCodeNode['status'] = 'LIVE'
      const requestedIds: unknown[] = []
      server.use(
        graphql.query('IssuedShareCodeStatus', ({ variables }) => {
          requestedIds.push(variables.shareCodeId)
          return HttpResponse.json({ data: { shareCode: liveCode({ status: currentStatus }) } })
        }),
      )
      const { user } = renderAppAt(CODES)
      await issue(user)
      await waitFor(() => expect(codes.calls).toBe(2))
      currentStatus = status

      comeBackOnline()
      await waitFor(() => expect(codes.calls).toBe(3))

      expect(await screen.findByText(message)).toBeVisible()
      expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
      await user.click(screen.getByRole('button', { name: 'Done' }))
      expect(screen.queryByText(message)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Issue a share code' })).toHaveFocus()
      expect(requestedIds.length).toBeGreaterThan(0)
      expect(requestedIds.every((id) => id === CODE_ID)).toBe(true)
    },
  )

  it('shouldListShareCodesFirstAndThenTheRequestsTheyBringWhenHouseholdSettingsOpen', async () => {
    serve()
    renderAppAt(CODES)

    const menu = await screen.findByRole('navigation', { name: 'Smith Family settings' })
    const sections = within(menu)
      .getAllByRole('link')
      .map((link) => link.textContent)
    expect(sections).toEqual(['Share codes', 'Pending share requests', 'Shared with Smith Family'])
    expect(within(menu).getByRole('link', { name: 'Share codes' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    const page = screen.getByRole('region', { name: 'Share codes' })
    expect(
      await within(page).findByRole('heading', { level: 1, name: 'Share codes' }),
    ).toBeVisible()
  })

  it('shouldSayWhatACodeIsForWhenTheHouseholdHasNoLiveCodes', async () => {
    serve()
    renderAppAt(CODES)

    const live = await screen.findByRole('region', { name: 'Live codes' })
    expect(
      within(live).getByText(
        /^No live share codes\. To let someone in another Household request sharing a Profile with Smith Family, issue a share code and give it to them\.$/,
      ),
    ).toBeVisible()
    expect(within(live).queryByRole('listitem')).not.toBeInTheDocument()
  })

  it('shouldSayNothingOfWhatACodeIsForWhenTheHouseholdHasLiveCodes', async () => {
    serve([liveCode()])
    renderAppAt(CODES)

    await screen.findByRole('listitem')
    expect(screen.queryByText(/To let someone in another Household/)).not.toBeInTheDocument()
  })

  it('shouldListEachLiveCodeWithWhenAndByWhomItWasIssuedThenTheTimeItHasLeftWhenCodesAreLive', async () => {
    serve([
      // Issued a moment ago, so a little under its seven days are left.
      liveCode({ expiresAt: new Date(Date.now() + 7 * DAY - 5000).toISOString() }),
      liveCode({
        id: 'b',
        issuedByDisplayName: null,
        expiresAt: new Date(Date.now() + 3 * HOUR).toISOString(),
      }),
    ])
    renderAppAt(CODES)

    const live = await screen.findByRole('region', { name: 'Live codes' })
    const [first, second] = await within(live).findAllByRole('listitem')
    expect(within(first).getByText('Issued Nov 11, 2026 by Sam')).toBeVisible()
    expect(within(first).getByText('Expires in 7 days')).toBeVisible()
    expect(within(first).getByRole('button', { name: 'Withdraw' })).toHaveAccessibleDescription(
      'Issued Nov 11, 2026 by Sam Expires in 7 days',
    )
    expect(within(second).getByText('Issued Nov 11, 2026 by a deleted Account')).toBeVisible()
    expect(within(second).getByText('Expires in 3 hours')).toBeVisible()
    expect(within(live).queryByText(SHARE_CODE)).not.toBeInTheDocument()
  })

  it('shouldLetAnAdminWithdrawTheOldestCodeWhenTheHouseholdHoldsTheMostLiveCodesItMay', async () => {
    const newer = Array.from({ length: MOST_LIVE_CODES - 1 }, (_, index) =>
      liveCode({ id: `newer-${index}` }),
    )
    serveHouseholdHolding([...newer, liveCode({ id: 'oldest', issuedByDisplayName: 'Rae' })])
    const { user } = renderAppAt(CODES)

    const live = await screen.findByRole('region', { name: 'Live codes' })
    expect(await within(live).findAllByRole('listitem')).toHaveLength(MOST_LIVE_CODES)
    await user.click(
      within(live).getByRole('button', {
        name: 'Withdraw',
        description: /^Issued Nov 11, 2026 by Rae /,
      }),
    )

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Share code withdrawn.'),
    )
    expect(within(live).queryByText('Issued Nov 11, 2026 by Rae')).not.toBeInTheDocument()
    expect(within(live).getAllByRole('listitem')).toHaveLength(MOST_LIVE_CODES - 1)
  })

  it('shouldShowTheCodeOnceInPlaceOfTheIssueButtonWhenAnAdminIssuesOne', async () => {
    const codes = serveInTurn([], [liveCode()])
    serveIssue({
      shareCode: liveCode({ expiresAt: new Date(2099, 10, 18, 9, 15).toISOString() }),
    })
    const { user } = renderAppAt(CODES)

    const code = await issue(user)

    expect(code).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Issue a share code' })).not.toBeInTheDocument()
    expect(code).toHaveAccessibleDescription(
      'This is the only time the code is shown. It works until Nov 18, 2099, 9:15 AM.',
    )
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(codes.calls).toBe(2))
    expect(await screen.findByText('Issued Nov 11, 2026 by Sam')).toBeVisible()
  })

  it('shouldCopyTheCodeAndSaySoWithoutMovingFocusWhenThePersonCopiesIt', async () => {
    serveHouseholdHolding([])
    const { user } = renderAppAt(CODES)
    await issue(user)

    const copy = screen.getByRole('button', { name: 'Copy code' })
    await user.click(copy)

    expect(await screen.findByRole('status')).toHaveTextContent('Code copied.')
    expect(await navigator.clipboard.readText()).toBe(SHARE_CODE)
    expect(copy).toHaveFocus()
  })

  it('shouldSayTheCopyInAStatusThatWasThereBeforeWhenThePersonCopiesTheCode', async () => {
    serveHouseholdHolding([])
    const { user } = renderAppAt(CODES)
    await issue(user)
    // A screen reader hears a status whose text changes, not one that arrives with its text.
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()

    await user.click(screen.getByRole('button', { name: 'Copy code' }))

    await waitFor(() => expect(status).toHaveTextContent(/^Code copied\.$/))
  })

  it('shouldSayTheCopyAgainWhenThePersonCopiesTheCodeTwice', async () => {
    serveHouseholdHolding([])
    const { user } = renderAppAt(CODES)
    await issue(user)
    const copy = screen.getByRole('button', { name: 'Copy code' })
    await user.click(copy)
    const status = screen.getByRole('status')
    const first = await within(status).findByText('Code copied.')

    await user.click(copy)

    // The same words, written anew, so a screen reader says them again.
    await waitFor(() => expect(within(status).getByText('Code copied.')).not.toBe(first))
  })

  it('shouldCopyALinkThatOpensTheShareFormWithTheCodeWhenThePersonCopiesTheLink', async () => {
    serveHouseholdHolding([])
    const { user } = renderAppAt(CODES)
    await issue(user)

    await user.click(screen.getByRole('button', { name: 'Copy link' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Link copied.')
    expect(await navigator.clipboard.readText()).toBe(
      `https://streamarr.test/settings/profile/sharing?code=${SHARE_CODE}`,
    )
  })

  it.each([
    { because: 'the page has no HTTPS', clipboard: null },
    {
      because: 'the browser blocks the clipboard',
      clipboard: failingClipboard(new DOMException('Write permission denied.', 'NotAllowedError')),
    },
  ])(
    'shouldCopyTheCodeAndItsLinkTheOlderWayWhenTheClipboardCannotBeUsed($because)',
    async ({ clipboard }) => {
      const copied = olderCopying()
      serveHouseholdHolding([])
      const { user } = renderWithProviders(
        <ShareCodesScreen clipboard={clipboard} origin="https://streamarr.test" />,
      )
      await issue(user)
      const copyCode = screen.getByRole('button', { name: 'Copy code' })

      await user.click(copyCode)

      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Code copied.'))
      expect(copied.text).toBe(SHARE_CODE)
      expect(copyCode).toHaveFocus()

      await user.click(screen.getByRole('button', { name: 'Copy link' }))

      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Link copied.'))
      expect(copied.text).toBe(`https://streamarr.test/settings/profile/sharing?code=${SHARE_CODE}`)
      expect(document.getSelection()?.toString()).toBe('')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it('shouldSayWhyWhenTheBrowserRefusesTheOlderWayToCopyToo', async () => {
    olderCopying({ refuses: true })
    serveHouseholdHolding([])
    const { user } = renderWithProviders(
      <ShareCodesScreen clipboard={null} origin="https://streamarr.test" />,
    )
    await issue(user)

    await user.click(screen.getByRole('button', { name: 'Copy code' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't copy the code. This page uses HTTP, and your browser lets a page copy only over HTTPS. The code is selected, so you can copy it yourself.",
    )
    expect(document.getSelection()?.toString()).toBe(SHARE_CODE)
  })

  it.each([
    {
      because: 'the page has no HTTPS',
      clipboard: null,
      reason: 'This page uses HTTP, and your browser lets a page copy only over HTTPS.',
    },
    {
      because: 'the browser blocks it',
      clipboard: failingClipboard(new DOMException('Write permission denied.', 'NotAllowedError')),
      reason: 'Your browser blocked this site from using the clipboard.',
    },
    {
      because: 'the clipboard fails',
      clipboard: failingClipboard(new DOMException('The clipboard is busy.', 'DataError')),
      reason: 'Your browser could not reach the clipboard.',
    },
  ])(
    'shouldSayWhyAndSelectTheCodeWhenTheCodeOrItsLinkCannotBeCopied($because)',
    async ({ clipboard, reason }) => {
      serveHouseholdHolding([])
      const { user } = renderWithProviders(
        <ShareCodesScreen clipboard={clipboard} origin="https://streamarr.test" />,
      )
      await issue(user)

      await user.click(screen.getByRole('button', { name: 'Copy code' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        `Couldn't copy the code. ${reason} The code is selected, so you can copy it yourself.`,
      )
      expect(document.getSelection()?.toString()).toBe(SHARE_CODE)

      document.getSelection()?.removeAllRanges()
      await user.click(screen.getByRole('button', { name: 'Copy link' }))
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(
          `Couldn't copy the link. ${reason} The code is selected, so you can copy it and give that instead.`,
        ),
      )
      expect(document.getSelection()?.toString()).toBe(SHARE_CODE)
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    },
  )

  it('shouldTakeTheCodeAwayAndReturnToTheIssueButtonWhenTheAdminIsDone', async () => {
    serveHouseholdHolding([])
    const { user } = renderAppAt(CODES)
    await issue(user)

    await user.click(screen.getByRole('button', { name: 'Done' }))

    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Issue a share code' })).toHaveFocus()
  })

  it('shouldReturnToTheIssueButtonWhenTheAdminIsDoneBeforeTheReadAfterTheIssueArrives', async () => {
    const { user, release } = await issueAndHoldTheReadAfterTheIssue()

    await user.click(screen.getByRole('button', { name: 'Done' }))
    const issueAction = screen.getByRole('button', { name: 'Issue a share code' })
    expect(issueAction).toBeDisabled()
    release()

    await waitFor(() => expect(issueAction).toHaveFocus())
  })

  it('shouldLeaveFocusWhereTheAdminMovedItWhenTheReadAfterTheIssueArrivesAfterDone', async () => {
    const { user, release } = await issueAndHoldTheReadAfterTheIssue()
    await user.click(screen.getByRole('button', { name: 'Done' }))
    const pendingShareRequests = screen.getByRole('link', { name: 'Pending share requests' })
    act(() => pendingShareRequests.focus())

    release()

    const issueAction = screen.getByRole('button', { name: 'Issue a share code' })
    await waitFor(() => expect(issueAction).toBeEnabled())
    expect(pendingShareRequests).toHaveFocus()
  })

  it('shouldKeepTheCodeOutOfTheCacheTheAddressAndTheBrowsersStorageWhenACodeIsIssued', async () => {
    serveHouseholdHolding([])
    const { user, router, apolloClient } = renderAppAt(CODES)

    await issue(user)

    const letters = SHARE_CODE.slice(0, 4)
    expect(JSON.stringify(apolloClient.cache.extract())).not.toContain(letters)
    expect(router.state.location.href).not.toContain(letters)
    expect(JSON.stringify({ ...localStorage })).not.toContain(letters)
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(letters)
  })

  it('shouldShowTheServersWordsAndKeepIssueAvailableWhenTheHouseholdIsAtItsLiveCodeLimit', async () => {
    serve()
    server.use(
      graphql.mutation('IssueShareCode', () =>
        HttpResponse.json({
          data: issueRefused({
            __typename: 'ShareCodeLimitReachedError',
            message: 'Withdraw a code before issuing another.',
          }),
        }),
      ),
    )
    const { user } = renderAppAt(CODES)

    await pressIssue(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Withdraw a code before issuing another\.$/,
    )
    expect(screen.queryByRole('button', { name: 'Copy code' })).not.toBeInTheDocument()
    const issue = screen.getByRole('button', { name: 'Issue a share code' })
    expect(issue).toBeEnabled()
    expect(issue).toHaveAccessibleDescription('Withdraw a code before issuing another.')
  })

  it('shouldListTheCodesToWithdrawWhenOthersHaveTakenTheHouseholdToItsLimit', async () => {
    serveInTurn([], [liveCode({ issuedByDisplayName: 'Mara' })])
    server.use(
      graphql.mutation('IssueShareCode', () =>
        HttpResponse.json({
          data: issueRefused({
            __typename: 'ShareCodeLimitReachedError',
            message: 'Withdraw a code before issuing another.',
          }),
        }),
      ),
    )
    const { user } = renderAppAt(CODES)

    await pressIssue(user)

    const live = await screen.findByRole('region', { name: 'Live codes' })
    expect(await within(live).findByText(/Mara/)).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Withdraw a code before issuing another.')
  })

  it('shouldShowTheServersWordsWhenTheServerRejectsTheIssue', async () => {
    serve()
    server.use(
      graphql.mutation('IssueShareCode', () =>
        HttpResponse.json({
          errors: [
            {
              message: 'Only an admin of Smith Family may issue share codes.',
              extensions: { code: 'FORBIDDEN' },
            },
          ],
        }),
      ),
    )
    const { user } = renderAppAt(CODES)

    await pressIssue(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Only an admin of Smith Family may issue share codes\.$/,
    )
  })

  it('shouldTakeOutACodeWhenItsTimeRunsOutWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve([liveCode({ expiresAt: new Date(Date.now() + HOUR).toISOString() })])
    renderAppAt(CODES)
    await screen.findByRole('button', { name: 'Withdraw' })

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument()
  })

  it('shouldWithdrawTheCodeAtOnceAndSaySoWhenThePersonWithdrawsIt', async () => {
    const codes = serveInTurn([liveCode()], [])
    server.use(
      graphql.mutation('WithdrawShareCode', ({ variables }) => {
        expect(variables).toEqual({ input: { shareCodeId: CODE_ID } })
        return HttpResponse.json({ data: withdrawn() })
      }),
    )
    const { user } = renderAppAt(CODES)

    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Share code withdrawn.'),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(codes.calls).toBe(2)
    expect(screen.getByRole('heading', { level: 1, name: 'Share codes' })).toHaveFocus()
  })

  it('shouldShowTheServersWordsAndReadTheCodesAgainWhenWithdrawingIsRefused', async () => {
    const codes = serveInTurn([liveCode()], [])
    server.use(
      graphql.mutation('WithdrawShareCode', () =>
        HttpResponse.json({ data: withdrawRefused('That share code no longer works.') }),
      ),
    )
    const { user } = renderAppAt(CODES)

    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^That share code no longer works\.$/,
    )
    await waitFor(() => expect(codes.calls).toBe(2))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it.each([
    [
      'is lost',
      networkFailure,
      'The connection dropped before this page got the share code. If a new code is listed below, withdraw it and issue another one.',
    ],
    [
      'breaks off',
      () =>
        new HttpResponse('{"data":{"issueSh', { headers: { 'Content-Type': 'application/json' } }),
      'The connection dropped before this page got the share code. If a new code is listed below, withdraw it and issue another one.',
    ],
    // The proxy answers in place of the server, which may have issued the code all the same.
    [
      'is lost behind the proxy',
      () => new HttpResponse(null, { status: 502 }),
      'The connection dropped before this page got the share code. If a new code is listed below, withdraw it and issue another one.',
    ],
    [
      'says nothing of the code',
      () => HttpResponse.json({ data: { issueShareCode: null } }),
      "Couldn't issue a share code.",
    ],
    [
      'is an error of the server',
      () => new HttpResponse(null, { status: 503 }),
      "Couldn't issue a share code.",
    ],
  ])('shouldListTheCodeThatTheServerIssuedWhenItsAnswer(%s)', async (_what, answer, sentence) => {
    const codes: ShareCodeNode[] = []
    serve(codes)
    server.use(
      graphql.mutation('IssueShareCode', () => {
        codes.push(liveCode({ issuedByDisplayName: 'Ana' }))
        return answer()
      }),
    )
    const { user } = renderAppAt(CODES)
    await screen.findByText(/^No live share codes\./)

    await user.click(screen.getByRole('button', { name: 'Issue a share code' }))

    expect(await screen.findByText(sentence)).toBeVisible()
    expect(await screen.findByText(/by Ana$/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled()
  })

  it('shouldTakeTheCodeOffTheListWhenTheServerWithdrewItButItsAnswerIsLost', async () => {
    const codes = serveInTurn([liveCode()], [])
    server.use(graphql.mutation('WithdrawShareCode', networkFailure))
    const { user } = renderAppAt(CODES)

    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(await screen.findByRole('status')).toHaveTextContent('That share code no longer works.')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Share codes' })).toHaveFocus()
    expect(codes.calls).toBe(2)
  })

  it('shouldKeepTheCodesOnScreenWhenTheServerCannotBeReachedForAWithdrawal', async () => {
    const codes = { calls: 0, answer: answerWith(codesData([liveCode()])) }
    serve()
    server.use(
      graphql.query('HouseholdShareCodes', () => {
        codes.calls += 1
        return codes.answer()
      }),
      graphql.mutation('WithdrawShareCode', () => {
        codes.answer = networkFailure
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(CODES)
    const withdraw = await screen.findByRole('button', { name: 'Withdraw' })
    const readsBefore = codes.calls

    await user.click(withdraw)
    await waitFor(() => expect(codes.calls).toBeGreaterThan(readsBefore))

    // Withdraw takes another try only once the read has failed.
    await waitFor(() => expect(withdraw).toBeEnabled())
    expect(withdraw).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(/^Couldn't withdraw the share code\.$/)
  })

  it('shouldSayThatTheCodeNoLongerWorksWhenItRunsOutAfterItsWithdrawalAndTheReadAfterItAreLost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve([liveCode({ expiresAt: new Date(Date.now() + HOUR).toISOString() })])
    server.use(
      graphql.mutation('WithdrawShareCode', () => {
        server.use(graphql.query('HouseholdShareCodes', networkFailure))
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(CODES)
    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))
    expect(await screen.findByText("Couldn't withdraw the share code.")).toBeVisible()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled())

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(screen.queryByText("Couldn't withdraw the share code.")).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('That share code no longer works.')
  })

  it('shouldNotSayACodeNoLongerWorksWhenTheAdminIssuesOneAfterALostWithdrawal', async () => {
    const other = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    serve()
    const codes = answersInTurn(
      answerWith(codesData([other])),
      networkFailure,
      answerWith(codesData([liveCode()])),
    )
    server.use(
      graphql.query('HouseholdShareCodes', codes.resolver),
      graphql.mutation('WithdrawShareCode', networkFailure),
    )
    serveIssue()
    const { user } = renderAppAt(CODES)
    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))
    await waitFor(() => expect(codes.calls).toBe(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled())

    await issue(user)
    expect(await screen.findByText('Issued Nov 11, 2026 by Sam')).toBeVisible()

    expect(screen.queryByText('Issued Nov 11, 2026 by Ana')).not.toBeInTheDocument()
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldTakeTheIssuedCodeAwayWhenItsLostWithdrawalWentThroughAndItsStatusCannotBeRead', async () => {
    const withdrawal = { done: false }
    serve()
    serveIssue()
    server.use(
      graphql.query('HouseholdShareCodes', () =>
        HttpResponse.json({ data: codesData(withdrawal.done ? [] : [liveCode()]) }),
      ),
      graphql.query('IssuedShareCodeStatus', () =>
        withdrawal.done ? networkFailure() : HttpResponse.json({ data: { shareCode: liveCode() } }),
      ),
      graphql.mutation('WithdrawShareCode', () => {
        withdrawal.done = true
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)

    expect(await screen.findByText('That share code no longer works.')).toBeVisible()
    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
    expect(screen.queryByText("Couldn't withdraw the share code.")).not.toBeInTheDocument()
  })

  it('shouldSayThatTheCodeNoLongerWorksWhenOnlyItsStatusTellsOfTheLostWithdrawal', async () => {
    serve()
    serveIssue()
    const codes = answersInTurn(
      answerWith(codesData([])),
      answerWith(codesData([liveCode()])),
      networkFailure,
    )
    let status: ShareCodeNode['status'] = 'LIVE'
    server.use(
      graphql.query('HouseholdShareCodes', codes.resolver),
      graphql.query('IssuedShareCodeStatus', () =>
        HttpResponse.json({ data: { shareCode: liveCode({ status }) } }),
      ),
      graphql.mutation('WithdrawShareCode', () => {
        status = 'WITHDRAWN'
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)

    expect(await screen.findByText(/This share code was withdrawn/)).toBeVisible()
    expect(await screen.findByText('That share code no longer works.')).toBeVisible()
    expect(screen.queryByText("Couldn't withdraw the share code.")).not.toBeInTheDocument()
  })

  it('shouldKeepTheIssuedCodeWhenTheLostWithdrawalOfAnotherCodeWentThrough', async () => {
    const other = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    serveInTurn([other], [liveCode(), other], [liveCode()])
    serveIssue()
    server.use(graphql.mutation('WithdrawShareCode', networkFailure))
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Ana /)

    expect(await screen.findByText('That share code no longer works.')).toBeVisible()
    expect(screen.queryByText('Issued Nov 11, 2026 by Ana')).not.toBeInTheDocument()
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('shouldSayTheIssuedCodesStatusCouldNotBeCheckedWhenAnOutageMeetsItsWithdrawal', async () => {
    const outage = { on: false }
    serve()
    serveIssue()
    server.use(
      graphql.query('HouseholdShareCodes', () =>
        outage.on ? networkFailure() : HttpResponse.json({ data: codesData([liveCode()]) }),
      ),
      graphql.query('IssuedShareCodeStatus', () =>
        outage.on ? networkFailure() : HttpResponse.json({ data: { shareCode: liveCode() } }),
      ),
      graphql.mutation('WithdrawShareCode', () => {
        outage.on = true
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)

    expect(await screen.findByText("Couldn't check the share code's status.")).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.getByText("Couldn't withdraw the share code.")).toBeVisible()
  })

  it('shouldKeepTheServersWordsWhenItRejectsTheWithdrawalAndTheCodeLeavesTheList', async () => {
    serveInTurn([liveCode()], [])
    server.use(
      graphql.mutation('WithdrawShareCode', () =>
        refusedWith('Only an admin of Smith Family may withdraw this code.'),
      ),
    )
    const { user } = renderAppAt(CODES)

    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent(
      /^Only an admin of Smith Family may withdraw this code\.$/,
    )
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('shouldNotSayTheCodeWasWithdrawnWhenTheAnswerSaysNothingOfTheWithdrawal', async () => {
    serve([liveCode()])
    server.use(
      graphql.mutation('WithdrawShareCode', () =>
        HttpResponse.json({ data: { withdrawShareCode: null } }),
      ),
    )
    const { user } = renderAppAt(CODES)

    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Couldn't withdraw the share code\.$/,
    )
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('shouldKeepThePanelWithTheWithdrawalReasonWhenAnAdminWithdrawsThatCode', async () => {
    serveInTurn([], [liveCode()], [])
    serveIssue()
    serveWithdraw()
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)

    expect(
      await screen.findByText(
        'This share code was withdrawn. To share again, issue a new share code.',
      ),
    ).toBeVisible()
    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
  })

  it('shouldTakeTheIssuedCodeAwayWhenTheServerSaysThatCodeNoLongerWorks', async () => {
    // Another admin withdrew the code after this page listed it.
    serveInTurn([], [liveCode()], [])
    serveIssue()
    server.use(
      graphql.mutation('WithdrawShareCode', () =>
        HttpResponse.json({ data: withdrawRefused('That share code no longer works.') }),
      ),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^That share code no longer works\.$/,
    )
    await waitFor(() => expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
  })

  it('shouldKeepTheIssuedCodeWhenAnAdminWithdrawsAnotherCode', async () => {
    const anasCode = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    serveInTurn([anasCode], [liveCode(), anasCode], [liveCode()])
    serveIssue()
    serveWithdraw()
    const { user } = renderAppAt(CODES)
    await issue(user)

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Ana /)

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Share code withdrawn.'),
    )
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('shouldKeepTheCodeWhenTheLiveListOmitsItButTheStatusStillSaysItWorks', async () => {
    const codes = serveInTurn([], [liveCode()], [])
    serveIssue()
    const { user } = renderAppAt(CODES)
    await issue(user)
    await waitForTheReadAfterTheIssueToListTheCode()

    comeBackOnline()

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(codes.calls).toBe(3)
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('shouldExplainAUsedCodeWhenNoLiveListEverContainedIt', async () => {
    const status = heldAnswer({ shareCode: liveCode({ status: 'SPENT' }) })
    serve()
    serveIssue()
    server.use(graphql.query('IssuedShareCodeStatus', status.answer))
    const { user } = renderAppAt(CODES)
    await issue(user)

    status.release()

    expect(await screen.findByText(/Someone used this code/)).toBeVisible()
    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
  })

  it.each(['inside', 'outside'] as const)(
    'shouldKeepFocus%sThePanelWhenTheCodeEnds',
    async (where) => {
      serveInTurn([], [liveCode()], [])
      serveIssue()
      let status: ShareCodeNode['status'] = 'LIVE'
      server.use(
        graphql.query('IssuedShareCodeStatus', () =>
          HttpResponse.json({ data: { shareCode: liveCode({ status }) } }),
        ),
      )
      const { user } = renderAppAt(CODES)
      const code = await issue(user)
      await waitForTheReadAfterTheIssueToListTheCode()
      if (where === 'outside') act(() => code.blur())
      status = 'SPENT'

      comeBackOnline()

      const explanation = await screen.findByText(/Someone used this code/)
      expect(where === 'inside' ? explanation : document.body).toHaveFocus()
    },
  )

  it('shouldTakeAUsedCodeOutOfTheListWhenOnlyItsStatusHasBeenReadAgain', async () => {
    serveInTurn([], [liveCode()])
    serveIssue()
    const status = answersInTurn(
      networkFailure,
      answerWith({ shareCode: liveCode({ status: 'SPENT' }) }),
    )
    server.use(graphql.query('IssuedShareCodeStatus', status.resolver))
    const { user } = renderAppAt(CODES)
    await issue(user)
    await waitForTheReadAfterTheIssueToListTheCode()

    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(await screen.findByText(/Someone used this code/)).toBeVisible()
    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Withdraw/ })).not.toBeInTheDocument()
  })

  // A screen reader hears a change of a live region, and not one that arrives with its words.
  it('shouldSayTheEndOfTheCodeInALiveRegionThatHeldTheCode', async () => {
    serve()
    serveIssue()
    let status: ShareCodeNode['status'] = 'LIVE'
    server.use(
      graphql.query('IssuedShareCodeStatus', () =>
        HttpResponse.json({ data: { shareCode: liveCode({ status }) } }),
      ),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)
    const shown = screen.getByText(SHARE_CODE)
    expect(shown).toHaveAttribute('aria-live', 'polite')
    status = 'SPENT'

    comeBackOnline()

    await waitFor(() => expect(shown).toHaveTextContent(/^Someone used this code/))
  })

  it('shouldFocusTheExplanationWhenTheCodeEndsWhileACopyActionHasFocus', async () => {
    serve()
    serveIssue()
    let status: ShareCodeNode['status'] = 'LIVE'
    server.use(
      graphql.query('IssuedShareCodeStatus', () =>
        HttpResponse.json({ data: { shareCode: liveCode({ status }) } }),
      ),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)
    act(() => screen.getByRole('button', { name: 'Copy link' }).focus())
    status = 'SPENT'

    comeBackOnline()

    expect(await screen.findByText(/Someone used this code/)).toHaveFocus()
  })

  it('shouldLeaveTheFocusOnDoneWhenTheCodeEnds', async () => {
    serve()
    serveIssue()
    let status: ShareCodeNode['status'] = 'LIVE'
    server.use(
      graphql.query('IssuedShareCodeStatus', () =>
        HttpResponse.json({ data: { shareCode: liveCode({ status }) } }),
      ),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)
    act(() => screen.getByRole('button', { name: 'Done' }).focus())
    status = 'SPENT'

    comeBackOnline()

    expect(await screen.findByText(/Someone used this code/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus()
  })

  it('shouldKeepAUsedCodeOutOfTheListWhenAReadFromBeforeAnswersAfterItsStatus', async () => {
    const before = heldAnswer(codesData([liveCode()]))
    const reads = answersInTurn(answerWith(codesData([])), before.answer)
    serve()
    serveIssue()
    const status = answersInTurn(
      networkFailure,
      answerWith({ shareCode: liveCode({ status: 'SPENT' }) }),
    )
    server.use(
      graphql.query('HouseholdShareCodes', reads.resolver),
      graphql.query('IssuedShareCodeStatus', status.resolver),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    await screen.findByText(/Someone used this code/)

    before.release()

    await user.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Issue a share code' })).toBeEnabled(),
    )
    expect(screen.queryByRole('button', { name: /^Withdraw/ })).not.toBeInTheDocument()
    expect(screen.getByText(/^No live share codes\./)).toBeVisible()
  })

  it('shouldKeepThePanelWithoutTheCodeWhenItsStatusIsNoLongerVisible', async () => {
    const status = heldAnswer({ shareCode: null })
    serve()
    serveIssue()
    server.use(graphql.query('IssuedShareCodeStatus', status.answer))
    const { user } = renderAppAt(CODES)
    await issue(user)

    status.release()

    expect(await screen.findByText(/This share code is no longer available/)).toBeVisible()
    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
  })

  it('shouldExplainTheEndedCodeWhenRetryingItsFailedStatusReadSucceeds', async () => {
    serve()
    serveIssue()
    const status = answersInTurn(
      networkFailure,
      answerWith({ shareCode: liveCode({ status: 'SPENT' }) }),
    )
    server.use(graphql.query('IssuedShareCodeStatus', status.resolver))
    const { user } = renderAppAt(CODES)
    await issue(user)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't check the share code's status.",
    )

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText(/Someone used this code/)).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
  })

  it('shouldCheckTheServerForTheRealReasonWhenTheShownCodeReachesItsDeadline', async () => {
    const expiresAt = new Date(Date.now() + HOUR).toISOString()
    serve()
    serveIssue({ shareCode: liveCode({ expiresAt }) })
    let status: ShareCodeNode['status'] = 'LIVE'
    server.use(
      graphql.query('IssuedShareCodeStatus', () =>
        HttpResponse.json({ data: { shareCode: liveCode({ status, expiresAt }) } }),
      ),
    )
    renderAppAt(CODES)
    await screen.findByRole('region', { name: 'Live codes' })
    vi.useFakeTimers()
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Issue a share code' }))
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(screen.getByText(SHARE_CODE)).toBeVisible()
      status = 'SPENT'

      await act(async () => vi.advanceTimersByTimeAsync(HOUR))
    } finally {
      vi.useRealTimers()
    }

    expect(await screen.findByText(/Someone used this code/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
    expect(screen.queryByText(/This share code expired/)).not.toBeInTheDocument()
  })

  // The server works out that a code expired as it reads, so a use that began in time can land later.
  it('shouldSayThatTheCodeWasUsedWhenTheServerFirstSaidThatItExpired', async () => {
    const expiresAt = new Date(Date.now() + HOUR).toISOString()
    serve()
    serveIssue({ shareCode: liveCode({ expiresAt }) })
    let status: ShareCodeNode['status'] = 'LIVE'
    server.use(
      graphql.query('IssuedShareCodeStatus', () =>
        HttpResponse.json({ data: { shareCode: liveCode({ status, expiresAt }) } }),
      ),
    )
    renderAppAt(CODES)
    await screen.findByRole('region', { name: 'Live codes' })
    vi.useFakeTimers()
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Issue a share code' }))
        await vi.advanceTimersByTimeAsync(100)
      })
      status = 'EXPIRED'
      await act(async () => vi.advanceTimersByTimeAsync(HOUR))
    } finally {
      vi.useRealTimers()
    }
    await screen.findByText(/This share code expired/)
    status = 'SPENT'

    comeBackOnline()

    expect(await screen.findByText(/Someone used this code/)).toBeVisible()
    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
  })

  it('shouldLetNobodyCopyACodeWhoseTimeRanOutWhenItsStatusCannotBeRead', async () => {
    const expiresAt = new Date(Date.now() + HOUR).toISOString()
    serve()
    serveIssue({ shareCode: liveCode({ expiresAt }) })
    const status = answersInTurn(answerWith({ shareCode: liveCode({ expiresAt }) }), networkFailure)
    server.use(graphql.query('IssuedShareCodeStatus', status.resolver))
    renderAppAt(CODES)
    await screen.findByRole('region', { name: 'Live codes' })
    vi.useFakeTimers()
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Issue a share code' }))
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(screen.getByText(SHARE_CODE)).toBeVisible()

      await act(async () => vi.advanceTimersByTimeAsync(HOUR))
    } finally {
      vi.useRealTimers()
    }

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
  })

  it.each(['open', 'closed'] as const)(
    'shouldReadAfterThePendingDeadlineCheckOnlyWhenThePanelIs%s',
    async (panel) => {
      const expiresAt = new Date(Date.now() + HOUR).toISOString()
      const beforeExpiry = heldAnswer({ shareCode: liveCode({ expiresAt }) })
      const status = answersInTurn(
        beforeExpiry.answer,
        answerWith({ shareCode: liveCode({ status: 'SPENT', expiresAt }) }),
      )
      serve()
      serveIssue({ shareCode: liveCode({ expiresAt }) })
      server.use(graphql.query('IssuedShareCodeStatus', status.resolver))
      renderAppAt(CODES)
      await screen.findByRole('region', { name: 'Live codes' })
      vi.useFakeTimers()
      try {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Issue a share code' }))
          await vi.advanceTimersByTimeAsync(100)
        })
        expect(screen.getByText(SHARE_CODE)).toBeVisible()
        expect(status.calls).toBe(1)

        await act(async () => vi.advanceTimersByTimeAsync(HOUR))
        expect(status.calls).toBe(1)
        // Past its time the code can't work, so nobody can copy it while the check is on its way.
        expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
        if (panel === 'closed') {
          await act(() => fireEvent.click(screen.getByRole('button', { name: 'Done' })))
        }
        await act(async () => {
          beforeExpiry.release()
          await vi.advanceTimersByTimeAsync(100)
        })
      } finally {
        vi.useRealTimers()
      }

      if (panel === 'closed') {
        expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument()
        expect(status.calls).toBe(1)
        return
      }
      expect(await screen.findByText(/Someone used this code/)).toBeVisible()
      expect(status.calls).toBe(2)
      expect(screen.getByRole('button', { name: 'Copy code' })).toBeDisabled()
    },
  )

  it('shouldStopReadingTheCodeWhenDoneClosesThePanelDuringAWithdrawalRead', async () => {
    const beforeWithdrawal = heldAnswer({ shareCode: liveCode() })
    const requestedIds: unknown[] = []
    serveInTurn([], [liveCode()], [])
    serveIssue()
    serveWithdraw()
    server.use(
      graphql.query('IssuedShareCodeStatus', ({ variables }) => {
        requestedIds.push(variables.shareCodeId)
        return beforeWithdrawal.answer()
      }),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)
    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)
    expect(await screen.findByText(/This share code was withdrawn/)).toBeVisible()
    expect(requestedIds).toEqual([CODE_ID])

    await user.click(screen.getByRole('button', { name: 'Done' }))
    beforeWithdrawal.release()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Issue a share code' })).toBeEnabled(),
    )
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument()
    expect(requestedIds).toEqual([CODE_ID])
  })

  it('shouldKeepTheIssuedCodeWhenTheReadAfterTheIssueFails', async () => {
    serve()
    const codes = answersInTurn(answerWith(codesData([])), networkFailure)
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveIssue()
    const { user } = renderAppAt(CODES)
    await issue(user)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load share codes.")
    expect(codes.calls).toBe(2)
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('shouldKeepTheCodeWhenARetryOfTheLiveListDoesNotListIt', async () => {
    serve()
    const codes = answersInTurn(
      answerWith(codesData([])),
      networkFailure,
      answerWith(codesData([])),
    )
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveIssue()
    const { user } = renderAppAt(CODES)
    await issue(user)
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load share codes.")

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
    expect(codes.calls).toBe(3)
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('shouldKeepTheIssuedCodeWhenAReadFromBeforeTheIssueArrivesAfterAFailedRead', async () => {
    const issuedNow = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    const fromBefore = heldAnswer(codesData([]))
    serve()
    const codes = answersInTurn(
      answerWith(codesData([liveCode()])),
      networkFailure,
      fromBefore.answer,
      answerWith(codesData([issuedNow])),
    )
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveWithdraw()
    serveIssue({ shareCode: issuedNow })
    const { user } = renderAppAt(CODES)
    // The read after the withdrawal fails. Coming back online then reads the codes again, and that
    // read is still on its way when the admin issues a code.
    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load share codes.")
    comeBackOnline()
    await waitFor(() => expect(codes.calls).toBe(3))

    await user.click(screen.getByRole('button', { name: 'Issue a share code' }))
    await screen.findByText(SHARE_CODE)
    fromBefore.release()

    expect(await screen.findByText('Issued Nov 11, 2026 by Ana')).toBeVisible()
    expect(codes.calls).toBe(4)
    expect(screen.getByText(SHARE_CODE)).toBeVisible()
  })

  it('shouldWaitToIssueACodeWhenAWithdrawalOrTheReadAfterItIsOnItsWay', async () => {
    const issuedLater = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    const afterWithdrawal = heldAnswer(codesData([]))
    serve()
    const codes = answersInTurn(
      answerWith(codesData([liveCode()])),
      afterWithdrawal.answer,
      answerWith(codesData([issuedLater])),
    )
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveWithdraw()
    serveIssue({ shareCode: issuedLater })
    const { user } = renderAppAt(CODES)

    await user.click(await screen.findByRole('button', { name: 'Withdraw' }))
    await waitFor(() => expect(codes.calls).toBe(2))

    const issueAction = screen.getByRole('button', { name: 'Issue a share code' })
    expect(issueAction).toBeDisabled()
    afterWithdrawal.release()
    await waitFor(() => expect(issueAction).toBeEnabled())
    await issue(user)
    expect(await screen.findByText('Issued Nov 11, 2026 by Ana')).toBeVisible()
  })

  it('shouldWaitToWithdrawACodeWhenAnIssueOrTheReadAfterItIsOnItsWay', async () => {
    const issuedNow = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    const afterIssue = heldAnswer(codesData([liveCode(), issuedNow]))
    serve()
    const codes = answersInTurn(
      answerWith(codesData([liveCode()])),
      afterIssue.answer,
      answerWith(codesData([issuedNow])),
    )
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveIssue({ shareCode: issuedNow })
    serveWithdraw()
    const { user } = renderAppAt(CODES)

    await issue(user)
    await waitFor(() => expect(codes.calls).toBe(2))

    const withdrawSamsCode = screen.getByRole('button', { name: 'Withdraw' })
    expect(withdrawSamsCode).toBeDisabled()
    afterIssue.release()
    await waitFor(() => expect(withdrawSamsCode).toBeEnabled())
    await user.click(withdrawSamsCode)
    await waitFor(() =>
      expect(screen.queryByText('Issued Nov 11, 2026 by Sam')).not.toBeInTheDocument(),
    )
    expect(screen.getByText('Issued Nov 11, 2026 by Ana')).toBeVisible()
  })

  it('shouldWaitToIssueACodeWhenTheFirstReadOfTheCodesIsOnItsWay', async () => {
    const issuedNow = liveCode({ id: ANOTHER_CODE_ID, issuedByDisplayName: 'Ana' })
    const firstRead = heldAnswer(codesData([]))
    serve()
    const codes = answersInTurn(firstRead.answer, answerWith(codesData([issuedNow])))
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveIssue({ shareCode: issuedNow })
    const { user } = renderAppAt(CODES)

    const issueAction = await screen.findByRole('button', { name: 'Issue a share code' })
    await waitFor(() => expect(codes.calls).toBe(1))
    expect(issueAction).toBeDisabled()
    firstRead.release()
    await waitFor(() => expect(issueAction).toBeEnabled())
    await issue(user)
    expect(await screen.findByText('Issued Nov 11, 2026 by Ana')).toBeVisible()
  })

  it('shouldListTheIssuedCodeWhenAReadFromBeforeTheIssueIsOnItsWay', async () => {
    const fromBefore = heldAnswer(codesData([]))
    serve()
    const codes = answersInTurn(
      answerWith(codesData([])),
      fromBefore.answer,
      answerWith(codesData([liveCode()])),
    )
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveIssue()
    const { user } = renderAppAt(CODES)
    await screen.findByText(/^No live share codes\./)
    comeBackOnline()
    await waitFor(() => expect(codes.calls).toBe(2))

    // The code shows once the server takes the issue. By then the read after the issue has started.
    await issue(user)
    fromBefore.release()

    expect(await screen.findByText('Issued Nov 11, 2026 by Sam')).toBeVisible()
  })

  it('shouldTakeTheWithdrawnCodeOffTheListWhenAReadFromBeforeTheWithdrawalIsOnItsWay', async () => {
    const fromBefore = heldAnswer(codesData([liveCode()]))
    serve()
    const codes = answersInTurn(
      answerWith(codesData([])),
      answerWith(codesData([liveCode()])),
      fromBefore.answer,
      answerWith(codesData([])),
    )
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    serveIssue()
    serveWithdraw()
    const { user } = renderAppAt(CODES)
    await issue(user)
    await screen.findByText('Issued Nov 11, 2026 by Sam')
    comeBackOnline()
    await waitFor(() => expect(codes.calls).toBe(3))

    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)
    // The panel closes once the server takes the withdrawal. By then the read after the withdrawal
    // has started.
    await waitFor(() => expect(screen.queryByText(SHARE_CODE)).not.toBeInTheDocument())
    fromBefore.release()

    expect(await screen.findByText(/^No live share codes\./)).toBeVisible()
  })

  it('shouldKeepTheWithdrawnCodeOffTheListWhenItsStatusFromBeforeAnswersBeforeTheList', async () => {
    const listFromBefore = heldAnswer(codesData([liveCode()]))
    const statusFromBefore = heldAnswer({ shareCode: liveCode() })
    const listAfter = heldAnswer(codesData([]))
    const statusAfter = heldAnswer({ shareCode: liveCode({ status: 'WITHDRAWN' }) })
    onTestFinished(() => [listAfter, statusAfter].forEach(({ release }) => release()))
    serve()
    serveIssue()
    serveWithdraw()
    const codes = answersInTurn(
      answerWith(codesData([])),
      answerWith(codesData([liveCode()])),
      listFromBefore.answer,
      listAfter.answer,
    )
    const status = answersInTurn(
      answerWith({ shareCode: liveCode() }),
      statusFromBefore.answer,
      statusAfter.answer,
    )
    server.use(
      graphql.query('HouseholdShareCodes', codes.resolver),
      graphql.query('IssuedShareCodeStatus', status.resolver),
    )
    const { user } = renderAppAt(CODES)
    await issue(user)
    await screen.findByText('Issued Nov 11, 2026 by Sam')
    comeBackOnline()
    await waitFor(() => expect([codes.calls, status.calls]).toEqual([3, 2]))
    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)
    await screen.findByText(/This share code was withdrawn/)

    const statusAnswered = answerDelivered('IssuedShareCodeStatus')
    statusFromBefore.release()
    await statusAnswered
    listFromBefore.release()
    await waitFor(() => expect([codes.calls, status.calls]).toEqual([4, 3]))

    await expect(
      screen.findByRole('button', { name: 'Withdraw' }, { timeout: 200 }),
    ).rejects.toThrow()
  })

  // The server works out that a code expired as it reads, so that read can miss the withdrawal.
  it('shouldGoOnSayingThatTheCodeWasWithdrawnWhenAReadFromBeforeSaysThatItExpired', async () => {
    const fromBefore = heldAnswer({ shareCode: liveCode({ status: 'EXPIRED' }) })
    serveInTurn([], [liveCode()], [liveCode()], [])
    serveIssue()
    serveWithdraw()
    const status = answersInTurn(
      answerWith({ shareCode: liveCode() }),
      fromBefore.answer,
      networkFailure,
    )
    server.use(graphql.query('IssuedShareCodeStatus', status.resolver))
    const { user } = renderAppAt(CODES)
    await issue(user)
    await screen.findByText('Issued Nov 11, 2026 by Sam')
    comeBackOnline()
    await waitFor(() => expect(status.calls).toBe(2))
    await withdrawWhenAllowed(user, /^Issued Nov 11, 2026 by Sam /)
    await screen.findByText(/This share code was withdrawn/)

    fromBefore.release()
    await screen.findByText("Couldn't check the share code's status.")

    expect(screen.getByText(/This share code was withdrawn/)).toBeVisible()
    expect(screen.queryByText(/This share code expired/)).not.toBeInTheDocument()
  })

  it('shouldListACodeIssuedWhileTheAdminWasAwayWhenTheyReturn', async () => {
    serveInTurn([], [liveCode()])
    const { user } = renderAppAt(CODES)
    await screen.findByText(/^No live share codes\./)

    await leaveForHomeAndReturn(user, SHARE_CODES)

    expect(await screen.findByText('Issued Nov 11, 2026 by Sam')).toBeVisible()
  })

  it('shouldShowTheLiveCodesAsLoadingUntilTheServerAnswersWhenTheAdminReturns', async () => {
    serve()
    const { user } = renderAppAt(CODES)
    await screen.findByText(/^No live share codes\./)
    server.use(graphql.query('HouseholdShareCodes', () => delay('infinite')))

    await leaveForHomeAndReturn(user, SHARE_CODES)

    expect(await screen.findByRole('status', { name: 'Loading share codes' })).toBeInTheDocument()
    expect(screen.queryByText(/^No live share codes\./)).not.toBeInTheDocument()
  })

  it('shouldSayWhyInLiveCodesAndRetryWhenTheLiveCodesFailToLoad', async () => {
    serve()
    const codes = failsOnceThen(codesData([liveCode()]))
    server.use(graphql.query('HouseholdShareCodes', codes.resolver))
    const { user } = renderAppAt(CODES)

    const live = await screen.findByRole('region', { name: 'Live codes' })
    expect(await within(live).findByRole('alert')).toHaveTextContent("Couldn't load share codes.")
    expect(screen.getByRole('button', { name: 'Issue a share code' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()

    await user.click(within(live).getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Issued Nov 11, 2026 by Sam')).toBeVisible()
    expect(codes.calls).toBe(2)
  })
})
