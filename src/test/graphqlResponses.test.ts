import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { answerDelivered } from './graphqlResponses'
import { server } from './server'

const GRAPHQL = 'https://streamarr.test/graphql'

function read(operationName: string) {
  return new Request(GRAPHQL, { method: 'POST', body: JSON.stringify({ operationName }) })
}

describe('answerDelivered', () => {
  it('shouldSettleWhenTheRequestsBodyWasUsedBeforeTheServerAnswered', async () => {
    const request = read('Libraries')
    server.use(http.post(GRAPHQL, () => HttpResponse.json({ data: {} })))
    server.events.on('request:match', ({ request: matched }) => void matched.text())
    const delivered = answerDelivered('Libraries')

    await fetch(request)

    await expect(delivered).resolves.toBeUndefined()
  })

  it('shouldNotSettleWhenTheServerAnswersAnotherOperation', async () => {
    server.use(http.post(GRAPHQL, () => HttpResponse.json({ data: {} })))
    let settled = false
    const delivered = answerDelivered('Libraries').then(() => {
      settled = true
    })

    await fetch(read('Me'))
    await fetch(read('Me'))
    expect(settled).toBe(false)

    await fetch(read('Libraries'))
    await delivered
  })
})
