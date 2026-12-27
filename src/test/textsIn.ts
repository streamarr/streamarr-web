/** Every text that an object holds, however deep. */
export function textsIn(root: object): string[] {
  const seen = new Set<unknown>([root])
  for (const each of seen) {
    if (typeof each !== 'object' || each === null) continue
    const held: Iterable<unknown> = each instanceof Map || each instanceof Set ? each : []
    for (const value of [...held, ...(Object.values(each) as unknown[])]) seen.add(value)
  }
  return [...seen].filter((each) => typeof each === 'string')
}
