import { useLocation } from '@tanstack/react-router'
import type { MeQuery } from '../graphql/generated/graphql'
import settingsStyles from '../styles/settings.module.css'
import { useSwitchFocus } from '../ui/SwitchFocusProvider'
import sharingStyles from './Sharing.module.css'
import { SwitchHomeButton } from './SwitchHomeButton'
import { useSwitchHome } from './useSwitchHome'
import styles from './WatchingElsewhere.module.css'

/** In place of a page of the Household's settings, while its admin watches in another Household. */
export function WatchingElsewhere({ me }: Readonly<{ me: MeQuery['me'] }>) {
  const { href } = useLocation()
  const switchFocus = useSwitchFocus()
  const { open, switching, refusal } = useSwitchHome(me)
  const home = me.household.name

  async function switchHome() {
    switchFocus?.expect('household-settings')
    if (!(await open(href))) switchFocus?.cancel()
  }

  return (
    <div className={`${settingsStyles.settings} ${settingsStyles.readingPage} ${styles.page}`}>
      <div className={settingsStyles.pageHeading}>
        <h1>{home} settings</h1>
      </div>
      <div className={`${settingsStyles.formPanel} ${styles.panel}`}>
        <p>{`You're watching in ${me.contextHousehold.name}. These settings are for ${home}.`}</p>
        {refusal && (
          <p className={sharingStyles.refusal} role="alert">
            {refusal}
          </p>
        )}
        <SwitchHomeButton switching={switching} onClick={() => void switchHome()}>
          Switch to {home}
        </SwitchHomeButton>
      </div>
    </div>
  )
}
