import { describe, expect, it } from 'vitest'
import openapi from '../api/openapi.json'
import { nameLengthError } from './nameLength'

const { SetupRequest, AcceptInvitationRequest } = openapi.components.schemas

describe('the longest name', () => {
  it.each([
    ['SetupRequest displayName', SetupRequest.properties.displayName.maxLength],
    ['SetupRequest householdName', SetupRequest.properties.householdName.maxLength],
    ['SetupRequest profileName', SetupRequest.properties.profileName.maxLength],
    [
      'AcceptInvitationRequest displayName',
      AcceptInvitationRequest.properties.displayName.maxLength,
    ],
  ])('shouldBeAsLongAsTheServerTakesWhenItIsSentAs(%s)', (_field, longest) => {
    expect(nameLengthError('N'.repeat(longest))).toBeNull()
    expect(nameLengthError('N'.repeat(longest + 1))).not.toBeNull()
  })

  it('shouldCountEveryCodePointWhenALetterIsMadeOfSeveral', () => {
    const accented = 'e\u0301'

    expect(nameLengthError('N'.repeat(98) + accented)).toBeNull()
    expect(nameLengthError('N'.repeat(99) + accented)).not.toBeNull()
  })
})
