import { CSRF_HEADER, csrfHeaders, isCsrfRejection, waitForAnotherCsrfToken } from '../auth/csrf'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE'])

/** The server's `{ code, message }` error body: route on `code`, show `serverMessage`. */
export class AuthApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    /** Seconds from a 429's Retry-After, so a throttled page can say how long, not just "later". */
    readonly retryAfterSeconds: number | null = null,
    /** The server's displayable sentence for this refusal, when the body carried one. */
    readonly serverMessage: string | null = null,
  ) {
    super(`Auth request failed (${describeRefusal(status, code)})`)
    this.name = 'AuthApiError'
  }
}

function describeRefusal(status: number, code: string | null) {
  return code ? `${status}: ${code}` : String(status)
}

export interface RequestOptions {
  /** False once a CSRF retry would act for another identity than the first attempt's. */
  mayResend?: () => boolean
}

export async function postJson<T>(
  url: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<T> {
  const response = await request(
    url,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
    options,
  )
  return (await parse(response)) as T
}

export async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin' })
  return (await parse(response)) as T
}

export async function request(
  url: string,
  init: RequestInit,
  { mayResend = () => true }: RequestOptions = {},
): Promise<Response> {
  const unsafe = !SAFE_METHODS.has(init.method?.toUpperCase() ?? 'GET')
  const send = (headers: Headers) => fetch(url, { ...init, headers, credentials: 'same-origin' })

  const headers = requestHeaders(init, unsafe)
  const response = await send(headers)
  if (!unsafe || !(await isCsrfRejected(response))) {
    return checked(response)
  }
  if (mayResend()) {
    await waitForAnotherCsrfToken(headers.get(CSRF_HEADER))
  }
  // Another identity can take over during the wait.
  if (!mayResend()) {
    return checked(response)
  }
  // Callers must supply a replayable body; postJson's serialized string is safe to reuse.
  return checked(await send(requestHeaders(init, unsafe)))
}

function requestHeaders(init: RequestInit, unsafe: boolean): Headers {
  const headers = new Headers(init.headers)
  if (!unsafe) {
    return headers
  }
  for (const [name, value] of Object.entries(csrfHeaders())) {
    headers.set(name, value)
  }
  return headers
}

async function isCsrfRejected(response: Response): Promise<boolean> {
  if (response.status !== 403) {
    return false
  }
  return isCsrfRejection(response.status, (await readErrorBody(response)).code)
}

async function checked(response: Response): Promise<Response> {
  await throwIfError(response)
  return response
}

async function parse(response: Response): Promise<unknown> {
  await throwIfError(response)
  if (response.status === 204 || response.headers.get('Content-Length') === '0') {
    return undefined
  }
  return response.json()
}

async function throwIfError(response: Response): Promise<void> {
  if (response.ok) {
    return
  }
  const { code, message } = await readErrorBody(response)
  throw new AuthApiError(response.status, code, readRetryAfterSeconds(response), message)
}

function readRetryAfterSeconds(response: Response): number | null {
  const header = response.headers.get('Retry-After')
  if (!header) {
    return null
  }
  // Only the delta-seconds form is contracted; an HTTP-date would parse as NaN.
  const seconds = Number(header)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null
}

async function readErrorBody(
  response: Response,
): Promise<{ code: string | null; message: string | null }> {
  try {
    const body = (await response.clone().json()) as { code?: unknown; message?: unknown }
    return {
      code: typeof body.code === 'string' ? body.code : null,
      message: typeof body.message === 'string' && body.message.trim() ? body.message : null,
    }
  } catch {
    return { code: null, message: null }
  }
}
