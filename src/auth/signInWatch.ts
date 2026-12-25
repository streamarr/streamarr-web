import { ApolloLink } from '@apollo/client'
import { tap } from 'rxjs'
import { isExpiredToken } from '../graphql/errorRouting'
import type { RenewalBridge } from './renewalBridge'
import type { SessionStore } from './session'

/**
 * The link right before the network. It tells the session store what each answer says about the
 * sign-in: that it works, or that it expired in a browser that can't renew it.
 */
export function createSignInWatch({
  session,
  renewal,
}: {
  session: Pick<SessionStore, 'followRequest'>
  renewal: Pick<RenewalBridge, 'refreshNow'>
}): ApolloLink {
  return new ApolloLink((operation, forward) => {
    // The session probe judges its own answer.
    if (operation.getContext().skipAuthRouting) {
      return forward(operation)
    }

    const request = session.followRequest()
    const onFailure = async (error: unknown): Promise<void> => {
      if (!isExpiredToken(error) || !request.isCurrent()) return
      const renewed = await renewal.refreshNow()
      if (renewed.kind === 'unsupported') request.markExpired()
    }
    return forward(operation).pipe(
      tap({
        next: () => request.markAccepted(),
        error: (error: unknown) => void onFailure(error),
      }),
    )
  })
}
