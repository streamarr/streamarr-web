import {
  ApolloLink,
  CombinedGraphQLErrors,
  type ApolloClient,
  type OperationVariables,
  type TypedDocumentNode,
} from '@apollo/client'
import { firstValueFrom } from 'rxjs'

/**
 * Sends a mutation that carries a secret beside Apollo's client. The client would hold the secret
 * after the page is done with it: in its cache for a moment and, in development, in its history of
 * mutations.
 */
export async function sendBesideClient<TData, TVariables extends OperationVariables>(
  client: ApolloClient,
  mutation: TypedDocumentNode<TData, TVariables>,
  variables: TVariables,
): Promise<TData | null | undefined> {
  const request = { query: mutation, variables }
  const result = await firstValueFrom(ApolloLink.execute(client.link, request, { client }))
  // The answer can hold a secret beside the errors, and an error outlives the page.
  if (result.errors?.length) throw new CombinedGraphQLErrors({ errors: result.errors })
  return result.data as TData | null | undefined
}
