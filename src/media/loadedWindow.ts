import type { Reference } from '@apollo/client'

interface PageAnchors {
  hasNextPage: boolean
  hasPreviousPage: boolean
  startCursor: string | null
  endCursor: string | null
}

/** A live list as the cache stores it: embedded edges whose nodes refer to normalized entities. */
export interface LoadedWindow {
  edges: ({ cursor: string; orderKey: string; node: Reference | null } | null)[]
  pageInfo: PageAnchors
}

type PlacedEdge<TWindow extends LoadedWindow> = NonNullable<TWindow['edges'][number]> & {
  node: Reference
}

/** The order keys a window has spanned since its server anchors last changed. */
export interface WindowBounds {
  first: string | null
  last: string | null
  startCursor?: string | null
  endCursor?: string | null
}

export function expandBounds(
  bounds: WindowBounds,
  window: {
    edges?: ReadonlyArray<{ cursor: string; orderKey: string; node: unknown } | null> | null
    pageInfo: PageAnchors
  },
) {
  const startCursor = window.pageInfo.hasPreviousPage ? window.pageInfo.startCursor : null
  const endCursor = window.pageInfo.hasNextPage ? window.pageInfo.endCursor : null
  // Server anchors change on recovery and continuation, but survive live removals.
  if (bounds.startCursor !== startCursor) bounds.first = null
  if (bounds.endCursor !== endCursor) bounds.last = null
  bounds.startCursor = startCursor
  bounds.endCursor = endCursor
  // An edge whose node failed or left still holds its place in the order.
  for (const edge of window.edges ?? []) {
    if (!edge) continue
    if (bounds.first === null || edge.orderKey < bounds.first) bounds.first = edge.orderKey
    if (bounds.last === null || edge.orderKey > bounds.last) bounds.last = edge.orderKey
  }
}

/**
 * Moves an entity's only edge to its order key. An entity past an end that has more pages leaves
 * the window and waits for pagination.
 */
export function placeInWindow<TWindow extends LoadedWindow>(
  window: TWindow,
  placed: PlacedEdge<TWindow>,
  bounds: WindowBounds,
): TWindow {
  const { orderKey, cursor } = placed
  const entity = placed.node.__ref
  const { hasPreviousPage, hasNextPage } = window.pageInfo
  const beforeWindow = hasPreviousPage && (bounds.first === null || orderKey < bounds.first)
  const afterWindow = hasNextPage && (bounds.last === null || orderKey > bounds.last)
  if (beforeWindow || afterWindow) return withoutEntity(window, entity)
  const current = window.edges.find((stored) => stored?.node?.__ref === entity)
  if (current?.cursor === cursor && current.orderKey === orderKey) return window
  // A title that failed left an empty edge at its cursor, which its arrival fills.
  const others = withoutEntity(window, entity).edges.filter(
    (other) => other?.node || other?.cursor !== cursor,
  )
  const index = others.findIndex((other) => other !== null && other.orderKey > orderKey)
  return withEdges(window, others.toSpliced(index < 0 ? others.length : index, 0, placed))
}

export function withoutEntity<TWindow extends LoadedWindow>(
  window: TWindow,
  entity: string,
): TWindow {
  const index = window.edges.findIndex((stored) => stored?.node?.__ref === entity)
  return index < 0 ? window : withEdges(window, window.edges.toSpliced(index, 1))
}

function withEdges<TWindow extends LoadedWindow>(
  window: TWindow,
  edges: LoadedWindow['edges'],
): TWindow {
  const placed = edges.filter((edge) => edge?.node)
  return {
    ...window,
    edges,
    pageInfo: {
      ...window.pageInfo,
      // A partial window can become empty. Its last server cursors still anchor continuation.
      startCursor: window.pageInfo.hasPreviousPage
        ? window.pageInfo.startCursor
        : (placed[0]?.cursor ?? window.pageInfo.startCursor),
      endCursor: window.pageInfo.hasNextPage
        ? window.pageInfo.endCursor
        : (placed.at(-1)?.cursor ?? window.pageInfo.endCursor),
    },
  }
}
