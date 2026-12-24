import { type ApolloClient, ApolloLink, Observable } from '@apollo/client'

/**
 * Apollo runs a mutation's update callback and cache writes while its link hands it the answer,
 * so by the time `next` settles the client has kept or dropped that answer.
 */
export function answersTakenBy(client: ApolloClient) {
  const waiting = new Map<
    string | undefined,
    { resolve: () => void; reject: (reason: Error) => void }
  >()
  const waiterFor = (operationName: string | undefined) => {
    const waiter = waiting.get(operationName)
    waiting.delete(operationName)
    return waiter
  }
  client.setLink(
    ApolloLink.from([
      new ApolloLink(
        (operation, forward) =>
          new Observable((observer) =>
            forward(operation).subscribe({
              next: (answer) => {
                observer.next(answer)
                waiterFor(operation.operationName)?.resolve()
              },
              error: (error: unknown) => {
                observer.error(error)
                waiterFor(operation.operationName)?.reject(
                  new Error('The operation failed instead of answering.', { cause: error }),
                )
              },
              complete: () => observer.complete(),
            }),
          ),
      ),
      client.link,
    ]),
  )
  return {
    next: (operationName: string) =>
      new Promise<void>((resolve, reject) => waiting.set(operationName, { resolve, reject })),
  }
}
