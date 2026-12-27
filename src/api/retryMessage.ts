import type { AuthApiError } from './http'

const DAY_IN_MINUTES = 24 * 60

/** Says how long a throttled person must wait, or null when the answer names no wait. */
export function retryMessage({ status, retryAfterSeconds }: AuthApiError): string | null {
  if (status !== 429 || !retryAfterSeconds) return null
  return waitSentence(retryAfterSeconds)
}

export function waitSentence(seconds: number): string {
  return `Too many attempts. Try again in ${waitText(seconds)}.`
}

// Every unit rounds up, so that nobody tries again too early.
function waitText(seconds: number): string {
  if (seconds < 60) return amounts([seconds, 'second'])

  const minutes = Math.ceil(seconds / 60)
  if (minutes < DAY_IN_MINUTES) {
    return amounts([Math.floor(minutes / 60), 'hour'], [minutes % 60, 'minute'])
  }

  const hours = Math.ceil(minutes / 60)
  return amounts([Math.floor(hours / 24), 'day'], [hours % 24, 'hour'])
}

function amounts(...parts: [amount: number, unit: string][]): string {
  return parts
    .filter(([amount]) => amount > 0)
    .map(([amount, unit]) => `${amount} ${unit}${amount === 1 ? '' : 's'}`)
    .join(' ')
}
