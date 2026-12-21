import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Lexer, Parser, Evaluator, data } from '@actions/expressions'
import { parse } from 'yaml'

const read = (file) => readFileSync(file, 'utf8')
const workflow = (name) => parse(read('.github/workflows/' + name + '.yml'))

test('Release Please starts at v0.1.0 and leaves later Node releases to the commit history', () => {
  const config = JSON.parse(read('release-please-config.json'))
  const project = config.packages['.']
  const last = JSON.parse(read('.release-please-manifest.json'))['.']
  if (!existsSync('CHANGELOG.md')) assert.equal(last, '0.0.0')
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

function expression(source, context) {
  const tokens = new Lexer(source.replace(/^\$\{\{|\}\}$/g, '')).lex().tokens
  const ast = new Parser(tokens, Object.keys(context), []).parse()
  return new Evaluator(ast, JSON.parse(JSON.stringify(context), data.reviver))
    .evaluate()
    .coerceString()
}

test('only a released stable version or an explicit main retry reaches shared Node validation', () => {
  const { on, jobs } = workflow('release')
  const validate = jobs.validate_release
  assert.deepEqual(Object.keys(on).sort(), ['release', 'workflow_dispatch'])
  assert.deepEqual(on.release.types, ['released'])
  assert.equal(on.workflow_dispatch.inputs.tag.required, true)
  const allowed = ({
    event = 'release',
    action = 'released',
    draft = false,
    prerelease = false,
    tag = '',
    ref = 'refs/heads/main',
  } = {}) =>
    expression(validate.if, {
      github: { event_name: event, ref, event: { action, release: { draft, prerelease } } },
      inputs: { tag },
    })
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

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'web-publish-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const name of ['bash', 'jq', 'tar', 'cat', 'cp', 'sha256sum']) {
    symlinkSync(execFileSync('which', [name], { encoding: 'utf8' }).trim(), join(cwd, name))
  }
  const file = (name) => join(cwd, name)
  const json = (name) => JSON.parse(read(file(name)))
  const put = (name, value) => writeFileSync(file(name), JSON.stringify(value))
  const fake = (name, code) =>
    writeFileSync(file(name), '#!/bin/bash\nset -eu\n' + code, { mode: 0o700 })
  const run = (command, env) =>
    execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', command], {
      cwd,
      env: { PATH: cwd, GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: file('output'), ...env },
      stdio: 'pipe',
    })
  return { file, json, put, fake, run }
}

test('each native archive records the tested bytes and the exact server manifest', (t) => {
  const { put, json, run, fake, file } = fixture(t)
  const action = parse(read('.github/actions/check-image/action.yml'))
  const save = action.runs.steps.find((step) => step.id === 'archive')
  fake(
    'docker',
    `
    case "$*" in
      *inspect*web) echo "linux/$HOST:$REVISION" ;;
      *inspect*server) echo "linux/$SERVER_HOST:$SERVER_REVISION" ;;
      "save web -o web.tar") printf 'tested %s' "$HOST" > web.tar ;;
      "save server") tar -cf - index.json ;;
      *) exit 9 ;;
    esac
  `,
  )
  for (const arch of ['amd64', 'arm64']) {
    const manifest = digest(arch)
    put('index.json', { manifests: [{ digest: manifest }] })
    const archive = ({ host = arch, serverHost = arch } = {}) =>
      run(save.run, {
        WEB_IMAGE: 'web',
        SERVER_IMAGE: 'server',
        REVISION: revision,
        SERVER_REVISION: server,
        ARCHITECTURE: arch,
        HOST: host,
        SERVER_HOST: serverHost,
      })
    assert.throws(() => archive({ host: 'wrong' }))
    assert.throws(() => archive({ serverHost: 'wrong' }))
    archive()
    assert.equal(read(file('web.tar')), 'tested ' + arch)
    assert.deepEqual(json(arch + '-compatibility.json'), {
      architecture: arch,
      sourceRevision: revision,
      serverRevision: server,
      serverManifest: manifest,
      archive: digest('tested ' + arch),
    })
    put('index.json', { manifests: [{ digest: manifest }, { digest: manifest }] })
    assert.throws(() => archive())
    put('index.json', { manifests: [{ digest: 'latest' }] })
    assert.throws(() => archive())
  }
})

test('required CI and validated releases run the same two native compatibility jobs', () => {
  const ci = workflow('ci').jobs
  const release = workflow('release').jobs
  assert.ok(ci.build.needs.includes('image'))
  assert.equal(ci.image.uses, './.github/workflows/check-image.yml')
  assert.equal(release.image.uses, ci.image.uses)
  const checked = { version: '0.1.0', revision }
  const needs = { validate_release: { outputs: checked } }
  for (const key of Object.keys(checked))
    assert.equal(expression(release.image.with[key], { needs }), checked[key])
  const { jobs } = workflow('check-image')
  assert.deepEqual(
    jobs.check.strategy.matrix.include.map(({ architecture, runner }) => [
      architecture,
      runner.endsWith('-arm'),
    ]),
    [
      ['amd64', false],
      ['arm64', true],
    ],
  )
  const steps = jobs.check.steps
  const verify = steps.findIndex((s) => s.uses === './.github/actions/check-image')
  assert.ok(verify > 0)
  assert.equal(expression(steps[0].with.ref, { inputs: checked }), revision)
  assert.equal(jobs.check['continue-on-error'], undefined)
  assert.equal(steps[verify].if, undefined)
  assert.equal(steps[verify]['continue-on-error'], undefined)
  const [archive, receipt] = steps.slice(verify + 1)
  assert.equal(archive.with.path, 'web.tar')
  assert.equal(expression(archive.if, { github: { event_name: 'pull_request' } }), 'false')
  for (const event_name of ['release', 'push', 'workflow_dispatch']) {
    assert.equal(expression(archive.if, { github: { event_name } }), 'true')
  }
  for (const architecture of ['amd64', 'arm64']) {
    assert.equal(
      expression(steps[verify].with.architecture, { matrix: { architecture } }),
      architecture,
    )
    assert.equal(
      receipt.with.path.replace('${{ matrix.architecture }}', architecture),
      architecture + '-compatibility.json',
    )
  }
})

test('only tested native bytes reach Docker Hub and the shared publisher receives immutable receipts', (t) => {
  const { run, fake, put, file, json } = fixture(t)
  const { native } = workflow('publish-web').jobs
  const [verify, push] = native.steps.filter((step) => step.run)
  assert.deepEqual(native.strategy.matrix.architecture, ['amd64', 'arm64'])
  assert.ok(native.steps.every((step) => !step.uses?.startsWith('actions/checkout')))
  fake(
    'docker',
    `
    case "$*" in
      "load -i web.tar") cp web.tar loaded ;;
      *inspect*streamarr-web:test) echo "linux/$ARCHITECTURE:$REVISION:$LABEL" ;;
      "tag streamarr-web:test "*) cp loaded tagged ;;
      "push "*) cp tagged registry; printf %s "$2" > destination ;;
      *inspect*) echo "streamarr/streamarr-web@$DIGEST" ;;
      *) exit 9 ;;
    esac
  `,
  )
  for (const architecture of ['amd64', 'arm64']) {
    const bytes = 'tested ' + architecture
    const env = {
      ARCHITECTURE: architecture,
      REVISION: revision,
      VERSION: '0.1.0',
      LABEL: '0.1.0',
      DIGEST: digest(architecture),
    }
    const receipt = { sourceRevision: revision, architecture, archive: digest(bytes) }
    const name = architecture + '-compatibility.json'
    put(name, receipt)
    writeFileSync(file('web.tar'), 'changed')
    assert.throws(() => run(verify.run, env))
    writeFileSync(file('web.tar'), bytes)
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
    assert.deepEqual(json(architecture + '-image.json'), {
      sourceRevision: revision,
      architecture,
      image: repo + '@' + digest(architecture),
    })
    assert.throws(() => run(push.run, { ...env, DIGEST: 'invalid' }))
  }
})

test('only a reviewed main push publishes a snapshot and only validated releases can publish stable tags', () => {
  const ci = workflow('ci').jobs
  const release = workflow('release').jobs
  const publish = workflow('publish-web').jobs
  const main = { repository: repo, ref: 'refs/heads/main', event_name: 'push', sha: revision }
  const snapshot = { kind: 'snapshot', revision, version: '0.1.0-SNAPSHOT' }
  const stable = { kind: 'release', revision, version: '0.1.0' }
  const allows = (github, inputs) => expression(publish.native.if, { github, inputs })
  assert.equal(allows(main, snapshot), 'true')
  assert.equal(allows(main, stable), 'false')
  assert.equal(allows(main, { ...snapshot, revision: 'b'.repeat(40) }), 'false')
  assert.equal(allows(main, { ...snapshot, version: '0.1.0' }), 'false')
  assert.equal(allows({ ...main, event_name: 'workflow_dispatch' }, stable), 'true')
  assert.equal(
    allows({ ...main, event_name: 'release', event: { action: 'released' } }, stable),
    'true',
  )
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
  assert.equal(publish.index.if, undefined)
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

test('a retry with an existing compatibility record stops before either native image can change', (t) => {
  const { run, fake, put } = fixture(t)
  const jobs = workflow('release').jobs
  const preflight = jobs.check_asset
  assert.equal(preflight.needs, 'validate_release')
  assert.ok(jobs.image.needs.includes('check_asset'))
  fake(
    'gh',
    `
    [[ $1 == release && $2 == view && $3 == v0.1.0 ]] || exit 9
    cat release
  `,
  )
  const check = () => run(preflight.steps[0].run, { VERSION: '0.1.0' })
  put('release', { assets: [{ name: 'notes.md' }] })
  check()
  put('release', { assets: [{ name: 'images.json' }] })
  assert.throws(check)
  put('release', {})
  assert.throws(check)
})

test('the stable release carries the immutable index and canonical amd64 server manifest from matching evidence', (t) => {
  const { run, put, fake, json, file } = fixture(t)
  const record = workflow('release').jobs.record
  assert.deepEqual(record.needs.sort(), ['publish', 'validate_release'])
  assert.equal(record.permissions.contents, 'write')
  const upload = record.steps.find((step) => step.run)
  const webImage = repo + '@' + digest('tested index')
  const save = ({ image = webImage, webRevision = revision } = {}) =>
    run(upload.run, { VERSION: '0.1.0', WEB_IMAGE: image, REVISION: webRevision })
  fake(
    'gh',
    `
    [[ "$*" == "release upload v0.1.0 images.json --repo streamarr/streamarr-web" ]] || exit 9
    [[ ! -e attached ]] || exit 10
    cp images.json attached
  `,
  )
  const evidence = (architecture) => ({
    sourceRevision: revision,
    serverRevision: server,
    architecture,
    serverManifest: digest(architecture),
  })
  put('amd64-compatibility.json', evidence('amd64'))
  assert.throws(() => save())
  for (const invalid of [
    { serverRevision: 'b'.repeat(40) },
    { serverManifest: 'latest' },
    { architecture: 'amd64' },
    { sourceRevision: 'HEAD' },
  ]) {
    put('arm64-compatibility.json', { ...evidence('arm64'), ...invalid })
    assert.throws(() => save())
  }
  put('arm64-compatibility.json', evidence('arm64'))
  for (const image of [
    repo + ':pr-42',
    repo + ':latest',
    'other/image@' + digest('other'),
    repo + '@sha256:bad',
  ])
    assert.throws(() => save({ image }))
  assert.throws(() => save({ webRevision: 'HEAD' }))
  assert.equal(existsSync(file('attached')), false)
  save()
  assert.deepEqual(json('attached'), {
    webRevision: revision,
    serverRevision: server,
    webImage,
    serverManifest: digest('amd64'),
  })
  assert.throws(() => save({ image: repo + '@' + digest('rebuilt') }))
  assert.equal(json('attached').webImage, webImage)
})

test('only an authorized PR comment can hand one verified amd64 archive to the trusted preview publisher', (t) => {
  const { on, jobs } = workflow('preview')
  assert.deepEqual(on, { issue_comment: { types: ['created'] } })
  const build = jobs.build_preview
  const { run, fake, file } = fixture(t)
  const permits = ({ role = 'OWNER', body = '/deploy-preview', pr = true } = {}) => {
    const github = {
      event: {
        issue: pr ? { pull_request: { url: 'fixture' }, number: 42 } : {},
        comment: { author_association: role, body },
      },
    }
    if (expression(build.if, { github }) !== 'true') return false
    const [gate] = build.steps
    try {
      run(gate.run, { COMMAND: expression(gate.env.COMMAND, { github }) })
      return true
    } catch {
      return false
    }
  }
  for (const role of ['OWNER', 'MEMBER', 'COLLABORATOR'])
    assert.equal(permits({ role }), true, role)
  for (const deny of [
    { pr: false },
    { role: 'CONTRIBUTOR' },
    { body: '/deploy-preview now' },
    { body: '/DEPLOY-PREVIEW' },
    { body: ' /deploy-preview' },
  ]) {
    assert.equal(permits(deny), false, JSON.stringify(deny))
  }
  assert.deepEqual(build.permissions, { contents: 'read' })
  assert.equal(build.secrets, undefined)
  const [, checkout, verify, save, upload] = build.steps
  assert.equal(checkout.with.ref, 'refs/pull/${{ github.event.issue.number }}/head')
  assert.equal(checkout.with['persist-credentials'], false)
  assert.equal(verify.uses, './.github/actions/check-image')
  assert.equal(verify.if, undefined)
  assert.equal(save.env.WEB_IMAGE, verify.with.image)
  const github = { repository: repo, run_id: 123, run_attempt: 2 }
  const buildImage = build.env.BUILD_IMAGE.replace(/\$\{\{[^}]+\}\}/g, (part) =>
    expression(part, { github }),
  )
  fake(
    'docker',
    `
    [[ "$1" == save && "$2" == index.docker.io/streamarr/streamarr-web:build-123-2-x86_64 && "$3" == -o ]] || exit 9
    printf 'tested preview' > "$4"
  `,
  )
  run(save.run, { WEB_IMAGE: buildImage, RUNNER_TEMP: file('.') })
  assert.equal(read(file('preview-image.tar')), 'tested preview')
  assert.equal(upload.with.name, 'preview-image')
  assert.equal(upload.with.path, '${{ runner.temp }}/preview-image.tar')
  assert.equal(jobs.publish_preview.needs, 'build_preview')
  assert.deepEqual(jobs.publish_preview.permissions, { 'pull-requests': 'write' })
  assert.equal(jobs.publish_preview.steps, undefined)
  const cleanup = workflow('preview-cleanup')
  assert.deepEqual(cleanup.on, { pull_request: { types: ['closed'] } })
  assert.deepEqual(cleanup.permissions, {})
  assert.equal(cleanup.jobs.delete_preview_tag.steps, undefined)
  for (const job of [jobs.publish_preview, cleanup.jobs.delete_preview_tag]) {
    assert.deepEqual(Object.keys(job.secrets).sort(), ['dockerhub-token', 'dockerhub-username'])
    assert.equal(job.with, undefined)
  }
})

test('snapshot labels follow package.json and failed image checks stop before the server build', (t) => {
  const { fake, file, run, put, json } = fixture(t)
  const action = parse(read('.github/actions/check-image/action.yml'))
  const build = action.runs.steps.find((step) => step.id === 'build')
  put('package.json', { version: '1.2.3' })
  for (const dir of ['pinned-server', 'e2e/image', 'node_modules/.bin'])
    mkdirSync(file(dir), { recursive: true })
  for (const tool of ['npm', 'sudo', 'pinned-server/mvnw', 'node_modules/.bin/playwright'])
    fake(tool, 'exit 0')
  fake('git', 'echo "$SERVER_REVISION"')
  fake(
    'docker',
    `
    case "$*" in
      *"web ."*) printf %s "$*" > web ;;
      *"pinned-server/target"*) echo ok > server ;;
      *) exit 9 ;;
    esac
  `,
  )
  const check = (version) =>
    run(build.run, {
      VERSION: version,
      REVISION: revision,
      SERVER_REVISION: server,
      WEB_IMAGE: 'web',
      SERVER_IMAGE: 'server',
    })
  fake('e2e/image/check.sh', 'exit 2')
  fake('e2e/image/check-server.sh', 'exit 0')
  assert.throws(() => check(''))
  assert.equal(existsSync(file('server')), false)
  fake('e2e/image/check.sh', 'exit 0')
  check('')
  assert.ok(read(file('web')).includes('org.opencontainers.image.version=1.2.3-SNAPSHOT '))
  assert.ok(read(file('web')).includes('org.opencontainers.image.revision=' + revision))
  assert.equal(json('package.json').version, '1.2.3')
  check('1.2.3')
  assert.ok(read(file('web')).includes('org.opencontainers.image.version=1.2.3 '))
  fake('e2e/image/check-server.sh', 'exit 3')
  assert.throws(() => check('1.2.3'))
})
