import type { RequestBody, Response2xx, Schema } from '../api/contract'
import { getJson, postJson, request, type RequestOptions } from '../api/http'

export { AuthApiError } from '../api/http'

type LoginRequest = RequestBody<'/api/auth/login', 'post'>
type SetupRequest = RequestBody<'/api/auth/setup', 'post'>
type SelectHouseholdRequest = RequestBody<'/api/auth/select-household', 'post'>
type SelectProfileRequest = RequestBody<'/api/auth/select-profile', 'post'>
type AcceptInvitationRequest = RequestBody<'/api/auth/invitation/accept', 'post'>
type RedeemPasswordResetRequest = RequestBody<'/api/auth/password-reset/redeem', 'post'>
type IssueRecoveryCodeRequest = RequestBody<'/api/auth/recovery-code', 'post'>
type RedeemRecoveryCodeRequest = RequestBody<'/api/auth/recovery-code/redeem', 'post'>
type SavedCode = Required<Pick<Schema<'RecoveryResponse'>, 'recoveryCode'>>
type InvitationCodeRequest = Schema<'InvitationCodeRequest'>
type InvitationLookup = Response2xx<'/api/auth/invitation/lookup', 'post'>

// The document marks no response field required; each alias keeps what the server honours.
// Cookie mode: the tokens live in httpOnly cookies; the body carries only expiry and scope.
export type AuthTokens = Required<
  Pick<Schema<'AuthTokensResponse'>, 'accessTokenExpiresAt' | 'scope'>
>

export type LoginInput = Pick<LoginRequest, 'email' | 'password' | 'deviceName'>

export type SetupResult = AuthTokens &
  Required<Pick<Response2xx<'/api/auth/setup', 'post'>, 'recoveryCode'>>

export type SetupInput = Omit<SetupRequest, 'cookieMode'>

export type ServerStatus = Required<Response2xx<'/api/auth/status', 'get'>>

export const SERVER_STATUS_UNAVAILABLE_MESSAGE = "Couldn't check whether this server is set up."

export class ServerStatusUnavailableError extends Error {
  constructor(cause: unknown) {
    super(SERVER_STATUS_UNAVAILABLE_MESSAGE, { cause })
    this.name = 'ServerStatusUnavailableError'
  }
}

export async function getSetupStatus(): Promise<ServerStatus> {
  try {
    const status = await getJson<ServerStatus>('/api/auth/status')
    if (typeof status?.setupComplete !== 'boolean') {
      throw new TypeError('Server status must include a boolean setupComplete')
    }
    return status
  } catch (cause) {
    throw new ServerStatusUnavailableError(cause)
  }
}

// A stale access cookie or CSRF marker rides along with sign-in, and the server's CSRF matcher
// covers unsafe requests carrying either — so sign-in must echo the token like any other call.
export function login({ email, password, deviceName }: LoginInput): Promise<AuthTokens> {
  return postJson<AuthTokens>('/api/auth/login', {
    email,
    password,
    deviceName,
    cookieMode: true,
  } satisfies LoginRequest)
}

export function setup(input: SetupInput): Promise<SetupResult> {
  return postJson<SetupResult>('/api/auth/setup', {
    ...input,
    cookieMode: true,
  } satisfies SetupRequest)
}

// The select ceremonies infer cookie mode from the request itself; a Profile PIN rides REST
// only, never GraphQL.
export function selectHousehold(
  householdId: string,
  options: RequestOptions = {},
): Promise<AuthTokens> {
  return postJson<AuthTokens>(
    '/api/auth/select-household',
    { householdId } satisfies SelectHouseholdRequest,
    options,
  )
}

export function selectProfile(
  profileId: string,
  pin?: string,
  options: RequestOptions = {},
): Promise<AuthTokens> {
  return postJson<AuthTokens>(
    '/api/auth/select-profile',
    (pin ? { profileId, pin } : { profileId }) satisfies SelectProfileRequest,
    options,
  )
}

export async function logout(): Promise<void> {
  await request('/api/auth/refresh/revoke', { method: 'POST' })
}

export type InvitationPreview = Required<InvitationLookup>

export type AcceptInvitationInput = Omit<AcceptInvitationRequest, 'cookieMode'>

// Invitation ceremonies authenticate by code alone; every miss answers 404 INVALID_CODE, with
// unknown, expired, and decided codes deliberately indistinguishable.
export function lookupInvitation(code: string): Promise<InvitationPreview> {
  return postJson<InvitationPreview>('/api/auth/invitation/lookup', {
    code,
  } satisfies InvitationCodeRequest)
}

export function acceptInvitation(input: AcceptInvitationInput): Promise<AuthTokens> {
  return postJson<AuthTokens>('/api/auth/invitation/accept', {
    ...input,
    cookieMode: true,
  } satisfies AcceptInvitationRequest)
}

export async function declineInvitation(code: string): Promise<void> {
  await request('/api/auth/invitation/decline', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code } satisfies InvitationCodeRequest),
  })
}

export async function issueRecoveryCode(currentPassword: string): Promise<string> {
  const result = await postJson<SavedCode>('/api/auth/recovery-code', {
    currentPassword,
  } satisfies IssueRecoveryCodeRequest)
  return result.recoveryCode
}

export async function redeemRecoveryCode(code: string, newPassword: string): Promise<string> {
  const result = await postJson<SavedCode>('/api/auth/recovery-code/redeem', {
    code,
    newPassword,
    cookieMode: true,
  } satisfies RedeemRecoveryCodeRequest)
  return result.recoveryCode
}

// Redemption deliberately creates no session: the person signs in fresh.
export async function redeemPasswordReset(code: string, newPassword: string): Promise<void> {
  await postJson('/api/auth/password-reset/redeem', {
    code,
    newPassword,
    cookieMode: true,
  } satisfies RedeemPasswordResetRequest)
}
