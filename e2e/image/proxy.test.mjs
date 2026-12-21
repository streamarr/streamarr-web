import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { serve, stub, certificate } from './container.mjs'

test('the private listener preserves public HTTPS requests, cookies and upstream failures', async (t) => {
  const { args } = stub(t)
  const { origin } = await serve(t, { mode: 'http', args })
  for (const path of [
    '/api',
    '/api/auth/login',
    '/api/auth/refresh',
    '/graphql?ps=test',
    '/.well-known/jwks.json',
    '/actuator/health',
    '/actuator/health/liveness',
  ]) {
    const url = origin + path
    const method = path.startsWith('/api/auth') || path.startsWith('/graphql') ? 'POST' : 'GET'
    const res = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        'X-Image-Probe': 'echo',
        Cookie: 'session=probe',
        Origin: 'https://viewer.example',
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-Host': 'untrusted.example',
      },
      body: method === 'POST' ? 'probe' : undefined,
    })
    assert.equal(res.status, 409, path)
    assert.equal(res.headers.get('set-cookie'), 'session=changed; Secure; HttpOnly')
    assert.deepEqual(await res.json(), {
      method,
      path,
      host: new URL(origin).host,
      proto: 'https',
      forwardedHost: new URL(origin).host,
      cookie: 'session=probe',
      origin: 'https://viewer.example',
      body: method === 'POST' ? 'probe' : '',
    })
  }
  for (const path of [
    '/graphql/missing',
    '/.well-known/private',
    '/actuator',
    '/actuator/env',
    '/actuator/healthcheck',
  ]) {
    const res = await fetch(origin + path, { headers: { 'X-Image-Probe': 'echo' } })
    assert.equal(res.status, 404, path)
  }
})

test(
  'default TLS streams the requested range unchanged before the upstream finishes',
  { timeout: 15000 },
  async (t) => {
    const { args } = stub(t)
    const { origin } = await serve(t, { mode: 'https', args: [...args, ...certificate()] })
    const path = '/api/stream/test/source.mp4?ps=test&t=synthetic%2Bvalue'
    const res = await fetch(origin + path, { redirect: 'manual', headers: { range: 'bytes=1-4' } })
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), 'bytes 1-4/6')
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.equal(new TextDecoder().decode(first.value), '12')
    const finish = await fetch(origin + '/api/finish', { method: 'POST' })
    assert.equal(finish.status, 204)
    assert.equal(new TextDecoder().decode((await reader.read()).value), '34')
  },
)

test('a failed upstream returns an error without logging stream URLs or cookies', async (t) => {
  const { id, origin } = await serve(t, { mode: 'http', args: ['-e', 'API_UPSTREAM=127.0.0.1:1'] })
  const res = await fetch(origin + '/api/stream/synthetic-path?t=synthetic-query', {
    headers: { Cookie: 'value=synthetic-cookie' },
    redirect: 'manual',
  })
  assert.equal(res.status, 502)
  const logs = spawnSync('docker', ['logs', id], { encoding: 'utf8' })
  assert.equal(logs.status, 0)
  assert.doesNotMatch(logs.stdout + logs.stderr, /synthetic-(path|query|cookie)/)
})
