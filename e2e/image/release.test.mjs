import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  symlinkSync,
  copyFileSync,
  existsSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

const workflow = () => parse(readFileSync('.github/workflows/release.yml', 'utf8'))

test('only a published stable release can reach the registry after successful image tests', () => {
  const { on, jobs } = workflow()
  assert.deepEqual(on, { release: { types: ['published'] } })
  assert.equal(
    jobs.test.if,
    '${{ !github.event.release.draft && !github.event.release.prerelease }}',
  )
  assert.deepEqual(jobs.test.permissions, { contents: 'read' })
  const gate = jobs.test.steps.find((step) => step.uses === './.github/actions/check-image')
  assert.ok(gate)
  for (const step of [jobs.test, gate, jobs.publish]) assert.ok(!step['continue-on-error'])
  assert.equal(gate.if, undefined)
  assert.equal(jobs.publish.needs, 'test')
  assert.equal(jobs.publish.if, undefined)
  assert.equal(jobs.publish.permissions.packages, 'write')
})

test('release metadata identifies both tested revisions and immutable manifests', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'image-record-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const digest = (value) => 'sha256:' + createHash('sha256').update(value).digest('hex')
  const web = digest('synthetic web manifest')
  const server = digest('synthetic server manifest')
  const tested = join(dir, 'tested')
  mkdirSync(tested)
  mkdirSync(join(dir, 'scripts'))
  copyFileSync(resolve('scripts/image-record.sh'), join(dir, 'scripts/image-record.sh'))
  for (const tool of ['bash', 'cat']) symlinkSync('/bin/' + tool, join(dir, tool))
  function fake(name, script) {
    writeFileSync(join(dir, name), '#!/bin/bash\nset -eu\n' + script, { mode: 0o700 })
  }
  fake('sudo', 'exit 0')
  fake(
    'skopeo',
    `
    if [[ $1 == login ]]; then cat >/dev/null; exit; fi
    [[ $1 == copy && $2 == --digestfile ]]
    cat "\${4#docker-archive:}" > registry
    printf '%s' "$5" > destination
    printf '%s' "$DIGEST" > "$3"
  `,
  )
  fake(
    'gh',
    `
    [[ $1 == release && $2 == upload && $3 == "$TAG" ]]
    cat "$4"
  `,
  )
  writeFileSync(join(tested, 'web.tar'), 'tested bytes')
  writeFileSync(join(tested, 'server.digest'), server)
  const revision = 'a'.repeat(40)
  const pin = JSON.parse(readFileSync('src/graphql/schema.pin.json')).commit
  writeFileSync(join(tested, 'server.revision'), pin)
  const publish = workflow().jobs.publish.steps.find((step) => step.run)
  const record = ({ webDigest = web, tag = 'fixture', webRevision = revision } = {}) =>
    execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', publish.run], {
      cwd: join(dir, publish['working-directory']),
      env: {
        PATH: dir,
        DIGEST: webDigest,
        GITHUB_SHA: webRevision,
        TAG: tag,
        GITHUB_ACTOR: 'test',
        GH_TOKEN: '',
        GITHUB_REPOSITORY: 'streamarr/streamarr-web',
      },
      encoding: 'utf8',
      stdio: 'pipe',
    })
  assert.throws(() => record({ tag: 'invalid/tag' }))
  assert.equal(existsSync(join(tested, 'registry')), false)
  assert.deepEqual(JSON.parse(record()), {
    webRevision: revision,
    serverRevision: pin,
    webImage: 'ghcr.io/streamarr/streamarr-web@' + web,
    serverManifest: server,
  })
  assert.equal(readFileSync(join(tested, 'registry'), 'utf8'), 'tested bytes')
  assert.equal(
    readFileSync(join(tested, 'destination'), 'utf8'),
    'docker://ghcr.io/streamarr/streamarr-web:fixture',
  )
  assert.throws(() => record({ webDigest: '' }))
  assert.throws(() => record({ webRevision: 'HEAD' }))
  writeFileSync(join(tested, 'server.digest'), 'latest')
  assert.throws(() => record())
  writeFileSync(join(tested, 'server.digest'), server)
  writeFileSync(join(tested, 'server.revision'), 'main')
  assert.throws(() => record())
})
