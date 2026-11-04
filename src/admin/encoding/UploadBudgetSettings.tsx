import { useMutation, useQuery } from '@apollo/client/react'
import { Button, Center, Loader, NumberInput } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import {
  ChangeUploadBudgetDocument,
  UploadBudgetSettingDocument,
  type UploadBudgetSettingFieldsFragment,
} from '../../graphql/generated/graphql'
import { requestFailureMessage } from '../../graphql/requestErrors'
import { userErrorMessage } from '../../graphql/userErrors'
import { FailureRow } from '../../ui/Failure'
import styles from '../../styles/settings.module.css'

const DESCRIPTION =
  "The server's internet upload speed, from a speed test. Viewers outside your home network share it, and new streams offer fewer qualities when it runs short. Playback is never blocked. Leave the field empty to turn this off."

const UNCONFIRMED =
  "Couldn't confirm the change. Refresh the page to check the saved upload speed before trying again."

/**
 * The internet upload speed that the upload budget takes its stream share from. The field shows
 * the speed the server last confirmed until the admin edits it; an empty field turns the budget
 * off. A refused or unconfirmed save keeps the edit and shows why beside it.
 */
export function UploadBudgetSettings() {
  const query = useQuery(UploadBudgetSettingDocument, {
    fetchPolicy: 'cache-and-network',
    notifyOnNetworkStatusChange: true,
  })
  const [change, { loading: saving }] = useMutation(ChangeUploadBudgetDocument)
  const [draft, setDraft] = useState<string | number | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  // Only a confirmed save resolves an unconfirmed one: a refusal or an edit says nothing about
  // whether the earlier change took effect.
  const [unconfirmed, setUnconfirmed] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const setting = (query.data ?? query.previousData)?.uploadBudgetSetting

  // A read that answers after a save could put the older value back, so reads and saves never
  // overlap: Save waits for a read in flight, and Retry waits for a save in flight.
  function retry() {
    if (saving) return
    void query.refetch()
  }

  // A correction should not sit under the refusal it answers.
  function edit(value: string | number) {
    setDraft(value)
    setRefusal(null)
  }

  async function save(megabitsPerSecond: number | null, bounds: UploadBudgetSettingFieldsFragment) {
    // A value too large for GraphQL's Int fails the whole request, which would read as unconfirmed.
    const outside = rangeRefusal(megabitsPerSecond, bounds)
    setRefusal(outside)
    if (outside) return
    try {
      const { data } = await change({
        variables: { input: { internetUploadMegabitsPerSecond: megabitsPerSecond } },
        update(cache, { data: result }) {
          // A save that answers after the admin left may be older than a save made on return.
          const saved = result?.changeUploadBudget?.uploadBudgetSetting
          if (saved && mounted.current)
            cache.writeQuery({
              query: UploadBudgetSettingDocument,
              data: { uploadBudgetSetting: saved },
            })
        },
      })
      const payload = data?.changeUploadBudget
      if (payload?.userErrors.length) {
        setRefusal(payload.userErrors.map(userErrorMessage).join(' '))
        return
      }
      if (!payload?.uploadBudgetSetting) {
        setUnconfirmed(true)
        return
      }
      setUnconfirmed(false)
      if (mounted.current) setDraft(null)
    } catch {
      setUnconfirmed(true)
    }
  }

  if (!setting && query.error)
    return (
      <FailureRow onRetry={retry}>
        {requestFailureMessage(query.error, "Couldn't load the upload budget.")}
      </FailureRow>
    )
  if (!setting)
    return (
      <Center h={120}>
        <Loader role="status" aria-label="Loading the upload budget" />
      </Center>
    )

  return (
    <>
      {query.error && (
        <FailureRow className={styles.failureRow} onRetry={retry}>
          {requestFailureMessage(query.error, "Couldn't load the latest upload budget.")}
        </FailureRow>
      )}
      <UploadBudgetForm
        setting={setting}
        value={draft ?? setting.internetUploadMegabitsPerSecond ?? ''}
        onEdit={edit}
        busy={saving || query.loading}
        saving={saving}
        refusal={[refusal, unconfirmed && UNCONFIRMED].filter(Boolean).join(' ') || null}
        onSave={(megabitsPerSecond) => void save(megabitsPerSecond, setting)}
      />
    </>
  )
}

function UploadBudgetForm({
  setting,
  value,
  onEdit,
  busy,
  saving,
  refusal,
  onSave,
}: Readonly<{
  setting: UploadBudgetSettingFieldsFragment
  value: string | number
  onEdit: (value: string | number) => void
  busy: boolean
  saving: boolean
  refusal: string | null
  onSave: (megabitsPerSecond: number | null) => void
}>) {
  const requested = requestedSpeed(value)
  const changed = requested !== undefined && requested !== setting.internetUploadMegabitsPerSecond

  function submit(event: React.SubmitEvent) {
    event.preventDefault()
    if (requested === undefined || !changed || busy) return
    onSave(requested)
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      <NumberInput
        label="Internet upload speed"
        description={`${DESCRIPTION} ${allowedRange(setting)}`}
        placeholder="Off"
        value={value}
        onChange={onEdit}
        min={setting.minimumInternetUploadMegabitsPerSecond}
        max={setting.maximumInternetUploadMegabitsPerSecond}
        clampBehavior="none"
        allowDecimal={false}
        allowNegative={false}
        hideControls
        rightSection={<span className={styles.fieldNote}>Mb/s</span>}
        rightSectionWidth={64}
        readOnly={saving}
        error={refusal}
      />
      <p className={styles.fieldNote}>{shareLine(setting)}</p>
      <div className={styles.formActions}>
        <Button
          type="submit"
          loading={saving}
          disabled={!changed || busy}
          aria-label="Save internet upload speed"
        >
          Save
        </Button>
      </div>
    </form>
  )
}

// An empty field asks to turn the budget off; an entry that is not yet a number asks for nothing.
function requestedSpeed(value: string | number): number | null | undefined {
  if (value === '') return null
  return typeof value === 'number' ? value : undefined
}

function rangeRefusal(
  megabitsPerSecond: number | null,
  bounds: UploadBudgetSettingFieldsFragment,
): string | null {
  if (megabitsPerSecond === null) return null
  const lowest = bounds.minimumInternetUploadMegabitsPerSecond
  const highest = bounds.maximumInternetUploadMegabitsPerSecond
  if (megabitsPerSecond < lowest) return `The lowest upload speed is ${megabits(lowest)} Mb/s.`
  if (megabitsPerSecond > highest) return `The highest upload speed is ${megabits(highest)} Mb/s.`
  return null
}

function allowedRange(setting: UploadBudgetSettingFieldsFragment): string {
  const lowest = megabits(setting.minimumInternetUploadMegabitsPerSecond)
  const highest = megabits(setting.maximumInternetUploadMegabitsPerSecond)
  return `Valid speeds are from ${lowest} to ${highest} Mb/s.`
}

function shareLine(setting: UploadBudgetSettingFieldsFragment): string {
  const speed = setting.internetUploadMegabitsPerSecond
  const share = setting.streamShareMegabitsPerSecond
  if (speed == null || share == null) return 'Off: streams use as much upload as they need.'
  return `Streams use up to ${setting.streamSharePercent}%: ${megabits(share)} of ${megabits(speed)} Mb/s.`
}

function megabits(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}
