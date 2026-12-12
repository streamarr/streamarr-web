import { graphql } from 'msw'
import { watchingConnection } from './continueWatchingFixtures'
import { answerWith } from './graphqlResponses'

export function homeHandlers() {
  return [
    graphql.query('Libraries', answerWith({ libraries: [] })),
    graphql.query('ContinueWatching', answerWith({ continueWatching: watchingConnection([]) })),
  ]
}
