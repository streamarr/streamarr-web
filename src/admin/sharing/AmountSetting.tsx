import type { ObservableQuery, OperationVariables } from '@apollo/client'
import { Button, Center, Loader, NumberInput, Select } from '@mantine/core'
import { useRef, useState, type ReactNode } from 'react'
import { isReading, refetchAfterReadsInFlight } from '../../graphql/readAgain'
import { requestFailureMessage, serverFailureSentence } from '../../graphql/requestErrors'
import { userErrorMessage, type UserErrorLike } from '../../graphql/userErrors'
import settingsStyles from '../../styles/settings.module.css'
import { FailureRow } from '../../ui/Failure'
import styles from './AmountSetting.module.css'
import { rangeRefusal, wholeCount, type StoredAmount, type Unit, type Units } from './amounts'

/** How a setting is read: each visit shows what is cached at once and reads the server again. */
export const SETTING_READ = {
  fetchPolicy: 'cache-and-network',
  notifyOnNetworkStatusChange: true,
} as const

/** What a setting does once the server confirms a save: it hands the page notice its words. */
export type OnSaved = (notice: string) => void

const UNCONFIRMED =
  "Couldn't confirm the change. Refresh the page to check the saved setting before trying again."

/** How the server answered a save. */
export type SaveAnswer =
  { kind: 'saved'; value: number } | { kind: 'refused'; message: string } | { kind: 'unconfirmed' }

/** The read of a setting, as its query gives it. */
export interface SettingRead<TData, TVariables extends OperationVariables> {
  error?: unknown
  loading: boolean
  refetch: () => Promise<unknown>
  observable: ObservableQuery<TData, TVariables>
}

/** What the page calls a setting. */
export interface SettingWords {
  label: string
  /** What loading, failing and saving name, such as "the share code limit". */
  subject: string
  /** The page notice once the server confirms a save of `value`. */
  saved: (value: number) => string
  /** Names the one unit after the number, where the label does not say what the number counts. */
  unitAfterNumber?: boolean
}

/** The field's number, as the admin left it, and the unit it counts. */
interface Draft {
  count: string | number
  unit: Unit
}

/** A save's answer from a change payload: its refusals, or the value the server stored. */
export function answerOf(
  userErrors: readonly UserErrorLike[] | undefined,
  saved: number | undefined,
): SaveAnswer {
  if (userErrors?.length) {
    return { kind: 'refused', message: userErrors.map(userErrorMessage).join(' ') }
  }
  if (saved === undefined) return { kind: 'unconfirmed' }
  return { kind: 'saved', value: saved }
}

/**
 * A server setting that a ServerAdmin sets as a whole number, in one of its `units`. The field
 * shows what the server last confirmed, in the largest unit that holds it whole, until the admin
 * edits it. A refused or unconfirmed save keeps the edit and says why beside it.
 */
export function AmountSetting<TData, TVariables extends OperationVariables>({
  words,
  units,
  stored,
  read,
  saving,
  save,
  onSaved,
}: Readonly<{
  words: SettingWords
  units: Units
  stored: StoredAmount | undefined
  read: SettingRead<TData, TVariables>
  saving: boolean
  save: (amount: number) => Promise<SaveAnswer>
  onSaved: (notice: string) => void
}>) {
  // A read that answers after a save could put the older value back, so Save waits for the query's
  // own read, and Retry for a save. A read beside the query doesn't show, so another follows it.
  function retry() {
    if (saving) return
    read.refetch().catch(() => undefined)
  }

  async function saveAfterReads(amount: number): Promise<SaveAnswer> {
    const answer = await save(amount)
    if (isReading(read.observable)) {
      void refetchAfterReadsInFlight(read.observable).catch(() => undefined)
    }
    return answer
  }

  if (!stored && read.error)
    return (
      <FailureRow onRetry={retry}>
        {requestFailureMessage(read.error, `Couldn't load ${words.subject}.`)}
      </FailureRow>
    )
  if (!stored)
    return (
      <Center h={120}>
        <Loader role="status" aria-label={`Loading ${words.subject}`} />
      </Center>
    )

  return (
    <>
      {read.error && (
        <FailureRow className={settingsStyles.failureRow} onRetry={retry}>
          {requestFailureMessage(read.error, `Couldn't load ${words.subject} again.`)}
        </FailureRow>
      )}
      <AmountForm
        words={words}
        units={units}
        stored={stored}
        busy={saving || read.loading}
        saving={saving}
        save={saveAfterReads}
        onSaved={onSaved}
      />
    </>
  )
}

function AmountForm({
  words,
  units,
  stored,
  busy,
  saving,
  save,
  onSaved,
}: Readonly<{
  words: SettingWords
  units: Units
  stored: StoredAmount
  busy: boolean
  saving: boolean
  save: (amount: number) => Promise<SaveAnswer>
  onSaved: (notice: string) => void
}>) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  // Only a confirmed save resolves an unconfirmed one: a refusal or an edit says nothing about
  // whether the earlier change took effect.
  const [unconfirmed, setUnconfirmed] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const shown: Draft = draft ?? wholeCount(stored.value, units)
  const amount = typeof shown.count === 'number' ? shown.count * shown.unit.size : null
  const changed = amount !== null && amount !== stored.value

  // A correction should not sit under the refusal it answers.
  function edit(next: Draft) {
    setDraft(next)
    setRefusal(null)
  }

  // Save is disabled while it waits, which drops focus, so the answer brings focus back to the
  // field; focus the admin has since put elsewhere on the page stays there.
  function returnFocus() {
    const active = document.activeElement
    if (active && active !== document.body && !form.current?.contains(active)) return
    field.current?.focus()
  }

  async function attempt(next: number): Promise<SaveAnswer> {
    try {
      return await save(next)
    } catch (error) {
      const words = serverFailureSentence(error)
      return words === null ? { kind: 'unconfirmed' } : { kind: 'refused', message: words }
    }
  }

  function settle(answer: SaveAnswer) {
    returnFocus()
    if (answer.kind === 'refused') {
      setRefusal(answer.message)
      return
    }
    if (answer.kind === 'unconfirmed') {
      setUnconfirmed(true)
      return
    }
    setUnconfirmed(false)
    setDraft(null)
    onSaved(words.saved(answer.value))
  }

  async function submit(event: React.SubmitEvent) {
    event.preventDefault()
    if (amount === null || !changed || busy) return
    // A value too large for GraphQL's Int fails the whole request, which would read as unconfirmed.
    const outside = rangeRefusal(amount, stored, units)
    setRefusal(outside)
    if (outside) {
      field.current?.focus()
      return
    }
    settle(await attempt(amount))
  }

  return (
    <form
      ref={form}
      className={`${settingsStyles.form} ${styles.form}`}
      onSubmit={(event) => void submit(event)}
    >
      <NumberInput
        ref={field}
        size="md"
        label={words.label}
        // The unit after the number is only seen, so the field's name says it too.
        aria-label={words.unitAfterNumber ? `${words.label}, in ${shown.unit.many}` : undefined}
        value={shown.count}
        onChange={(count) => edit({ count, unit: shown.unit })}
        min={Math.ceil(stored.minimum / shown.unit.size)}
        max={Math.floor(stored.maximum / shown.unit.size)}
        clampBehavior="none"
        allowDecimal={false}
        allowNegative={false}
        hideControls
        readOnly={saving}
        rightSection={
          words.unitAfterNumber && (
            <span className={settingsStyles.fieldNote}>{unitName(shown.unit, shown.count)}</span>
          )
        }
        rightSectionWidth={80}
        error={[refusal, unconfirmed && UNCONFIRMED].filter(Boolean).join(' ') || null}
        // A refusal after Enter leaves focus in the field, so nothing would read it out.
        errorProps={{ role: 'alert' }}
        inputContainer={
          units.length > 1
            ? beside(
                <UnitChoice
                  label={words.label}
                  units={units}
                  shown={shown}
                  readOnly={saving}
                  onChoose={(unit) => edit({ count: shown.count, unit })}
                />,
              )
            : undefined
        }
      />
      <div className={settingsStyles.formActions}>
        <Button
          type="submit"
          loading={saving}
          disabled={!changed || busy}
          aria-label={`Save ${words.subject}`}
        >
          Save
        </Button>
      </div>
    </form>
  )
}

function beside(choice: ReactNode) {
  return (input: ReactNode) => (
    <div className={styles.amount}>
      {input}
      {choice}
    </div>
  )
}

/** The unit the field's number counts, named in the singular when the number is one. */
function UnitChoice({
  label,
  units,
  shown,
  readOnly,
  onChoose,
}: Readonly<{
  label: string
  units: Units
  shown: Draft
  readOnly: boolean
  onChoose: (unit: Unit) => void
}>) {
  return (
    <Select
      className={styles.unit}
      classNames={{ dropdown: settingsStyles.popover, option: settingsStyles.popoverOption }}
      aria-label={`${label}, unit`}
      data={units.map((unit) => ({
        value: unit.many,
        label: unitName(unit, shown.count),
      }))}
      value={shown.unit.many}
      allowDeselect={false}
      readOnly={readOnly}
      onChange={(value) => {
        const unit = units.find((candidate) => candidate.many === value)
        if (unit) onChoose(unit)
      }}
    />
  )
}

/** A unit's name after a number: "day" after one, "days" after any other. */
function unitName(unit: Unit, count: string | number): string {
  return count === 1 ? unit.one : unit.many
}
