import type { ApolloClient } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import { MeDocument } from '../graphql/generated/graphql'
import { readQueriesAgain } from '../graphql/readAgain'

export function useMe() {
  return useQuery(MeDocument)
}

/** Call once a share starts or ends: the Profiles and Households to choose from change with it. */
export function readMeAgain(client: ApolloClient): void {
  void readQueriesAgain(client, [MeDocument])
}
