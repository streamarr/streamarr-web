import type { ApolloClient, DocumentNode } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useEffect, useEffectEvent, useState, type RefObject } from 'react'
import { readQueriesAgain, refetchAfterReadsInFlight } from '../graphql/readAgain'
import { refusalOfFailure, type Refusal } from '../graphql/requestErrors'
import { userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import { UPDATE_FAILED_MESSAGE } from './shareText'

/**
 * A change to one row that waits for the admin's confirmation, which closes once the server takes
 * the change, or when the row leaves by a change made elsewhere; `onGone` then says why. `changing`
 * holds until the list reads again, so that no read sent earlier brings back a second change's row.
 */
export function useConfirmedChange<Row extends { id: string }>({
  send,
  listsToReadAgain,
  onDone,
  listed,
  hasMore,
  onGone,
  heading,
  unconfirmed = () => UPDATE_FAILED_MESSAGE,
}: {
  send: (row: Row) => Promise<readonly UserErrorLike[]>
  /** The queries of the lists that the change can alter. */
  listsToReadAgain: DocumentNode[]
  onDone: (row: Row) => void
  /** The rows that the page lists now, or undefined while it has no list to show. */
  listed: readonly { id: string }[] | undefined
  /** Whether rows are left to load, so that a row missing from `listed` can still exist. */
  hasMore: boolean
  onGone: (row: Row) => void
  /** Takes focus when the person leaves a confirmation whose row, and so its button, is gone. */
  heading: RefObject<HTMLElement | null>
  /** What the confirmation says when the server's answer is lost. */
  unconfirmed?: (row: Row) => string
}) {
  const client = useApolloClient()
  const [pending, setPending] = useState<Row | null>(null)
  const [sending, setSending] = useState(false)
  const [changing, setChanging] = useState(false)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  // The last row whose confirmation closed because the row left, until the page says so.
  const [left, setLeft] = useState<{ row: Row } | null>(null)
  if (
    pending !== null &&
    !sending &&
    // The server's own words stay with the confirmation, whether or not the row is still listed.
    !refusal?.byServer &&
    listed !== undefined &&
    !hasMore &&
    !listed.some((row) => row.id === pending.id)
  ) {
    setLeft({ row: pending })
    setPending(null)
    setRefusal(null)
  }
  const sayWhy = useEffectEvent((row: Row) => onGone(row))

  useEffect(() => {
    if (left) sayWhy(left.row)
  }, [left])

  async function confirm(row: Row) {
    setRefusal(null)
    setSending(true)
    setChanging(true)
    const made = await sendAndSettle(row)
    setSending(false)
    // The server may have made a change whose answer was lost, so the lists are read again then too.
    // A read that failed would take an open confirmation off the page, so that read keeps the list.
    await (made ? readListsAgain : readQueriesAgain)(client, listsToReadAgain)
    setChanging(false)
  }

  /** Settles the confirmation by the server's answer; true once the answer says the change is made. */
  async function sendAndSettle(row: Row): Promise<boolean> {
    try {
      const errors = await send(row)
      if (errors.length > 0) {
        setRefusal({ words: errors.map(userErrorMessage).join(' '), byServer: true })
        return false
      }
    } catch (error) {
      setRefusal(refusalOfFailure(error, unconfirmed(row)))
      return false
    }
    setPending(null)
    onDone(row)
    return true
  }

  return {
    pending,
    /** Whether the confirmed change still waits for the server's answer. */
    sending,
    /** Whether the confirmed change, or the read of the list that follows the change, still waits. */
    changing,
    refusal: refusal?.words ?? null,
    ask: (row: Row) => {
      setRefusal(null)
      setPending(row)
    },
    close: () => {
      if (!listed?.some((row) => row.id === pending?.id)) heading.current?.focus()
      setPending(null)
      setRefusal(null)
    },
    confirmPending: () => {
      if (pending) void confirm(pending)
    },
  }
}

// A read sent before the change can answer as if the change never happened, and a refetch now
// would join that read. So a read already on its way settles first, and a fresh read follows. The
// list's own query reports a failed read.
function readListsAgain(client: ApolloClient, lists: DocumentNode[]): Promise<unknown> {
  return Promise.all(
    [...client.getObservableQueries(lists)].map((query) =>
      refetchAfterReadsInFlight(query).catch(() => undefined),
    ),
  )
}
