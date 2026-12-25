/**
 * The whole number an entry spells: `null` for an empty entry, and `NaN` for one that spells none.
 * A separator makes it none, even in `10,000`, which means ten in some countries.
 */
export function wholeNumber(entry: string): number | null {
  const digits = entry.trim()
  if (digits === '') return null
  return /^-?\d+$/.test(digits) ? Number(digits) : Number.NaN
}
