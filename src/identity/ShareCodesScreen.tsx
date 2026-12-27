import { Button, Center, Loader } from '@mantine/core'
import { useApolloClient, useMutation, useQuery } from '@apollo/client/react'
import { useCallback, useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import {
  HouseholdShareCodesDocument,
  IssueShareCodeDocument,
  IssuedShareCodeStatusDocument,
  WithdrawShareCodeDocument,
  type HouseholdShareCodesQuery,
  type IssueShareCodeMutation,
  type MeQuery,
} from '../graphql/generated/graphql'
import { isReading, readQueriesAgain } from '../graphql/readAgain'
import {
  isAnswerLost,
  requestFailureMessage,
  serverFailureSentence,
} from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage } from '../graphql/userErrors'
import settingsStyles from '../styles/settings.module.css'
import type { TextClipboard } from '../ui/copyText'
import { EmptyState } from '../ui/EmptyState'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { Icon } from '../ui/Icon'
import { PageNotice } from '../ui/PageNotice'
import { usePageNotice } from '../ui/usePageNotice'
import { IssuedShareCode } from './IssuedShareCode'
import styles from './ShareCodes.module.css'
import sharingStyles from './Sharing.module.css'
import { SharingSection } from './SharingSection'
import { expiryLabel } from './shareText'
import { useMe } from './useMe'
import { useNow } from './useNow'

type ShareCode = HouseholdShareCodesQuery['householdShareCodes']['edges'][number]['node']
type Issued = Omit<
  NonNullable<NonNullable<IssueShareCodeMutation['issueShareCode']>['issued']>,
  'code'
> & { code: string | null }
type Household = MeQuery['me']['household']
type Announce = ReturnType<typeof usePageNotice>['announce']
/** A change to the Household's codes: issuing a code, or withdrawing the code that `codeId` names. */
type Change = { kind: 'issue' } | { kind: 'withdraw'; codeId: string }
/** Why the page cannot say that a code was withdrawn, in the server's words when it sent any. */
type WithdrawFailure = { codeId: string; words: string; byServer: boolean }

const ISSUE_FAILED = "Couldn't issue a share code."
const ISSUE_LOST =
  'The connection dropped before this page got the share code. If a new code is listed below, withdraw it and issue another one.'
const WITHDRAW_FAILED = "Couldn't withdraw the share code."
const ISSUED_ON = new Intl.DateTimeFormat('en', { dateStyle: 'medium' })

/**
 * The share codes of the Account's Household: the way to issue one for someone in another
 * Household, and the codes that still work, which its admins withdraw.
 */
export function ShareCodesScreen({
  clipboard,
  origin,
}: Readonly<{
  clipboard: TextClipboard
  /** The client's origin, which a code's link opens the Sharing page on. */
  origin: string
}>) {
  const { notice, count, heading, announce, dismiss } = usePageNotice()

  return (
    <>
      <div className={settingsStyles.pageHeading}>
        <h1 ref={heading} tabIndex={-1}>
          Share codes
        </h1>
      </div>
      <PageNotice count={count} onDismiss={dismiss}>
        {notice}
      </PageNotice>
      <ShareCodesContent clipboard={clipboard} origin={origin} announce={announce} />
    </>
  )
}

function ShareCodesContent({
  clipboard,
  origin,
  announce,
}: Readonly<{ clipboard: TextClipboard; origin: string; announce: Announce }>) {
  const me = useMe()

  if (me.loading && !me.data) {
    return <ShareCodesLoading />
  }
  if (me.error || !me.data) {
    return <ShareCodesUnavailable error={me.error} onRetry={me.refetch} />
  }
  return (
    <HouseholdShareCodes
      household={me.data.me.household}
      clipboard={clipboard}
      origin={origin}
      announce={announce}
    />
  )
}

/** The code that the admin issued, on the page until they are done with it, and what became of it. */
function useIssuedCode() {
  const client = useApolloClient()
  const [shown, setShown] = useState<Issued | null>(null)
  const statusRead = useQuery(IssuedShareCodeStatusDocument, {
    variables: { shareCodeId: shown?.shareCode.id ?? '' },
    skip: shown === null,
    fetchPolicy: 'network-only',
    refetchWritePolicy: 'merge',
  })
  const expiresAt = shown?.shareCode.expiresAt ?? null
  const now = useNow([expiresAt])
  const atDeadline = expiresAt !== null && Date.parse(expiresAt) <= now.getTime()
  const codeId = shown?.shareCode.id
  const codeStatus = shown?.shareCode.status
  const readStatus = statusRead.refetch
  useEffect(() => {
    if (!codeId || !atDeadline || codeStatus !== 'LIVE') return
    let current = true
    const pending = [...client.getObservableQueries([IssuedShareCodeStatusDocument])].filter(
      (read) => read.variables.shareCodeId === codeId && isReading(read),
    )
    void Promise.all(pending.map((read) => read.refetch().catch(() => undefined))).then(() => {
      if (current) void readStatus().catch(() => undefined)
    })
    return () => {
      current = false
    }
  }, [client, codeId, codeStatus, atDeadline, readStatus])
  const latest = statusRead.data?.shareCode
  if (
    shown &&
    latest?.id === shown.shareCode.id &&
    latest.status !== 'LIVE' &&
    latest.status !== shown.shareCode.status
  ) {
    setShown({ ...shown, code: null, shareCode: latest })
  }
  if (shown && latest === null && shown.code !== null) {
    setShown({ ...shown, code: null })
  }
  return {
    shown,
    setShown,
    // Past its time the code can't work, whatever the last answer about it said.
    code: atDeadline ? null : (shown?.code ?? null),
    statusRead,
  }
}

function HouseholdShareCodes({
  household,
  clipboard,
  origin,
  announce,
}: Readonly<{
  household: Household
  clipboard: TextClipboard
  origin: string
  announce: Announce
}>) {
  const client = useApolloClient()
  // Codes are issued, spent and withdrawn elsewhere, so a visit shows only the server's answer.
  const query = useQuery(HouseholdShareCodesDocument, {
    variables: { householdId: household.id },
    fetchPolicy: 'network-only',
    // Both reads meet what the cache knows, or one from before would overwrite the end of a code.
    refetchWritePolicy: 'merge',
  })
  // The answer carries the code, which no cache may keep.
  const [issueCode] = useMutation(IssueShareCodeDocument, { fetchPolicy: 'no-cache' })
  const [withdraw] = useMutation(WithdrawShareCodeDocument)
  const { shown, setShown, code: shownCode, statusRead } = useIssuedCode()
  const [refusal, setRefusal] = useState<string | null>(null)
  const [withdrawFailure, setWithdrawFailure] = useState<WithdrawFailure | null>(null)
  /** The change on its way. A change stays on its way until the read after the change lands. */
  const [change, setChange] = useState<Change | null>(null)
  // Apollo answers a read sent while the same read is on its way with the earlier read's answer,
  // and that answer can predate a change. So no change starts while another change, or the first
  // read of the codes, is on its way.
  const waiting = change !== null || (query.loading && !query.data)
  const issueAction = useRef<HTMLButtonElement>(null)
  /**
   * Set when the admin closes the issued panel, or when the panel closes while it holds focus, so
   * that focus returns to the issue button.
   */
  const returnFocus = useRef(false)
  // React detaches the panel's ref before React takes the panel out of the page. So at that moment
  // the panel still holds any focus that the closing then drops on the page body. The callback
  // stays one function, so that React detaches the ref only when the panel closes.
  const holdsFocusAsItCloses = useCallback(
    (panel: HTMLDivElement | null) => () => {
      if (panel?.contains(document.activeElement)) returnFocus.current = true
    },
    [],
  )

  // A disabled button takes no focus. So focus returns to the issue button once the button is
  // enabled, unless the admin has moved focus away from the page body since the panel closed.
  useEffect(() => {
    if (shown || waiting || !returnFocus.current) return
    returnFocus.current = false
    if (document.activeElement === document.body) issueAction.current?.focus()
  }, [shown, waiting])

  const refusalId = useId()
  // A code that has left the list after the answer to its withdrawal was lost is gone all the same.
  const [gone, setGone] = useState<{ codeId: string } | null>(null)
  if (
    withdrawFailure !== null &&
    !withdrawFailure.byServer &&
    query.data !== undefined &&
    !query.data.householdShareCodes.edges.some(
      ({ node }) => node.id === withdrawFailure.codeId && node.status === 'LIVE',
    )
  ) {
    const { codeId } = withdrawFailure
    setGone({ codeId })
    setWithdrawFailure(null)
    setShown((current) => (current?.shareCode.id === codeId ? { ...current, code: null } : current))
  }
  const sayGone = useEffectEvent(() => announce('That share code no longer works.'))

  useEffect(() => {
    if (gone) sayGone()
  }, [gone])

  // A failed read keeps the list that is on screen; the query's own error state reports it.
  const readAgain = () => query.refetch().catch(() => undefined)

  // A read sent before the change can answer as if the change never happened, and a refetch now
  // would join that read. The app reads every active query again when the page comes back into
  // view or online. So a read already on its way settles first, and a fresh read follows.
  async function readAfterChange(
    documents = [HouseholdShareCodesDocument, IssuedShareCodeStatusDocument],
  ) {
    const active = client.getObservableQueries('active')
    const reads = [...client.getObservableQueries(documents)].filter((read) => active.has(read))
    await Promise.all(reads.filter(isReading).map((read) => read.refetch().catch(() => undefined)))
    const stillActive = client.getObservableQueries('active')
    await Promise.all(
      reads
        .filter((read) => stillActive.has(read))
        .map((read) => read.refetch().catch(() => undefined)),
    )
  }

  async function issue() {
    setRefusal(null)
    setWithdrawFailure(null)
    setChange({ kind: 'issue' })
    try {
      const { data } = await issueCode({ variables: { input: { householdId: household.id } } })
      const errors = data?.issueShareCode?.userErrors ?? []
      if (errors.length > 0) {
        setRefusal(errors.map(userErrorMessage).join(' '))
        // Others may have issued codes since, and the server asks to withdraw one of them.
        await readAfterChange([HouseholdShareCodesDocument])
        return
      }
      const answer = data?.issueShareCode?.issued
      if (!answer) {
        setRefusal(ISSUE_FAILED)
        await readAfterChange([HouseholdShareCodesDocument])
        return
      }
      setShown(answer)
      await readAfterChange()
    } catch (error) {
      setRefusal(requestFailureMessage(error, isAnswerLost(error) ? ISSUE_LOST : ISSUE_FAILED))
      // The server may have issued a code though its answer was lost. The list shows that code, so
      // that the admin can withdraw it. In an outage, a failed read keeps the codes on screen.
      await readQueriesAgain(client, [HouseholdShareCodesDocument])
    } finally {
      setChange(null)
    }
  }

  // Issuing another code is cheap, so withdrawing one asks nothing.
  async function withdrawNow(code: ShareCode) {
    setWithdrawFailure(null)
    setChange({ kind: 'withdraw', codeId: code.id })
    try {
      const { data } = await withdraw({ variables: { input: { shareCodeId: code.id } } })
      const errors = refusalsIn(data?.withdrawShareCode)
      const refused = errors.length > 0
      if (refused) {
        const words = errors.map(userErrorMessage).join(' ')
        setWithdrawFailure({ codeId: code.id, words, byServer: true })
      }
      const status = data?.withdrawShareCode?.shareCode?.status
      setShown((current) => {
        if (current?.shareCode.id !== code.id) return current
        return {
          ...current,
          code: null,
          shareCode: { ...current.shareCode, status: status ?? current.shareCode.status },
        }
      })
      // A refused code may have been spent or withdrawn elsewhere, so the list is read again.
      await readAfterChange()
      if (!refused) announce('Share code withdrawn.')
    } catch (error) {
      const words = serverFailureSentence(error)
      setWithdrawFailure({
        codeId: code.id,
        words: words ?? WITHDRAW_FAILED,
        byServer: words !== null,
      })
      // The server may have withdrawn the code though its answer was lost. The request may also have
      // met an outage, so a failed read keeps the codes on screen, and the panel says that it failed.
      await Promise.all([
        readQueriesAgain(client, [HouseholdShareCodesDocument]),
        readAfterChange([IssuedShareCodeStatusDocument]),
      ])
    } finally {
      setChange(null)
    }
  }

  return (
    <div className={styles.page}>
      {/* The code takes the button's place until the admin is done with it. */}
      {shown ? (
        <IssuedShareCode
          ref={holdsFocusAsItCloses}
          key={shown.shareCode.id}
          householdName={household.name}
          code={shownCode}
          expiresAt={shown.shareCode.expiresAt}
          status={
            shownCode === null && shown.shareCode.status === 'LIVE' ? null : shown.shareCode.status
          }
          statusError={statusRead.error}
          onStatusRetry={() => statusRead.refetch().catch(() => undefined)}
          clipboard={clipboard}
          origin={origin}
          onCopied={(notice) => announce(notice, { inPlace: true })}
          onDone={() => {
            returnFocus.current = true
            setShown(null)
          }}
        />
      ) : (
        // A refusal follows the button, so the button stays where it was clicked, and it stays
        // the retry.
        <div className={styles.issue}>
          <Button
            ref={issueAction}
            leftSection={<Icon name="plus" />}
            loading={change?.kind === 'issue'}
            disabled={waiting}
            aria-describedby={refusal ? refusalId : undefined}
            onClick={() => void issue()}
          >
            Issue a share code
          </Button>
          {refusal && (
            <p id={refusalId} className={sharingStyles.refusal} role="alert">
              {refusal}
            </p>
          )}
        </div>
      )}
      <LiveShareCodes
        householdName={household.name}
        listed={query.data}
        loading={query.loading}
        error={query.error}
        readAgain={readAgain}
        withdrawing={change?.kind === 'withdraw' ? change.codeId : null}
        waiting={waiting}
        refusal={withdrawFailure?.words ?? null}
        onWithdraw={(code) => void withdrawNow(code)}
      />
    </div>
  )
}

function LiveShareCodes({
  householdName,
  listed,
  loading,
  error,
  readAgain,
  withdrawing,
  waiting,
  refusal,
  onWithdraw,
}: Readonly<{
  householdName: string
  /** The last list the server gave, if any. */
  listed: HouseholdShareCodesQuery | undefined
  loading: boolean
  error: unknown
  readAgain: () => Promise<unknown>
  /** The code whose withdrawal is on its way, if any. */
  withdrawing: string | null
  /** True while another change is on its way, so that no withdrawal may start. */
  waiting: boolean
  /** Why the server refused the last withdrawal, if it did. */
  refusal: string | null
  onWithdraw: (code: ShareCode) => void
}>) {
  const listedCodes = listed?.householdShareCodes.edges.map((edge) => edge.node) ?? []
  // A code stops working when its time runs out, and the query leaves it out from then on.
  const now = useNow(listedCodes.map((code) => code.expiresAt))

  if (loading && !listed) {
    return <ShareCodesLoading />
  }
  if (error || !listed) {
    return (
      <SharingSection title="Live codes" failure={null}>
        <FailureRow onRetry={readAgain}>
          {requestFailureMessage(error, "Couldn't load share codes.")}
        </FailureRow>
      </SharingSection>
    )
  }

  // The panel's own read, or the answer to a withdrawal, can say first that a listed code has ended.
  const codes = listedCodes.filter(
    (code) => code.status === 'LIVE' && Date.parse(code.expiresAt) > now.getTime(),
  )

  return (
    <SharingSection title="Live codes" failure={refusal}>
      {codes.length === 0 && (
        <EmptyState icon="share-code">
          No live share codes. To let someone in another Household request sharing a Profile with{' '}
          {householdName}, issue a share code and give it to them.
        </EmptyState>
      )}
      <ul className={sharingStyles.rows}>
        {codes.map((code) => (
          <LiveShareCodeRow
            key={code.id}
            code={code}
            withdrawing={withdrawing === code.id}
            disabled={waiting}
            onWithdraw={() => onWithdraw(code)}
          />
        ))}
      </ul>
    </SharingSection>
  )
}

function LiveShareCodeRow({
  code,
  withdrawing,
  disabled,
  onWithdraw,
}: Readonly<{
  code: ShareCode
  withdrawing: boolean
  disabled: boolean
  onWithdraw: () => void
}>) {
  const facts = useId()
  // The spaces keep the facts apart where Withdraw's description reads them as one sentence.
  return (
    <li className={sharingStyles.row}>
      <span id={facts} className={sharingStyles.rowText}>
        <span>
          {`Issued ${ISSUED_ON.format(new Date(code.issuedAt))} by ${code.issuedByDisplayName ?? 'a deleted Account'}`}
        </span>{' '}
        <span className={sharingStyles.status}>{expiryLabel(code.expiresAt, new Date())}</span>
      </span>
      <Button
        variant="default"
        aria-describedby={facts}
        loading={withdrawing}
        disabled={disabled}
        onClick={onWithdraw}
      >
        Withdraw
      </Button>
    </li>
  )
}

function ShareCodesLoading() {
  return (
    <Center h={200}>
      <Loader role="status" aria-label="Loading share codes" />
    </Center>
  )
}

function ShareCodesUnavailable({
  error,
  onRetry,
}: Readonly<{ error: unknown; onRetry: () => unknown }>) {
  return (
    <FailurePanel onRetry={onRetry}>
      {requestFailureMessage(error, "Couldn't load share codes.")}
    </FailurePanel>
  )
}
