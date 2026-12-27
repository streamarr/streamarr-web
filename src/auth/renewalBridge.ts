import { isRenewalResult, type RenewalResult } from './renewalProtocol'
import type { RenewalPort } from './renewalSharedWorker'

export interface BridgeMessagePort {
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage(message: unknown): void
  close?(): void
}

interface ServiceWorkerEndpoint {
  postMessage(message: unknown, transfer?: BridgeMessagePort[]): void
}

export interface ServiceWorkerConnection {
  controller: ServiceWorkerEndpoint | null
  ready: Promise<{ active: ServiceWorkerEndpoint | null }>
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

interface RenewalBridgeDependencies {
  sharedPort: RenewalPort | null
  serviceWorkers: ServiceWorkerConnection
  registerServiceWorker: () => Promise<unknown>
  readCsrfToken: () => string | null
  replyTimeoutMs?: number
  discoveryTimeoutMs?: number
  createReplyChannel: () => {
    port1: BridgeMessagePort
    port2: BridgeMessagePort
  }
}

/**
 * What a page learns when it asks for a renewal. `unavailable` can pass, as when the server is away.
 * `unsupported` can't: this browser runs no service worker for the page, so only a sign-in renews.
 */
export type PageRenewalResult = RenewalResult | { kind: 'unsupported' }

export interface RenewalBridge {
  adoptExpiry(expiresAt: string): void
  refreshNow(): Promise<PageRenewalResult>
  stop(): void
}

export const inactiveRenewalBridge: RenewalBridge = {
  adoptExpiry() {},
  refreshNow() {
    return Promise.resolve({ kind: 'unsupported' })
  },
  stop() {},
}

export function createRenewalBridge({
  sharedPort,
  serviceWorkers,
  registerServiceWorker,
  readCsrfToken,
  createReplyChannel,
  replyTimeoutMs = 30_000,
  discoveryTimeoutMs = 3_000,
}: RenewalBridgeDependencies): RenewalBridge {
  const postToSharedWorker = (message: unknown): void => {
    try {
      sharedPort?.postMessage(message)
    } catch {
      // Reactive service-worker renewal remains available if the shared worker exits.
    }
  }

  const beforeDeadline = async <T, L>(answer: Promise<T>, late: L): Promise<T | L> => {
    let deadline: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<L>((resolve) => {
      deadline = setTimeout(() => resolve(late), discoveryTimeoutMs)
    })
    try {
      return await Promise.race([answer, expired])
    } finally {
      clearTimeout(deadline)
    }
  }

  // navigator.serviceWorker.ready never settles when no registration's scope matches the
  // page, so discovery carries its own deadline instead of trusting the promise.
  const awaitActiveServiceWorker = async (): Promise<ServiceWorkerEndpoint | null> =>
    (await beforeDeadline(serviceWorkers.ready, null))?.active ?? null

  // A browser refuses with a DOMException, or an extension answers for it with no registration. A
  // TypeError says that the script did not load, so a page that opened without a worker asks again.
  const refusesServiceWorker = async (): Promise<boolean> => {
    try {
      return !(await beforeDeadline(registerServiceWorker(), 'undecided'))
    } catch (error) {
      return !(error instanceof TypeError)
    }
  }

  const serviceWorkerEndpoint = async (): Promise<ServiceWorkerEndpoint | null> => {
    if (serviceWorkers.controller) {
      return serviceWorkers.controller
    }
    try {
      return await awaitActiveServiceWorker()
    } catch {
      return null
    }
  }

  const postToServiceWorker = async (message: unknown): Promise<void> => {
    const serviceWorker = await serviceWorkerEndpoint()
    try {
      serviceWorker?.postMessage(message)
    } catch {
      // A replaced worker will be rediscovered on the next request.
    }
  }

  const awaitReply = (port1: BridgeMessagePort, port2: BridgeMessagePort) => {
    let settled = false
    let resolveResult!: (value: RenewalResult) => void
    const result = new Promise<RenewalResult>((resolve) => {
      resolveResult = resolve
    })
    const finish = (value: RenewalResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timeout)
      port1.close?.()
      port2.close?.()
      resolveResult(value)
    }
    const timeout = setTimeout(() => finish({ kind: 'unavailable' }), replyTimeoutMs)
    port1.onmessage = ({ data }) => finish(isRenewalResult(data) ? data : { kind: 'unavailable' })
    return { result, finish }
  }

  const refreshNow = async (): Promise<PageRenewalResult> => {
    if (!serviceWorkers.controller && (await refusesServiceWorker())) {
      return { kind: 'unsupported' }
    }
    const serviceWorker = await serviceWorkerEndpoint()
    if (!serviceWorker) {
      return { kind: 'unavailable' }
    }
    const { port1, port2 } = createReplyChannel()
    const reply = awaitReply(port1, port2)
    try {
      serviceWorker.postMessage({ type: 'refresh-now', csrfToken: readCsrfToken() }, [port2])
    } catch {
      reply.finish({ kind: 'unavailable' })
    }
    const renewalResult = await reply.result
    if (renewalResult.kind === 'renewed') {
      postToSharedWorker({ type: 'adopt-expiry', expiresAt: renewalResult.expiresAt })
    }
    return renewalResult
  }

  const onSharedWorkerMessage = ({ data }: { data: unknown }): void => {
    if (typeof data !== 'object' || data === null) {
      return
    }
    const message = data as { type?: unknown; requestId?: unknown }
    if (message.type !== 'refresh-due' || typeof message.requestId !== 'number') {
      return
    }
    void refreshNow().then((result) => {
      postToSharedWorker({ type: 'refresh-result', requestId: message.requestId, result })
    })
  }

  const attachSharedWorker = (port: RenewalPort): void => {
    port.onmessage = onSharedWorkerMessage
    try {
      port.start()
    } catch {
      // The service worker remains the reactive correctness fallback.
    }
    // The host forgets a port only when told.
    window.addEventListener('pagehide', () => postToSharedWorker({ type: 'disconnect' }))
  }

  const onServiceWorkerMessage = ({ data }: { data: unknown }): void => {
    if (typeof data !== 'object' || data === null) {
      return
    }
    const message = data as { type?: unknown; expiresAt?: unknown }
    if (message.type === 'token-renewed' && typeof message.expiresAt === 'string') {
      postToSharedWorker({ type: 'adopt-expiry', expiresAt: message.expiresAt })
    }
  }

  if (sharedPort) {
    attachSharedWorker(sharedPort)
  }
  serviceWorkers.addEventListener('message', onServiceWorkerMessage)

  return {
    adoptExpiry(expiresAt) {
      postToSharedWorker({ type: 'adopt-expiry', expiresAt })
      void postToServiceWorker({ type: 'adopt-expiry', expiresAt })
    },
    refreshNow,
    stop() {
      postToSharedWorker({ type: 'stop' })
      void postToServiceWorker({ type: 'stop' })
    },
  }
}
