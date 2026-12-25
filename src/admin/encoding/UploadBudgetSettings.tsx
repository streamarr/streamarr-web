import { useMutation, useQuery } from '@apollo/client/react'
import { Button, Center, Loader, TextInput } from '@mantine/core'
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
  const [draft, setDraft] = useState<string | null>(null)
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
  function edit(value: string) {
    setDraft(value)
    setRefusal(null)
  }

  async function save(megabitsPerSecond: number | null, bounds: UploadBudgetSettingFieldsFragment) {
    // A value that is no GraphQL Int fails the whole request, which would read as unconfirmed.
    const refused = speedRefusal(megabitsPerSecond, bounds)
    setRefusal(refused)
    if (refused) return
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
        value={draft ?? String(setting.internetUploadMegabitsPerSecond ?? '')}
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
  value: string
  onEdit: (value: string) => void
  busy: boolean
  saving: boolean
  refusal: string | null
  onSave: (megabitsPerSecond: number | null) => void
}>) {
  const requested = requestedSpeed(value)
  const changed = requested !== (setting.internetUploadMegabitsPerSecond ?? null)

  function submit(event: React.SubmitEvent) {
    event.preventDefault()
    if (!changed || busy) return
    onSave(requested)
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      {/* A number field drops a sign or a separator and saves the digits that are left. */}
      <TextInput
        label="Internet upload speed"
        description={description(setting)}
        placeholder="Off"
        value={value}
        onChange={(event) => onEdit(event.currentTarget.value)}
        inputMode="numeric"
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

// An empty field asks to turn the budget off. An entry with a separator is no whole number, even
// `10,000`, which means ten in some countries and ten thousand in others.
function requestedSpeed(value: string): number | null {
  const entry = value.trim()
  if (entry === '') return null
  return /^-?\d+$/.test(entry) ? Number(entry) : Number.NaN
}

function speedRefusal(
  megabitsPerSecond: number | null,
  bounds: UploadBudgetSettingFieldsFragment,
): string | null {
  if (megabitsPerSecond === null) return null
  if (Number.isNaN(megabitsPerSecond)) return 'Enter a whole number of Mb/s.'
  const lowest = bounds.minimumInternetUploadMegabitsPerSecond
  const highest = bounds.maximumInternetUploadMegabitsPerSecond
  if (megabitsPerSecond < lowest) return `The lowest upload speed is ${megabits(lowest)} Mb/s.`
  if (megabitsPerSecond > highest) return `The highest upload speed is ${megabits(highest)} Mb/s.`
  return null
}

function description(setting: UploadBudgetSettingFieldsFragment): string {
  const lowest = megabits(setting.minimumInternetUploadMegabitsPerSecond)
  const highest = megabits(setting.maximumInternetUploadMegabitsPerSecond)
  return `Your network upload speed, setting this enables quality of service for your users. Leave it empty for no limit, valid input is ${lowest} Mb/s to ${highest} Mb/s.`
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
