import { useMutation, useQuery } from '@apollo/client/react'
import { Center, Loader, Select } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import {
  ChangeEncoderPresetDocument,
  EncoderPresetSettingDocument,
  type EncoderPreset,
  type EncoderPresetChoice,
  type EncoderPresetSettingFieldsFragment,
} from '../../graphql/generated/graphql'
import { requestFailureMessage } from '../../graphql/requestErrors'
import { userErrorMessage } from '../../graphql/userErrors'
import { FailureRow } from '../../ui/Failure'
import styles from '../../styles/settings.module.css'
import { IdleSegmentRetentionSettings } from './IdleSegmentRetentionSettings'
import { UploadBudgetSettings } from './UploadBudgetSettings'

type KnownChoice = Exclude<EncoderPresetChoice, '%future added value'>

const CHOICES: readonly { value: KnownChoice; label: string }[] = [
  { value: 'AUTOMATIC', label: 'Automatic' },
  { value: 'SUPERFAST', label: 'superfast' },
  { value: 'VERYFAST', label: 'veryfast' },
  { value: 'FASTER', label: 'faster' },
  { value: 'FAST', label: 'fast' },
  { value: 'MEDIUM', label: 'medium' },
  { value: 'SLOW', label: 'slow' },
  { value: 'SLOWER', label: 'slower' },
  { value: 'VERYSLOW', label: 'veryslow' },
]

const CODECS = [
  { field: 'h264', name: 'H.264' },
  { field: 'hevc', name: 'HEVC' },
  { field: 'av1', name: 'AV1' },
] as const

const UNCONFIRMED =
  "Couldn't confirm the change. Refresh the page to check the saved preset before trying again."

/**
 * The server-wide encoder preset. The select always shows the setting the server last confirmed;
 * a refused or unconfirmed change leaves it in place and shows why beside the select.
 */
export function EncodingSettings() {
  const query = useQuery(EncoderPresetSettingDocument, { fetchPolicy: 'cache-and-network' })
  const [change, { loading: saving }] = useMutation(ChangeEncoderPresetDocument)
  const [refusal, setRefusal] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const setting = (query.data ?? query.previousData)?.encoderPresetSetting

  async function choose(value: string | null) {
    const choice = CHOICES.find((candidate) => candidate.value === value)
    if (!choice || saving) return
    setRefusal(null)
    try {
      const { data } = await change({
        variables: { input: { preset: choice.value } },
        update(cache, { data: result }) {
          // A save that answers after the admin left may be older than a save made on return.
          const saved = result?.changeEncoderPreset?.encoderPresetSetting
          if (saved && mounted.current)
            cache.writeQuery({
              query: EncoderPresetSettingDocument,
              data: { encoderPresetSetting: saved },
            })
        },
      })
      const payload = data?.changeEncoderPreset
      if (payload?.userErrors.length) {
        setRefusal(payload.userErrors.map(userErrorMessage).join(' '))
        return
      }
      if (!payload?.encoderPresetSetting) setRefusal(UNCONFIRMED)
    } catch {
      setRefusal(UNCONFIRMED)
    }
  }

  return (
    <>
      <div className={styles.pageHeading}>
        <h1>Encoding</h1>
      </div>
      <div className={styles.formPanel}>
        <div className={styles.settingRow}>
          {setting && query.error && (
            <FailureRow className={styles.failureRow} onRetry={query.refetch}>
              {requestFailureMessage(query.error, "Couldn't load the latest encoder preset.")}
            </FailureRow>
          )}
          <EncodingContent
            setting={setting}
            error={setting ? undefined : query.error}
            onRetry={query.refetch}
            saving={saving}
            refusal={refusal}
            onChoose={(value) => void choose(value)}
          />
        </div>
        <div className={styles.settingRow}>
          <IdleSegmentRetentionSettings />
        </div>
        <div className={styles.settingRow}>
          <UploadBudgetSettings />
        </div>
      </div>
    </>
  )
}

function EncodingContent({
  setting,
  error,
  onRetry,
  saving,
  refusal,
  onChoose,
}: Readonly<{
  setting: EncoderPresetSettingFieldsFragment | undefined
  error: unknown
  onRetry: () => Promise<unknown>
  saving: boolean
  refusal: string | null
  onChoose: (value: string | null) => void
}>) {
  if (error)
    return (
      <FailureRow onRetry={onRetry}>
        {requestFailureMessage(error, "Couldn't load the encoder preset.")}
      </FailureRow>
    )
  if (!setting)
    return (
      <Center h={200}>
        <Loader role="status" aria-label="Loading the encoder preset" />
      </Center>
    )

  return (
    <div className={styles.form}>
      <Select
        classNames={{ dropdown: styles.popover, option: styles.popoverOption }}
        label="Encoder preset"
        description="The quality profile the transcoder uses. Faster presets give lower-quality video but use fewer resources. Slower presets give higher-quality video but use more resources."
        value={setting.preset}
        data={choicesShowing(setting.preset)}
        allowDeselect={false}
        readOnly={saving}
        error={refusal}
        onChange={onChoose}
      />
      <p className={styles.fieldNote}>{automaticLine(setting.automatic)}</p>
    </div>
  )
}

// A preset newer than this client stays visible but cannot be chosen again from here.
function choicesShowing(saved: EncoderPresetChoice) {
  if (CHOICES.some((choice) => choice.value === saved)) return CHOICES
  return [...CHOICES, { value: saved, label: saved.toLowerCase(), disabled: true }]
}

function automaticLine(automatic: EncoderPresetSettingFieldsFragment['automatic']): string {
  const groups = new Map<EncoderPreset, string[]>()
  for (const codec of CODECS) {
    const preset = automatic[codec.field]
    groups.set(preset, [...(groups.get(preset) ?? []), codec.name])
  }
  const phrases = [...groups].map(([preset, codecs]) => `${presetName(preset)} for ${list(codecs)}`)
  if (phrases.length === 1) return `Automatic uses ${phrases[0]}.`
  return `Automatic uses ${phrases.slice(0, -1).join(', ')}, and ${phrases.at(-1)}.`
}

function presetName(preset: EncoderPreset): string {
  return CHOICES.find((choice) => choice.value === preset)?.label ?? preset.toLowerCase()
}

function list(names: readonly string[]): string {
  if (names.length < 2) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}
