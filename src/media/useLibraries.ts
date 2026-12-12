import { useHomeLibraries } from '../home/homeReads'

export function useLibraries() {
  return { data: useHomeLibraries() }
}
