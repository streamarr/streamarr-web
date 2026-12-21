import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { docker, serve } from './container.mjs'

test('a direct visit and both workers carry the complete production policy', async (t) => {
  const { origin } = await serve(t)
  for (const path of ['/link', '/sw.js', '/renewal-worker.js']) {
    const res = await fetch(origin + path)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), path === '/link' ? /text\/html/ : /javascript/)
    const policy = res.headers.get('content-security-policy')
    assert.match(policy, /frame-ancestors 'none'/)
    assert.equal(
      `/*\n  Content-Security-Policy: ${policy}\n`,
      readFileSync('dist/_headers', 'utf8'),
    )
  }
})

test('only app routes fall back to HTML on an isolated static host', async (t) => {
  const { origin, id } = await serve(t, { args: ['-e', 'API_UPSTREAM=unreachable.invalid:8080'] })
  assert.equal(docker('exec', id, 'id', '-u'), '1000')
  assert.equal(docker('exec', id, 'id', '-g'), '1000')
  for (const path of [
    '/api',
    '/api/auth/login',
    '/graphql',
    '/graphql/extra',
    '/.well-known',
    '/.well-known/jwks.json',
    '/actuator',
    '/actuator/health/readiness',
    '/actuator/env',
    '/assets/absent',
    '/fonts/missing.woff2',
    '/missing.js',
    '/_headers',
  ]) {
    const res = await fetch(origin + path, { redirect: 'manual' })
    assert.equal(res.status, 404, path)
    assert.doesNotMatch(await res.text(), /<!doctype html/i)
  }
})

test('a missing chunk cannot leave a cached 404 for a later release', async (t) => {
  const { origin } = await serve(t)
  const missing = await fetch(origin + '/assets/main-00000000.js', { redirect: 'manual' })
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('cache-control'), 'no-store')
})

test('HTML and workers ignore prior validators and only hashed assets are immutable', async (t) => {
  const { origin } = await serve(t)
  for (const path of ['/', '/link', '/index.html', '/sw.js', '/renewal-worker.js']) {
    const res = await fetch(origin + path, {
      headers: { 'If-Modified-Since': 'Wed, 01 Jan 2098 00:00:00 GMT' },
      redirect: 'manual',
    })
    assert.equal(res.status, 200, path)
    assert.equal(res.headers.get('cache-control'), 'no-store', path)
    for (const name of ['etag', 'last-modified']) assert.equal(res.headers.get(name), null, path)
  }
  const html = readFileSync('dist/index.html', 'utf8')
  const chunk = html.match(/src="(\/assets\/[^"]+\.js)"/)[1]
  const js = await fetch(origin + chunk)
  assert.match(js.headers.get('content-type'), /javascript/)
  assert.match(js.headers.get('cache-control'), /max-age=31536000, immutable/)
  const font = await fetch(
    origin + '/fonts/' + readdirSync('dist/fonts').find((name) => name.endsWith('.woff2')),
  )
  assert.match(font.headers.get('content-type'), /font\/woff2/)
  assert.doesNotMatch(font.headers.get('cache-control') ?? '', /immutable/)
})
