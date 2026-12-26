import type {
  OrderedEdgeFieldsFragment,
  SharePlacementFieldsFragment,
} from '../graphql/generated/graphql'

// `MediaConnection.edges` and `MediaEdge.node` are nullable in the server contract.
export function definedEdges<TEdge extends { cursor: string; node: unknown }>(
  edges: ReadonlyArray<TEdge | null> | null | undefined,
): (TEdge & { node: NonNullable<TEdge['node']> })[] {
  return (edges ?? []).filter(
    (edge): edge is TEdge & { node: NonNullable<TEdge['node']> } => edge?.node != null,
  )
}

/**
 * Moves a node's only edge to its place in a list kept in order-key order. Keys compare as
 * ascending ASCII strings, whatever the sort direction.
 */
export function placeOrderedEdge<
  TEdge extends OrderedEdgeFieldsFragment & { node: { id: string } },
>(edges: readonly TEdge[], placed: TEdge): TEdge[] {
  return insertOrderedEdge(withoutNode(edges, placed.node.id), placed)
}

function insertOrderedEdge<TEdge extends OrderedEdgeFieldsFragment>(
  others: readonly TEdge[],
  placed: TEdge,
): TEdge[] {
  const index = others.findIndex((other) => other.orderKey > placed.orderKey)
  return others.toSpliced(index < 0 ? others.length : index, 0, placed)
}

export function withoutNode<TEdge extends { node: { id: string } }>(
  edges: readonly TEdge[],
  nodeId: string,
): TEdge[] {
  return edges.filter(({ node }) => node.id !== nodeId)
}

/** What a change says of an item that isn't in the list. */
type Removal = Extract<SharePlacementFieldsFragment, { __typename: 'RemovedFromList' }>

/**
 * Applies server-ordered changes within the loaded pages of a list whose items `idOf` names as the
 * server does when one leaves. Each page boundary survives removal of its last row and replay
 * against other pages whose reads are still in flight.
 */
export function createOrderedListUpdater<TNode>(idOf: (node: TNode) => string) {
  const boundaries = new Map<string, string>()

  return function apply<TEdge extends OrderedEdgeFieldsFragment & { node: TNode }>(
    list: { edges: TEdge[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } },
    change: (TEdge & { __typename: string }) | Removal,
  ): TEdge[] {
    const endCursor = list.pageInfo.endCursor
    const tail = list.edges.find((edge) => edge.cursor === endCursor)
    if (endCursor !== null && tail) boundaries.set(endCursor, tail.orderKey)
    if (isRemoval(change)) return list.edges.filter(({ node }) => idOf(node) !== change.nodeId)
    const others = list.edges.filter(({ node }) => idOf(node) !== idOf(change.node))
    const lastOrderKey = endCursor === null ? undefined : boundaries.get(endCursor)
    const beyondLoaded =
      list.pageInfo.hasNextPage && (lastOrderKey === undefined || change.orderKey > lastOrderKey)
    return beyondLoaded ? others : insertOrderedEdge(others, change)
  }
}

function isRemoval(change: { __typename: string }): change is Removal {
  return change.__typename === 'RemovedFromList'
}
