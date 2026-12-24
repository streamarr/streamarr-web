import type { OrderedEdgeFieldsFragment } from '../graphql/generated/graphql'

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
  const others = withoutNode(edges, placed.node.id)
  const index = others.findIndex((other) => other.orderKey > placed.orderKey)
  return others.toSpliced(index < 0 ? others.length : index, 0, placed)
}

export function withoutNode<TEdge extends { node: { id: string } }>(
  edges: readonly TEdge[],
  nodeId: string,
): TEdge[] {
  return edges.filter(({ node }) => node.id !== nodeId)
}
