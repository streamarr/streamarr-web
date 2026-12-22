import { enumLabel } from '../../identity/enumLabel'
import type { ShownLibraryStatus } from './libraryModel'
import { LIBRARY_STATUS_ICONS } from './libraryModel'
import { Icon } from '../../ui/Icon'
import styles from './LibraryStatus.module.css'

// Parents own announcements so only the selected detail status is announced.
export function LibraryStatus({ status }: Readonly<{ status: ShownLibraryStatus }>) {
  const known = status !== null && Object.hasOwn(LIBRARY_STATUS_ICONS, status)
  const icon = known ? LIBRARY_STATUS_ICONS[status as keyof typeof LIBRARY_STATUS_ICONS] : 'alert'
  let tone = ''
  if (status === 'HEALTHY') tone = styles.healthy
  if (status === 'UNHEALTHY') tone = styles.unhealthy
  return (
    <span data-library-status className={`${styles.status} ${tone}`}>
      <Icon name={icon} size={14} />
      {known ? enumLabel(status) : 'Status unavailable'}
    </span>
  )
}
