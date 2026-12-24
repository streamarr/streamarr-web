import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Lexer, Parser, Evaluator, data } from '@actions/expressions'
import { parse, parseDocument } from 'yaml'

const read = (file) => fs.readFileSync(file, 'utf8')
const actionYaml = read('.github/actions/check-image/action.yml')
const imageSteps = parse(actionYaml).runs.steps
const imageStep = (id) => imageSteps.find((s) => s.id === id)
const expand = (value, context) =>
  value.replace(/\$\{\{[^}]+\}\}/g, (part) => expression(part, context))
const workflow = (name) => parse(read('.github/workflows/' + name + '.yml'))

test('Release Please starts at v0.1.0 and leaves later Node releases to the commit history', () => {
  const config = JSON.parse(read('release-please-config.json'))
  assert.equal(config['bootstrap-sha'], 'b9b1ffe076b132a2c4bd346bbb891519018eb127')
  const project = config.packages['.']
  const last = JSON.parse(read('.release-please-manifest.json'))['.']
  if (!fs.existsSync('CHANGELOG.md')) assert.equal(last, '0.0.0')
  assert.equal(project['release-type'], 'node')
  assert.equal(project['initial-version'], '0.1.0')
  assert.equal(config['release-as'] ?? project['release-as'], undefined)
  assert.equal(
    last === '0.0.0' ? project['initial-version'] : last,
    JSON.parse(read('package.json')).version,
  )
  assert.equal(project.draft, true)
  assert.equal(project['force-tag-creation'], true)
  assert.equal(project['include-component-in-tag'], false)
  assert.equal(project['include-v-in-tag'], true)
  const visible = project['changelog-sections']
    .filter((section) => !section.hidden)
    .map((section) => section.type)
  for (const subject of ['structural', 'behavioral']) assert.ok(visible.includes(subject))
  const release = workflow('release-please')
  assert.deepEqual(release.on.push.branches, ['main'])
  assert.equal(release.jobs.release.with['project-type'], 'node')
})

test('six shared jobs use the same immutable revision and only the required permissions', () => {
  const shared = 'streamarr/streamarr-workflows/.github/workflows/'
  const readOnly = { contents: 'read' }
  const pin = workflow('publish-web').jobs.index.uses.split('@')[1]
  assert.match(pin, /^[0-9a-f]{40}$/)
  for (const [file, id, expected, target] of [
    ['release-please', 'release', readOnly, 'release-please'],
    ['release', 'validate_release', readOnly, 'validate-release'],
    ['release', 'check_asset', readOnly],
    ['release', 'image', readOnly],
    ['release', 'publish', readOnly],
    ['release', 'record', { contents: 'write' }],
    ['release', 'complete', {}],
    ['ci', 'image', readOnly],
    ['ci', 'publish_snapshot', readOnly],
    ['check-image', 'check', readOnly],
    ['publish-web', 'native', readOnly],
    ['publish-web', 'index', readOnly, 'publish-image'],
    ['preview', 'authorize_preview', { 'pull-requests': 'read' }, 'authorize-preview'],
    ['preview', 'build_preview', readOnly],
    ['preview', 'publish_preview', { 'pull-requests': 'write' }, 'publish-preview'],
    ['preview-cleanup', 'delete_preview_tag', {}, 'preview-cleanup'],
  ]) {
    const { jobs, permissions } = workflow(file)
    assert.deepEqual(jobs[id].permissions ?? permissions, expected, file + '/' + id)
    if (target) assert.equal(jobs[id].uses, shared + target + '.yml@' + pin)
  }
})

function expression(source, context) {
  const tokens = new Lexer(source.replace(/^\$\{\{|\}\}$/g, '')).lex().tokens
  const ast = new Parser(tokens, Object.keys(context), []).parse()
  const inputs = JSON.parse(JSON.stringify(context), data.reviver)
  return new Evaluator(ast, inputs).evaluate().coerceString()
}

test('only a released stable version or an explicit main retry reaches shared Node validation', () => {
  const { on, jobs } = workflow('release')
  const validate = jobs.validate_release
  assert.deepEqual(Object.keys(on).sort(), ['release', 'workflow_dispatch'])
  assert.deepEqual(on.release.types, ['released'])
  assert.equal(on.workflow_dispatch.inputs.tag.required, true)
  const allowed = ({ event = 'release', action = 'released', tag = '', ref, ...options } = {}) => {
    const release = { draft: false, prerelease: false, ...options }
    const github = { event_name: event, ref: ref ?? 'refs/heads/main', event: { action, release } }
    return expression(validate.if, { github, inputs: { tag } })
  }
  assert.equal(allowed(), 'true')
  assert.equal(allowed({ event: 'workflow_dispatch', tag: 'v0.1.0' }), 'true')
  for (const rejected of [
    { event: 'push', ref: 'refs/tags/v0.1.0' },
    { draft: true },
    { prerelease: true },
    { action: 'edited' },
    { event: 'workflow_dispatch' },
    { event: 'workflow_dispatch', tag: 'v0.1.0', ref: 'refs/heads/topic' },
  ])
    assert.equal(allowed(rejected), 'false', JSON.stringify(rejected))
  assert.equal(validate.with['project-type'], 'node')
  assert.equal(expression(validate.with.tag, { inputs: { tag: 'v0.1.0' } }), 'v0.1.0')
})

const revision = 'a'.repeat(40)
const server = JSON.parse(read('src/graphql/schema.pin.json')).commit
const digest = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const repo = 'streamarr/streamarr-web'
const sources = { sourceRevision: revision, serverRevision: server }
const revisions = { REVISION: revision, SERVER_REVISION: server }
const images = { ...revisions, WEB_IMAGE: 'web', SERVER_IMAGE: 'server' }
const authorized = (sha) => ({ needs: { authorize_preview: { outputs: { revision: sha } } } })

function fixture(t) {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'web-publish-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  for (const name of ['bash', 'jq', 'tar', 'cat', 'cp', 'sha256sum', 'node', 'awk']) {
    fs.symlinkSync(execFileSync('which', [name], { encoding: 'utf8' }).trim(), join(cwd, name))
  }
  const file = (name) => join(cwd, name)
  const json = (name) => JSON.parse(read(file(name)))
  const put = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value))
  const fake = (name, code) =>
    fs.writeFileSync(file(name), '#!/bin/bash\nset -eu\n' + code, { mode: 0o700 })
  const run = (command, env) =>
    execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', command], {
      cwd,
      env: { PATH: cwd, GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: file('output'), ...env },
      stdio: 'pipe',
      timeout: 10_000,
    })
  const docker = (script) => fake('docker', script)
  const gh = (script) => fake('gh', script)
  const curl = (script) => fake('curl', script)
  return { file, json, put, fake, run, docker, gh, curl }
}

test('each native archive records the tested bytes and the exact server manifest', (t) => {
  const { put, json, run, docker, file } = fixture(t)
  const save = imageStep('archive')
  docker(`
    case "$*" in
      *inspect*web) echo "linux/$HOST:$REVISION" ;;
      *inspect*server) echo "linux/$SERVER_HOST:$SERVER_REVISION" ;;
      "save web -o web.tar") printf 'tested %s' "$HOST" > web.tar ;;
      "save server") tar -cf - index.json ;;
      *) exit 9 ;;
    esac
  `)
  for (const arch of ['amd64', 'arm64']) {
    const manifest = digest(arch)
    put('index.json', { manifests: [{ digest: manifest }] })
    const env = { ...images, ARCHITECTURE: arch, HOST: arch, SERVER_HOST: arch }
    const archive = (changes) => run(save.run, { ...env, ...changes })
    assert.throws(() => archive({ HOST: 'wrong' }))
    assert.throws(() => archive({ SERVER_HOST: 'wrong' }))
    archive()
    assert.equal(read(file('web.tar')), 'tested ' + arch)
    const evidence = { ...sources, architecture: arch, serverManifest: manifest }
    const archiveHash = digest('tested ' + arch)
    assert.deepEqual(json(arch + '-compatibility.json'), { ...evidence, archive: archiveHash })
    put('index.json', { manifests: [{ digest: manifest }, { digest: manifest }] })
    assert.throws(() => archive())
    put('index.json', { manifests: [{ digest: 'latest' }] })
    assert.throws(() => archive())
  }
})

test('required CI and validated releases run the same two native compatibility jobs', () => {
  const ci = workflow('ci').jobs
  assert.ok(ci.build.needs.includes('image'))
  assert.equal(ci.image.uses, './.github/workflows/check-image.yml')
  const job = workflow('release').jobs.image
  assert.equal(job.uses, ci.image.uses)
  const tag = { version: '0.1.0', revision }
  const needs = { validate_release: { outputs: tag } }
  for (const key of Object.keys(tag)) assert.equal(expression(job.with[key], { needs }), tag[key])
  const { check } = workflow('check-image').jobs
  assert.deepEqual(check.strategy.matrix.include, [
    { architecture: 'amd64', runner: 'ubuntu-24.04' },
    { architecture: 'arm64', runner: 'ubuntu-24.04-arm' },
  ])
  const { steps } = check
  const image = parseDocument(actionYaml).getIn(['inputs', 'image'])
  assert.equal(image.get('default'), 'streamarr-web:test')
  assert.ok(!image.flow || image.get('default', true).type !== 'PLAIN', 'Quote tags in flow YAML')
  const verify = steps.findIndex((s) => s.uses === './.github/actions/check-image')
  assert.ok(verify > 0)
  assert.equal(expression(steps[0].with.ref, { inputs: tag }), revision)
  assert.equal(check['continue-on-error'], undefined)
  assert.equal(steps[verify].if, undefined)
  assert.equal(steps[verify]['continue-on-error'], undefined)
  const [archive, receipt] = steps.slice(verify + 1)
  assert.equal(archive.with.path, 'web.tar')
  assert.equal(expression(archive.if, { github: { event_name: 'pull_request' } }), 'false')
  for (const event_name of ['release', 'push', 'workflow_dispatch'])
    assert.equal(expression(archive.if, { github: { event_name } }), 'true')
  for (const architecture of ['amd64', 'arm64']) {
    const ctx = { matrix: { architecture } }
    assert.equal(expression(steps[verify].with.architecture, ctx), architecture)
    assert.equal(expand(receipt.with.path, ctx), architecture + '-compatibility.json')
  }
})

test('native and preview builds upload only a failed synthetic trace before deployment', () => {
  const uploads = imageSteps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'))
  assert.equal(uploads.length, 1, 'Only failed Caddy traces can leave the image check')
  const [upload] = uploads
  const native = workflow('check-image').jobs.check.steps
  assert.equal(upload.uses, native.find((step) => step.with?.path === 'web.tar').uses)
  assert.equal(imageSteps[imageSteps.indexOf(upload) - 1].id, 'caddy')
  assert.equal(imageSteps[imageSteps.indexOf(upload) + 1].id, 'server')
  for (const step of [imageStep('caddy'), imageStep('server')]) {
    assert.equal(step['continue-on-error'], undefined)
    assert.equal(step.if, undefined)
    assert.equal(expression(step.env.WEB_IMAGE, { inputs: { image: 'fixture' } }), 'fixture')
  }
  assert.ok(upload.if.includes('failure()'), 'Override the implicit success condition')
  for (const outcome of ['success', 'failure', 'skipped']) {
    const condition = upload.if.replace('failure()', String(outcome !== 'success'))
    const steps = { caddy: { outcome } }
    assert.equal(expression(condition, { steps }), String(outcome === 'failure'))
  }
  for (const architecture of ['amd64', 'arm64', '']) {
    const directory = architecture ? '.' : 'web'
    const ctx = { inputs: { directory, architecture }, github: { run_attempt: 2 } }
    assert.equal(expand(upload.with.name, ctx), `caddy-traces-${architecture || 'amd64'}-2`)
    assert.equal(expand(upload.with.path, ctx), directory + '/e2e/test-results/caddy/*/trace.zip')
  }
  assert.equal(upload.with['retention-days'], 3)
  assert.equal(upload.with['if-no-files-found'], 'ignore')
})

test('only tested native bytes reach Docker Hub and the shared publisher receives immutable receipts', (t) => {
  const { run, docker, put, file, json } = fixture(t)
  const { native } = workflow('publish-web').jobs
  const [verify, push] = native.steps.filter((step) => step.run)
  assert.deepEqual(native.strategy.matrix.architecture, ['amd64', 'arm64'])
  assert.ok(native.steps.every((step) => !step.uses?.startsWith('actions/checkout')))
  docker(`
    case "$*" in
      "load -i web.tar") cp web.tar loaded ;;
      *inspect*streamarr-web:test) echo "linux/$ARCHITECTURE:$REVISION:$LABEL" ;;
      "tag streamarr-web:test "*) cp loaded tagged ;;
      "push "*) cp tagged registry; printf %s "$2" > destination ;;
      *inspect*) echo "streamarr/streamarr-web@$DIGEST" ;;
      *) exit 9 ;;
    esac
  `)
  const version = { VERSION: '0.1.0', LABEL: '0.1.0', REVISION: revision }
  for (const architecture of ['amd64', 'arm64']) {
    const bytes = 'tested ' + architecture
    const env = { ...version, ARCHITECTURE: architecture, DIGEST: digest(architecture) }
    const source = { sourceRevision: revision, architecture }
    const receipt = { ...source, archive: digest(bytes) }
    const name = architecture + '-compatibility.json'
    put(name, receipt)
    fs.writeFileSync(file('web.tar'), 'changed')
    assert.throws(() => run(verify.run, env))
    fs.writeFileSync(file('web.tar'), bytes)
    for (const invalid of [{ architecture: 'other' }, { sourceRevision: 'b'.repeat(40) }]) {
      put(name, { ...receipt, ...invalid })
      assert.throws(() => run(verify.run, env))
    }
    put(name, receipt)
    assert.throws(() => run(verify.run, { ...env, LABEL: 'old' }))
    run(verify.run, env)
    run(push.run, env)
    assert.equal(read(file('registry')), bytes)
    assert.equal(read(file('destination')), repo + ':sha-' + revision + '-' + architecture)
    const image = repo + '@' + digest(architecture)
    assert.deepEqual(json(architecture + '-image.json'), { ...source, image })
    assert.throws(() => run(push.run, { ...env, DIGEST: 'invalid' }))
  }
})

test('only a reviewed main push publishes a snapshot and only validated releases can publish stable tags', () => {
  const ci = workflow('ci').jobs
  const release = workflow('release').jobs
  const publish = workflow('publish-web').jobs
  const push = { repository: repo, event_name: 'push', sha: revision }
  const main = { ...push, ref: 'refs/heads/main', run_attempt: '1' }
  const snapshot = { kind: 'snapshot', revision, version: '0.1.0-SNAPSHOT' }
  const stable = { kind: 'release', revision, version: '0.1.0' }
  const allows = (github, inputs) => expression(publish.native.if, { github, inputs })
  assert.equal(allows(main, snapshot), 'true')
  assert.equal(allows(main, stable), 'false')
  assert.equal(allows(main, { ...snapshot, revision: 'b'.repeat(40) }), 'false')
  assert.equal(allows(main, { ...snapshot, version: '0.1.0' }), 'false')
  assert.equal(allows({ ...main, event_name: 'workflow_dispatch' }, stable), 'true')
  const published = { ...main, event_name: 'release', event: { action: 'released' } }
  assert.equal(allows(published, stable), 'true')
  for (const rejected of [
    { ref: 'refs/heads/topic' },
    { event_name: 'pull_request' },
    { event_name: 'issue_comment' },
    { repository: 'example/fork' },
  ]) {
    const github = { ...main, ...rejected }
    assert.equal(allows(github, snapshot), 'false')
    assert.equal(expression(ci.publish_snapshot.if, { github }), 'false')
  }
  assert.equal(expression(ci.publish_snapshot.if, { github: main }), 'true')
  assert.deepEqual(ci.publish_snapshot.needs.sort(), ['build', 'image'])
  assert.deepEqual(release.publish.needs.sort(), ['image', 'validate_release'])
  assert.equal(release.publish.if, undefined)
  const retry = { ...main, event_name: 'workflow_dispatch', run_attempt: '2' }
  assert.equal(allows(retry, stable), 'false')
  const index = (inputs, github) => expression(publish.index.if ?? 'true', { inputs, github })
  assert.equal(index(stable, retry), 'false')
  assert.equal(index(stable, { ...retry, run_attempt: '1' }), 'true')
  assert.equal(index(snapshot, main), 'true')
  assert.equal(ci.publish_snapshot.uses, release.publish.uses)
  for (const [job, inputs] of [
    [ci.publish_snapshot, snapshot],
    [release.publish, stable],
  ]) {
    const needs = {
      image: { outputs: { version: snapshot.version } },
      validate_release: { outputs: stable },
    }
    assert.equal(job.with.kind, inputs.kind)
    for (const key of ['version', 'revision'])
      assert.equal(expression(job.with[key], { github: main, needs }), inputs[key])
    assert.equal(expression(publish.index.with['publication-kind'], { inputs }), inputs.kind)
  }
  assert.equal(publish.index.needs, 'native')
  assert.equal(publish.index.with['image-repository'], repo)
  assert.equal(publish.index.with['artifact-pattern'], 'web-native-*')
})

test('releases and retries share a queue while new pushes cannot cancel a running main snapshot', () => {
  const release = workflow('release').concurrency
  assert.equal(release.group, 'publish-release')
  assert.equal(release.queue, 'max')
  assert.equal(release['cancel-in-progress'], false)
  const cancel = (ref) =>
    expression(String(workflow('ci').concurrency['cancel-in-progress']), { github: { ref } })
  assert.equal(cancel('refs/heads/main'), 'false')
  assert.equal(cancel('refs/pull/42/merge'), 'true')
})

test('skipping publication or the record fails the release but a recovered attachment succeeds', (t) => {
  const { complete } = workflow('release').jobs
  const { run } = fixture(t)
  const finish = ({ publish = 'success', record = 'success' } = {}) => {
    const needs = { publish: { result: publish }, record: { result: record } }
    const [gate] = complete.steps
    if (expression(gate.if, { needs }) === 'true') run(gate.run, {})
  }
  assert.throws(() => finish({ publish: 'skipped', record: 'skipped' }))
  assert.throws(() => finish({ publish: 'skipped' }))
  assert.throws(() => finish({ record: 'skipped' }))
  assert.throws(() => finish({ record: 'failure' }))
  assert.throws(() => finish({ publish: 'cancelled' }))
  finish()
  assert.equal(complete.if, 'always()')
  assert.deepEqual(complete.needs.sort(), ['publish', 'record'])
})

test('fresh releases and manual retries require an accessible public repository, an absent stable tag and no record', (t) => {
  const { run, gh, curl, put } = fixture(t)
  const jobs = workflow('release').jobs
  const preflight = jobs.check_asset
  assert.equal(preflight.needs, 'validate_release')
  assert.ok(jobs.image.needs.includes('check_asset'))
  gh(`
    [[ $1 == release && $2 == view && $3 == v0.1.0 ]] || exit 9
    cat release
  `)
  curl(`
    hub=https://hub.docker.com/v2/namespaces/streamarr/repositories/streamarr-web
    case "$*" in
      *" $hub") [[ $REPOSITORY == 200 ]] || exit 22; cat repository ;;
      *" $hub/tags/0.1.0") [[ "$*" == *--head* ]] || exit 9; printf %s "$TAG" ;;
      *) exit 9 ;;
    esac
  `)
  const check = ({ tag = '404', repository = '200' } = {}) =>
    run(preflight.steps[0].run, { VERSION: '0.1.0', TAG: tag, REPOSITORY: repository })
  put('release', { assets: [{ name: 'notes.md' }] })
  const available = { namespace: 'streamarr', name: 'streamarr-web', is_private: false }
  put('repository', available)
  check()
  for (const tag of ['200', '401', '403', '429', '500', '', '404 invalid'])
    assert.throws(() => check({ tag }), tag)
  for (const repository of ['401', '403', '404', '500']) assert.throws(() => check({ repository }))
  for (const invalid of [{ name: null }, { is_private: true }, { name: 'another-repo' }]) {
    put('repository', { ...available, ...invalid })
    assert.throws(() => check())
  }
  put('repository', available)
  for (const assets of [[{ name: 'images.json' }], undefined, {}]) {
    put('release', { assets })
    assert.throws(check)
  }
})

test('the stable release carries the immutable index and canonical amd64 server manifest from matching evidence', (t) => {
  const { run, put, gh, json, file } = fixture(t)
  const record = workflow('release').jobs.record
  assert.deepEqual(record.needs.sort(), ['publish', 'validate_release'])
  const [evidenceFiles, indexFile, upload] = record.steps
  assert.deepEqual(evidenceFiles.with, { pattern: 'web-compatibility-*', 'merge-multiple': true })
  const context = { needs: { validate_release: { outputs: { revision } } } }
  assert.deepEqual(Object.keys(indexFile.with), ['name'])
  assert.equal(expand(indexFile.with.name, context), 'published-image-' + revision)
  const { outputs } = workflow('publish-web').on.workflow_call
  const index = digest('tested index')
  const webImage = repo + '@' + index
  const receipt = { sourceRevision: revision, version: '0.1.0', image: webImage }
  assert.deepEqual(Object.keys(outputs), ['digest'])
  const save = ({ value = index, webRevision = revision, offline = false } = {}) => {
    const jobs = { index: { outputs: { image: '', digest: value } } }
    const published = { digest: expression(outputs.digest.value, { jobs }) }
    const needs = {
      validate_release: { outputs: { revision: webRevision, version: '0.1.0' } },
      publish: { outputs: published },
    }
    const env = { OFFLINE: String(offline) }
    for (const [key, input] of Object.entries(upload.env))
      env[key] = expression(input, { needs, github: { token: 'fixture' } })
    return run(upload.run, env)
  }
  put('image.json', receipt)
  gh(`
    [[ "$*" == "release upload v0.1.0 images.json --repo streamarr/streamarr-web" ]] || exit 9
    [[ $OFFLINE == false ]] || exit 22
    [[ ! -e attached ]] || exit 10
    cp images.json attached
  `)
  const evidence = (arch) => ({ ...sources, architecture: arch, serverManifest: digest(arch) })
  put('amd64-compatibility.json', evidence('amd64'))
  assert.throws(() => save())
  for (const invalid of [
    { serverRevision: 'b'.repeat(40) },
    { serverManifest: 'latest' },
    { serverManifest: digest('invalid') + '\n' },
    { architecture: 'amd64' },
    { sourceRevision: 'HEAD' },
  ]) {
    put('arm64-compatibility.json', { ...evidence('arm64'), ...invalid })
    assert.throws(() => save())
  }
  put('arm64-compatibility.json', evidence('arm64'))
  for (const value of ['', 'sha256:bad', index + '\n', index.toUpperCase(), webImage]) {
    put('image.json', { ...receipt, image: repo + '@' + value })
    assert.throws(() => save({ value }))
  }
  fs.unlinkSync(file('image.json'))
  assert.throws(() => save())
  put('image.json', receipt)
  assert.throws(() => save({ value: '' }))
  assert.throws(() => save({ value: digest('rebuilt') }))
  assert.throws(() => save({ webRevision: 'HEAD' }))
  assert.throws(() => save({ offline: true }))
  for (const conflict of [
    { version: '0.1.1' },
    { sourceRevision: 'b'.repeat(40) },
    { image: repo + '@' + digest('rebuilt') },
    { image: 'other/image@' + index },
    { image: repo + ':latest' },
    { image: repo + ':pr-42' },
  ]) {
    put('image.json', { ...receipt, ...conflict })
    assert.throws(() => save())
  }
  assert.equal(fs.existsSync(file('attached')), false)
  put('image.json', receipt)
  save()
  assert.deepEqual(json('attached'), {
    webRevision: revision,
    serverRevision: server,
    webImage,
    serverManifest: digest('amd64'),
  })
  assert.throws(() => save())
  assert.equal(json('attached').webImage, webImage)
})

test('preview builds require the shared authorization result and use only that immutable head', (t) => {
  const { on, jobs } = workflow('preview')
  assert.deepEqual(on, { issue_comment: { types: ['created'] } })
  const gate = jobs.authorize_preview
  const build = jobs.build_preview
  assert.equal(build.needs, 'authorize_preview')
  assert.equal(build['continue-on-error'], undefined)
  assert.equal(gate.secrets, undefined)
  assert.equal(gate.with, undefined)
  const eligible = ({ role = 'OWNER', body = '/deploy-preview', pr = true } = {}) => {
    const issue = pr ? { pull_request: { url: 'fixture' } } : {}
    const event = { issue, comment: { author_association: role, body } }
    return expression('!!(' + gate.if + ')', { github: { event } })
  }
  for (const role of ['OWNER', 'MEMBER', 'COLLABORATOR']) assert.equal(eligible({ role }), 'true')
  assert.equal(eligible({ pr: false }), 'false')
  assert.equal(eligible({ role: 'CONTRIBUTOR' }), 'false')
  assert.equal(eligible({ body: '/deploy-preview now' }), 'false')
  assert.equal(eligible({ body: ' /deploy-preview' }), 'false')
  assert.equal(expression(build.if, authorized('')), 'false')
  assert.equal(expression(build.if, authorized(revision)), 'true')
  const { run } = fixture(t)
  const [guard] = build.steps
  const validate = (sha) =>
    run(guard.run, { REVISION: expression(guard.env.REVISION, authorized(sha)) })
  validate(revision)
  for (const invalid of ['', 'refs/pull/42/head', 'main', revision.slice(1)])
    assert.throws(() => validate(invalid))
  const source = build.steps.find((s) => s.with?.path === 'web')
  assert.ok(source.uses.startsWith('actions/checkout@'))
  assert.equal(expression(source.with.ref, authorized(revision)), revision)
  assert.equal(source.with['persist-credentials'], false)
})

test('the image build checks out only the server commit pinned by the selected web revision', (t) => {
  const { run, file, fake, put } = fixture(t)
  const contract = imageStep('contract')
  const checkout = imageSteps.find((s) => s.uses?.startsWith('actions/checkout@'))
  assert.equal(checkout.with.repository, 'streamarr/streamarr-server')
  assert.equal(checkout.with['persist-credentials'], false)
  fs.mkdirSync(file('src/graphql'), { recursive: true })
  fake('git', 'echo "$WEB_SHA"')
  const resolve = (commit) => {
    put('src/graphql/schema.pin.json', { commit })
    run(contract.run, { WEB_SHA: revision })
  }
  for (const bad of [undefined, '', 'main', server + '\nweb=another-head'])
    assert.throws(() => resolve(bad))
  resolve(server)
  const lines = read(file('output')).trim().split('\n')
  const outputs = Object.fromEntries(lines.map((line) => line.split('=')))
  const context = { steps: { contract: { outputs } } }
  assert.equal(expression(checkout.with.ref, context), server)
  assert.equal(expression(imageStep('build').env.REVISION, context), revision)
  assert.equal(expression(imageStep('build').env.SERVER_REVISION, context), server)
})

test('preview and release images are built without restoring or saving Actions caches', () => {
  const setup = imageSteps.find((s) => s.uses?.startsWith('actions/setup-node@'))
  const preview = workflow('preview').jobs.build_preview.steps
  const native = workflow('check-image').jobs.check.steps
  const actions = [...preview, ...native, ...imageSteps].filter((s) => s.uses)
  for (const { uses, with: options } of actions) {
    assert.ok(!uses.startsWith('actions/cache'))
    if (uses.startsWith('actions/setup-node@'))
      assert.equal(options['package-manager-cache'], false)
    assert.equal(options?.cache, undefined)
  }
  const local = (steps) => steps.map((s) => s.uses).filter((id) => id?.startsWith('./'))
  assert.deepEqual(local(imageSteps), [])
  assert.deepEqual(local(preview), ['./trusted/.github/actions/check-image'])
  assert.deepEqual(local(native), ['./.github/actions/check-image'])
  for (const directory of ['web', '.']) {
    const ctx = { inputs: { directory } }
    for (const id of ['contract', 'build', 'caddy', 'server'])
      assert.equal(expression(imageStep(id)['working-directory'], ctx), directory)
    assert.equal(expand(setup.with['node-version-file'], ctx), directory + '/.nvmrc')
  }
})

test('only the verified amd64 archive reaches the trusted preview publisher', (t) => {
  const { jobs } = workflow('preview')
  const build = jobs.build_preview
  const { run, docker, file } = fixture(t)
  assert.equal(build.secrets, undefined)
  const [, trusted, checkout, verify, save, upload] = build.steps
  assert.equal(trusted.with.path, 'trusted')
  assert.equal(trusted.with['sparse-checkout'], '.github/actions/check-image')
  const github = { repository: repo, run_id: 123, run_attempt: 2, sha: 'c'.repeat(40) }
  assert.equal(expression(trusted.with.ref, { github }), github.sha)
  assert.equal(trusted.with['persist-credentials'], false)
  assert.equal(checkout.with.path, 'web')
  assert.equal(verify.uses, './trusted/.github/actions/check-image')
  assert.equal(verify.with.directory, checkout.with.path)
  const issue = { github: { event: { issue: { number: 42 } } } }
  assert.equal(expand(verify.with.version, issue), 'pr-42')
  assert.equal(verify.if, undefined)
  assert.equal(save.env.WEB_IMAGE, verify.with.image)
  const buildImage = expand(build.env.BUILD_IMAGE, { github })
  docker(`
    if [[ $1 == image && $2 == inspect ]]; then echo "linux/amd64:$LABEL"; exit; fi
    [[ "$1" == save && "$2" == index.docker.io/streamarr/streamarr-web:build-123-2-x86_64 && "$3" == -o ]] || exit 9
    printf 'tested preview' > "$4"
  `)
  const archive = (label) =>
    run(save.run, {
      WEB_IMAGE: buildImage,
      RUNNER_TEMP: file('.'),
      REVISION: expression(save.env.REVISION, authorized(revision)),
      LABEL: label,
    })
  for (const label of ['', 'b'.repeat(40)]) assert.throws(() => archive(label))
  assert.equal(fs.existsSync(file('preview-image.tar')), false)
  archive(revision)
  assert.equal(read(file('preview-image.tar')), 'tested preview')
  assert.equal(upload.with.name, 'preview-image')
  assert.equal(upload.with.path, '${{ runner.temp }}/preview-image.tar')
  assert.equal(jobs.publish_preview.needs, 'build_preview')
  assert.equal(jobs.publish_preview.steps, undefined)
})

test('preview cleanup skips fork closures before passing any secrets', () => {
  const jobs = workflow('preview').jobs
  const cleanup = workflow('preview-cleanup')
  assert.deepEqual(cleanup.on, { pull_request: { types: ['closed'] } })
  assert.deepEqual(cleanup.permissions, {})
  const remove = cleanup.jobs.delete_preview_tag
  const enabled = (full_name) =>
    expression(remove.if ?? 'true', {
      github: { repository: repo, event: { pull_request: { head: { repo: { full_name } } } } },
    })
  assert.equal(enabled(repo), 'true')
  assert.equal(enabled('fixture/streamarr-web'), 'false')
  assert.equal(enabled(''), 'false')
  assert.equal(remove.steps, undefined)
  for (const job of [jobs.publish_preview, cleanup.jobs.delete_preview_tag]) {
    assert.deepEqual(Object.keys(job.secrets).sort(), ['dockerhub-token', 'dockerhub-username'])
    assert.equal(job.with, undefined)
  }
})

function imageBuild(t) {
  const { fake, docker, file, run, put, json } = fixture(t)
  for (const dir of ['pinned-server', 'e2e/image', 'node_modules/.bin'])
    fs.mkdirSync(file(dir), { recursive: true })
  for (const tool of ['npm', 'sudo', 'pinned-server/mvnw', 'node_modules/.bin/playwright'])
    fake(tool, 'exit 0')
  fake('git', 'echo "$SERVER_REVISION"')
  docker(`
    if [[ $* == *"web ."* ]]; then printf %s "$*" > web; exit; fi
    [[ $* == *"pinned-server/target"* ]] || exit 9
    echo ok > server
  `)
  const env = { ...images, SERVER_DIR: file('pinned-server') }
  const check = (version) => {
    run(imageStep('build').run, { ...env, VERSION: version })
    run(imageStep('caddy').run, env)
    return run(imageStep('server').run, env)
  }
  fake('e2e/image/check-server.sh', 'exit 0')
  fake('timeout', 'shift; exec "$@"')
  return { fake, file, put, json, check }
}

test('Maven bootstrap failures report safe details and only a successful bootstrap allows one package', (t) => {
  const { fake, check, file } = imageBuild(t)
  fake('e2e/image/check.sh', 'exit 0')
  const limit = '[[ $* == "90s ./mvnw --version" && $MVNW_VERBOSE == true ]] || exit 9'
  fake('pinned-server/mvnw', '[[ $* == *package ]] || exit 9; echo jar >> artifacts')
  const http =
    'Loaded CA certificate\nHTTP request sent, awaiting response... 429 synthetic-private'
  for (const [text, status, detail] of [
    ['', 124, ''],
    ['synthetic-private', 37, ''],
    ['wget: unable to resolve host address synthetic-private', 1, 'DNS failure'],
    ['ERROR: cannot verify synthetic-private certificate', 1, 'TLS failure'],
    ['Unable to establish SSL connection. synthetic-private', 1, 'TLS failure'],
    [http, 1, 'HTTP 429'],
  ]) {
    fake('timeout', `${limit}; printf %s '${text}' >&2; exit ${status}`)
    const stdout = Buffer.from(detail ? `Maven bootstrap ${detail}\n` : '')
    const reason = status === 124 ? 'timed out' : 'failed'
    const stderr = Buffer.from(`Maven bootstrap ${reason} (exit ${status})\n`)
    assert.throws(() => check('0.1.0'), { status, stdout, stderr })
  }
  assert.ok(!fs.existsSync(file('pinned-server/artifacts')))
  fake('timeout', `${limit}; echo "Loaded CA certificate"; echo installed >> artifacts`)
  assert.equal(check('0.1.0').length, 0)
  assert.equal(read(file('pinned-server/artifacts')), 'installed\njar\n')
})

test('the tested image and published output use the initial or next patch snapshot without changing the package', (t) => {
  const { fake, file, put, json, check } = imageBuild(t)
  const versions = ({ manifest, version, initial = '0.1.0' }) => {
    put('package.json', { version })
    put('.release-please-manifest.json', { '.': manifest })
    put('release-please-config.json', { packages: { '.': { 'initial-version': initial } } })
  }
  versions({ manifest: '0.0.0', version: '0.1.0' })
  fake('e2e/image/check.sh', 'exit 2')
  assert.throws(() => check(''))
  assert.equal(fs.existsSync(file('server')), false)
  fake('e2e/image/check.sh', 'exit 0')
  for (const { manifest, version, expected } of [
    { manifest: '0.0.0', version: '0.1.0', expected: '0.1.0-SNAPSHOT' },
    { manifest: '0.1.0', version: '0.1.0', expected: '0.1.1-SNAPSHOT' },
    { manifest: '0.1.1', version: '0.1.1', expected: '0.1.2-SNAPSHOT' },
    { manifest: '1.2.9', version: '1.2.9', expected: '1.2.10-SNAPSHOT' },
  ]) {
    versions({ manifest, version })
    check('')
    const label = 'org.opencontainers.image.version=' + expected + ' '
    assert.ok(read(file('web')).includes(label), manifest)
    assert.equal(read(file('output')).trim().split('\n').at(-1), 'version=' + expected)
    assert.equal(json('package.json').version, version)
  }
  const reject = (fields) => {
    versions(fields)
    assert.throws(() => check(''))
  }
  reject({ manifest: '0.0.0', version: '0.1.1' })
  reject({ manifest: '0.1.0', version: '0.2.0' })
  reject({ manifest: '0.0.0', initial: '0.1.0-beta', version: '0.1.0-beta' })
  for (const version of ['', '0.1.01', '0.1.0-SNAPSHOT', '1.2.3\n', 'latest', null])
    reject({ manifest: version, version })
  versions({ manifest: '1.2.3', version: '1.2.3' })
  assert.ok(read(file('web')).includes('org.opencontainers.image.revision=' + revision))
  check('1.2.3')
  assert.ok(read(file('web')).includes('org.opencontainers.image.version=1.2.3 '))
  fake('e2e/image/check-server.sh', 'exit 3')
  assert.throws(() => check('1.2.3'))
})
