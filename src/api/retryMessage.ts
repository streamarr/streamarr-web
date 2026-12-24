import type { AuthApiError } from './http'

export function retryMessage({ status, retryAfterSeconds: seconds }: AuthApiError) {
  if (status !== 429 || !seconds) return null
  return `Too many attempts. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`
}
