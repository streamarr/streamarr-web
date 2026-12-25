/**
 * For a navigation that follows a sign-out, an ended session, or a switch of the Household or the
 * Profile. What a page still holds was for the session before it, so no page may ask to keep it.
 */
export const AFTER_SESSION_CHANGE = { ignoreBlocker: true } as const
