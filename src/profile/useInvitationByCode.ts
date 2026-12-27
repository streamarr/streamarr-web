import { useApolloClient } from '@apollo/client/react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { LookUpManagerInvitationCodeDocument } from '../graphql/generated/graphql'
import { sendBesideClient } from '../graphql/sendBesideClient'
import { refusalsIn } from '../graphql/userErrors'

type LookUp = { at: 'none' } | { at: 'looking' } | { at: 'failed'; error: unknown }

/**
 * Looks up the invitation that a link's `code` opens, and hands its id to `onAnswered`, or nothing
 * when it opens none of the reader's. The server counts each lookup as an attempt, so a code is
 * asked about once, and again only on `retry`.
 */
export function useInvitationByCode(
  code: string | undefined,
  onAnswered: (invitationId: string | undefined) => void,
) {
  const client = useApolloClient()
  const [failure, setFailure] = useState<{ code: string; error: unknown } | null>(null)
  // The visit of the link that the page is on, for which a late answer to an earlier one has no say.
  const visit = useRef<{ code: string } | null>(null)

  async function look(mine: { code: string }) {
    setFailure(null)
    try {
      const variables = { input: { code: mine.code } }
      const data = await sendBesideClient(client, LookUpManagerInvitationCodeDocument, variables)
      if (visit.current !== mine) return
      const answer = data?.lookUpManagerInvitationCode
      const refused = refusalsIn(answer).length > 0
      onAnswered(refused ? undefined : answer?.invitation?.id)
    } catch (error) {
      if (visit.current === mine) setFailure({ code: mine.code, error })
    }
  }

  const lookOnce = useEffectEvent((presented: string) => {
    if (visit.current?.code === presented) return
    visit.current = { code: presented }
    void look(visit.current)
  })
  useEffect(() => {
    if (code) lookOnce(code)
    // A link that the person left before its answer, and comes back to, asks about its code again.
    else visit.current = null
  }, [code])

  return {
    ...stateOf(code, failure),
    retry: () => (visit.current ? look(visit.current) : Promise.resolve()),
  }
}

function stateOf(
  code: string | undefined,
  failure: { code: string; error: unknown } | null,
): LookUp {
  // Once the server has answered, the address holds no code to ask about.
  if (!code) return { at: 'none' }
  return failure?.code === code ? { at: 'failed', error: failure.error } : { at: 'looking' }
}
