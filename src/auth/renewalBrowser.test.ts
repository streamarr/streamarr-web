import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBrowserRenewalBridge } from './renewalBrowser'

function browserWith(serviceWorker: object) {
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker })
}

describe('browser renewal bridge', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('shouldSayThatTheBrowserCannotRenewWhenItRefusesTheServiceWorkerOfTheWholeApp', async () => {
    const register = vi.fn(() =>
      Promise.reject(new DOMException('The operation is insecure.', 'SecurityError')),
    )
    browserWith({
      controller: null,
      ready: new Promise(() => {}),
      addEventListener: vi.fn(),
      register,
    })

    await expect(createBrowserRenewalBridge().refreshNow()).resolves.toEqual({
      kind: 'unsupported',
    })
    expect(register).toHaveBeenCalledWith('/src/sw/sw.ts', { type: 'module', scope: '/' })
  })

  it('shouldRenewThroughTheServiceWorkerThatControlsThePage', async () => {
    const controller = {
      postMessage: (_message: unknown, [reply]: MessagePort[]) =>
        reply.postMessage({ kind: 'renewed', expiresAt: '2026-08-06T12:10:00Z' }),
    }
    browserWith({ controller, addEventListener: vi.fn() })

    await expect(createBrowserRenewalBridge().refreshNow()).resolves.toEqual({
      kind: 'renewed',
      expiresAt: '2026-08-06T12:10:00Z',
    })
  })
})
