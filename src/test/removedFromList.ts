/** What the server sends in place of an edge when an item is not in the list. */
export function removedFromList(nodeId: string) {
  return { __typename: 'RemovedFromList' as const, nodeId }
}
