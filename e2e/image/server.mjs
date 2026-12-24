import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { expect } from '@playwright/test'
import { serve, docker, certificate, cleanup } from './container.mjs'

test('the web image works with its pinned server over trusted HTTPS', async (t) => {
  const network = docker('network', 'create', 'deployment-' + crypto.randomUUID())
  cleanup(t).defer(() => docker('network', 'rm', network))
  function start(name, ...args) {
    const id = docker('run', '-d', '--network', network, '--network-alias', name, ...args)
    cleanup(t).defer(() => docker('rm', '-f', '-v', id))
    return id
  }
  const db = start('postgres', '-e', 'POSTGRES_PASSWORD=fixture', 'postgres:19-alpine')
  start('nats', 'nats:2.15.4-alpine', '--jetstream')
  const { origin } = await serve(t, {
    mode: 'https',
    args: ['--network', network, ...certificate()],
  })
  await expect
    .poll(
      () => {
        try {
          return docker('exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres')
        } catch {
          return ''
        }
      },
      { timeout: 60_000 },
    )
    .toContain('accepting connections')
  const server = start(
    'streamarr-server',
    '-e',
    'SPRING_DATASOURCE_URL=jdbc:postgresql://postgres/postgres',
    '-e',
    'SPRING_DATASOURCE_USERNAME=postgres',
    '-e',
    'SPRING_DATASOURCE_PASSWORD=fixture',
    '-e',
    'STREAMARR_BASE_URL=' + origin,
    '-e',
    'AUTH_ACCESS_TOKEN_TTL=45s',
    '-e',
    'STREAMING_REMOTE_SOURCE_ROOT=/media',
    '-e',
    'STREAMING_REMOTE_SOURCE_NAMESPACE_ID=cccccccc-cccc-cccc-cccc-cccccccccccc',
    '-e',
    'IMAGE_STORAGE_PATH=/tmp/artwork',
    '-e',
    'SUBTITLE_STORAGE_PATH=/tmp/subtitles',
    '-e',
    'STREAMING_SEGMENT_BASE_PATH=/tmp/segments',
    '-e',
    'NATS_URL=nats://nats:4222',
    '-v',
    process.env.TEST_TLS +
      '/AUTH_TOKEN_SIGNING_KEY:/etc/streamarr/secrets/AUTH_TOKEN_SIGNING_KEY:ro',
    '--tmpfs',
    '/media/test:mode=755',
    process.env.SERVER_IMAGE,
  )
  try {
    await expect
      .poll(
        async () => {
          const status = docker('inspect', '-f', '{{.State.Status}}', server)
          if (status !== 'running') throw new Error('Server stopped')
          return (await fetch(origin + '/api/auth/status')).status
        },
        { timeout: 120_000 },
      )
      .toBe(200)
  } catch (error) {
    console.error(docker('logs', '--tail', '25', server))
    throw error
  }
  execFileSync('bash', ['e2e/image/deployment.sh'], {
    stdio: 'inherit',
    env: { ...process.env, DEPLOYMENT_ORIGIN: origin },
  })
})
