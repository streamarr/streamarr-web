import type { ApolloClient, DocumentNode } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useEffect, useEffectEvent, useState } from 'react'
import { refetchAfterReadsInFlight } from '../graphql/readAgain'
import { requestFailureMessage } from '../graphql/requestErrors'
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
  onGone,
}: {
  send: (row: Row) => Promise<readonly UserErrorLike[]>
  /** The queries of the lists that the change can alter. */
  listsToReadAgain: DocumentNode[]
  onDone: (row: Row) => void
  /** The rows that the page lists now, or undefined while it has no list to show. */
  listed: readonly { id: string }[] | undefined
  onGone: (row: Row) => void
}) {
  const client = useApolloClient()
  const [pending, setPending] = useState<Row | null>(null)
  const [sending, setSending] = useState(false)
  const [changing, setChanging] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  // The last row whose confirmation closed because the row left, until the page says so.
  const [left, setLeft] = useState<{ row: Row } | null>(null)
  if (
    pending !== null &&
    !sending &&
    refusal === null &&
    listed !== undefined &&
    !listed.some((row) => row.id === pending.id)
  ) {
    setLeft({ row: pending })
    setPending(null)
  }
  const sayWhy = useEffectEvent((row: Row) => onGone(row))

  useEffect(() => {
    if (left) sayWhy(left.row)
  }, [left])

  async function confirm(row: Row) {
    setRefusal(null)
    setSending(true)
    setChanging(true)
    try {
      const answered = await sendAndSettle(row)
      setSending(false)
      if (answered) await readListsAgain(client, listsToReadAgain)
    } finally {
      setChanging(false)
    }
  }

  /** Settles the confirmation by the server's answer; false when the request got no answer. */
  async function sendAndSettle(row: Row): Promise<boolean> {
    try {
      settle(row, await send(row))
      return true
    } catch (error) {
      setRefusal(requestFailureMessage(error, UPDATE_FAILED_MESSAGE))
      return false
    }
  }

  function settle(row: Row, errors: readonly UserErrorLike[]) {
    if (errors.length > 0) {
      setRefusal(errors.map(userErrorMessage).join(' '))
      return
    }
    setPending(null)
    onDone(row)
  }

  return {
    pending,
    /** Whether the confirmed change still waits for the server's answer. */
    sending,
    /** Whether the confirmed change, or the read of the list that follows the change, still waits. */
    changing,
    refusal,
    ask: (row: Row) => {
      setRefusal(null)
      setPending(row)
    },
    close: () => {
      setPending(null)
      setRefusal(null)
    },
    confirmPending: () => {
      if (pending) void confirm(pending)
    },
  }
}

// A read sent before the change can answer as if the change never happened, and a refetch now
// would join that read. So a read already on its way settles first, and a fresh read follows. A
// failed read keeps the list on screen, and the list's own query reports the failure.
function readListsAgain(client: ApolloClient, lists: DocumentNode[]): Promise<unknown> {
  return Promise.all(
    [...client.getObservableQueries(lists)].map((query) =>
      refetchAfterReadsInFlight(query).catch(() => undefined),
    ),
  )
}
