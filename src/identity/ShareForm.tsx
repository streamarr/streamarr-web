import { Button, TextInput } from '@mantine/core'
import { useApolloClient, useMutation } from '@apollo/client/react'
import { useEffect, useRef, useState, type ReactNode, type Ref, type SubmitEvent } from 'react'
import {
  LookUpShareCodeDocument,
  RequestProfileShareDocument,
  ProfileSharePreviewDocument,
  type ProfileSharePreviewQuery,
} from '../graphql/generated/graphql'
import { isForbidden } from '../graphql/errorRouting'
import { requestFailureMessage, serverFailureSentence } from '../graphql/requestErrors'
import {
  refusalsIn,
  userErrorMessage,
  userErrorMessageOr,
  type UserErrorLike,
} from '../graphql/userErrors'
import { theProfile, TheProfile, type SettingsProfile } from '../profile/settingsProfile'
import { DiscardQuestion } from '../ui/DiscardQuestion'
import { Icon } from '../ui/Icon'
import { shareCodeIn } from './shareCode'
import styles from './Sharing.module.css'

const NOT_A_CODE = 'A share code is 8 letters, like BCDF-GHJK.'
// The server's own words, for an answer that refuses the code without any.
const CODE_REFUSED = 'This share code does not work. Ask the Household for a new one.'
const LOOK_UP_FAILED = "Couldn't check that code."

type Effects = NonNullable<ProfileSharePreviewQuery['profileSharePreview']>

/** A share request before it is sent: the code that names the Household, and its effects. */
interface Review {
  code: string
  householdName: string
  effects: Effects
}

/** What became of a code: the share to review, a refusal or a failure in words, or no preview. */
type Answer =
  | { kind: 'review'; review: Review }
  | { kind: 'refused'; message: string }
  | { kind: 'cannot-request' }
  | { kind: 'failed'; message: string }

/** A code that a lookup found, with the name of the Household it names. */
interface LookedUp {
  code: string
  householdName: string
  /** What the server's preview of a share with this code said, once it has answered. */
  previewed?: Answer
}

const REFUSED: Answer = { kind: 'refused', message: CODE_REFUSED }
// The server answers no preview for a code that stopped working and for a Profile that the
// Account may not share, and does not say which.
const CANNOT_REQUEST: Answer = { kind: 'cannot-request' }

/**
 * Requests to share a Profile with the Household that a share code names, after a review. Every
 * lookup counts against the Account, so the server hears of a code only when the person continues,
 * never of text that cannot be one, and only once of a code that it found.
 */
export function ShareForm({
  profile,
  onSend,
  codeFromLink,
  onCodeFromLinkLeft,
  onRefused,
  onForbidden,
  onRequested,
  onAnswerLost,
  onCancel,
}: Readonly<{
  profile: SettingsProfile
  /** Called when the person sends the share, before the server answers. */
  onSend: () => void
  /** A code that the page's link carried: the form opens with it and continues at once. */
  codeFromLink: string | null
  /** Called once that code is refused or changed, so that no later form opens with it. */
  onCodeFromLinkLeft: () => void
  /** Called when the server won't have the Account share the Profile. */
  onRefused: () => unknown
  /** Called with the server's words when the Account may not share it, which can end this form. */
  onForbidden: (words: string) => void
  /** Runs once the server took the share request, with the name of the Household it went to. */
  onRequested: (householdName: string, shareId: string | undefined) => Promise<void>
  /**
   * Runs when the share request failed without the server's words, so the server may have made it.
   * The form keeps the review, and its Share Profile is the retry.
   */
  onAnswerLost: () => Promise<void>
  onCancel: () => void
}>) {
  const client = useApolloClient()
  const [lookUp] = useMutation(LookUpShareCodeDocument)
  const [requestShare] = useMutation(RequestProfileShareDocument)
  const [text, setText] = useState(codeFromLink ?? '')
  // The last code the server found, so that asking about it again costs no second attempt.
  const lookedUp = useRef<LookedUp | null>(null)
  // Why the text cannot go on, and which refusal this is: each is written anew, to be heard.
  const [fieldError, setFieldError] = useState<{ reason: string; count: number } | null>(null)
  const refusals = useRef(0)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [sending, setSending] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const question = useRef<HTMLHeadingElement>(null)
  /** Set once the link's code is on its way, so that no second mount asks about it again. */
  const linkCodeTaken = useRef(false)
  const reviewing = review !== null
  // Whether the request went out and the server hasn't said that it made none.
  const [sent, setSent] = useState(false)
  // A link's code isn't lost: it goes along to the next Profile.
  const unsent = text.trim() !== '' && codeFromLink === null && !sent

  // The code step starts in its field, and the review in its question, so a reader hears it.
  useEffect(() => {
    focusUnlessAsked(reviewing ? question.current : field.current)
  }, [reviewing])

  useEffect(() => {
    if (codeFromLink === null || linkCodeTaken.current) return
    linkCodeTaken.current = true
    void continueWith(codeFromLink)
  })

  async function continueWith(typed: string) {
    setRefusal(null)
    setFieldError(null)
    const code = shareCodeIn(typed)
    if (code === null) {
      refuseText(NOT_A_CODE)
      return
    }
    setSending(true)
    try {
      show(await askAbout(code))
    } catch (error) {
      setRefusal(requestFailureMessage(error, LOOK_UP_FAILED))
    } finally {
      setSending(false)
    }
  }

  // The preview is asked here, and never as a watched query: every request is an attempt. A code
  // the server has previewed gets the same answer again without asking.
  async function askAbout(code: string): Promise<Answer> {
    const found = await lookUpOnce(code)
    if ('kind' in found) return found
    if (found.previewed) return found.previewed
    const previewed = await client.query({
      query: ProfileSharePreviewDocument,
      variables: { profileId: profile.id, shareCode: code },
      fetchPolicy: 'no-cache',
    })
    const effects = previewed.data?.profileSharePreview
    const answer: Answer = effects
      ? { kind: 'review', review: { code, householdName: found.householdName, effects } }
      : CANNOT_REQUEST
    if (lookedUp.current?.code === code)
      lookedUp.current = { ...lookedUp.current, previewed: answer }
    return answer
  }

  /** Looks a code up, unless the server already found it: a preview that failed asks only again. */
  async function lookUpOnce(code: string): Promise<LookedUp | Answer> {
    if (lookedUp.current?.code === code) return lookedUp.current
    const { data } = await lookUp({ variables: { input: { code } } })
    const householdName = data?.lookUpShareCode?.householdName
    const errors = refusalsIn(data?.lookUpShareCode)
    if (errors.length > 0) return refusalOf(errors)
    if (!householdName) return REFUSED
    lookedUp.current = { code, householdName }
    return lookedUp.current
  }

  async function send(reviewed: Review) {
    setRefusal(null)
    onSend()
    setSent(true)
    setSending(true)
    try {
      const { data } = await requestShare({
        variables: { input: { profileId: profile.id, shareCode: reviewed.code } },
      })
      const errors = refusalsIn(data?.requestProfileShare)
      if (errors.length > 0) {
        setSent(false)
        show(refusalOf(errors))
        return
      }
      await onRequested(reviewed.householdName, data?.requestProfileShare?.share?.id)
    } catch (error) {
      await failed(error)
    } finally {
      setSending(false)
    }
  }

  // An outage is not a verdict: only the server's words say that it made no share request.
  async function failed(error: unknown) {
    const words = serverFailureSentence(error)
    if (words === null) {
      await onAnswerLost()
      return
    }
    setSent(false)
    if (isForbidden(error)) {
      onForbidden(words)
      return
    }
    setRefusal(words)
  }

  function show(answer: Answer) {
    switch (answer.kind) {
      case 'refused':
        // A code that no longer works is looked up afresh, should the person try it again.
        lookedUp.current = null
        refuseText(answer.message)
        return
      case 'failed':
        setRefusal(answer.message)
        onRefused()
        return
      case 'cannot-request':
        onRefused()
        setRefusal(
          `${TheProfile(profile)} can't be shared with this code. The code may have stopped working, or you may not be allowed to share ${theProfile(profile)}.`,
        )
        return
      case 'review':
        setReview(answer.review)
        return
    }
  }

  /** Back to the code step, the text kept, with the reason it cannot go on. */
  function refuseText(reason: string) {
    setReview(null)
    onCodeFromLinkLeft()
    refusals.current += 1
    setFieldError({ reason, count: refusals.current })
    focusUnlessAsked(field.current)
  }

  function submit(event: SubmitEvent) {
    event.preventDefault()
    if (sending) return
    if (review) {
      void send(review)
      return
    }
    void continueWith(text)
  }

  return (
    <>
      <DiscardQuestion
        unsent={unsent}
        title="Discard the share code?"
        body={`Your request to share ${theProfile(profile)} hasn't been sent.`}
        onKeepEditing={() => (field.current ?? question.current)?.focus()}
      />
      <form className={styles.shareForm} noValidate onSubmit={submit} data-testid="share-form">
        {review ? (
          <ShareReview profile={profile} review={review} questionRef={question} />
        ) : (
          <TextInput
            ref={field}
            label="Share code from the other Household"
            value={text}
            readOnly={sending}
            // Announced as it arrives: Enter leaves focus in the field, whose description is not read.
            error={fieldError && <span key={fieldError.count}>{fieldError.reason}</span>}
            errorProps={{ role: 'alert' }}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            onChange={(event) => {
              setText(event.currentTarget.value)
              onCodeFromLinkLeft()
              setFieldError(null)
            }}
          />
        )}
        {refusal && (
          <p className={styles.refusal} role="alert">
            {refusal}
          </p>
        )}
        <div className={styles.actions}>
          <Button type="submit" loading={sending}>
            {review ? 'Share Profile' : 'Continue'}
          </Button>
          <Button variant="default" disabled={sending} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </>
  )
}

function ShareReview({
  profile,
  review: { householdName, effects },
  questionRef,
}: Readonly<{ profile: SettingsProfile; review: Review; questionRef: Ref<HTMLHeadingElement> }>) {
  return (
    <div className={styles.review}>
      <h3 ref={questionRef} tabIndex={-1} className={styles.question}>
        Share {theProfile(profile)} with {householdName}?
      </h3>
      {effects.wouldLock && (
        <ReviewWarning>
          {TheProfile(profile)} would be locked there until it has a PIN.
        </ReviewWarning>
      )}
      {effects.nameConflict && (
        <ReviewWarning>
          Another Profile there is already named {profile.name}. An admin there cannot accept the
          request until one of them is renamed.
        </ReviewWarning>
      )}
      <p>An admin of {householdName} must accept it. The code works once.</p>
    </div>
  )
}

/** What the share would do that the person may not expect, marked as a caution, not a fault. */
function ReviewWarning({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <p className={styles.warning}>
      <Icon name="alert" size={16} />
      <span>{children}</span>
    </p>
  )
}

/** Moves focus into the form, unless a question is open: an answer can arrive while it waits. */
function focusUnlessAsked(target: HTMLElement | null) {
  if (document.activeElement?.closest('[role=dialog]')) return
  target?.focus()
}

function refusalOf(errors: readonly UserErrorLike[]): Answer {
  const refused = errors.find((error) => error.__typename === 'ShareCodeRefusedError')
  if (refused) return { kind: 'refused', message: userErrorMessageOr(refused, CODE_REFUSED) }
  return { kind: 'failed', message: errors.map(userErrorMessage).join(' ') }
}
