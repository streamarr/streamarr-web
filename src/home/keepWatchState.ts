import type { ApolloCache } from '@apollo/client'
import { CombinedGraphQLErrors } from '@apollo/client/errors'
import type { GraphQLFormattedError } from 'graphql'
import {
  HomeWatchStateFragmentDoc,
  type HomeWatchStateFragment,
} from '../graphql/generated/graphql'

type Title = HomeWatchStateFragment
type Path = readonly (string | number)[]

/** A field of a title that an error left null, by its path from the title. */
interface LostField {
  title: Title
  path: Path
  refused: boolean
}

/**
 * Both lists of Home share one stored title, so a field of its watch state that failed in one list
 * would erase what the other one brought. That field takes the value from the other list of this
 * answer, or else the last known one. A refusal rules out the last known one.
 */
export function keepWatchState<T>(cache: ApolloCache, data: T | undefined, error: unknown) {
  if (!data || !CombinedGraphQLErrors.is(error)) return data
  const answer = structuredClone(data)
  const lost = error.errors.flatMap((entry) => lostField(answer, entry) ?? [])
  const titles = titlesIn(answer)
  for (const { title, path } of lost) {
    const arrived = titles.find((copy) => copy.id === title.id && !isLost(lost, copy, path))
    const refused = lost.some((field) => field.refused && field.title.id === title.id)
    if (!arrived && refused) continue
    const known = arrived ? valueAt(arrived, path) : lastKnown(cache, title, path)
    if (known !== undefined) Reflect.set(valueAt(title, path.slice(0, -1))!, path.at(-1)!, known)
  }
  return answer
}

// An error nulls the nearest field that can be null, which is at or above the field that failed.
function lostField(
  answer: unknown,
  { path = [], extensions }: GraphQLFormattedError,
): LostField | undefined {
  const depth = path.indexOf('selectedProfileState')
  const title = depth < 0 ? null : (valueAt(answer, path.slice(0, depth)) as Title | null)
  if (!title) return undefined
  const below = path.slice(depth)
  const end = below.findIndex((_, index) => valueAt(title, below.slice(0, index + 1)) === null)
  if (end < 0) return undefined
  return { title, path: below.slice(0, end + 1), refused: extensions?.code === 'FORBIDDEN' }
}

function isLost(lost: readonly LostField[], title: Title, path: Path) {
  return lost.some(
    (field) => field.title === title && field.path.every((part, index) => path[index] === part),
  )
}

function valueAt(value: unknown, path: Path): object | null | undefined {
  return path.reduce<unknown>((parent, key) => parent && Reflect.get(parent, key), value) as object
}

function titlesIn(value: unknown): Title[] {
  if (typeof value !== 'object' || value === null) return []
  const below = Object.values(value).flatMap(titlesIn)
  return 'selectedProfileState' in value ? [value as Title, ...below] : below
}

// Another page can have stored a part of the value, such as progress without a position.
function lastKnown(cache: ApolloCache, title: Title, path: Path) {
  const { data, missing } = cache
    .watchFragment({
      from: cache.identify(title)!,
      fragment: HomeWatchStateFragmentDoc,
      fragmentName: 'HomeWatchState',
    })
    .getCurrentResult()
  const value = valueAt(data, path)
  return value === undefined || valueAt(missing, path) === undefined ? value : undefined
}
