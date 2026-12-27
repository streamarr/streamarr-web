import type { ApolloCache } from '@apollo/client'
import { useApolloClient, useMutation, useQuery } from '@apollo/client/react'
import { ActionIcon, Center, Input, Loader, Radio, Select } from '@mantine/core'
import { useEffect, useEffectEvent, useId, useState } from 'react'
import {
  LanguageSettingsDocument,
  SetLanguagePreferencesDocument,
  SetProfileLanguagePreferencesDocument,
  type Language,
  type LanguageSettingsQuery,
  type ProfileLanguagePreferencesFieldsFragment,
} from '../graphql/generated/graphql'
import { isForbidden } from '../graphql/errorRouting'
import { isReading } from '../graphql/readAgain'
import { requestFailureMessage } from '../graphql/requestErrors'
import { userErrorMessage } from '../graphql/userErrors'
import { useLandingNotice } from '../profile/landingNotice'
import { ProfileHeading } from '../profile/ProfileHeading'
import { whose, Whose, type SettingsProfile } from '../profile/settingsProfile'
import { FailureRow } from '../ui/Failure'
import { Icon } from '../ui/Icon'
import { PageNotice } from '../ui/PageNotice'
import { usePageNotice } from '../ui/usePageNotice'
import settingsStyles from '../styles/settings.module.css'
import { languageListing, languageName } from './languages'
import { SUBTITLE_MODES } from './subtitleModes'
import styles from './LanguageSettings.module.css'

type Saved = ProfileLanguagePreferencesFieldsFragment
type Preferences = Omit<Saved, '__typename'>

// The most audio languages a Profile keeps (ADR 0043).
const MAX_AUDIO_LANGUAGES = 5

const NO_SUBTITLE_LANGUAGE = { value: 'none', label: 'None' }

interface LanguageOption {
  value: Language
  label: string
  disabled?: boolean
}

const LISTING = languageListing()
const COMMON_OPTIONS: LanguageOption[] = LISTING.leading.map(optionOf)
const OTHER_OPTIONS: LanguageOption[] = LISTING.rest.map(optionOf)
const LANGUAGE_OPTIONS = [...COMMON_OPTIONS, ...OTHER_OPTIONS]

function optionOf(language: Language): LanguageOption {
  return { value: language, label: languageName(language) }
}

// The common languages and the rest as two groups, which the list divides with a hairline.
function grouped(common: LanguageOption[], others: LanguageOption[]) {
  return [
    { group: 'Common languages', items: common },
    { group: 'All other languages', items: others },
  ].filter(({ items }) => items.length > 0)
}

const GROUP_CLASS_NAMES = {
  dropdown: settingsStyles.popover,
  option: settingsStyles.popoverOption,
  group: settingsStyles.popoverGroup,
  groupLabel: settingsStyles.popoverGroupLabel,
}

/**
 * A Profile's own language preferences. Each change saves at once, and the screen shows what the
 * server last confirmed: a refused or failed change leaves it as it was.
 */
export function LanguageSettings({
  profile,
  onRefused,
}: Readonly<{
  profile: SettingsProfile
  /** Called when the server refuses the page, as it does once the Account manages the Profile no more. */
  onRefused: () => unknown
}>) {
  const query = useQuery(LanguageSettingsDocument, {
    variables: { profileId: profile.id },
    fetchPolicy: 'cache-and-network',
    notifyOnNetworkStatusChange: true,
  })
  const client = useApolloClient()
  const preferences = preferencesOf(profile, query.data)
  const { save, saving } = useSavedLanguages(profile.id, preferences?.managed ?? false)
  // A save sends every field from the screen, so none starts while a read may still replace what
  // the screen shows with an answer older than the save.
  const busy = saving || query.loading
  const [refusal, setRefusal] = useState<string | null>(null)
  const refused = query.data !== undefined && preferences === null
  const reportRefusal = useEffectEvent(() => onRefused())
  useEffect(() => {
    if (refused) reportRefusal()
  }, [refused])
  const { notice, count, heading, announce, dismiss } = usePageNotice()
  useLandingNotice(announce)
  const unsaved = `Couldn't save ${whose(profile)} languages. Try again.`

  async function change(next: Preferences) {
    if (saving) {
      return
    }
    // A revalidation reads beside the query without marking it loading, so it is asked here.
    if ([...client.getObservableQueries([LanguageSettingsDocument])].some(isReading)) {
      setRefusal(`${Whose(profile)} languages were still loading, so that change wasn't saved.`)
      return
    }
    setRefusal(null)
    try {
      const payload = await save(next)
      if (payload?.userErrors.length) {
        setRefusal(payload.userErrors.map(userErrorMessage).join(' '))
        onRefused()
        return
      }
      if (!payload?.languagePreferences) {
        setRefusal(unsaved)
      }
    } catch (error) {
      setRefusal(requestFailureMessage(error, unsaved))
      if (isForbidden(error)) onRefused()
    }
  }

  return (
    <div className={styles.page}>
      <ProfileHeading profile={profile} headingRef={heading}>
        {Whose(profile)} languages
      </ProfileHeading>
      <PageNotice count={count} onDismiss={dismiss}>
        {notice}
      </PageNotice>
      <LanguageSettingsContent
        whose={whose(profile)}
        saved={preferences?.saved ?? null}
        refused={refused}
        error={query.error}
        onRetry={query.refetch}
        busy={busy}
        refusal={refusal}
        onChange={(next) => void change(next)}
      />
    </div>
  )
}

/**
 * The Profile's preferences in an answer, and whether the Account manages the Profile. The
 * session's own are the Profile's only while the session has it selected.
 */
function preferencesOf(profile: SettingsProfile, data: LanguageSettingsQuery | undefined) {
  const administration = data?.profileAdministration
  // An answer from before management ended still says that the Account manages the Profile.
  if (profile.managed !== false && administration?.readerAuthority === 'MANAGES')
    return { managed: true, saved: administration.languagePreferences }
  const selected = data?.me.selectedProfile?.id === profile.id
  return selected ? { managed: false, saved: data.me.languagePreferences } : null
}

/**
 * Saves a Profile's preferences and keeps what the server saved. A manager's change names the
 * Profile; without that right, only the session that watches as the Profile may change them.
 */
function useSavedLanguages(profileId: string, managed: boolean) {
  const [saveForProfile, forProfile] = useMutation(SetProfileLanguagePreferencesDocument)
  const [saveForSession, forSession] = useMutation(SetLanguagePreferencesDocument)

  function keep(cache: ApolloCache, saved: Saved | null | undefined) {
    if (!saved) return
    cache.updateQuery(
      { query: LanguageSettingsDocument, variables: { profileId } },
      (current) =>
        current && {
          me:
            current.me.selectedProfile?.id === profileId
              ? { ...current.me, languagePreferences: saved }
              : current.me,
          profileAdministration: current.profileAdministration && {
            ...current.profileAdministration,
            languagePreferences: saved,
          },
        },
    )
  }

  async function save(next: Preferences) {
    if (managed) {
      const { data } = await saveForProfile({
        variables: { input: { profileId, ...next } },
        update: (cache, { data: answer }) =>
          keep(cache, answer?.setProfileLanguagePreferences?.languagePreferences),
      })
      return data?.setProfileLanguagePreferences
    }
    const { data } = await saveForSession({
      variables: { input: next },
      update: (cache, { data: answer }) =>
        keep(cache, answer?.setLanguagePreferences?.languagePreferences),
    })
    return data?.setLanguagePreferences
  }

  return { save, saving: forProfile.loading || forSession.loading }
}

function LanguageSettingsContent({
  whose,
  saved,
  refused,
  error,
  onRetry,
  busy,
  refusal,
  onChange,
}: Readonly<{
  /** "your", or "Robin's". */
  whose: string
  saved: Saved | null
  /** Whether the reader may not have them. The page gives way once the server says who may. */
  refused: boolean
  error: unknown
  onRetry: () => Promise<unknown>
  /** While a save or a read is in flight: the controls take no change. */
  busy: boolean
  refusal: string | null
  onChange: (next: Preferences) => void
}>) {
  if (error) {
    return (
      <FailureRow onRetry={onRetry}>
        {requestFailureMessage(error, `Couldn't load ${whose} languages.`)}
      </FailureRow>
    )
  }
  if (refused) return null
  if (!saved) {
    return (
      <Center h={200}>
        <Loader role="status" aria-label={`Loading ${whose} languages`} />
      </Center>
    )
  }

  const { audioLanguages, subtitleLanguage, subtitleMode } = saved
  const current: Preferences = { audioLanguages, subtitleLanguage, subtitleMode }
  return (
    <div className={settingsStyles.formPanel} data-testid="language-settings-panel">
      <div className={settingsStyles.form}>
        {refusal && (
          <p role="alert" className={styles.refusal}>
            {refusal}
          </p>
        )}
        <AudioLanguages
          languages={audioLanguages}
          busy={busy}
          onChange={(next) => onChange({ ...current, audioLanguages: next })}
        />
        <Select
          classNames={{ label: styles.settingName, ...GROUP_CLASS_NAMES }}
          label="Subtitle language"
          description="Set the default subtitle language."
          searchable
          allowDeselect={false}
          value={subtitleLanguage ?? NO_SUBTITLE_LANGUAGE.value}
          data={[NO_SUBTITLE_LANGUAGE, ...optionsShowing(subtitleLanguage)]}
          readOnly={busy}
          onChange={(value) =>
            onChange({ ...current, subtitleLanguage: isLanguageOption(value) ? value : null })
          }
        />
        <Radio.Group
          classNames={{ label: styles.settingName }}
          label="Show subtitles"
          value={subtitleMode}
          onChange={(value) => {
            const mode = SUBTITLE_MODES.find((candidate) => candidate.value === value)
            if (mode) {
              onChange({ ...current, subtitleMode: mode.value })
            }
          }}
        >
          <div className={styles.modes}>
            {SUBTITLE_MODES.map((mode) => (
              <Radio
                key={mode.value}
                value={mode.value}
                label={mode.label}
                description={mode.description}
                disabled={busy}
              />
            ))}
          </div>
        </Radio.Group>
      </div>
    </div>
  )
}

function AudioLanguages({
  languages,
  busy,
  onChange,
}: Readonly<{
  languages: readonly Language[]
  busy: boolean
  onChange: (next: Language[]) => void
}>) {
  const labelId = useId()
  return (
    <Input.Wrapper
      className={styles.audio}
      classNames={{ label: styles.settingName, description: styles.settingDescription }}
      label="Audio languages"
      labelElement="div"
      labelProps={{ id: labelId }}
      description="Set playback language defaults in priority order."
    >
      <ol aria-labelledby={labelId} className={styles.list}>
        {languages.map((language, index) => {
          const name = languageName(language)
          return (
            <li key={language} className={styles.row}>
              <span className={styles.rank}>{index + 1}</span>
              <span className={styles.name} data-testid="language-name">
                {name}
              </span>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label={`Move ${name} up`}
                disabled={busy || index === 0}
                onClick={() => onChange(moved(languages, index, -1))}
              >
                <Icon name="chevron-up" size={16} />
              </ActionIcon>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label={`Move ${name} down`}
                disabled={busy || index === languages.length - 1}
                onClick={() => onChange(moved(languages, index, 1))}
              >
                <Icon name="chevron-down" size={16} />
              </ActionIcon>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label={`Remove ${name}`}
                disabled={busy}
                onClick={() => onChange(languages.filter((other) => other !== language))}
              >
                <Icon name="close" size={16} />
              </ActionIcon>
            </li>
          )
        })}
        {/* What plays when a file holds none of the languages above, so nothing moves or removes it. */}
        <li className={`${styles.row} ${styles.defaultTrack}`}>
          <span className={styles.rank}>
            <Icon name="audio-track" size={16} />
          </span>
          <span className={styles.name}>Each file’s own default track</span>
        </li>
      </ol>
      {languages.length < MAX_AUDIO_LANGUAGES ? (
        <Select
          classNames={GROUP_CLASS_NAMES}
          label="Add an audio language"
          placeholder="Choose a language"
          searchable
          value={null}
          data={grouped(
            COMMON_OPTIONS.filter((option) => !languages.includes(option.value)),
            OTHER_OPTIONS.filter((option) => !languages.includes(option.value)),
          )}
          readOnly={busy}
          onChange={(value) => {
            if (isLanguageOption(value)) {
              onChange([...languages, value])
            }
          }}
        />
      ) : (
        <p className={styles.description}>A Profile keeps up to five audio languages.</p>
      )}
    </Input.Wrapper>
  )
}

function moved(languages: readonly Language[], index: number, by: -1 | 1): Language[] {
  const next = languages.filter((_, at) => at !== index)
  next.splice(index + by, 0, ...languages.slice(index, index + 1))
  return next
}

function isLanguageOption(value: string | null): value is Language {
  return LANGUAGE_OPTIONS.some((option) => option.value === value)
}

// A language newer than this client stays visible but cannot be chosen again from here.
function optionsShowing(saved: Language | null) {
  if (saved === null || LANGUAGE_OPTIONS.some((option) => option.value === saved)) {
    return grouped(COMMON_OPTIONS, OTHER_OPTIONS)
  }
  return grouped(COMMON_OPTIONS, [...OTHER_OPTIONS, { ...optionOf(saved), disabled: true }])
}
