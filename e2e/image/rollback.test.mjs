import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, docker, serve } from './container.mjs'

const workers = ['sw.js', 'renewal-worker.js']

function release(t, version) {
  const dir = mkdtempSync(join(tmpdir(), 'web-release-'))
  cleanup(t).defer(() => rmSync(dir, { recursive: true }))
  for (const path of ['Dockerfile', 'deploy', 'dist'])
    cpSync(path, join(dir, path), { recursive: true })
  const read = (name) => readFileSync(join(dir, 'dist', name), 'utf8')
  function replace(name, text) {
    const file = join(dir, 'dist', name)
    writeFileSync(file, text)
    utimesSync(file, 1700000000, 1700000000)
  }
  const html = read('index.html')
  const entry = html.match(/src="\/(assets\/main-[^"]+\.js)"/)[1]
  const source = read(entry) + `\ndocument.documentElement.dataset.release="${version}"`
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 8)
  const chunk = 'assets/main-' + hash + '.js'
  replace(chunk, source)
  replace('index.html', html.replace(entry, chunk))
  for (const worker of workers) replace(worker, read(worker) + '\n// ' + version)
  replace('_headers', read('_headers').trimEnd() + '; report-to release-' + version + '\n')
  const image = docker('build', '-q', dir)
  cleanup(t).defer(() => docker('image', 'rm', image))
  return { version, image, read, chunk }
}

test('one cached browser follows the HTML, policy, chunks and workers through upgrade and rollback', async (t) => {
  const a = release(t, 'A')
  const b = release(t, 'B')
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const context = await browser.newContext()
  let port
  for (const { image, read, chunk, version } of [a, b, a]) {
    const { id, origin } = await serve(t, { image, port })
    const page = await context.newPage()
    const loaded = new Set()
    page.on('response', (response) => loaded.add(response.url()))
    const navigation = await page.goto(origin + '/login')
    const policy = navigation.headers()['content-security-policy']
    assert.equal(await navigation.text(), read('index.html'))
    assert.ok(policy.endsWith('report-to release-' + version))
    assert.ok(loaded.has(origin + '/' + chunk))
    assert.equal(await page.locator('html').getAttribute('data-release'), version)
    if (!port) {
      const status = await page.evaluate(async (path) => (await fetch(path)).status, '/' + b.chunk)
      assert.equal(status, 404)
    }
    port = new URL(origin).port
    for (const worker of workers) {
      const result = await page.evaluate(async (path) => {
        const response = await fetch(path)
        return {
          policy: response.headers.get('content-security-policy'),
          script: await response.text(),
        }
      }, '/' + worker)
      assert.deepEqual(result, { policy, script: read(worker) })
    }
    await page.close()
    docker('stop', id)
  }
})
