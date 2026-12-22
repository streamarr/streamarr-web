import { useQuery } from '@apollo/client/react'
import { isForbidden } from '../graphql/errorRouting'
import { LibrariesDocument, HomeLibrariesDocument } from '../graphql/generated/graphql'

export function useLibraries() {
  const navigation = useQuery(LibrariesDocument)
  const showHomeList =
    !navigation.loading && !navigation.data?.libraries && !isForbidden(navigation.error)
  const home = useQuery(HomeLibrariesDocument, {
    fetchPolicy: 'cache-only',
    skip: !showHomeList,
  })
  return { data: showHomeList ? home.data : navigation.data }
}
