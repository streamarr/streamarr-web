// Ports streamarr-apple's AlphabetLetter.fromTitle. The plain string it returns, 'A'-'Z' or
// 'HASH', compares against generated `AlphabetLetter` values without importing generated types.
export function alphabetLetterFromTitle(titleSort: string): string {
  const folded = titleSort
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
  const first = folded.charAt(0).toUpperCase()
  return first.length === 1 && first >= 'A' && first <= 'Z' ? first : 'HASH'
}
