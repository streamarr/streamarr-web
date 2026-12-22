import type { ApolloCache } from '@apollo/client'
import { CombinedGraphQLErrors } from '@apollo/client/errors'
import {
  HomeWatchStateFragmentDoc,
  type HomeWatchStateFragment,
} from '../graphql/generated/graphql'

type Title = HomeWatchStateFragment

/**
 * Both lists of Home share one stored title, so a watch state that failed in one list would erase
 * the state the other one brought. The failed one takes that state, or else the last known one.
 */
export function keepWatchState<T>(cache: ApolloCache, data: T | undefined, error: unknown) {
  if (!data || !CombinedGraphQLErrors.is(error)) return data
  const answer = structuredClone(data)
  const failed = new Set(error.errors.map(({ path }) => titleAt(answer, path ?? [])))
  const arrived = titlesIn(answer).filter((title) => !failed.has(title))
  for (const title of failed) {
    if (!title) continue
    const known = arrived.find(({ id }) => id === title.id) ?? lastKnown(cache, title)
    if (known) title.selectedProfileState = known.selectedProfileState
  }
  return answer
}

/** The title whose watch state an error path runs through. */
function titleAt(answer: unknown, path: readonly (string | number)[]) {
  const depth = path.indexOf('selectedProfileState')
  if (depth < 0) return undefined
  return path
    .slice(0, depth)
    .reduce<unknown>((value, key) => value && Reflect.get(value, key), answer) as Title | undefined
}

function titlesIn(value: unknown): Title[] {
  if (typeof value !== 'object' || value === null) return []
  const below = Object.values(value).flatMap(titlesIn)
  return 'selectedProfileState' in value ? [value as Title, ...below] : below
}

function lastKnown(cache: ApolloCache, title: Title) {
  return cache.readFragment({
    id: cache.identify(title),
    fragment: HomeWatchStateFragmentDoc,
    fragmentName: 'HomeWatchState',
    returnPartialData: true,
  })
}
