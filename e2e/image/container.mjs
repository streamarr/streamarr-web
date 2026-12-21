import { execFileSync } from 'node:child_process'
import { expect } from '@playwright/test'

export const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' }).trim()
export function cleanup(t) {
  if (!t.resources) {
    t.resources = new DisposableStack()
    t.after(() => t.resources.dispose())
  }
  return t.resources
}

export const web = process.env.WEB_IMAGE

export async function serve(t, { image = web, mode = 'static', port = '', args = [] } = {}) {
  const internal = mode === 'https' ? 8443 : 8080
  const id = docker(
    'run',
    '-d',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '-p',
    `127.0.0.1:${port}:${internal}`,
    ...(mode === 'https' ? [] : ['-e', `WEB_MODE=${mode}`]),
    ...args,
    image,
  )
  cleanup(t).defer(() => docker('rm', '-f', '-v', id))
  const address = docker('port', id, String(internal))
  const origin = `${mode === 'https' ? 'https' : 'http'}://${address}`
  await expect
    .poll(async () => {
      try {
        return (await fetch(origin + '/link')).status
      } catch {
        return docker('inspect', '-f', '{{.State.Status}}', id)
      }
    })
    .toBe(200)
  return { id, origin }
}

export function stub(t) {
  const network = docker('network', 'create', 'web-' + crypto.randomUUID())
  cleanup(t).defer(() => docker('network', 'rm', network))
  const id = docker(
    'run',
    '-d',
    '--network',
    network,
    '--network-alias',
    'stub',
    '-p',
    '127.0.0.1::5198',
    '-v',
    `${process.cwd()}/e2e:/app/e2e:ro`,
    '-v',
    `${process.cwd()}/node_modules/ws:/app/node_modules/ws:ro`,
    'node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202',
    'node',
    '/app/e2e/stub-server.mjs',
  )
  cleanup(t).defer(() => docker('rm', '-f', '-v', id))
  return {
    args: ['--network', network, '-e', 'API_UPSTREAM=stub:5198'],
    port: docker('port', id, '5198').split(':')[1],
  }
}

export function certificate() {
  return ['tls.key', 'tls.crt'].flatMap((name) => [
    '-v',
    `${process.env.TEST_TLS}/${name}:/tls/${name}:ro`,
  ])
}
