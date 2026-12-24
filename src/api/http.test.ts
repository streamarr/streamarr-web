import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { server } from '../test/server'
import { AuthApiError, request } from './http'

describe('http requests', () => {
  afterEach(() => {
    document.cookie = '__Host-XSRF-TOKEN=; Max-Age=0; Secure; Path=/'
  })

  it('shouldAttachCsrfHeaderToUnsafeRequestWithoutCallerOptIn', async () => {
    document.cookie = '__Host-XSRF-TOKEN=csrf-post; Secure; Path=/'
    let header: string | null = null
    server.use(
      http.post('/api/test/unsafe', ({ request: received }) => {
        header = received.headers.get('X-XSRF-TOKEN')
        return new HttpResponse(null, { status: 204 })
      }),
    )

    await request('/api/test/unsafe', { method: 'POST' })

    expect(header).toBe('csrf-post')
  })

  it('shouldRetryTheWholeRequestOnceWhenServerRemintsCsrfCookie', async () => {
    document.cookie = '__Host-XSRF-TOKEN=stale-token; Secure; Path=/'
    const body = JSON.stringify({ password: 'example' })
    const attempts: { token: string | null; body: string }[] = []
    server.use(
      http.post('/api/test/recover', async ({ request: received }) => {
        attempts.push({
          token: received.headers.get('X-XSRF-TOKEN'),
          body: await received.text(),
        })
        if (attempts.length === 1) {
          document.cookie = '__Host-XSRF-TOKEN=fresh-token; Secure; Path=/'
          return HttpResponse.json({ code: 'CSRF_TOKEN_REQUIRED' }, { status: 403 })
        }
        return new HttpResponse(null, { status: 204 })
      }),
    )

    await expect(request('/api/test/recover', { method: 'POST', body })).resolves.toBeDefined()

    expect(attempts).toEqual([
      { token: 'stale-token', body },
      { token: 'fresh-token', body },
    ])
  })

  it('shouldStopAfterOneRetryWhenCsrfRecoveryStillFails', async () => {
    document.cookie = '__Host-XSRF-TOKEN=csrf-token; Secure; Path=/'
    let attempts = 0
    server.use(
      http.post('/api/test/still-rejected', () => {
        attempts += 1
        return HttpResponse.json({ code: 'CSRF_TOKEN_REQUIRED' }, { status: 403 })
      }),
    )

    await expect(request('/api/test/still-rejected', { method: 'POST' })).rejects.toBeInstanceOf(
      AuthApiError,
    )

    expect(attempts).toBe(2)
  })

  it('shouldNotRetryAnUnrelatedForbiddenResponse', async () => {
    let attempts = 0
    server.use(
      http.post('/api/test/forbidden', () => {
        attempts += 1
        return HttpResponse.json({ code: 'FORBIDDEN' }, { status: 403 })
      }),
    )

    await expect(request('/api/test/forbidden', { method: 'POST' })).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    })

    expect(attempts).toBe(1)
  })

  it('shouldCarryTheServerMessageOnARefusal', async () => {
    server.use(
      http.post('/api/test/refused', () =>
        HttpResponse.json(
          {
            code: 'PROFILE_LOCKED',
            message: 'This profile needs a PIN before it can be selected here.',
          },
          { status: 409 },
        ),
      ),
    )

    await expect(request('/api/test/refused', { method: 'POST' })).rejects.toMatchObject({
      status: 409,
      code: 'PROFILE_LOCKED',
      serverMessage: 'This profile needs a PIN before it can be selected here.',
    })
  })

  it('shouldLeaveTheServerMessageNullWhenTheBodyHasNone', async () => {
    server.use(
      http.post('/api/test/bare', () =>
        HttpResponse.json({ code: 'FORBIDDEN', message: '  ' }, { status: 403 }),
      ),
      http.post('/api/test/empty', () => new HttpResponse(null, { status: 500 })),
    )

    await expect(request('/api/test/bare', { method: 'POST' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      serverMessage: null,
    })
    await expect(request('/api/test/empty', { method: 'POST' })).rejects.toMatchObject({
      status: 500,
      code: null,
      serverMessage: null,
    })
  })
})

describe('AuthApiError', () => {
  it('shouldDescribeTheStatusAndCodeWhenTheServerSentACode', () => {
    expect(new AuthApiError(409, 'ALREADY_DECIDED').message).toBe(
      'Auth request failed (409: ALREADY_DECIDED)',
    )
  })

  it('shouldDescribeTheStatusAloneWhenTheServerSentNoCode', () => {
    expect(new AuthApiError(502, null).message).toBe('Auth request failed (502)')
  })
})
