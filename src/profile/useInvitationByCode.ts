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
  const [lookUp, setLookUp] = useState<LookUp>({ at: code ? 'looking' : 'none' })
  const asked = useRef<string | null>(null)

  async function look(presented: string) {
    setLookUp({ at: 'looking' })
    try {
      const variables = { input: { code: presented } }
      const data = await sendBesideClient(client, LookUpManagerInvitationCodeDocument, variables)
      const answer = data?.lookUpManagerInvitationCode
      const refused = refusalsIn(answer).length > 0
      onAnswered(refused ? undefined : answer?.invitation?.id)
    } catch (error) {
      setLookUp({ at: 'failed', error })
    }
  }

  const lookOnce = useEffectEvent((presented: string) => {
    if (asked.current === presented) return
    asked.current = presented
    void look(presented)
  })
  useEffect(() => {
    if (code) lookOnce(code)
  }, [code])

  // Once the server has answered, the address holds no code to ask about.
  const current: LookUp = code ? lookUp : { at: 'none' }
  return { ...current, retry: () => (code ? look(code) : Promise.resolve()) }
}
