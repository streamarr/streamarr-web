import { server } from './server'

const names = new Map<string, Promise<string | undefined>>()

/**
 * Notes the GraphQL operation of each request as it starts. Once the server answers, the request's
 * body may already have been used, and then no longer says which operation it was.
 */
export function noteOperationNames() {
  names.clear()
  server.events.on('request:start', ({ request, requestId }) => {
    names.set(requestId, operationNameIn(request))
  })
}

/** The operation that the request named, or nothing for a request without one, such as a GET. */
export async function operationNameOf(requestId: string): Promise<string | undefined> {
  return names.get(requestId)
}

async function operationNameIn(request: Request): Promise<string | undefined> {
  try {
    const body = (await request.clone().json()) as { operationName?: string }
    return body.operationName
  } catch {
    return undefined
  }
}
