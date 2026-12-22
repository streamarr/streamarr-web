import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, cpSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { docker } from './container.mjs'

for (const [condition, input] of Object.entries({
  missing: null,
  empty: '',
  blank: '/*\n  Content-Security-Policy:   \n',
})) {
  test(`the image build fails when the policy is ${condition}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'web-build-'))
    t.after(() => rmSync(dir, { recursive: true }))
    for (const path of ['Dockerfile', 'deploy']) cpSync(path, join(dir, path), { recursive: true })
    mkdirSync(join(dir, 'dist'))
    if (input !== null) writeFileSync(join(dir, 'dist/_headers'), input)
    assert.throws(
      () => docker('build', '--progress=plain', dir),
      /\d+\.\d+ Missing Content-Security-Policy/,
    )
  })
}
