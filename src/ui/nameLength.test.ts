import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { nameLengthError } from './nameLength'

interface OpenApiDocument {
  components: { schemas: Record<string, { properties: Record<string, { maxLength?: number }> }> }
}

const { schemas } = (
  JSON.parse(readFileSync(join(__dirname, '../api/openapi.json'), 'utf8')) as OpenApiDocument
).components

describe('the longest name', () => {
  it.each([
    ['SetupRequest', 'displayName'],
    ['SetupRequest', 'householdName'],
    ['SetupRequest', 'profileName'],
    ['AcceptInvitationRequest', 'displayName'],
  ])('shouldBeAsLongAsTheServerTakesIn%s_%s', (request, field) => {
    const longest = schemas[request].properties[field].maxLength ?? Number.NaN

    expect(nameLengthError('N'.repeat(longest))).toBeNull()
    expect(nameLengthError('N'.repeat(longest + 1))).not.toBeNull()
  })
})
