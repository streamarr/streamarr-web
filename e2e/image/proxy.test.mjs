import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { serve, stub, certificate, docker } from './container.mjs'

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

test('the default TCP listener does not advertise HTTP/3 on its internal port', async (t) => {
  const { origin } = await serve(t, { mode: 'https', args: certificate() })
  const res = await fetch(origin + '/link')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('alt-svc'), null)
})

async function openRange(t) {
  const { args } = stub(t)
  const { id, origin } = await serve(t, { mode: 'https', args: [...args, ...certificate()] })
  const path = '/api/stream/test/source.mp4?ps=test&t=synthetic%2Bvalue'
  const res = await fetch(origin + path, {
    redirect: 'manual',
    headers: { range: 'bytes=1-4', Cookie: 'value=synthetic-cookie' },
  })
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), 'bytes 1-4/6')
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(new TextDecoder().decode(first.value), '12')
  return { reader, origin, id }
}

test(
  'default TLS streams the requested range unchanged before the upstream finishes',
  { timeout: 15000 },
  async (t) => {
    const { reader, origin } = await openRange(t)
    const finish = await fetch(origin + '/api/finish', { method: 'POST' })
    assert.equal(finish.status, 204)
    assert.equal(new TextDecoder().decode((await reader.read()).value), '34')
  },
)

function assertPrivateLogs(id) {
  docker('stop', id)
  const logs = spawnSync('docker', ['logs', id], { encoding: 'utf8' })
  assert.equal(logs.status, 0)
  const output = logs.stdout + logs.stderr
  assert.equal(
    /synthetic|\/api\/stream\//.test(output),
    false,
    'Stream request leaked into Caddy logs',
  )
}

test(
  'an interrupted range ends early without logging the playback URL or cookie',
  { timeout: 15000 },
  async (t) => {
    const { id, origin, reader } = await openRange(t)
    const interrupt = await fetch(origin + '/api/interrupt', { method: 'POST' })
    assert.equal(interrupt.status, 204)
    await assert.rejects(reader.read(), TypeError)
    assertPrivateLogs(id)
  },
)

test('a failed upstream returns an error without logging stream URLs or cookies', async (t) => {
  const { id, origin } = await serve(t, { mode: 'http', args: ['-e', 'API_UPSTREAM=127.0.0.1:1'] })
  const res = await fetch(origin + '/api/stream/synthetic-path?t=synthetic-query', {
    headers: { Cookie: 'value=synthetic-cookie' },
    redirect: 'manual',
  })
  assert.equal(res.status, 502)
  assertPrivateLogs(id)
})
