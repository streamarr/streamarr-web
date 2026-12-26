const LONGEST_NAME = 100

/**
 * Says that a name is longer than the server takes. A form sends the name without the spaces
 * around it, so they don't count here. A character is a Unicode code point, as it is to the server.
 */
export function nameLengthError(name: string): string | null {
  return Array.from(name.trim()).length > LONGEST_NAME
    ? `This name is too long. It can have at most ${LONGEST_NAME} characters.`
    : null
}
