import type { ApolloCache } from '@apollo/client'
import {
  RecentlyAddedMediaFieldsFragmentDoc,
  type RecentlyAddedMediaFieldsFragment,
} from '../graphql/generated/graphql'
import type { LoadedWindow } from '../media/loadedWindow'
import { writeEntity } from '../media/writeEntity'

/** A shelf as the cache stores it. It refers to its titles, so storing it changes none of them. */
export type StoredShelf = LoadedWindow & {
  edges: (NonNullable<LoadedWindow['edges'][number]> & { __typename: 'RecentlyAddedEdge' })[]
}

export function writeTitle(cache: ApolloCache, data: RecentlyAddedMediaFieldsFragment) {
  return writeEntity(cache, {
    fragment: RecentlyAddedMediaFieldsFragmentDoc,
    fragmentName: 'RecentlyAddedMediaFields',
    data,
  })
}
