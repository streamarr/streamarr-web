/** The page where the person who was invited answers. */
const INVITATION_PAGE = '/manager-invitation'

/** The link that opens an invitation by its `code`, on the client at `origin`. */
export function managerInvitationLink(code: string, origin: string): string {
  const link = new URL(INVITATION_PAGE, origin)
  link.searchParams.set('code', code)
  return link.href
}

/** Whether the server takes two emails for one: it ignores their case and the spaces around them. */
export function isSameEmail(one: string, other: string): boolean {
  return one.trim().toLowerCase() === other.trim().toLowerCase()
}
